import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { resolveDaemonPort, DEFAULT_DAEMON_PORT } from "../../dist/config.js";
import { evaluateTaskResult } from "../../dist/session/outcome-evidence.js";

const REPO = path.resolve(import.meta.dirname, "../..");

test("W7 invariant: resolveDaemonPort safely parses valid ports and rejects invalid/non-numeric values", () => {
  assert.equal(resolveDaemonPort({}), DEFAULT_DAEMON_PORT);
  assert.equal(resolveDaemonPort({ QLING_DAEMON_PORT: "" }), DEFAULT_DAEMON_PORT);
  assert.equal(resolveDaemonPort({ QLING_DAEMON_PORT: "abc" }), DEFAULT_DAEMON_PORT);
  assert.equal(resolveDaemonPort({ QLING_DAEMON_PORT: "0" }), DEFAULT_DAEMON_PORT);
  assert.equal(resolveDaemonPort({ QLING_DAEMON_PORT: "70000" }), DEFAULT_DAEMON_PORT);
  assert.equal(resolveDaemonPort({ QLING_DAEMON_PORT: "12345abc" }), DEFAULT_DAEMON_PORT);
  assert.equal(resolveDaemonPort({ QLING_DAEMON_PORT: " 8765 " }), 8765);
});

test("W7 invariant: failed mutation does not erase prior passing verification evidence", () => {
  const result = evaluateTaskResult({
    userPrompt: "Run verification and fix tests",
    finalText: "All tests pass after attempted edit failed.",
    toolExecutions: [
      { tool: "write", failed: false, mutation: true, targetPath: "src/a.ts" },
      { tool: "bash", failed: false, exitCode: 0, command: "npm test", output: "ok" },
      { tool: "write", failed: true, mutation: true, targetPath: "src/b.ts", error: "permission denied" },
    ],
  });
  assert.ok(
    result.missingEvidence?.every((m) => !m.includes("test") && !m.includes("verification")) ?? true,
  );
  assert.ok(result.evidence.some((e) => e.includes("verify") || e.includes("test") || e.includes("bash")));
});

test("W7 invariant: deleted dead methods and temp scripts do not creep back", () => {
  assert.equal(fs.existsSync(path.join(REPO, "scripts/check_image.ps1")), false);
  assert.equal(fs.existsSync(path.join(REPO, "scripts/copy_image.ps1")), false);

  const compactor = fs.readFileSync(path.join(REPO, "src/context-compactor.ts"), "utf8");
  assert.equal(compactor.includes("trimToolResult("), false);
  assert.equal(compactor.includes("getCompactionState("), false);

  const daemon = fs.readFileSync(path.join(REPO, "src/daemon.ts"), "utf8");
  assert.equal(daemon.includes("getInFlightIds("), false);

  const fullscreen = fs.readFileSync(path.join(REPO, "src/tui/fullscreen.ts"), "utf8");
  assert.equal(fullscreen.includes("private buildBody("), false);

  const toolOrch = fs.readFileSync(path.join(REPO, "src/agent/tool-orchestrator.ts"), "utf8");
  assert.equal(toolOrch.includes("normalizedEvidence.length > 0"), true);
});
