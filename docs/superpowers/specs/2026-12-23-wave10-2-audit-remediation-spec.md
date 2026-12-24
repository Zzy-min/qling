# Wave 10.2 — Audit Remediation (Spec)

**Date**: 2026-12-23  
**Source**: `qling_cf7b9ad.html`

## Scope
Remediate all confirmed P0 and high-ROI P1 issues plus the pre-existing `context-compactor.test.mjs:102` regression, with no push/publish and without touching unrelated pre-existing MCP edits.

1. **P0 Security (`src/tools/vision-analyze.ts`)**: Enforce `http:`/`https:` protocol allowlist and `checkUrlFetchPolicy` on `args.image_url`, and require `canSendCredentialToEndpoint` before sending `active.apiKey` to a fallback endpoint.
2. **P0 Desktop & CLI Regressions**:
   - `desktop/electron/main.cjs`: Replace removed `desktop-sidebar` smoke probe with `thread-switcher-pill`.
   - `desktop/src/App.tsx`: Persist non-slot `settingsSection` state so switching from `approvals`/`computerUse` to `permissions`/`mcp` never bounces back to `models`.
   - `desktop/src/styles/app.css`: Remove duplicate `.btn-high-risk-confirm` override, set `.center-pane.is-floating` `overflow: visible` (+ top rounding on `.floating-chat-bar`), and bound `.model-picker-popover` width to viewport.
   - `src/commands/model.ts`: Call `deactivateActiveConnection(stateDir)` when switching to a non-managed provider via CLI `/model`.
   - `src/context-compactor.ts`: Fix double-parsed `callPathArgument(parseCallArgs(tc))` bug so unmodified files are properly skeletonized.
3. **P1 Wave 9 & Perf Hardening**:
   - Wire `QLING_LLM_FALLBACK_MODEL` into `resolveModelRetryPolicy` and `QLING_LLM_FAST_MODEL` into `resolveTemporalTierSelection`.
   - Fix `sanitizeMessagesForModelHandoff` (handle `endpointChanged`, prune orphaned `role: "tool"` messages) and call `reconfigure()` before mutating `host.messages` (rolling back `host.config`/`llmSources` on throw).
   - Fix `inferModelTier("o3-mini")` ordering and `resolveModelCapabilities` reasoning/tools flags.
   - Clean `QLING_LLM_API_KEY_ENDPOINT` and `process.env` in `persistProviderEnvFile`; clear stale `loadedConfig.llm.api_key` on provider change with blank key in `settings-controller.ts`.
   - Make `WAL.truncateBeforeCheckpoint()` atomic (`temp + rename`) and remove unused `memory_cards_fts` write amplification in `memory-card-index.ts`.
