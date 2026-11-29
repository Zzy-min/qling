# Qling Result Judgment v3 — Deep Research & Redesign Spec

> Date: 2026-11-29  
> Author: `judgment-lead`  
> Scope: Long/hard task execution result judgment, verification gating, claim-vs-evidence auditing, and fact-ledger integrity across heterogeneous agent domains (Coding, Document/Artifact, GUI/CUA, Research, Data Processing, Multi-Step Automation).

---

## 1. Executive Summary

Forensic analysis of Qling's result-judgment stack and real production run traces under `C:\Users\Lenovo\.qling\runs\` reveals **severe bidirectional judgment errors** — both **catastrophic false negatives** (trapping completed PPT/document tasks in infinite `verify` loops) and **silent false positives** (reporting `status: "succeeded"` on GUI runs where 100% of input actions failed).

The root cause is architectural: Qling's verification gate (`main-loop.ts` + `verification-loop.ts` + `run-efficiency.ts`), deterministic fact ledger (`context-compactor.ts`), and final evaluator (`outcome-evidence.ts`) were originally designed around **single-repo software engineering (`npm test` / `git diff`)** and later patched incrementally for documents and GUI. Those patches left critical state-machine gaps:

1. **Task-intent blindness**: A PPT generation task running inside a Node.js workspace triggers host `npm test` / `npm run build` as soon as helper scripts or JSON/HTML previews are written.
2. **Silent `unresolvedVerificationFamilies` deadlock**: A single `TOOL_TIMEOUT` on an unrelated `project:node:test` permanently poisons `unresolvedVerificationFamilies` (and the compaction fact ledger), causing **five consecutive passing `verify` calls** to be silently ignored with zero diagnostic feedback.
3. **GUI action-failure blindness**: `auditClaimsAgainstEvidence()` only treats file-mutation tools as mutations, so a `computer_use` session where **4/4 input dispatches fail** (including the final tool call) is graded `completed_unverified` → `status: "succeeded"` because passive `capture` calls succeeded.
4. **Shallow binary artifact verification**: `.pptx`, `.docx`, `.xlsx`, `.pdf`, and image deliverables are verified only by `stat.size >= 1` byte, missing corrupt OOXML/ZIP archives, 0-slide decks, or truncated PDFs — while task-native verification scripts (e.g., `verify_deck.py`) are invisible to `outcome-evidence.ts`.
5. **ASCII-only file claim auditing**: `extractClaimedFilePaths` / `extractPromptTargetFilePaths` cannot match CJK/Unicode filenames (e.g., `出海智察AI_路演PPT.pptx`), creating blind spots on Chinese user tasks.

This spec defines **Result Judgment v3**: a **task-intent & deliverable-aware verification architecture** with clean domain separation, deterministic OOXML/PDF/image artifact validators, GUI action-outcome auditing, timeout-safe verification ledgers, and full backward compatibility with existing coding invariants.

---

## 2. Real-Trace Forensic Failure Taxonomy

### 2.1 False Negative #1 (FN-1): Task-Intent Blindness & Ecosystem Misattribution
- **Trace Evidence**: `session-1795836547226` (`run_mwzuschb_8rcry.jsonl`, 767 events, workspace `D:\Projects\Active\AI\qling`).
  - User prompt: `生成PPT，先查看本地的PPT，要求图文并茂、内容充实、逻辑顺序符合参考PPT的` with attached PDF/DOCX inputs.
  - Agent built a 19-slide PPTX using helper Python scripts in `pptwork/` (`build_ppt.py`, `deck_kit.py`, `render.py`, `verify_deck.py`), rendered all 19 slides via PowerPoint, visually inspected them, and passed `python pptwork\verify_deck.py` (`RESULT: ALL PASS`).
  - Yet the runtime refused to let the agent finish, repeatedly injecting `<efficiency_recovery>修改 write:fc4ff6... 尚无通过的确定性验证。请调用 verify...</efficiency_recovery>`.
