# Phase C: Core Monolith Slimming & Semantic Version Alignment — Plan

**Date**: 2026-12-03  
**Spec**: [2026-12-03-qling-phase-c-kernel-slimming-spec.md](file:///D:/Projects/Active/AI/qling/docs/superpowers/specs/2026-12-03-qling-phase-c-kernel-slimming-spec.md)

## Execution Steps

1. **Step 1 — Spec & Plan**: Author spec and plan under `docs/superpowers/specs/` and `docs/superpowers/plans/`.
2. **Step 2 — Slim `src/agent/main-loop.ts`**:
   - Extract `loop-telemetry.ts`, `loop-checkpoint.ts`, `loop-tool-batch.ts`, `loop-stop-gates.ts` in `src/agent/`.
   - Re-export all public symbols from `src/agent/main-loop.ts` and keep `< 800` lines.
   - Verify with `npm run build` and loop unit tests.
3. **Step 3 — Slim `src/agent-loop.ts`**:
   - Extract `agent-init.ts`, `agent-session-ops.ts`, `agent-compaction.ts`, `agent-llm-chat.ts` in `src/agent/`.
   - Keep `AgentLoop` public API & exports intact and `< 800` lines.
   - Verify with `npm run build`, `agent-loop` / `v161` / `phase-ab` tests, and `dep-layers.mjs --strict`.
4. **Step 4 — Slim `src/tui/streaming-tui.ts`**:
   - Extract `tui-input-frame.ts`, `tui-key-dispatcher.ts`, `tui-overlay-manager.ts`, `tui-output-renderer.ts` (and `tui-host.ts` if needed) in `src/tui/`.
   - Keep `StreamUI` public API & exports intact and `< 800` lines.
   - Verify with `npm run build`, `*tui*` tests, and `dep-layers.mjs --strict`.
5. **Step 5 — Semantic Version & Changelog Alignment**:
   - Bump `package.json`, `desktop/package.json`, and `desktop/src/state/useDesktopWorkbench.ts` fallback to `2.0.0`.
   - Prepend `## v2.0.0 (2026-12-03)` to `CHANGELOG.md`.
   - Verify `node scripts/validate-packaging.mjs`.
6. **Step 6 — Structural Guard Test**:
   - Add `tests/unit/phase-c-kernel-slimming.test.mjs` enforcing `< 800` line ceilings, extracted modules, public exports, and `2.0.0` version alignment.
7. **Step 7 — Full Verification Gate**:
   - `npm run build`, `phase-c` + `phase-ab` unit tests, `dep-layers.mjs --strict`, `validate-packaging.mjs`, `npm run ci:check`, Desktop `typecheck`/`test`/`build`, `git diff --check`.
8. **Step 8 — Commit, Push & CI Verification**:
   - Commit to `main`, push to `origin/main`, and verify GitHub Actions CI (`build-and-test` & `windows-unit`) succeeds.
