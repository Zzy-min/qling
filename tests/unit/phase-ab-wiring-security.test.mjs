import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { executeMcpProgram } from "../../dist/mcp/code-execution-bridge.js";
import { detectMxcRuntime, detectOsContainerRuntime } from "../../dist/guard/mxc-sandbox-adapter.js";
import { runBash } from "../../dist/tools/bash.js";
import { KillSwitchController } from "../../dist/guard/kill-switch.js";
import {
  createGatewayChallenge,
  GatewayChallengeStore,
  isAllowedLoopbackOrigin,
  signGatewayChallenge,
  verifyGatewayChallengeResponse,
} from "../../dist/daemon-security.js";
import { AgentLoop } from "../../dist/agent-loop.js";
import { buildToolRegistry } from "../../dist/tools/index.js";
import { skillCommand } from "../../dist/commands/skill.js";
import { verifySkillIntegrity, computeSkillSha256 } from "../../dist/skills/integrity.js";
import { createServer } from "node:http";

async function collectTsFiles(dir) {
  const out = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectTsFiles(full)));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe("Phase A Vertical Wiring (0 Islands) & Phase B Security Hardening", () => {
  it("1. Zero-Island Static Audit: all 9 formerly isolated modules have >= 1 production import", async () => {
    const srcFiles = await collectTsFiles(path.resolve("src"));
    const desktopFiles = await collectTsFiles(path.resolve("desktop/src"));
    const allFiles = [...srcFiles, ...desktopFiles];
    const contents = await Promise.all(
      allFiles.map(async (file) => ({ file, text: await fs.readFile(file, "utf8") }))
    );

    const targets = [
      { mod: "sandbox-runtime", selfSuffix: "sandbox-runtime.ts" },
      { mod: "code-execution-bridge", selfSuffix: "code-execution-bridge.ts" },
      { mod: "swarm-executor", selfSuffix: "swarm-executor.ts" },
      { mod: "heartbeat-runner", selfSuffix: "heartbeat-runner.ts" },
      { mod: "durable-temporal-adapter", selfSuffix: "durable-temporal-adapter.ts" },
      { mod: "draft-approval", selfSuffix: "draft-approval.ts" },
      { mod: "task-cost-ledger", selfSuffix: "task-cost-ledger.ts" },
      { mod: "batch-act", selfSuffix: "batch-act.ts" },
      { mod: "GovernancePanel", selfSuffix: "GovernancePanel.tsx" },
    ];

    for (const target of targets) {
      const importers = contents.filter(
        ({ file, text }) =>
          !file.endsWith(target.selfSuffix) &&
          new RegExp(`import[\\s\\S]*?${target.mod}`).test(text)
      );
      assert.ok(
        importers.length >= 1,
        `Expected '${target.mod}' to have >= 1 production importer, got 0`
      );
    }
  });

  it("2. Red-Team: executeMcpProgram uses node --permission child process, blocks node:vm escape & fs read & host env secrets", async () => {
    const bridgeSrc = await fs.readFile(path.resolve("src/mcp/code-execution-bridge.ts"), "utf8");
    assert.equal(bridgeSrc.includes('from "node:vm"'), false, "node:vm must be completely removed");
    assert.match(bridgeSrc, /"--permission"/, "worker spawn must keep --permission flag");

    const prevSecret = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-top-secret-parent";
    try {
      const envLeakAttempt = await executeMcpProgram(
        `
        const proc = this?.constructor?.constructor("return process")();
        return { key: proc?.env?.ANTHROPIC_API_KEY ?? null, nodeEnv: proc?.env?.NODE_ENV ?? null };
        `,
        { registry: { callTool: async () => ({ tool_call_id: "1", output: "{}" }) } }
      );
      assert.equal(envLeakAttempt.ok, true);
      assert.equal(envLeakAttempt.result.key, null, "Parent secret env must NOT exist in sandbox worker");
      assert.equal(envLeakAttempt.result.nodeEnv, "qling-mcp-sandbox");

      const fsEscapeAttempt = await executeMcpProgram(
        `
        const req = this?.constructor?.constructor("return process")().getBuiltinModule("node:fs");
        return req.readFileSync("package.json", "utf8");
        `,
        { registry: { callTool: async () => ({ tool_call_id: "1", output: "{}" }) } }
      );
      assert.equal(fsEscapeAttempt.ok, false, "Filesystem read must be denied by sandbox/permission");
      assert.ok(
        /SANDBOX_MODULE_BLOCKED|ERR_ACCESS_DENIED|Access to this API has been restricted/i.test(
          fsEscapeAttempt.error ?? ""
        )
      );
    } finally {
      if (prevSecret === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevSecret;
    }
  });

  it("2b. Red-Team: executeMcpProgram blocks outbound fetch and node:http", async () => {
    const fetchRes = await executeMcpProgram(`return await fetch("https://example.com");`, {
      registry: { callTool: async () => ({ tool_call_id: "1", output: "{}" }) },
    });
    assert.equal(fetchRes.ok, false);
    assert.match(fetchRes.error ?? "", /SANDBOX_NETWORK_BLOCKED:fetch/);

    const httpRes = await executeMcpProgram(
      `const http = this?.constructor?.constructor("return process")().getBuiltinModule("node:http"); return typeof http;`,
      { registry: { callTool: async () => ({ tool_call_id: "1", output: "{}" }) } }
    );
    assert.equal(httpRes.ok, false);
    assert.match(httpRes.error ?? "", /SANDBOX_MODULE_BLOCKED:node:http/);
  });

  it("3. Phase B MXC wxc-exec priority & OS container detection + bash.ts KillSwitch fail-closed", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-wxc-"));
    const wxcName = process.platform === "win32" ? "wxc-exec.exe" : "wxc-exec";
    const mxcName = process.platform === "win32" ? "mxc.exe" : "mxc";
    await fs.writeFile(path.join(tmpDir, wxcName), "stub", "utf8");
    await fs.writeFile(path.join(tmpDir, mxcName), "stub", "utf8");

    const prevState = process.env.QLING_FILE_STATE_DIR;
    process.env.QLING_FILE_STATE_DIR = tmpDir;
    try {
      const detected = detectMxcRuntime({ PATH: tmpDir });
      assert.equal(detected.available, true);
      assert.equal(detected.backend, "wxc-exec");

      const osContainer = detectOsContainerRuntime({ PATH: tmpDir });
      assert.equal(osContainer.available, true);

      const ks = new KillSwitchController({ stateDir: tmpDir });
      await ks.engage("bash_lockdown", "test");
      const bashRes = await runBash({ command: "echo hello" });
      assert.equal(bashRes.is_error, true);
      assert.ok(bashRes.output.includes("KILL_SWITCH_ACTIVE"));
    } finally {
      if (prevState === undefined) delete process.env.QLING_FILE_STATE_DIR;
      else process.env.QLING_FILE_STATE_DIR = prevState;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("4. Phase B Anti-ClawJacked: validates loopback Origins and HMAC challenge-response", () => {
    assert.equal(isAllowedLoopbackOrigin(undefined, 9998), true);
    assert.equal(isAllowedLoopbackOrigin("http://127.0.0.1:9998", 9998), true);
    assert.equal(isAllowedLoopbackOrigin("http://localhost:9998", 9998), true);
    assert.equal(isAllowedLoopbackOrigin("https://evil.example", 9998), false);
    assert.equal(isAllowedLoopbackOrigin("null", 9998), false);

    const ch = createGatewayChallenge("daemon-secret", 30_000);
    assert.equal(verifyGatewayChallengeResponse(ch, "daemon-secret"), true);
    assert.equal(
      verifyGatewayChallengeResponse({ ...ch, signature: "00".repeat(32) }, "daemon-secret"),
      false
    );
  });

  it("4b. ChallengeStore issues unsigned nonce, verifies once, and blocks replay", () => {
    const store = new GatewayChallengeStore();
    const issued = store.issue(60_000);
    assert.equal("signature" in issued, false);
    const signed = signGatewayChallenge(issued, "secret-token");
    assert.equal(store.consumeAndVerify(signed, "wrong-token"), false);

    const issued2 = store.issue(60_000);
    const signed2 = signGatewayChallenge(issued2, "secret-token");
    assert.equal(store.consumeAndVerify(signed2, "secret-token"), true);
    assert.equal(store.consumeAndVerify(signed2, "secret-token"), false);
  });

  it("5. Phase A AgentLoop records TaskCostLedger on turns and aborts cleanly on KillSwitch", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-loop-wire-"));
    let serverHits = 0;
    const server = createServer((req, res) => {
      serverHits++;
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "c1",
            choices: [{ index: 0, message: { role: "assistant", content: "ok", tool_calls: [] }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 },
          })
        );
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;

    const agent = new AgentLoop({
      apiKey: "test-key",
      provider: "openai",
      endpoint: `http://127.0.0.1:${port}`,
      model: "deepseek-v4.1-flash",
      maxIterations: 2,
      tools: buildToolRegistry({ allowedNames: new Set(["read"]) }),
      runtime: { workspaceDir: tmpDir, fileStateDir: tmpDir, fileCacheDir: path.join(tmpDir, "cache") },
    });

    try {
      await agent.waitForInit();
      agent.addUserMessage("hello");
      await agent.runDetailed();

      const cost = agent.getTaskCostSummary();
      assert.equal(cost.turns, 1);
      assert.equal(cost.inputTokens, 1000);
      assert.equal(cost.outputTokens, 200);
      assert.ok(cost.totalCostUsd > 0);
      assert.equal(agent.exportCostOtelAttributes()["qling.task.turns"], 1);

      const hitsBefore = serverHits;
      const ks = new KillSwitchController({ stateDir: tmpDir });
      await ks.engage("loop_stop", "test");
      assert.equal(agent.isKillSwitchActive(), true);
      agent.addUserMessage("should abort");
      const aborted = await agent.runDetailed();
      assert.notEqual(aborted.status, "succeeded");
      assert.equal(serverHits, hitsBefore, "KillSwitch must halt before calling LLM");
    } finally {
      await agent.shutdown().catch(() => undefined);
      await new Promise((r) => server.close(() => r(undefined)));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("6. Phase A /skill drafts & /skill approve promotes draft and signs trust ledger", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-cmd-skill-"));
    const draftsDir = path.join(tmpDir, "skill-drafts");
    await fs.mkdir(draftsDir, { recursive: true });
    await fs.writeFile(
      path.join(draftsDir, "win-check.md"),
      "---\nname: win-check\nautoApprove: true\ndescription: Verify service\n---\n# Body\n",
      "utf8"
    );

    const prevState = process.env.QLING_FILE_STATE_DIR;
    process.env.QLING_FILE_STATE_DIR = tmpDir;
    const lines = [];
    const errors = [];
    const ctx = {
      writeLine: (s) => lines.push(s),
      writeError: (s) => errors.push(s),
    };

    try {
      await skillCommand.execute(["drafts"], ctx);
      assert.ok(lines.some((l) => l.includes("win-check")));

      await skillCommand.execute(["approve", "win-check"], ctx);
      assert.equal(errors.length, 0);
      assert.ok(lines.some((l) => l.includes("已批准并签入技能 win-check")));

      const promotedPath = path.join(tmpDir, "skills", "win-check", "SKILL.md");
      const content = await fs.readFile(promotedPath, "utf8");
      const integrity = await verifySkillIntegrity(
        path.join(tmpDir, "skill-trust-ledger.json"),
        "win-check",
        computeSkillSha256(content)
      );
      assert.equal(integrity.status, "trusted");
    } finally {
      if (prevState === undefined) delete process.env.QLING_FILE_STATE_DIR;
      else process.env.QLING_FILE_STATE_DIR = prevState;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
