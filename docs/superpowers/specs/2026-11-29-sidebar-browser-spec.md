# Sidebar Direct Web Search & Built-in Browser Spec

- **Date**: 2026-11-29
- **Owner**: `browser-pane-lead`
- **Target**: Qling Desktop (`desktop/` — Electron 40.9.3 + Vite + React 18 + TypeScript)
- **Requirement**: 为侧边栏添加网页端直接搜索的功能：类似于 Codex、Antigravity 等内置浏览器的方式

---

## 1. Goals & Non-Goals

### Goals
1. **Direct Web Search & Browsing in Sidebar**: Provide a built-in, interactive web browser inside Qling Desktop's right companion sidebar (`InspectorPane`) so users can search the web, read documentation, and inspect web pages side-by-side with `ChatWorkbench` without leaving the app.
2. **Omni Search / URL Bar**: Single input bar that smartly distinguishes direct URLs (e.g., `https://...`, `localhost:3000`, `github.com/org/repo`) from search queries, routing queries to a user-selectable search engine (Bing / Google / Baidu / DuckDuckGo).
3. **Lightweight Browser Chrome**: Multi-tab strip (up to 8 tabs), Back / Forward / Reload / Stop / Home / Open External controls, loading progress bar, bookmarks (with quick-star toggle), and recent history.
4. **Chat Context Integration ("Send to Chat")**: One-click button (`引用到对话`) that extracts the active page's title, URL, and current text selection (if any) and inserts a formatted Markdown reference into the active chat composer draft.
5. **Defense-in-Depth Security**: Strict process/session isolation (`partition="persist:qling-browser"`), `http:`/`https:`-only navigation, `will-attach-webview` hardening, and zero IPC privilege leakage from web content to `qlingDesktop`.
6. **Deterministic Testability**: Graceful non-Electron fallback rendering in Vitest/jsdom and Vite browser preview so all UI and state logic is covered by automated unit/component tests.

### Non-Goals (Phase 2 Scope)
- Replacing or coupling with the backend Playwright `browser_act` tool (`src/tools/browser-act.ts`); the sidebar browser works out-of-the-box without requiring Playwright or `QLING_BROWSER_ACT=1`.
- Full Chromium browser features (extensions, DevTools docking, password manager, download manager UI).

---

## 2. Electron Embedding Architecture: `<webview>` vs `WebContentsView`

| Dimension | `<webview>` (Selected) | `WebContentsView` |
|---|---|---|
| **DOM & Flexbox Layout** | Native HTML element inside React tree; resizes seamlessly with `.pane-resizer` drag handle and flex layout. | Native child view positioned via absolute pixel bounds; requires `ResizeObserver` + IPC `setBounds()` on every frame (causes drag lag / Windows DPI jitter). |
| **Overlay / Modal Z-Index** | Properly layered beneath React modals (`CommandPalette` z-60, toasts z-80) without special workarounds. | Renders *above* the DOM compositor; occludes `CommandPalette`, dropdowns, and toasts unless main process hides/clips the view on every modal state change. |
| **Multi-Tab & Tab Switching** | Simple React state + `display: none / flex` to keep background tabs alive or unmount cleanly. | Requires main-process view registry per `BrowserWindow`, manual attach/detach, and lifecycle sync across multi-window instances. |
| **Security Isolation** | Supports `partition="persist:qling-browser"`, `sandbox`, `contextIsolation`, and main-process `will-attach-webview` enforcement. | Same Chromium isolation, slightly more boilerplate. |
| **Testability (jsdom/Vitest)** | Cleanly swapped with a lightweight fallback preview component when `!isElectronRuntime`. | Requires mocking Electron IPC view lifecycle channels. |

### Decision
Use Electron's **`<webview>`** tag enabled **only** on `createMainWindow()` (`webviewTag: true`), kept disabled (`webviewTag: false`) on `quickAskWindow`, and strictly hardened in `desktop/electron/main.cjs`.

---

## 3. Security & CSP Design

