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
  createManagedWorktree,
  sanitizeWorktreeName,
  removeManagedWorktree,
} from "../../dist/desktop/worktree-service.js";
import { createVimState, stepVimState } from "../../dist/tui/vim-mode.js";
import { TeamBudgetEnforcer } from "../../ee/dist/budget/team-budget-proxy.js";
import { EnterpriseAuditArchive } from "../../ee/dist/audit/audit-archive.js";
import { SupplyChainPolicyStore } from "../../ee/dist/policy/supply-chain-policy.js";

import { KillSwitchController } from "../../dist/guard/kill-switch.js";
import { listWorkspaceTree } from "../../dist/desktop/workspace-service.js";

it("I-KS: atomic replacement with identical mtime and length invalidates the latch cache", async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-latch-"));
  t.after(() => fs.rm(stateDir, { recursive: true, force: true }));
  const gate = new KillSwitchController({ stateDir, env: {} });
  const file = path.join(stateDir, "kill-switch.json");
  for (const active of [false, true, false]) {
    await fs.writeFile(file + ".tmp", active ? '{"active":true }' : '{"active":false}');
    await fs.utimes(file + ".tmp", 1700000000, 1700000000);
    await fs.rename(file + ".tmp", file);
    assert.equal(gate.isActive(), active);
  }
});

it("I-KS: a caller cannot modify a cached stop decision through getState()", async () => {
  const gate = new KillSwitchController({ env: {} });
  const result = await gate.engage("operator");
  result.active = false;
  gate.getState().active = false;
  assert.equal(gate.isActive(), true);
});

it("workspace traversal budgets parent nodes and still finds late matches", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qling-tree-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "nested");
  await fs.mkdir(folder);
  for (let n = 0; n < 640; n += 32) {
    await Promise.all(Array.from({ length: 32 }, (_, i) =>
      fs.writeFile(path.join(folder, String(n + i).padStart(4, "0")), "")));
  }
  const [dir] = await listWorkspaceTree(root);
  assert.equal(dir.children.length, 599);
  assert.equal(dir.children.at(-1).name, "0598");
  const [match] = await listWorkspaceTree(root, { query: "0639" });
  assert.deepEqual(match.children.map(item => item.name), ["0639"]);
});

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
      const alias = path.join(tmpDir, "alias");
      await fs.symlink(activeTarget, alias, process.platform === "win32" ? "junction" : "dir");
      await assert.rejects(removeManagedWorktree(tmpDir, activeTarget, {
        activeSessionWorkspaces: [path.join(alias, "missing-child")],
      }), /active session/);
      const dangling = path.join(managedRoot, "wt-dangling");
      await fs.symlink(
        path.join(tmpDir, "nonexistent-target"),
        dangling,
        process.platform === "win32" ? "junction" : "dir",
      );
      await assert.rejects(removeManagedWorktree(tmpDir, dangling), /symlink worktree/);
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

// ---------------------------------------------------------------------------
// P8-P16: properties derived from the post-7e53a98 invariant audit.
// Every case below fails on the pre-fix tree and passes only when the invariant holds.
// ---------------------------------------------------------------------------

it("worktree base branch options are rejected before repository access", async () => {
  await assert.rejects(createManagedWorktree(import.meta.url, { name: "test", baseBranch: " --force" }), /invalid base branch/i);
});

describe("Property 8 (97269e4 / I-BB1): a settled bridge command releases its abort listener", () => {
  function makeSignal() {
    const listeners = new Set();
    const signal = {
      aborted: false,
      addEventListener: (_type, handler) => listeners.add(handler),
      removeEventListener: (_type, handler) => listeners.delete(handler),
    };
    return { signal, count: () => listeners.size };
  }

  it("releases on timeout, on renderer reply and on detach for N∈[1,12] commands", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { SidebarBrowserBridge } = await import("../../dist/desktop/browser-bridge.js");
    const rng = mulberry32(808);
    for (let sample = 0; sample < 6; sample += 1) {
      const pushed = [];
      const bridge = new SidebarBrowserBridge({ push: (ev) => pushed.push(ev) });
      bridge.attach();
      // The bridge refuses more than 8 concurrent commands, so the fan-out is bounded by design.
      const total = 1 + Math.floor(rng() * 8);
      const signals = [];
      const pending = [];
      for (let i = 0; i < total; i += 1) {
        const st = makeSignal();
        signals.push(st);
        pending.push(
          bridge.run("status", {}, { signal: st.signal, timeoutMs: 5000 }).catch(() => "settled")
        );
      }
      assert.equal(signals.reduce((sum, st) => sum + st.count(), 0), total, "one listener per command");

      // Settle every command by its timeout; no listener may survive.
      t.mock.timers.tick(5000);
      await Promise.all(pending);
      assert.equal(
        signals.reduce((sum, st) => sum + st.count(), 0),
        0,
        `leaked abort listeners after timeout (sample ${sample})`,
      );
      assert.equal(bridge.pendingCount(), 0);
    }
    t.mock.timers.reset();
  });

  it("releases when the renderer answers or the pane detaches", async () => {
    const st = makeSignal();
    const pushed = [];
    const { SidebarBrowserBridge } = await import("../../dist/desktop/browser-bridge.js");
    const bridge = new SidebarBrowserBridge({ push: (ev) => pushed.push(ev) });
    bridge.attach();
    const first = bridge.run("status", {}, { signal: st.signal, timeoutMs: 5000 }).catch(() => "settled");
    const requestId = pushed.at(-1).requestId;
    assert.equal(st.count(), 1);
    bridge.handleResult({ requestId, ok: true, result: {} });
    await first;
    assert.equal(st.count(), 0, "reply must unhook the listener");

    const st2 = makeSignal();
    const second = bridge.run("status", {}, { signal: st2.signal, timeoutMs: 5000 }).catch(() => "settled");
    assert.equal(st2.count(), 1);
    bridge.detach("窗口已关闭");
    await second;
    assert.equal(st2.count(), 0, "detach must unhook the listener");
  });
});

