# Qling Computer Use v3 — Accuracy, Speed & Doubao-Style Backend Live Visual Execution Spec

- **Date**: 2026-11-29
- **Author**: `cua-lead`
- **Status**: Phase 1 Spec & Implementation Plan (Pending Coordinator Greenlight)
- **Target Repo**: `D:\Projects\Active\AI\qling`

---

## 1. Executive Summary & Forensic Findings

An audit of Qling's Computer Use stack (`src/computer-use/{controller,driver,schema}.ts`, `src/tools/vision-analyze.ts`, `src/desktop/{computer-use-service,protocol,session-supervisor}.ts`, `desktop/src/components/ComputerUseWorkspace.tsx`) and live Windows run traces under `C:\Users\Lenovo\.qling\runs\` revealed **six concrete bottlenecks** driving slow execution and grounding errors, plus a **complete architectural disconnect** preventing users from watching background GUI runs in real time.

### 1.1 Real-World Trace Forensics (`C:\Users\Lenovo\.qling\runs\`)

| Run Trace | Wall Time | `computer_use` Calls | `vision_analyze` Calls | LLM Think Gaps | Key Failure / Latency Signal |
|---|---:|---:|---:|---:|---|
| `run_mwzw3bwc_22iih.jsonl` | **1318.9s** (22m) | 86 calls (91.3s, avg 1062ms, max 7.75s, 3 fails) | 8 calls (**215.9s**, avg **27.0s**, max **120.0s**, 2 fails) | 143 gaps (**704.7s**, avg 4.9s) | 53% of total wall time spent in LLM roundtrips forced by 1-action-1-capture loop; 16% in slow `vision_analyze` |
| `run_mwzt05q8_ojnok.jsonl` ("画红色爱心") | **468.7s** (7.8m) | 16 calls (9.1s, avg 570ms, max 2.69s, 2 fails) | 3 calls (**230.7s**, avg **76.9s**, max **120.0s**, 1 fail) | 21 gaps (**199.0s**, avg 9.5s) | 49% of wall time lost to 3 `vision_analyze` calls (1 hit 120s timeout); 42% in LLM roundtrips |
| `run_mwzummkj_opzlj.jsonl` | **55.5s** | 10 calls (1.0s, **5 fails = 50%**) | 0 | 10 gaps (35.3s) | Repeated `STALE_OBSERVATION` / `CAPTURE_REQUIRED` / `WINDOW_GEOMETRY_UNAVAILABLE` refusals |

### 1.2 Root-Cause Bottleneck Taxonomy

1. **Mandatory Separate `capture` Roundtrip Tax (2× LLM Turns per Action)**
   - Every input action (`click`, `drag`, `type`, `key`, `scroll`, `set_value`) consumes `this.snapshot` (`controller.ts:301`) and returns `{ next: "capture" }`, forcing the LLM to spend an entire extra inference roundtrip (~5s) purely to issue `computer_use(action="capture")`.
   - On an 86-step GUI task, this adds **~40+ wasted LLM turns (~200–350s)**.
2. **No Multi-Step Action Batching / Macros**
   - Atomic operations that naturally belong together (e.g., `[click(Heart), click(Red), drag(x1,y1 -> x2,y2)]`, multi-segment drawing strokes, or `[click(input), type("text"), key("enter")]`) each require separate `capture → LLM → action → LLM` cycles.
3. **Excessive Driver Preflight Overhead & Brittle Full-Frame Hash Stale Checks**
   - `capture()` issues 3 driver calls (`list_windows` → `get_window_state` → `list_windows`).
   - Every pixel `click`/`drag` issues 4 more driver calls (`list_windows` → `get_window_state(max_elements:1)` → `list_windows` → `click`/`drag`), and compares exact SHA-256 of the entire PNG (`controller.ts:295`). Any blinking caret, tooltip fade, or animated pixel triggers `STALE_OBSERVATION`.
   - Additionally, `get_window_state` always walks up to `300` UIA elements even on canvas-only apps like `mspaint` where UIA walk adds 500–2000ms.
4. **`vision_analyze` Slowness, Timeouts & Coordinate Hallucination**
   - `vision-analyze.ts` defaults to `max_tokens: 8192` (retrying up to `16384` on empty content) and instructs artistic prose (`"艺术感和细节描述是此工具的核心产出"`), causing 27s–120s latencies.
   - It never informs the VLM of the PNG's exact pixel dimensions (`width × height` from IHDR), leading to DPI/scale coordinate offsets.
   - Repeated queries on the same screenshot have no cache.
