import type { FastifyInstance } from 'fastify';
import type { ServerResponse } from 'node:http';
import { createReadStream, existsSync, realpathSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, sep } from 'node:path';
import type { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { RuntimeError } from '@agent-dock/agent-dock-shared';
import {
  allowedReadRoots,
  isRealPathWithinRoots,
  isSensitivePath,
  resolveExistingInside,
  WorkspacePathError
} from '../fs-paths.js';
import { PaperReadingStore, sessionMayReadPaper } from './store.js';
import { exportAnnotatedPdf } from './pdf-export.js';
import { openSseStream } from '../sse-stream.js';
import type { LlmEndpointService } from '../llm/service.js';
import type {
  CreateAnnotationInput,
  PaperCandidateItem,
  UpdateAnnotationInput,
  UpdateReadingStateInput
} from './types.js';

export interface PaperReadingRoutesOptions {
  store?: PaperReadingStore;
  homeDir?: string;
  tempDir?: string;
  llmService?: LlmEndpointService;
  streams?: Set<ServerResponse>;
}

const PAPER_ID_TAG_RE = /\[paper:([a-f0-9]{12,64})\]/i;

/**
 * 当用户消息包含阅读模式的 `[paper:<paperId>]` 引用时，在服务端内部解析出真实可读的 PDF 路径并
 * 拼成与「先在左侧上传文件」完全一致的 `[文件] <path>` 前缀交给 Agent（作为 agentPrompt），
 * 而展示在聊天气泡里的 prompt 本身保持零绝对路径。
 */
export async function expandPaperReadingAgentPrompt(
  store: PaperReadingStore,
  sessionId: string,
  role: 'master' | 'session',
  prompt: string
): Promise<string | undefined> {
  const match = PAPER_ID_TAG_RE.exec(prompt);
  if (!match) return undefined;
  const paperId = match[1]!;
  const resolved = await store.resolveReadablePdfPath(paperId).catch(() => undefined);
  if (!resolved) return undefined;
  if (role === 'session' && !sessionMayReadPaper(resolved.record, sessionId)) return undefined;
  if (isSensitivePath(resolved.path)) return undefined;
  const citationRule = `[AgentDock 阅读模式引用规范] 禁止在句子中间或括号内穿插页码引用；请先把每一段完整说完，仅在关键段落末尾附最多 1 个定位标记（格式：第 N 页「引用该处的完整原文句子」；若同时引用多篇文档，请在页码前加书名号如《${resolved.record.title}》第 N 页「完整原文句子」），非关键段不引用，整条回答不超过 3–5 处。`;
  return `[文件] ${resolved.path}\n${citationRule}\n\n${prompt}`;
}

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.agentdock',
  'dist',
  'build',
  '.next',
  '.turbo',
  'coverage',
  'target',
  '__pycache__',
  '.venv',
  'venv'
]);

const MAX_SCAN_DEPTH = 3;
const MAX_WORKSPACE_PDFS = 80;

function badPath(error: unknown): never {
  if (error instanceof RuntimeError) throw error;
  if (error instanceof WorkspacePathError) throw new RuntimeError('INVALID_PATH', error.message, 400);
  if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw new RuntimeError('PATH_NOT_FOUND', 'PDF 文件不存在', 404);
  throw error;
}

function isWithinDirectory(targetRealPath: string, dirPath: string): boolean {
  try {
    const dirReal = realpathSync(dirPath);
    return targetRealPath === dirReal || targetRealPath.startsWith(`${dirReal}${sep}`);
  } catch {
    return false;
  }
}

