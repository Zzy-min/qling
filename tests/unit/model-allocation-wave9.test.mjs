import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveModelCapabilities, inferModelTier } from "../../dist/providers/presets.js";
import { resolveRoleModel } from "../../dist/config.js";
import { sanitizeMessagesForModelHandoff } from "../../dist/agent/provider-session-controller.js";
import { SwarmOrchestrator } from "../../dist/agents/swarm-router.js";
import { deactivateActiveConnection, loadActiveProfile, saveConnection } from "../../dist/auth/service.js";
import { persistActiveModelSelectionEnvFile } from "../../dist/desktop/env-settings.js";
import { dispatchDesktopControlRpc } from "../../dist/desktop/settings-controller.js";

test("W9 invariant: resolveModelCapabilities infers contextWindow, vision, reasoning, and tier", () => {
  const flash = resolveModelCapabilities("deepseek", "deepseek-flash");
  assert.equal(flash.tier, "fast");
  assert.equal(flash.reasoning, true);
  assert.ok(flash.contextWindow >= 64_000);

  const claude = resolveModelCapabilities("anthropic", "claude-opus-4-6");
  assert.equal(claude.tier, "reasoning");
  assert.equal(claude.vision, true);
  assert.equal(claude.reasoning, true);

  const mini = resolveModelCapabilities("openai", "gpt-4o-mini");
  assert.equal(mini.tier, "fast");
  assert.equal(mini.vision, true);

  assert.equal(inferModelTier("gemini-2.5-pro"), "reasoning");
  assert.equal(inferModelTier("qwen-plus"), "balanced");
});

test("W9 invariant: resolveRoleModel honors config > env > primary fallback", () => {
  const base = { provider: "deepseek", model: "deepseek-flash" };
  assert.deepEqual(resolveRoleModel(base, "planner", {}), {
    provider: "deepseek",
    model: "deepseek-flash",
    source: "primary",
  });
  assert.deepEqual(
    resolveRoleModel(base, "planner", { QLING_LLM_PLANNER_MODEL: "anthropic::claude-opus-4-6" }),
    { provider: "anthropic", model: "claude-opus-4-6", source: "env" },
  );
  assert.deepEqual(
    resolveRoleModel({ ...base, roles: { planner: "openai::o3" } }, "planner", {
      QLING_LLM_PLANNER_MODEL: "anthropic::claude-opus-4-6",
    }),
    { provider: "openai", model: "o3", source: "role" },
  );
  assert.deepEqual(
    resolveRoleModel({ ...base, roles: { fast: "deepseek-chat" } }, "fast", {}),
    { provider: "deepseek", model: "deepseek-chat", source: "role" },
  );
});

test("W9 invariant: sanitizeMessagesForModelHandoff strips foreign reasoning blocks only across providers", () => {
  const msgs = [
    { role: "user", content: "hi" },
    { role: "assistant", content: "done", reasoning_content: "secret chain", thinking: "alt chain" },
  ];
  assert.equal(sanitizeMessagesForModelHandoff(msgs, "deepseek", "deepseek"), 0);
  assert.equal(msgs[1].reasoning_content, "secret chain");

  const stripped = sanitizeMessagesForModelHandoff(msgs, "deepseek", "anthropic");
  assert.equal(stripped, 2);
  assert.equal(msgs[1].reasoning_content, undefined);
  assert.equal(msgs[1].thinking, undefined);
  assert.equal(msgs[1].content, "done");
});

test("W9 invariant: SwarmOrchestrator.planAndAssign increments activeTasks per assignment", () => {
  const orch = new SwarmOrchestrator();
  const profiles = [
    { id: "a1", role: "implement", capabilities: ["implement"], costTier: "balanced", maxConcurrency: 1, activeTasks: 0 },
    { id: "a2", role: "implement", capabilities: ["implement"], costTier: "balanced", maxConcurrency: 1, activeTasks: 0 },
  ];
  const nodes = [
    { id: "n1", role: "implement", prompt: "task 1", dependencies: [], requiredCapabilities: [] },
    { id: "n2", role: "implement", prompt: "task 2", dependencies: [], requiredCapabilities: [] },
  ];
  const { assignments, unassigned } = orch.planAndAssign(nodes, profiles);
  assert.equal(unassigned.length, 0);
  assert.equal(assignments.length, 2);
  assert.notEqual(assignments[0].agentId, assignments[1].agentId);
  assert.equal(profiles[0].activeTasks, 0, "must not mutate caller profile objects");
});

