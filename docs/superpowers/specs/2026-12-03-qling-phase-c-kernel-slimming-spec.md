# Phase C: Core Monolith Slimming & Semantic Version Alignment — Spec

**Date**: 2026-12-03  
**Base Commit**: `b152292` (branch `main`)  
**Scope**: Structural decomposition of the three remaining core monoliths and semantic version alignment to `2.0.0` without breaking any public exports, layer boundaries, or runtime invariants.

## 1. Objectives

1. **Kernel Monolith Slimming (`< 800` lines per entrypoint)**:
   - `src/agent/main-loop.ts` (1,849 lines → `< 800` lines)
   - `src/agent-loop.ts` (2,513 lines → `< 800` lines)
   - `src/tui/streaming-tui.ts` (3,943 lines → `< 800` lines)
2. **Zero API Breakage & Architectural Layer Compliance**:
   - Every previously exported symbol, type, class, and method signature remains 100% intact (either directly defined or re-exported from the original file).
   - Extracted modules for `main-loop.ts` and `agent-loop.ts` live under `src/agent/` (`agent-runtime`, rank `3`).
   - Extracted modules for `streaming-tui.ts` live under `src/tui/` (`presentation`, rank `5`).
   - `node scripts/dep-layers.mjs --strict` MUST continue to report `forbidden reverse edges: 0`.
3. **Preserve Phase A/B Runtime & Security Invariants**:
   - `KillSwitchController` check BEFORE auto-compaction in `executeRunInternal` and `configureCompactorSummarizer`.
   - `TaskCostLedger` + `DurableEventLog` + `ExecutionEventBus` + `RunTraceStore` wiring in `chat()` / `executeRunInternal()`.
   - Out-of-process `node --permission` MCP sandbox, WXC/MXC/container sandbox fallback, and Anti-ClawJacked WebSocket/Dashboard security remain untouched.
4. **Semantic Version Alignment (`2.0.0`)**:
   - Bump `package.json`, `desktop/package.json`, and `desktop/src/state/useDesktopWorkbench.ts` fallback version to `2.0.0`.
   - Add `## v2.0.0 (2026-12-03)` section to `CHANGELOG.md`.
   - Keep `packaging/scoop/qling.json` and `packaging/winget/*` at the actually published `1.5.0` artifact so `node scripts/validate-packaging.mjs` passes cleanly in source mode (`source 2.0.0 >= published 1.5.0`) without fabricating unreleased release hashes.

## 2. Decomposition Design

### 2.1 `src/agent/main-loop.ts`
Extract cohesive helpers into `src/agent/`:
- `src/agent/loop-telemetry.ts`: `TurnTelemetry`, `TokenCounters`, `isEmptyAssistantTurn`, `applyProviderUsage`, `logTurnTelemetry`, `toolMessageIsError`, `distillSuccessfulBashPractices`.
- `src/agent/loop-checkpoint.ts`: `canWriteMidTurnCheckpoint`, `resolveCheckpointMinIntervalMs`, `createThrottledSessionCheckpoint`, `saveCheckpointSafely`, `resolveStopHookGate`.
- `src/agent/loop-tool-batch.ts`: Parallel/sequential tool-call batch execution, tool hook/event emission, result persistence, reflection/verification triggers, and error accounting.
- `src/agent/loop-stop-gates.ts`: Empty-turn handling, stall/budget/circuit-breaker checks, verification & premature-stop recovery gates, and completion-evidence checks.

