# Qling Desktop — Codex-Style Right Sidebar (`InspectorPane`) Design Spec

Date: 2026-11-29  
Scope: `desktop/src/components/InspectorPane.tsx`, `desktop/src/styles/codex-inspector.css`, `desktop/src/lib/diff.ts`, `desktop/src/App.tsx`

## 1. Design Direction
Upgrade Qling Desktop's right-hand `InspectorPane` into an **OpenAI Codex Desktop App-style Right Panel** built on Qling's Warm Obsidian / Warm Alabaster tokens:
- **Top Segmented Pill Chrome (`.codex-inspector-header`)**: 40px top bar with horizontally scrollable compact pill tabs (`变更`, `文档`, `网页`, `时间线`, `授权`, `上下文`) plus right-aligned quick width-expand (`560px` ↔ `368px`) and close (`×`) ghost buttons.
- **Changes / Diff Review Accordion (`changes`)**:
  - Summary bar with branch badge, changed file count, aggregate `+add / -del` stats, inline file filter, Expand/Collapse All toggle, and refresh action.
  - Per-file collapsible diff cards showing status badge (`M`/`A`/`D`/`U`), split bold filename + muted directory path, per-file `+add`/`-del`, quick actions to preview in Document tab or open in Files workspace, and a 2-column line-number gutter (`old | new`) computed from `@@ -a,b +c,d @@` hunks.
- **Timeline Vertical Rail (`timeline`)**:
  - Segmented pill controls for `L1 / L2 / L3` disclosure and read-only replay, compact filter pills (`全部` / `工具` / `异常`), and a crisp vertical rail with 16px node indicators and expandable outputs. All existing `InspectorPane.test.tsx` / `InspectorReplay.test.tsx` hooks remain untouched.
- **Context Visual Meter (`context`)**:
  - Proportional context-window usage meter (`warn >= 65%`, `err >= 85%`), 4-cell KPI grid, `压缩上下文` action, and hairline key-value runtime spec list.
- **Approvals (`approvals`), Document (`document`), & Browser (`browser`)**:
  - Clean empty states and full-bleed `.flush` body hosting `<DocumentViewerPane />` and `<BrowserPane />`.

## 2. Backward Compatibility & Verification
- Preserve `className="inspector-pane codex-inspector"` on the root `<aside>` so `.inspector-drawer > .inspector-pane` narrow-viewport styles continue to apply cleanly.
- All new props on `InspectorPaneProps` (`onClose?`, `onResizeWidth?`) and fields on `DiffLine` (`oldLine?`, `newLine?`, `isMeta?`) are optional.
- Verify with `npm --prefix desktop run typecheck`, `npm --prefix desktop test`, and `npm --prefix desktop run build`.