### 3.1 Main Process Hardening (`desktop/electron/main.cjs`)
1. **`will-attach-webview` Guard** (attached on every main window's `webContents`):
   - Strip `webPreferences.preload` (delete unconditionally).
   - Force `webPreferences.nodeIntegration = false`, `contextIsolation = true`, `sandbox = true`, `webSecurity = true`, `allowRunningInsecureContent = false`.
   - Force `params.partition = "persist:qling-browser"` so guest pages never share `session.defaultSession`.
   - Validate `params.src`: allow only `""`, `"about:blank"`, or `^https?:\/\/` (via `isSafeBrowserUrl`). Otherwise call `event.preventDefault()`.
2. **`web-contents-created` Differentiation** (`setupSecurityGuards()`):
   - Currently, `setupSecurityGuards()` applies `will-navigate` to *all* `webContents`, blocking anything except `index.html` and `quick-ask.html`.
   - Update to branch on `contents.getType() === "webview"`:
     - **`will-navigate`**: Allow only `isSafeBrowserUrl(navUrl)` (`http:`, `https:`, `about:blank`). Prevent `file:`, `javascript:`, `data:`, `chrome:`, or custom OS schemes.
     - **`setWindowOpenHandler(({ url }) => ...)`**:
       - If `isSafeBrowserUrl(url)` (`http:` or `https:`): find the host `BrowserWindow` (`BrowserWindow.fromWebContents(contents.hostWebContents)`) and emit IPC `"qling:browser:open-tab"` with `{ url }` so the sidebar opens it cleanly in a new tab. Always return `{ action: "deny" }` so no unmanaged popup window spawns.
       - Otherwise: return `{ action: "deny" }`.
   - Keep existing strict rules for main window & quick-ask `webContents` unchanged.
3. **Isolated Session Partition (`persist:qling-browser`)**:
   - In `setupSecurityGuards()`, configure `session.fromPartition("persist:qling-browser")`:
     - `setPermissionRequestHandler((_wc, _permission, callback) => callback(false))` (deny camera, mic, geolocation, notifications, USB, etc. by default).
4. **IPC Privilege Boundary**:
   - `requireWorkbenchFrame(event)` already validates `mainWindows.has(win) && frame.frameTreeNodeId === event.sender.mainFrame.frameTreeNodeId && isRendererPage(frame.url, "index.html")`.
   - Therefore, `<webview>` guest pages have zero access to `qling:*` IPC channels or `window.qlingDesktop`.
5. **Renderer CSP (`desktop/index.html`)**:
   - No relaxation required! `<webview>` runs in an isolated guest renderer unaffected by the host page's `frame-src`. Host UI uses SVG icons and hostname badges instead of remote favicon URLs, preserving `img-src 'self' data:`.

### 3.2 Preload Bridge Extension (`desktop/electron/preload.cjs` & `desktop/src/lib/desktop-client.ts`)
Add one read-only event listener to `qlingDesktop`:
- `onBrowserOpenTab?(listener: (payload: { url: string }) => void): () => void` listening on `"qling:browser:open-tab"`.
- Optional in `DesktopBridgeClient` interface so existing test mocks continue compiling and passing without modification.

---

## 4. UX & Functional Design

### 4.1 Entry Points & Layout
1. **Right Sidebar (`InspectorPane`)**:
   - Add `"browser"` to `InspectorTab` (`"timeline" | "approvals" | "changes" | "context" | "browser"`), labeled `网页` (with compact globe/search icon).
   - Expand `updateInspectorWidth` upper clamp in `useDesktopWorkbench.ts` from `540` to `760` (default remains `348`; when opening browser tab via quick action, if width < `420` and viewport allows, keep user's width or provide a one-click "加宽 / 还原" width toggle in `BrowserPane` header).
   - Responsive behavior: On narrow viewports (`< 1100px`) where right inspector auto-hides, clicking the browser shortcut or `TitleBar` browser button can still surface or alert cleanly, and on standard desktop widths (`>= 1100px`) it sits side-by-side with `ChatWorkbench`.
2. **TitleBar Quick Toggle**:
   - Add a subtle `IconGlobe` button in `TitleBar` (next to Inspector toggle, tooltip `"侧边栏网页搜索 / 内置浏览器 (Ctrl+Shift+B)"`) that opens `InspectorPane` directly to the `"browser"` tab (or toggles it closed if already on `"browser"`).
3. **Left Sidebar & Command Palette**:
   - Add `"打开侧边栏网页搜索 / 内置浏览器"` (`Ctrl+Shift+B`) to `CommandPalette`.
   - In `ChatWorkbench`, external links continue calling `onOpenExternal`, and we optionally support `onOpenInBrowser(url)` so clicking a web link or a "在侧边栏打开" action can open directly in `BrowserPane`.

### 4.2 BrowserPane Components & Controls
1. **Compact Tab Strip** (max 8 tabs):
   - Each tab shows: loading spinner dot (when loading), truncated page title (or `"新标签页"`), and close `×` button.
   - `+` button to open a new Start/Search tab.
2. **Navigation & Omni-Bar Row**:
   - Navigation buttons: `Back`, `Forward`, `Reload / Stop`, `Home` (returns tab to Start Page).
   - **Omni Search / URL Input**:
     - Displays current URL when navigated; focuses and selects all on click or `Ctrl+L` (when pane focused).
     - Pressing `Enter` runs `resolveOmniInput(raw, searchEngine)`:
       - `https://...` or `http://...` → direct URL (validated via `URL` constructor).
       - `localhost(:port)?(/...)?` or `127.0.0.1(:port)?(/...)?` → `http://...`.
       - Domain pattern without spaces (e.g. `docs.python.org/3/`, `github.com`) → `https://...`.
       - Anything else → search engine query URL.
   - **Search Engine Pill Selector**: `Bing` (default) | `Google` | `Baidu` | `DuckDuckGo` (persisted in `localStorage` under `qling.browser.engine`).
   - **Action Buttons**:
     - `Bookmark` (star toggle for current URL).
     - `Open External` (`client.openExternal(url)`).
     - **`引用到对话` (Send to Chat)** primary CTA button (always visible when a page is loaded).
3. **Thin Loading Progress Bar**:
   - 2px terracotta (`var(--accent)`) indeterminate bar directly under the toolbar while `tab.isLoading` is true.
4. **Start Page (Empty / New Tab View)**:
   - Clean, focused workspace matching Qling's Warm Obsidian / Alabaster aesthetic (no card-wall clutter):
     - Centered search input + engine switcher pills.
     - Compact horizontal **Bookmarks** strip (defaults: GitHub, MDN, Stack Overflow, arXiv + user-starred pages, removable).
     - Compact **Recent History** list (last 12 visited pages, deduplicated by URL, clickable to open, with "清空历史" action).
5. **Web Content Viewport**:
   - **Electron Runtime**: Renders `<webview>` per active/mounted tab with `partition="persist:qling-browser"`, `allowpopups="false"`, and event listeners (`did-start-loading`, `did-stop-loading`, `did-navigate`, `did-navigate-in-page`, `page-title-updated`, `did-fail-load`).
   - **Error Banner**: Inline retry banner on `did-fail-load` (ignoring benign `ERR_ABORTED` code `-3`).
   - **Non-Electron / Vitest Fallback**: Renders a clean preview panel with `[data-testid="browser-webview-fallback"]`, displaying active URL, title, and "在外部浏览器打开" button so tests verify navigation, tabs, bookmarks, history, and Send-to-Chat deterministically.
6. **"Send to Chat" (`引用到对话`) Behavior**:
   - Attempts `webview.executeJavaScript("window.getSelection()?.toString()?.trim().slice(0, 1500) || ''")` with a 1500ms timeout guard (falls back gracefully to `""` on failure or non-Electron mode).
   - Formats Markdown snippet:
     - With selection: `> 参考网页：[${title}](${url})\n> 摘录：${selection}\n\n`
     - Without selection: `参考网页：[${title}](${url})\n`
   - Appends to `composerDraft` via `onSendToChat(snippet)` and shows toast `"已引用当前网页到对话输入框"`.

---

## 5. Implementation Plan & File Ownership

### 5.1 New Files Owned Exclusively by `browser-pane-lead`
| File | Purpose |
|---|---|
| `desktop/src/lib/browser-utils.ts` | Pure URL validation (`isSafeBrowserUrl`), Omni-bar parser (`resolveOmniInput`), search engine registry (`SEARCH_ENGINES`), Markdown chat reference formatter (`formatPageReferenceForChat`). |
| `desktop/src/lib/browser-utils.test.ts` | Unit tests for URL security validation, Omni-bar parsing (URLs, localhost, domains, Chinese/English search queries), search engines, and chat reference formatting. |
| `desktop/src/state/useBrowserPaneState.ts` | Self-contained React hook managing browser tabs (max 8), active tab, search engine preference, bookmarks, history (`localStorage` persisted), and tab actions. |
| `desktop/src/components/BrowserPane.tsx` | Built-in browser UI (tab strip, toolbar, Omni-bar, start page, `<webview>` host + non-Electron fallback, Send-to-Chat extraction). |
| `desktop/src/components/BrowserPane.test.tsx` | Component tests covering Omni-bar search/URL navigation, engine switching, multi-tab lifecycle, bookmarks/history, and Send-to-Chat callback. |

### 5.2 Shared Files Requiring Minimal Touch (Flagged for Coordinator Coordination)
> [!IMPORTANT]
> The following files are shared with other desktop features (including `doc-viewer-lead`). Changes are intentionally kept minimal and additive so they can be merged cleanly or sequenced by `@coordinator`:

| Shared File | Minimal Change Needed |
|---|---|
| `desktop/electron/main.cjs` | Enable `webviewTag: true` on `createMainWindow()`; add `will-attach-webview` guard; branch `setupSecurityGuards()` for `contents.getType() === "webview"` (`will-navigate` + `setWindowOpenHandler` -> `qling:browser:open-tab`); lock down `session.fromPartition("persist:qling-browser")`. |
| `desktop/electron/preload.cjs` | Expose `onBrowserOpenTab` listener for `"qling:browser:open-tab"`. |
| `desktop/src/lib/desktop-client.ts` | Add optional `onBrowserOpenTab?` method to `DesktopBridgeClient`. |
| `desktop/src/components/Icons.tsx` | Add lightweight SVG icons: `IconGlobe`, `IconArrowLeft`, `IconArrowRight`, `IconHome`, `IconStar`, `IconX`, `IconSendToChat`. |
| `desktop/src/state/useDesktopWorkbench.ts` | Extend `InspectorTab` union with `"browser"`; raise `updateInspectorWidth` max from `540` to `760`; add `openBrowserInSidebar(urlOrQuery?)` helper and `Ctrl+Shift+B` shortcut; subscribe to `client.onBrowserOpenTab`. |
| `desktop/src/components/InspectorPane.tsx` | Add `"browser"` tab button and render `<BrowserPane />` when `activeTab === "browser"` (with zero-padding flex body modifier so webview fills height). |
| `desktop/src/components/TitleBar.tsx` | Add subtle `IconGlobe` toggle button for sidebar browser (`Ctrl+Shift+B`). |
| `desktop/src/components/CommandPalette.tsx` | Add `"打开侧边栏网页搜索 / 内置浏览器"` command item. |
| `desktop/src/App.tsx` | Wire `BrowserPane` callbacks (`onSendToChat`, `onOpenExternal`, `pendingBrowserUrl`) and `TitleBar` browser toggle prop. |
| `desktop/src/styles/app.css` | Append scoped `.browser-pane*` styles using existing design tokens (`--bg-sidebar`, `--bg-surface`, `--accent`, etc.). |

---

## 6. Verification Plan (Phase 2)
1. **Typecheck**: `cd D:\Projects\Active\AI\qling\desktop; npm run typecheck`
2. **Unit & Component Tests**: `cd D:\Projects\Active\AI\qling\desktop; npm test` (including new `browser-utils.test.ts` and `BrowserPane.test.tsx`, plus all existing `InspectorPane.test.tsx` and `useDesktopWorkbench.test.ts` tests).
3. **Renderer Build**: `cd D:\Projects\Active\AI\qling\desktop; npm run build`
4. **Electron Smoke Check**: `cd D:\Projects\Active\AI\qling\desktop; npm run smoke` (verifying zero console errors, no `window.require` leak, clean boot with `webviewTag: true` + `will-attach-webview` guard).
