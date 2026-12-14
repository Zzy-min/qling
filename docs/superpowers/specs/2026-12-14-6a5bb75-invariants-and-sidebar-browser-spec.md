# Qling `6a5bb75` Invariants & Sidebar Browser Fix Spec

**Date:** 2026-12-14  
**Base Commit:** `6a5bb75`  
**Sources:** User report ("侧边栏网页无法打开") + `qling_6a5bb75.html`

## 1. Sidebar Browser Pane Fixes
1. **Cross-view navigation (`desktop/src/state/useDesktopWorkbench.ts`, `desktop/src/App.tsx`)**:
   - `openBrowserInSidebar`, `toggleBrowserInSidebar`, `openDocumentInSidebar`, and incoming `browser.command` events now switch `activeView` to `"chat"` because `InspectorPane` is only mounted in the `"chat"` view.
   - `toggleBrowserInSidebar` checks `activeView === "chat" && inspectorOpen && inspectorTab === "browser"` before collapsing, and `App.tsx` passes the same condition to `browserActive` on `TitleBar` and `Sidebar`.
2. **WebView guest stability (`desktop/src/components/BrowserPane.tsx`)**:
   - Freeze initial `src` prop (`initialSrcRef`) so React re-renders on `did-navigate` / HTTP redirects do not overwrite the DOM `src` attribute and abort/reload navigation.
   - Use `dom-ready` + `wv.loadURL(tab.url)` for programmatic navigations after initial mount, and attach `did-finish-load` + `render-process-gone` handlers.
3. **Browser partition User-Agent (`desktop/electron/main.cjs`)**:
   - Strip `Electron/<version>` from `persist:qling-browser` session User-Agent so sites that block Electron UAs load cleanly.

## 2. `6a5bb75` Security & Liveness Invariants + P1 Fast Wins
- **`I-9` (`src/mcp/code-execution-bridge.ts`)**: Strict-mode bootstrap with captured primordials (`Function.prototype.call`, `Set.prototype.has`, `String.prototype.*`, `Map.prototype.*`, `Error`, `Promise`, `Object.defineProperty`), per-run 128-bit `ipcToken` checked on parent `message` listener, and locked `process.send` / `process._send` / `process.binding` / `process._linkedBinding`.
- **`I-13` (`src/channels/a2a-client.ts`)**: Strip IPv6 brackets in `performPinnedHttpRequest`; return verified `verdict.card` (never unsigned HTTP body) in `discoverA2APeer`.
- **`I-2` (`desktop/electron/attachment-guard.cjs`, `desktop/electron/main.cjs`)**: Block `daemon.token`, `kill-switch.json`, `/.qling/`, and trailing dot/space suffixes; remove `INITIAL_STATE_DIR` from `authorizedWorkspaceRoots`; re-verify `isSensitiveAttachmentPath(realPath)` inside `registerAttachmentsForSender`.
- **`I-3` (`src/agent/tool-masking.ts`)**: Reject `/^-[^-]*[oO]/` and `/^--(?:out|open-f|ext-d|textc)/`; enforce explicit `READONLY_GIT_TAG_FLAGS` allowlist for `git tag`.
- **`I-11` (`src/runtime-paths.ts`, `src/runtime/sandbox-profile.ts`)**: Fail-closed when `resolvePhysicalPath === null` in `checkDangerousWritePath` and `checkSensitiveWriteTarget`; block `.git/config.worktree` and `.git/modules/*`; reuse physical `isSubPath` in `isBashCwdAllowed`.
- **`I-1` (`ee/src/state-lock.ts`)**: Atomic temp+rename `owner.json`, `.reclaim` lock + `ino` re-verification before stealing stale lock, and token/`ino`-verified cleanup in `finally`.
- **`I-7` / `I-8` (`src/utils/ssrf-guard.ts`, `src/channels/webhook-base.ts`)**: Strip trailing dots on host, block `198.18.0.0/15`, `fec0::/10`, and Teredo server+client IPv4; verify `origin` equality and pass `proxy: false` in `WebhookBase`.
- **`I-12` (`src/providers/stream-reader.ts`)**: Guard `reader.return?.()` against synchronous throw in `finally`.
- **`I-14` (`src/skills/integrity.ts`)**: Case-insensitive recursive frontmatter sanitization (incl. `__proto__`/`constructor`/`prototype`), `Object.hasOwn` lookup, and atomic temp+rename ledger writes.
- **`I-15` (`src/session/session-scheduler.ts`)**: Sanitize `sessionId`, isolate per-session `claimDir`, add SHA-256 suffix to `claimFile`, and unlink partial `.claim` files on `acquireClaim` failure.
- **`I-16` (`src/daemon-security.ts`)**: Reject empty `expectedToken`, enforce 64-char hex regex on challenge signatures, and atomically write/self-heal `daemon.token`.
- **`I-17` (`src/guard/egress-proxy.ts`)**: Enforce `maxRequestBodyBytes`, lowercase header keys before credential injection, and add `upstreamTimeoutMs` timeout.
- **P1 Fast Wins**: `searchWithGitGrep` line truncation + early pipe close + `AbortSignal` (`src/tools/search.ts`), `ChatWorkbench.tsx` rAF auto-scroll + `React.memo` stability, `outcome-evidence.ts` path memoization + concurrent `Promise.all` inspection.
- **PBT & Test Hardening**: `P13`/`P28`/`P29` tightened, `P30–P33` added, `search_perf.test.mjs` async early-kill test, `phase-ab-wiring-security.test.mjs` `--permission` check, and `tests/unit/audit-6a5bb75-invariants.test.mjs`.
