# Qling Desktop — In-App Sidebar Document Viewer Specification & Implementation Plan

- **Date:** 2026-11-29
- **Owner:** `doc-viewer-lead`
- **Requirement:** Requirement 3 — "为 Agent 内置文档直接应用内打开的功能：可以在侧边栏呈现文档"
- **Status:** Phase 1 Spec (awaiting coordinator Phase 2 greenlight)

---

## 1. Executive Summary & Current-State Diagnosis

Qling Desktop already has a strong foundation for both document parsing and workspace file preview:
- **Backend Document Intelligence (`src/documents/parser.ts`, `scripts/doc_engine.py`)**: Already parses `.pdf` (`pymupdf`), `.docx` (`python-docx`), `.pptx` (`python-pptx`), `.xlsx` (`openpyxl`), `.md`, `.txt`, `.csv`, `.html` into a structured `DocumentAST` with SHA-256 caching. All five Python libraries (`pymupdf`, `docx`, `pptx`, `openpyxl`, `PIL`) are verified installed in the local Python 3.12 runtime.
- **Workspace File Service (`src/desktop/workspace-service.ts`)**: Enforces workspace jail (`realpath` check) and sensitive file redaction (`.env`, `.pem`, `.key`, credential files), currently supporting text, markdown, and images (`data:` URLs up to 4 MB), while treating `.pdf`, `.docx`, `.pptx`, `.xlsx` as opaque `"binary"`.
- **Desktop UI (`desktop/src/App.tsx`, `InspectorPane.tsx`, `FilesWorkspace.tsx`, `ChatWorkbench.tsx`, `useDesktopWorkbench.ts`)**:
  - `openFileInWorkspace(path)` currently switches `activeView` to `"files"`, pulling the user **out of the Chat conversation** whenever they click a file path chip in an Agent response.
  - `InspectorPane` has 4 tabs (`timeline | approvals | changes | context`), max width `540px`, and is completely hidden when `window.innerWidth < 1100`.
  - `desktop/index.html` enforces a strict CSP: `img-src 'self' data:; object-src 'none'`.
  - Electron `main.cjs` exposes `revealInFolder` (`shell.showItemInFolder`) and `openExternal` (`https?://` only), but has no safe local `openPath` (`shell.openPath`) for opening a document in its native desktop app.

**Goal:** Enable users and the Agent to open and inspect documents **in-app directly inside the right-hand sidebar (`InspectorPane`) alongside Chat**, supporting Markdown, Code/Text/JSON/CSV, Images, PDF, DOCX, PPTX, and XLSX — with zero CSP relaxation and zero heavy new native dependencies.

---

## 2. Architecture & Data Flow

