# Qling v2.0 P0 Subpath SDK Implementation Plan

**Spec:** `docs/superpowers/specs/2026-12-07-sdk-subpaths-p0-design.md`  
**Branch:** `feat/sdk-subpaths-p0`

## Files to Create / Modify

1. **Create `src/channels/feishu-ws-channel.ts`**
   - `parseFeishuCardActionEvent`, `FeishuWsChannel`, and types (`FeishuCardActionPayload`, `FeishuWsClientLike`, `FeishuAdapterTransport`, `FeishuWsChannelOptions`).
2. **Create `src/sdk/{llm,metrics,mcp,mission,guard,channels}.ts`**
   - Pure re-exports of the 6 zero-native-ABI modules.
3. **Modify `scripts/dep-layers.mjs`**
   - Classify `src/sdk/*` under `"adapters"` alongside `src/sdk.ts`.
4. **Modify `package.json` & `.gitignore`**
   - Register `./llm`, `./metrics`, `./mcp`, `./mission`, `./guard`, `./channels` in `exports`.
   - Add `"validate:sdk"` and `"build:sdk"` scripts; ignore `dist-sdk/`.
5. **Create `scripts/validate-sdk-exports.mjs` & wire into `scripts/validate-packaging.mjs`**
   - Enforce zero banned native/UI/OTel imports across all subpath exports; keep minimal packaging test fixtures green.
6. **Create `scripts/build-sdk-package.mjs`**
   - Build standalone zero-ABI `@qlingzzy/qling-sdk` package in `dist-sdk/` with `axios`-only dependency.
7. **Create `tests/unit/sdk-subpaths.test.mjs` & `tests/unit/feishu-ws-channel.test.mjs`**
   - Cover runtime subpath imports, negative ABI detection, standalone `dist-sdk` build & import smoke, and `FeishuWsChannel` lifecycle/callback/transport contracts.

## Verification Gates

- `npm run build`
- `npm run build:sdk`
- `npm run validate:sdk`
- `npm run validate:packaging`
- `node scripts/dep-layers.mjs --strict`
- `npm run entry:check`
- `node --experimental-test-module-mocks --test --test-force-exit "tests/unit/**/*.test.mjs"`
- Direct Node ESM import smoke check across all 6 `dist-sdk/dist/sdk/*.js` entrypoints.