- **Exact Code Root Causes**:
  1. `src/session/outcome-evidence.ts:328-383`: `classifyTaskDomain()` has **no `document_artifact` domain**. Because the agent used `patch` on `pptwork/deck_kit.py` (line 356: `toolsUsed.includes("patch")`), the PPT task is misclassified as `code_development`.
  2. `src/execution/verification-loop.ts:81-85`: `NODE_VERIFICATION_EXTS` includes `.json` and `.html`. Creating a render manifest (`manifest.json`) or HTML slide preview inside a Node repo causes `isVerificationCandidateRelevant("project:node:test", ...)` to return `true`.
  3. `src/execution/verification-loop.ts:124-143`: `requiresProjectVerificationForPaths()` only inspects `changedPaths` (no task-domain awareness) and returns `true` whenever `concrete.length === 0` (line 135). Meanwhile, `src/agent/run-efficiency.ts:1193` **wipes `mutationPaths` to `[]`** on `staleVerification`, which permanently forces `requiresProjectVerificationForPaths()` to return `true`!

### 2.2 False Negative #2 (FN-2): `unresolvedVerificationFamilies` Silent Poisoning & Deadlock
- **Trace Evidence**: `session-1795836547226` messages `[8]-[9]` and `[25]-[45]`.
  - At msg `[8]`, pressured by `verification-required-v3`, the model called `verify({ commandId: "project:node:test" })` (278 Qling unit tests). It timed out at 120s (`TOOL_TIMEOUT`).
  - At msgs `[25]`, `[28]`, `[33]`, `[36]`, `[39]`, the model called `verify({ commandId: "project:node:build", mutationId: "write:fc4ff6..." })` **five times**. Every call returned `verdict: "pass", exitCode: 0` with matching `workspaceFingerprint`.
  - Yet every single finish attempt (`[27]`, `[30]`, `[35]`, `[38]`, `[41]`, `[44]`) was rejected with the identical generic message (`[45]`): `尚无通过的确定性验证。请调用 verify，或修正当前验证失败`. The model even read `src/tools/verify.ts` (`[16]-[18]`) trying to debug Qling's runtime!
- **Exact Code Root Causes**:
  1. `src/agent/run-efficiency.ts:917-918`: Any failed `verify` call (except `VERIFY_COMMAND_NOT_REGISTERED`) adds its family (`"test"`) to `this.unresolvedVerificationFamilies`, **even when the failure was `TOOL_TIMEOUT` / `VERIFY_TIMEOUT` / `TOOL_CANCELED`** (an infra/budget interruption, not a test failure).
  2. `src/agent/run-efficiency.ts:1139,1150`: Subsequent `project:node:build` passes delete `"build"`, leaving `"test"` in `unresolvedVerificationFamilies`. Because line 1150 requires `this.unresolvedVerificationFamilies.size === 0`, the pass is **silently dropped** — no `verification_finished` transition fires, and no diagnostic tells the model which family is still blocking it.
  3. `src/context-compactor.ts:364-374`: `buildFactLedger()` writes `verifications.set("project:node:test", "fail")` on `TOOL_TIMEOUT` (confirmed in msg `[0]`: `验证记录: ✔ project:node:build；✘ project:node:test`). `main-loop.ts:920` feeds `unresolvedVerifications()` into `evaluateTaskResult()`, poisoning the session across compactions forever.

### 2.3 False Positive #1 (FP-1): GUI / Computer-Use Input Failure Blindness
- **Trace Evidence**: `session-1795836371283` (`run_mwzummkj_opzlj.jsonl`, 51 events).
  - Attempts 3, 5, 8, 11: `computer_use` with `inputDispatchAttempted: true` **ALL FAILED (4/4 failed, 0 succeeded)**, including the **very last tool call** (attempt 11).
  - Attempt 10 triggered `efficiency_guard: domain_loop_breaker` (`repeated_action`).
  - Attempt 12 emitted `result_evaluated: { status: "succeeded", stage: "finish" }`!
- **Exact Code Root Causes**:
  1. `src/session/outcome-evidence.ts:674-690`: `auditClaimsAgainstEvidence()` defines `lastMutation` solely via `item.mutation || MUTATION_TOOLS.has(item.tool)` (file writes/patches). Failed GUI actions (`tool === "computer_use"` with `actionKind === "mutate"` or `inputDispatchAttempted === true`) are **never checked**. Because passive `capture` calls succeeded, `allFailed` is `false`, so `unresolved` is `undefined`.
  2. `src/agent/main-loop.ts:1212-1232`: `inputDispatchAttempted` from `ToolExecutionObservation` is **not copied** into `ToolExecutionEvidenceItem`.
  3. `src/session/outcome-evidence.ts:892-894` + `src/agent/main-loop.ts:1040,1071`: With `unmetCriteria.length === 0`, any run with ≥1 successful tool call (even just `capture`) gets `completionStatus = "completed_unverified"`, `allowFinish = true`, and emits `status: "succeeded"`.

