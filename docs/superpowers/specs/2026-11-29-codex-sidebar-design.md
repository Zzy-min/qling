# Qling Desktop — Codex-Style Left Sidebar Design Spec

Date: 2026-11-29  
Scope: `desktop/src/components/Sidebar.tsx`, `desktop/src/styles/codex-sidebar.css`, `desktop/src/components/Icons.tsx`, `desktop/src/lib/format.ts`, `desktop/src/state/useDesktopWorkbench.ts`, `desktop/src/App.tsx`

## 1. Design Goals
Transform Qling Desktop's left sidebar into an authentic **OpenAI Codex Desktop App-style** agent command sidebar while preserving Qling's Warm Obsidian (dark) and Warm Alabaster (light) design tokens, 100% of existing features, and all existing `data-testid` contracts (`Frontend11.test.tsx`).

## 2. Four-Zone Layout Architecture

1. **Zone 1 — Top Borderless Action Stack (`.codex-sidebar-top`)**
   - Compact borderless 30px ghost rows (`border-radius: 7px`) replacing boxed buttons:
     - `新建线程` (`data-testid="new-session-btn"`, `IconCompose`, hover shortcut `Ctrl+N`)
     - `对话` (`data-testid="nav-chat"`, `IconChat`)
     - `自动任务` (`data-testid="nav-missions"`, `IconMission`, subtle running count badge)
     - `文件` (`data-testid="nav-files"`, `IconFolder`, subtle changed files badge)
     - `网页搜索` (`data-testid="nav-browser"`, `IconGlobe`, shown when `onToggleBrowser` is wired)
     - Progressive disclosure `更多工具` (`data-testid="nav-more-toggle"`, auto-expands for active `computerUse` / `approvals` / pending approvals / live stream) containing `桌面控制` (`nav-computer-use`) and `授权与审计` (`nav-approvals`).

2. **Zone 2 — Threads Header & On-Demand Search / Filter (`.codex-threads-header`)**
   - Left: muted `线程` section title + subtle active/running count pill when agents are executing.
   - Right: 3 compact `24×24` ghost utility icon buttons:
     - Add/Switch Project (`sidebar-add-project`, `IconFolderPlus`) when `onPickWorkspace` is provided
     - Status Filter toggle (`sidebar-filter-toggle`, `IconFilter`) revealing `全部` / `运行中` / `已置顶` pills
     - Inline Search toggle (`sidebar-search-toggle`, `IconSearch`) revealing auto-focused search input (`Esc` clears and closes)

3. **Zone 3 — Scrollable Pinned + Project-Grouped Threads Tree (`.codex-threads-scroll`)**
   - **Pinned Section**: Appears above project groups when pinned sessions match the active filter/query; persisted in `localStorage` (`qling.pinnedSessions`).
   - **Project Groups**: Collapsible workspace folders (`localStorage` `qling.collapsedProjects`) grouped with normalized path keys (case-insensitive on Windows paths), displaying folder icon, `basenameOf(workspaceDir)`, optional Git branch chip on the active workspace, and a hover-revealed `+` (`onNewSessionInWorkspace(dir)`) to launch a thread directly inside that project.
   - **Current Workspace Priority**: Active `workspaceDir` always renders first (even with 0 threads when unfiltered).
   - **Single-Line Thread Rows (`.codex-thread-row`, 30px height)**:
     - Fixed 14px left status slot: crisp 11px CSS border spinner (`running`/`planning`/`queued`/`retrying`), pulsing amber dot (`awaiting_approval`), red dot (`failed`), amber ring (`paused`), or pin glyph (when pinned).
     - Single-line truncated title (`text-overflow: ellipsis`).
     - Right tail (`codex-thread-tail`) cross-fades compact relative timestamp (`formatCompactRelativeTime`, `tabular-nums`: `刚刚`, `3m`, `2h`, `4d`) into compact ghost action buttons (**Pin**, **Fork**, **Delete**) on `:hover` / `:focus-within` / `.active:hover` with zero layout shift.

4. **Zone 4 — Pinned Bottom Footer (`.codex-sidebar-footer`)**
   - Hairline divider (`1px solid var(--border-subtle)`) anchoring `设置` (`data-testid="nav-settings"`, `IconSettings`, hover `Ctrl+,`) cleanly at the bottom of the sidebar.

## 3. Responsiveness & Accessibility
- Reduced motion (`prefers-reduced-motion: reduce`) disables spinner/pulse animations.
- Narrow sidebar width (`width < 230px` or `.is-narrow` modifier) hides Git branch chips and hover keyboard hints so thread titles never crush.
- Full keyboard support (`Enter`/`Space` on project headers and thread rows, `Esc` inside inline search).

## 4. Verification Matrix
- `npm --prefix desktop run typecheck` (0 errors)
- `npm --prefix desktop test` (all Vitest suites including untouched `Frontend11.test.tsx` + new `Sidebar.test.tsx`)
- `npm --prefix desktop run build` (clean Vite production build)