5. **UIA Grounding Context Bloat & Minimized Window Friction**
   - `capture()` returns up to 300 elements without filtering or precomputed `center: { x, y }`, inflating tool output to ~24KB and risking center-point arithmetic errors.
   - Minimized windows fail `windowGeometry()` (`minimized !== false`) and force the Agent to shell out to PowerShell `bash` calls (~6s each) to restore windows, which also risks stealing foreground focus.
6. **Zero Live Visual Bridge Between Agent Execution and Desktop UI**
   - `createToolDispatcher` (`src/tools/index.ts:248`) creates an isolated `ComputerUseController` + `CuaMcpDriver`.
   - `DesktopSessionSupervisor` (`src/desktop/session-supervisor.ts:482`) creates a **separate** `DesktopComputerUseService` + `CuaMcpDriver` that only updates when the user manually navigates to the Computer Use tab and clicks capture/stream.
   - Result: When the Agent runs `computer_use` in Chat, the user sees only text tool pills and **cannot watch the background execution live**.

---

## 2. Design Part A: Computer Use v3 Speed & Accuracy Optimization

All optimizations strictly preserve existing security invariants (`delivery_mode: "background"` enforced, `FOREGROUND_DISABLED`, blocked hotkeys, one-use `snapshot_id`, and all existing `tests/unit/computer-use*.test.mjs` contracts).

### 2.1 Inline Post-Action Capture (`auto_capture` + `settle_ms`)
- **Schema additions (`src/computer-use/schema.ts`)**:
  - `auto_capture?: boolean` (optional; valid on input actions `click`, `double_click`, `right_click`, `middle_click`, `drag`, `scroll`, `type`, `key`, `set_value`, `batch`, `restore_window`).
  - `settle_ms?: number` (integer `0..3000`, default `150` when `auto_capture: true`).
  - `include_elements?: boolean` (default `true`; when `false`, passes `max_elements: 1` to `get_window_state` to skip expensive UIA walks on canvas apps).
  - `element_filter?: string` (max 100 chars; case-insensitive substring filter on `label` / `role` / `value` during `capture` / `auto_capture`, returning matched interactive elements first).
- **Controller behavior (`src/computer-use/controller.ts`)**:
  - When `auto_capture` is **omitted or `false`**: 100% identical to v2 (guarantees zero regressions in existing unit tests).
  - When `auto_capture: true` and the input action succeeds:
    1. Wait `settle_ms` (abortable via `signal`).
    2. Run internal `captureInternal(pid, window, { max_elements, include_elements, element_filter })`.
    3. Store the fresh one-use `Snapshot` on `this.snapshot` and emit the frame to the live telemetry sink.
    4. Return `post_capture: { snapshot_id, screenshot, screenshot_width, screenshot_height, screen_changed, elements, element_input_available, coordinate_input_available }` directly inside the input action's `ToolResult`, with `next: "use_post_capture_snapshot_id"`.
  - **Expected speedup**: Cuts LLM roundtrips by **~45–50%** on every multi-step GUI task.

### 2.2 Multi-Step Background Macro (`action: "batch"`)
- **Schema additions**:
  - Add `"batch"` to `COMPUTER_ACTIONS`.
  - `steps?: Array<BatchStep>` (1 to 12 steps), where each step supports `{ action: "click" | "double_click" | "right_click" | "drag" | "scroll" | "type" | "key" | "set_value" | "wait", element?, to_element?, x?, y?, to_x?, to_y?, text?, value?, keys?, direction?, amount?, duration_ms?, delay_after_ms? }`.
  - `stop_on_error?: boolean` (default `true`).
- **Execution & Safety**:
  - Requires a valid current `snapshot_id` (consumed before dispatching step 1).
  - Validates every step's schema, blocked keys, bounds, and `delivery_mode: "background"` **up front** before dispatching step 1 (atomic pre-validation).
  - Runs geometry preflight **once** for pixel-targeted batches instead of per-step.
  - Between steps: sleeps `delay_after_ms` (default `80ms`, max `2000ms`), checks `signal?.aborted`, and emits a live `ComputerUseActionEvent` per step so the Desktop Live View animates every click/drag/keystroke in sequence!
  - If `auto_capture !== false` (default `true` for `batch`), captures a fresh post-batch snapshot and returns `steps_executed`, `step_results`, and `post_capture` (with fresh `snapshot_id`).
  - **Expected speedup**: 3–10× faster for drawing strokes, toolbar selection + canvas drag, and form filling.

