import Fastify from 'fastify';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName } from 'pdf-lib';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RuntimeError } from '@agent-dock/agent-dock-shared';
import { expandPaperReadingAgentPrompt, registerPaperReadingRoutes } from './routes.js';
import { PaperReadingStore } from './store.js';

const MINIMAL_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\nxref\n0 3\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \ntrailer << /Size 3 /Root 1 0 R >>\nstartxref\n109\n%%EOF\n',
  'latin1'
);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeApp(sessionCwd: string, homeDir: string, role: 'master' | 'session' = 'master') {
  const app = Fastify();
  app.addHook('onRequest', async request => {
    (request as unknown as { webClaim?: { kind: 'master' | 'session' } }).webClaim = { kind: role };
  });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof RuntimeError) {
      return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
    }
    return reply.code(500).send({ error: { code: 'INTERNAL_ERROR', message: String(error) } });
  });
  const runtime = {
    async getSession(id: string) {
      if (id !== 'ses-1') return undefined;
      return { id: 'ses-1', cwd: sessionCwd };
    }
  } as any;
  const store = new PaperReadingStore(join(homeDir, '.agentdock', 'paper-reading'));
  return { app, runtime, store };
}

describe('PaperReadingStore & routes', () => {
  it('deduplicates identical PDFs by content hash and preserves annotations across paths', async () => {
    const homeDir = makeTempDir('paper-home-');
    const ws = makeTempDir('paper-ws-');
    const pdfA = join(ws, 'paper-a.pdf');
    const pdfB = join(ws, 'paper-b.pdf');
    writeFileSync(pdfA, MINIMAL_PDF);
    writeFileSync(pdfB, MINIMAL_PDF);

    const store = new PaperReadingStore(join(homeDir, '.agentdock', 'paper-reading'));
    const openedA = await store.openPaper({ filePath: pdfA, title: 'MapReduce (2004)', sessionId: 'ses-1' });
    const created = await store.createAnnotation(openedA.paperId, {
      kind: 'highlight',
      color: 'yellow',
      page: 1,
      quote: 'MapReduce is a programming model',
      comment: 'Core definition',
      tags: ['distributed', 'core'],
      rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.04 }]
    });
    expect(created.annotation.color).toBe('yellow');
    expect(created.paper.annotations).toHaveLength(1);

    // Opening the exact same PDF from a different path retains all annotations
    const openedB = await store.openPaper({ filePath: pdfB, sessionId: 'ses-2' });
    expect(openedB.paperId).toBe(openedA.paperId);
    expect(openedB.annotations).toHaveLength(1);
    expect(openedB.annotations[0]!.quote).toBe('MapReduce is a programming model');
  });

  it('serializes concurrent annotation writes without losing updates', async () => {
    const homeDir = makeTempDir('paper-lock-home-');
    const ws = makeTempDir('paper-lock-ws-');
    const pdfPath = join(ws, 'concurrent.pdf');
    writeFileSync(pdfPath, MINIMAL_PDF);

    const store = new PaperReadingStore(join(homeDir, '.agentdock', 'paper-reading'));
    const opened = await store.openPaper({ filePath: pdfPath, sessionId: 'ses-1' });

    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        store.createAnnotation(opened.paperId, {
          kind: 'highlight',
          color: idx % 2 === 0 ? 'yellow' : 'blue',
          page: idx + 1,
          quote: `Highlight ${idx}`,
          comment: `Note ${idx}`,
          rects: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.03 }]
        })
      )
    );

    const reloaded = await store.getPaper(opened.paperId);
    expect(reloaded?.annotations).toHaveLength(12);
  });

  it('pins uploaded PDFs so they remain readable even if the temporary upload is deleted', async () => {
    const homeDir = makeTempDir('paper-pin-home-');
    const ws = makeTempDir('paper-pin-ws-');
    const uploadDir = join(homeDir, '.agentdock', 'uploads', 'ses-1');
    mkdirSync(uploadDir, { recursive: true });
    const uploadedPdf = join(uploadDir, '1796472865855-abcdef123456.pdf');
    writeFileSync(uploadedPdf, MINIMAL_PDF);

    const { app, runtime, store } = createFakeApp(ws, homeDir);
    await registerPaperReadingRoutes(app, runtime, { store, homeDir });

    const openRes = await app.inject({
      method: 'POST',
      url: '/api/sessions/ses-1/papers/open',
      payload: { path: uploadedPdf, title: 'Attention Is All You Need.pdf' }
    });
    expect(openRes.statusCode).toBe(200);
    const { paper, fileUrl } = openRes.json();
    expect(paper.title).toBe('Attention Is All You Need.pdf');
    expect(paper.pinnedPath).toBeTruthy();

    // Remove the original temporary upload (simulating 7-day upload GC)
    rmSync(uploadedPdf);

    // Streaming the PDF still works from the pinned durable copy
    const fileRes = await app.inject({ method: 'GET', url: fileUrl });
    expect(fileRes.statusCode).toBe(200);
    expect(fileRes.headers['content-type']).toBe('application/pdf');
    expect(fileRes.rawPayload.equals(MINIMAL_PDF)).toBe(true);

    // ETag conditional request returns 304
    const etag = fileRes.headers.etag;
    const cachedRes = await app.inject({
      method: 'GET',
      url: fileUrl,
      headers: { 'if-none-match': String(etag) }
    });
    expect(cachedRes.statusCode).toBe(304);

    await app.close();
  });

  it('supports full annotation CRUD, reading state persistence, and session PDF discovery', async () => {
    const homeDir = makeTempDir('paper-crud-home-');
    const ws = makeTempDir('paper-crud-ws-');
    mkdirSync(join(ws, 'papers'), { recursive: true });
    writeFileSync(join(ws, 'papers', 'transformer.pdf'), MINIMAL_PDF);

    const { app, runtime, store } = createFakeApp(ws, homeDir);
    await registerPaperReadingRoutes(app, runtime, { store, homeDir });

    // Discover workspace PDF
    const listRes = await app.inject({ method: 'GET', url: '/api/sessions/ses-1/papers' });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json();
    expect(listBody.items).toHaveLength(1);
    expect(listBody.items[0].source).toBe('workspace');
    expect(listBody.items[0].path).toBe('papers/transformer.pdf');

    // Open PDF
    const openRes = await app.inject({
      method: 'POST',
      url: '/api/sessions/ses-1/papers/open',
      payload: { path: 'papers/transformer.pdf' }
    });
    expect(openRes.statusCode).toBe(200);
    const { paper } = openRes.json();

    // Create annotation
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/ses-1/papers/${paper.paperId}/annotations`,
      payload: {
        kind: 'highlight',
        color: 'green',
        page: 2,
        quote: 'Scaled Dot-Product Attention',
        comment: 'Key formula',
        tags: ['attention'],
        rects: [{ x: 0.12, y: 0.3, w: 0.4, h: 0.03 }]
      }
    });
    expect(createRes.statusCode).toBe(201);
    const annId = createRes.json().annotation.id;

    // Update annotation
    const updateRes = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/ses-1/papers/${paper.paperId}/annotations/${annId}`,
      payload: { color: 'purple', comment: 'Updated insight', tags: ['attention', 'key'] }
    });
    expect(updateRes.statusCode).toBe(200);
    expect(updateRes.json().annotation.color).toBe('purple');
    expect(updateRes.json().annotation.comment).toBe('Updated insight');
    expect(updateRes.json().annotation.tags).toEqual(['attention', 'key']);

    // Update reading state
    const stateRes = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/ses-1/papers/${paper.paperId}/state`,
      payload: { lastPage: 5, pageCount: 15, zoom: 1.25, darkMode: true }
    });
    expect(stateRes.statusCode).toBe(200);
    expect(stateRes.json().paper.readingState.lastPage).toBe(5);
    expect(stateRes.json().paper.readingState.darkMode).toBe(true);
    expect(stateRes.json().paper.pageCount).toBe(15);

    // List again shows enriched annotation count and progress
    const listRes2 = await app.inject({ method: 'GET', url: '/api/sessions/ses-1/papers' });
    expect(listRes2.json().items[0].annotationCount).toBe(1);
    expect(listRes2.json().items[0].lastPage).toBe(5);
    expect(listRes2.json().items[0].pageCount).toBe(15);

    // Delete annotation
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/sessions/ses-1/papers/${paper.paperId}/annotations/${annId}`
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().deleted).toBe(true);
    expect(delRes.json().paper.annotations).toHaveLength(0);

    await app.close();
  });

  it('rejects non-PDF files, path traversal, and unauthorized session paths', async () => {
    const homeDir = makeTempDir('paper-sec-home-');
    const ws = makeTempDir('paper-sec-ws-');
    const outside = makeTempDir('paper-sec-outside-');
    writeFileSync(join(ws, 'notes.txt'), 'not a pdf');
    writeFileSync(join(outside, 'secret.pdf'), MINIMAL_PDF);

    const { app, runtime, store } = createFakeApp(ws, homeDir, 'session');
    await registerPaperReadingRoutes(app, runtime, { store, homeDir });

    const nonPdfRes = await app.inject({
      method: 'POST',
      url: '/api/sessions/ses-1/papers/open',
      payload: { path: 'notes.txt' }
    });
    expect(nonPdfRes.statusCode).toBe(400);

    const traversalRes = await app.inject({
      method: 'POST',
      url: '/api/sessions/ses-1/papers/open',
      payload: { path: '../secret.pdf' }
    });
    expect(traversalRes.statusCode).toBe(400);

    const outsideRes = await app.inject({
      method: 'POST',
      url: '/api/sessions/ses-1/papers/open',
      payload: { path: join(outside, 'secret.pdf') }
    });
    expect(outsideRes.statusCode).toBe(403);

    await app.close();
  });

  it('exports Zotero-compatible standard PDF /Highlight and /Underline annotations with UTF-16 Chinese comments', async () => {
    const homeDir = makeTempDir('paper-exp-home-');
    const ws = makeTempDir('paper-exp-ws-');
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const pdfPath = join(ws, 'sample-export.pdf');
    writeFileSync(pdfPath, await doc.save());

    const { app, runtime, store } = createFakeApp(ws, homeDir);
    await registerPaperReadingRoutes(app, runtime, { store, homeDir });

    const openRes = await app.inject({
      method: 'POST',
      url: '/api/sessions/ses-1/papers/open',
      payload: { path: 'sample-export.pdf', title: 'Transformer 论文' }
    });
    const { paper } = openRes.json();

    await app.inject({
      method: 'POST',
      url: `/api/sessions/ses-1/papers/${paper.paperId}/annotations`,
      payload: {
        kind: 'highlight',
        color: 'green',
        page: 1,
        quote: 'Attention Is All You Need',
        comment: '仅靠注意力机制建模全局依赖',
        tags: ['Transformer'],
        rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.03 }]
      }
    });
    await app.inject({
      method: 'POST',
      url: `/api/sessions/ses-1/papers/${paper.paperId}/annotations`,
      payload: {
        kind: 'underline',
        color: 'blue',
        page: 1,
        quote: '28.4 BLEU',
        comment: '',
        rects: [{ x: 0.15, y: 0.4, w: 0.25, h: 0.025 }]
      }
    });

    const expRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/ses-1/papers/${paper.paperId}/export-pdf`
    });
    expect(expRes.statusCode).toBe(200);
    expect(expRes.headers['content-type']).toBe('application/pdf');
    expect(expRes.headers['content-disposition']).toContain('annotated.pdf');

    const reloaded = await PDFDocument.load(expRes.rawPayload);
    const page0 = reloaded.getPages()[0]!;
    const annots = page0.node.lookup(PDFName.of('Annots'), PDFArray);
    expect(annots.size()).toBe(2);

    const a0 = reloaded.context.lookup(annots.get(0), PDFDict);
    expect(a0.get(PDFName.of('Subtype'))).toBe(PDFName.of('Highlight'));
    const contents0 = a0.get(PDFName.of('Contents')) as PDFHexString;
    expect(contents0.decodeText()).toContain('仅靠注意力机制建模全局依赖');
    expect(contents0.decodeText()).toContain('#Transformer');
    const quads0 = a0.lookup(PDFName.of('QuadPoints'), PDFArray);
    expect(quads0.size()).toBe(8);

    const a1 = reloaded.context.lookup(annots.get(1), PDFDict);
    expect(a1.get(PDFName.of('Subtype'))).toBe(PDFName.of('Underline'));

    await app.close();
  });

  it('expands [paper:<paperId>] into [文件] <path> for agentPrompt while enforcing session ownership', async () => {
    const dir = makeTempDir('paper-expand-');
    const store = new PaperReadingStore(join(dir, 'store'));
    const pdfPath = join(dir, 'attention.pdf');
    writeFileSync(pdfPath, MINIMAL_PDF);
    const paper = await store.openPaper({ filePath: pdfPath, sessionId: 'ses-1', pinCopy: true });

    const userPrompt = `[阅读模式] 文档：Attention（第 3 页） [paper:${paper.paperId}]\n\n> quoted\n\n请解释`;
    const expanded = await expandPaperReadingAgentPrompt(store, 'ses-1', 'master', userPrompt);
    expect(expanded).toBeDefined();
    expect(expanded!.startsWith('[文件] ')).toBe(true);
    expect(expanded).toContain(userPrompt);

    // Session token for another session must not expand another session's paper
    const blocked = await expandPaperReadingAgentPrompt(store, 'ses-other', 'session', userPrompt);
    expect(blocked).toBeUndefined();

    // Normal prompt without [paper:...] stays untouched
    const normal = await expandPaperReadingAgentPrompt(store, 'ses-1', 'master', 'hello world');
    expect(normal).toBeUndefined();
  });
});
