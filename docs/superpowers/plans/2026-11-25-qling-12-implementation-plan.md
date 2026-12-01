# QLING 12.0 — Implementation & Verification Plan

- **Date**: 2026-11-25
- **Spec**: `docs/superpowers/specs/2026-11-25-qling-12-stability-and-simplification-design.md`
- **Strict Execution Sequence**: `Audit -> Baseline -> Diagnose -> Repair -> Verify -> Simplify -> Regression -> Clean (Dry Run ONLY) -> Release`

---

## Phase 1: Runtime Stability, Encoding, Patch, Computer Use & Doctor Repairs (P0 -> P2)
1. **Build Reliability (`RC-07` — `scripts/clean-dist.mjs`)**
   - Remove `tsconfig.tsbuildinfo` alongside `dist/` so `npm run build` always emits fresh JavaScript artifacts.
2. **Windows Shell Encoding & Python UTF-8 (`RC-01` — `src/tools/bash.ts`)**
   - Export `decodeShellOutput(buf: Buffer, platform?: NodeJS.Platform): string`: strict `TextDecoder("utf-8", { fatal: true })` first, falling back to `TextDecoder("gb18030")` on `win32` so Chinese `cmd.exe` / PowerShell / batch errors decode cleanly without `U+FFFD` mojibake.
   - Buffer raw `Buffer` chunks up to `MAX_OUTPUT_BYTES` before decoding to avoid multi-byte UTF-8/GB18030 split-chunk corruption.
   - Inject `PYTHONIOENCODING=utf-8` and `PYTHONUTF8=1` defaults on `win32` in `buildSafeEnv`.
3. **Windows Mixed-EOL Patch Tolerance (`RC-05` — `src/tools/patch.ts`)**
   - Support files with mixed `\r\n` and `\n` line endings by falling back to dominant line ending normalization (`\r\n` vs `\n`) when `detectConsistentLineEnding` sees mixed EOLs, preserving existing consistent-EOL behavior and atomic writes.
4. **Multi-Step Continuation & Accurate Event Telemetry (`RC-02` — `src/agent/main-loop.ts`)**
   - Update `PROGRESS_PHASE` (`verify_or_finish`) synthetic prompt so multi-step tasks continue unfinished planned deliverables before running final verification, instead of prematurely stopping after the first `write`/`patch`.
   - Emit `category: undefined` (instead of misleading `"repeated_action"`) when `efficiencyStop.code === "PROGRESS_PHASE"`.
5. **Out-of-the-Box Computer Use Driver Discovery (`RC-03` — `src/computer-use/driver.ts`, `src/tools/index.ts`, `src/desktop/computer-use-service.ts`, `src/desktop/session-supervisor.ts`)**
   - Centralize `resolveDefaultCuaDriverPath(env)` in `src/computer-use/driver.ts`.
   - Use it in `createToolDispatcher` (`src/tools/index.ts`) and `DesktopComputerUseService` (`src/desktop/computer-use-service.ts`).
   - Auto-enable `QLING_FEATURES_COMPUTER_USE="true"` in `DesktopSessionSupervisor.instantiateAgent` when a real local `cua-driver.exe` binary is detected and `QLING_FEATURES_COMPUTER_USE` is not explicitly disabled (`false`/`0`/`off`).
6. **Desktop Smoke Isolation & Safe Tray Close (`RC-04` — `desktop/electron/main.cjs`)**
   - Default `INITIAL_STATE_DIR` in `--smoke` mode (when `--state-dir` is omitted) to an isolated temp directory in `os.tmpdir()` and clean it up on exit.
   - Hide main window to System Tray on window close (`×`) when `tray` is active (`!isQuitting && !SMOKE_MODE`) so active Agent runs or Missions are never killed by closing the window frame.
7. **Environment Health Reconciliation (`RC-06` — `src/doctor.ts`)**
   - Fix `buildRecommendations` so it never mutates `checks` after `summarize(checks)` and respects injected `options.env`.
   - Add `env_harmony` (provider/model mismatch + proxy env conflict check) and `computer_use` local driver check without exposing any secret values.

## Phase 2: Unit & Level 1–5 Complex Task Evaluation
1. Add `tests/unit/qling-12-stability.test.mjs` covering `RC-01` through `RC-07`.
2. Build and run `scripts/eval-qling-12-levels.mjs` exercising deterministic end-to-end `AgentLoop` + real disk/tool execution across **Level 1 (Basic)**, **Level 2 (Multi-Tool)**, **Level 3 (Complex Multi-File + GBK Error Recovery)**, **Level 4 (Long-Horizon Checkpoint/Resume + Long-Doc Verification)**, and **Level 5 (Adversarial Mixed-EOL + Prompt Injection + Non-Idempotent Safety Gate)**.

## Phase 3: Minimalist Desktop UI Refactor (100% Feature Retention)
1. Default `inspectorOpen` to `false` on fresh profile in `useDesktopWorkbench.ts` (still toggleable via `Ctrl+I` or TitleBar Inspector icon with live badge).
2. Add progressive disclosure `更多工具` in `Sidebar.tsx` for `桌面控制` and `授权与审计` (auto-open when active, `pendingApprovalCount > 0`, or `computerUseStreaming` is live) and streamline labels (`对话`, `任务`, `文件`, `设置`).
3. Polish `TitleBar.tsx`, `InspectorPane.tsx`, `App.tsx`, and `app.css` for calmer visual hierarchy and lower border noise while keeping every `data-testid` and test passing.
4. Capture Before vs After Windows 11 Electron screenshots (Dark & Light).

## Phase 4: Safe Conversation History Cleanup Dry Run (Await User Confirmation)
1. Create `scripts/clean-conversation-history.mjs` (`--dry-run` default; `--execute --confirm-delete-conversations` gated).
2. Run `--dry-run` on `C:\Users\Lenovo\.qling` and record exact file counts, byte sizes, Mission link audit, and Memory DB table counts — **do NOT delete any real data**.

## Phase 5: Full Regression, Packaging & Release Qualification Report
1. Run `npm run build`, `dep-layers --strict`, `entry-consistency`, all unit/smoke suites, Desktop typecheck/test/build, Dashboard tests, Level 1–5 benchmark, and Electron Windows `--smoke`.
2. Write comprehensive 16-deliverable report to `docs/superpowers/reviews/2026-11-25-qling-12-release-report.md`.
