import { PDFArray, PDFDocument, PDFHexString, PDFName, PDFNumber, type PDFObject } from 'pdf-lib';
import type { AnnotationColor, PaperAnnotation } from './types.js';

/**
 * Zotero 官方 5 色 RGB（0..1），确保导出的 PDF 拖进 Zotero 6/7 后直接识别为对应的标准色系。
 */
const ZOTERO_RGB: Record<AnnotationColor, [number, number, number]> = {
  yellow: [1.0, 0.831, 0.0],     // #ffd400
  green: [0.373, 0.698, 0.212],  // #5fb236
  blue: [0.18, 0.659, 0.898],    // #2ea8e5
  pink: [1.0, 0.4, 0.4],         // #ff6666
  purple: [0.635, 0.541, 0.898]  // #a28ae5
};

function formatPdfDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'D:20260101000000Z';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `D:${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

function buildAnnotationContents(ann: PaperAnnotation): string {
  const parts: string[] = [];
  if (ann.comment.trim()) parts.push(ann.comment.trim());
  if (ann.tags.length > 0) parts.push(ann.tags.map(t => `#${t}`).join(' '));
  return parts.join('\n');
}

/**
 * 将 sidecar JSON 中的高亮、下划线与批注写入标准 PDF 1.7 /Annot 层（/Highlight、/Underline、/Text），
 * 兼容 Zotero 6/7 原生导入、Adobe Acrobat、macOS 预览与 Chrome/Edge PDF 阅读器。
 */
export async function exportAnnotatedPdf(
  pdfBytes: Uint8Array,
  annotations: PaperAnnotation[]
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  const pages = pdfDoc.getPages();
  const context = pdfDoc.context;

  for (const ann of annotations) {
    const pageIndex = ann.page - 1;
    if (pageIndex < 0 || pageIndex >= pages.length) continue;
    const page = pages[pageIndex]!;
    const box = page.getCropBox() ?? page.getMediaBox();
    const originX = box.x ?? 0;
    const originY = box.y ?? 0;
    const pageWidth = box.width;
    const pageHeight = box.height;
    if (pageWidth <= 0 || pageHeight <= 0) continue;

    const rgb = ZOTERO_RGB[ann.color] ?? ZOTERO_RGB.yellow;
    const colorArray = context.obj(rgb.map(v => PDFNumber.of(v)));
    const contentsText = buildAnnotationContents(ann);

    let subtypeName: string;
    let rectArray: number[];
    let quadPoints: number[] | undefined;

    if (ann.rects.length > 0 && ann.kind !== 'note') {
      subtypeName = ann.kind === 'underline' ? 'Underline' : 'Highlight';
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      const quads: number[] = [];

      for (const r of ann.rects) {
        const x1 = originX + r.x * pageWidth;
        const x2 = originX + (r.x + r.w) * pageWidth;
        // PDF 坐标系原点在左下角；前端归一化坐标原点在左上角
        const y2 = originY + (1 - r.y) * pageHeight;
        const y1 = originY + (1 - (r.y + r.h)) * pageHeight;
        if (x2 <= x1 || y2 <= y1) continue;
        minX = Math.min(minX, x1);
        minY = Math.min(minY, y1);
        maxX = Math.max(maxX, x2);
        maxY = Math.max(maxY, y2);
        // ISO 32000-1 §12.5.6.10 QuadPoints: top-left, top-right, bottom-left, bottom-right
        quads.push(x1, y2, x2, y2, x1, y1, x2, y1);
      }

      if (quads.length === 0) continue;
      rectArray = [minX, minY, maxX, maxY];
      quadPoints = quads;
    } else {
      subtypeName = 'Text';
      const first = ann.rects[0];
      const x = first ? originX + Math.min(0.95, first.x + first.w) * pageWidth : originX + pageWidth - 36;
      const y = first ? originY + (1 - first.y) * pageHeight : originY + pageHeight - 36;
      rectArray = [x, Math.max(originY, y - 20), Math.min(originX + pageWidth, x + 20), y];
    }

    const dictEntries: Record<string, PDFObject> = {
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of(subtypeName),
      Rect: context.obj(rectArray.map(n => PDFNumber.of(Math.round(n * 100) / 100))),
      C: colorArray,
      CA: PDFNumber.of(subtypeName === 'Highlight' ? 0.5 : 1),
      F: PDFNumber.of(4), // Print flag
      T: PDFHexString.fromText('AgentDock'),
      NM: PDFHexString.fromText(ann.id),
      CreationDate: PDFHexString.fromText(formatPdfDate(ann.createdAt)),
      M: PDFHexString.fromText(formatPdfDate(ann.updatedAt))
    };

    if (quadPoints) {
      dictEntries.QuadPoints = context.obj(quadPoints.map(n => PDFNumber.of(Math.round(n * 100) / 100)));
    }
    if (contentsText) {
      dictEntries.Contents = PDFHexString.fromText(contentsText);
    }

    const annotRef = context.register(context.obj(dictEntries));
    const existingAnnots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (existingAnnots) {
      existingAnnots.push(annotRef);
    } else {
      page.node.set(PDFName.of('Annots'), context.obj([annotRef]));
    }
  }

  return pdfDoc.save();
}