### 2.4 False Positive #2 (FP-2): Shallow Artifact Checks & Partial-Completion Inflation
- **Trace Evidence**:
  - `session-1795838860826` (`run_mwzw3bwc_22iih.jsonl`, 584 events, "用 computer use 画一个红色的爱心"):
    - Agent created helper scripts (`qling/tmp_inspect_paint.py`, `qling/tmp_paint_drag.cs`, `qling/tmp_diff_paint.py`), causing `efficiency_guard` to repeatedly fire `verify_or_finish` (`[14]`) telling the agent to verify code mutations during a GUI task.
    - At `[113]`, the agent drew an **outline** heart (could not fill solid red due to an overlay window intercepting menu clicks) and reported the limitation honestly (`✅ 红色爱心已画出... 唯一一点：它是空心轮廓，不是实心填充... 失败三次后停止`), yet `result_evaluated` emitted `status: "succeeded"` with no distinction between full verified completion and partial completion.
  - `src/execution/verification-loop.ts:635-734`: `verifyDeliverableArtifact()` classifies `.pptx`, `.docx`, `.xlsx`, `.pdf`, `.png`, `.jpg` as `"binary"` and only checks `stat.size >= 1`. A 10-byte corrupt `.pptx` passes as valid!
  - `src/session/outcome-evidence.ts:385-428`: `extractClaimedFilePaths` & `extractPromptTargetFilePaths` only match `[A-Za-z0-9_./\\-]+`, missing all Chinese/Unicode filenames (e.g., `出海智察AI_路演PPT.pptx`) and paths with spaces.

### 2.5 Structural Gap #5 (SG-5): Disconnected GoalController & Duplicate Regression Test
- `src/session/goal-controller.ts:207-298`: `SessionGoalController.afterTurn()` evaluates either `OutcomeContract` or raw LLM transcript (`GoalEvaluator`), bypassing deterministic claim-audit / unresolved-failure findings from `evaluateTaskResult()`.
- `tests/unit/qling-12-stability.test.mjs`: Lines `1503-1705` are an exact duplicate of lines `1224-1426` (`"Regression: non-project deliverable mutations skip host verification gate..."`).

---

## 3. Industry SOTA Synthesis

Synthesizing production harnesses (Anthropic Claude Code / Computer Use, OpenAI Codex, OpenHands, SWE-agent, OSWorld-Verified, Grok Build):

1. **Outcome Verification over Self-Report (Anthropic / Grok Build)**: Never trust assistant prose (`[agent_message]`) as completion proof; always anchor to deterministic environment state (file integrity, exit codes, UIA/visual confirmation, contract evidence).
2. **Domain-Scoped Oracles (OSWorld-Verified / SWE-bench Verified)**: Coding tasks use scoped syntax/test/build oracles; document/artifact tasks use format-structural oracles (OOXML/PDF/JSON/CSV integrity + content checks); GUI tasks use post-action state/visual confirmation + action-success ratios. Applying a coding oracle to a document task is a classic Type II (false negative) harness error.
3. **Separate Execution Failure from Infra/Timeout Interruption (OpenHands / Codex)**: A verification timeout or canceled command is `blocked` / `unknown`, never a deterministic `fail` that permanently poisons unrelated checks.
4. **Process-Aware Final Adjudication (AgentLens / OpenHands Critics)**: Even when an agent stops cleanly, check terminal action health (did the last mutating action fail? did all GUI input actions fail? are there unresolved plan/todo items?) before emitting `succeeded`.
5. **Bounded Remediation with Explicit Diagnostics**: When a gate blocks completion, tell the agent **exactly which criterion or verification family** is blocking it, and cap nudges cleanly so the loop converges to either verified completion or an honest `paused`/`partially_completed` terminal state.

