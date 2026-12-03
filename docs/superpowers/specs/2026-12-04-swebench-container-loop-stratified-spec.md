# Container-Backed SWE-bench Test Loop & Stratified 100-Task Spec

Date: 2026-12-04

## Goals

1. Give Qling a **live Docker container test-feedback loop** during SWE-bench inference without modifying Qling's core workspace tools (`bash`/`edit`/`read`).
2. Provide a deterministic **random stratified sampler** (`seed=42`) covering 50 SWE-bench Verified tasks (stratified by `repo`) and 50 SWE-bench Multilingual tasks (stratified by `language` and `repo`).

## Architecture

### 1. Container Lifecycle & Non-Destructive Sync Bridge (`src/eval/swebench-container.ts`)
- `resolveSweBenchDockerImage(instanceId)` maps `owner__repo-id` -> `docker.io/swebench/sweb.eval.x86_64.<owner>_1776_<repo>-<id>:latest`.
- `sanitizeContainerName(instanceId)` creates deterministic container names `qling-swe-<sanitized-id>`.
- `runDockerCommand(args, opts)` executes `wsl.exe -d Ubuntu -- docker ...` on Windows and `docker ...` on POSIX.
- `startSweBenchContainer(instanceId)` pulls the official image, removes any stale container with the same name, and starts `sleep 7200` detached.
- `syncAndExecInContainer({ containerName, repoDir, command, timeoutMs })`:
  - Preserves prebuilt `/testbed` build artifacts (Cython extensions, Maven/Gradle caches, Cargo target, Go modules) by resetting only tracked/untracked git diff in `/testbed` (`git checkout -- . && git clean -fd`) and applying `git diff --no-color HEAD` from `repoDir` via `git apply --whitespace=nowarn -`.
  - Sources `/opt/miniconda3/etc/profile.d/conda.sh` and activates `testbed` when available, then executes `<command>` with `set -o pipefail`.
- `stopSweBenchContainer(containerName, { removeImage })` removes the container in `finally` and optionally removes its image.

### 2. CLI Bridge (`benchmarks/swebench/container_test_exec.mjs`)
- Invoked by Qling inside its `bash` tool:
  `node "<path>/container_test_exec.mjs" --container <name> --repo "<repoDir>" -- "<test command>"`

### 3. Runner & Batch Integration (`src/eval/swebench-runner.ts`, `benchmarks/swebench/run_qling_swebench.mjs`)
- `runSweBenchInstance(..., { containerMode })` starts/stops the instance container automatically and injects the exact `container_test_exec.mjs` command into `buildSweBenchPrompt()`.
- Auth-expiry fail-fast: stops retrying and halts the batch with exit code 3 on `needs_login` / `401` / `403` / `QLING_API_KEY_MISSING`, preserving all completed predictions for `--resume`.
- `--prune-images-every N` cleans only `swebench/sweb.eval.*` images periodically so `/mnt/e-ext4` stays within disk limits without touching `happysixd/osworld-docker:latest`.

### 4. Random Stratified Sampler (`benchmarks/swebench/prepare_stratified_swebench.py`)
- Proportional allocation across strata (`repo` for Verified; `language` + round-robin `repo` for Multilingual) with `random.Random(seed)`.
- Uses shared bare-mirror git cache under `/mnt/e/qling-benchmarks/repo-cache/` and supports `--skip-clone` for fast manifest generation.
