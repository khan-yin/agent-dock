import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { RuntimeError } from '@agent-dock/agent-dock-shared';
import {
  ANNOTATION_COLORS,
  ANNOTATION_KINDS,
  type AnnotationColor,
  type AnnotationKind,
  type CreateAnnotationInput,
  type NormalizedRect,
  type PaperAnnotation,
  type PaperDocumentRecord,
  type UpdateAnnotationInput,
  type UpdateReadingStateInput
} from './types.js';

const MAX_QUOTE_CHARS = 4000;
const MAX_COMMENT_CHARS = 20000;
const MAX_TAGS = 20;
const MAX_TAG_LENGTH = 48;
const MAX_RECTS = 120;
const MAX_ANNOTATIONS_PER_PAPER = 2000;
const MAX_PDF_BYTES = 80 * 1024 * 1024;

interface PaperIndexEntry {
  paperId: string;
  title: string;
  fileName: string;
  size: number;
  pageCount?: number;
  lastPath: string;
  lastSessionId?: string;
  grantedSessionIds?: string[];
  pinnedPath?: string;
  annotationCount: number;
  lastPage: number;
  updatedAt: string;
}

interface PaperIndexFile {
  version: 1;
  byPath: Record<string, string>;
  papers: Record<string, PaperIndexEntry>;
}

const colorSet = new Set<string>(ANNOTATION_COLORS);
const kindSet = new Set<string>(ANNOTATION_KINDS);

function emptyIndex(): PaperIndexFile {
  return { version: 1, byPath: {}, papers: {} };
}

function normalizePathKey(filePath: string): string {
  const resolved = resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isGeneratedUploadFilename(name: string): boolean {
  return /^\d{10,}-[a-f0-9]{8,}\.pdf$/i.test(name);
}

function defaultTitleFromName(name: string): string {
  return name.replace(/\.pdf$/i, '').trim() || name || 'Untitled PDF';
}

function clampUnit(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(1, Math.max(0, Math.round(n * 10000) / 10000));
}

function normalizeRects(raw: unknown): NormalizedRect[] {
  if (!Array.isArray(raw)) return [];
  const rects: NormalizedRect[] = [];
  for (const item of raw) {
    if (rects.length >= MAX_RECTS) break;
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const x = clampUnit(o.x);
    const y = clampUnit(o.y);
    const w = clampUnit(o.w);
    const h = clampUnit(o.h);
    if (x === null || y === null || w === null || h === null) continue;
    if (w <= 0 || h <= 0) continue;
    rects.push({ x, y, w, h });
  }
  return rects;
}

function normalizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const item of raw) {
    if (tags.length >= MAX_TAGS) break;
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().slice(0, MAX_TAG_LENGTH);
    if (!cleaned || seen.has(cleaned.toLowerCase())) continue;
    seen.add(cleaned.toLowerCase());
    tags.push(cleaned);
  }
  return tags;
}

function normalizeColor(raw: unknown, fallback: AnnotationColor = 'yellow'): AnnotationColor {
  return typeof raw === 'string' && colorSet.has(raw) ? (raw as AnnotationColor) : fallback;
}

function normalizeKind(raw: unknown, fallback: AnnotationKind = 'highlight'): AnnotationKind {
  return typeof raw === 'string' && kindSet.has(raw) ? (raw as AnnotationKind) : fallback;
}

function normalizeTextOffset(raw: unknown): { start: number; end: number } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const start = Math.trunc(Number(o.start));
  const end = Math.trunc(Number(o.end));
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return undefined;
  return { start, end };
}

function normalizePageNumber(raw: unknown, fallback = 1): number {
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n) || n < 1 || n > 100000) return fallback;
  return n;
}

/**
 * 文献 JSON 是提交结果。索引只是派生目录：替换失败时重建一次，
 * 重建仍失败也不要把已经写好的批注报成可重试的创建失败（重试会再追加一条）。
 */
export async function commitRecordThenIndex(
  writeRecord: () => Promise<void>,
  updateIndex: () => Promise<void>,
  rebuildIndex: () => Promise<void>
): Promise<'indexed' | 'rebuilt' | 'record-only'> {
  await writeRecord();
  try {
    await updateIndex();
    return 'indexed';
  } catch {
    try {
      await rebuildIndex();
      return 'rebuilt';
    } catch {
      return 'record-only';
    }
  }
}

