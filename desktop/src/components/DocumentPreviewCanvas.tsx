import React, { useCallback, useEffect, useMemo, useState } from "react";
import { formatBytes } from "../lib/format";
import { MarkdownRenderer } from "../lib/markdown";
import { IconCopy, IconExternal, IconFile } from "./Icons";

import type { DesktopDocumentFormat, DesktopDocumentBlock, DesktopDocumentPreview, DesktopPdfPageRenderResult } from "@protocol";
export type { DesktopDocumentFormat, DesktopDocumentHeading, DesktopDocumentBlock, DesktopSlidePreview, DesktopSheetPreview, DesktopDocumentPreview, DesktopPdfPageRenderResult } from "@protocol";

export interface DocumentPreviewCanvasProps {
  doc: DesktopDocumentPreview;
  compact?: boolean;
  onOpenExternalUrl?: (url: string) => void;
  onOpenRelatedFile?: (path: string) => void;
  onRevealInFolder?: (fullPath: string) => void;
  onOpenExternally?: (fullPath: string) => void;
  onRenderPdfPage?: (path: string, page: number, scale: number) => Promise<DesktopPdfPageRenderResult>;
}

/** RFC-4180 compliant CSV/TSV parser supporting quoted fields and escaped quotes. */
export function parseDelimitedTable(raw: string, delimiter = ","): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      currentRow.push(field.trim());
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && raw[i + 1] === "\n") i++;
      currentRow.push(field.trim());
      field = "";
      if (currentRow.some((c) => c.length > 0)) {
        rows.push(currentRow);
      }
      currentRow = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || currentRow.length > 0) {
    currentRow.push(field.trim());
    if (currentRow.some((c) => c.length > 0)) {
      rows.push(currentRow);
    }
  }
  return rows;
}

export function formatBadgeLabel(format: DesktopDocumentFormat, extension: string): string {
  switch (format) {
    case "markdown":
      return "MD";
    case "json":
      return "JSON";
    case "csv":
      return extension === ".tsv" ? "TSV" : "CSV";
    case "image":
      return extension ? extension.replace(/^\./, "").toUpperCase() : "IMG";
    case "pdf":
      return "PDF";
    case "docx":
      return "DOCX";
    case "pptx":
      return "PPTX";
    case "xlsx":
      return "XLSX";
    case "code":
      return extension ? extension.replace(/^\./, "").toUpperCase() : "CODE";
    case "text":
      return "TXT";
    default:
      return "FILE";
  }
}

const PDF_ZOOM_STEPS = [0.75, 1.0, 1.25, 1.5, 1.85];
const IMAGE_ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3];

