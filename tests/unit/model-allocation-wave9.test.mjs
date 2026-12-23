import assert from "node:assert/strict";
import test from "node:test";
import { resolveModelCapabilities, inferModelTier } from "../../dist/providers/presets.js";
import { resolveRoleModel } from "../../dist/config.js";
import { sanitizeMessagesForModelHandoff } from "../../dist/agent/provider-session-controller.js";
import { SwarmOrchestrator } from "../../dist/agents/swarm-router.js";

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