describe("Property 12 (I-SM): runStatus only moves along legal canonical transitions", () => {
  it("accepts a transition iff the canonical transition table allows it (all 100 pairs)", async () => {
    const { resolveRunStatusTransition } = await import("../../dist/desktop/run-status.js");
    const {
      LEGAL_STATE_TRANSITIONS,
      mapDesktopStatusToCanonicalState,
    } = await import("../../dist/desktop/state-machine.js");
    const statuses = [
      "idle",
      "queued",
      "planning",
      "running",
      "awaiting_approval",
      "paused",
      "retrying",
      "succeeded",
      "failed",
      "canceled",
    ];
    for (const from of statuses) {
      for (const to of statuses) {
        const fromCanonical = mapDesktopStatusToCanonicalState(from);
        const toCanonical = mapDesktopStatusToCanonicalState(to);
        const legal = fromCanonical === toCanonical || LEGAL_STATE_TRANSITIONS[fromCanonical].includes(toCanonical);
        const result = resolveRunStatusTransition(from, to);
        assert.equal(result.accepted, legal, `${from} -> ${to} acceptance must match the table`);
        if (!legal) {
          assert.equal(result.canonical, fromCanonical, "a refused transition must not move the state");
          assert.ok(result.error);
        }
      }
    }
  });
});

import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { writeFileSync, existsSync } from "node:fs";
const require = createRequire(import.meta.url);

describe("Property 13 (7e53a98): a refusing CUA driver is retried at most once", () => {
  it("never exceeds one reconnect attempt and recovers when refusal clears on retry", async () => {
    const { DesktopComputerUseService, DriverRejectionError } = await import(
      "../../dist/desktop/computer-use-service.js"
    );
    const rng = mulberry32(1300);
    for (let sample = 0; sample < 8; sample += 1) {
      const refusals = sample < 2 ? 1 : 2 + Math.floor(rng() * 4);
      let attempts = 0;
      let closes = 0;
      const driver = {
        isClosed: false,
        generation: 1,
        async connect() {},
        async close() {
          closes += 1;
        },
        async call() {
          attempts += 1;
          if (attempts <= refusals) {
            throw new DriverRejectionError("driver refused list_windows");
          }
          return { windows: [] };
        },
      };
      const svc = new DesktopComputerUseService({
        driver,
        driverPath: "C:\\mock\\cua-driver.exe",
        onPushEvent: () => {},
        onTakeoverCancelActiveRun: () => false,
      });
      if (refusals === 1) {
        const res = await svc.listWindows();
        assert.deepEqual(res.windows, []);
        assert.equal(attempts, 2);
        assert.equal(closes, 1);
      } else {
        await assert.rejects(() => svc.listWindows(), /驱动拒绝了 list_windows 请求/);
        assert.equal(attempts, 2, `expected exact 1 retry (attempts=2), got ${attempts}`);
        assert.equal(closes, 1, `expected exact 1 reconnect, got ${closes}`);
      }
    }
  });
});

