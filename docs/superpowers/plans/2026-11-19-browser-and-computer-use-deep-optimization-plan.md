# Implementation Plan: Browser Control & Computer Use Deep Optimization

## Step 1: Upgrade `BrowserSessionPool` (`src/tools/browser-act-session.ts`)
- Extend `BrowserSessionHandle` with:
  - `pages: Page[]` / active `pageIndex` + popup/tab tracking (`context.on("page", ...)`).
  - `consoleErrors: Array<{ type: string; text: string; ts: number }>` ring buffer (max 30) via `page.on("console")`, `page.on("pageerror")`, `page.on("response")`.
  - `snapshot?: { id: string; url: string; createdAt: number; refs: Map<string, { role: string; name: string; tag: string }> }`.
- Add helper methods on `BrowserSessionPool`: `attachPageListeners`, `listTabs`, `newTab`, `switchTab`, `closeTab`, `getDiagnostics`.

## Step 2: Upgrade `browser_act` (`src/tools/browser-act.ts`)
- Add new actions: `snapshot`, `scroll`, `select`, `hover`, `back`, `forward`, `reload`, `screenshot`, `tabs`, `new_tab`, `switch_tab`, `close_tab`, `resize`, `console`.
- Implement `captureBrowserSnapshot(handle, maxElements)` injecting `data-qling-ref` on visible interactive/structural elements and returning compact semantic YAML-like text + `snapshot_id` + viewport/scroll info.
- Implement `resolveTargetSelector(handle, args)` supporting both `ref` (with `BROWSER_ACT_STALE_REF` guard) and `selector`.
- Implement artifact-backed `screenshot` using `ContentAddressedArtifactStore` (and failure self-correction diagnostics on action errors).
- Preserve full backward compatibility for existing `browser-act.test.mjs` and `browser-act-session.test.mjs`.

## Step 3: Upgrade `computer_use` (`src/computer-use/schema.ts`, `controller.ts`, `driver.ts`)
- Add `drag` (with `to_x`, `to_y`, `to_element`) and `wait` (with `duration_ms`, in `OBSERVATION_ACTIONS`) to `schema.ts`.
- Add `"drag"` to `DRIVER_TOOLS` in `driver.ts`.
- In `controller.ts`:
  - Handle `wait` (abort-aware timer, read-only).
  - Handle `drag` in `inputArguments` (element/coordinate validation against `snapshot`).
  - Preserve `value`, `focused`, `checked`, `bbox` in `capture` elements.
  - Report `screen_changed` in `capture`.
  - Preserve sanitized `driver_message` and optional valid PNG screenshot artifact on driver action failure.

## Step 4: Update Prompt Guidance (`src/pipeline/sections.ts`)
- Add concise `snapshot -> ref -> act -> verify` and `grok-build` behavioral verification guidance for `browser_act`.

## Step 5: Unit & E2E Tests + Full Verification
- Add unit tests in `tests/unit/browser-act-v2.test.mjs` and `tests/unit/computer-use-v2.test.mjs`.
- Run `npm run build`.
- Run all browser & computer-use unit tests + Playwright E2E smoke test + `npm run eval:smoke`.
