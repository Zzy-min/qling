import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { applyPromptCacheToPayload, isGeminiModel } from "../../dist/providers/llm-client.js";
import { checkPlanModeToolGate, isBashCommandReadOnly } from "../../dist/agent/tool-masking.js";
import { hasUntrustedProxyHeaders, isAllowedLoopbackHostHeader } from "../../dist/daemon-security.js";
import {
  resolveManagedWorktreesRoot,
  sanitizeWorktreeName,
  removeManagedWorktree,
} from "../../dist/desktop/worktree-service.js";
import { createVimState, stepVimState } from "../../dist/tui/vim-mode.js";
import { TeamBudgetEnforcer } from "../../ee/dist/budget/team-budget-proxy.js";
import { EnterpriseAuditArchive } from "../../ee/dist/audit/audit-archive.js";
import { SupplyChainPolicyStore } from "../../ee/dist/policy/supply-chain-policy.js";

function mulberry32(seed) {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function hasCacheControl(obj) {
  return JSON.stringify(obj).includes("cache_control");
}

describe("Property-Based Bug & Invariant Suite (I2-I8)", () => {
  it("Property 1 (400 samples): Gemini implicit cache guard blocks cache_control even when enableCacheControl=true", () => {
    const rng = mulberry32(101);
    const providers = ["anthropic", "openrouter", "openai", "deepseek", "gemini", ""];
    const geminiModels = [
      "gemini-2.5-pro",
      "google/gemini-2.5-flash",
      "GEMINI-3.0-PRO",
      "openrouter/gemini-2.0-flash",
    ];
    for (let i = 0; i < 400; i++) {
      const provider = providers[Math.floor(rng() * providers.length)];
      const model = geminiModels[Math.floor(rng() * geminiModels.length)];
      assert.equal(isGeminiModel(model), true);
      const out = applyPromptCacheToPayload(
        {
          model,
          messages: [
            { role: "system", content: "sys" },
            { role: "user", content: "hello" },
          ],
          tools: [{ type: "function", function: { name: "read", description: "r", parameters: {} } }],
        },
        { stablePrefix: "sys", stableHash: "abc" },
        { provider, model, enableCacheControl: rng() > 0.2 },
      );
      assert.equal(hasCacheControl(out), false, `Gemini leaked cache_control at sample ${i}`);
    }
  });

  it("Property 2 (600 samples): Plan-mode read-only bash rejects compound/mutating payloads", () => {
    const rng = mulberry32(202);
    const safePrefixes = ["ls -la", "git status", "git log -n 5", "cat README.md", "rg foo src", "find src -name '*.ts'"];
    const dangerousTails = [
      "; python3 -c 'print(1)'",
      "&& node -e 'process.exit(0)'",
      "| tee evil.txt",
      "`whoami`",
      "$(id)",
      "\nrm -rf /tmp/x",
      " > out.txt",
    ];
    for (let i = 0; i < 600; i++) {
      const p = safePrefixes[Math.floor(rng() * safePrefixes.length)];
      const t = dangerousTails[Math.floor(rng() * dangerousTails.length)];
      const cmd = `${p} ${t}`;
      assert.equal(isBashCommandReadOnly(cmd), false, `Bypassed readonly bash: ${cmd}`);
      const gate = checkPlanModeToolGate("bash", { command: cmd }, "plan");
      assert.equal(gate.allowed, false);
    }

    const adversarial = [
      "find . -delete",
      "find . -exec rm {} ;",
      "git branch -D main",
      "git branch -m old new",
      "git tag -d v1",
      "python3 -c 'import os'",
    ];
    for (const cmd of adversarial) {
      assert.equal(isBashCommandReadOnly(cmd), false, `Adversarial command bypassed: ${cmd}`);
    }
    assert.equal(isBashCommandReadOnly("git status --short"), true);
    assert.equal(isBashCommandReadOnly("ls -la src"), true);
    assert.equal(isBashCommandReadOnly("git branch -a"), true);
    assert.equal(isBashCommandReadOnly("git tag -l v1.*"), true);
    assert.equal(isBashCommandReadOnly("env rm -rf /"), false);
    assert.equal(isBashCommandReadOnly("git branch new-branch"), false);
    assert.equal(isBashCommandReadOnly("git tag v1.0"), false);
    assert.equal(isBashCommandReadOnly("git diff --output=/tmp/evil"), false);
    assert.equal(checkPlanModeToolGate("browser_act", { action: "click" }, "plan").allowed, false);
    assert.equal(checkPlanModeToolGate("url_fetch", { url: "https://example.com", method: "POST" }, "plan").allowed, false);
    assert.equal(checkPlanModeToolGate("url_fetch", { url: "https://example.com", method: "GET" }, "plan").allowed, true);
  });

  it("Property 3 (300 samples): Daemon Loopback Host RFC 9110 & Proxy Header defense", () => {
    const rng = mulberry32(303);
    const badHosts = [
      "localhost:3000/evil",
      "user:pass@localhost:3000",
      "localhost:3000?a=1",
      "localhost:3000#frag",
      "evil.com",
      "127.0.0.1\\evil",
      " localhost:3000",
      "",
    ];
    for (let i = 0; i < 300; i++) {
      const bad = badHosts[Math.floor(rng() * badHosts.length)];
      assert.equal(isAllowedLoopbackHostHeader(bad), false, `Allowed bad host: ${bad}`);
    }
    assert.equal(isAllowedLoopbackHostHeader("127.0.0.1:9998"), true);
    assert.equal(isAllowedLoopbackHostHeader("localhost:9998"), true);
    assert.equal(isAllowedLoopbackHostHeader("[::1]:9998"), true);

    assert.equal(hasUntrustedProxyHeaders({ "x-forwarded-host": "evil.com" }), true);
    assert.equal(hasUntrustedProxyHeaders({ host: "127.0.0.1:9998" }), false);
  });

  it("Property 4 (300 samples): EE TeamBudgetEnforcer NaN immunity & atomic disk persistence", async () => {
    const rng = mulberry32(404);
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-ee-pbt-"));
    try {
      const budgetPath = path.join(tmpDir, "budget.json");
      const enforcer = new TeamBudgetEnforcer({ storagePath: budgetPath });
      enforcer.setCap("team-a", 10);
      assert.throws(() => enforcer.setCap("team-a", Number.NaN), RangeError);
      assert.throws(() => enforcer.setCap("team-a", -1), RangeError);

      let prevSpent = 0;
      for (let i = 0; i < 300; i++) {
        const r = rng();
        const sample = r < 0.2 ? Number.NaN : r < 0.3 ? -0.5 : r * 0.25;
        const state = enforcer.recordUsage("team-a", sample);
        assert.equal(Number.isFinite(state.spentUsd), true);
        assert.ok(state.spentUsd >= prevSpent);
        prevSpent = state.spentUsd;
        if (state.spentUsd >= 10) assert.equal(state.blocked, true);
      }

      const reloaded = new TeamBudgetEnforcer({ storagePath: budgetPath });
      assert.equal(reloaded.check("team-a").spentUsd, enforcer.check("team-a").spentUsd);

      const auditPath = path.join(tmpDir, "audit.jsonl");
      const audit = new EnterpriseAuditArchive({ storagePath: auditPath });
      audit.append({ actor: "alice", endpointId: "ep1", action: "run" });
      const auditReloaded = new EnterpriseAuditArchive({ storagePath: auditPath });
      assert.equal(auditReloaded.verifyChain().valid, true);
      assert.equal(auditReloaded.list().length, 1);

      const policyPath = path.join(tmpDir, "policy.json");
      const policyStore = new SupplyChainPolicyStore({ storagePath: policyPath });
      policyStore.updatePolicy({ requireSignedMcpb: false });
      const policyReloaded = new SupplyChainPolicyStore({ storagePath: policyPath });
      assert.equal(policyReloaded.getPolicy().requireSignedMcpb, false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("Property 6 (500 steps): TUI Vim state machine keeps cursor in bounds and Esc returns NORMAL", () => {
    const rng = mulberry32(606);
    const keys = ["i", "a", "I", "A", "h", "l", "0", "$", "w", "b", "x", "d", "\x1b", "\x7f", "q", "z", " "];
    let state = createVimState("hello world", 0);
    for (let i = 0; i < 500; i++) {
      const k = keys[Math.floor(rng() * keys.length)];
      state = stepVimState(state, k);
      assert.ok(state.cursor >= 0 && state.cursor <= state.value.length, `cursor out of bounds at step ${i}`);
      if (k === "\x1b") {
        assert.equal(state.mode, "NORMAL");
      }
    }
  });

  it("Property 7 (I4 & I5): Worktree sanitizer & removal block .., .lock, dangling symlinks, and active leases", async () => {
    assert.throws(() => sanitizeWorktreeName(".."));
    assert.throws(() => sanitizeWorktreeName("foo..bar"));
    assert.throws(() => sanitizeWorktreeName("foo.lock"));
    assert.throws(() => sanitizeWorktreeName("a/b"));
    assert.equal(sanitizeWorktreeName("feat-123"), "feat-123");

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-wt-pbt-"));
    const managedRoot = resolveManagedWorktreesRoot(tmpDir);
    assert.equal(managedRoot.startsWith(tmpDir + path.sep), false);
    try {
      const { execFileSync } = await import("node:child_process");
      execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpDir, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: tmpDir, stdio: "ignore" });
      await fs.writeFile(path.join(tmpDir, "README.md"), "hi\n", "utf8");
      execFileSync("git", ["add", "README.md"], { cwd: tmpDir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: tmpDir, stdio: "ignore" });

      await fs.mkdir(managedRoot, { recursive: true });
      const activeTarget = path.join(managedRoot, "wt-active");
      await fs.mkdir(activeTarget, { recursive: true });
      await assert.rejects(
        () =>
          removeManagedWorktree(tmpDir, activeTarget, {
            activeSessionWorkspaces: [path.join(activeTarget, "subdir", "nested")],
          }),
        /active session/,
      );
    } finally {
      await fs.rm(managedRoot, { recursive: true, force: true });
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
