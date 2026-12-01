# Agent Task Progress & Efficiency Guard Redesign Spec

- **Date**: 2026-11-28
- **Status**: Approved for Implementation
- **Scope**: Qling Agent Runtime (`src/types.ts`, `src/harness/tool-capability.ts`, `src/computer-use/controller.ts`, `src/tools/*`, `src/agent/tool-orchestrator.ts`, `src/agent/run-efficiency.ts`, `src/agent/main-loop.ts`, `src/agent/decision-engine.ts`, `src/execution/progress-detector.ts`, `src/session/outcome-evidence.ts`)

---

## 1. Problem Statement & Root Cause Analysis

In live execution (`session-1795833669896` / `run_mwzt05q8_ojnok.jsonl`, task: *"用 computer use 画一个红色的爱心"*), `RunEfficiencyGuard` fired `efficiency_guard` multiple times (`replan_repository`, `narrow_recovery`) and triggered a hard pause (`NO_PROGRESS_HALT: 连续 12 个动作没有产生新证据`) even though every stage of the GUI workflow was advancing monotonically (`mspaint` launched -> `capture` -> `vision_analyze` -> click Red -> click Shapes -> click Heart -> `drag` -> DPI diagnosis).

Forensic analysis identified two interlocking classes of failure:

1. **Concrete Wiring Defects**:
   - `src/agent/tool-orchestrator.ts` only populated `observation.output` for `bash` and `verify`. All other tools (`computer_use`, `vision_analyze`, `read`, `search`, `browser_act`, web tools, `planner`, `todo`) had `observation.output === undefined`, turning both the `computer_use` regex check and `hasNovelSuccessfulOutput` in `src/agent/run-efficiency.ts` into dead code.
   - `prepareToolCalls` (`toolRepeatLimit = 6`) counted exact `(tool, normalizedArgs)` across the whole run without resetting on GUI/browser mutations, causing `computer_use(capture)` or `browser_act(snapshot)` to hit `TOOL_REPEAT_LIMIT_EXCEEDED` on any multi-step interactive workflow.
   - `main-loop.ts` computed `noProgressTurns = sequence - recoveryEpisode.lastProgressSequence` immediately after `start_recovery` reset `lastProgressSequence = sequence`, always passing `1` to `analyzeStallAndStrategyShift` and producing contradictory guidance.
   - `main-loop.ts` hardcoded `category: "repeated_action"` for `no_new_evidence` signals, and `decision-engine.ts` recommended coding tools (`repo_map`, `read_anchored`, `verify`) for GUI/research tasks.

2. **Structural Architectural Flaw — The Coding-Centric Progress Fallacy**:
   - `RunEfficiencyGuard` equated task progress with `file_mutation || verification_delta || 5 repo_index_tools || where/which/--version`.
   - Every legitimate non-coding action (GUI interaction, visual grounding, web research, document/artifact synthesis, diagnostic probing) defaulted to `no_progress` and counted down toward a hard halt.
   - Once any single tool error set `activeRootCauseId`, `inRecovery` could only be released by a repository index tool passing `root_cause_id`, permanently trapping non-coding runs in recovery.
   - Conversely, blindly matching `"verdict":"unverifiable"` in `computer_use` output strings would create a false negative: clicking an unresponsive button indefinitely would reset stagnation forever.

---

## 2. First Principles: How Should Task Progress Be Judged?

Consistent with production multi-domain agent runtimes (OpenHands `StuckDetector`, Gemini CLI `LoopDetectionService`, OpenCode, Microsoft Magentic-One dual-ledger, Claude Code hooks/budgets, browser-use / OSWorld / Agent S2, and Deep Research Agents), Qling MUST decouple **domain-specific positive progress signals** from **domain-agnostic negative doom-loop invariants**.

> **Principle**: Task progress is never defined solely as "code was edited." Forward progress is proven by any of three positive axes: **External State Delta**, **Information/Grounding Gain**, or **Subgoal/Plan Milestone Advancement**. Task stuckness is proven strictly by objective negative invariants: **action-outcome repetition, error streaks, state/action oscillation, zero-state-change mutation streaks, or zero-novelty read spins**.

---

## 3. Four-Axis Progress Signal Taxonomy