it("I-11/I-12 independent Node writers retain exact totals and audit sequence", async t => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qling-ee-writers-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const budget = path.join(root, "budget.json"), archive = path.join(root, "audit.jsonl");
  const ledger = new TeamBudgetEnforcer({ storagePath: budget });
  ledger.setCap("team", 24);
  const worker = `
    import { EnterpriseAuditArchive } from "${new URL("../../ee/dist/audit/audit-archive.js", import.meta.url)}";
    import { TeamBudgetEnforcer } from "${new URL("../../ee/dist/budget/team-budget-proxy.js", import.meta.url)}";
    const [budget, archive, actor] = process.argv.slice(1);
    const ledger = new TeamBudgetEnforcer({ storagePath: budget });
    const log = new EnterpriseAuditArchive({ storagePath: archive });
    for (let n = 0; n < 8; n++) {
      ledger.recordUsage("team", 1);
      log.append({ actor, endpointId: "fixture", action: "check", traceId: actor + ":" + n });
    }`;
  const jobs = await Promise.allSettled(["a", "b", "c"].map(id =>
    promisify(execFile)(process.execPath, ["--input-type=module", "-e", worker, budget, archive, id], { timeout: 15000 })));
  for (const job of jobs) if (job.status === "rejected") throw job.reason;
  assert.equal(ledger.check("team").spentUsd, 24);
  assert.equal(ledger.check("team").blocked, true);
  const log = new EnterpriseAuditArchive({ storagePath: archive });
  assert.equal(log.verifyChain().valid, true);
  assert.equal(new Set(log.list().map(r => r.traceId)).size, 24);
  const rng = mulberry32(1112);
  const rows = (await fs.readFile(archive, "utf8")).trimEnd().split("\n");
  for (let i = 0; i < 32; i++) {
    const index = Math.floor(rng() * rows.length);
    const damaged = rows.slice();
    damaged[index] = i % 2 ? "{" : JSON.stringify({ ...JSON.parse(rows[index]), seq: index + 2 });
    await fs.writeFile(archive, damaged.join("\n"));
    const loaded = new EnterpriseAuditArchive({ storagePath: archive });
    assert.deepEqual(loaded.verifyChain(), { valid: false, brokenAtSeq: index + 1 });
    assert.throws(() => loaded.append({ actor: "x" }), /corrupt/i);
  }
});

it("I-1 nested borrowers survive retirement and exceptions at arbitrary depth", async t => {
  const { withJournal, closeJournal } = await import("../../dist/persistence/task-journal.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qling-borrow-"));
  const file = path.join(root, "test.db");
  const old = process.env.QLING_JOURNAL_IDLE_MS;
  process.env.QLING_JOURNAL_IDLE_MS = "0";
  t.after(async () => {
    closeJournal(file);
    if (old === undefined) delete process.env.QLING_JOURNAL_IDLE_MS;
    else process.env.QLING_JOURNAL_IDLE_MS = old;
    await fs.rm(root, { recursive: true, force: true });
  });
  const rng = mulberry32(109);
  for (let i = 0; i < 20; i++) {
    let outer;
    const retire = rng() < 0.5;
    const borrow = depth => withJournal(file, journal => {
      outer ??= journal;
      assert.equal(journal, outer);
      try {
        if (depth > 0) return borrow(depth - 1);
        if (retire) closeJournal(file);
        throw new Error("inner failure");
      } finally {
        assert.deepEqual(journal.listRuns(), []);
      }
    });
    assert.throws(() => borrow(1 + Math.floor(rng() * 6)), /inner failure/);
    assert.equal(outer.isClosed(), true);
  }
});

it("standalone compaction isolates its prefix from parent and user content", async () => {
  const { configureCompactorSummarizer } = await import("../../dist/agent/agent-compaction.js");
  const { createHash } = await import("node:crypto");
  const rng = mulberry32(101);
  for (let i = 0; i < 60; i++) {
    const parent = { cacheKey: "session:" + rng(), stablePrefix: "parent" };
    const systemPrompt = "摘要:" + rng(), text = "private:" + rng();
    const calls = [];
    let summarize;
    configureCompactorSummarizer({
      config: { model: "fixture" }, killSwitch: { isActive: () => false },
      messages: i % 2 ? [{ role: "user", content: text }] : [],
      lastPromptCache: parent, lastSystemPrompt: "parent",
      compactor: { setSummarizer(fn) { summarize = fn; } },
      llmClient: { async chatCompletions(input) {
        calls.push(input);
        return { content: input.systemPrompt === "parent" ? "" : "summary" };
      } },
    }, { isCostBudgetExhausted: () => false, noteModelRetry() {} });
    assert.equal(await summarize({ systemPrompt, text, maxTokens: 32, promptCache: parent }), "summary");
    assert.equal(calls.length, 1 + i % 2);
    const stableHash = createHash("sha256").update("compaction:" + systemPrompt).digest("hex");
    assert.deepEqual(calls.at(-1).promptCache, {
      stablePrefix: systemPrompt, stableHash, cacheKey: "qling:compact:" + stableHash.slice(0, 24),
    });
  }
});

