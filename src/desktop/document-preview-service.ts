// ============================================================
// Qling Desktop — Multi-Format In-App Document Preview Service
// Enforces workspace + read-only artifacts jail and sensitive file redaction.
// Reuses src/documents/parser.ts + scripts/doc_engine.py (zero new native deps).
// ============================================================

import { open, readFile, realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import { parseDocument, runDocEngineCommand } from "../documents/parser.js";
import type { DocumentAST, DocumentNode } from "../documents/types.js";
import { isSensitiveWorkspaceFile } from "./workspace-service.js";

export type DesktopDocumentFormat =
  | "markdown"
  | "code"
  | "text"
  | "json"
  | "csv"
  | "image"
  | "pdf"
  | "docx"
  | "pptx"
  | "xlsx"
  | "binary";

export interface DesktopDocumentHeading {
  id: string;
  level: number;
  text: string;
  line?: number;
  page?: number | null;
}

export interface DesktopDocumentBlock {
  id: string;
  type: "heading" | "paragraph" | "table" | "figure" | "page_break";
  text: string;
  level?: number;
  page?: number | null;
  sectionPath?: string[];
  rows?: string[][];
}

export interface DesktopSlidePreview {
  slideNumber: number;
  title: string;
  blocks: DesktopDocumentBlock[];
  imageCount: number;
  tableCount: number;
}

export interface DesktopSheetPreview {
  name: string;
  rows: string[][];
  totalRows: number;
  totalCols: number;
  truncated: boolean;
}

export interface DesktopDocumentPreview {
  relativePath: string;
  fullPath: string;
  fileName: string;
  extension: string;
  format: DesktopDocumentFormat;
  language: string;
  size: number;
  modifiedAt?: string;
  truncated: boolean;
  content?: string;
  dataUrl?: string;
  pageCount?: number | null;
  headings?: DesktopDocumentHeading[];
  blocks?: DesktopDocumentBlock[];
  slides?: DesktopSlidePreview[];
  sheets?: DesktopSheetPreview[];
  warnings?: string[];
  previewDegradedReason?: string;
}

export interface DesktopPdfPageRenderResult {
  page: number;
  pageCount: number;
  width: number;
  height: number;
  scale: number;
  dataUrl: string;
}

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

const EXT_LANGUAGE: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".jsx": "jsx",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".json": "json",
  ".md": "markdown",
  ".markdown": "markdown",
  ".css": "css",
  ".scss": "scss",
  ".html": "html",
  ".htm": "html",
  ".py": "python",
  ".rs": "rust",
  ".go": "go",
  ".java": "java",
  ".cs": "csharp",
  ".cpp": "cpp",
  ".c": "c",
  ".h": "c",
  ".sh": "bash",
  ".ps1": "powershell",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".toml": "toml",
  ".sql": "sql",
  ".xml": "xml",
  ".csv": "csv",
  ".tsv": "tsv",
  ".txt": "text",
  ".log": "text",
  ".pdf": "pdf",
  ".docx": "docx",
  ".pptx": "pptx",
  ".xlsx": "xlsx",
};

const CODE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".css", ".scss", ".html", ".htm",
  ".py", ".rs", ".go", ".java", ".cs", ".cpp", ".c", ".h",
  ".sh", ".ps1", ".yml", ".yaml", ".toml", ".sql", ".xml",
]);

const WRITE_AUTO_OPEN_EXTENSIONS = new Set([
  ".md", ".markdown", ".html", ".htm", ".csv", ".tsv", ".json",
  ".pdf", ".docx", ".pptx", ".xlsx", ".svg", ".png", ".jpg", ".jpeg", ".webp",
]);

const DELIVERABLE_AUTO_OPEN_EXTENSIONS = new Set([
  ".pdf", ".docx", ".pptx", ".xlsx", ".md", ".markdown", ".html", ".csv", ".png", ".svg",
]);

const MAX_TEXT_BYTES = 512 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_SHEET_PREVIEW_ROWS = 500;
const PDF_PAGE_CACHE_LIMIT = 24;

/**
 * Read at most `limit` bytes so previewing a huge log or binary cannot exhaust host memory.
 * Reads in chunks until EOF or the limit, so short files still return their full content.
 */
