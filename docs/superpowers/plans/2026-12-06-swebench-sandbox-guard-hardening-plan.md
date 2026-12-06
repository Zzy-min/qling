# SWE-bench Sandbox, Guard, and Runner Hardening Plan

## File Changes
1. `src/guard/mxc-sandbox-adapter.ts`
   - Import `execFileSync` from `"node:child_process"`.
   - Add 30 s per-binary `dockerDaemonProbeCache`, `clearDockerDaemonProbeCache()`, and `isDockerDaemonReachable()`.
   - Probe Docker daemon reachability in `detectOsContainerRuntime()` when `c.backend === "docker"`.
2. `src/pipeline/hooks.ts`
   - Initialize `this.turboMode` in `HookManager` constructor from `process.env.QLING_TURBO_MODE`.
3. `src/eval/swebench-runner.ts`
   - Export `AUTH_ERROR_RE` with Chinese auth-expiry patterns (`缺少可用连接|qling setup|qling login`).
   - Export `buildSweBenchChildEnv(baseEnv, deadlineMs)` setting `QLING_SANDBOX_DRIVER="soft-path"`, `QLING_GUARD_PERMISSIONS_DEFAULT="allow"`, `QLING_PERMISSIONS_MODE="allow"`, `QLING_TURBO_MODE="true"`, `QLING_TRUST_ALL_WORKSPACES="true"`, `QLING_FEATURES_SEMANTIC_MEMORY="false"`, and `QLING_RUN_DEADLINE_MS`.
   - Export `resetRepoWorktree(repoDir)` to run `git reset --hard HEAD` and `git clean -fd` when `.git` exists.
4. `benchmarks/swebench/run_qling_swebench.mjs`
   - Import `AUTH_ERROR_RE` and `resetRepoWorktree` from `../../dist/eval/swebench-runner.js`.
   - Call `await resetRepoWorktree(task.repo_dir)` before `runSweBenchInstance`.
5. `tests/unit/swebench-container-loop.test.mjs`
   - Add unit tests for Chinese auth-expiry fail-fast, `buildSweBenchChildEnv`, unreachable Docker stub fallback, and `HookManager` `QLING_TURBO_MODE="true"` vs dangerous/planMode enforcement.

## Verification
```powershell
Set-Location D:\Projects\Active\AI\qling
$env:NODE_OPTIONS='--max-old-space-size=4096'
npm run build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node --test tests/unit/swebench-container-loop.test.mjs tests/unit/phase-ab-wiring-security.test.mjs tests/unit/temporal-routing-sandbox.test.mjs tests/unit/v20-phase2-protocol-channels.test.mjs tests/unit/property-fixed-bugs.test.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node scripts/dep-layers.mjs --strict; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
```