it("P15 challenge nonces reject tampering, replay and expiration", async () => {
  const { GatewayChallengeStore, signGatewayChallenge } = await import("../../dist/daemon-security.js");
  const rng = mulberry32(15);
  for (let i = 0; i < 300; i++) {
    const now = Math.floor(rng() * 1e12);
    const store = new GatewayChallengeStore();
    const key = String(rng());
    const issued = store.issue(1000 + rng() * 60000, now);
    assert.equal("signature" in issued, false);
    const signed = signGatewayChallenge(issued, key);
    const bad = { ...signed, signature: (signed.signature[0] === "0" ? "1" : "0") + signed.signature.slice(1) };
    assert.equal(store.consumeAndVerify(bad, key, now), false);
    const fresh = signGatewayChallenge(store.issue(2000, now), key);
    assert.equal(store.consumeAndVerify(fresh, key, now + 1), true);
    assert.equal(store.consumeAndVerify(fresh, key, now + 2), false);
    const expired = signGatewayChallenge(store.issue(1000, now), key);
    assert.equal(store.consumeAndVerify(expired, key, expired.expiresAt + 1), false);
  }
});

it("P16 simultaneous commit and rollback failures retain the exact primary error", async () => {
  const { TaskJournal } = await import("../../dist/persistence/task-journal.js");
  const rng = mulberry32(16);
  for (let i = 0; i < 20; i++) {
    const j = new TaskJournal(":memory:");
    try {
      j.startRun("r", "s");
      const exec = j.db.exec.bind(j.db);
      const original = new Error(String(rng()));
      j.db.exec = sql => {
        if (sql === "COMMIT") throw original;
        if (sql === "ROLLBACK") throw new Error(String(rng()));
        return exec(sql);
      };
      assert.throws(() => j.appendEvent("r", "e", {}), e => e === original);
    } finally { j.close(); }
  }
});

it("P17 replaced journal reopens the new file without inheriting old runs", async t => {
  const { withJournal, closeJournal, TaskJournal } = await import("../../dist/persistence/task-journal.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qling-swap-"));
  const file = path.join(root, "live.db");
  const old = process.env.QLING_JOURNAL_IDLE_MS;
  process.env.QLING_JOURNAL_IDLE_MS = "30000";
  t.after(async () => {
    closeJournal(file);
    if (old === undefined) delete process.env.QLING_JOURNAL_IDLE_MS;
    else process.env.QLING_JOURNAL_IDLE_MS = old;
    await fs.rm(root, { recursive: true, force: true });
  });
  const rng = mulberry32(17);
  for (let i = 0; i < 5; i++) {
    const name = String(rng());
    withJournal(file, j => j.listRuns());
    const next = path.join(root, "new.db");
    const replacement = new TaskJournal(next);
    try { replacement.startRun(name, "s"); } finally { replacement.close(); }
    // Windows disallows renaming open SQLite files. Release before replacing there.
    if (process.platform === "win32") closeJournal(file);
    await fs.rename(next, file);
    assert.deepEqual(withJournal(file, j => j.listRuns().map(run => run.runId)), [name]);
  }
});

it("P18 pre-abort cancels every registered tool", async () => {
  const { ALL_TOOLS, createToolDispatcher } = await import("../../dist/tools/index.js");
  const dispatch = createToolDispatcher();
  const rng = mulberry32(18);
  assert.ok(ALL_TOOLS.length >= 20);
  for (const { name } of ALL_TOOLS) {
    const out = await dispatch({ id: String(rng()), name, arguments: {} }, AbortSignal.abort());
    assert.match(out.output, /TOOL_CANCELED/, name);
  }
});

it("P19 environment latch survives reset and malformed disk states fail closed", async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-stop-"));
  t.after(() => fs.rm(stateDir, { recursive: true, force: true }));
  const env = { QLING_KILL_SWITCH: "1" };
  const gate = new KillSwitchController({ stateDir, env });
  const rng = mulberry32(19);
  for (const content of ["{", "null", "{}", "[]", '{"active":0}']) {
    await gate.engage(String(rng()));
    assert.equal((await gate.reset()).active, true);
    await fs.writeFile(path.join(stateDir, "kill-switch.json"), content);
    assert.equal(new KillSwitchController({ stateDir, env: {} }).isActive(), true, content);
  }
});

it("P20 ownerless lease grace protects fresh directories and sweeps abandoned ones", async t => {
  const { SessionLease, SessionLeaseConflictError } = await import("../../dist/runtime/session-lease.js");
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-ownerless-"));
  t.after(() => fs.rm(stateDir, { recursive: true, force: true }));
  const rng = mulberry32(20);
  const now = 1800000000000;
  t.mock.method(Date, "now", () => now);
  for (const age of [4999, 5000, ...Array.from({ length: 12 }, () => Math.floor(rng() * 10000))]) {
    const opts = { stateDir, workspaceDir: stateDir, sessionId: String(rng()) };
    const first = SessionLease.acquire(opts);
    const lock = first.lockDir;
    first.release();
    await fs.mkdir(lock);
    await fs.utimes(lock, new Date(now - age), new Date(now - age));
    if (age < 5000) assert.throws(() => SessionLease.acquire(opts), SessionLeaseConflictError);
    else {
      const next = SessionLease.acquire(opts);
      next.release();
      assert.equal((await fs.readdir(path.dirname(lock))).some(n => n.includes(".stale.")), false);
    }
  }
});