async function readFilePrefix(fullPath: string, limit: number): Promise<Buffer> {
  const handle = await open(fullPath, "r");
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, limit);
    for (; total < limit;) {
      const chunk = Buffer.allocUnsafe(Math.min(chunkSize, limit - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
      if (bytesRead <= 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}

const pdfPageCache = new Map<string, DesktopPdfPageRenderResult>();

function cachePdfPage(key: string, value: DesktopPdfPageRenderResult): void {
  if (pdfPageCache.has(key)) {
    pdfPageCache.delete(key);
  }
  pdfPageCache.set(key, value);
  while (pdfPageCache.size > PDF_PAGE_CACHE_LIMIT) {
    const oldest = pdfPageCache.keys().next().value;
    if (oldest !== undefined) pdfPageCache.delete(oldest);
    else break;
  }
}

function isRealPathInsideRoot(realRoot: string, realTarget: string): { inside: boolean; relPosix: string } {
  const normRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const normTarget = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
  if (normTarget === normRoot) {
    return { inside: true, relPosix: "" };
  }
  const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  if (!normTarget.startsWith(prefix)) {
    return { inside: false, relPosix: "" };
  }
  const rel = realTarget.slice(realRoot.endsWith(path.sep) ? realRoot.length : realRoot.length + 1);
  return { inside: true, relPosix: rel.replace(/\\/g, "/") };
}

export async function resolveSafeDocumentPath(
  workspaceDir: string,
  stateDir: string | undefined,
  targetPath: string
): Promise<{ realTarget: string; relativePath: string }> {
  const cleaned = String(targetPath ?? "").trim();
  if (!cleaned || cleaned.includes("\0")) {
    throw new Error("文档路径无效");
  }
  if (cleaned.startsWith("\\\\") || cleaned.startsWith("//")) {
    throw new Error("禁止访问网络共享路径");
  }

  const root = path.resolve(workspaceDir);
  const realRoot = await realpath(root);

  const candidates: string[] = [];
  if (path.isAbsolute(cleaned)) {
    candidates.push(path.resolve(cleaned));
  } else {
    candidates.push(path.resolve(root, cleaned));
    if (stateDir && cleaned.replace(/\\/g, "/").startsWith("artifacts/")) {
      candidates.push(path.resolve(stateDir, cleaned));
    }
  }

  let realTarget: string | null = null;
  for (const candidate of candidates) {
    try {
      realTarget = await realpath(candidate);
      break;
    } catch {
      // try next candidate
    }
  }
  if (!realTarget) {
    throw new Error("目标文档不存在或无法访问");
  }

  const wsCheck = isRealPathInsideRoot(realRoot, realTarget);
  if (wsCheck.inside) {
    if (isSensitiveWorkspaceFile(wsCheck.relPosix)) {
      throw new Error(`出于安全策略，已阻断在桌面界面预览敏感凭据文件：${wsCheck.relPosix}`);
    }
    return { realTarget, relativePath: wsCheck.relPosix || path.basename(realTarget) };
  }

  if (stateDir) {
    try {
      const artifactsRoot = await realpath(path.join(stateDir, "artifacts"));
      const artCheck = isRealPathInsideRoot(artifactsRoot, realTarget);
      if (artCheck.inside) {
        const rel = `artifacts/${artCheck.relPosix}`;
        if (isSensitiveWorkspaceFile(rel)) {
          throw new Error(`出于安全策略，已阻断在桌面界面预览敏感凭据文件：${rel}`);
        }
        return { realTarget, relativePath: rel };
      }
    } catch {
      // artifacts root may not exist
    }
  }

  throw new Error("禁止访问工作区目录之外的文档路径");
}

function extractMarkdownHeadings(content: string): DesktopDocumentHeading[] {
  const headings: DesktopDocumentHeading[] = [];
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,4})\s+(.+?)\s*$/.exec(trimmed);
    if (m) {
      headings.push({
        id: `md-h-${i + 1}`,
        level: m[1].length,
        text: m[2].trim(),
        line: i + 1,
      });
      if (headings.length >= 120) break;
    }
  }
  return headings;
}

function parseTableNodeRows(text: string): string[][] {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => line.split(" | ").map((cell) => cell.trim()));
}