### 2.3 Non-Intrusive Minimized Window Recovery (`action: "restore_window"`)
- Add `"restore_window"` to `COMPUTER_ACTIONS` (observation-safe window preparation; requires `pid` + `window_id`).
- On Windows, restores a minimized window **without stealing foreground focus or moving the user's cursor** using `ShowWindowAsync(hwnd, SW_SHOWNOACTIVATE)` (`nCmdShow = 4`, via lightweight PowerShell/Win32 helper or driver tool if supported), verifies `minimized === false` via `list_windows`, and optionally chains `auto_capture: true`.
- Eliminates 6s+ ad-hoc `bash` calls and prevents foreground focus theft.

### 2.4 UIA Element Ergonomics (`center` + `element_filter`)
- Every element with a `bbox` now also includes `center: { x: Math.round(x + width / 2), y: Math.round(y + height / 2) }`.
- When `element_filter` is supplied, `capture` filters/prioritizes matching enabled elements and reports `total_elements` vs `returned_elements` so context stays lean and grounding stays accurate.

### 2.5 Fast Grounding Mode & IHDR Dimension Injection in `vision_analyze`
- **Schema additions (`src/tools/vision-analyze.ts`)**:
  - `mode?: "general" | "locate"` (default `"general"`).
- **Enhancements**:
  1. **Automatic PNG/JPEG Dimension Injection**: Read PNG IHDR bytes (`bytes.readUInt32BE(16)`, `bytes.readUInt32BE(20)`) with zero external dependencies. Prepend `[Image Pixel Space: W×H px; origin (0,0) is top-left]` to the vision prompt so the VLM always grounds in exact window-local pixel coordinates.
  2. **Fast `"locate"` Mode**:
     - Caps `max_tokens` to `1024` (vs `8192`) and disables the slow `16384`-token retry loop.
     - Prepends a crisp coordinate-grounding system instruction requesting compact JSON: `{"targets":[{"label":"...","x":123,"y":456,"bbox":{"x":100,"y":440,"w":46,"h":32},"confidence":0.95}]}` with zero prose.
     - Cuts `vision_analyze` latency from **27–77s down to ~3–8s** and eliminates 120s timeouts.
  3. **In-Memory LRU Cache (32 entries, 5-minute TTL)**:
     - Keyed by `(imageHash, promptHash, mode, detail)` so repeated queries on an unchanged screenshot return in `<1ms`.

---

## 3. Design Part B: Doubao-Style Backend Live Visual Execution Preview

**User Goal**: *"在不影响前端正常鼠标操控的情况下，也能看到后端的直接运行，类似于豆包的形式"*

### 3.1 Non-Intrusive Background Execution Guarantee
1. `ComputerUseController` strictly enforces `delivery_mode: "background"` on every driver input call and blocks `delivery_mode: "foreground"` (`FOREGROUND_DISABLED`).
2. `restore_window` uses `SW_SHOWNOACTIVATE (4)` so the user's active foreground window and hardware mouse cursor are never stolen or moved.
3. The Desktop UI live preview is **100% passive**: it receives frames directly from `ComputerUseController` (zero duplicate capture contention!) and renders synthesized AI action overlays inside Qling Desktop.

### 3.2 Real-Time Telemetry Architecture (Zero-Overhead Frame Piggybacking)

```
AgentLoop (Chat Turn)
  └─ ComputerUseController (delivery_mode: "background")
       ├─ capture() / auto_capture() ──► ComputerUseTelemetrySink.onFrame(pngB64, dims, hash, target)
       └─ click / drag / type / key / batch ──► ComputerUseTelemetrySink.onAction(actionEvent)
                                                        │
                                                        ▼
                                            DesktopComputerUseService
                                              ├─ Updates latestFrame (deduped by frameHash)
                                              ├─ Maintains activeExecution + recentActions[30]
                                              └─ Emits JSON-RPC Push Events:
                                                   • computerUse.frame
                                                   • computerUse.action
                                                   • computerUse.status
                                                        │
                                                        ▼
                                       React Renderer (useDesktopWorkbench)
                                         ├─ ComputerUseMiniPip (Doubao-style floating PiP in Chat)
                                         └─ ComputerUseWorkspace (Full view + step timeline)
```

- **Key Benefit**: Because `ComputerUseController` forwards the exact PNG buffer it already fetched from `cua-driver.exe`, the Desktop UI gets **real-time frames at 0ms extra driver cost** and **0 driver lock contention**!
- When the Agent finishes a run (`chat.run_finished`) or is idle for >3s after the last action, `activeExecution.active` transitions to `false` (keeping the final frame + action trail visible in the PiP until the user dismisses it or starts a new task).