/** 会话分享链接能否读取这篇文献。旧记录没有授权列表时，仍认 lastSessionId。 */
export function sessionMayReadPaper(
  record: { lastSessionId?: string; grantedSessionIds?: string[] },
  sessionId: string
): boolean {
  if (record.grantedSessionIds && record.grantedSessionIds.length > 0) {
    return record.grantedSessionIds.includes(sessionId);
  }
  return record.lastSessionId === sessionId;
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  await writeFile(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await rename(tmpPath, filePath);
}

function isValidPaperId(paperId: string): boolean {
  return /^[a-f0-9]{16,64}$/.test(paperId);
}

export class PaperReadingStore {
  readonly rootDir: string;
  readonly papersDir: string;
  readonly filesDir: string;
  readonly indexPath: string;
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(rootDir?: string) {
    this.rootDir = rootDir ?? join(homedir(), '.agentdock', 'paper-reading');
    this.papersDir = join(this.rootDir, 'papers');
    this.filesDir = join(this.rootDir, 'files');
    this.indexPath = join(this.rootDir, 'index.json');
  }

  private withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    const tracked = next.finally(() => {
      if (this.locks.get(key) === tracked) this.locks.delete(key);
    });
    this.locks.set(key, tracked);
    return next;
  }

  private paperFilePath(paperId: string): string {
    if (!isValidPaperId(paperId)) {
      throw new RuntimeError('INVALID_PAPER_ID', '无效的文献标识', 400);
    }
    return join(this.papersDir, `${paperId}.json`);
  }

  pinnedPdfPath(paperId: string): string {
    if (!isValidPaperId(paperId)) {
      throw new RuntimeError('INVALID_PAPER_ID', '无效的文献标识', 400);
    }
    return join(this.filesDir, `${paperId}.pdf`);
  }

  private paperIdForBytes(bytes: Buffer): string {
    return createHash('sha256').update(bytes).digest('hex').slice(0, 24);
  }

  private toIndexEntry(record: PaperDocumentRecord): PaperIndexEntry {
    return {
      paperId: record.paperId,
      title: record.title,
      fileName: record.fileName,
      size: record.size,
      ...(record.pageCount !== undefined ? { pageCount: record.pageCount } : {}),
      lastPath: record.lastPath,
      ...(record.lastSessionId ? { lastSessionId: record.lastSessionId } : {}),
      ...(record.grantedSessionIds?.length ? { grantedSessionIds: record.grantedSessionIds } : {}),
      ...(record.pinnedPath ? { pinnedPath: record.pinnedPath } : {}),
      annotationCount: record.annotations.length,
      lastPage: record.readingState.lastPage,
      updatedAt: record.updatedAt
    };
  }

  private async commitRecord(record: PaperDocumentRecord): Promise<void> {
    await commitRecordThenIndex(
      () => writeJsonAtomic(this.paperFilePath(record.paperId), record),
      () => this.upsertIndexEntry(record),
      () => this.rebuildIndex()
    );
  }

  /** 用已落盘的文献记录重建索引。索引损坏或替换失败后，列表可以据此恢复。 */
  async rebuildIndex(): Promise<void> {
    await this.withLock('__index__', async () => {
      const papers: Record<string, PaperIndexEntry> = {};
      const byPath: Record<string, string> = {};
      let names: string[] = [];
      try {
        names = await readdir(this.papersDir);
      } catch {
        names = [];
      }
      for (const name of names) {
        if (!name.endsWith('.json') || name.includes('.tmp-')) continue;
        const record = await this.getPaper(name.slice(0, -'.json'.length));
        if (!record) continue;
        papers[record.paperId] = this.toIndexEntry(record);
        byPath[normalizePathKey(record.lastPath)] = record.paperId;
        for (const sourcePath of Object.values(record.sessionPaths ?? {})) {
          if (sourcePath) byPath[normalizePathKey(sourcePath)] = record.paperId;
        }
        if (record.pinnedPath) byPath[normalizePathKey(record.pinnedPath)] = record.paperId;
      }
      await writeJsonAtomic(this.indexPath, { version: 1, byPath, papers });
    });
  }

  private async writePinnedCopy(paperId: string, bytes: Buffer): Promise<string> {
    const targetPinned = this.pinnedPdfPath(paperId);
    await mkdir(this.filesDir, { recursive: true });
    let matches = false;
    if (existsSync(targetPinned)) {
      const pinStat = await stat(targetPinned);
      matches = pinStat.size === bytes.length;
    }
    if (!matches) {
      const tmpPdf = `${targetPinned}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
      await writeFile(tmpPdf, bytes);
      await rename(tmpPdf, targetPinned);
    }
    return targetPinned;
  }

  private async readIndex(): Promise<PaperIndexFile> {
    try {
      const raw = await readFile(this.indexPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PaperIndexFile>;
      return {
        version: 1,
        byPath: parsed.byPath && typeof parsed.byPath === 'object' ? parsed.byPath : {},
        papers: parsed.papers && typeof parsed.papers === 'object' ? parsed.papers : {}
      };
    } catch {
      return emptyIndex();
    }
  }

  private async upsertIndexEntry(record: PaperDocumentRecord): Promise<void> {
    await this.withLock('__index__', async () => {
      const index = await this.readIndex();
      index.byPath[normalizePathKey(record.lastPath)] = record.paperId;
      for (const sourcePath of Object.values(record.sessionPaths ?? {})) {
        if (sourcePath) index.byPath[normalizePathKey(sourcePath)] = record.paperId;
      }
      if (record.pinnedPath) {
        index.byPath[normalizePathKey(record.pinnedPath)] = record.paperId;
      }
      index.papers[record.paperId] = this.toIndexEntry(record);
      await writeJsonAtomic(this.indexPath, index);
    });
  }

  async readIndexSnapshot(): Promise<PaperIndexFile> {
    return this.readIndex();
  }

  async lookupSummaryByPath(filePath: string): Promise<PaperIndexEntry | undefined> {
    const index = await this.readIndex();
    const paperId = index.byPath[normalizePathKey(filePath)];
    return paperId ? index.papers[paperId] : undefined;
  }

  async listRecentEntries(limit = 30, sessionId?: string): Promise<PaperIndexEntry[]> {
    const index = await this.readIndex();
    const entries = Object.values(index.papers).filter(entry =>
      !sessionId || sessionMayReadPaper(entry, sessionId)
    );
    entries.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    return entries.slice(0, Math.max(1, limit));
  }

  async getPaper(paperId: string): Promise<PaperDocumentRecord | undefined> {
    if (!isValidPaperId(paperId)) return undefined;
    try {
      const raw = await readFile(this.paperFilePath(paperId), 'utf8');
      const parsed = JSON.parse(raw) as PaperDocumentRecord;
      if (!parsed || typeof parsed !== 'object' || parsed.paperId !== paperId) return undefined;
      return {
        ...parsed,
        annotations: Array.isArray(parsed.annotations) ? parsed.annotations : [],
        readingState: parsed.readingState && typeof parsed.readingState === 'object'
          ? {
              lastPage: normalizePageNumber(parsed.readingState.lastPage, 1),
              ...(typeof parsed.readingState.zoom === 'number' && Number.isFinite(parsed.readingState.zoom) ? { zoom: parsed.readingState.zoom } : {}),
              ...(typeof parsed.readingState.darkMode === 'boolean' ? { darkMode: parsed.readingState.darkMode } : {}),
              updatedAt: typeof parsed.readingState.updatedAt === 'string' ? parsed.readingState.updatedAt : parsed.updatedAt
            }
          : { lastPage: 1, updatedAt: parsed.updatedAt }
      };
    } catch {
      return undefined;
    }
  }

  async openPaper(input: {
    filePath: string;
    title?: string;
    fileName?: string;
    sessionId?: string;
    pinCopy?: boolean;
  }): Promise<PaperDocumentRecord> {
    const info = await stat(input.filePath);
    if (!info.isFile()) {
      throw new RuntimeError('NOT_A_FILE', '目标不是 PDF 文件', 400);
    }
    if (info.size === 0) {
      throw new RuntimeError('INVALID_PDF', 'PDF 文件为空', 400);
    }
    if (info.size > MAX_PDF_BYTES) {
      throw new RuntimeError('PDF_TOO_LARGE', 'PDF 文件超过 80MB 上限', 413);
    }
    const bytes = await readFile(input.filePath);
    const header = bytes.subarray(0, 1024).toString('latin1');
    if (!header.includes('%PDF-')) {
      throw new RuntimeError('INVALID_PDF', '文件不是有效的 PDF 文档', 400);
    }
    const paperId = this.paperIdForBytes(bytes);
    const diskFileName = basename(input.filePath);
    const preferredFileName = input.fileName?.trim() || diskFileName;
    const rawRequestedTitle = input.title?.trim();
    const requestedTitle = rawRequestedTitle && !isGeneratedUploadFilename(`${rawRequestedTitle}.pdf`)
      ? rawRequestedTitle
      : (!isGeneratedUploadFilename(preferredFileName) ? defaultTitleFromName(preferredFileName) : undefined);

    return this.withLock(paperId, async () => {
      const now = new Date().toISOString();
      // 固定第一次读到并已哈希的字节。等锁期间源路径若被替换，不能再 copyFile 读到另一份内容。
      const pinnedPath = await this.writePinnedCopy(paperId, bytes);
      const existing = await this.getPaper(paperId);
      const sessionPaths = { ...(existing?.sessionPaths ?? {}) };
      if (input.sessionId) sessionPaths[input.sessionId] = input.filePath;
      const grantedSessionIds = [...new Set([
        ...(existing?.grantedSessionIds ?? []),
        ...(existing?.lastSessionId ? [existing.lastSessionId] : []),
        ...(input.sessionId ? [input.sessionId] : [])
      ])];
      // 已登记且仍存在的路径继续留给原会话；新工作区只追加自己的路径。
      const lastPath = existing?.lastPath && existsSync(existing.lastPath) ? existing.lastPath : input.filePath;
      let next: PaperDocumentRecord;
      if (existing) {
        const existingHasGeneratedTitle = isGeneratedUploadFilename(existing.fileName)
          || isGeneratedUploadFilename(`${existing.title}.pdf`)
          || existing.title === defaultTitleFromName(existing.fileName);
        const shouldUpgradeTitle = Boolean(requestedTitle && existingHasGeneratedTitle);
        const nextFileName = !isGeneratedUploadFilename(preferredFileName)
          ? preferredFileName
          : existing.fileName;
        next = {
          ...existing,
          title: shouldUpgradeTitle ? requestedTitle! : existing.title,
          fileName: nextFileName,
          size: bytes.length,
          lastPath,
          ...(input.sessionId ? { lastSessionId: input.sessionId } : {}),
          ...(grantedSessionIds.length ? { grantedSessionIds } : {}),
          ...(Object.keys(sessionPaths).length ? { sessionPaths } : {}),
          pinnedPath,
          updatedAt: now
        };
      } else {
        const initialTitle = requestedTitle || defaultTitleFromName(preferredFileName);
        next = {
          paperId,
          title: initialTitle,
          fileName: preferredFileName,
          size: bytes.length,
          lastPath,
          ...(input.sessionId ? { lastSessionId: input.sessionId } : {}),
          ...(grantedSessionIds.length ? { grantedSessionIds } : {}),
          ...(Object.keys(sessionPaths).length ? { sessionPaths } : {}),
          pinnedPath,
          readingState: {
            lastPage: 1,
            updatedAt: now
          },
          annotations: [],
          createdAt: now,
          updatedAt: now
        };
      }

      await this.commitRecord(next);
      return next;
    });
  }

  async resolveReadablePdfPath(paperId: string, sessionId?: string): Promise<{ path: string; record: PaperDocumentRecord } | undefined> {
    const record = await this.getPaper(paperId);
    if (!record) return undefined;
    const pinned = record.pinnedPath && existsSync(record.pinnedPath) ? record.pinnedPath : undefined;
    if (pinned) {
      const info = await stat(pinned);
      if (info.size !== record.size) {
        throw new RuntimeError('PAPER_CONTENT_CHANGED', 'PDF 内容已变化，请按路径重新打开以获取新的文献标识', 409);
      }
      return { path: pinned, record };
    }
    const candidates = [
      ...(sessionId && record.sessionPaths?.[sessionId] ? [record.sessionPaths[sessionId]] : []),
      ...(record.lastPath ? [record.lastPath] : [])
    ];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (!candidate || seen.has(candidate) || !existsSync(candidate)) continue;
      seen.add(candidate);
      const bytes = await readFile(candidate);
      if (this.paperIdForBytes(bytes) === paperId) return { path: candidate, record };
      throw new RuntimeError('PAPER_CONTENT_CHANGED', 'PDF 内容已变化，请按路径重新打开以获取新的文献标识', 409);
    }
    return undefined;
  }

  async updateReadingState(paperId: string, patch: UpdateReadingStateInput): Promise<PaperDocumentRecord> {
    return this.withLock(paperId, async () => {
      const existing = await this.getPaper(paperId);
      if (!existing) throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献记录', 404);
      const now = new Date().toISOString();
      const nextZoom = typeof patch.zoom === 'number' && Number.isFinite(patch.zoom)
        ? Math.min(4, Math.max(0.4, Math.round(patch.zoom * 100) / 100))
        : existing.readingState.zoom;
      const nextPageCount = patch.pageCount !== undefined
        ? normalizePageNumber(patch.pageCount, existing.pageCount ?? 1)
        : existing.pageCount;
      const nextTitle = typeof patch.title === 'string' && patch.title.trim()
        ? patch.title.trim().slice(0, 200)
        : existing.title;
      const next: PaperDocumentRecord = {
        ...existing,
        title: nextTitle,
        ...(nextPageCount !== undefined ? { pageCount: nextPageCount } : {}),
        readingState: {
          ...existing.readingState,
          ...(patch.lastPage !== undefined ? { lastPage: normalizePageNumber(patch.lastPage, existing.readingState.lastPage) } : {}),
          ...(nextZoom !== undefined ? { zoom: nextZoom } : {}),
          ...(typeof patch.darkMode === 'boolean' ? { darkMode: patch.darkMode } : {}),
          updatedAt: now
        },
        updatedAt: now
      };
      await this.commitRecord(next);
      return next;
    });
  }

  async createAnnotation(paperId: string, input: CreateAnnotationInput): Promise<{ annotation: PaperAnnotation; paper: PaperDocumentRecord }> {
    return this.withLock(paperId, async () => {
      const existing = await this.getPaper(paperId);
      if (!existing) throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献记录', 404);
      if (existing.annotations.length >= MAX_ANNOTATIONS_PER_PAPER) {
        throw new RuntimeError('TOO_MANY_ANNOTATIONS', `单篇文献标注数量已达上限（${MAX_ANNOTATIONS_PER_PAPER}）`, 400);
      }
      const quote = typeof input.quote === 'string' ? input.quote.trim().slice(0, MAX_QUOTE_CHARS) : '';
      const comment = typeof input.comment === 'string' ? input.comment.trim().slice(0, MAX_COMMENT_CHARS) : '';
      const rects = normalizeRects(input.rects);
      if (!quote && !comment && rects.length === 0) {
        throw new RuntimeError('INVALID_ANNOTATION', '标注至少需要选中文本、批注内容或位置区域', 400);
      }
      const now = new Date().toISOString();
      const textOffset = normalizeTextOffset(input.textOffset);
      const annotation: PaperAnnotation = {
        id: `ann-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
        kind: normalizeKind(input.kind, comment && !rects.length ? 'note' : 'highlight'),
        color: normalizeColor(input.color, 'yellow'),
        page: normalizePageNumber(input.page, 1),
        quote,
        comment,
        tags: normalizeTags(input.tags),
        rects,
        ...(textOffset ? { textOffset } : {}),
        createdAt: now,
        updatedAt: now
      };
      const next: PaperDocumentRecord = {
        ...existing,
        annotations: [...existing.annotations, annotation],
        updatedAt: now
      };
      await this.commitRecord(next);
      return { annotation, paper: next };
    });
  }

  async updateAnnotation(
    paperId: string,
    annotationId: string,
    patch: UpdateAnnotationInput
  ): Promise<{ annotation: PaperAnnotation; paper: PaperDocumentRecord }> {
    return this.withLock(paperId, async () => {
      const existing = await this.getPaper(paperId);
      if (!existing) throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献记录', 404);
      const index = existing.annotations.findIndex(item => item.id === annotationId);
      if (index < 0) throw new RuntimeError('ANNOTATION_NOT_FOUND', '未找到对应标注', 404);
      const prev = existing.annotations[index]!;
      const now = new Date().toISOString();
      const updated: PaperAnnotation = {
        ...prev,
        ...(patch.kind !== undefined ? { kind: normalizeKind(patch.kind, prev.kind) } : {}),
        ...(patch.color !== undefined ? { color: normalizeColor(patch.color, prev.color) } : {}),
        ...(patch.comment !== undefined ? { comment: String(patch.comment).trim().slice(0, MAX_COMMENT_CHARS) } : {}),
        ...(patch.tags !== undefined ? { tags: normalizeTags(patch.tags) } : {}),
        ...(patch.rects !== undefined ? { rects: normalizeRects(patch.rects) } : {}),
        updatedAt: now
      };
      const annotations = [...existing.annotations];
      annotations[index] = updated;
      const next: PaperDocumentRecord = {
        ...existing,
        annotations,
        updatedAt: now
      };
      await this.commitRecord(next);
      return { annotation: updated, paper: next };
    });
  }

  async deleteAnnotation(paperId: string, annotationId: string): Promise<{ deleted: boolean; paper: PaperDocumentRecord }> {
    return this.withLock(paperId, async () => {
      const existing = await this.getPaper(paperId);
      if (!existing) throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献记录', 404);
      const filtered = existing.annotations.filter(item => item.id !== annotationId);
      const deleted = filtered.length !== existing.annotations.length;
      if (!deleted) return { deleted: false, paper: existing };
      const now = new Date().toISOString();
      const next: PaperDocumentRecord = {
        ...existing,
        annotations: filtered,
        updatedAt: now
      };
      await this.commitRecord(next);
      return { deleted: true, paper: next };
    });
  }
}