function mapAstNodesToBlocks(nodes: DocumentNode[]): {
  headings: DesktopDocumentHeading[];
  blocks: DesktopDocumentBlock[];
} {
  const headings: DesktopDocumentHeading[] = [];
  const blocks: DesktopDocumentBlock[] = [];
  for (const node of nodes) {
    if (node.type === "heading") {
      const level = typeof node.style?.level === "number" ? node.style.level : 1;
      headings.push({
        id: node.nodeId,
        level: Math.max(1, Math.min(4, level)),
        text: node.text,
        page: node.page,
      });
      blocks.push({
        id: node.nodeId,
        type: "heading",
        text: node.text,
        level: Math.max(1, Math.min(4, level)),
        page: node.page,
        sectionPath: node.sectionPath,
      });
    } else if (node.type === "table") {
      blocks.push({
        id: node.nodeId,
        type: "table",
        text: node.text,
        page: node.page,
        sectionPath: node.sectionPath,
        rows: parseTableNodeRows(node.text),
      });
    } else if (node.type === "figure") {
      blocks.push({
        id: node.nodeId,
        type: "figure",
        text: node.text,
        page: node.page,
        sectionPath: node.sectionPath,
      });
    } else if (node.type === "page_break") {
      blocks.push({
        id: node.nodeId,
        type: "page_break",
        text: node.text,
        page: node.page,
      });
    } else if (node.text.trim()) {
      blocks.push({
        id: node.nodeId,
        type: "paragraph",
        text: node.text,
        page: node.page,
        sectionPath: node.sectionPath,
      });
    }
  }
  return { headings, blocks };
}

function buildPptxSlides(ast: DocumentAST): DesktopSlidePreview[] {
  const bySlide = new Map<number, DesktopSlidePreview>();
  const totalSlides = Math.max(1, ast.pageCount ?? 0);

  for (const node of ast.nodes) {
    const slideNumber = typeof node.page === "number" && node.page > 0 ? node.page : 1;
    let slide = bySlide.get(slideNumber);
    if (!slide) {
      slide = {
        slideNumber,
        title: `Slide ${slideNumber}`,
        blocks: [],
        imageCount: 0,
        tableCount: 0,
      };
      bySlide.set(slideNumber, slide);
    }
    if (node.type === "heading") {
      if (slide.title === `Slide ${slideNumber}` && node.text.trim()) {
        slide.title = node.text.trim();
      }
      slide.blocks.push({
        id: node.nodeId,
        type: "heading",
        text: node.text,
        level: 1,
        page: slideNumber,
      });
    } else if (node.type === "table") {
      slide.tableCount++;
      slide.blocks.push({
        id: node.nodeId,
        type: "table",
        text: node.text,
        page: slideNumber,
        rows: parseTableNodeRows(node.text),
      });
    } else if (node.type === "figure") {
      slide.imageCount++;
      slide.blocks.push({
        id: node.nodeId,
        type: "figure",
        text: node.text,
        page: slideNumber,
      });
    } else if (node.text.trim()) {
      slide.blocks.push({
        id: node.nodeId,
        type: "paragraph",
        text: node.text,
        page: slideNumber,
      });
    }
  }

  const ordered: DesktopSlidePreview[] = [];
  const maxSlide = Math.max(totalSlides, ...Array.from(bySlide.keys(), (k) => k));
  for (let s = 1; s <= maxSlide; s++) {
    const existing = bySlide.get(s);
    if (existing) ordered.push(existing);
    else if (ast.pageCount && s <= ast.pageCount) {
      ordered.push({
        slideNumber: s,
        title: `Slide ${s}`,
        blocks: [],
        imageCount: 0,
        tableCount: 0,
      });
    }
  }
  return ordered;
}

function buildXlsxSheets(ast: DocumentAST): DesktopSheetPreview[] {
  const sheets: DesktopSheetPreview[] = [];
  for (const node of ast.nodes) {
    if (node.type !== "table") continue;
    const sheetName =
      typeof node.style?.sheet === "string" && node.style.sheet.trim()
        ? node.style.sheet.trim()
        : node.sectionPath[0] || `Sheet ${sheets.length + 1}`;
    const allRows = parseTableNodeRows(node.text);
    const totalRows = allRows.length;
    const totalCols = allRows.reduce((max, r) => Math.max(max, r.length), 0);
    const truncated = totalRows > MAX_SHEET_PREVIEW_ROWS;
    sheets.push({
      name: sheetName,
      rows: truncated ? allRows.slice(0, MAX_SHEET_PREVIEW_ROWS) : allRows,
      totalRows,
      totalCols,
      truncated,
    });
  }
  return sheets;
}