export const DocumentPreviewCanvas: React.FC<DocumentPreviewCanvasProps> = ({
  doc,
  compact = false,
  onOpenExternalUrl,
  onOpenRelatedFile,
  onRevealInFolder,
  onOpenExternally,
  onRenderPdfPage,
}) => {
  const [searchQuery, setSearchQuery] = useState("");
  const [showToc, setShowToc] = useState(false);
  const [copied, setCopied] = useState(false);

  // Markdown / JSON / CSV / Code mode state
  const [mdMode, setMdMode] = useState<"rendered" | "source">("rendered");
  const [jsonPretty, setJsonPretty] = useState(true);
  const [csvMode, setCsvMode] = useState<"table" | "raw">("table");
  const [csvRowLimit, setCsvRowLimit] = useState(200);
  const [codeWrap, setCodeWrap] = useState(false);
  const [highlightedLine, setHighlightedLine] = useState<number | null>(null);

  // Image zoom state
  const [imageZoom, setImageZoom] = useState<"fit" | number>("fit");

  // PDF state
  const [pdfMode, setPdfMode] = useState<"visual" | "outline">("visual");
  const [pdfPage, setPdfPage] = useState(1);
  const [pdfScale, setPdfScale] = useState(1.25);
  const [pdfPageData, setPdfPageData] = useState<DesktopPdfPageRenderResult | null>(null);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);

  // PPTX state
  const [pptxMode, setPptxMode] = useState<"deck" | "outline">("deck");
  const [activeSlideIdx, setActiveSlideIdx] = useState(0);

  // XLSX state
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [xlsxRowLimit, setXlsxRowLimit] = useState(200);

  // Reset per-document view state when file changes
  useEffect(() => {
    setSearchQuery("");
    setShowToc(false);
    setMdMode("rendered");
    setJsonPretty(true);
    setCsvMode("table");
    setCsvRowLimit(200);
    setHighlightedLine(null);
    setImageZoom("fit");
    setPdfMode("visual");
    setPdfPage(1);
    setPdfScale(1.25);
    setPdfPageData(null);
    setPdfError(null);
    setPptxMode("deck");
    setActiveSlideIdx(0);
    setActiveSheetIdx(0);
    setXlsxRowLimit(200);
  }, [doc.fullPath, doc.modifiedAt]);

  // On-demand PDF page rendering
  useEffect(() => {
    if (doc.format !== "pdf" || pdfMode !== "visual" || !onRenderPdfPage) return;
    let cancelled = false;
    setPdfLoading(true);
    setPdfError(null);
    void onRenderPdfPage(doc.relativePath, pdfPage, pdfScale)
      .then((res) => {
        if (!cancelled) {
          setPdfPageData(res);
          setPdfLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setPdfError(err instanceof Error ? err.message : String(err));
          setPdfLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [doc.format, doc.relativePath, onRenderPdfPage, pdfMode, pdfPage, pdfScale]);

  const jumpToLine = useCallback((lineNo: number) => {
    setMdMode("source");
    setHighlightedLine(lineNo);
    setTimeout(() => {
      document.getElementById(`doc-canvas-line-${lineNo}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 24);
  }, []);

  const handleCopyContent = useCallback(() => {
    const text = doc.content ?? doc.blocks?.map((b) => b.text).join("\n\n") ?? "";
    if (!text) return;
    void navigator.clipboard?.writeText(text).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }, [doc.blocks, doc.content]);

  // JSON formatting (skip eager parse on truncated files or when prettify is off)
  const jsonInfo = useMemo(() => {
    if (doc.format !== "json" || !doc.content || doc.truncated || !jsonPretty) {
      return { formatted: doc.content ?? "", valid: true };
    }
    try {
      return { formatted: JSON.stringify(JSON.parse(doc.content), null, 2), valid: true };
    } catch {
      return { formatted: doc.content, valid: false };
    }
  }, [doc.content, doc.format, doc.truncated, jsonPretty]);

  // Shared memoized line list for text/code/json/markdown source views
  const displayRaw = doc.format === "json" && jsonPretty ? jsonInfo.formatted : (doc.content ?? "");
  const displayLines = useMemo(() => (displayRaw ? displayRaw.split(/\r?\n/) : []), [displayRaw]);

  // XLSX active sheet filtering (memoized at top level)
  const activeXlsxSheet = useMemo(() => {
    if (doc.format !== "xlsx") return null;
    const sheets = doc.sheets ?? [];
    if (sheets.length === 0) return null;
    return sheets[Math.max(0, Math.min(sheets.length - 1, activeSheetIdx))];
  }, [activeSheetIdx, doc.format, doc.sheets]);

  const filteredXlsxRows = useMemo(() => {
    if (!activeXlsxSheet || activeXlsxSheet.rows.length <= 1) return [];
    const bodyRows = activeXlsxSheet.rows.slice(1);
    const q = searchQuery.trim().toLowerCase();
    if (!q) return bodyRows;
    return bodyRows.filter((r) => r.some((c) => c.toLowerCase().includes(q)));
  }, [activeXlsxSheet, searchQuery]);

  // CSV parsing
  const csvRows = useMemo(() => {
    if (doc.format !== "csv" || !doc.content) return [];
    const delimiter = doc.extension === ".tsv" ? "\t" : ",";
    return parseDelimitedTable(doc.content, delimiter);
  }, [doc.content, doc.extension, doc.format]);

  const filteredCsvBody = useMemo(() => {
    if (csvRows.length <= 1) return [];
    const body = csvRows.slice(1);
    const q = searchQuery.trim().toLowerCase();
    if (!q) return body;
    return body.filter((row) => row.some((cell) => cell.toLowerCase().includes(q)));
  }, [csvRows, searchQuery]);

  // Text / code / markdown search hits (reuses memoized displayLines)
  const textSearchHits = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q || displayLines.length === 0) return [];
    const hits: Array<{ line: number; preview: string }> = [];
    for (let i = 0; i < displayLines.length; i++) {
      if (displayLines[i].toLowerCase().includes(q)) {
        hits.push({ line: i + 1, preview: displayLines[i].trim().slice(0, 120) });
        if (hits.length >= 40) break;
      }
    }
    return hits;
  }, [displayLines, searchQuery]);

  // Degraded / binary fallback view
  const renderDegradedFallback = (reason?: string) => (
    <div className="doc-fallback-stage" data-testid="doc-fallback-stage">
      <div className="doc-fallback-icon">
        <IconFile size={26} />
      </div>
      <div className="doc-fallback-title">{doc.fileName}</div>
      <div className="doc-fallback-meta">
        {formatBadgeLabel(doc.format, doc.extension)} · {formatBytes(doc.size)}
      </div>
      <p className="doc-fallback-reason">
        {reason || doc.previewDegradedReason || "此文件格式暂不支持内嵌预览，可直接用系统默认应用打开。"}
      </p>
      <div className="doc-fallback-actions">
        {onOpenExternally ? (
          <button
            type="button"
            className="btn btn-primary"
            data-testid="doc-fallback-open-external"
            onClick={() => onOpenExternally(doc.fullPath)}
          >
            <IconExternal size={13} /> 使用外部应用打开
          </button>
        ) : null}
        {onRevealInFolder ? (
          <button
            type="button"
            className="btn"
            onClick={() => onRevealInFolder(doc.fullPath)}
          >
            在资源管理器中定位
          </button>
        ) : null}
      </div>
    </div>
  );

  // Render structured AST blocks (shared by DOCX and PDF Outline mode)
  const renderStructuredBlocks = (blocks: DesktopDocumentBlock[], filterText = "") => {
    const q = filterText.trim().toLowerCase();
    const visible = q
      ? blocks.filter((b) => b.type !== "page_break" && b.text.toLowerCase().includes(q))
      : blocks;

    if (visible.length === 0) {
      return <div className="empty-state">{q ? "未找到匹配的段落内容" : "未提取到可读文本内容"}</div>;
    }

    return (
      <div className="doc-structured-body" data-testid="doc-structured-body">
        {visible.map((block) => {
          if (block.type === "page_break") {
            return (
              <div key={block.id} className="doc-page-divider">
                <span>第 {block.page ?? "?"} 页</span>
              </div>
            );
          }
          if (block.type === "heading") {
            const lvl = block.level ?? 2;
            const HeadingTag = lvl <= 1 ? "h1" : lvl === 2 ? "h2" : lvl === 3 ? "h3" : "h4";
            return (
              <HeadingTag key={block.id} id={`doc-block-${block.id}`} className={`doc-ast-h doc-ast-h${lvl}`}>
                {block.text}
                {block.page ? <span className="doc-page-tag">p.{block.page}</span> : null}
              </HeadingTag>
            );
          }
          if (block.type === "table" && block.rows && block.rows.length > 0) {
            const [header, ...body] = block.rows;
            return (
              <div key={block.id} className="md-table-wrap doc-table-wrap">
                <table className="md-table">
                  <thead>
                    <tr>
                      {header.map((cell, ci) => (
                        <th key={ci}>{cell}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {body.map((row, ri) => (
                      <tr key={ri}>
                        {header.map((_, ci) => (
                          <td key={ci}>{row[ci] ?? ""}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          }
          if (block.type === "figure") {
            return (
              <div key={block.id} className="doc-figure-placeholder">
                {block.text}
              </div>
            );
          }
          return (
            <p key={block.id} className="doc-ast-p">
              {block.text}
            </p>
          );
        })}
      </div>
    );
  };

  // Render line-numbered text/code/json (reuses shared displayLines when raw matches)
  const renderLineNumberedText = (raw: string) => {
    const lines = raw === displayRaw ? displayLines : raw.split(/\r?\n/);
    if (lines.length > 2500) {
      return (
        <pre className={`doc-raw-pre ${codeWrap ? "wrap" : ""}`} data-testid="doc-raw-pre">
          {raw}
        </pre>
      );
    }
    return (
      <div className={`code-lines-view ${codeWrap ? "doc-wrap-lines" : ""}`} data-testid="doc-code-lines">
        {lines.map((lineText, idx) => {
          const lineNo = idx + 1;
          return (
            <div
              key={lineNo}
              id={`doc-canvas-line-${lineNo}`}
              className={`code-line ${highlightedLine === lineNo ? "highlighted" : ""}`}
            >
              <span className="code-line-no">{lineNo}</span>
              <span className="code-line-text">{lineText || " "}</span>
            </div>
          );
        })}
      </div>
    );
  };

  // ── 1. Binary / unparseable ─────────────────────────────────
  if (doc.format === "binary") {
    return renderDegradedFallback();
  }

  // ── 2. Image Viewer ─────────────────────────────────────────
  if (doc.format === "image" && doc.dataUrl) {
    const zoomNum = imageZoom === "fit" ? 1 : imageZoom;
    const stepZoom = (dir: -1 | 1) => {
      const curIdx = IMAGE_ZOOM_STEPS.findIndex((z) => z >= zoomNum);
      const baseIdx = curIdx === -1 ? 3 : curIdx;
      const nextIdx = Math.max(0, Math.min(IMAGE_ZOOM_STEPS.length - 1, baseIdx + dir));
      setImageZoom(IMAGE_ZOOM_STEPS[nextIdx]);
    };

    return (
      <div className="doc-canvas-shell" data-testid="doc-preview-image">
        <div className="doc-controls-bar">
          <div className="doc-controls-group">
            <button type="button" className="btn doc-ctrl-btn" onClick={() => stepZoom(-1)} aria-label="缩小图片">
              −
            </button>
            <span className="doc-ctrl-readout" data-testid="doc-image-zoom-label">
              {imageZoom === "fit" ? "适应" : `${Math.round(imageZoom * 100)}%`}
            </span>
            <button type="button" className="btn doc-ctrl-btn" onClick={() => stepZoom(1)} aria-label="放大图片">
              +
            </button>
            <button
              type="button"
              className={`btn doc-ctrl-btn ${imageZoom === "fit" ? "btn-primary" : ""}`}
              onClick={() => setImageZoom("fit")}
            >
              适应窗口
            </button>
            <button
              type="button"
              className={`btn doc-ctrl-btn ${imageZoom === 1 ? "btn-primary" : ""}`}
              onClick={() => setImageZoom(1)}
            >
              100%
            </button>
          </div>
          <span className="doc-ctrl-meta">{formatBytes(doc.size)}</span>
        </div>

        <div className="doc-image-stage">
          <img
            src={doc.dataUrl}
            alt={doc.fileName}
            className={`doc-image-el ${imageZoom === "fit" ? "fit" : "zoomed"}`}
            style={
              imageZoom === "fit"
                ? undefined
                : { width: `${Math.round(imageZoom * 100)}%`, maxWidth: "none" }
            }
          />
        </div>
      </div>
    );
  }

  // ── 3. PDF Viewer (On-demand Visual PNG + AST Outline) ──────
  if (doc.format === "pdf") {
    const totalPages = pdfPageData?.pageCount ?? doc.pageCount ?? 1;
    const hasAstBlocks = Boolean(doc.blocks && doc.blocks.length > 0);
    const stepPdfZoom = (dir: -1 | 1) => {
      const idx = PDF_ZOOM_STEPS.findIndex((s) => s >= pdfScale);
      const base = idx === -1 ? 2 : idx;
      const next = Math.max(0, Math.min(PDF_ZOOM_STEPS.length - 1, base + dir));
      setPdfScale(PDF_ZOOM_STEPS[next]);
    };

    if (!onRenderPdfPage && !hasAstBlocks) {
      return renderDegradedFallback(doc.previewDegradedReason);
    }

    return (
      <div className="doc-canvas-shell" data-testid="doc-preview-pdf">
        <div className="doc-controls-bar">
          <div className="doc-controls-group">
            <button
              type="button"
              className={`btn doc-ctrl-btn ${pdfMode === "visual" ? "btn-primary" : ""}`}
              data-testid="pdf-mode-visual"
              disabled={!onRenderPdfPage}
              onClick={() => setPdfMode("visual")}
            >
              页面视图
            </button>
            <button
              type="button"
              className={`btn doc-ctrl-btn ${pdfMode === "outline" ? "btn-primary" : ""}`}
              data-testid="pdf-mode-outline"
              disabled={!hasAstBlocks}
              onClick={() => setPdfMode("outline")}
            >
              大纲文本
            </button>
          </div>

          {pdfMode === "visual" ? (
            <div className="doc-controls-group">
              <button
                type="button"
                className="btn doc-ctrl-btn"
                data-testid="pdf-prev-page"
                disabled={pdfPage <= 1}
                onClick={() => setPdfPage((p) => Math.max(1, p - 1))}
              >
                上一页
              </button>
              <span className="doc-ctrl-readout" data-testid="pdf-page-indicator">
                {pdfPage} / {totalPages}
              </span>
              <button
                type="button"
                className="btn doc-ctrl-btn"
                data-testid="pdf-next-page"
                disabled={pdfPage >= totalPages}
                onClick={() => setPdfPage((p) => Math.min(totalPages, p + 1))}
              >
                下一页
              </button>
              <button type="button" className="btn doc-ctrl-btn" onClick={() => stepPdfZoom(-1)} aria-label="缩小页面">
                −
              </button>
              <span className="doc-ctrl-readout">{Math.round(pdfScale * 100)}%</span>
              <button type="button" className="btn doc-ctrl-btn" onClick={() => stepPdfZoom(1)} aria-label="放大页面">
                +
              </button>
            </div>
          ) : (
            <input
              type="search"
              className="doc-inline-search"
              placeholder="筛选大纲文本…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          )}
        </div>

        {doc.warnings && doc.warnings.length > 0 ? (
          <div className="doc-warning-strip">{doc.warnings[0]}</div>
        ) : null}

        <div className="doc-scroll-body">
          {pdfMode === "visual" ? (
            pdfError ? (
              hasAstBlocks ? (
                <div className="doc-degraded-note">
                  <span>页面渲染失败（{pdfError}），已切换至结构文本预览。</span>
                  <button type="button" className="text-btn" onClick={() => setPdfMode("outline")}>
                    查看大纲文本
                  </button>
                </div>
              ) : (
                renderDegradedFallback(`PDF 页面渲染失败：${pdfError}`)
              )
            ) : pdfLoading && !pdfPageData ? (
              <div className="doc-loading-state">正在渲染第 {pdfPage} 页…</div>
            ) : pdfPageData ? (
              <div className="doc-pdf-stage">
                <img
                  src={pdfPageData.dataUrl}
                  alt={`${doc.fileName} 第 ${pdfPageData.page} 页`}
                  className="doc-pdf-page-img"
                  data-testid="pdf-rendered-page-img"
                />
                {pdfLoading ? <div className="doc-pdf-loading-pill">渲染中…</div> : null}
              </div>
            ) : (
              renderDegradedFallback()
            )
          ) : (
            renderStructuredBlocks(doc.blocks ?? [], searchQuery)
          )}
        </div>
      </div>
    );
  }

  // ── 4. PPTX Slide Deck Viewer ───────────────────────────────
  if (doc.format === "pptx") {
    const slides = doc.slides ?? [];
    if (slides.length === 0) {
      return renderDegradedFallback(doc.previewDegradedReason);
    }
    const clampedIdx = Math.max(0, Math.min(slides.length - 1, activeSlideIdx));
    const currentSlide = slides[clampedIdx];

    return (
      <div
        className="doc-canvas-shell"
        data-testid="doc-preview-pptx"
        tabIndex={0}
        onKeyDown={(e) => {
          if (pptxMode !== "deck") return;
          if (e.key === "ArrowLeft") setActiveSlideIdx((i) => Math.max(0, i - 1));
          if (e.key === "ArrowRight") setActiveSlideIdx((i) => Math.min(slides.length - 1, i + 1));
        }}
      >
        <div className="doc-controls-bar">
          <div className="doc-controls-group">
            <button
              type="button"
              className={`btn doc-ctrl-btn ${pptxMode === "deck" ? "btn-primary" : ""}`}
              onClick={() => setPptxMode("deck")}
            >
              幻灯片
            </button>
            <button
              type="button"
              className={`btn doc-ctrl-btn ${pptxMode === "outline" ? "btn-primary" : ""}`}
              onClick={() => setPptxMode("outline")}
            >
              大纲列表
            </button>
          </div>

          {pptxMode === "deck" ? (
            <div className="doc-controls-group">
              <button
                type="button"
                className="btn doc-ctrl-btn"
                data-testid="pptx-prev-slide"
                disabled={clampedIdx <= 0}
                onClick={() => setActiveSlideIdx((i) => Math.max(0, i - 1))}
              >
                上一页
              </button>
              <span className="doc-ctrl-readout" data-testid="pptx-slide-indicator">
                {clampedIdx + 1} / {slides.length}
              </span>
              <button
                type="button"
                className="btn doc-ctrl-btn"
                data-testid="pptx-next-slide"
                disabled={clampedIdx >= slides.length - 1}
                onClick={() => setActiveSlideIdx((i) => Math.min(slides.length - 1, i + 1))}
              >
                下一页
              </button>
            </div>
          ) : (
            <span className="doc-ctrl-meta">共 {slides.length} 页幻灯片</span>
          )}
        </div>

        <div className="doc-scroll-body">
          {pptxMode === "deck" ? (
            <div className="doc-pptx-stage">
              <div className="doc-slide-canvas" data-testid="pptx-active-slide">
                <div className="doc-slide-badge">Slide {currentSlide.slideNumber}</div>
                <h2 className="doc-slide-title">{currentSlide.title}</h2>
                <div className="doc-slide-content">
                  {currentSlide.blocks
                    .filter((b) => !(b.type === "heading" && b.text === currentSlide.title))
                    .map((block) => {
                      if (block.type === "table" && block.rows && block.rows.length > 0) {
                        const [header, ...body] = block.rows;
                        return (
                          <div key={block.id} className="md-table-wrap">
                            <table className="md-table">
                              <thead>
                                <tr>
                                  {header.map((c, ci) => (
                                    <th key={ci}>{c}</th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody>
                                {body.map((r, ri) => (
                                  <tr key={ri}>
                                    {header.map((_, ci) => (
                                      <td key={ci}>{r[ci] ?? ""}</td>
                                    ))}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        );
                      }
                      return (
                        <p key={block.id} className="doc-slide-para">
                          {block.text}
                        </p>
                      );
                    })}
                  {currentSlide.blocks.length <= 1 && currentSlide.imageCount > 0 ? (
                    <div className="doc-figure-placeholder">
                      包含 {currentSlide.imageCount} 张内嵌图片（可点击“外部打开”查看完整排版）
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="doc-slide-strip" role="tablist" aria-label="幻灯片缩略导航">
                {slides.map((s, idx) => (
                  <button
                    key={s.slideNumber}
                    type="button"
                    role="tab"
                    aria-selected={idx === clampedIdx}
                    className={`doc-slide-thumb ${idx === clampedIdx ? "active" : ""}`}
                    onClick={() => setActiveSlideIdx(idx)}
                  >
                    <span className="doc-slide-thumb-no">{s.slideNumber}</span>
                    <span className="doc-slide-thumb-title">{s.title}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="doc-pptx-outline">
              {slides.map((s) => (
                <div key={s.slideNumber} className="doc-outline-slide-section">
                  <div className="doc-outline-slide-head">
                    <span className="doc-slide-badge">Slide {s.slideNumber}</span>
                    <strong>{s.title}</strong>
                  </div>
                  {renderStructuredBlocks(
                    s.blocks.filter((b) => !(b.type === "heading" && b.text === s.title))
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  // ── 5. DOCX Structured Viewer ───────────────────────────────
  if (doc.format === "docx") {
    const blocks = doc.blocks ?? [];
    const headings = doc.headings ?? [];
    if (blocks.length === 0) {
      return renderDegradedFallback(doc.previewDegradedReason);
    }

    return (
      <div className="doc-canvas-shell" data-testid="doc-preview-docx">
        <div className="doc-controls-bar">
          <div className="doc-controls-group">
            {headings.length > 0 ? (
              <button
                type="button"
                className={`btn doc-ctrl-btn ${showToc ? "btn-primary" : ""}`}
                onClick={() => setShowToc((v) => !v)}
              >
                目录 ({headings.length})
              </button>
            ) : null}
            <input
              type="search"
              className="doc-inline-search"
              placeholder="搜索文档段落…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>
          <span className="doc-ctrl-meta">{blocks.length} 段</span>
        </div>

        {showToc && headings.length > 0 ? (
          <div className="doc-toc-drawer" data-testid="doc-toc-drawer">
            {headings.map((h) => (
              <button
                key={h.id}
                type="button"
                className={`doc-outline-item lvl-${Math.min(3, h.level)}`}
                onClick={() => {
                  document.getElementById(`doc-block-${h.id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
                  if (compact) setShowToc(false);
                }}
              >
                <span>{h.text}</span>
              </button>
            ))}
          </div>
        ) : null}

        <div className="doc-scroll-body">
          <div className="doc-paper-surface">{renderStructuredBlocks(blocks, searchQuery)}</div>
        </div>
      </div>
    );
  }

  // ── 6. XLSX Multi-Sheet Viewer ──────────────────────────────
  if (doc.format === "xlsx") {
    const sheets = doc.sheets ?? [];
    if (sheets.length === 0 || !activeXlsxSheet) {
      return renderDegradedFallback(doc.previewDegradedReason);
    }
    const sheet = activeXlsxSheet;
    const headerRow = sheet.rows[0];
    const filtered = filteredXlsxRows;
    const visibleXlsxRows = filtered.slice(0, xlsxRowLimit);

    return (
      <div className="doc-canvas-shell" data-testid="doc-preview-xlsx">
        <div className="doc-controls-bar">
          <div className="doc-controls-group">
            {sheets.map((s, idx) => (
              <button
                key={s.name}
                type="button"
                className={`btn doc-ctrl-btn ${idx === activeSheetIdx ? "btn-primary" : ""}`}
                onClick={() => {
                  setActiveSheetIdx(idx);
                  setXlsxRowLimit(200);
                }}
              >
                {s.name}
              </button>
            ))}
          </div>
          <input
            type="search"
            className="doc-inline-search"
            placeholder="筛选行…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>

        <div className="doc-scroll-body">
          <div className="doc-table-meta">
            <span>{sheet.totalRows} 行 × {sheet.totalCols} 列</span>
            {sheet.truncated ? <span>仅预览前 500 行</span> : null}
          </div>
          {headerRow ? (
            <>
              <div className="md-table-wrap doc-table-wrap">
                <table className="md-table doc-data-table">
                  <thead>
                    <tr>
                      <th className="doc-row-idx-col">#</th>
                      {headerRow.map((h, ci) => (
                        <th key={ci}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {visibleXlsxRows.map((row, ri) => (
                      <tr key={ri}>
                        <td className="doc-row-idx-col">{ri + 1}</td>
                        {headerRow.map((_, ci) => (
                          <td key={ci}>{row[ci] ?? ""}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {filtered.length > xlsxRowLimit ? (
                <div className="doc-table-footer">
                  <button
                    type="button"
                    className="btn doc-ctrl-btn"
                    data-testid="xlsx-load-more"
                    onClick={() => setXlsxRowLimit((prev) => prev + 200)}
                  >
                    显示更多 200 行（当前 {visibleXlsxRows.length} / {filtered.length}）
                  </button>
                  <button
                    type="button"
                    className="btn doc-ctrl-btn"
                    onClick={() => setXlsxRowLimit(filtered.length)}
                  >
                    显示全部
                  </button>
                </div>
              ) : null}
            </>
          ) : (
            <div className="empty-state">当前工作表为空</div>
          )}
        </div>
      </div>
    );
  }

  // ── 7. CSV / TSV Table Viewer ───────────────────────────────
  if (doc.format === "csv") {
    const headerRow = csvRows[0] ?? [];
    const visibleBody = filteredCsvBody.slice(0, csvRowLimit);

    return (
      <div className="doc-canvas-shell" data-testid="doc-preview-csv">
        <div className="doc-controls-bar">
          <div className="doc-controls-group">
            <button
              type="button"
              className={`btn doc-ctrl-btn ${csvMode === "table" ? "btn-primary" : ""}`}
              onClick={() => setCsvMode("table")}
            >
              表格视图
            </button>
            <button
              type="button"
              className={`btn doc-ctrl-btn ${csvMode === "raw" ? "btn-primary" : ""}`}
              onClick={() => setCsvMode("raw")}
            >
              原始文本
            </button>
          </div>
          <div className="doc-controls-group">
            <input
              type="search"
              className="doc-inline-search"
              placeholder="筛选单元格…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            <span className="doc-ctrl-meta">
              {Math.max(0, csvRows.length - 1)} 行 · {headerRow.length} 列
            </span>
          </div>
        </div>

        <div className="doc-scroll-body">
          {csvMode === "table" && headerRow.length > 0 ? (
            <>
              <div className="md-table-wrap doc-table-wrap">
                <table className="md-table doc-data-table" data-testid="csv-data-table">
                  <thead>
                    <tr>
                      <th className="doc-row-idx-col">#</th>
                      {headerRow.map((h, ci) => (
                        <th key={ci}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {visibleBody.map((row, ri) => (
                      <tr key={ri}>
                        <td className="doc-row-idx-col">{ri + 1}</td>
                        {headerRow.map((_, ci) => (
                          <td key={ci}>{row[ci] ?? ""}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {filteredCsvBody.length > csvRowLimit ? (
                <div style={{ padding: "8px 0", textAlign: "center" }}>
                  <button
                    type="button"
                    className="btn doc-ctrl-btn"
                    onClick={() => setCsvRowLimit((n) => n + 200)}
                  >
                    加载更多行（剩余 {filteredCsvBody.length - csvRowLimit} 行）
                  </button>
                </div>
              ) : null}
            </>
          ) : (
            renderLineNumberedText(doc.content ?? "")
          )}
        </div>
      </div>
    );
  }

  // ── 8. Markdown Viewer ──────────────────────────────────────
  if (doc.format === "markdown") {
    const headings = doc.headings ?? [];
    return (
      <div className="doc-canvas-shell" data-testid="doc-preview-markdown">
        <div className="doc-controls-bar">
          <div className="doc-controls-group">
            <button
              type="button"
              className={`btn doc-ctrl-btn ${mdMode === "rendered" ? "btn-primary" : ""}`}
              onClick={() => setMdMode("rendered")}
            >
              渲染
            </button>
            <button
              type="button"
              className={`btn doc-ctrl-btn ${mdMode === "source" ? "btn-primary" : ""}`}
              onClick={() => setMdMode("source")}
            >
              源码
            </button>
            {headings.length > 0 ? (
              <button
                type="button"
                className={`btn doc-ctrl-btn ${showToc ? "btn-primary" : ""}`}
                onClick={() => setShowToc((v) => !v)}
              >
                目录 ({headings.length})
              </button>
            ) : null}
          </div>
          <div className="doc-controls-group">
            <input
              type="search"
              className="doc-inline-search"
              placeholder="文内搜索…"
              data-testid="doc-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery.trim() ? (
              <span className="doc-ctrl-meta" data-testid="doc-search-count">
                {textSearchHits.length} 处
              </span>
            ) : null}
          </div>
        </div>

        {showToc && headings.length > 0 ? (
          <div className="doc-toc-drawer" data-testid="doc-outline">
            {headings.map((h) => (
              <button
                key={h.id}
                type="button"
                className={`doc-outline-item lvl-${Math.min(3, h.level)}`}
                onClick={() => {
                  if (h.line) jumpToLine(h.line);
                  if (compact) setShowToc(false);
                }}
              >
                <span>{h.text}</span>
                {h.line ? <span className="kbd-hint">L{h.line}</span> : null}
              </button>
            ))}
          </div>
        ) : null}

        {searchQuery.trim() && textSearchHits.length > 0 ? (
          <div className="doc-search-hits" data-testid="doc-search-results">
            {textSearchHits.slice(0, 6).map((hit) => (
              <button
                key={hit.line}
                type="button"
                className="doc-hit-row"
                onClick={() => jumpToLine(hit.line)}
              >
                <span className="kbd-hint">L{hit.line}</span>
                <span className="doc-hit-preview">{hit.preview}</span>
              </button>
            ))}
          </div>
        ) : null}

        <div className="doc-scroll-body">
          {mdMode === "rendered" ? (
            <div className="doc-paper-surface">
              <MarkdownRenderer
                content={doc.content ?? ""}
                onOpenExternal={onOpenExternalUrl}
                onOpenFile={onOpenRelatedFile}
              />
            </div>
          ) : (
            renderLineNumberedText(doc.content ?? "")
          )}
        </div>
      </div>
    );
  }

  // ── 9. JSON / Code / Plain Text Viewer ──────────────────────

  return (
    <div className="doc-canvas-shell" data-testid={`doc-preview-${doc.format}`}>
      <div className="doc-controls-bar">
        <div className="doc-controls-group">
          {doc.format === "json" ? (
            <>
              <button
                type="button"
                className={`btn doc-ctrl-btn ${jsonPretty ? "btn-primary" : ""}`}
                onClick={() => setJsonPretty(true)}
              >
                格式化
              </button>
              <button
                type="button"
                className={`btn doc-ctrl-btn ${!jsonPretty ? "btn-primary" : ""}`}
                onClick={() => setJsonPretty(false)}
              >
                原始
              </button>
              {!jsonInfo.valid ? <span className="doc-warn-badge">JSON 语法异常</span> : null}
            </>
          ) : null}
          <button
            type="button"
            className={`btn doc-ctrl-btn ${codeWrap ? "btn-primary" : ""}`}
            onClick={() => setCodeWrap((v) => !v)}
          >
            {codeWrap ? "取消换行" : "自动换行"}
          </button>
          <button type="button" className="btn doc-ctrl-btn" onClick={handleCopyContent}>
            <IconCopy size={11} /> {copied ? "已复制" : "复制"}
          </button>
        </div>

        <div className="doc-controls-group">
          <input
            type="search"
            className="doc-inline-search"
            placeholder="搜索代码行…"
            data-testid="doc-search-input"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          {searchQuery.trim() ? (
            <span className="doc-ctrl-meta" data-testid="doc-search-count">
              {textSearchHits.length} 处
            </span>
          ) : null}
        </div>
      </div>

      {searchQuery.trim() && textSearchHits.length > 0 ? (
        <div className="doc-search-hits" data-testid="doc-search-results">
          {textSearchHits.slice(0, 6).map((hit) => (
            <button
              key={hit.line}
              type="button"
              className="doc-hit-row"
              onClick={() => jumpToLine(hit.line)}
            >
              <span className="kbd-hint">L{hit.line}</span>
              <span className="doc-hit-preview">{hit.preview}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="doc-scroll-body">{renderLineNumberedText(displayRaw)}</div>
    </div>
  );
};
