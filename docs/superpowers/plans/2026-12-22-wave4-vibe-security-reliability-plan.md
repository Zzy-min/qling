# Wave 4 Plan: Vibe-Audited Security & Reliability Hardening

Date: 2026-12-22
Spec: `docs/superpowers/specs/2026-12-22-wave4-vibe-security-reliability-spec.md`

## Steps

1. Patch `src/mcp/code-execution-bridge.ts` (env IPC token + delete + `handleChildMessage` catch).
2. Patch `src/agent/durable-session-supervisor.ts` (`try/catch`, `stopped`, `inFlightTick`).
3. Patch `src/guard/egress-proxy.ts` (`handleRequest` catch, HTTP timeouts, DNS pin fail-closed, `maxResponseBytes`).
4. Patch `src/guard/browser-proxy.ts` (`handleHttp`/`handleConnect` catch, HTTP timeouts).
5. Patch `src/channels/telegram-channel.ts`, `src/providers/stream-reader.ts`, `src/session/session-scheduler.ts`.
6. Add `tests/unit/perf-invariants-wave4.test.mjs`.
7. Build (`npm run desktop:build`), check `dep-layers.mjs --strict --strict-cycles`, run Wave 4 invariants + related unit tests + `npm run desktop:test`, commit & push Wave 4.