---

## 4. Result Judgment v3 Architecture

### 4.1 Unified 8-Domain Task Intent Classification (`src/session/outcome-evidence.ts`)

Add `"document_artifact"` to `TaskDomainKind`:

```ts
export type TaskDomainKind =
  | "document_artifact"
  | "file_operation"
  | "code_development"
  | "gui_automation"
  | "information_retrieval"
  | "data_processing"
  | "multi_step_automation"
  | "general_qa";
```

**Classification Priority Rules** (`classifyTaskDomain(userPrompt, toolsUsed, changedPaths?)`):
1. **`multi_step_automation`**: Explicit multi-stage workflow prompt + ≥3 distinct tools used (unchanged).
2. **`gui_automation`**: `computer_use` used or explicit GUI/desktop prompt (`computer use`, `画图`, `mspaint`, `桌面操作`, `操控窗口`), **even if** the agent wrote temporary helper scripts (`tmp_*.py`, `tmp_*.cs`, `patch` on scratch files) — as long as no repo source files (`src/`, `lib/`, `app/`, `tests/`) were modified and `verify` was not requested for code.
3. **`document_artifact`** *(NEW — evaluated BEFORE `code_development`!)*:
   - Prompt explicitly asks to create/edit/export a document or media deliverable: `(?:生成|制作|撰写|编写|导出|输出|整理|做一份|做个).{0,20}(?:PPT|PPTX|幻灯片|演示文稿|Word|DOCX|PDF|Excel|XLSX|报告|商业计划书|方案|文档|简历|海报|图表|Markdown)` or English equivalents (`\b(?:create|generate|build|make|export|write)\b.{0,24}\b(?:ppt|pptx|slides?|deck|presentation|docx|word\s+doc|pdf|xlsx|spreadsheet|report|proposal)\b`), OR all concrete mutated deliverable paths are document/artifact files + task-local helper scripts (e.g., `pptwork/*.py`, `scripts/gen_*.py`, `*.pptx`, `*.docx`, `*.pdf`, `*.xlsx`) with **zero** repo source-tree edits.
   - **Critical invariant**: If the prompt ALSO asks to modify repo code (e.g., `"修复 src/documents/pptx.ts 并生成测试 PPT"`), or `changedPaths` touches repo source directories (`src/`, `lib/`, `packages/`, `tests/`, `desktop/src/`), classify as `code_development`.
4. **`code_development`**: Coding prompt keywords (`修复`, `重构`, `实现`, `单元测试`, `编译`, `构建`, `fix`, `refactor`, `implement`, `test`, `compile`, etc.) OR `verify` / `patch` / `patch_anchored` on repo source files.
5. **`file_operation`**, **`data_processing`**, **`information_retrieval`**, **`general_qa`**: Existing rules preserved.

### 4.2 Domain-Aware Verification Gate Matrix

| Task Domain | Host Project `verify` Gate (`npm test`/`build`)? | Deterministic Verification Oracle | `completed_verified` Criteria | Blocks `succeeded` When |
|---|---|---|---|---|
| `code_development` | **Yes** (scoped to relevant ecosystem & repo source paths) | `verify` / `bash` test, build, lint, typecheck (exitCode 0, stable workspace) | Fresh verification pass for all required/unresolved families | Unverified repo mutation; unresolved test/build failure; unbacked test-pass claim |
| `document_artifact` | **No** (unless user explicitly set `verificationCommand` or modified repo source code) | `verifyDeliverableArtifact()` (OOXML/PDF/image/JSON/MD/CSV structural check) + optional task-native verifier (`verify_*.py` exitCode 0) | Target deliverable exists on disk AND passes structural format validator (or task-native verifier passes) | Missing/empty/corrupt deliverable on disk; unbacked file claim; last deliverable build failed |
| `gui_automation` | **No** (even if helper scripts like `tmp_*.py`/`tmp_*.cs` were written) | Post-mutation `computer_use(capture)` / `vision_analyze` confirmation | ≥1 successful GUI action + post-action visual/state confirmation + no unresolved terminal GUI failure | 100% of GUI input dispatches failed; last GUI mutation failed without recovery |
| `file_operation` | **No** (for non-project deliverables); **Yes** if touching repo source | File existence + non-empty + format validator | Target file created/updated & exists on disk with valid format | Missing/empty/invalid file on disk; unbacked mutation claim |
| `data_processing` | **No** (unless touching repo source) | Tool execution + output artifact check (CSV/JSON validity if saved) | Tool succeeded + valid output artifact (if file output requested) | Unresolved tool failure; invalid output file |
| `information_retrieval` | **No** | Successful search/read/fetch tool evidence | ≥1 successful retrieval tool + non-empty grounded answer | All retrieval tools failed; premature stop |
| `multi_step_automation` | Conditional (only if repo source mutated) | Plan/todo completion + domain oracle for final deliverables | All plan steps & todos completed + deliverable/verification evidence | Unfinished plan steps / todos (unless honest blocked) |
| `general_qa` | **No** | N/A | Non-empty response, no premature stop | Premature stop / empty response |

