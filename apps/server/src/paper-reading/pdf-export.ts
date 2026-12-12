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

function normalizePageRotation(angle: number): 0 | 90 | 180 | 270 {
  const normalized = ((Math.round(angle) % 360) + 360) % 360;
  if (normalized === 90 || normalized === 180 || normalized === 270) return normalized;
  return 0;
}

/**
 * 网页高亮矩形是相对「显示后的页面」的归一化坐标（左上角为原点，已含 /Rotate）。
 * PDF 标注落在未旋转的用户空间。把显示坐标按顺时针 /Rotate 映射回去。
 * 0° 时与原先「左上 → 左下原点」的换算一致。
 */
export function displayNormalizedRectToPdf(
  rect: { x: number; y: number; w: number; h: number },
  rotation: number,
  box: { originX: number; originY: number; width: number; height: number }
): { rect: [number, number, number, number]; quad: number[] } | undefined {
  const pageWidth = box.width;
  const pageHeight = box.height;
  if (pageWidth <= 0 || pageHeight <= 0 || rect.w <= 0 || rect.h <= 0) return undefined;
  const turn = normalizePageRotation(rotation);
  const point = (nx: number, ny: number): [number, number] => {
    switch (turn) {
      case 90:
        return [box.originX + ny * pageWidth, box.originY + nx * pageHeight];
      case 180:
        return [box.originX + (1 - nx) * pageWidth, box.originY + ny * pageHeight];
      case 270:
        return [box.originX + (1 - ny) * pageWidth, box.originY + (1 - nx) * pageHeight];
      default:
        return [box.originX + nx * pageWidth, box.originY + (1 - ny) * pageHeight];
    }
  };
  const tl = point(rect.x, rect.y);
  const tr = point(rect.x + rect.w, rect.y);
  const bl = point(rect.x, rect.y + rect.h);
  const br = point(rect.x + rect.w, rect.y + rect.h);
  const xs = [tl[0], tr[0], bl[0], br[0]];
  const ys = [tl[1], tr[1], bl[1], br[1]];
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const maxX = Math.max(...xs);
  const maxY = Math.max(...ys);
  if (maxX - minX <= 0 || maxY - minY <= 0) return undefined;
  return {
    rect: [minX, minY, maxX, maxY],
    quad: [...tl, ...tr, ...bl, ...br]
  };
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
    const rotation = page.getRotation().angle;
    const userBox = { originX, originY, width: pageWidth, height: pageHeight };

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
        const mapped = displayNormalizedRectToPdf(r, rotation, userBox);
        if (!mapped) continue;
        minX = Math.min(minX, mapped.rect[0]);
        minY = Math.min(minY, mapped.rect[1]);
        maxX = Math.max(maxX, mapped.rect[2]);
        maxY = Math.max(maxY, mapped.rect[3]);
        quads.push(...mapped.quad);
      }

      if (quads.length === 0) continue;
      rectArray = [minX, minY, maxX, maxY];
      quadPoints = quads;
    } else {
      subtypeName = 'Text';
      const first = ann.rects[0];
      const anchor = first
        ? displayNormalizedRectToPdf(
          { x: Math.min(0.95, first.x + first.w), y: first.y, w: 0.01, h: 0.01 },
          rotation,
          userBox
        )
        : undefined;
      const x = anchor ? anchor.quad[0]! : originX + pageWidth - 36;
      const y = anchor ? anchor.quad[1]! : originY + pageHeight - 36;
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