test("W9 invariant: deactivateActiveConnection clears activeId without deleting entries or creating missing file", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "qling-w9-auth-"));
  try {
    assert.equal(await deactivateActiveConnection(dir), false);
    await assert.rejects(readFile(path.join(dir, "auth", "connections.json"), "utf8"));

    await saveConnection(dir, {
      id: "grok-1",
      provider: "grok-account",
      method: "grok_cli_session",
      endpoint: "https://cli-chat-proxy.grok.com/v1",
      model: "grok-4.7",
    });
    assert.equal((await loadActiveProfile(dir))?.provider, "grok-account");

    assert.equal(await deactivateActiveConnection(dir), true);
    assert.equal(await loadActiveProfile(dir), null);

    const saved = JSON.parse(await readFile(path.join(dir, "auth", "connections.json"), "utf8"));
    assert.equal(saved.activeId, null);
    assert.ok(saved.entries["grok-1"], "stored connection entry must be preserved");
    assert.equal(await deactivateActiveConnection(dir), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("W9 invariant: persistActiveModelSelectionEnvFile updates model selection without wiping provider-scoped keys", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "qling-w9-env-"));
  const envFile = path.join(dir, ".env");
  const prevKeys = {
    QLING_LLM_PROVIDER: process.env.QLING_LLM_PROVIDER,
    QLING_LLM_MODEL: process.env.QLING_LLM_MODEL,
    QLING_LLM_ENDPOINT: process.env.QLING_LLM_ENDPOINT,
    QLING_LLM_API_KEY: process.env.QLING_LLM_API_KEY,
    QLING_LLM_API_KEY_PROVIDER: process.env.QLING_LLM_API_KEY_PROVIDER,
  };
  try {
    await writeFile(
      envFile,
      [
        "QLING_LLM_PROVIDER=mistral",
        "QLING_LLM_MODEL=deepseek-v4-1-flash-1017",
        "QLING_LLM_ENDPOINT=https://api.mistral.ai/v1",
        "QLING_LLM_API_KEY=stale-generic-key",
        "QLING_LLM_API_KEY_PROVIDER=mistral",
        "DEEPSEEK_API_KEY=keep-deepseek-key",
        "MISTRAL_API_KEY=keep-mistral-key",
      ].join("\n") + "\n",
      "utf8",
    );
    await persistActiveModelSelectionEnvFile(envFile, {
      provider: "deepseek",
      model: "deepseek-chat",
      endpoint: "https://api.deepseek.com",
    });
    const body = await readFile(envFile, "utf8");
    assert.match(body, /^QLING_LLM_PROVIDER=deepseek$/m);
    assert.match(body, /^QLING_LLM_MODEL=deepseek-chat$/m);
    assert.match(body, /^QLING_LLM_ENDPOINT=https:\/\/api\.deepseek\.com$/m);
    assert.doesNotMatch(body, /^QLING_LLM_API_KEY=/m);
    assert.doesNotMatch(body, /^QLING_LLM_API_KEY_PROVIDER=/m);
    assert.match(body, /^DEEPSEEK_API_KEY=keep-deepseek-key$/m);
    assert.match(body, /^MISTRAL_API_KEY=keep-mistral-key$/m);
  } finally {
    for (const [k, v] of Object.entries(prevKeys)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test("W9 invariant: settings.saveProvider deactivates stale grok-account active profile", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "qling-w9-rpc-"));
  const envFile = path.join(dir, ".env");
  const prevKeys = {
    QLING_LLM_PROVIDER: process.env.QLING_LLM_PROVIDER,
    QLING_LLM_MODEL: process.env.QLING_LLM_MODEL,
    QLING_LLM_ENDPOINT: process.env.QLING_LLM_ENDPOINT,
    QLING_LLM_API_KEY: process.env.QLING_LLM_API_KEY,
    QLING_LLM_API_KEY_PROVIDER: process.env.QLING_LLM_API_KEY_PROVIDER,
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
  };
  try {
    await saveConnection(dir, {
      id: "grok-stale",
      provider: "grok-account",
      method: "grok_cli_session",
      endpoint: "https://cli-chat-proxy.grok.com/v1",
      model: "grok-4.7",
    });
    const fakeAgent = {
      getEndpoint: () => "https://cli-chat-proxy.grok.com/v1",
      getProvider: () => "grok-account",
      getApiKey: () => "",
      getToolCount: () => 0,
      getPermissionMode: () => "ask",
      validateLlmSessionPatch: () => {},
      applyLlmSession: (patch) => ({
        provider: patch.provider ?? "deepseek",
        endpoint: patch.endpoint ?? "https://api.deepseek.com",
        model: patch.model ?? "deepseek-chat",
      }),
      getSessionStats: () => ({ sessionId: "s1", turnCount: 0, tokens: 0 }),
    };
    const ctx = {
      stateDir: dir,
      workspaceDir: dir,
      envFile,
      loadedConfig: { llm: { provider: "grok-account", endpoint: "https://cli-chat-proxy.grok.com/v1", model: "grok-4.7", api_key: "" } },
      computerUseService: {},
      pendingApprovalsCount: () => 0,
      activeSessionsCount: () => 1,
      getAgents: () => [fakeAgent],
      ensureInitialSessionAgent: async () => fakeAgent,
      buildSettingsSnapshot: () => ({}),
      broadcastSessionList: async () => {},
    };
    await dispatchDesktopControlRpc(ctx, "settings.saveProvider", {
      provider: "deepseek",
      endpoint: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "sk-test-deepseek-key",
    });
    assert.equal(await loadActiveProfile(dir), null);
    assert.equal(ctx.loadedConfig.llm.provider, "deepseek");
    assert.equal(ctx.loadedConfig.llm.model, "deepseek-chat");
  } finally {
    for (const [k, v] of Object.entries(prevKeys)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true });
  }
});