### 3.3 Protocol Extensions (`src/desktop/protocol.ts`)

Backward-compatible additions:
```ts
export interface DesktopComputerUseActionEvent {
  id: string;
  sessionId?: string;
  runId?: string;
  action: string; // click | double_click | right_click | drag | type | key | scroll | set_value | batch | capture | restore_window | wait
  phase: "start" | "end";
  status: "running" | "succeeded" | "failed";
  pid?: number;
  windowId?: number;
  windowTitle?: string;
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  elementIndex?: number;
  elementLabel?: string;
  elementBbox?: { x: number; y: number; width: number; height: number };
  keys?: string;
  textPreview?: string; // truncated & redacted preview (max 40 chars)
  verdict?: string;
  errorCode?: string;
  durationMs?: number;
  timestamp: number;
}

export interface DesktopComputerUseActiveExecution {
  active: boolean;
  sessionId?: string;
  runId?: string;
  deliveryMode: "background";
  currentAction: DesktopComputerUseActionEvent | null;
  recentActions: DesktopComputerUseActionEvent[]; // ring buffer, max 30
  startedAt?: number;
  updatedAt: number;
}
```
- `DesktopComputerUseStatus` adds optional `activeExecution?: DesktopComputerUseActiveExecution`.
- `DesktopPushEvent` adds `{ type: "computerUse.action"; action: DesktopComputerUseActionEvent; state: DesktopComputerUseStatus }`.

### 3.4 Desktop UI Components (Doubao-Style Live Preview)

1. **`desktop/src/components/ComputerUseLiveCanvas.tsx` (NEW — Shared Visual Stage)**
   - Renders the live `frame.dataUrl` with aspect-preserving fit (`object-fit: contain`) and computes the exact rendered image rect via `ResizeObserver` so SVG overlays align pixel-accurately with `frame.width × frame.height`.
   - **Animated SVG Overlay Layer**:
     - **Virtual AI Cursor**: Smooth CSS-transitioned (`180ms cubic-bezier(0.22, 1, 0.36, 1)`) distinct violet/cyan pointer with an `AI` micro-tag — clearly distinct from the user's real OS mouse.
     - **Click Ripple**: Expanding translucent ring at `(x, y)` (cyan for left click, double-ring for double-click, amber for right-click).
     - **Drag Trajectory**: Dashed glowing line from `(x, y)` to `(toX, toY)` with start pin and directional arrowhead.
     - **Element Bounding Box**: Highlighted translucent rectangle + element label badge when targeting a UIA element.
     - **Keystroke / Text HUD Pill**: Floating dark glass badge at bottom-center (`⌨ Ctrl+S` or `⌨ 输入文本…`).
2. **`desktop/src/components/ComputerUseMiniPip.tsx` (NEW — Doubao-Style Floating Live Preview in Chat)**
   - Automatically appears in the bottom-right corner of the Chat workspace when `computerUseState?.activeExecution?.active` becomes `true` (or when frames arrive from an active Agent run), without switching tabs or interrupting the user's chat/typing!
   - Compact `340px` (expandable to `480px` or collapsible to a tiny status pill) floating card:
     - **Header**: Green pulsing dot + `"后台实时执行 · 不影响鼠标"` + target window title + action counter.
     - **Body**: `<ComputerUseLiveCanvas compact />` showing live frames + animated AI cursor/clicks/drags.
     - **Footer**: Current step pill (e.g., `drag (240,180 → 520,420)`) + 3 crisp buttons: **展开工作区** (jumps to `ComputerUseWorkspace`), **收起** (minimizes to pill), **人工接管** (triggers `computerUse.takeover` immediately).
3. **`desktop/src/components/ComputerUseWorkspace.tsx` (Upgraded Full View)**
   - Replaces static `<img>` with `<ComputerUseLiveCanvas />` (toggleable overlay layer).
   - Adds a **Live Execution Step Timeline** beside/below the stage showing `recentActions` with timestamps, coordinates, duration (`ms`), status dot, and hover/click to highlight that step's coordinates on the canvas.
   - Displays a clear `"后台无干扰模式（不影响前台鼠标）"` badge.

---

## 4. Phase 2 Implementation Plan & Proposed File Ownership

### 4.1 Exclusive Ownership (Zero Overlap with Other Leads)

