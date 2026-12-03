import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

async function lineCount(relPath) {
  const content = await fs.readFile(path.resolve(relPath), "utf8");
  return content.split(/\r?\n/).length;
}

describe("Phase C Kernel Monolith Slimming & Version Alignment", () => {
  it("1. Core monoliths stay strictly under 800 lines", async () => {
    const targets = [
      "src/agent/main-loop.ts",
      "src/agent-loop.ts",
      "src/tui/streaming-tui.ts",
    ];
    for (const rel of targets) {
      const lines = await lineCount(rel);
      assert.ok(lines < 800, `Expected ${rel} to be < 800 lines, got ${lines}`);
    }
  });

  it("2. Extracted cohesive modules exist in src/ and dist/", async () => {
    const modules = [
      "agent/loop-telemetry",
      "agent/loop-checkpoint",
      "agent/loop-stop-gates",
      "agent/loop-tool-batch",
      "agent/bootstrap-initializer",
      "agent/session-snapshot-manager",
      "agent/provider-session-controller",
      "agent/background-learning",
      "agent/agent-compaction",
      "agent/run-executor",
      "tui/tui-host",
      "tui/tui-input-frame",
      "tui/tui-overlay-manager",
      "tui/tui-key-dispatcher",
      "tui/tui-output-renderer",
    ];
    for (const mod of modules) {
      await fs.access(path.resolve(`src/${mod}.ts`));
      await fs.access(path.resolve(`dist/${mod}.js`));
    }
  });

  it("3. Backward-compatible public exports are preserved", async () => {
    const mainLoop = await import("../../dist/agent/main-loop.js");
    for (const sym of [
      "isEmptyAssistantTurn",
      "applyProviderUsage",
      "logTurnTelemetry",
      "distillSuccessfulBashPractices",
      "canWriteMidTurnCheckpoint",
      "resolveCheckpointMinIntervalMs",
      "createThrottledSessionCheckpoint",
      "runInnerIterationLoop",
      "runOuterAgentLoop",
    ]) {
      assert.equal(typeof mainLoop[sym], "function", `main-loop missing export: ${sym}`);
    }

    const agentLoop = await import("../../dist/agent-loop.js");
    for (const sym of [
      "AgentLoop",
      "AgentEventEmitter",
      "MissingApiKeyError",
      "resolveMemoryDreamLlmEnabled",
    ]) {
      assert.equal(typeof agentLoop[sym], "function", `agent-loop missing export: ${sym}`);
    }

    const tui = await import("../../dist/tui/streaming-tui.js");
    assert.equal(typeof tui.StreamUI, "function");
    assert.equal(typeof tui.overlayWheelStep, "function");
    for (const method of [
      "start",
      "stop",
      "dispatchKey",
      "showSessionPicker",
      "showOptionPicker",
      "appendFinal",
      "replaySessionMessages",
      "appendOutput",
      "appendError",
    ]) {
      assert.equal(
        typeof tui.StreamUI.prototype[method],
        "function",
        `StreamUI missing method: ${method}`
      );
    }
  });

  it("4. Package and Desktop semantic versions are aligned to 2.0.0", async () => {
    const rootPkg = JSON.parse(await fs.readFile(path.resolve("package.json"), "utf8"));
    const desktopPkg = JSON.parse(await fs.readFile(path.resolve("desktop/package.json"), "utf8"));
    assert.equal(rootPkg.version, "2.0.0");
    assert.equal(desktopPkg.version, "2.0.0");
  });
});