### 4.3 Deterministic Format Validators for Rich Deliverables (`src/execution/verification-loop.ts`)

Upgrade `verifyDeliverableArtifact(filePath, options)` from binary-size-only to true structural validation (pure Node.js `fs` + `zlib`/ZIP Central Directory inspection — **zero external npm dependencies**):

- **OOXML (`".pptx"`, `".docx"`, `".xlsx"`)**:
  - Verify ZIP local file header magic bytes (`50 4B 03 04`).
  - Scan ZIP Central Directory entries (standard `PK\x01\x02` records at end of file) to verify:
    - `[Content_Types].xml` is present.
    - For `.pptx`: `ppt/presentation.xml` exists AND at least 1 `ppt/slides/slide*.xml` entry exists (return `slideCount` in metadata/summary).
    - For `.docx`: `word/document.xml` exists.
    - For `.xlsx`: `xl/workbook.xml` exists AND at least 1 `xl/worksheets/sheet*.xml` entry exists.
- **PDF (`".pdf"`)**:
  - Verify header starts with `%PDF-` and tail contains `%%EOF` (within last 1024 bytes), and size ≥ 100 bytes.
- **Images (`".png"`, `".jpg"`, `".jpeg"`, `".webp"`, `".svg"`)**:
  - `.png`: 8-byte PNG signature (`89 50 4E 47 0D 0A 1A 0A`).
  - `.jpg`/`.jpeg`: SOI marker (`FF D8 FF`).
  - `.webp`: `RIFF....WEBP`.
  - `.svg`: contains `<svg`.
- **JSON / Markdown / HTML / CSV / Text**: Keep existing validators.

Also expand `isNonProjectDeliverablePath(filePath)` and `requiresProjectVerificationForPaths(input)`:
- Add optional `taskDomain?: TaskDomainKind` (or `userPrompt?: string`) to `requiresProjectVerificationForPaths`.
- When `taskDomain === "document_artifact"` or `taskDomain === "gui_automation"` (and no explicit `verificationCommand` or `requireWorkspaceMutation` is set):
  - Only require project verification if `changedPaths` actually touches a **repo source/config path** (e.g., `src/`, `lib/`, `app/`, `packages/`, `tests/`, `desktop/src/`, `package.json`, `tsconfig.json`).
  - Helper scripts in task workdirs (`pptwork/`, `tmp_*`, `_tmp*`, `qling/tmp_*`) and document artifacts (`*.pptx`, `*.docx`, `*.pdf`, `*.xlsx`, `*.json` manifests inside deliverable dirs) do **NOT** trigger host `npm test` / `npm run build`!
- Remove `.html` and `.json` inside non-source / deliverable dirs from triggering `project:node:*` when task domain is `document_artifact`.

### 4.4 Fixing `unresolvedVerificationFamilies` & Timeout Poisoning

