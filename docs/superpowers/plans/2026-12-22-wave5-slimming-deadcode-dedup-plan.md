# Wave 5 Plan: Zero-Bloat Deduplication, Security Helper Unification & Dead CSS Pruning

Date: 2026-12-22
Spec: `docs/superpowers/specs/2026-12-22-wave5-slimming-deadcode-dedup-spec.md`

## Steps

1. Deduplicate `createPinnedLookup` across `a2a-client.ts`, `webhook-base.ts`, `egress-proxy.ts`, and `http-transport.ts`.
2. Export and reuse `isRealPathInsideRoot`, `safeText`/`sanitizeEndpoint` (with `authorization=` superset), `jaccardTokens`, `parseDriverPayload`, `isTrustAllWorkspaces`, `hexToRgbChannels`, and `writeStored`.
3. Inspect and remove verified dead CSS rule blocks in `desktop/src/styles/app.css`, `codex-sidebar.css`, and `document-viewer.css` (keeping dynamic `doc-ast-h1..h4`).
4. Run `npm run desktop:build`, `node scripts/dep-layers.mjs --strict --strict-cycles`, `npm run desktop:test`, targeted backend tests, monolith guard, and re-run `scan-deadcode.mjs`.
5. Record exact net LOC saved (`git diff --shortstat`), commit & push Wave 5.