it("P21 provider switches never carry origin credentials into a different destination", async () => {
  const { resolveSwitchCredential } = await import("../../dist/providers/resolve-llm.js");
  const rng = mulberry32(21);
  for (let i = 0; i < 60; i++) {
    const source = { provider: "deepseek", endpoint: "https://api.deepseek.com", apiKey: String(rng()) };
    const target = { provider: "mistral", endpoint: "https://api.mistral.ai/v1" };
    const env = { DEEPSEEK_API_KEY: source.apiKey };
    assert.equal(resolveSwitchCredential(target, source, env).ok, false);
    const destination = String(rng());
    assert.equal(resolveSwitchCredential(target, source, { ...env, MISTRAL_API_KEY: destination }).apiKey, destination);
    assert.deepEqual(resolveSwitchCredential({ provider: "ollama", endpoint: "http://localhost:11434/v1" }, source, env),
      { ok: true, apiKey: "" });
  }
});

it("P22 long diagnostics retain auth failures and pending predictions never score", async () => {
  const { parseHeadlessRunOutput } = await import("../../dist/eval/swebench-runner.js");
  const { aggregateBenchmarkScoreboard } = await import("../../dist/eval/benchmark-scoreboard.js");
  const rng = mulberry32(22);
  const records = [];
  for (let i = 0; i < 60; i++) {
    const result = "x".repeat(241 + Math.floor(rng() * 5000)) + " HTTP 401 Unauthorized";
    assert.equal(parseHeadlessRunOutput(JSON.stringify({ type: "result", ok: false, result }), "", false).authError, true);
    records.push({ suite: "swe-bench-verified", taskId: String(i), resolved: true, patchGenerated: true,
      evaluationStatus: "pending_official_eval", durationMs: 1, cacheHitRate: 0, costUsd: 0 });
  }
  const [suite] = aggregateBenchmarkScoreboard(records).suites;
  assert.equal(suite.resolvedTasks, 0);
  assert.equal(suite.patchGeneratedTasks, records.length);
});

it("P23 warmed token estimates match cold estimates under in-place edits", async () => {
  const { ContextCompactor } = await import("../../dist/context-compactor.js");
  const rng = mulberry32(23);
  const hot = new ContextCompactor();
  const call = { id: "c", type: "function", function: { name: "read", arguments: "{}" } };
  const messages = [{ role: "assistant", content: "", tool_calls: [call] }];
  for (let i = 0; i < 150; i++) {
    if (rng() < 0.5) messages[0].content = "中文".repeat(Math.floor(rng() * 250));
    else call.function.arguments = JSON.stringify({ path: String(rng()) });
    assert.equal(hot.estimateTokens(messages), new ContextCompactor().estimateTokens(structuredClone(messages)));
  }
});

it("P24 rejected file operations do not reorder or poison queued successors", async () => {
  const { enqueueFileOperation } = await import("../../dist/persistence/atomic-json.js");
  const rng = mulberry32(24);
  const trace = [];
  const failures = Array.from({ length: 100 }, () => rng() < 0.4);
  const results = await Promise.allSettled(failures.map((fail, i) =>
    enqueueFileOperation(i % 2 ? "./p24" : "p24", async () => {
      if (i % 3) await new Promise(resolve => setImmediate(resolve));
      trace.push(i);
      if (fail) throw new Error("interrupted");
    })));
  assert.deepEqual(trace, failures.map((_, i) => i));
  assert.deepEqual(results.map(r => r.status === "rejected"), failures);
});

