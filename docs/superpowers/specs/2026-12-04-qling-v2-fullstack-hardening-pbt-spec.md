# Qling v2.0.0 Full-Stack Hardening, Batch 1–4 Optimization & Property-Based Testing Spec

Date: 2026-12-04

## Overview

Implements all 4 engineering batches from the Qling v2.0.0 full-stack audit & invariant verification report on top of baseline `de31103`:

1. **Batch 1 — Security, Sandbox, EE Persistence & Packaging**:
   - **I3**: RFC 9110 Loopback `Host` header validation (`isAllowedLoopbackHostHeader`) and untrusted proxy header blocking (`hasUntrustedProxyHeaders`) in `src/daemon-security.ts` & `src/daemon.ts`.
   - Default sandbox mode upgraded to `"auto"` probing `mxc` -> `docker-microvm` -> `soft-path` fallback in `src/guard/sandbox-driver.ts`.
   - **I7**: `TeamBudgetEnforcer` `NaN`/negative immunity + zero-dependency atomic disk persistence across `ee/src/budget/team-budget-proxy.ts`, `ee/src/audit/audit-archive.ts`, and `ee/src/policy/supply-chain-policy.ts`.
   - Cross-platform macOS DMG & Linux AppImage targets in `desktop/electron-builder.json` and `.github/workflows/release-v2-desktop-cli.yml`.

2. **Batch 2 — Prompt Caching, Plan Mode Gate & Managed Git Worktrees**:
   - **I6**: `isGeminiModel` guard enforced before `enableCacheControl` in `src/providers/llm-client.ts`.
   - Standalone compaction cache-key isolation in `src/agent/agent-compaction.ts`.
   - **I2**: `isBashCommandReadOnly` and `checkPlanModeToolGate` in `src/agent/tool-masking.ts`, wired through `src/agent/loop-tool-batch.ts` and `src/agent/tool-orchestrator.ts` while preserving static tool schemas.
   - **I4 & I5**: Managed Git Worktree backend (`src/desktop/worktree-service.ts`) + RPCs (`worktree.list`, `worktree.create`, `worktree.remove`, `workspace.applyHunk`) in `src/desktop/protocol.ts` & `src/desktop/session-supervisor.ts`, preventing `..` / `.lock` traversal, dangling symlink bypasses, and active-session subdirectory removal.

3. **Batch 3 — Desktop Validation UI, i18n, Onboarding & TUI Vim**:
   - **I8**: `parseDiffHunks` & `buildSingleHunkPatch` (`desktop/src/lib/diff.ts`) with trailing-newline & `..` path traversal hardening, `applyWorkspaceGitHunk` (`src/desktop/workspace-service.ts`), and per-hunk Stage/Revert buttons in `InspectorPane.tsx`.
   - Composer Cost & Prompt Cache HUD (`Composer.tsx`, `ChatWorkbench.tsx`, `App.tsx`) and `.msg-row` CSS `content-visibility: auto` virtualization (`desktop/src/styles/app.css`).
   - TUI optional Vim state machine (`src/tui/vim-mode.ts` + `QLING_TUI_VIM=1` in `src/tui/tui-key-dispatcher.ts`).
   - Desktop ZH/EN i18n (`desktop/src/lib/i18n.ts`), `useWorktreeManager` / `useWorkbenchPreferences` hooks, 3-step `OnboardingWizard.tsx`, and Worktree management in `Sidebar.tsx`.

4. **Batch 4 — Dead-Code Cleanup, Tarjan SCC & Property-Based Testing**:
   - Remove dead `counter/` directory.
   - **I1**: Add Tarjan SCC cycle detection (`findDependencyCycles`, `--check-cycles`, `--strict-cycles`) to `scripts/dep-layers.mjs`.
   - Add deterministic `mulberry32` property-based test suite (`tests/unit/property-fixed-bugs.test.mjs`, 2,000+ random/adversarial samples) + `desktop/src/lib/diff.test.ts`.