1. **`src/agent/run-efficiency.ts`**:
   - Define `NON_DETERMINISTIC_VERIFY_ERROR_CODES = new Set(["VERIFY_COMMAND_NOT_REGISTERED", "TOOL_TIMEOUT", "VERIFY_TIMEOUT", "TOOL_CANCELED", "VERIFY_UNKNOWN_OUTCOME"])`.
   - At line 917: Do **NOT** add a family to `this.unresolvedVerificationFamilies` when `observation.failureCode` is in `NON_DETERMINISTIC_VERIFY_ERROR_CODES` (timeouts/cancellations/unregistered IDs are `blocked`, not deterministic test failures).
   - At lines 1137-1158: When `passes.length > 0` and `this.unresolvedVerificationFamilies.size > 0`, return an explicit `PROGRESS_PHASE` redirect signal naming the remaining families:
     `"本次验证通过，但仍有未解决的失败验证族: ${[...this.unresolvedVerificationFamilies].join(", ")}；请重跑并修复这些检查，不能用其他命令的通过掩盖。"`
   - At line 1193 (`staleVerification`): Preserve `this.mutationPaths.get(this.activeMutationId)` instead of wiping it to `[]`, so `requiresProjectVerificationForPaths` does not degenerate to `concrete.length === 0 => true`.
   - Add `acceptDeliverableVerification(verifierId?: string)` / enhance `acceptDocumentDeliverable()` to also clear any accidental non-applicable `unresolvedVerificationFamilies` when a deliverable check passes.

2. **`src/context-compactor.ts`**:
   - In `toolResultVerdict(content)`: Check `parsed.error?.code` BEFORE returning `"fail"` for `parsed.is_error === true`. If `code` is in `["TOOL_TIMEOUT", "VERIFY_TIMEOUT", "TOOL_CANCELED", "VERIFY_COMMAND_NOT_REGISTERED"]`, return `"unknown"` (not `"fail"`).
   - Consequently, `unresolvedVerifications(buildFactLedger(messages))` will only ever block finish on **real deterministic failures**, never on timeouts or guessed command IDs.

3. **`src/agent/main-loop.ts`**:
   - Copy `inputDispatchAttempted: obs.inputDispatchAttempted` and `failureCode: obs.failureCode` into `toolEvidenceItems` (lines 1212-1232).
   - Compute `taskDomain = classifyTaskDomain(initialTaskPrompt || lastUserMsg, recentTools, progressState.activeMutationPaths)` and pass `taskDomain` to `requiresProjectVerificationForPaths(...)` at line 807.
   - In the `verification-required-v3` synthetic message (line 850), include `progressState.unresolvedVerificationFamilies` when non-empty so the model knows *exactly* why the gate is still open.
   - Record deliverable verification passes from `runWriteToolVerification` (`verifyOutcome.kind === "deliverable"` with `verifiedPaths`) into `toolEvidenceItems` as `{ tool: "verify", command: "deliverable_artifact_check", exitCode: 0, failed: false, isVerification: true, verificationVerdict: "pass", verificationKind: "deliverable" }` so `evaluateTaskResult()` awards `completed_verified` (`evidenceTier: "deterministic"`) for structurally verified documents!

### 4.5 GUI Action-Outcome Auditing & Unicode Claim Paths (`src/session/outcome-evidence.ts`)

1. **Extend `ToolExecutionEvidenceItem`**:
   - Add `inputDispatchAttempted?: boolean`, `failureCode?: string`, and `verificationKind?: "test" | "build" | "lint" | "typecheck" | "deliverable" | "general"`.
2. **Extend `ClaimAuditFinding["kind"]`**:
   - Add `"unresolved_gui_action_failure"`.
3. **GUI Failure Audit in `auditClaimsAgainstEvidence()`**:
   - Identify GUI mutation calls: `item.tool === "computer_use" && (item.actionKind === "mutate" || item.inputDispatchAttempted === true)`.
   - If `guiMutations.length > 0`:
     - If **all** GUI mutations failed (`guiMutations.every(m => m.failed && !m.blocked)`), emit `unresolved_gui_action_failure` (`"所有桌面输入操作均执行失败（0/${guiMutations.length} 成功），未产生有效界面变更。"`).
     - Else if the **last** GUI mutation failed (`lastGuiMutation.failed && !lastGuiMutation.blocked`) and was NOT followed by a successful visual/state confirmation (`computer_use` capture/verify with `verificationVerdict === "pass"` or `stateChanged === true`), emit `unresolved_gui_action_failure`.
4. **Unicode / CJK Path Extraction**:
   - Update `extractClaimedFilePaths()` and `extractPromptTargetFilePaths()` regex character class from `[A-Za-z0-9_./\\-]+` to `[\p{L}\p{N}_./\\-]+` (with `/u` flag), plus support backtick/quote-wrapped paths containing spaces (e.g., `` `出海智察AI 路演.pptx` ``).