```
┌─────────────────────────────────────────────────────────────────────────┐
│ React Renderer (desktop/src/)                                           │
│                                                                         │
│  ChatWorkbench / MarkdownRenderer / ToolCallCard                        │
│    └─ click file chip or deliverable pill ──► openDocumentInSidebar()   │
│  FilesWorkspace                                                         │
│    └─ "在侧边栏打开" button ─────────────────► openDocumentInSidebar()   │
│  useDesktopWorkbench                                                    │
│    ├─ handles push event `document.open` (auto-open on Agent creation)  │
│    ├─ maintains `activeDocumentPath`, `recentDocuments[]`, `autoOpen`   │
│    └─ opens InspectorPane on tab `"document"`                           │
│                                                                         │
│  InspectorPane (tab = "document")                                       │
│    └─ DocumentViewerPane (header, controls, MRU switcher)               │
│         └─ DocumentPreviewCanvas (shared with FilesWorkspace)           │
│              ├─ MarkdownRenderer + Source/TOC/Search                    │
│              ├─ Code / Pretty JSON / Interactive CSV Table              │
│              ├─ Image Viewer (zoom, fit, checkerboard)                  │
│              ├─ PDF Viewer (on-demand PNG pages + AST Outline/Text)     │
│              └─ Office Viewer (DOCX structured, PPTX slides, XLSX tabs) │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ Typed JSON-RPC 2.0 + Push Events (Stdio)
┌───────────────────────────────▼─────────────────────────────────────────┐
│ Electron Main (desktop/electron/main.cjs & preload.cjs)                 │
│  - Forwards `document.*` RPC calls to Node Desktop Host                 │
│  - Adds `qling:shell:open-path` (safe non-executable local openPath)    │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │
┌───────────────────────────────▼─────────────────────────────────────────┐
│ Node Desktop Host (src/desktop/)                                        │
│  - `document-preview-service.ts` (NEW):                                 │
│      • Workspace-jailed + `stateDir/artifacts` read-only access         │
│      • Sensitive file redaction (reuses `isSensitiveWorkspaceFile`)     │
│      • Dispatches Markdown/Code/JSON/CSV/Image directly in Node         │
│      • Dispatches PDF/DOCX/PPTX/XLSX via `src/documents/parser.ts`      │
│        and `scripts/doc_engine.py render-pdf-page` (with LRU cache)     │
│  - `session-supervisor.ts`:                                             │
│      • RPCs: `document.preview`, `document.renderPdfPage`               │
│      • Push event `document.open` emitted when Agent tools create/edit  │
│        presentable document deliverables                                │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 3. Protocol & RPC Contracts (`src/desktop/protocol.ts`)

### 3.1 New Types

```ts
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
  // Text / Markdown / Code / JSON / CSV
  content?: string;
  // Image (PNG/JPG/SVG/WebP/GIF)
  dataUrl?: string;
  // Structured AST preview (PDF outline/text, DOCX)
  pageCount?: number | null;
  headings?: DesktopDocumentHeading[];
  blocks?: DesktopDocumentBlock[];
  // PPTX slide deck preview
  slides?: DesktopSlidePreview[];
  // XLSX multi-sheet preview
  sheets?: DesktopSheetPreview[];
  // Diagnostics & graceful fallback info
  warnings?: string[];
  previewDegradedReason?: string;
}

export interface DesktopPdfPageRenderResult {
  page: number;
  pageCount: number;
  width: number;
  height: number;
  scale: number;
  dataUrl: string; // data:image/png;base64,...
}
```

### 3.2 New RPC Methods

| RPC Method | Params | Returns | Notes |
|---|---|---|---|
| `document.preview` | `{ path: string }` | `DesktopDocumentPreview` | Accepts workspace-relative path OR absolute path inside workspace / `stateDir/artifacts`. Rejects sensitive files & paths outside sandbox. |
| `document.renderPdfPage` | `{ path: string; page: number; scale?: number }` | `DesktopPdfPageRenderResult` | Renders 1-based PDF page via `doc_engine.py render-pdf-page` (`pymupdf`), clamped scale `[0.75, 2.2]`, backed by an in-memory LRU cache (max 24 rendered pages keyed by `fileHash:page:scale`). |

### 3.3 New Push Event

```ts
| {
    type: "document.open";
    sessionId: string;
    runId?: string;
    path: string;
    title?: string;
    reason: "generated" | "edited" | "opened" | "user";
    autoOpen?: boolean;
    timestamp: number;
  }
