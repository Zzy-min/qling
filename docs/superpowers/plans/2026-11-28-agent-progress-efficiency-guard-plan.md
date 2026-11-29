# Implementation Plan: Next-Generation Task Progress & Efficiency Guard

- **Date**: 2026-11-28
- **Spec**: `docs/superpowers/specs/2026-11-28-agent-progress-efficiency-guard-spec.md`

---

## Layer 1 — Types, Capabilities & Native `meta.progress` Emitters

1. **`src/types.ts`**
   - Export `TaskExecutionDomain`, `ToolProgressActionKind`, and `ToolProgressMeta`.
   - Extend `ToolResult.meta` to `Record<string, unknown> & { progress?: ToolProgressMeta }`.

2. **`src/harness/tool-capability.ts`**
   - Add `progressRole?: ToolProgressActionKind` and `refreshPrimitive?: boolean` to `ToolCapability`.
   - Populate both fields in `defaultsFor` and `classifyToolInvocation`:
     - `computer_use`: `capture`/`list_windows`/`wait` -> `progressRole: "observe", refreshPrimitive: true`; `verify_value` -> `progressRole: "verify"`; input actions -> `progressRole: "mutate"`.
     - `browser_act`: `snapshot`/`status`/`console` -> `progressRole: "observe", refreshPrimitive: true`; `extract`/`screenshot`/`tabs`/`wait_for` -> `progressRole: "observe"`; navigation/interaction -> `progressRole: "mutate"`.
     - `bg_list`, `bg_wait`: `progressRole: "observe", refreshPrimitive: true`.
     - `planner`, `todo`: read-only (`get`/`status`/`list`) -> `progressRole: "observe", refreshPrimitive: true`; mutating -> `progressRole: "plan"`.
     - `verify` and verification `bash` commands -> `progressRole: "verify"`.
     - `vision_analyze`, `url_fetch` (GET/HEAD), read/search tools -> `progressRole: "observe"`.

3. **`src/computer-use/controller.ts`**
   - Track `prevUiaHash` and `prevWindowListHash` on `ComputerUseController` (reset in `close()` and on `owner` switch).
   - Extend `reply()` to attach optional `meta.progress` while preserving `meta.computerUse` and all existing JSON output fields.
   - Emit structured `meta.progress` on `list_windows`, `capture` (combining `frameHash` + `uiaHash` + `windowGeometry`), `wait`, `verify_value`, and input actions (`click`, `double_click`, `right_click`, `middle_click`, `drag`, `scroll`, `type`, `key`, `set_value`).

4. **`src/tools/vision-analyze.ts`**
   - Hash image source (file bytes / data URL / remote URL) + normalized prompt to build `entityKey`.
   - Attach `meta.progress = { domain: "computer_use", actionKind: "observe", entityKey }` alongside existing `model`/`provider`/`fallbackFrom`.

5. **`src/tools/browser-act.ts`**
   - Track per-session state fingerprints to report `stateChanged` accurately (clearing on `close`).
   - Emit `meta.progress` (`domain: "research"`, `actionKind`, `stateFingerprint`, `stateChanged`, `entityKey`) on all successful actions without changing output text.

6. **`src/tools/planner.ts` & `src/tools/todo.ts`**
   - Emit `meta.progress` with `actionKind: "plan"` (or `"observe"` for `get`/`status`/`list`), `stateFingerprint`, `stateChanged`, and `completedMilestones`.

7. **Layer 1 Build Check**
   - Run `npm run build` and verify exit code `0`.

---

## Layer 2 — Observation Pipeline, Efficiency Guard, Loop Bridge & Domain Evaluators

1. **`src/agent/tool-orchestrator.ts`**
   - Compute `outputHash` (using `normalizeEvidenceOutput`) and `outputLength` for **all** tool executions (not only `bash`/`verify`).
   - Forward `result.meta?.progress` fields (`domain`, `actionKind`, `stateFingerprint`, `stateChanged`, `entityKey`, `completedMilestones`) and `capability.progressRole` / `capability.refreshPrimitive` into `ToolExecutionObservation`.
   - Support epoch/refresh-primitive reset semantics for `prepareToolCalls` so repeated `capture`/`snapshot` after mutations never trip `TOOL_REPEAT_LIMIT_EXCEEDED`.

