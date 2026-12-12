export const ANNOTATION_COLORS = ['yellow', 'green', 'blue', 'pink', 'purple'] as const;
export type AnnotationColor = (typeof ANNOTATION_COLORS)[number];

export const ANNOTATION_KINDS = ['highlight', 'underline', 'note'] as const;
export type AnnotationKind = (typeof ANNOTATION_KINDS)[number];

export interface NormalizedRect {
  /** 0..1 relative to page width */
  x: number;
  /** 0..1 relative to page height */
  y: number;
  /** 0..1 relative to page width */
  w: number;
  /** 0..1 relative to page height */
  h: number;
}

export interface PaperAnnotation {
  id: string;
  kind: AnnotationKind;
  color: AnnotationColor;
  /** 1-based page number */
  page: number;
  quote: string;
  comment: string;
  tags: string[];
  rects: NormalizedRect[];
  textOffset?: {
    start: number;
    end: number;
  };
  createdAt: string;
  updatedAt: string;
}

export interface PaperReadingState {
  lastPage: number;
  zoom?: number;
  darkMode?: boolean;
  updatedAt: string;
}

export interface PaperDocumentRecord {
  paperId: string;
  title: string;
  fileName: string;
  size: number;
  pageCount?: number;
  lastPath: string;
  lastSessionId?: string;
  /** 打开过这篇文献、因而可以按 paperId 读取它的会话。 */
  grantedSessionIds?: string[];
  /** 各会话自己登记的源路径。后打开的工作区不能覆盖先打开会话仍可读的路径。 */
  sessionPaths?: Record<string, string>;
  pinnedPath?: string;
  readingState: PaperReadingState;
  annotations: PaperAnnotation[];
  createdAt: string;
  updatedAt: string;
}

export interface PaperCandidateItem {
  source: 'upload' | 'workspace' | 'library';
  path: string;
  name: string;
  title: string;
  size: number;
  mtime: string;
  paperId?: string;
  annotationCount: number;
  lastPage?: number;
  pageCount?: number;
}

export interface CreateAnnotationInput {
  kind?: AnnotationKind;
  color?: AnnotationColor;
  page: number;
  quote?: string;
  comment?: string;
  tags?: string[];
  rects?: NormalizedRect[];
  textOffset?: { start: number; end: number };
}

export interface UpdateAnnotationInput {
  kind?: AnnotationKind;
  color?: AnnotationColor;
  comment?: string;
  tags?: string[];
  rects?: NormalizedRect[];
}

export interface UpdateReadingStateInput {
  lastPage?: number;
  zoom?: number;
  darkMode?: boolean;
  pageCount?: number;
  title?: string;
}