| Axis | Kind | Meaning | Structured Evidence Examples | Effect on Guard |
|---|---|---|---|---|
| **Axis 1 (+)** | `state_delta` | Target external world transitioned to a new observable state | **coding**: file write/patch, git diff/HEAD delta, verification verdict/error-sig transition; **computer_use**: `screenChanged` (frame hash), `uiaHashChanged` (UIA tree hash), `windowListChanged`, `verify_value: satisfied`; **research/browser**: URL/tab change, DOM/A11y snapshot hash change; **document**: artifact file created/updated | **Strong progress**: clears `stagnationStreak`, `zeroDeltaMutationStreak`, `noNovelInfoStreak`, and releases active domain recovery |
| **Axis 2 (+)** | `info_delta` | Non-mutating observation yielded genuinely novel information/grounding | First read of unseen file/range, `vision_analyze` on a new screenshot/prompt pair, new URL/snippet from web search/fetch, novel non-empty diagnostic `bash` output | **Exploration progress**: resets `noNovelInfoStreak`; **never triggers Hard Pause**; may only trigger non-blocking convergence advisory after long read-only chains |
| **Axis 3 (+)** | `plan_delta` | Macro plan or checklist advanced | `planner` step status advancement/replan, `todo` completed count increase, `OutcomeContract` deliverable met | **Macro progress**: resets stagnation window and refreshes recovery baseline |
| **Axis 4 (-)** | `stuck_invariant` | Objective proof of loop or unproductive stagnation | **D1** Exact/normalized `(tool, args, outcomeHash)` repeat >= 3-4; **D2** Same `(tool, failureFingerprint)` streak >= 3; **D3** `A->B->A->B` action oscillation (>= 3 cycles) or `S_t == S_{t-2}` state revisit; **D4** Consecutive mutating actions (>= 3-5) with `postStateHash === preStateHash`; **D5** Consecutive read/capture/search (>= 6-8) with zero novel hash or >= 3 empty monologue turns | **Sole source of escalation** along the 4-tier ladder |

### Handling `unverifiable` GUI Inputs Without False Negatives
A `computer_use` input action (`click`, `drag`, `type`, `key`, `scroll`) with `verdict: "confirmed"` emits `stateChanged: true` immediately. When `verdict: "unverifiable"`, the controller leaves `stateChanged: undefined` (pending visual confirmation):
- If the subsequent `capture` reports `screenChanged || uiaChanged` (`stateChanged: true`), the action pair is confirmed as `state_delta` and resets `zeroDeltaMutationStreak`.
- If the subsequent `capture` reports `stateChanged: false` (identical `frameHash` and `uiaHash`), `zeroDeltaMutationStreak` increments and catches genuine dead-button / wrong-coordinate GUI loops under **D4**.

---

## 4. Structured Telemetry Contract (Zero Fragile Regexes)

### 4.1 `TaskExecutionDomain` & `ToolProgressMeta` (`src/types.ts`)
Tools natively report structured progress telemetry via `ToolResult.meta.progress`:

```ts
export type TaskExecutionDomain =
  | "coding"
  | "computer_use"
  | "research"
  | "document"
  | "general";

export type ToolProgressActionKind = "observe" | "mutate" | "verify" | "plan";

export interface ToolProgressMeta {
  domain?: TaskExecutionDomain;
  actionKind?: ToolProgressActionKind;
  stateFingerprint?: string;
  stateChanged?: boolean;
  entityKey?: string;
  verificationVerdict?: "pass" | "fail" | "blocked";
  completedMilestones?: number;
}
```

### 4.2 Tool Capabilities (`src/harness/tool-capability.ts`)
`ToolCapability` adds:
- `progressRole?: ToolProgressActionKind`
- `refreshPrimitive?: boolean` — marks idempotent state-refresh calls (`computer_use` `capture`/`list_windows`/`wait`, `browser_act` `snapshot`/`status`/`console`, `bg_list`, `bg_wait`, read-only `planner`/`todo` status).

### 4.3 State-Epoch Scoped Repeat Detection (`tool-orchestrator.ts` & `main-loop.ts`)
`prepareToolCalls` continues to enforce `toolRepeatLimit` against stuck identical calls, while `main-loop.ts` clears `refreshPrimitive` tool signatures whenever any `actionKind === "mutate"` or `stateChanged === true` completes successfully (generalizing the existing `bash:`/`verify:` reset on file mutation). Thus:
- 30 alternating `click -> capture -> drag -> capture` steps never trip `TOOL_REPEAT_LIMIT_EXCEEDED`.
- 7 consecutive `capture` calls with zero intervening mutation or state change still trip `TOOL_REPEAT_LIMIT_EXCEEDED`.

