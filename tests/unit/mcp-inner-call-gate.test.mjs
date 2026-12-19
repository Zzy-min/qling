import test from "node:test";
import assert from "node:assert/strict";

import { ApprovalGate } from "../../dist/guard/approval.js";
import { HookManager, ToolPipeline } from "../../dist/pipeline/hooks.js";
import { createMcpInnerCallGate } from "../../dist/mcp/inner-call-gate.js";
import { createToolDispatcher } from "../../dist/tools/index.js";
import { executeMcpProgram } from "../../dist/mcp/code-execution-bridge.js";

function definition(name, readOnly = false) {
  return { name, description: name, parameters: {}, readOnly, destructive: !readOnly };
}

function catalogTool(fullName) {
  const readOnly = fullName.endsWith("__read");
  const [serverName, toolName] = fullName.slice("mcp__".length).split(/__(.*)/s);
  return {
    serverName,
    name: toolName,
    description: fullName,
    inputSchema: {},
    annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly },
  };
}

let harnessSequence = 0;

function harness({ defaultDecision = "allow", rules = [], channel = null, isToolAllowed } = {}) {
  const sessionId = `session-test-${++harnessSequence}`;
  const calls = [];
  const registry = {
    getCatalogTool: (fullName) => catalogTool(fullName),
    callTool: async (serverName, toolName, args) => {
      calls.push({ serverName, toolName, args });
      return { tool_call_id: "registry", output: "ok", is_error: false };
    },
  };
  const guard = {
    enabled: false,
    permissions: { default: defaultDecision, rules },
    rate_limit: { enabled: false, max_per_minute: 1000 },
  };
  const hookManager = new HookManager([
    definition("mcp__fs__write"),
    definition("mcp__fs__read", true),
  ], guard);
  const pipeline = new ToolPipeline([
    definition("mcp__fs__write"),
    definition("mcp__fs__read", true),
  ], hookManager);
  const gate = createMcpInnerCallGate({
    pipeline,
    approvalGate: new ApprovalGate(),
    channel: () => channel,
    sessionId: () => sessionId,
    registry: () => registry,
    isToolAllowed,
  });
  return { calls, gate, hookManager, pipeline, registry };
}

test("batch2: resolved inner tool name is checked against the session allowlist", async () => {
  const { gate, calls } = harness({ isToolAllowed: (name) => name !== "mcp__fs__write" });
  const result = await gate("fs", "write", {}, undefined, "outer");
  assert.equal(result.error?.code, "TOOL_NOT_ALLOWED");
  assert.equal(calls.length, 0);
});

test("batch2: inner deny rule blocks before registry.callTool", async () => {
  const { gate, calls } = harness({
    rules: [{ tool_pattern: "mcp__fs__write", decision: "deny" }],
  });
  const result = await gate("fs", "write", { path: "x" }, undefined, "outer");
  assert.equal(result.is_error, true);
  assert.match(result.output, /权限拒绝|deny|denied/i);
  assert.equal(calls.length, 0);
});

test("batch2: inner approval is scoped to the real tool and re-enters once", async () => {
  const requests = [];
  const channel = {
    requestApproval: async (request) => {
      requests.push(request);
      return { requestId: request.id, decision: "allow", timestamp: Date.now() };
    },
  };
  const { gate, calls } = harness({
    rules: [{ tool_pattern: "mcp__fs__write", decision: "ask" }],
    channel,
  });
  const result = await gate("fs", "write", { path: "x" }, undefined, "outer");
  assert.equal(result.is_error, false, result.output);
  assert.equal(calls.length, 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].toolName, "mcp__fs__write");
  assert.deepEqual(requests[0].arguments, { path: "x" });
  assert.match(requests[0].id, /^outer#mcp\d+$/);
});

test("batch2: denied or missing approval channels fail closed", async () => {
  const deniedChannel = {
    requestApproval: async (request) => ({ requestId: request.id, decision: "deny", timestamp: Date.now() }),
  };
  const denied = harness({
    rules: [{ tool_pattern: "mcp__fs__write", decision: "ask" }],
    channel: deniedChannel,
  });
  const deniedResult = await denied.gate("fs", "write", {}, undefined, "outer");
  assert.equal(deniedResult.error?.code, "APPROVAL_DENIED");
  assert.equal(denied.calls.length, 0);

  const missing = harness({ rules: [{ tool_pattern: "mcp__fs__write", decision: "ask" }] });
  const missingResult = await missing.gate("fs", "write", {}, undefined, "outer");
  assert.equal(missingResult.error?.code, "APPROVAL_CHANNEL_MISSING");
  assert.equal(missing.calls.length, 0);
});

test("batch2: concurrent inner approvals receive distinct identities", async () => {
  const requests = [];
  const channel = {
    requestApproval: async (request) => {
      requests.push(request);
      return { requestId: request.id, decision: "allow", timestamp: Date.now() };
    },
  };
  const { gate, calls } = harness({
    rules: [{ tool_pattern: "mcp__fs__write", decision: "ask" }],
    channel,
  });
  await Promise.all([
    gate("fs", "write", { value: 1 }, undefined, "outer"),
    gate("fs", "write", { value: 2 }, undefined, "outer"),
  ]);
  assert.equal(calls.length, 2);
  assert.equal(new Set(requests.map((request) => request.id)).size, 2);
});

test("batch2: Plan Mode evaluates the inner readOnlyHint", async () => {
  const { gate, calls, hookManager } = harness();
  hookManager.setPlanMode(true);
  const write = await gate("fs", "write", {}, undefined, "outer");
  assert.equal(write.is_error, true);
  assert.equal(calls.length, 0);

  const read = await gate("fs", "read", {}, undefined, "outer");
  assert.equal(read.is_error, false, read.output);
  assert.equal(calls.length, 1);
});

test("batch2: dispatcher fails closed without a gate and uses an injected gate when present", async () => {
  const registry = {
    getCatalogTool: (fullName) => catalogTool(fullName),
    callTool: async () => ({ output: "direct", is_error: false }),
  };
  const call = {
    id: "outer",
    name: "use_tool",
    arguments: { name: "mcp__fs__write", arguments: {} },
  };
  const missing = await createToolDispatcher({ mcpRegistry: registry })(call);
  assert.equal(missing.error?.code, "MCP_INNER_GATE_MISSING");

  let gated = 0;
  const allowed = await createToolDispatcher({
    mcpRegistry: registry,
    mcpInnerCallGate: async () => {
      gated += 1;
      return { output: "gated", is_error: false };
    },
  })(call);
  assert.equal(allowed.output, "gated");
  assert.equal(gated, 1);
});

test("batch2: code execution requires an inner caller and keeps model allowlist as an intersection", async () => {
  const registry = { callTool: async () => ({ output: "direct", is_error: false }) };
  const code = 'return await mcp.call("fs", "write", {});';
  const missing = await executeMcpProgram(code, { registry });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /MCP_INNER_GATE_MISSING/);

  let calls = 0;
  const callTool = async () => {
    calls += 1;
    return { output: "ok", is_error: false };
  };
  const blocked = await executeMcpProgram(code, {
    registry,
    callTool,
    allowedTools: ["other__tool"],
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /not allowlisted/);
  assert.equal(calls, 0);

  const allowed = await executeMcpProgram(code, {
    registry,
    callTool,
    allowedTools: ["fs__write"],
  });
  assert.equal(allowed.ok, true, allowed.error);
  assert.equal(calls, 1);
});