5. **Task-Native Verification Script Recognition**:
   - In `freshVerificationEvidence()` / `evaluateTaskResult()`: recognize successful `deliverable_artifact_check` (`verificationKind === "deliverable"`) AND successful standalone verification scripts on `document_artifact` tasks (e.g., `python verify_deck.py` / `python check_*.py` with `exitCode === 0` and no subsequent file mutation) as `verification_pass:deliverable:...` when combined with on-disk target file existence.
6. **Honest Partial/Blocked Nuance**:
   - In `evaluateTaskResult()`: when `unresolved_gui_action_failure` is present and the model does NOT give an honest blocked/partial report, `completionStatus = "failed"` and `allowFinish = false` (triggers remediation nudge or pauses as `failed` instead of falsely reporting `succeeded`!).
   - When `completionStatus === "completed_unverified"` for `gui_automation` without any post-mutation visual confirmation, keep `verified = false` and `evidenceTier = "observation"`.

### 4.6 GoalController Deterministic Evidence Bridge (`src/session/goal-controller.ts`)

- Add optional `resultReport?: ResultEvaluationReport` to `GoalControllerAfterTurnInput`.
- In `SessionGoalController.afterTurn()`:
  - Even if `GoalEvaluator` (LLM judge) returns `done: true` / `decision: "candidate_complete"`, if `input.resultReport` has `!input.resultReport.allowFinish` or deterministic claim-audit failures (`missing_target_file_on_disk`, `invalid_file_format_on_disk`, `unresolved_gui_action_failure`, `unbacked_verification_claim`), **veto** the false-positive `achieved` and transition to `finishUnmet()` with the deterministic `unmetCriteria` reason!

---

## 5. Concrete File-by-File Change Plan & Ownership

Proposed Phase 2 file ownership for `judgment-lead` (zero overlap with Desktop UI leads):

| File | Planned Changes |
|---|---|
| `src/execution/verification-loop.ts` | Upgrade `verifyDeliverableArtifact()` with OOXML (`.pptx`/`.docx`/`.xlsx`), PDF, and image structural validators; return `verifiedPaths` in `WriteVerificationOutcome` (`kind: "deliverable"`); make `requiresProjectVerificationForPaths()` task-domain aware (`document_artifact` / `gui_automation` skip host project tests unless repo source paths mutated); refine `isNonProjectDeliverablePath()`. |
| `src/session/outcome-evidence.ts` | Add `"document_artifact"` to `TaskDomainKind`; fix `classifyTaskDomain()` priority; add `inputDispatchAttempted`/`failureCode`/`"deliverable"` verification kind to `ToolExecutionEvidenceItem`; add `unresolved_gui_action_failure` audit; fix CJK/Unicode & quoted path extraction; integrate deliverable verification into `completed_verified` & `evidenceTier`. |
| `src/agent/run-efficiency.ts` | Stop `TOOL_TIMEOUT`/`VERIFY_TIMEOUT`/`TOOL_CANCELED`/`VERIFY_COMMAND_NOT_REGISTERED` from poisoning `unresolvedVerificationFamilies`; emit explicit diagnostic when a passing `verify` is blocked by another unresolved family; stop `staleVerification` from wiping `mutationPaths` to `[]`; clear non-applicable families in `acceptDocumentDeliverable()`. |
| `src/context-compactor.ts` | In `toolResultVerdict()`, treat `TOOL_TIMEOUT` / `VERIFY_TIMEOUT` / `TOOL_CANCELED` / `VERIFY_COMMAND_NOT_REGISTERED` as `"unknown"` instead of `"fail"` so compaction fact ledger never poisons `unresolvedVerifications()`. |
| `src/agent/main-loop.ts` | Forward `inputDispatchAttempted` & `failureCode` to `toolEvidenceItems`; pass `taskDomain` to `requiresProjectVerificationForPaths()`; surface `unresolvedVerificationFamilies` in `verification-required-v3` prompt; record deliverable verification pass evidence in `toolEvidenceItems`. |
| `src/session/goal-controller.ts` | Add optional `resultReport?: ResultEvaluationReport` to `GoalControllerAfterTurnInput` to veto false-positive LLM-judge `achieved` when deterministic claim audits fail. |
| `tests/unit/qling-12-stability.test.mjs` | Remove duplicate test block at lines `1503-1705` (exact duplicate of lines `1224-1426`). |
| `tests/unit/result-judgment-v3.test.mjs` *(new)* | Comprehensive unit & integration regression suite covering all failure modes below. |

