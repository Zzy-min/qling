// ============================================================
// Qling 9.0 Track B — Document Intelligence AST & Contract Types
// ============================================================

export type DocumentFormat = "pdf" | "docx" | "md" | "txt" | "html" | "csv" | "xlsx" | "pptx";

export type DocumentKind =
  | "text_pdf"
  | "scanned_pdf"
  | "hybrid_pdf"
  | "table_heavy"
  | "structured_docx"
  | "markdown"
  | "html"
  | "tabular"
  | "presentation"
  | "plain_text";

export type DocumentNodeType =
  | "document"
  | "section"
  | "heading"
  | "paragraph"
  | "table"
  | "figure"
  | "caption"
  | "list"
  | "equation"
  | "footnote"
  | "reference"
  | "page_break";

export interface DocumentNode {
  nodeId: string;
  type: DocumentNodeType;
  sourceFile: string;
  page: number | null;
  sectionPath: string[];
  text: string;
  style: Record<string, unknown>;
  bbox: number[] | null;
  offset: number;
  confidence: number;
}

export interface DocumentDiagnostics {
  tableCount: number;
  imageCount: number;
  scannedPages: number[];
  totalChars: number;
  warnings: string[];
}

export interface DocumentAST {
  format: DocumentFormat;
  documentKind: DocumentKind;
  sourceFile: string;
  fileHash: string;
  pageCount: number | null;
  pageCountRendered: boolean;
  nodes: DocumentNode[];
  diagnostics: DocumentDiagnostics;
  cached?: boolean;
}

export interface DocumentChunk {
  chunkId: string;
  sourceFile: string;
  fileHash: string;
  chapter: string;
  sectionPath: string[];
  pageStart: number | null;
  pageEnd: number | null;
  nodeIds: string[];
  nodeTypes: DocumentNodeType[];
  text: string;
  tokenEstimate: number;
}

export interface GlobalDocumentMap {
  sourceFile: string;
  fileHash: string;
  documentKind: DocumentKind;
  pageCount: number | null;
  chapters: Array<{
    title: string;
    pageStart: number | null;
    chunkCount: number;
    tableCount: number;
  }>;
  tableCount: number;
  imageCount: number;
  scannedPages: number[];
  totalChunks: number;
}

export interface CitationSpan {
  sourceFile: string;
  fileHash: string;
  page: number | null;
  sectionPath: string[];
  nodeId: string;
  quote: string;
}

export interface HybridSearchHit {
  chunk: DocumentChunk;
  score: number;
  bm25Score: number;
  exactBoost: number;
  citation: CitationSpan;
}

export interface EvidenceRecord {
  evidenceId: string;
  claim: string;
  citation: CitationSpan;
  retrievalMethod: "hybrid" | "exact" | "ast_scan";
  verified: boolean;
  timestamp: number;
}

export interface ContradictionFinding {
  metric: string;
  kind: "direct_conflict" | "scope_difference";
  occurrences: Array<{
    value: number;
    unit: string;
    year?: string;
    page: number | null;
    sectionPath: string[];
    nodeId: string;
    excerpt: string;
  }>;
  summary: string;
}

export type DocxEditOperation =
  | { type: "replace_paragraph"; paragraphIndex: number; newText: string }
  | { type: "update_table_cell"; tableIndex: number; rowIndex: number; colIndex: number; newText: string }
  | { type: "append_to_section"; sectionHeading: string; newText: string };

export interface DocumentEditSpec {
  sourceFile: string;
  backupFile: string;
  outputFile: string;
  protectedRegions: string[];
  operations: DocxEditOperation[];
}

export interface DocumentEditResult {
  ok: boolean;
  sourceFile: string;
  backupFile: string;
  outputFile: string;
  appliedOperations: Array<Record<string, unknown>>;
  protectedBefore: Record<string, string>;
  protectedAfter: Record<string, string>;
  violatedProtectedRegions: string[];
  tableCount?: number;
  paragraphCount?: number;
  error?: string;
}

export interface ExportValidationResult {
  ok: boolean;
  format: string;
  bytes: number;
  openable: boolean;
  pageCount: number | null;
  pageCountRendered: boolean;
  paragraphCount?: number;
  headingCount?: number;
  tableCount?: number;
  imageCount?: number;
  issues: string[];
}