export async function previewDesktopDocument(
  workspaceDir: string,
  stateDir: string | undefined,
  targetPath: string
): Promise<DesktopDocumentPreview> {
  const { realTarget, relativePath } = await resolveSafeDocumentPath(workspaceDir, stateDir, targetPath);
  const info = await stat(realTarget);
  if (!info.isFile()) {
    throw new Error("目标不是常规文件");
  }

  const fileName = path.basename(realTarget);
  const extension = path.extname(realTarget).toLowerCase();
  const language = EXT_LANGUAGE[extension] ?? "text";
  const baseMeta = {
    relativePath,
    fullPath: realTarget,
    fileName,
    extension,
    language,
    size: info.size,
    modifiedAt: info.mtime.toISOString(),
  };

  // Images
  if (IMAGE_MIME[extension]) {
    if (info.size > MAX_IMAGE_BYTES) {
      return {
        ...baseMeta,
        format: "binary",
        truncated: true,
        previewDegradedReason: `图片体积 ${(info.size / 1024 / 1024).toFixed(2)} MB 超过内嵌预览上限（8 MB），请使用外部应用打开。`,
      };
    }
    const buf = await readFile(realTarget);
    return {
      ...baseMeta,
      format: "image",
      truncated: false,
      dataUrl: `data:${IMAGE_MIME[extension]};base64,${buf.toString("base64")}`,
    };
  }

  // Rich binary documents (PDF / DOCX / PPTX / XLSX) via src/documents/parser.ts
  if (extension === ".pdf" || extension === ".docx" || extension === ".pptx" || extension === ".xlsx") {
    const fmt = extension.slice(1) as "pdf" | "docx" | "pptx" | "xlsx";
    try {
      const ast = await parseDocument(realTarget, { cacheDir: stateDir });
      if (fmt === "pptx") {
        const slides = buildPptxSlides(ast);
        return {
          ...baseMeta,
          format: "pptx",
          truncated: false,
          pageCount: ast.pageCount ?? slides.length,
          slides,
          headings: slides.map((s) => ({
            id: `slide-${s.slideNumber}`,
            level: 1,
            text: s.title,
            page: s.slideNumber,
          })),
          warnings: ast.diagnostics.warnings,
        };
      }
      if (fmt === "xlsx") {
        const sheets = buildXlsxSheets(ast);
        return {
          ...baseMeta,
          format: "xlsx",
          truncated: sheets.some((s) => s.truncated),
          pageCount: sheets.length,
          sheets,
          warnings: ast.diagnostics.warnings,
        };
      }
      const { headings, blocks } = mapAstNodesToBlocks(ast.nodes);
      return {
        ...baseMeta,
        format: fmt,
        truncated: false,
        pageCount: ast.pageCount,
        headings,
        blocks,
        warnings: ast.diagnostics.warnings,
      };
    } catch (err) {
      return {
        ...baseMeta,
        format: fmt,
        truncated: false,
        previewDegradedReason:
          err instanceof Error
            ? `文档结构解析不可用：${err.message}`
            : "文档结构解析不可用，可使用外部应用打开。",
      };
    }
  }

  // Text / Markdown / JSON / CSV / Code
  // Read only a bounded prefix: a multi-gigabyte log must not be loaded into the host just to be
  // truncated afterwards. The sniff window and the text window are both covered by this read.
  const readLimit = Math.max(MAX_TEXT_BYTES, 4096);
  const rawBuf = await readFilePrefix(realTarget, readLimit);
  const sample = rawBuf.subarray(0, Math.min(rawBuf.length, 4096));
  if (sample.includes(0)) {
    return {
      ...baseMeta,
      format: "binary",
      truncated: false,
      previewDegradedReason: `二进制文件（${info.size} bytes），不支持内嵌文本预览，可使用外部应用打开。`,
    };
  }

  const truncated = info.size > MAX_TEXT_BYTES;
  const content = (truncated ? rawBuf.subarray(0, MAX_TEXT_BYTES) : rawBuf).toString("utf8");

  if (extension === ".md" || extension === ".markdown") {
    return {
      ...baseMeta,
      format: "markdown",
      truncated,
      content,
      headings: extractMarkdownHeadings(content),
    };
  }
  if (extension === ".json") {
    return {
      ...baseMeta,
      format: "json",
      truncated,
      content,
    };
  }
  if (extension === ".csv" || extension === ".tsv") {
    return {
      ...baseMeta,
      format: "csv",
      truncated,
      content,
    };
  }
  if (CODE_EXTENSIONS.has(extension)) {
    return {
      ...baseMeta,
      format: "code",
      truncated,
      content,
    };
  }

  return {
    ...baseMeta,
    format: "text",
    truncated,
    content,
  };
}

