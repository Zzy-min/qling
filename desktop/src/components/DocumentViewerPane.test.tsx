import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { DesktopBridgeClient } from "../lib/desktop-client";
import { MarkdownRenderer } from "../lib/markdown";
import type { DesktopDocumentPreview, DesktopPdfPageRenderResult } from "./DocumentPreviewCanvas";
import { DocumentViewerPane } from "./DocumentViewerPane";
import { ToolCallCard } from "./ToolCallCard";

function createMockClient(
  previewByPath: Record<string, DesktopDocumentPreview>,
  pdfRender?: (path: string, page: number, scale: number) => Promise<DesktopPdfPageRenderResult>
) {
  const revealInFolder = vi.fn().mockResolvedValue({ ok: true });
  const openPath = vi.fn().mockResolvedValue({ ok: true });
  const rpc = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "document.preview") {
      const p = String(params?.path ?? "");
      if (previewByPath[p]) return previewByPath[p];
      throw new Error(`Not found: ${p}`);
    }
    if (method === "document.renderPdfPage" && pdfRender) {
      return pdfRender(String(params?.path ?? ""), Number(params?.page ?? 1), Number(params?.scale ?? 1.25));
    }
    throw new Error(`Unexpected RPC: ${method}`);
  });

  const client = {
    rpc,
    onEvent: vi.fn(() => () => {}),
    onComposeText: vi.fn(() => () => {}),
    pickDirectory: vi.fn(),
    pickFiles: vi.fn(),
    saveFile: vi.fn(),
    revealInFolder,
    openExternal: vi.fn().mockResolvedValue({ ok: true }),
    openPath,
    setThemeOverlay: vi.fn(),
    newWindow: vi.fn(),
    openQuickAsk: vi.fn(),
    sendQuickAskPrompt: vi.fn(),
    closeQuickAsk: vi.fn(),
    getDesktopMeta: vi.fn(),
  } as unknown as DesktopBridgeClient & { openPath: typeof openPath };

  return { client, rpc, revealInFolder, openPath };
}

