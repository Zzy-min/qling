# Qling `6a5bb75` Invariants & Sidebar Browser Fix Plan

**Spec:** [2026-12-14-6a5bb75-invariants-and-sidebar-browser-spec.md](../specs/2026-12-14-6a5bb75-invariants-and-sidebar-browser-spec.md)

## Execution Steps
1. Fix sidebar browser pane (`desktop/src/state/useDesktopWorkbench.ts`, `desktop/src/App.tsx`, `desktop/src/components/BrowserPane.tsx`, `desktop/electron/main.cjs`).
2. Fix P0 critical & counterexample invariants (`src/mcp/code-execution-bridge.ts`, `src/channels/a2a-client.ts`, `desktop/electron/attachment-guard.cjs`, `desktop/electron/main.cjs`, `src/agent/tool-masking.ts`, `src/runtime-paths.ts`, `src/runtime/sandbox-profile.ts`, `ee/src/state-lock.ts`).
3. Fix remaining P0 invariants (`src/utils/ssrf-guard.ts`, `src/channels/webhook-base.ts`, `src/providers/stream-reader.ts`, `src/skills/integrity.ts`, `src/session/session-scheduler.ts`, `src/daemon-security.ts`, `src/guard/egress-proxy.ts`) and 3 P1 fast wins (`src/tools/search.ts`, `desktop/src/components/ChatWorkbench.tsx`, `src/session/outcome-evidence.ts`).
4. Close PBT gaps (`P13`, `P28`, `P29`, `P30–P33`) and add regression tests (`tests/unit/audit-6a5bb75-invariants.test.mjs`, `tests/unit/search_perf.test.mjs`, `tests/unit/phase-ab-wiring-security.test.mjs`, `desktop/src/state/useDesktopWorkbench.test.ts`, `desktop/src/components/BrowserPane.test.tsx`).
5. Run `npm run desktop:build`, `node scripts/dep-layers.mjs --strict --strict-cycles`, targeted & full unit tests, `npm run desktop:test`, then commit and push to `origin/main` (leaving pre-existing `skills/qling.md` untouched).