| File | Action | Purpose |
|---|---|---|
| `src/computer-use/telemetry.ts` | **CREATE** | `ComputerUseTelemetrySink` interface & typed frame/action event payloads |
| `src/computer-use/schema.ts` | **EDIT** | Add `auto_capture`, `settle_ms`, `include_elements`, `element_filter`, `batch`, `restore_window`; update tool prompt |
| `src/computer-use/controller.ts` | **EDIT** | Implement `auto_capture`, `batch`, `restore_window` (`SW_SHOWNOACTIVATE`), `element_filter`, `center` bbox, telemetry hooks |
| `src/computer-use/driver.ts` | **EDIT** | Minor helper/capability support if needed for non-intrusive restore & batch |
| `src/tools/vision-analyze.ts` | **EDIT** | Add `mode: "locate"`, PNG IHDR dimension auto-injection, fast `max_tokens` cap, in-memory LRU cache |
| `src/desktop/computer-use-service.ts` | **EDIT** | Add `createTelemetrySink()`, `ingestAgentFrame()`, `ingestAgentAction()`, `markRunFinished()`, `activeExecution` state |
| `desktop/src/components/ComputerUseLiveCanvas.tsx` | **CREATE** | Reusable live frame + SVG animated AI cursor, click ripples, drag trajectories, bbox highlight & keystroke HUD |
| `desktop/src/components/ComputerUseMiniPip.tsx` | **CREATE** | Doubao-style floating/collapsible mini live execution preview dock for Chat |
| `desktop/src/components/ComputerUseWorkspace.tsx` | **EDIT** | Integrate `ComputerUseLiveCanvas`, live step timeline, and non-intrusive mode indicator |
| `tests/unit/computer-use-v3.test.mjs` | **CREATE** | Unit tests for `auto_capture`, `batch`, `restore_window`, `element_filter`, `vision_analyze` locate mode + cache, telemetry sink |
| `tests/unit/desktop-computer-use.test.mjs` | **EDIT** | Add tests for `ingestAgentFrame`, `ingestAgentAction`, `computerUse.action` push events, and `activeExecution` lifecycle |

### 4.2 Shared Files (Minimal Surgical Patches — Flagged for Coordinator Coordination)

| Shared File | Estimated Diff | Exact Integration Hook |
|---|---|---|
| `src/tools/index.ts` | ~8 lines | Accept optional `computerUseTelemetry?: ComputerUseTelemetrySink` in `ToolDispatcherOptions` and pass to `new ComputerUseController(...)` |
| `src/agent-loop.ts` | ~6 lines | Accept optional `computerUseTelemetry` in `AgentConfig` and forward to `createToolDispatcher(...)` |
| `src/desktop/protocol.ts` | ~35 lines | Add `DesktopComputerUseActionEvent`, `DesktopComputerUseActiveExecution`, extend `DesktopComputerUseStatus`, add `computerUse.action` to `DesktopPushEvent` |
| `src/desktop/session-supervisor.ts` | ~15 lines | Pass `computerUseTelemetry: this.computerUseService.createTelemetrySink(sessionId)` in `instantiateAgent()` and notify `markRunFinished()` on run end |
| `desktop/src/state/useDesktopWorkbench.ts` | ~12 lines | Handle `computerUse.action` in `applyEvent()`, add `cuaPipMinimized` / `cuaPipDismissed` UI state |
| `desktop/src/App.tsx` | ~15 lines | Mount `<ComputerUseMiniPip />` overlay when CUA is active in Chat view + statusbar live indicator button |
| `desktop/src/styles/app.css` | ~90 lines (append-only) | `.cua-live-*` and `.cua-pip-*` styles, SVG cursor glide & click-ripple CSS keyframes |

### 4.3 Verification Plan (Phase 2)
1. `npm run build` (TypeScript backend build) + `npm --prefix desktop run build` (Vite/React desktop build).
2. Run existing tests: `node --test tests/unit/computer-use.test.mjs tests/unit/computer-use-v2.test.mjs tests/unit/computer-use-driver.test.mjs tests/unit/computer-use-evidence.test.mjs tests/unit/computer-use-permissions.test.mjs tests/unit/desktop-computer-use.test.mjs`.
3. Run new `tests/unit/computer-use-v3.test.mjs` and desktop Vitest tests (`npm --prefix desktop test`).
4. Verify responsive layout & CTA visibility of `ComputerUseMiniPip` and `ComputerUseWorkspace` (no overlap with composer or generic card-wall clutter).
