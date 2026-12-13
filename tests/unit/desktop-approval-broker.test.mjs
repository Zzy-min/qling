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
    await broker.loadAuditHistory();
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

test("allow_session approves once and auto-approves the same tool in that session only", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-approval-session-"));
  try {
    await fs.writeFile(path.join(stateDir, "desktop-approval-audit.jsonl"), "");
    const requested = [];
    const broker = new DesktopApprovalBroker(
      stateDir,
      (item) => requested.push(item),
      () => {}
    );

    const first = broker.request("sess-a", "run-1", {
      id: "req-1",
      toolName: "bash",
      arguments: { command: "npm test" },
      timestamp: Date.now(),
    });
    const resolved = broker.resolve("req-1", "allow", { allowSession: true });
    assert.equal(resolved?.status, "allowed");
    assert.equal((await first).decision, "allow");
    assert.equal(broker.isAllowedForSession("sess-a", "bash"), true);
    assert.deepEqual(broker.listSessionAllowances("sess-a"), [{ sessionId: "sess-a", toolName: "bash" }]);

    // Same tool, same session: no second card is requested, the run keeps going.
    const second = await broker.request("sess-a", "run-1", {
      id: "req-2",
      toolName: "bash",
      arguments: { command: "npm run build" },
      timestamp: Date.now(),
    });
    assert.equal(second.decision, "allow");
    assert.equal(requested.length, 1, "an allowed tool must not raise another card");

    // A different tool in the same session is still gated.
    const otherTool = broker.request("sess-a", "run-1", {
      id: "req-3",
      toolName: "write_file",
      arguments: { path: "a.txt" },
      timestamp: Date.now(),
    });
    assert.equal(requested.length, 2);
    assert.equal(broker.listPending("sess-a").length, 1);
    broker.resolve("req-3", "deny");

    // Allowances never leak across sessions.
    const otherSession = broker.request("sess-b", "run-9", {
      id: "req-4",
      toolName: "bash",
      arguments: { command: "ls" },
      timestamp: Date.now(),
    });
    assert.equal(requested.length, 3);
    broker.resolve("req-4", "deny");

    assert.equal((await otherTool).decision, "deny");
    assert.equal((await otherSession).decision, "deny");

    broker.clearSessionAllowances("sess-a");
    assert.equal(broker.isAllowedForSession("sess-a", "bash"), false);
    const history = await broker.loadAuditHistory();
    assert.deepEqual(history.map(item => item.requestId), ["req-4", "req-3", "req-2", "req-1"]);
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

test("a plain allow never creates a session allowance", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-approval-plain-"));
  try {
    const broker = new DesktopApprovalBroker(stateDir, () => {}, () => {});
    const pending = broker.request("sess-c", "run-1", {
      id: "req-once",
      toolName: "bash",
      arguments: { command: "echo hi" },
      timestamp: Date.now(),
    });
    broker.resolve("req-once", "allow");
    assert.equal((await pending).decision, "allow");
    assert.equal(broker.isAllowedForSession("sess-c", "bash"), false);
    assert.deepEqual(broker.listSessionAllowances(), []);
    await broker.loadAuditHistory();
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});