```

### 3.4 New Electron Preload API (`desktop/electron/preload.cjs` & `desktop-client.ts`)

- `openPath(filePath: string): Promise<{ ok: boolean; error?: string }>` → IPC `qling:shell:open-path`.
- Security guard in `main.cjs`:
  - `requireWorkbenchFrame(event)`
  - `isSafeLocalRevealPath(target)` (blocks UNC/SMB `\\...`, requires absolute path)
  - `fs.existsSync(target)` and `fs.statSync(target).isFile()`
  - **Executable denylist**: refuses `.exe`, `.bat`, `.cmd`, `.com`, `.msi`, `.ps1`, `.vbs`, `.vbe`, `.js`, `.jse`, `.wsf`, `.wsh`, `.scr`, `.pif`, `.lnk`, `.reg`, `.hta`, `.cpl`, `.dll`, `.sys`.
  - Calls `shell.openPath(target)`.

---

## 4. Format Support Matrix & Rendering Strategy

| Format | Extensions | Backend Strategy | Frontend Renderer | Controls |
|---|---|---|---|---|
| **Markdown** | `.md`, `.markdown` | UTF-8 read (512 KB cap) + heading extraction | `MarkdownRenderer` (rendered) / line-numbered source | Rendered/Source toggle, TOC drawer, in-doc search |
| **Code / Text** | `.ts`, `.tsx`, `.js`, `.py`, `.rs`, `.go`, `.java`, `.css`, `.html`, `.yml`, `.yaml`, `.toml`, `.sql`, `.xml`, `.sh`, `.ps1`, `.txt`, `.log` | UTF-8 read (512 KB cap) + language map | Line-numbered monospace viewer | Wrap toggle, copy content, in-doc search |
| **JSON** | `.json` | UTF-8 read (512 KB cap) | Pretty-printed JSON view (2-space indent) + raw view fallback on invalid JSON | Pretty/Raw toggle, copy, in-doc search |
| **CSV / TSV** | `.csv`, `.tsv` | UTF-8 read (512 KB cap) | RFC-4180 client parser → sticky-header table (virtualized/capped at first 500 rows with "load more") + Raw text toggle | Table/Raw toggle, row filter search, row/col count badge |
| **Images** | `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.svg` | Base64 `data:` URL (8 MB cap) | `<img src={dataUrl}>` inside zoomable stage with subtle checkerboard for transparency (SVG via `<img>` never runs scripts) | Zoom out / % / Zoom in / Fit / 100% |
| **PDF** | `.pdf` | `doc_engine.py render-pdf-page` (`pymupdf` PNG `data:` URL) + `parseDocument` AST for outline/text | **Visual mode (default)**: rendered page `<img>` with prev/next/page-jump & zoom; **Outline/Text mode**: structured AST headings, paragraphs & tables | Prev / `Page X / Y` / Next, Zoom (75%–150%), Visual/Outline toggle |
| **DOCX** | `.docx` | `parseDocument` (`python-docx`) with SHA-256 cache | Structured document typography (H1–H4, paragraphs, formatted HTML tables) + collapsible TOC | TOC toggle, diagnostics badge (tables/images), search |
| **PPTX** | `.pptx` | `parseDocument` (`python-pptx`) grouped by `page` (slideNumber) | **Slide Stage**: 16:9 card rendering slide title, text blocks, and tables + compact slide strip (number + title) + keyboard `←`/`→`; **Outline mode**: all slides vertically | Prev / `Slide X / Y` / Next, Deck/Outline toggle |
| **XLSX** | `.xlsx` | `parseDocument` (`openpyxl`) grouped by worksheet | Sheet tab strip + clean sticky-header HTML table per sheet | Sheet tabs, row filter, row/col count |
| **Fallback / Binary** | Any other or Python unavailable | Safe metadata + `previewDegradedReason` | Clean empty/fallback surface with file metadata + **"使用外部应用打开"** & **"在资源管理器中定位"** | Open Externally, Reveal in Explorer, Copy Path |

> **Why `pymupdf` page-to-PNG instead of `<iframe src="file://...">` or `pdfjs-dist`?**
> 1. `desktop/index.html` strictly sets `object-src 'none'` and `default-src 'self'`; `img-src 'self' data:` is already permitted.
> 2. `pymupdf` is already installed and used by `scripts/doc_engine.py`, adding **0 npm packages** and **0 bundle bloat** to the Electron renderer.
> 3. Single-page on-demand rendering + LRU cache makes 100+ page PDFs open in `< 150ms`.

---

## 5. Entry Points & Automatic "Open in Sidebar" Flow

### 5.1 Clicking File Paths & Deliverable Pills in Chat
1. **`MarkdownRenderer` (`desktop/src/lib/markdown.tsx`)**:
   - Broaden inline backtick path detection so both relative paths with subdirectories (`docs/spec.md`, `output/report.pdf`), root-level document filenames (`README.md`, `summary.docx`, `deck.pptx`, `data.csv`), and Windows paths (`docs\report.pdf`, `D:\...\file.md`) render as clickable `.md-file-chip` buttons with a subtle `IconFile`.
   - Clicking a chip invokes `onOpenFile(path)` → in `ChatWorkbench`, this now calls `wb.openDocumentInSidebar(path)` instead of switching away from Chat.
2. **Deliverable Pills on `ToolCallCard` (`desktop/src/components/ToolCallCard.tsx`)**:
   - When a succeeded tool call has a file path argument (`write`, `patch`, `anchored_edit`, `read`) or outputs a recognizable workspace document path, render a compact inline pill button (`打开 <basename>`) in the card header/body that opens the document directly in the right sidebar.

### 5.2 FilesWorkspace Integration
- `FilesWorkspace` reuses the shared `DocumentPreviewCanvas` component so users get the exact same rich PDF / DOCX / PPTX / XLSX / CSV / JSON / Image zoom preview in full-screen view too.
- Add a **"在侧边栏打开"** button in `FilesWorkspace`'s file header bar that calls `onOpenInSidebar(fileData.relativePath)` (switches to Chat view + opens the document in `InspectorPane` side-by-side).

### 5.3 Automatic "Open in Sidebar" When Agent Generates or Opens a Document
- In `src/desktop/session-supervisor.ts`, inside the `tool.result` handler (when `!failed`):
  - Detect document creation/editing from:
    1. `write` tool when `args.path` has a presentable document extension (`.md`, `.markdown`, `.html`, `.csv`, `.json`, `.txt`, `.svg`).
    2. `bash` tool or document workflow when tool output references a newly created/exported deliverable path ending in `.pdf`, `.docx`, `.pptx`, `.xlsx`, `.md`, `.png`, `.svg` that exists inside the workspace (verified via `stat` and `mtimeMs >= toolStartedAt - 2000` so we only trigger for freshly generated artifacts, never stale mentions!).
  - Emit `{ type: "document.open", sessionId, runId, path: relativePath, title: basename, reason: "generated", autoOpen: true, timestamp }`.
- In `useDesktopWorkbench.ts`:
  - Add `autoOpenDocuments` preference (default `true`, persisted in `localStorage` as `qling.autoOpenDocuments`, toggleable right from the viewer header).
  - On receiving `document.open`:
    - Push to `recentDocuments` (MRU, deduped, max 12).
    - Set `activeDocumentPath`.
    - If `event.autoOpen !== false && autoOpenDocuments`: open right sidebar (`inspectorOpen = true`, `inspectorTab = "document"`), and on narrow viewports (`< 1100px`), open the mobile/narrow document drawer or show a toast with a quick open button.

---

## 6. Sidebar UX & Responsive Layout Design

Following Qling's Warm Obsidian / Warm Alabaster aesthetic (Codex / Claude Desktop craft — **no generic SaaS card walls**, flat surfaces, hairline `--border-subtle` dividers, restrained `--accent` terracotta highlights):

1. **Inspector Tab**:
   - Add `"document"` tab (`文档`) to `InspectorPane`'s tablist (with a small dot indicator when a document is active).
   - Compatible with `@browser-pane-lead`'s planned `"browser"` tab — both are self-contained tab panels inside `InspectorPane`.
2. **Document Viewer Header (compact 2-row or single-wrap header)**:
   - Row 1: Format badge (`PDF`, `MD`, `DOCX`, `PPTX`, `XLSX`, `CSV`, `JSON`, `IMG`, `CODE`) + filename (with full relative path in `title` tooltip) + MRU document switcher dropdown (when `recentDocuments.length > 1`).
   - Row 2 (compact icon-action bar):
     - **复制路径** (Copy relative/full path, toast confirmation)
     - **资源管理器** (`client.revealInFolder(fullPath)`)
     - **外部打开** (`client.openPath(fullPath)`)
     - **刷新** (re-fetch latest file content from disk)
     - **全屏查看** (jump to `FilesWorkspace` with this file focused)
     - **自动打开开关** (subtle toggle for Agent auto-present behavior)
3. **Contextual Control Strip**:
   - Single 32px hairline-bordered bar below header containing only the controls relevant to the active format (e.g., PDF page nav + zoom + Visual/Outline; Markdown Rendered/Source + TOC + Search; Image zoom controls; PPTX slide nav).
4. **Responsive Split Layout**:
   - Expand `inspectorWidth` clamp in `useDesktopWorkbench.ts` from `[280, 540]` to `[300, 760]`.
   - When `openDocumentInSidebar` runs and `inspectorWidth < 460`, automatically widen to `Math.min(520, Math.max(460, window.innerWidth - 520))` so documents are immediately legible without crushing Chat.
   - When `window.innerWidth < 1100` (narrow viewport), if `inspectorOpen && inspectorTab === "document" && activeDocumentPath`, render `InspectorPane` as a clean right-anchored slide-over drawer (`position: fixed; right: 0; top: var(--titlebar-h); bottom: var(--statusbar-h); width: min(520px, 92vw); z-index: 40; box-shadow: var(--shadow-lg)`) with a subtle backdrop and close button / `Esc` key handler.

---

## 7. Implementation Plan (Phase 2)

1. **Backend PDF Page Renderer (`scripts/doc_engine.py`)**:
   - Add `render-pdf-page <file> <page> [scale]` CLI subcommand using `pymupdf` (`page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False).tobytes("png")`) returning base64 PNG `dataUrl` + dimensions + `pageCount`.
2. **Backend Document Preview Service (`src/desktop/document-preview-service.ts` — NEW)**:
   - Safe path resolution (workspace jail + read-only `stateDir/artifacts` + `isSensitiveWorkspaceFile` block).
   - Unified `previewDesktopDocument(workspaceDir, stateDir, targetPath)` covering all formats + SHA-256 AST reuse via `parseDocument` (`src/documents/parser.ts`).
   - `renderDesktopPdfPage(workspaceDir, stateDir, targetPath, page, scale)` with 24-entry LRU cache.
   - `extractGeneratedDocumentPath(workspaceDir, toolName, args, output, startedAt)` helper for automatic `document.open` push events.
3. **Protocol, Supervisor & Electron IPC**:
   - Add types & `document.open` event to `src/desktop/protocol.ts`.
   - Wire `document.preview`, `document.renderPdfPage`, and `document.open` emission in `src/desktop/session-supervisor.ts`.
   - Add `qling:shell:open-path` (with executable denylist) to `desktop/electron/main.cjs`, `preload.cjs`, and `desktop/src/lib/desktop-client.ts`.
4. **Frontend Document Viewer Components (NEW, isolated)**:
   - `desktop/src/components/DocumentPreviewCanvas.tsx`: Reusable multi-format renderer (Markdown, Code, Pretty JSON, RFC-4180 CSV table, Zoomable Image, Paginated PDF + Outline, Structured DOCX, PPTX Slide Deck, XLSX Sheet Tabs, Degraded Fallback).
   - `desktop/src/components/DocumentViewerPane.tsx`: Sidebar wrapper with header, format badge, MRU switcher, Copy Path / Reveal / Open Externally / Refresh / Expand buttons, and loading/error states.
   - `desktop/src/styles/document-viewer.css`: Dedicated stylesheet imported by `desktop/src/main.tsx` (minimizes merge conflicts in `app.css`).
5. **Workbench & Entry Point Integration**:
   - `desktop/src/state/useDesktopWorkbench.ts`: Add `"document"` to `InspectorTab`, `activeDocumentPath`, `recentDocuments`, `autoOpenDocuments`, `openDocumentInSidebar`, `closeDocumentInSidebar`, `document.open` push event handling, and wider `inspectorWidth` clamp `[300, 760]`.
   - `desktop/src/components/InspectorPane.tsx`: Render `"document"` tab delegating to `DocumentViewerPane`.
   - `desktop/src/App.tsx`: Wire document viewer props to `InspectorPane`, `ChatWorkbench`, `FilesWorkspace`, and narrow-viewport drawer support.
   - `desktop/src/lib/markdown.tsx` & `desktop/src/components/ToolCallCard.tsx`: Enhanced file-path chip matching + deliverable open pills.
   - `desktop/src/components/FilesWorkspace.tsx`: Upgrade preview area to use `DocumentPreviewCanvas` + add "在侧边栏打开" button.
6. **Tests & Fresh Verification**:
   - Backend unit tests (`tests/unit/document-preview-service.test.mjs`): path traversal & sensitive file blocking, Markdown/JSON/CSV/Image/PDF/DOCX/PPTX preview shaping, `extractGeneratedDocumentPath` heuristics.
   - Frontend Vitest tests (`desktop/src/components/DocumentViewerPane.test.tsx`): Markdown/JSON/CSV/Image/PDF/PPTX rendering, page/slide navigation, zoom controls, copy/reveal/open-externally actions, `document.open` auto-open flow, narrow-viewport drawer.
   - Run `npm run build`, `npm run desktop:build`, `npm run desktop:test`, and `node --test tests/unit/document-preview-service.test.mjs`.

---

## 8. Proposed Phase 2 File Ownership & Coordination

### Exclusive Ownership (New / Dedicated Files — Zero Conflict Risk)
- `src/desktop/document-preview-service.ts` *(new)*
- `desktop/src/components/DocumentPreviewCanvas.tsx` *(new)*
- `desktop/src/components/DocumentViewerPane.tsx` *(new)*
- `desktop/src/components/DocumentViewerPane.test.tsx` *(new)*
- `desktop/src/styles/document-viewer.css` *(new)*
- `tests/unit/document-preview-service.test.mjs` *(new)*
- `scripts/doc_engine.py` *(additive `render-pdf-page` subcommand only)*
- `desktop/src/components/FilesWorkspace.tsx`
- `desktop/src/components/ToolCallCard.tsx`
- `desktop/src/lib/markdown.tsx`

### Shared Files (Flagged for Coordinator Coordination — Especially with `@browser-pane-lead`)
| Shared File | Our Minimal, Additive Change | Coordination Note |
|---|---|---|
| `src/desktop/protocol.ts` | Add `DesktopDocumentPreview`, `DesktopPdfPageRenderResult`, and `document.open` union member to `DesktopPushEvent` | Purely additive types |
| `src/desktop/session-supervisor.ts` | Add `case "document.preview"` & `case "document.renderPdfPage"` + call `extractGeneratedDocumentPath` on `tool.result` | Isolated switch cases + 1 helper call |
| `desktop/electron/main.cjs` | Add `ipcMain.handle("qling:shell:open-path", ...)` with safe path + non-executable check | Shared with `@browser-pane-lead`; additive IPC handler only (no CSP or `webPreferences` change needed by us) |
| `desktop/electron/preload.cjs` | Expose `openPath: (filePath) => ipcRenderer.invoke("qling:shell:open-path", { filePath })` | 2-line additive entry |
| `desktop/src/lib/desktop-client.ts` | Add optional `openPath?(filePath: string): Promise<{ ok: boolean; error?: string }>` to `DesktopBridgeClient` | 1-line additive interface field |
| `desktop/src/state/useDesktopWorkbench.ts` | Add `"document"` to `InspectorTab`, document sidebar state (`activeDocumentPath`, `recentDocuments`, `openDocumentInSidebar`), `document.open` event handler, width clamp `[300, 760]` | Shared with `@browser-pane-lead` (who adds `"browser"` tab) |
| `desktop/src/components/InspectorPane.tsx` | Add `"document"` tab button + render `<DocumentViewerPane />` when `activeTab === "document"` | Shared with `@browser-pane-lead` (who adds `"browser"` tab) |
| `desktop/src/App.tsx` | Pass document viewer props to `InspectorPane`, wire `ChatWorkbench.onOpenFile` to `openDocumentInSidebar`, wire `FilesWorkspace.onOpenInSidebar`, support narrow-viewport drawer | Shared with `@browser-pane-lead` |
| `desktop/src/main.tsx` | Import `./styles/document-viewer.css` | 1-line import |
| `desktop/src/components/Icons.tsx` | Add lightweight SVG icons if needed (`IconZoomIn`, `IconZoomOut`, `IconMaximize`, `IconClose`) | Purely additive exports |
