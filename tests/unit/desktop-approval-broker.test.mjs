import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { DesktopApprovalBroker } from "../../dist/desktop/channel.js";

test("approval broker expires stale cards so they can never be clicked into a false 'allowed'", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-approval-expiry-"));
  try {
    const resolved = [];
    const broker = new DesktopApprovalBroker(
      stateDir,
      () => {},
      (item) => resolved.push(item),
      30
    );

    const pendingResponse = broker.request("sess-1", "run-1", {
      id: "req-expire",
      toolName: "bash",
      arguments: { command: "rm -rf build" },
      timestamp: Date.now(),
    });

    assert.equal(broker.listPending().length, 1);

    const response = await pendingResponse;
    assert.equal(response.decision, "deny", "an expired approval must auto-deny");

    assert.equal(broker.listPending().length, 0, "expired request must leave the pending list");
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].status, "denied");

    // A late click finds nothing, so it cannot record "allowed" for a tool that never ran.
    assert.equal(broker.resolve("req-expire", "allow"), null);
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

test("approval audit redacts secrets and is written owner-only", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-approval-audit-"));
  try {
    const broker = new DesktopApprovalBroker(stateDir, () => {}, () => {});
    const response = broker.request("sess-2", "run-2", {
      id: "req-secret",
      toolName: "bash",
      arguments: {
        command: "deploy --token ghp_abcdefghijklmnopqrstuvwx",
        apiKey: "sk-live-should-not-appear",
        nested: { password: "hunter2", safe: "visible" },
      },
      timestamp: Date.now(),
    });
    broker.resolve("req-secret", "allow");
    await response;
    // appendAudit is fire-and-forget; give it a tick to land.
    await new Promise((r) => setTimeout(r, 80));

    const auditPath = path.join(stateDir, "desktop-approval-audit.jsonl");
    const body = await fs.readFile(auditPath, "utf8");
    assert.equal(body.includes("sk-live-should-not-appear"), false, "apiKey must be redacted");
    assert.equal(body.includes("hunter2"), false, "password must be redacted");
    assert.equal(body.includes("ghp_abcdefghijklmnopqrstuvwx"), false, "embedded token must be redacted");
    assert.ok(body.includes("visible"), "non-secret values stay readable");

    if (process.platform !== "win32") {
      const stat = await fs.stat(auditPath);
      assert.equal(stat.mode & 0o077, 0, `audit file must not be group/world accessible, got ${(stat.mode & 0o777).toString(8)}`);
    }
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});
