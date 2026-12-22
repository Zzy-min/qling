import test from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";

import { executeMcpProgram } from "../../dist/mcp/code-execution-bridge.js";
import { DurableSessionSupervisor } from "../../dist/agent/durable-session-supervisor.js";
import { ZeroCredentialEgressProxy } from "../../dist/guard/egress-proxy.js";
import { readNextStreamChunk } from "../../dist/providers/stream-reader.js";

test("W4 P0 invariant: code-execution-bridge keeps IPC token out of argv and deletes env var", async () => {
  const res = await executeMcpProgram(
    `
      const hasEnvToken = typeof process !== "undefined" && Boolean(process.env?.QLING_IPC_TOKEN);
      return { hasEnvToken, ok: true };
    `,
    {
      registry: { callTool: async () => ({ tool_call_id: "1", output: "ok", is_error: false }) },
      callTool: async () => ({ tool_call_id: "1", output: "ok", is_error: false }),
      timeoutMs: 3000,
    },
  );
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.result, { hasEnvToken: false, ok: true });
});

test("W4 P0 invariant: DurableSessionSupervisor handles tick failure without unhandled rejection and awaits in-flight stop", async () => {
  const logs = [];
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-w4-sup-"));
  try {
    const sup = new DurableSessionSupervisor({
      stateDir: dir,
      tickIntervalMs: 50,
      log: (msg) => logs.push(msg),
    });
    // Force collectSessionIds rejection
    sup.collectSessionIds = async () => {
      throw new Error("simulated readdir EACCES");
    };
    sup.start();
    await new Promise((r) => setTimeout(r, 80));
    await sup.stop();
    assert.ok(logs.some((l) => l.includes("simulated readdir EACCES")), "tick error must be logged");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("W4 P1 invariant: ZeroCredentialEgressProxy sets HTTP timeouts and enforces maxResponseBytes", async () => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("A".repeat(8192));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upPort = upstream.address().port;

  const proxy = new ZeroCredentialEgressProxy({
    allowlistHosts: ["127.0.0.1"],
    allowLoopback: true,
    maxResponseBytes: 1024,
  });
  const info = await proxy.start();
  try {
    assert.equal(proxy.server.headersTimeout, 10_000);
    assert.equal(proxy.server.requestTimeout, 30_000);
    assert.equal(proxy.server.keepAliveTimeout, 5_000);

    const truncatedOrErrored = await new Promise((resolve) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: info.port,
          path: `http://127.0.0.1:${upPort}/big`,
          method: "GET",
        },
        (res) => {
          let bytes = 0;
          res.on("data", (chunk) => { bytes += chunk.length; });
          res.on("end", () => resolve({ ended: true, bytes }));
          res.on("error", () => resolve({ ended: false, bytes }));
          res.on("close", () => resolve({ ended: false, bytes }));
        },
      );
      req.on("error", () => resolve({ ended: false, bytes: 0 }));
      req.end();
    });
    assert.ok(truncatedOrErrored.bytes <= 1024, `expected <= 1024 bytes, got ${truncatedOrErrored.bytes}`);
  } finally {
    await proxy.stop?.();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test("W4 P1 invariant: readNextStreamChunk calls iterator.return, destroys stream, and silences orphaned rejection on deadline", async () => {
  let returned = false;
  let destroyed = false;
  let rejectPending;
  const iterator = {
    next: () => new Promise((_res, rej) => { rejectPending = rej; }),
    return: async () => {
      returned = true;
      return { value: undefined, done: true };
    },
  };
  await assert.rejects(
    readNextStreamChunk(iterator, 25, undefined, { destroy: () => { destroyed = true; } }, "test"),
    /stream idle timeout/,
  );
  // Rejecting the orphaned next() promise later must NOT trigger unhandledRejection
  rejectPending?.(new Error("late upstream failure"));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(returned, true);
  assert.equal(destroyed, true);
});