export async function renderDesktopPdfPage(
  workspaceDir: string,
  stateDir: string | undefined,
  targetPath: string,
  page = 1,
  scale = 1.35
): Promise<DesktopPdfPageRenderResult> {
  const { realTarget } = await resolveSafeDocumentPath(workspaceDir, stateDir, targetPath);
  if (path.extname(realTarget).toLowerCase() !== ".pdf") {
    throw new Error("仅支持对 PDF 文档执行页面渲染");
  }
  const info = await stat(realTarget);
  if (!info.isFile()) {
    throw new Error("目标 PDF 文件不存在");
  }

  const rawPage = Number(page);
  const rawScale = Number(scale);
  const clampedPage = Number.isFinite(rawPage) ? Math.max(1, Math.min(10_000, Math.floor(rawPage))) : 1;
  const clampedScale = Number.isFinite(rawScale) ? Math.max(0.75, Math.min(2.2, rawScale)) : 1.35;
  const cacheKey = `${realTarget}:${info.mtimeMs}:${info.size}:${clampedPage}:${clampedScale.toFixed(2)}`;
  const cached = pdfPageCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const rendered = await runDocEngineCommand<DesktopPdfPageRenderResult & { ok?: boolean; error?: string }>(
    ["render-pdf-page", realTarget, String(clampedPage), String(clampedScale)],
    15_000
  );
  if (rendered.ok === false || !rendered.dataUrl) {
    throw new Error(rendered.error ?? "PDF 页面渲染失败");
  }

  const result: DesktopPdfPageRenderResult = {
    page: rendered.page,
    pageCount: rendered.pageCount,
    width: rendered.width,
    height: rendered.height,
    scale: rendered.scale,
    dataUrl: rendered.dataUrl,
  };
  cachePdfPage(cacheKey, result);
  return result;
}

export interface GeneratedDocumentHint {
  relativePath: string;
  fullPath: string;
  title: string;
}

/**
 * Inspects a completed tool call to see if the Agent just created/exported
 * a presentable document inside the workspace (for automatic sidebar presentation).
 */
export async function extractGeneratedDocumentPath(
  workspaceDir: string,
  toolName: string,
  args: Record<string, unknown> | undefined,
  output: string | undefined,
  startedAtMs: number
): Promise<GeneratedDocumentHint | null> {
  const candidates: string[] = [];

  if (toolName === "write" && typeof args?.path === "string" && args.path.trim()) {
    const ext = path.extname(args.path.trim()).toLowerCase();
    if (WRITE_AUTO_OPEN_EXTENSIONS.has(ext)) {
      candidates.push(args.path.trim());
    }
  } else if (toolName === "bash" || toolName === "doc_workflow" || toolName === "document") {
    const text = `${String(output ?? "")}\n${typeof args?.command === "string" ? args.command : ""}`;
    // Match quoted or unquoted paths ending in rich deliverable extensions
    const pathRe = /(?:["'`])([^"'`\r\n]+?\.(?:pdf|docx|pptx|xlsx|md|markdown|html|csv|png|svg))(?:["'`])|((?:[A-Za-z]:\\|[\w./-]+\/)[\w./\\ -]+?\.(?:pdf|docx|pptx|xlsx|md|markdown|html|csv|png|svg))/gi;
    let m: RegExpExecArray | null;
    while ((m = pathRe.exec(text)) !== null) {
      const hit = (m[1] || m[2] || "").trim();
      if (hit) candidates.push(hit);
      if (candidates.length >= 8) break;
    }
  }

  if (candidates.length === 0) return null;

  for (const candidate of candidates) {
    const ext = path.extname(candidate).toLowerCase();
    if (toolName !== "write" && !DELIVERABLE_AUTO_OPEN_EXTENSIONS.has(ext)) continue;
    try {
      const { realTarget, relativePath } = await resolveSafeDocumentPath(workspaceDir, undefined, candidate);
      const base = path.basename(realTarget);
      // Skip hidden/temp files
      if (base.startsWith(".") || base.startsWith("~$")) continue;
      const info = await stat(realTarget);
      if (!info.isFile() || info.size === 0) continue;
      // Only auto-open files freshly written/updated during this tool call
      if (toolName !== "write" && info.mtimeMs < startedAtMs - 2500) continue;
      return {
        relativePath,
        fullPath: realTarget,
        title: base,
      };
    } catch {
      // ignore non-existent or out-of-workspace candidates
    }
  }

  return null;
}