describe("DocumentViewerPane & DocumentPreviewCanvas", () => {
  it("renders empty state and recent document switcher", () => {
    const { client } = createMockClient({});
    const onSelect = vi.fn();
    render(
      <DocumentViewerPane
        client={client}
        activeDocumentPath={null}
        recentDocuments={[{ path: "docs/spec.md", title: "spec.md", openedAt: 1 }]}
        onSelectDocument={onSelect}
      />
    );
    expect(screen.getByTestId("doc-viewer-empty")).toBeInTheDocument();
    fireEvent.click(screen.getByText("spec.md"));
    expect(onSelect).toHaveBeenCalledWith("docs/spec.md");
  });

  it("renders Markdown with header actions (copy, reveal, open externally) and TOC toggle", async () => {
    const mdDoc: DesktopDocumentPreview = {
      relativePath: "docs/plan.md",
      fullPath: "D:\\repo\\docs\\plan.md",
      fileName: "plan.md",
      extension: ".md",
      format: "markdown",
      language: "markdown",
      size: 256,
      truncated: false,
      content: "# Architecture\n\nDetails here.\n\n## Steps\n\n- Step 1\n",
      headings: [
        { id: "md-h-1", level: 1, text: "Architecture", line: 1 },
        { id: "md-h-5", level: 2, text: "Steps", line: 5 },
      ],
    };
    const { client, revealInFolder, openPath } = createMockClient({ "docs/plan.md": mdDoc });
    render(
      <DocumentViewerPane
        client={client}
        activeDocumentPath="docs/plan.md"
        recentDocuments={[{ path: "docs/plan.md", title: "plan.md", openedAt: 1 }]}
        onSelectDocument={vi.fn()}
      />
    );

    await waitFor(() => expect(screen.getByTestId("doc-preview-markdown")).toBeInTheDocument());
    expect(screen.getByTestId("doc-format-badge")).toHaveTextContent("MD");
    expect(screen.getByText("Architecture")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("doc-reveal-btn"));
    expect(revealInFolder).toHaveBeenCalledWith("D:\\repo\\docs\\plan.md");

    fireEvent.click(screen.getByTestId("doc-open-external-btn"));
    expect(openPath).toHaveBeenCalledWith("D:\\repo\\docs\\plan.md");

    fireEvent.click(screen.getByRole("button", { name: "目录 (2)" }));
    expect(screen.getByTestId("doc-outline")).toBeInTheDocument();
  });

  it("renders RFC-4180 CSV as an interactive table and supports raw toggle", async () => {
    const csvDoc: DesktopDocumentPreview = {
      relativePath: "data/report.csv",
      fullPath: "D:\\repo\\data\\report.csv",
      fileName: "report.csv",
      extension: ".csv",
      format: "csv",
      language: "csv",
      size: 120,
      truncated: false,
      content: 'Company,Score\n"Acme, LLC",95\nBeta,82\n',
    };
    const { client } = createMockClient({ "data/report.csv": csvDoc });
    render(
      <DocumentViewerPane
        client={client}
        activeDocumentPath="data/report.csv"
        recentDocuments={[]}
        onSelectDocument={vi.fn()}
      />
    );

    await waitFor(() => expect(screen.getByTestId("csv-data-table")).toBeInTheDocument());
    expect(screen.getByText("Acme, LLC")).toBeInTheDocument();
    expect(screen.getByText("95")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "原始文本" }));
    expect(screen.getByTestId("doc-code-lines")).toBeInTheDocument();
  });

  it("renders paginated PDF visual preview and switches to AST outline mode", async () => {
    const pdfDoc: DesktopDocumentPreview = {
      relativePath: "report.pdf",
      fullPath: "D:\\repo\\report.pdf",
      fileName: "report.pdf",
      extension: ".pdf",
      format: "pdf",
      language: "pdf",
      size: 4096,
      truncated: false,
      pageCount: 3,
      headings: [{ id: "h1", level: 1, text: "Executive Summary", page: 1 }],
      blocks: [
        { id: "h1", type: "heading", level: 1, text: "Executive Summary", page: 1 },
        { id: "p1", type: "paragraph", text: "Key metrics increased.", page: 1 },
      ],
    };
    const renderPdf = vi.fn(async (_p: string, page: number, scale: number) => ({
      page,
      pageCount: 3,
      width: 600,
      height: 800,
      scale,
      dataUrl: `data:image/png;base64,PAGE_${page}`,
    }));
    const { client } = createMockClient({ "report.pdf": pdfDoc }, renderPdf);

    render(
      <DocumentViewerPane
        client={client}
        activeDocumentPath="report.pdf"
        recentDocuments={[]}
        onSelectDocument={vi.fn()}
      />
    );

    await waitFor(() => expect(screen.getByTestId("pdf-rendered-page-img")).toBeInTheDocument());
    expect(screen.getByTestId("pdf-page-indicator")).toHaveTextContent("1 / 3");

    fireEvent.click(screen.getByTestId("pdf-next-page"));
    await waitFor(() => expect(screen.getByTestId("pdf-page-indicator")).toHaveTextContent("2 / 3"));
    expect(renderPdf).toHaveBeenCalledWith("report.pdf", 2, 1.25);

    fireEvent.click(screen.getByTestId("pdf-mode-outline"));
    expect(screen.getByText("Executive Summary")).toBeInTheDocument();
    expect(screen.getByText("Key metrics increased.")).toBeInTheDocument();
  });

  it("renders PPTX slide deck with slide navigation", async () => {
    const pptxDoc: DesktopDocumentPreview = {
      relativePath: "deck.pptx",
      fullPath: "D:\\repo\\deck.pptx",
      fileName: "deck.pptx",
      extension: ".pptx",
      format: "pptx",
      language: "pptx",
      size: 8192,
      truncated: false,
      pageCount: 2,
      slides: [
        {
          slideNumber: 1,
          title: "Launch Plan",
          blocks: [{ id: "s1p1", type: "paragraph", text: "Q4 Goals" }],
          imageCount: 0,
          tableCount: 0,
        },
        {
          slideNumber: 2,
          title: "Metrics",
          blocks: [{ id: "s2p1", type: "paragraph", text: "99.9% uptime" }],
          imageCount: 0,
          tableCount: 0,
        },
      ],
    };
    const { client } = createMockClient({ "deck.pptx": pptxDoc });
    render(
      <DocumentViewerPane
        client={client}
        activeDocumentPath="deck.pptx"
        recentDocuments={[]}
        onSelectDocument={vi.fn()}
      />
    );

    await waitFor(() => expect(screen.getByTestId("pptx-active-slide")).toBeInTheDocument());
    expect(screen.getByTestId("pptx-slide-indicator")).toHaveTextContent("1 / 2");
    expect(screen.getByText("Q4 Goals")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("pptx-next-slide"));
    expect(screen.getByTestId("pptx-slide-indicator")).toHaveTextContent("2 / 2");
    expect(screen.getByText("99.9% uptime")).toBeInTheDocument();
  });

  it("exposes clickable deliverable pill on ToolCallCard and root doc chips in MarkdownRenderer", () => {
    const onOpenFile = vi.fn();
    render(
      <>
        <ToolCallCard
          toolCall={{
            id: "tc1",
            toolName: "write",
            args: { path: "docs/summary.md" },
            summary: "docs/summary.md",
            status: "succeeded",
            startedAt: 1,
          }}
          onOpenFile={onOpenFile}
        />
        <MarkdownRenderer content="See `report.pdf` and `README.md`." onOpenFile={onOpenFile} />
      </>
    );

    fireEvent.click(screen.getByTestId("tool-deliverable-pill"));
    expect(onOpenFile).toHaveBeenCalledWith("docs/summary.md");

    fireEvent.click(screen.getByRole("button", { name: "report.pdf" }));
    expect(onOpenFile).toHaveBeenCalledWith("report.pdf");

    fireEvent.click(screen.getByRole("button", { name: "README.md" }));
    expect(onOpenFile).toHaveBeenCalledWith("README.md");
  });
});