async function scanWorkspacePdfs(cwd: string): Promise<Array<{ absolute: string; relative: string; name: string; size: number; mtime: string }>> {
  const results: Array<{ absolute: string; relative: string; name: string; size: number; mtime: string }> = [];
  if (!cwd || !existsSync(cwd)) return results;

  const queue: Array<{ dir: string; depth: number }> = [{ dir: cwd, depth: 0 }];
  while (queue.length > 0 && results.length < MAX_WORKSPACE_PDFS) {
    const current = queue.shift()!;
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (results.length >= MAX_WORKSPACE_PDFS) break;
      if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (current.depth < MAX_SCAN_DEPTH) {
          queue.push({ dir: fullPath, depth: current.depth + 1 });
        }
      } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.pdf') {
        try {
          const info = await stat(fullPath);
          const rel = relative(cwd, fullPath).replace(/\\/g, '/');
          results.push({
            absolute: fullPath,
            relative: rel,
            name: entry.name,
            size: info.size,
            mtime: info.mtime.toISOString()
          });
        } catch { /* skip unreadable */ }
      }
    }
  }
  results.sort((left, right) => right.mtime.localeCompare(left.mtime));
  return results;
}

async function readUploadOriginalNames(uploadDir: string): Promise<Record<string, string>> {
  try {
    const raw = await readFile(join(uploadDir, '.upload-names.json'), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

async function listSessionUploadPdfs(uploadDir: string): Promise<Array<{ absolute: string; name: string; originalName?: string; size: number; mtime: string }>> {
  const results: Array<{ absolute: string; name: string; size: number; mtime: string }> = [];
  if (!existsSync(uploadDir)) return results;
  let names: string[];
  try {
    names = await readdir(uploadDir);
  } catch {
    return results;
  }
  for (const name of names) {
    if (extname(name).toLowerCase() !== '.pdf') continue;
    const fullPath = join(uploadDir, name);
    try {
      const info = await stat(fullPath);
      if (!info.isFile()) continue;
      results.push({
        absolute: fullPath,
        name,
        size: info.size,
        mtime: info.mtime.toISOString()
      });
    } catch { /* skip */ }
  }
  results.sort((left, right) => right.mtime.localeCompare(left.mtime));
  return results;
}

export async function registerPaperReadingRoutes(
  app: FastifyInstance,
  runtime: AgentDockRuntime,
  options: PaperReadingRoutesOptions = {}
): Promise<void> {
  const homeDir = options.homeDir ?? homedir();
  const store = options.store ?? new PaperReadingStore(join(homeDir, '.agentdock', 'paper-reading'));
  const uploadsRoot = join(homeDir, '.agentdock', 'uploads');

  const getRole = (request: unknown): 'master' | 'session' => {
    const claim = (request as { webClaim?: { kind: 'master' | 'session' } }).webClaim;
    return claim?.kind === 'session' ? 'session' : 'master';
  };

  const resolveAllowedPdfPath = (input: {
    userPath: string;
    cwd: string;
    sessionId: string;
    role: 'master' | 'session';
  }): { absolute: string; isUpload: boolean } => {
    const raw = input.userPath.trim();
    if (!raw) throw new RuntimeError('INVALID_PATH', '缺少 PDF 文件路径', 400);
    const expanded = raw === '~'
      ? homeDir
      : raw.startsWith('~/')
        ? join(homeDir, raw.slice(2))
        : raw;
    if (isSensitivePath(raw) || isSensitivePath(expanded)) {
      throw new RuntimeError('SENSITIVE_FILE_BLOCKED', '禁止访问敏感文件', 403);
    }

    const sessionRoots = input.role === 'session'
      ? allowedReadRoots({
          role: 'session',
          cwd: input.cwd,
          sessionId: input.sessionId,
          homeDir,
          ...(options.tempDir ? { tempDir: options.tempDir } : {})
        })
      : undefined;

    let realTarget: string;
    try {
      if (isAbsolute(expanded)) {
        realTarget = realpathSync(expanded);
        if (input.role === 'session' && !isRealPathWithinRoots(realTarget, sessionRoots ?? [])) {
          throw new RuntimeError('FORBIDDEN', '会话分享链接只能打开当前会话工作区或上传目录中的 PDF', 403);
        }
      } else {
        realTarget = resolveExistingInside(input.cwd, expanded).absolute;
      }
    } catch (error) {
      badPath(error);
    }

    if (isSensitivePath(realTarget)) {
      throw new RuntimeError('SENSITIVE_FILE_BLOCKED', '禁止访问敏感文件', 403);
    }
    if (extname(realTarget).toLowerCase() !== '.pdf') {
      throw new RuntimeError('INVALID_PDF', '仅支持打开 PDF 文件', 400);
    }
    const isUpload = isWithinDirectory(realTarget, uploadsRoot);
    return { absolute: realTarget, isUpload };
  };

  const fileUrlFor = (sessionId: string, paperId: string) =>
    `/api/sessions/${encodeURIComponent(sessionId)}/papers/${encodeURIComponent(paperId)}/file`;

  /** 列出当前会话可用的 PDF：会话上传、工作区发现、近期标注文献库。 */
  app.get<{ Params: { id: string } }>('/api/sessions/:id/papers', async request => {
    const session = await runtime.getSession(request.params.id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
    if (session.sshHost) {
      throw new RuntimeError('REMOTE_SESSION_UNSUPPORTED', `SSH 远端会话（${session.sshHost}）暂不支持本机 PDF 阅读`, 400);
    }
    const role = getRole(request);
    const index = await store.readIndexSnapshot();
    const seenPaperIds = new Set<string>();
    const seenPaths = new Set<string>();
    const items: PaperCandidateItem[] = [];

    const enrichSummary = (absPath: string) => {
      const key = process.platform === 'win32' ? absPath.toLowerCase() : absPath;
      const paperId = index.byPath[key];
      return paperId ? index.papers[paperId] : undefined;
    };

    const uploadDir = join(uploadsRoot, session.id);
    const [uploads, uploadNames] = await Promise.all([
      listSessionUploadPdfs(uploadDir),
      readUploadOriginalNames(uploadDir)
    ]);
    for (const file of uploads) {
      const summary = enrichSummary(file.absolute);
      if (summary) seenPaperIds.add(summary.paperId);
      seenPaths.add(process.platform === 'win32' ? file.absolute.toLowerCase() : file.absolute);
      const displayName = uploadNames[file.name] || file.name;
      const defaultTitle = displayName.replace(/\.pdf$/i, '');
      const summaryTitleIsHash = summary ? /^\d{10,}-[a-f0-9]{8,}$/i.test(summary.title) : false;
      items.push({
        source: 'upload',
        path: file.absolute,
        name: displayName,
        title: summary && !summaryTitleIsHash ? summary.title : defaultTitle,
        size: file.size,
        mtime: file.mtime,
        ...(summary ? {
          paperId: summary.paperId,
          annotationCount: summary.annotationCount,
          lastPage: summary.lastPage,
          ...(summary.pageCount !== undefined ? { pageCount: summary.pageCount } : {})
        } : { annotationCount: 0 })
      });
    }

    const workspacePdfs = await scanWorkspacePdfs(session.cwd);
    for (const file of workspacePdfs) {
      const normPath = process.platform === 'win32' ? file.absolute.toLowerCase() : file.absolute;
      if (seenPaths.has(normPath)) continue;
      seenPaths.add(normPath);
      const summary = enrichSummary(file.absolute);
      if (summary) seenPaperIds.add(summary.paperId);
      items.push({
        source: 'workspace',
        path: file.relative,
        name: file.name,
        title: summary?.title ?? file.name.replace(/\.pdf$/i, ''),
        size: file.size,
        mtime: file.mtime,
        ...(summary ? {
          paperId: summary.paperId,
          annotationCount: summary.annotationCount,
          lastPage: summary.lastPage,
          ...(summary.pageCount !== undefined ? { pageCount: summary.pageCount } : {})
        } : { annotationCount: 0 })
      });
    }

    const recent = await store.listRecentEntries(40, role === 'session' ? session.id : undefined);
    for (const entry of recent) {
      if (seenPaperIds.has(entry.paperId)) continue;
      const readablePath = (entry.pinnedPath && existsSync(entry.pinnedPath))
        ? entry.pinnedPath
        : (entry.lastPath && existsSync(entry.lastPath) ? entry.lastPath : undefined);
      if (!readablePath) continue;
      seenPaperIds.add(entry.paperId);
      items.push({
        source: 'library',
        path: entry.lastPath,
        name: entry.fileName,
        title: entry.title,
        size: entry.size,
        mtime: entry.updatedAt,
        paperId: entry.paperId,
        annotationCount: entry.annotationCount,
        lastPage: entry.lastPage,
        ...(entry.pageCount !== undefined ? { pageCount: entry.pageCount } : {})
      });
    }

    return { items };
  });

  /** 打开指定路径或 paperId 的 PDF：计算内容哈希、持久化上传副本并返回标注和阅读进度。 */
  app.post<{ Params: { id: string }; Body: { path?: string; paperId?: string; title?: string } }>('/api/sessions/:id/papers/open', async request => {
    const session = await runtime.getSession(request.params.id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
    if (session.sshHost) {
      throw new RuntimeError('REMOTE_SESSION_UNSUPPORTED', `SSH 远端会话（${session.sshHost}）暂不支持本机 PDF 阅读`, 400);
    }
    const role = getRole(request);
    const body = request.body ?? {};

    if (body.paperId && !body.path) {
      const resolved = await store.resolveReadablePdfPath(body.paperId);
      if (!resolved) throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献或其 PDF 文件已被移走', 404);
      if (role === 'session' && !sessionMayReadPaper(resolved.record, session.id)) {
        throw new RuntimeError('FORBIDDEN', '会话分享链接只能打开本会话的文献', 403);
      }
      return {
        paper: resolved.record,
        fileUrl: fileUrlFor(session.id, resolved.record.paperId)
      };
    }

    if (!body.path) {
      throw new RuntimeError('INVALID_PATH', '缺少 path 或 paperId 参数', 400);
    }

    let resolvedPath: { absolute: string; isUpload: boolean };
    try {
      resolvedPath = resolveAllowedPdfPath({
        userPath: body.path,
        cwd: session.cwd,
        sessionId: session.id,
        role
      });
    } catch (error) {
      // 如果原始上传路径已过期但 paperId 已有持久化副本，自动兜底到 pinned 副本。
      if (body.paperId) {
        const fallback = await store.resolveReadablePdfPath(body.paperId);
        if (fallback && (role === 'master' || sessionMayReadPaper(fallback.record, session.id))) {
          return {
            paper: fallback.record,
            fileUrl: fileUrlFor(session.id, fallback.record.paperId)
          };
        }
      }
      throw error;
    }

    let uploadOriginalName: string | undefined;
    if (resolvedPath.isUpload) {
      const uploadNames = await readUploadOriginalNames(join(uploadsRoot, session.id));
      uploadOriginalName = uploadNames[basename(resolvedPath.absolute)];
    }

    const paper = await store.openPaper({
      filePath: resolvedPath.absolute,
      ...(uploadOriginalName ? { fileName: uploadOriginalName } : {}),
      ...(body.title ? { title: body.title } : uploadOriginalName ? { title: uploadOriginalName.replace(/\.pdf$/i, '') } : {}),
      sessionId: session.id,
      pinCopy: resolvedPath.isUpload
    });
    return {
      paper,
      fileUrl: fileUrlFor(session.id, paper.paperId)
    };
  });

  app.get<{ Params: { id: string; paperId: string } }>('/api/sessions/:id/papers/:paperId', async request => {
    const session = await runtime.getSession(request.params.id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
    const role = getRole(request);
    const paper = await store.getPaper(request.params.paperId);
    if (!paper) throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献记录', 404);
    if (role === 'session' && !sessionMayReadPaper(paper, session.id)) {
      throw new RuntimeError('FORBIDDEN', '会话分享链接只能访问本会话文献', 403);
    }
    return {
      paper,
      fileUrl: fileUrlFor(session.id, paper.paperId)
    };
  });

  /** 流式返回 PDF 二进制（带 ETag / 304，pdf.js 加载不重复下载）。 */
  app.get<{ Params: { id: string; paperId: string } }>('/api/sessions/:id/papers/:paperId/file', async (request, reply) => {
    const session = await runtime.getSession(request.params.id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
    const role = getRole(request);
    const resolved = await store.resolveReadablePdfPath(request.params.paperId);
    if (!resolved) throw new RuntimeError('PAPER_NOT_FOUND', 'PDF 文件不存在或已被移除', 404);
    if (role === 'session' && !sessionMayReadPaper(resolved.record, session.id)) {
      throw new RuntimeError('FORBIDDEN', '会话分享链接只能访问本会话文献', 403);
    }
    if (isSensitivePath(resolved.path)) {
      throw new RuntimeError('SENSITIVE_FILE_BLOCKED', '禁止访问敏感文件', 403);
    }
    const info = await stat(resolved.path);
    const etag = `"paper-${resolved.record.paperId}-${info.size}-${Math.trunc(info.mtimeMs)}"`;
    reply.header('ETag', etag);
    reply.header('Cache-Control', 'private, max-age=3600');
    reply.header('X-Content-Type-Options', 'nosniff');
    if (request.headers['if-none-match'] === etag) {
      return reply.code(304).send();
    }
    const safeName = basename(resolved.record.fileName || `${resolved.record.paperId}.pdf`).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    reply.header('Content-Type', 'application/pdf');
    reply.header('Content-Length', String(info.size));
    reply.header('Content-Disposition', `inline; filename="${safeName}"`);
    return reply.send(createReadStream(resolved.path));
  });

  /** 导出写入标准 PDF /Annot 层的带批注 PDF（兼容 Zotero 6/7 原生导入与主流阅读器）。 */
  app.get<{ Params: { id: string; paperId: string } }>('/api/sessions/:id/papers/:paperId/export-pdf', async (request, reply) => {
    const session = await runtime.getSession(request.params.id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
    const role = getRole(request);
    const resolved = await store.resolveReadablePdfPath(request.params.paperId);
    if (!resolved) throw new RuntimeError('PAPER_NOT_FOUND', 'PDF 文件不存在或已被移除', 404);
    if (role === 'session' && !sessionMayReadPaper(resolved.record, session.id)) {
      throw new RuntimeError('FORBIDDEN', '会话分享链接只能导出本会话文献', 403);
    }
    if (isSensitivePath(resolved.path)) {
      throw new RuntimeError('SENSITIVE_FILE_BLOCKED', '禁止访问敏感文件', 403);
    }
    const rawBytes = await readFile(resolved.path);
    const exported = await exportAnnotatedPdf(rawBytes, resolved.record.annotations);
    const baseTitle = (resolved.record.title || resolved.record.paperId).replace(/[\\/:*?"<>|]/g, '_').trim() || resolved.record.paperId;
    const downloadName = `${baseTitle}-annotated.pdf`;
    const safeAscii = downloadName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    reply.header('Content-Type', 'application/pdf');
    reply.header('Content-Length', String(exported.byteLength));
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Disposition', `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`);
    return reply.send(Buffer.from(exported));
  });

  app.patch<{ Params: { id: string; paperId: string }; Body: UpdateReadingStateInput }>(
    '/api/sessions/:id/papers/:paperId/state',
    async request => {
      const session = await runtime.getSession(request.params.id);
      if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
      const role = getRole(request);
      const existing = await store.getPaper(request.params.paperId);
      if (!existing) throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献记录', 404);
      if (role === 'session' && !sessionMayReadPaper(existing, session.id)) {
        throw new RuntimeError('FORBIDDEN', '无权修改该文献状态', 403);
      }
      const paper = await store.updateReadingState(request.params.paperId, request.body ?? {});
      return { paper };
    }
  );

  app.post<{ Params: { id: string; paperId: string }; Body: CreateAnnotationInput }>(
    '/api/sessions/:id/papers/:paperId/annotations',
    async (request, reply) => {
      const session = await runtime.getSession(request.params.id);
      if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
      const role = getRole(request);
      const existing = await store.getPaper(request.params.paperId);
      if (!existing) throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献记录', 404);
      if (role === 'session' && !sessionMayReadPaper(existing, session.id)) {
        throw new RuntimeError('FORBIDDEN', '无权为该文献添加标注', 403);
      }
      const result = await store.createAnnotation(request.params.paperId, request.body ?? ({} as CreateAnnotationInput));
      return reply.code(201).send(result);
    }
  );

  app.patch<{ Params: { id: string; paperId: string; annotationId: string }; Body: UpdateAnnotationInput }>(
    '/api/sessions/:id/papers/:paperId/annotations/:annotationId',
    async request => {
      const session = await runtime.getSession(request.params.id);
      if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
      const role = getRole(request);
      const existing = await store.getPaper(request.params.paperId);
      if (!existing) throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献记录', 404);
      if (role === 'session' && !sessionMayReadPaper(existing, session.id)) {
        throw new RuntimeError('FORBIDDEN', '无权修改该标注', 403);
      }
      return store.updateAnnotation(request.params.paperId, request.params.annotationId, request.body ?? {});
    }
  );

  app.delete<{ Params: { id: string; paperId: string; annotationId: string } }>(
    '/api/sessions/:id/papers/:paperId/annotations/:annotationId',
    async request => {
      const session = await runtime.getSession(request.params.id);
      if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
      const role = getRole(request);
      const existing = await store.getPaper(request.params.paperId);
      if (!existing) throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献记录', 404);
      if (role === 'session' && !sessionMayReadPaper(existing, session.id)) {
        throw new RuntimeError('FORBIDDEN', '无权删除该标注', 403);
      }
      return store.deleteAnnotation(request.params.paperId, request.params.annotationId);
    }
  );

  /** 原地划词流式翻译（直连平台模型端点，不污染左侧对话历史，也不落盘）。 */
  app.post<{
    Params: { id: string };
    Body: { text?: string; title?: string; page?: number };
  }>('/api/sessions/:id/papers/translate/stream', async (request, reply) => {
    const session = await runtime.getSession(request.params.id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
    const text = (request.body?.text ?? '').trim();
    if (!text) throw new RuntimeError('INVALID_TEXT', '翻译文本不能为空', 400);
    if (text.length > 8000) throw new RuntimeError('INVALID_TEXT', '选段过长（最多 8000 字符）', 400);

    const stream = openSseStream({
      request,
      reply,
      streams: options?.streams,
      closeOnRequestClose: false,
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      initialPayload: false,
      heartbeatMs: 0
    });
    if (stream.isClosed()) return;

    const send = (event: string, data: unknown) => {
      stream.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const llmService = options?.llmService;
    if (!llmService) {
      send('failed', { code: 'LLM_NOT_CONFIGURED', message: '尚未配置模型端点，请先在「设置 → 模型端点」配置。' });
      stream.end();
      return;
    }

    const contextLine = request.body?.title
      ? `文献：《${request.body.title}》${request.body.page ? `（第 ${request.body.page} 页）` : ''}\n\n`
      : '';

    try {
      const result = await llmService.run({
        systemPrompt:
          '你是精准的学术与技术文献翻译助手。请将用户提供的选段直接翻译为自然、准确的简体中文（若原文以中文为主则译为地道英文）。保留专业术语（关键术语可括号附英文原词）与数学符号/变量，不要输出开场白、说明或多余符号，只输出译文。',
        prompt: `${contextLine}${text}`,
        temperature: 0.2,
        timeoutMs: 30_000,
        onDelta: delta => send('delta', { text: delta })
      });
      send('done', { text: result.text, model: result.model });
    } catch (error) {
      const runtimeError = error as { code?: string; message?: string };
      send('failed', {
        code: runtimeError?.code ?? 'LLM_ERROR',
        message: runtimeError?.message ?? String(error)
      });
    } finally {
      stream.end();
    }
  });
}
