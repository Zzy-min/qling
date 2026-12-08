# Qling Studio UI Audit Remediation Spec (`31e7441`)

- **Date**: 2026-12-08
- **Target**: `desktop/` renderer & Electron shell following commit `31e7441`
- **Source Audit**: `c:\Users\Lenovo\OneDrive\Desktop\qling_studio_ui_31e7441.html`

## 1. Verified Findings & Premise Correction

All 8 genuine display anomalies (A1–A8) and 5 architectural gaps from the audit are confirmed in source:

- **A1 (P0)**: `.icon-badge` (`desktop/src/styles/app.css:169`) and `.browser-send-chat-btn:hover:not(:disabled)` (`desktop/src/styles/browser-pane.css:249`) hardcode `#fff` / `#ffffff` on `--accent: #2dd4bf` (1.92:1 contrast in dark mode). Fix: use `var(--accent-on, #061311)`.
- **A2 (P0)**: `.composer-toolbar` relies on viewport `@media (max-width: 780px)`, leaving 1280px 3-pane windows (~620px center width) un-wrapped and clipping `.composer-select` inside `overflow: hidden`. Fix: enable `container-type: inline-size` on `.composer-box` and wrap via `@container (max-width: 660px)` with `overflow: visible`.
- **A3 (P1)**: `desktop/src/styles/computer-use-live.css` retains hardcoded violet (`rgba(139, 92, 246, ...)` / `#8b5cf6`) and dark RGBA HUD pill backgrounds (`rgba(15, 18, 26, 0.86)`). Fix: bind to `var(--bg-elevated)`, `var(--text-primary)`, `var(--accent-border)`, `var(--accent-soft)`, `var(--status-ok-soft)`, and `var(--status-ok)`.
- **A4 (P1)**: `.approval-impact-meta` (`app.css:1835-1845`) keeps a boxed border/background inside `.approval-strip-foot`. Fix: flatten to borderless 11.5px `var(--text-tertiary)` caption.
- **A5 (P1)**: `.tool-deliverable-pill:hover` (`document-viewer.css:758`) uses `var(--accent-soft)` identical to rest state. Fix: `background: var(--accent-border); color: var(--accent-ink);`.
- **A6 (P1)**: `TitleBar.tsx` hardcodes `⌘K` on Windows and keeps full `"命令面板"` text at 1024–1180px. Fix: detect macOS vs non-macOS (`Ctrl+K` vs `⌘K`) and hide `.palette-btn-label` at `@media (max-width: 1100px)`.
- **A7 (P1)**: CSP `font-src 'self' data:` prevents remote font loading and `index.html` / `quick-ask.html` / `main.cjs` / `i18n.ts` still use `Qling Desktop`. Fix: bundle `@fontsource/inter` and `@fontsource/jetbrains-mono` locally and unify branding to `Qling Studio`.
- **A8 (P2)**: Duplicate `.tool-cards-stack` selector block in `app.css:763-767`. Fix: remove duplicate block.
- **A9 (Premise Correction)**: `--cua-pip-right` is **already** dynamically computed and injected by `desktop/src/App.tsx:390-395` (`wb.inspectorOpen && !isNarrowViewport ? wb.inspectorWidth + 20 : 20`). Add `--cua-pip-right: 20px;` as a documented root default in `tokens.css` so static inspection matches runtime behavior.

## 2. Architectural Alignment (5 Dimensions)

1. **Silent Tool Rail**: Completed `.tool-card.status-succeeded` rows become borderless/transparent at rest and reveal surface/border on hover or when expanded (`:has(.tool-card-body)`).
2. **Formal Out-of-Tree Worktree Strip**: Replace inline styles in `Sidebar.tsx` with `codex-sidebar.css` classes, branch icon, full path tooltip, and inline naming form before `onCreateWorktree`.
3. **Unified Sidebar & Inspector Celadon Language**: Upgrade `codex-sidebar.css` and `codex-inspector.css` active states to Celadon accents (`--accent`, `--accent-soft`, `--accent-ink`, `--accent-border`) and enforce `white-space: nowrap` on `.codex-diff-hunk-actions`.
4. **Mode Coupling (`Turbo` / `Plan`)**: `Composer.tsx` exposes `mode-${mode}` on `.composer-box`; `Turbo` active button uses `--status-warn-soft` / `--status-warn` and `--status-warn-border` on the box; `Plan` uses `--accent-border`.
5. **Cross-Platform Brand Consistency**: `Qling Studio` across `index.html`, `quick-ask.html`, `quick-ask-main.tsx`, `main.cjs`, `i18n.ts`, and `TitleBar.tsx`.