### 2.2 `src/agent-loop.ts`
Extract cohesive subsystems into `src/agent/` using typed host/ops interfaces (non-mutating):
- `src/agent/bootstrap-initializer.ts`: `initAgentRuntime`, `inheritSubagentMcpTools`, `connectConfiguredMcpServers`, `performAgentShutdown`, `captureUserCorrectionIfAny`.
- `src/agent/session-snapshot-manager.ts`: `rewindTurnsForHost`, `forkSessionForHost`, `checkpointSessionForHost`, `saveSessionForHost`, `captureSessionSnapshotForHost`, `hydrateSessionSnapshotForHost`, `ensureSessionLeaseForHost`, `acquireSessionLeaseForHost`, `assertSessionSwitchSafeForHost`, `prepareSessionSwitchForHost`, `ensureSessionActorForHost`.
- `src/agent/provider-session-controller.ts`: `resolveSessionApiKey`, `LlmSessionPatch`, `validateLlmSessionPatchForHost`, `applyLlmSessionForHost`, `buildSystemPromptForHost`, `chatForHost` (preserving `killSwitch.isActive()`, `TaskCostLedger`, `DurableEventLog`), `isCostBudgetExhaustedForHost`, `noteModelRetryForHost`, `emitModelRetryExecutionForHost`, `maybeDumpInspectForHost`, `resolveLlmRequestTimeoutForHost`.
- `src/agent/background-learning.ts`: `linkSessionGraph`, `checkAutoDream`, `cancelBackgroundSkillReview`, `maybeTriggerBackgroundSkillReview`, `scheduleBackgroundSkillReview`.
- `src/agent/agent-compaction.ts`: `createRefreshedCompactor`, `compactSessionNow`, `configureCompactorSummarizer` (preserving `killSwitch.isActive()` guard).
- `src/agent/run-executor.ts`: `executeAgentRunInternal` (preserving `killSwitch.isActive()` check BEFORE auto-compaction returning `{ status: "paused", text: "[KILL_SWITCH_ACTIVE]..." }`).

### 2.3 `src/tui/streaming-tui.ts`
Extract cohesive UI controllers into `src/tui/`:
- `src/tui/tui-host.ts`: shared `StreamUIHost` interface, `AgentEvent`, `DraftDisplaySource`, `TuiOverlayState`, ANSI styles `S`/`DIM`/`BOLD`, `sanitizeStreamingText`.
- `src/tui/tui-input-frame.ts`: input frame geometry, wrapping, compact draft chip formatting, cursor sync, slash completion hints & filtering, `showPrompt`, `clearViewport`.
- `src/tui/tui-key-dispatcher.ts`: `setupInput`, `dispatchKey`, `queueFullscreenWheel`, all keyboard/edit/paste/history handlers.
- `src/tui/tui-overlay-manager.ts`: `showSessionPicker`, `showOptionPicker`, `requestToolApproval`, `requestPlanApproval`, overlay navigation/mouse/confirm/close, turn browser & viewport navigation.
- `src/tui/tui-output-renderer.ts`: progress spinner, recovery card, tool header/output, markdown/thinking streaming, `appendAssistantDelta`/`completeAssistantStream`, `replaySessionMessages`, `appendFinal`/`appendOutput`/`appendSlashLine`/`appendNotice`/`appendUserInput`.

### 2.4 Phase B Security Hotfixes Included
- `src/daemon-security.ts` & `src/daemon.ts`: `POST /auth/challenge` issues unsigned `{ nonce, expiresAt }` only; `GatewayChallengeStore` enforces single-use nonce consumption with expiry/eviction to prevent 60s replay and unauthenticated signature leakage.
- `src/mcp/code-execution-bridge.ts`: `WORKER_BOOTSTRAP` blocks `NETWORK_MODULES` (`http`, `https`, `http2`, `net`, `tls`, `dgram`, `dns`), `Module._load`, `process.getBuiltinModule` network modules, and freezes `fetch`/`WebSocket`/`EventSource` on `globalThis`.

## 3. Verification Criteria

- Line counts: `src/agent-loop.ts < 800`, `src/agent/main-loop.ts < 800`, `src/tui/streaming-tui.ts < 800`.
- `tests/unit/phase-c-kernel-slimming.test.mjs` passes.
- `node scripts/dep-layers.mjs --strict` reports `forbidden reverse edges: 0`.
- `node scripts/validate-packaging.mjs` passes in source mode (`source 2.0.0; published installer 1.5.0`).
- `npm run build`, `npm run ci:check`, Desktop (`typecheck`, `test`, `build`), and GitHub Actions CI (`build-and-test`, `windows-unit`) all pass.