*(Note: `src/session/premature-stop.ts` was audited and is clean; no edits required unless edge-case testing surfaces a conflict.)*

---

## 6. Verification & Test Matrix

All new and existing tests will be verified with `npm run build` + `node --test`:

| Test ID | Failure Mode Covered | Scenario & Expected Result |
|---|---|---|
| `RJ-01` | FN-1 (PPT in Node repo) | Prompt `"生成PPT..."` in Node workspace writes `pptwork/build_ppt.py`, `pptwork/manifest.json`, `出海智察AI_路演.pptx` → `classifyTaskDomain` returns `"document_artifact"`; `requiresProjectVerificationForPaths` returns `false`; loop completes with `status: "succeeded"`, `completionStatus: "completed_verified"`, zero `verification-required-v3` nudges. |
| `RJ-02` | FN-2 (`unresolvedVerificationFamilies` deadlock) | `verify(project:node:test)` times out (`TOOL_TIMEOUT`) → does NOT poison `unresolvedVerificationFamilies` or `buildFactLedger().verifications`. Subsequent `verify(project:node:build)` pass transitions cleanly to `finalize` (`latestVerificationVerdict === "pass"`). |
| `RJ-03` | FN-2b (Real test fail + build pass diagnostic) | `verify(project:node:test)` genuinely fails (`VERIFY_FAILED`, exitCode 1) → `"test"` enters `unresolvedVerificationFamilies`. Subsequent `verify(project:node:build)` pass does NOT clear `"test"` AND returns an explicit diagnostic naming `"test"` as unresolved. |
| `RJ-04` | FN-1b (`staleVerification` path preservation) | Stale verification does NOT wipe `activeMutationPaths` to `[]`, preserving scope classification. |
| `RJ-05` | FN-3 / FP-2 (Rich deliverable structural checks) | `verifyDeliverableArtifact()` validates real minimal OOXML `.pptx`/`.docx`/`.xlsx`, valid `%PDF-...%%EOF`, valid PNG/JPEG; **rejects** 10-byte corrupt `.pptx`, ZIP missing `ppt/slides/slide1.xml`, truncated `.pdf`, and fake `.png`. |
| `RJ-06` | FP-1 (CUA 4/4 input failure trace replay) | Replay `session-1795836371283` pattern (captures succeed, 4/4 `computer_use` with `inputDispatchAttempted: true` fail, last call fails) → `auditClaimsAgainstEvidence` emits `unresolved_gui_action_failure`; `evaluateTaskResult` returns `completionStatus: "failed"`, `allowFinish: false` (never `succeeded`!). |
| `RJ-07` | FP-1b (CUA recovery + visual confirmation) | `computer_use` click fails, then retries and succeeds, followed by `capture` with `verificationVerdict: "pass"` → `completionStatus: "completed_verified"`, `allowFinish: true`. |
| `RJ-08` | Unicode/CJK claim paths | Model claims `已生成 出海智察AI_路演.pptx` when file does not exist on disk → `extractClaimedFilePaths` extracts `出海智察AI_路演.pptx` and emits `missing_target_file_on_disk`. |
| `RJ-09` | SG-5 (GoalController deterministic veto) | `GoalEvaluator` returns `done: true`, but `resultReport` has `missing_target_file_on_disk` → `SessionGoalController.afterTurn()` vetoes `achieved` and returns `status: "continue"`. |
| `RJ-10` | Regression safety | `tests/unit/qling-12-stability.test.mjs` (deduplicated), `tests/unit/outcome-evidence*.test.mjs`, `tests/unit/run-efficiency*.test.mjs`, `tests/unit/main-loop*.test.mjs`, `tests/unit/goal-controller*.test.mjs`, `tests/unit/context-compactor*.test.mjs` all pass 100%. |
