# SWE-bench Sandbox, Guard, and Runner Hardening Spec

## Context
During the containerized `SWE-bench_Verified` 50-task run (`E:\qling-benchmarks\runs\grok47-verified-50-container\`), forensic analysis of `telemetry.jsonl` and runtime code uncovered four root causes that broke `bash` tool execution and delayed auth-expiry detection:

1. **Unreachable Windows `docker.exe` hijacked `resolveSandboxDriver("auto")`**:
   - `detectOsContainerRuntime()` (`src/guard/mxc-sandbox-adapter.ts`) only checked `existsSync("docker.exe")` on `PATH`.
   - When Windows Docker Desktop's CLI stub exists on `PATH` without a running daemon (while the real Docker daemon runs inside WSL2), `resolveSandboxDriver("auto")` selected `docker-microvm` and wrapped every host `bash` call in `docker.exe run ...`, failing immediately with `BASH_EXIT_NON_ZERO`.
2. **Headless `qling run --json` hit `[Approval Denied]` on complex/destructive `bash` commands**:
   - `SpeculativeClassifier` (`src/pipeline/hooks.ts`) returns `label: "ask"` for complex shell syntax or destructive commands even when `QLING_GUARD_PERMISSIONS_DEFAULT="allow"`.
   - `HookManager` only auto-approved `"ask"` when `this.turboMode` was enabled, and did not read `QLING_TURBO_MODE` from `process.env`.
3. **Chinese auth-expiry error bypassed `AUTH_ERROR_RE` fail-fast**:
   - Expired `grok-account` sessions produced `"当前提供商缺少可用连接；请在交互式终端运行 qling setup，并检查显式 --provider/--endpoint 参数。"`, which did not match `AUTH_ERROR_RE`, causing 30 tasks to burn retries instead of exiting immediately with code 3.
4. **Dirty task worktrees & semantic embedding overhead**:
   - Re-running tasks on previously modified repositories could leak prior partial edits unless `git reset --hard HEAD && git clean -fd` is run before each non-resumed task.
   - Headless benchmark child processes also triggered unnecessary remote semantic embedding calls unless `QLING_FEATURES_SEMANTIC_MEMORY="false"` is set.

## Behavioral Contracts
1. `detectOsContainerRuntime()` must probe `docker info --format {{.ServerVersion}}` (1500 ms timeout, cached per binary path for 30 s, bypassable only via `QLING_DOCKER_DAEMON_PROBE=skip`) before reporting a `docker` binary as `available: true`. `detectMxcRuntime()` (`wxc-exec`/`mxc`) remains unchanged.
2. `HookManager` constructor initializes `this.turboMode` from `process.env.QLING_TURBO_MODE` (`1|true|yes|on`). `planMode`, permission `deny`, and `classification.label === "dangerous"` remain strictly enforced.
3. `swebench-runner.ts` exports `AUTH_ERROR_RE` (matching `缺少可用连接`, `qling setup`, `qling login`, `needs_login`, `401`, `403`, `重新授权`, `QLING_API_KEY_MISSING`), `buildSweBenchChildEnv()`, and `resetRepoWorktree()`, and uses `buildSweBenchChildEnv()` in `defaultQlingSweExecutor`.
4. `benchmarks/swebench/run_qling_swebench.mjs` imports `AUTH_ERROR_RE` and `resetRepoWorktree` from `dist/eval/swebench-runner.js` and resets each non-resumed task's repository before execution.