### 4.4 Domain Native Emitters (Layer 1)
- **`computer_use` (`src/computer-use/controller.ts`)**: tracks `prevUiaHash` and `prevWindowListHash` alongside `duplicateHash` (`frameHash`); emits `meta.progress` on `list_windows`, `capture`, `wait`, `verify_value`, and all input primitives.
- **`vision_analyze` (`src/tools/vision-analyze.ts`)**: emits `domain: "computer_use"`, `actionKind: "observe"`, `entityKey: vision:<imageHash>:<promptHash>`.
- **`browser_act` (`src/tools/browser-act.ts`)**: emits `domain: "research"`, `actionKind` (`observe` vs `mutate`), `stateFingerprint` (URL + title + DOM/ref/scroll/screenshot hash), `stateChanged`.
- **`planner` & `todo` (`src/tools/planner.ts`, `src/tools/todo.ts`)**: emit `actionKind: "plan"` (or `"observe"` for `get`/`status`/`list`), `stateFingerprint`, `stateChanged`, `completedMilestones`.

---

## 5. Four-Tier Escalation Ladder

| Tier | Disposition | Trigger Condition | Action & Behavioral Guarantee |
|---|---|---|---|
| **Tier 0** | `null` (Observe) | Any `state_delta`, `info_delta`, or `plan_delta` | Record metrics; reset applicable stagnation counters; zero prompt pollution |
| **Tier 1** | Soft Advisory (`advise` / non-blocking `redirect`) | Early D1/D2 warning (2x), D4 warning (2-3 zero-delta mutations), or long `info_delta`-only exploration chain | Inject concise **domain-appropriate** diagnostic hint (never recommends `repo_map` for GUI). Never pauses; never locks tools |
| **Tier 2** | Loop Breaker (`redirect`) | D1 repeat >= 3, D2 error streak >= 3, D3 oscillation >= 3 cycles / state revisit >= 2, D4 zero-delta mutations >= 4-5, D5 zero-novelty reads >= 6-8 | Emit `<efficiency_recovery>` + domain-aware `<strategy_shift>` listing exhausted actions and concrete domain alternatives. Immediately exits recovery upon next `state_delta` or `plan_delta` |
| **Tier 3** | Hard Pause (`pause`) | **Only** on confirmed doom-loop persisting past Tier 2 (D1 >= 6, D2 >= 5, D3 >= 5, D4 >= 7-8, D5 >= 10-14) **OR** explicit budget exhaustion (`maxModelTurns` / `costBudget`) | Save checkpoint; return actionable pause summary naming the exact stuck pattern. **Monotonically advancing workflows are never halted by doom-loop logic.** |

### Domain-Calibrated Default Thresholds

| Domain | D4 Zero-Delta Mutations (Advise / Break / Halt) | D5 Zero-Novelty Reads (Advise / Break / Halt) | Soft Convergence Hint (Pure `info_delta`) |
|---|---|---|---|
| `coding` | 2 / 4 / 6 | 4 / 8 / 12 | 10 steps |
| `computer_use` | 3 / 5 / 8 | 5 / 9 / 14 | 20 steps |
| `research` | N/A | 4 / 8 / 12 | 16 steps |
| `document` | 2 / 4 / 6 | 4 / 8 / 12 | 12 steps |
| `general` | 3 / 5 / 7 | 4 / 8 / 12 | 14 steps |

---

## 6. Backward Compatibility & Invariants

- `ToolResult.meta` remains `Record<string, unknown> & { progress?: ToolProgressMeta }` — zero breaking changes for existing tools or callers.
- `ProgressState` adds only optional fields (`activeDomain?`); existing persisted run checkpoints deserialize cleanly.
- `RunEfficiencyGuard` preserves all coding-domain verification invariants: workspace fingerprint binding, `unresolvedVerificationFamilies`, `read_anchored -> patch_anchored` immediate redirect, `isToolAllowed() === true` / `isActionBlocked() === false` advisory contract, `pendingSideEffectIds`, `sideEffects` ledger, and compaction cooldowns.
- Explicit `recordProgress({ kind: "no_progress" })` escalation thresholds (`4 / 8 / 10 / 12`) remain preserved for callers and unit tests.