describe("Property 14 (I-WS): workspace saves are path-safe and never lose a concurrent write", () => {
  it("rejects every traversal / NUL / sensitive path in a fuzzed corpus", async () => {
    const { writeWorkspaceFileSafe } = await import("../../dist/desktop/workspace-service.js");
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-prop-ws-"));
    try {
      await fs.writeFile(path.join(stateDir, "ok.txt"), "seed\n", "utf8");
      const hostile = [
        "../escape.txt",
        "..\\escape.txt",
        "a/../../escape.txt",
        "nested/../../escape.txt",
        "\0bad.txt",
        ".env",
        ".env.local",
        "keys/id_rsa",
        "cert/server.pem",
        "credential-1234.json",
        "secrets.json",
        "token.txt",
      ];
      for (const candidate of hostile) {
        await assert.rejects(
          () => writeWorkspaceFileSafe(stateDir, candidate, "x"),
          (error) => error instanceof Error,
          `path must be refused: ${JSON.stringify(candidate)}`,
        );
      }
    } finally {
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });

  it("keeps every concurrent save intact and leaves no temp files behind", async () => {
    const { writeWorkspaceFileSafe } = await import("../../dist/desktop/workspace-service.js");
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-prop-ws-race-"));
    try {
      const target = path.join(stateDir, "race.txt");
      await fs.writeFile(target, "seed\n", "utf8");
      const payloads = Array.from({ length: 8 }, (_, i) => `payload-${i}\n`);
      const results = await Promise.allSettled(
        payloads.map((content) => writeWorkspaceFileSafe(stateDir, "race.txt", content)),
      );
      assert.equal(
        results.filter((r) => r.status === "fulfilled").length,
        payloads.length,
        "same-millisecond saves of one file must all succeed (no temp-file collision)",
      );
      const finalContent = await fs.readFile(target, "utf8");
      assert.ok(payloads.includes(finalContent), "the file must contain exactly one complete payload");
      const leftovers = (await fs.readdir(stateDir)).filter((name) => name.includes("qling-save"));
      assert.deepEqual(leftovers, [], "temp files must be renamed or removed");
    } finally {
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// P25-P29: properties derived from the post-9838beb invariant audit.
// ---------------------------------------------------------------------------

describe("Property 25-29 (9838beb): SSRF IPv6 transitions, strict sensitive writes, git RO flags, SSE frame bounds & TaskJournal sync", () => {
  it("Property 25 (I-7): SSRF classifier blocks randomized IPv4-embedded IPv6 transition prefixes", async () => {
    const { isPrivateOrReservedIp } = await import("../../dist/utils/ssrf-guard.js");
    const rng = mulberry32(2500);
    for (let i = 0; i < 40; i += 1) {
      const x = Math.floor(rng() * 255);
      const y = Math.floor(rng() * 255);
      const ip4Private = `10.${x}.${y}.1`;
      const hexHi = ((10 << 8) | x).toString(16);
      const hexLo = ((y << 8) | 1).toString(16);
      for (const addr of [
        `::${ip4Private}`,
        `::ffff:0:${ip4Private}`,
        `64:ff9b::169.254.${x}.${y}`,
        `64:ff9b:1::127.0.${x}.${y}`,
        `2002:${hexHi}:${hexLo}::1`,
      ]) {
        assert.equal(isPrivateOrReservedIp(addr).blocked, true, `expected blocked: ${addr}`);
      }
    }
    assert.equal(isPrivateOrReservedIp("2606:4700:4700::1111").blocked, false);
    assert.equal(isPrivateOrReservedIp("2002:0808:0808::1").blocked, false);
  });

  it("Property 26 (I-11): checkSensitiveWriteTarget blocks .git/config & hooks and ignores override under forceBlockSensitive", async () => {
    const { checkSensitiveWriteTarget } = await import("../../dist/runtime-paths.js");
    const rng = mulberry32(2600);
    for (let i = 0; i < 20; i += 1) {
      const hook = `hook-${Math.floor(rng() * 10000)}`;
      for (const rel of [".git/config", `.git/hooks/${hook}`, ".env", "keys/id_ed25519"]) {
        const target = path.join(os.tmpdir(), "ws", rel);
        assert.equal(
          checkSensitiveWriteTarget(target, { QLING_ALLOW_SENSITIVE_WRITE: "1" }, { forceBlockSensitive: true })?.blocked,
          true,
          `expected strict block for ${rel}`,
        );
      }
    }
  });

  it("Property 27 (I-3): isBashCommandReadOnly rejects git -o/-O/--output/--open-files-in-pager/--ext-diff/--textconv", () => {
    const rng = mulberry32(2700);
    for (let i = 0; i < 20; i += 1) {
      const suffix = `out${Math.floor(rng() * 1000)}.txt`;
      for (const cmd of [
        `git log -o${suffix}`,
        `git diff -o${suffix}`,
        `git grep -O${suffix} pattern`,
        `git grep --open-files-in-pager=${suffix} pattern`,
        `git diff --ext-diff`,
        `git show --textconv HEAD:README.md`,
      ]) {
        assert.equal(isBashCommandReadOnly(cmd), false, `expected rejected: ${cmd}`);
      }
    }
    assert.equal(isBashCommandReadOnly("git log --oneline -n 5"), true);
  });

  it("Property 28 (I-12): sseFrames enforces 8 MiB frame limit across randomized chunk splits and calls reader.return()", async () => {
    const { sseFrames } = await import("../../dist/providers/stream-reader.js");
    const rng = mulberry32(2800);
    for (const provider of ["", "Chat", "Anthropic", "Responses"]) {
      let returned = false;
      const totalChars = 8 * 1024 * 1024 + 64;
      const chunkCount = 4 + Math.floor(rng() * 5);
      const chunkSize = Math.ceil(totalChars / chunkCount);
      const payload = new TextEncoder().encode("data: " + "x".repeat(totalChars));
      const stream = {
        [Symbol.asyncIterator]() {
          let offset = 0;
          return {
            async next() {
              if (offset < payload.byteLength) {
                const slice = payload.subarray(offset, Math.min(payload.byteLength, offset + chunkSize));
                offset += slice.byteLength;
                return { done: false, value: slice };
              }
              return { done: true, value: undefined };
            },
            async return() {
              returned = true;
              return { done: true, value: undefined };
            },
          };
        },
      };
      await assert.rejects(async () => {
        for await (const _ of sseFrames(stream, 5000, undefined, provider)) {
          // should throw before yielding
        }
      }, /stream exceeds limit/);
      assert.equal(returned, true, `reader.return() must be called for provider=${provider}`);
    }
  });

  it("Property 29 (I-5/P9): withJournal rejects PromiseLike callbacks synchronously, keeps inUse balanced, and caches read statements", async () => {
    const { withJournal, TaskJournal } = await import("../../dist/persistence/task-journal.js");
    const dbFile = path.join(os.tmpdir(), `qling-pbt-journal-${Date.now()}.sqlite`);
    try {
      assert.throws(() => withJournal(":memory:", async () => 123), TypeError);
      assert.throws(() => withJournal(dbFile, async () => 123), TypeError);
      // Confirm inUse was properly decremented after async rejection so subsequent sync calls work.
      withJournal(dbFile, (j) => {
        j.startRun("r1", "s1");
        assert.equal(j.getRun("r1")?.runId, "r1");
        assert.equal(j.listRuns({ sessionId: "s1" }).length, 1);
        assert.deepEqual(j.events("r1"), []);
      });
      const journal = new TaskJournal(dbFile);
      let prepares = 0;
      const origPrepare = journal.db.prepare.bind(journal.db);
      journal.db.prepare = (sql) => {
        prepares += 1;
        return origPrepare(sql);
      };
      try {
        journal.getRun("r1");
        journal.listRuns({ sessionId: "s1" });
        journal.events("r1");
        const warmed = prepares;
        journal.getRun("r1");
        journal.listRuns({ sessionId: "s1" });
        journal.events("r1");
        assert.equal(prepares, warmed, "repeated TaskJournal reads must reuse cached statements");
      } finally {
        journal.close();
      }
    } finally {
      await fs.rm(dbFile, { force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// P30-P33: properties derived from the post-6a5bb75 invariant audit.
// ---------------------------------------------------------------------------

describe("Property 30-33 (post-6a5bb75): attachment-guard, state-lock, SSRF IPv6/Teredo & tool-masking", () => {
  it("Property 30 (I-2): attachment-guard blocks all denylisted exts, POSIX exec bits, sensitive paths & sibling prefixes", () => {
    const guard = require("../../desktop/electron/attachment-guard.cjs");
    const rng = mulberry32(3000);
    for (const ext of guard.EXECUTABLE_OPEN_DENYLIST) {
      const mixed = ext.split("").map((c) => (rng() < 0.5 ? c.toUpperCase() : c)).join("");
      assert.equal(guard.isExecutableOpenTarget(`/tmp/f${mixed}`, 0o644, rng() < 0.5 ? "linux" : "win32").blocked, true);
    }
    const safeExts = [".txt", ".md", ".png", ".pdf", ".json"];
    for (let i = 0; i < 200; i++) {
      const mode = Math.floor(rng() * 0o1000);
      const ext = safeExts[i % safeExts.length];
      assert.equal(guard.isExecutableOpenTarget(`/tmp/d${i}${ext}`, mode, "linux").blocked, (mode & 0o111) !== 0);
      assert.equal(guard.isExecutableOpenTarget(`/tmp/d${i}${ext}`, mode, "win32").blocked, false);
    }
    const base = path.join(os.tmpdir(), "qling-root");
    for (let i = 0; i < 100; i++) {
      const tag = `x${Math.floor(rng() * 1e6)}`;
      assert.equal(guard.isPathWithinAuthorizedRoots(path.join(base, tag, "a.txt"), [base]), true);
      assert.equal(guard.isPathWithinAuthorizedRoots(`${base}-${tag}/a.txt`, [base]), false);
    }
  });

  it("Property 31 (I-1): withStateLock enforces orphanGraceMs, reclaims dead PIDs & verifies token on release", async (t) => {
    const { withStateLock } = await import("../../ee/dist/state-lock.js");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "qling-p31-lock-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const graceMs = 200;
    for (const [i, age] of [20, 80, 260, 600].entries()) {
      const target = path.join(root, `state-${i}.json`);
      const lockDir = `${target}.lock`;
      await fs.mkdir(lockDir, { recursive: true });
      if (i % 2 === 1) await fs.writeFile(path.join(lockDir, "owner.json"), "{corrupt", "utf8");
      const mtime = new Date(Date.now() - age);
      await fs.utimes(lockDir, mtime, mtime);
      if (age < graceMs - 40) {
        assert.throws(() => withStateLock(target, () => "no", { timeoutMs: 25, orphanGraceMs: graceMs }), /EEXIST/);
        await fs.rm(lockDir, { recursive: true, force: true });
      } else {
        assert.equal(withStateLock(target, () => `ok-${i}`, { timeoutMs: 300, orphanGraceMs: graceMs }), `ok-${i}`);
      }
    }
    const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"], { windowsHide: true });
    const deadTarget = path.join(root, "dead.json");
    await fs.mkdir(`${deadTarget}.lock`, { recursive: true });
    await fs.writeFile(path.join(`${deadTarget}.lock`, "owner.json"), JSON.stringify({ pid: dead.pid, token: "d", startedAt: Date.now() }));
    assert.equal(withStateLock(deadTarget, () => "reclaimed", { timeoutMs: 200, orphanGraceMs: 60_000 }), "reclaimed");

    const tokTarget = path.join(root, "token.json");
    withStateLock(tokTarget, (dir) => {
      writeFileSync(path.join(dir, "owner.json"), JSON.stringify({ pid: process.pid, token: "successor", startedAt: Date.now() }));
    });
    assert.equal(existsSync(`${tokTarget}.lock`), true);
    await fs.rm(`${tokTarget}.lock`, { recursive: true, force: true });
  });

  it("Property 32 (I-7/I-8): SSRF blocks private/reserved IPv4 across Teredo, 6to4, NAT64, mapped/compat IPv6 & rebinding", async () => {
    const { isPrivateOrReservedIp, resolveSafeHttpUrl } = await import("../../dist/utils/ssrf-guard.js");
    const rng = mulberry32(3200);
    const b = () => Math.floor(rng() * 256);
    const gens = [
      () => [10, b(), b(), b()], () => [127, b(), b(), b()], () => [169, 254, b(), b()],
      () => [172, 16 + Math.floor(rng() * 16), b(), b()], () => [192, 168, b(), b()],
      () => [100, 64 + Math.floor(rng() * 64), b(), b()], () => [0, b(), b(), b()],
      () => [198, 18 + (rng() < 0.5 ? 0 : 1), b(), b()], () => [224 + Math.floor(rng() * 32), b(), b(), b()],
    ];
    for (let i = 0; i < 80; i++) {
      const [a, x, c, d] = gens[i % gens.length]();
      const dot = `${a}.${x}.${c}.${d}`;
      const hi = ((a << 8) | x).toString(16).padStart(4, "0");
      const lo = ((c << 8) | d).toString(16).padStart(4, "0");
      const tHi = (((a << 8) | x) ^ 0xffff).toString(16).padStart(4, "0");
      const tLo = (((c << 8) | d) ^ 0xffff).toString(16).padStart(4, "0");
      for (const raw of [`::ffff:${dot}`, `::ffff:${hi}:${lo}`, `::${dot}`, `::ffff:0:${dot}`, `64:ff9b::${dot}`, `64:ff9b:1::${dot}`, `2002:${hi}:${lo}::1`, `2001:0000:4136:e378:8000:63bf:${tHi}:${tLo}`]) {
        assert.equal(isPrivateOrReservedIp(rng() < 0.3 ? `[${raw.toUpperCase()}%eth0]` : raw).blocked, true, raw);
      }
    }
    assert.equal(isPrivateOrReservedIp("2001:0000:0808:0808:8000:63bf:f7f7:f7f7").blocked, false);
    await assert.rejects(() => resolveSafeHttpUrl("https://rebind.example/", { allowLoopback: true, lookupFn: async () => [{ address: "::ffff:7f00:1", family: 6 }] }), /SSRF_BLOCKED/);
  });

  it("Property 33 (I-3): tool-masking rejects dangerous git/find/rg flags and global git overrides", () => {
    const rng = mulberry32(3300);
    const gitSubs = ["status", "log", "diff", "show", "grep", "blame"];
    const badGit = [(s) => `-o${s}`, (s) => `-nO${s}`, (s) => `--output=${s}`, (s) => `--open-files=${s}`, () => `--ext-diff`, () => `--textconv`];
    const badFind = ["-exec", "-execdir", "-ok", "-delete", "-fprint"];
    const badRg = ["--pre=sh", "--pre-glob=*.txt", "--replace=x", "-z"];
    for (let i = 0; i < 120; i++) {
      const sub = gitSubs[i % gitSubs.length];
      const tok = `p${Math.floor(rng() * 10000)}.txt`;
      const cmd = `git ${sub} ${badGit[i % badGit.length](tok)}`;
      assert.equal(isBashCommandReadOnly(cmd), false, cmd);
      assert.equal(isBashCommandReadOnly(`git -c core.pager=${tok} ${sub}`), false);
      assert.equal(isBashCommandReadOnly(`find src ${badFind[i % badFind.length]} ${tok}`), false);
      assert.equal(isBashCommandReadOnly(`rg ${badRg[i % badRg.length]} needle src`), false);
    }
    assert.equal(isBashCommandReadOnly("git log --oneline -n 10"), true);
  });
});
