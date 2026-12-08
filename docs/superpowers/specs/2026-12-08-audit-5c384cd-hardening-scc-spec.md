# Qling v2.0.0 (5c384cd) Audit Remediation & SCC Decoupling Spec

## Context
The re-audit of commit `5c384cd` (`qling_v2_0_0_5c384cd.html`) identified 3 newly introduced boundary issues and 4 carryover issues from `2647390`:
1. **P0 Scoring Distortion**: `benchmarks/swebench/run_qling_swebench.mjs` marked `resolved: res.telemetry.ok && res.telemetry.patchBytes > 0`, conflating non-empty patch generation with official SWE-bench test pass rates.
2. **P1 Security (`QLING_TURBO_MODE`)**: `HookManager` activated `turboMode` solely from `process.env.QLING_TURBO_MODE`, allowing an ambient `.env` variable to silently weaken interactive sessions.
3. **P1 Logic (`mxc-sandbox-adapter.ts` & `swebench-runner.ts`)**: `dockerDaemonProbeCache` keyed only on `binaryPath` (ignoring `DOCKER_HOST` and `DOCKER_CONTEXT`), and `AUTH_ERROR_RE` was only tested on the truncated 240-char `errorSummary`.
4. **P0 Carryover (`tool-masking.ts`)**: Plan-mode read-only gate still allowed `env` (e.g., `env rm -rf /`), `git branch new`, `git tag v1`, `git diff --output=...`, `browser_act`, and mutating `url_fetch`.
5. **P0 Carryover (`worktree-service.ts`)**: Managed Git worktrees were created inside `<repoRoot>/.qling-worktrees/`, polluting the main repository working tree and file indexes.
6. **P1 Architecture (4 Tarjan SCCs)**: `node scripts/dep-layers.mjs --strict-cycles` failed due to 4 strongly connected components (`guard` 2 files, `providers` 3 files, `desktop` 2 files, `agent-loop` 16 files).

## Contracts
1. `BenchmarkScoreboard` separates `patchGeneratedTasks` / `verifiedTasks` from `resolvedTasks` (`evaluationStatus !== "pending_official_eval"`), and `run_qling_swebench.mjs` only marks `resolved: true` when `--official-report` provides official `resolved_ids`.
2. `HookManager` requires both `QLING_TURBO_MODE` and explicit `QLING_HEADLESS_RUN` (`1|true|yes|on`) to enable env-driven `turboMode`.
3. `dockerDaemonProbeCache` keys on `${binaryPath}\0${DOCKER_HOST}\0${DOCKER_CONTEXT}`, and `parseHeadlessRunOutput` matches `AUTH_ERROR_RE` against the full untruncated error text before truncating `errorSummary` to 240 chars.
4. `isBashCommandReadOnly` rejects `env`, `git ... --output/-o`, and mutating/positional `git branch` / `git tag` invocations; `checkPlanModeToolGate` blocks `browser_act`, `bg_kill`, `bg_reconcile`, `subtask`, `use_tool`, and non-GET/HEAD `url_fetch`.
5. `resolveManagedWorktreesRoot(repoRoot)` places managed worktrees in a sibling directory `.<repoName>-worktrees` outside `repoRoot`.
6. Extracting pure type/factory/env modules breaks all 4 SCCs so `node scripts/dep-layers.mjs --strict --strict-cycles` exits `0` with `0` cycles and `0` forbidden reverse edges.
