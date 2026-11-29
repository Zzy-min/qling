# Deep Optimization of Qling Browser Control & Computer Use

## 1. Background & Reference Analysis

This design synthesizes lessons from **`grok-build`** (`D:\Projects\Archive\Reference\grok-build`) and leading open-source browser/computer-use projects (**Playwright MCP**, **`browser-use`**, **Hermes / Cua Driver**, **Microsoft UFO**, **OSWorld**):

1. **Playwright MCP (`@playwright/mcp`) & `browser-use`**:
   - Semantic interactive snapshots (`snapshot` with ephemeral `ref` IDs like `e1`, `e2`, ...) beat raw CSS selector guessing and raw HTML dumps.
   - Deterministic `stale ref` errors force a clean `Snapshot -> Act -> Verify` loop.
   - Viewport scroll awareness, multi-tab management, and dropdown/hover/history actions are mandatory for real web workflows.
2. **`grok-build` (`xai-computer-hub-mcp-adapter/src/bridge.rs` & `xai-grok-agent/src/prompt/browser_verification.rs`)**:
   - **Screenshot & error context on failure**: *"a failed browser action's screenshot is what lets the model self-correct."* Errors must preserve actionable diagnostic context (URL, console/page errors, optional failure screenshot artifact) instead of bare failure strings.
   - **Behavioral browser verification**: A single screenshot is not verification; agents must exercise end-to-end interactions, inspect console/network errors, check state consistency, and support desktop/mobile viewports.
3. **Hermes / Cua Driver / OSWorld**:
   - Preserve Qling's strict `computer_use` safety invariants: opt-in only, background-only delivery, one-use `snapshot_id`, explicit `pid`/`window_id`, per-action human approval, untrusted desktop data tagging, and live MCP `tools/list` capability negotiation.
   - Close key usability gaps: add `drag` & `wait`, preserve richer UIA element metadata (`bbox`, `value`, `focused`, `checked`), report `screen_changed` diff signal across captures, and preserve sanitized error details + error screenshots on driver failure.

---

## 2. Design Details

### 2.1 `browser_act` & `BrowserSessionPool` (`src/tools/browser-act-session.ts`, `src/tools/browser-act.ts`)

1. **Interactive Semantic Snapshot + `ref` Targeting (`action="snapshot"`)**:
   - Inspects visible interactive & structural DOM elements (`a`, `button`, `input`, `textarea`, `select`, `[role=button|link|textbox|checkbox|radio|tab|menuitem|combobox|option|switch]`, `[contenteditable="true"]`, headings `h1-h3`) via Playwright `page.evaluate`.
   - Stamps a data attribute `data-qling-ref="e<N>"` (scoped to the current `snapshotId`) and returns a compact YAML-like semantic list:
     - `[ref=e1] button "Submit" (enabled)`
     - `[ref=e2] textbox "Email" value="..."`
   - Includes viewport metadata (`url`, `title`, `scroll_y`, `scroll_height`, `viewport: { width, height }`, `tabs_count`, `recent_console_errors`, `snapshot_id`).
   - Stores `{ snapshotId, refs: Map<string, { role, name, tag }> }` on `BrowserSessionHandle`.
   - Any action accepting `selector` (`click`, `type`, `select`, `hover`, `press`, `wait_for`, `extract`) now also accepts `ref` (e.g. `ref: "e5"`):
     - Resolves to `[data-qling-ref="e5"]` after validating `ref` exists in the current session snapshot.
     - If `snapshot_id` is passed and mismatches the active snapshot, or `ref` is missing/detached, returns deterministic `BROWSER_ACT_STALE_REF` instructing the agent to run `action="snapshot"`.
     - After mutating actions (`goto`, `click`, `type`, `select`, `press`, `back`, `forward`, `reload`, `switch_tab`), marks snapshot as potentially stale or updates URL cleanly.

2. **Expanded Browser Actions (Backward-Compatible)**:
   - Keep all existing actions: `open`, `close`, `status`, `goto`, `click`, `type`, `wait_for`, `extract`, `press`.
   - Add:
     - `snapshot`: capture interactive element map + viewport + console error summary.
     - `scroll`: scroll page (`direction`: `up|down|top|bottom`, `amount` px, default 600).
     - `select`: select `<select>` option by `value` or `text` via `ref` or `selector`.
     - `hover`: hover over `ref` or `selector`.
     - `back` / `forward` / `reload`: browser history navigation.
     - `screenshot`: capture PNG to `ContentAddressedArtifactStore` (same content-addressed local artifact pattern as `computer_use`, never dumps raw base64 into context!).
     - `tabs` / `new_tab` / `switch_tab` / `close_tab`: manage pages within the session's `BrowserContext` (including pages opened by `target="_blank"`).
     - `resize`: switch viewport preset (`desktop` 1280×800, `mobile` 390×844) or explicit `width`/`height` for responsive verification.
     - `console`: inspect recent browser `console.error` / `pageerror` / failed HTTP requests (`status >= 400`) captured on the session.

3. **Failure Self-Correction Context (`grok-build` pattern)**:
   - `BrowserSessionHandle` attaches `console` (error/warning), `pageerror`, and `response` (`>= 400`) listeners to every page (ring buffer capped at 30 entries).
   - When an interaction action fails (e.g., timeout, detached element), `runBrowserAct` attaches current `url`, `title`, last 3 console/page errors, and (when possible) saves a diagnostic screenshot artifact path so the agent can self-correct.

### 2.2 `computer_use` (`src/computer-use/schema.ts`, `controller.ts`, `driver.ts`)

1. **New Actions**:
   - `drag`: background drag from `(x, y)` or `element` to `(to_x, to_y)` or `to_element`, validated against current `snapshot_id`, `elements`, and PNG `dimensions`. Added `"drag"` to `DRIVER_TOOLS` in `driver.ts` so `CuaMcpDriver` negotiates it against live `tools/list` schema (returning `CAPABILITY_UNSUPPORTED` if the driver does not expose `drag`).
   - `wait`: bounded read-only pause (`duration_ms`, integer 50–10000, default 500) added to `OBSERVATION_ACTIONS` (respects `AbortSignal`, does not consume or require `snapshot_id`).
2. **Richer Element Metadata in `capture`**:
   - Preserve optional sanitized fields per element when provided by the driver: `value` (max 500 chars), `focused` (boolean), `checked` (boolean), and `bbox` (`{ x, y, width, height }` validated finite non-negative numbers).
3. **State-Change Signal (`screen_changed`)**:
   - Track `lastCaptureTarget` + `duplicateHash` so `capture` reports `screen_changed: boolean` (true on first capture for target or when PNG hash changed; false when identical to previous capture of same target).
4. **Action Failure Diagnostics (`grok-build` pattern)**:
   - On non-ok driver action responses, include sanitized `driver_message` (truncated to 500 chars, untrusted) and, if the driver attached a valid PNG screenshot in `result.content`, persist it to `ContentAddressedArtifactStore` and return its artifact metadata so the agent can self-correct.

### 2.3 Prompt / Web Verification Rule (`src/pipeline/sections.ts`)
- Update `browser_act` guidance in `src/pipeline/sections.ts` to instruct the `snapshot -> ref -> act -> verify` workflow, checking console/network errors and desktop/mobile viewports when verifying web UIs.