2. **`src/agent/run-efficiency.ts`**
   - Extend `ToolExecutionObservation` and `ProgressSignal.kind` (`state_delta`, `info_delta`, `plan_delta`, preserving legacy coding kinds).
   - Remove dead-code `computer_use` JSON regex and `noProgressHaltLimit - 3` backoff patch.
   - Implement sliding-window `StuckLoopDetector` (D1 exact repeat, D2 error streak, D3 `A->B->A->B` oscillation & `S_t == S_{t-2}` state revisit, D4 zero-delta mutation streak with pending visual confirmation, D5 zero-novelty read spin).
   - Implement domain-aware 4-tier escalation (Tier 0 Observe -> Tier 1 Soft Advisory -> Tier 2 Loop Breaker -> Tier 3 Hard Pause) and domain-aware recovery exit conditions.
   - Expose `getStagnationMetrics()` and `getActiveDomain()` for `main-loop.ts`.

3. **`src/agent/main-loop.ts`**
   - Clear `refreshPrimitive` signatures from `toolSignatureCounts` whenever any observation succeeds with `actionKind === "mutate"` or `stateChanged === true`.
   - Pass real stagnation counts (`efficiency.getStagnationMetrics()`), `domain`, and rolling attempted tools into `analyzeStallAndStrategyShift`.
   - Emit accurate event `category` (`repeated_action` vs `no_progress` vs `verification_failed`) instead of hardcoding `repeated_action`.
   - Format Tier 1 soft advisories non-alarmingly without false "will hard-pause in 2 steps" messages.

4. **`src/agent/decision-engine.ts`**
   - Make `analyzeStallAndStrategyShift` accept `domain` and `stallKind` and produce domain-native alternatives (`computer_use`, `research`, `document`, `coding`, `general`).

5. **`src/execution/progress-detector.ts` & `src/session/outcome-evidence.ts`**
   - Extend `ProgressSnapshot` and `hasExecutionProgress` with `externalStateHash` / `domain`.
   - Add `gui_automation` domain handling and `computer_use(verify_value: satisfied)` evidence recognition in `outcome-evidence.ts`.

---

## Layer 3 — Verification & Regression Test Plan

1. **Preserve & Verify Existing Unit Tests**:
   - `tests/unit/run-efficiency.test.mjs`
   - `tests/unit/efficiency-guard-loop-breaker.test.mjs`
   - `tests/unit/recovery-episode.test.mjs`
   - `tests/unit/reasoning-production-paths.test.mjs`
   - `tests/unit/qling-12-stability.test.mjs`
   - `tests/unit/main-loop.test.mjs`
   - `tests/unit/execution-recovery.test.mjs`
   - `tests/unit/stall-strategy-dedupe.test.mjs`
   - `tests/unit/deep-reasoning-and-result-evaluation.test.mjs`
   - `tests/unit/goal-stall-failsafe.test.mjs`
   - Computer-use, browser-act, planner, todo, and vision-analyze unit tests.

2. **New End-to-End Integration & Replay Tests**:
   - Full `executePreparedTools -> RunEfficiencyGuard -> main-loop` replay of `session-1795833669896` (25+ step Paint workflow): 0 false `NO_PROGRESS_HALT`, 0 bogus `replan_repository`, 0 `TOOL_REPEAT_LIMIT_EXCEEDED`.
   - Real GUI doom-loop tests: repeated dead-button clicks (`unverifiable` + `stateChanged=false`) escalate Tier 1 -> Tier 2 -> Tier 3; `A->B->A->B` toggle oscillation triggers D3.
   - Multi-step web research (18+ unique fetches) does not hard-pause; repeated identical URL fetches trigger loop breaker.
   - `main-loop.ts` stall bridge regression test verifying real `noProgressTurns` and domain-native `<strategy_shift>` output.
