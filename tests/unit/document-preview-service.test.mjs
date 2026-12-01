import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  previewDesktopDocument,
  renderDesktopPdfPage,
  extractGeneratedDocumentPath,
} from "../../dist/desktop/document-preview-service.js";

function resolvePython() {
  if (process.env.QLING_PYTHON_PATH && existsSync(process.env.QLING_PYTHON_PATH)) {
    return process.env.QLING_PYTHON_PATH;
  }
  // Prefer whatever `python`/`python3` is on PATH so this works on any machine and on CI runners;
  // only fall back to a per-user install when PATH has nothing usable.
  for (const candidate of process.platform === "win32"
    ? ["python", "python3", path.join(process.env.LOCALAPPDATA ?? "", "Programs", "Python", "Python312", "python.exe")]
    : ["python3", "python"]) {
    if (!candidate) continue;
    try {
      execFileSync(candidate, ["-c", "import sys"], { stdio: "ignore" });
      return candidate;
    } catch {
      // try the next candidate
    }
  }
  return process.platform === "win32" ? "python" : "python3";
}

describe("document-preview-service", () => {
  let tmpRoot;
  let workspaceDir;
  let stateDir;

  before(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), "qling-doc-preview-"));
    workspaceDir = path.join(tmpRoot, "workspace");
    stateDir = path.join(tmpRoot, "state");
    mkdirSync(path.join(workspaceDir, "docs"), { recursive: true });
    mkdirSync(path.join(stateDir, "artifacts"), { recursive: true });

    writeFileSync(
      path.join(workspaceDir, "docs", "guide.md"),
      "# 标题一\n\n正文内容。\n\n## 第二节\n\n- 列表项\n",
      "utf8"
    );
    writeFileSync(
      path.join(workspaceDir, "data.json"),
      '{"name":"qling","count":3}',
      "utf8"
    );
    writeFileSync(
      path.join(workspaceDir, "metrics.csv"),
      'name,score,note\n"Alpha, Inc",98,"ok"\nBeta,85,"good"\n',
      "utf8"
    );
    writeFileSync(path.join(workspaceDir, ".env"), "OPENAI_API_KEY=sk-secret123456\n", "utf8");
    writeFileSync(path.join(tmpRoot, "outside.txt"), "secret outside workspace", "utf8");

    // Minimal valid 1x1 PNG
    const png1x1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
      "base64"
    );
    writeFileSync(path.join(workspaceDir, "pixel.png"), png1x1);

    // Generate real PDF, DOCX, PPTX fixtures using local Python libraries
    const py = resolvePython();
    const genScript = `
import sys, os
ws = sys.argv[1]
import pymupdf
pdf = pymupdf.open()
p1 = pdf.new_page()
p1.insert_text((72, 72), "Qling PDF Page One", fontsize=18)
p2 = pdf.new_page()
p2.insert_text((72, 72), "Qling PDF Page Two", fontsize=14)
pdf.save(os.path.join(ws, "sample.pdf"))
pdf.close()

from docx import Document
doc = Document()
doc.add_heading("Project Overview", level=1)
doc.add_paragraph("Structured DOCX preview paragraph.")
tbl = doc.add_table(rows=2, cols=2)
tbl.cell(0, 0).text = "Metric"
tbl.cell(0, 1).text = "Value"
tbl.cell(1, 0).text = "Latency"
tbl.cell(1, 1).text = "42ms"
doc.save(os.path.join(ws, "sample.docx"))

from pptx import Presentation
prs = Presentation()
s1 = prs.slides.add_slide(prs.slide_layouts[1])
s1.shapes.title.text = "Architecture Deck"
s1.placeholders[1].text = "Fast sidebar preview"
s2 = prs.slides.add_slide(prs.slide_layouts[1])
s2.shapes.title.text = "Next Milestones"
s2.placeholders[1].text = "Ship Wave 2"
prs.save(os.path.join(ws, "sample.pptx"))
`;
    execFileSync(py, ["-c", genScript, workspaceDir], { windowsHide: true });
  });

  after(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("previews markdown with extracted headings", async () => {
    const res = await previewDesktopDocument(workspaceDir, stateDir, "docs/guide.md");
    assert.equal(res.format, "markdown");
    assert.equal(res.relativePath, "docs/guide.md");
    assert.equal(res.headings?.length, 2);
    assert.equal(res.headings?.[0].text, "标题一");
    assert.equal(res.headings?.[1].level, 2);
  });

  it("previews JSON, CSV, and PNG images", async () => {
    const jsonRes = await previewDesktopDocument(workspaceDir, stateDir, "data.json");
    assert.equal(jsonRes.format, "json");
    assert.ok(jsonRes.content?.includes('"qling"'));

    const csvRes = await previewDesktopDocument(workspaceDir, stateDir, "metrics.csv");
    assert.equal(csvRes.format, "csv");
    assert.ok(csvRes.content?.includes("Alpha, Inc"));

    const imgRes = await previewDesktopDocument(workspaceDir, stateDir, "pixel.png");
    assert.equal(imgRes.format, "image");
    assert.ok(imgRes.dataUrl?.startsWith("data:image/png;base64,"));
  });

  it("blocks path traversal outside workspace and blocks sensitive .env files", async () => {
    await assert.rejects(
      () => previewDesktopDocument(workspaceDir, stateDir, "../outside.txt"),
      /禁止访问工作区目录之外/
    );
    await assert.rejects(
      () => previewDesktopDocument(workspaceDir, stateDir, ".env"),
      /敏感凭据文件/
    );
  });

  it("previews PDF AST and renders PDF pages to PNG data URLs with bounds clamping", async () => {
    const preview = await previewDesktopDocument(workspaceDir, stateDir, "sample.pdf");
    assert.equal(preview.format, "pdf");
    assert.equal(preview.pageCount, 2);
    assert.ok((preview.blocks?.length ?? 0) > 0);

    const page1 = await renderDesktopPdfPage(workspaceDir, stateDir, "sample.pdf", 1, 1.0);
    assert.equal(page1.page, 1);
    assert.equal(page1.pageCount, 2);
    assert.ok(page1.dataUrl.startsWith("data:image/png;base64,"));
    assert.ok(page1.width > 100 && page1.height > 100);

    // Out-of-range page and scale clamp cleanly
    const clamped = await renderDesktopPdfPage(workspaceDir, stateDir, "sample.pdf", 99, 9.5);
    assert.equal(clamped.page, 2);
    assert.equal(clamped.scale, 2.2);
  });

  it("previews DOCX structured headings/tables and PPTX slide decks", async () => {
    const docxRes = await previewDesktopDocument(workspaceDir, stateDir, "sample.docx");
    assert.equal(docxRes.format, "docx");
    assert.ok(docxRes.headings?.some((h) => h.text === "Project Overview"));
    const tableBlock = docxRes.blocks?.find((b) => b.type === "table");
    assert.ok(tableBlock?.rows && tableBlock.rows.length === 2);

    const pptxRes = await previewDesktopDocument(workspaceDir, stateDir, "sample.pptx");
    assert.equal(pptxRes.format, "pptx");
    assert.equal(pptxRes.pageCount, 2);
    assert.equal(pptxRes.slides?.length, 2);
    assert.equal(pptxRes.slides?.[0].title, "Architecture Deck");
    assert.equal(pptxRes.slides?.[1].title, "Next Milestones");
  });

  it("bounds large text previews instead of loading the whole file", async () => {
    // 4 MB of text: the preview must report truncation and return only the capped window, proving
    // the read itself is bounded rather than a whole-file read that is sliced afterwards.
    const bigPath = path.join(workspaceDir, "docs", "huge.log");
    writeFileSync(bigPath, "x".repeat(4 * 1024 * 1024), "utf8");

    const res = await previewDesktopDocument(workspaceDir, stateDir, "docs/huge.log");
    assert.equal(res.truncated, true);
    assert.equal(res.content?.length, 512 * 1024);
  });

  it("detects freshly generated document deliverables from tool results", async () => {
    const now = Date.now();
    const fromWrite = await extractGeneratedDocumentPath(
      workspaceDir,
      "write",
      { path: "docs/guide.md" },
      "Wrote docs/guide.md",
      now
    );
    assert.equal(fromWrite?.relativePath, "docs/guide.md");

    const fromBash = await extractGeneratedDocumentPath(
      workspaceDir,
      "bash",
      { command: "python build_pdf.py" },
      `Generated "${path.join(workspaceDir, "sample.pdf")}" successfully`,
      now - 5000
    );
    assert.equal(fromBash?.relativePath, "sample.pdf");

    // Sensitive file must never auto-open
    const fromEnv = await extractGeneratedDocumentPath(
      workspaceDir,
      "write",
      { path: ".env" },
      "Wrote .env",
      now
    );
    assert.equal(fromEnv, null);
  });
});
