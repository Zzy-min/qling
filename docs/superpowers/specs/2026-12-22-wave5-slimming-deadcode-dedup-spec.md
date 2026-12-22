# Wave 5 Spec: Zero-Bloat Deduplication, Security Helper Unification & Dead CSS Pruning

Date: 2026-12-22
Baseline: `8adc99b` (after Waves 1–4)

## Goal

Eliminate verified security-critical duplicate helpers and dead Desktop CSS rules with **zero new micro-files**, **zero removed user-facing features or public SDK exports**, and **strictly net-negative LOC**.

## Scope

### 1. Security & Core Helper Consolidation (Into Existing Canonical Modules)
- `createPinnedLookup` (5 copies → 1 canonical in `src/utils/ssrf-guard.ts`): delete copies in `src/channels/a2a-client.ts`, `src/channels/webhook-base.ts`, `src/guard/egress-proxy.ts`, `src/mcp/http-transport.ts`.
- `isRealPathInsideRoot` (2 copies → 1 canonical in `src/desktop/workspace-service.ts`): delete copy in `src/desktop/document-preview-service.ts`.
- Report sanitization (`safeText`, `redactQueryLikeSecrets`, `sanitizeEndpoint`/`sanitizeMcpUrl`): canonicalize in `src/config-report.ts` (with `authorization=` regex superset from `mcp-report.ts`); reuse in `src/mcp-report.ts` and `src/local-status-report.ts`.
- `jaccardTokens` (2 copies → 1 canonical exported from `src/memory/memory-card-index.ts`): reuse in `src/memory.ts`.
- `parseDriverPayload` (`src/computer-use/controller.ts` → reused in `src/desktop/computer-use-service.ts`).
- `isTrustAllWorkspacesEnv` (`src/config.ts` → reuse `isTrustAllWorkspaces` from `src/utils/workspace-trust.ts`).
- `rgb` (`src/tui/markdown.ts` → reuse `hexToRgbChannels` from `src/tui/theme.ts`).
- `writeStorage` (`desktop/src/components/Sidebar.tsx` → reuse `writeStored` from `desktop/src/state/stored-preferences.ts`).

### 2. Dead CSS Pruning (`desktop/src/styles/`)
- Remove verified unreferenced pre-Codex CSS rules from `app.css`, `codex-sidebar.css`, and `document-viewer.css` (explicitly preserving dynamic `doc-ast-h1..h4`).

## Invariants
- `node scripts/dep-layers.mjs --strict --strict-cycles`: `0` forbidden reverse edges, `0` SCC cycles.
- `npm run desktop:build`, `npm run desktop:test`, monolith guard (`< 800` lines), and all targeted backend unit tests pass 100%.
