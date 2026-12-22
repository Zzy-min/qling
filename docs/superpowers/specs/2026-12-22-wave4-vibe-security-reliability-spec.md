# Wave 4 Spec: Vibe-Audited Security & Reliability Hardening

Date: 2026-12-22
Baseline: `923ccba` (after Waves 1–3)

## Findings Remediated (All Verified Directly Against Source)

1. **P0 — `src/mcp/code-execution-bridge.ts`**: Move `ipcToken` out of child `-e` argv string into `env: { QLING_IPC_TOKEN }`, delete immediately from `process.env` at worker startup.
2. **P1 — `src/mcp/code-execution-bridge.ts`**: Attach `.catch(...)` to `handleChildMessage(msg)` to prevent unhandled rejection if child IPC closes mid-flight.
3. **P0 — `src/agent/durable-session-supervisor.ts`**: Wrap `tick()` body (including `collectSessionIds()`) in `try/catch`, add `.catch(...)` at call sites, track `inFlightTick` + `stopped` flag so `stop()` waits cleanly without launching new sessions.
4. **P1 — `src/guard/egress-proxy.ts`**: Attach `.catch(...)` to `handleRequest`, set `headersTimeout`/`requestTimeout`/`keepAliveTimeout`, fail closed on non-IP hosts lacking `pinnedAddress` (`DNS_PIN_REQUIRED`), enforce `maxResponseBytes` via byte-counting `Transform` stream (default 16 MiB).
5. **P1 — `src/guard/browser-proxy.ts`**: Attach `.catch(...)` to `handleHttp` / `handleConnect`, set `headersTimeout`/`requestTimeout`/`keepAliveTimeout`.
6. **P1 — `src/channels/telegram-channel.ts`**: Log poll loop crashes and reset `this.running = false` instead of silent `.catch(() => {})`.
7. **P1 — `src/providers/stream-reader.ts`**: On stream deadline, silence orphaned `pendingNext` rejection and call `iterator.return?.()` before `stream.destroy?.()`.
8. **P1 — `src/session/session-scheduler.ts`**: Include error message in warning and apply capped exponential backoff on consecutive failures.
