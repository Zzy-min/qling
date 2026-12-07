# Qling v2.0 P0 Subpath SDK & Zero-ABI Isolation Design Spec

**Date:** 2026-12-07  
**Branch:** `feat/sdk-subpaths-p0` (base: `main` @ `5c384cd`, `@qlingzzy/qling` `v2.0.0`)  
**Consumer:** `qling-crossborder-insight` (`main` @ `631d12d`)

---

## 1. Goal

Expose Qling v2.0.0's reusable pure-TypeScript core capabilities (`llm`, `metrics`, `mcp`, `mission`, `guard`, `channels`) to external consumers such as `qling-crossborder-insight` with:

1. **Zero impact on Qling v2.0.0** — CLI (`bin/qling`), Desktop, Daemon, root export `"."`, `dependencies`, and `dep-layers.mjs --strict` remain completely intact.
2. **Zero runtime AND install-time native ABI contamination** — external consumers never load or compile `better-sqlite3`, `@ast-grep/napi`, `playwright`, `electron`, `node-pty`, `react`, or `@opentelemetry/*`.

---

## 2. Architecture Decisions

### 2.1 Six Pure-TS ESM Subpath Exports (`src/sdk/*.ts`)

Add 6 thin adapter-layer entrypoints under `src/sdk/` (classified as `"adapters"` in `scripts/dep-layers.mjs`), registered in `package.json` `exports`:

| Subpath | Source Modules | Transitive External Deps |
| :--- | :--- | :--- |
| `./llm` | `src/providers/{llm-client,resolve-llm,presets}.ts` | `axios` |
| `./metrics` | `src/metrics/task-cost-ledger.ts` | none |
| `./mcp` | `src/mcp/{registry,store,presets,types}.ts` | Node built-ins only |
| `./mission` | `src/mission/{manager,types}.ts`, `src/execution/ag-ui-protocol.ts` | `axios` |
| `./guard` | `src/guard/kill-switch.ts` | none |
| `./channels` | `src/channels/{feishu-channel,feishu-ws-channel,types}.ts` | `axios` |

### 2.2 `FeishuWsChannel` (`src/channels/feishu-ws-channel.ts`)

- Implements `Channel` (`domain` layer) for local/seed-seller Feishu approval without a public HTTPS callback domain.
- Loads `@larksuiteoapi/node-sdk` lazily via an indirect dynamic `import()` specifier (`const sdkModuleName = "@larksuiteoapi/node-sdk"`), so Qling's `package.json` `dependencies` stays untouched and `tsc` requires no extra type packages.
- Supports `wsClientFactory` injection for deterministic unit testing and exposes `asAdapterTransport()` returning `{ send, update }` directly compatible with `qling-crossborder-insight/server/im/adapters.mjs`.

### 2.3 Static ABI Gate + Standalone Zero-ABI SDK Artifact (`dist-sdk/`)

- **`scripts/validate-sdk-exports.mjs`**: Recursively traverses every compiled JS file reachable from non-root `exports` subpaths (`./llm`, `./metrics`, `./mcp`, `./mission`, `./guard`, `./channels`), verifies `.js` and `.d.ts` existence, and fails if any banned native/UI/OTel package is reachable. Wired into `scripts/validate-packaging.mjs` whenever `exports` declares subpaths beyond `"."` and `"./package.json"`.
- **`scripts/build-sdk-package.mjs`**: Copies ONLY the validated transitive closure from `dist/` into gitignored `dist-sdk/dist/` and generates `dist-sdk/package.json` (`@qlingzzy/qling-sdk`) with ONLY the external packages actually imported by the closure (`{ "axios": "^1.19.0" }`). This eliminates install-time compilation of `better-sqlite3` / `@ast-grep/napi` / `playwright` when consumed by `qling-crossborder-insight`.

---

## 3. Non-Goals

- No physical monorepo merge.
- No changes to root `package.json` `dependencies`, `bin`, or `"."` export.
- No modifications to `qling-crossborder-insight` runtime wiring (deferred to P1).
