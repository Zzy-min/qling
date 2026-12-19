import test from "node:test";

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import syncFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";

import { ALL_TOOLS, buildToolRegistry, createToolDispatcher } from "../../dist/tools/index.js";
import { runWithRuntimeRoots } from "../../dist/runtime-paths.js";
import { selectToolsForRequest } from "../../dist/harness/tool-capability.js";

test("already canceled calls never reach controllers, catalog calls receive the combined signal", async () => {
  const parent = new AbortController(), call = new AbortController();
  let received, ran = false;
  const registry = {
    getCatalogTool: () => ({ serverName: "demo", name: "list" }),
    callTool: async (_server, _tool, _args, signal) => { received = signal; return { output: "ok" }; },
  };
  const dispatch = createToolDispatcher({
    signal: () => parent.signal,
    computerUse: { execute: async () => { ran = true; return { output: "" }; } },
    mcpRegistry: registry,
    mcpInnerCallGate: (server, tool, args, signal) => registry.callTool(server, tool, args, signal),
  });
  await dispatch({ id: "a", name: "use_tool", arguments: { name: "demo", arguments: {} } }, call.signal);
  parent.abort();
  assert.equal(received?.aborted, true);
  const canceled = await dispatch({ id: "b", name: "computer_use", arguments: {} }, call.signal);
  assert.equal(ran, false);
  assert.equal(canceled.error.code, "TOOL_CANCELED");
});

test("dispatcher does not search PATH for desktop drivers on unrelated requests", async (t) => {
  const original = syncFs.existsSync;
  const probes = [];
  const spy = t.mock.method(syncFs, "existsSync", file => {
    if (/cua-driver(?:\.exe)?$/i.test(String(file))) probes.push(file);
    return original(file);
  });
  syncBuiltinESMExports();
  try {
    const dispatch = createToolDispatcher({ allowedNames: new Set(["read"]) });
    const reply = await dispatch({ name: "computer_use", id: "deny", arguments: {} });
    assert.equal(reply.error.code, "TOOL_NOT_ALLOWED");
    await dispatch.close();
    assert.equal(probes.length, 0);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

test("closing an idle dispatcher prevents later desktop startup", async () => {
  const dispatch = createToolDispatcher({
    computerUseConfig: { enabled: true, driverPath: "", stateDir: os.tmpdir() },
  });
  await dispatch.close();
  const response = await dispatch({ name: "computer_use", id: "late", arguments: { action: "invalid" } });
  assert.match(response.output, /COMPUTER_USE_CLOSED/);
});

test("only registered names resolve to built-in handlers", async () => {
  const dispatch = createToolDispatcher();
  for (const name of ["constructor", "toString", "__proto__"]) {
    const reply = await dispatch({ name, id: name, arguments: {} });
    assert.equal(reply.error?.code, "TOOL_NOT_FOUND");
  }
});

test("tool registry: static disable takes effect", () => {
  const tools = buildToolRegistry({
    staticEnabled: {
      bash: false,
      read: true,
    },
  });
  const names = tools.map((t) => t.name);
  assert.equal(names.includes("bash"), false);
  assert.equal(names.includes("read"), true);
});

test("tool registry: runtime/channel layers are merged with overwrite-by-name", () => {
  const tools = buildToolRegistry({
    runtimeInjected: [{ name: "foo", description: "runtime", parameters: {} }],
    channelContextual: [{ name: "foo", description: "channel", parameters: {} }],
  });
  const foo = tools.find((t) => t.name === "foo");
  assert.ok(foo);
  assert.equal(foo.description, "channel");
});

test("tool registry: allowlist filters every registry layer", () => {
  const tools = buildToolRegistry({
    allowedNames: new Set(["read", "channel_only"]),
    runtimeInjected: [{ name: "runtime_only", description: "runtime", parameters: {} }],
    channelContextual: [{ name: "channel_only", description: "channel", parameters: {} }],
  });
  assert.deepEqual(tools.map((tool) => tool.name), ["read", "channel_only"]);
});

test("tool dispatcher: allowlist rejects a known but unavailable tool", async () => {
  const dispatch = createToolDispatcher({ allowedNames: new Set(["read"]) });
  const result = await dispatch({ id: "call-1", name: "bash", arguments: { command: "echo unsafe" } });
  assert.equal(result.tool_call_id, "call-1");
  assert.equal(result.is_error, true);
  assert.match(result.output, /not allowed/i);
});

test("tool dispatcher: concurrent agents resolve relative paths in isolated runtime contexts", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qling-tool-context-"));
  const left = path.join(root, "left");
  const right = path.join(root, "right");
  await fs.mkdir(left);
  await fs.mkdir(right);
  await fs.writeFile(path.join(left, "same.txt"), "LEFT");
  await fs.writeFile(path.join(right, "same.txt"), "RIGHT");
  const dispatch = createToolDispatcher({ allowedNames: new Set(["read"]) });
  try {
    const [leftResult, rightResult] = await Promise.all([
      runWithRuntimeRoots({ workspaceDir: left, fileCacheDir: left, fileStateDir: left }, () => dispatch({ id: "left", name: "read", arguments: { path: "same.txt" } })),
      runWithRuntimeRoots({ workspaceDir: right, fileCacheDir: right, fileStateDir: right }, () => dispatch({ id: "right", name: "read", arguments: { path: "same.txt" } })),
    ]);
    assert.match(leftResult.output, /LEFT/);
    assert.match(rightResult.output, /RIGHT/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("tool registry: includes subtask tool in static layer", () => {
  const tools = buildToolRegistry();
  const names = tools.map((t) => t.name);
  assert.equal(names.includes("subtask"), true);
});

test("tool registry: includes browser_act in static layer", () => {
  const tools = buildToolRegistry();
  const names = tools.map((t) => t.name);
  assert.equal(names.includes("browser_act"), true);
});

test("tool registry: includes code_symbols in static layer", () => {
  const tools = buildToolRegistry();
  const names = tools.map((t) => t.name);
  assert.equal(names.includes("code_symbols"), true);
});

test("tool registry: includes lsp in static layer", () => {
  const tools = buildToolRegistry();
  const names = tools.map((t) => t.name);
  assert.equal(names.includes("lsp"), true);
});

test("tool registry: includes repository intelligence tools", () => {
  const names = buildToolRegistry().map((tool) => tool.name);
  assert.equal(names.includes("repo_map"), true);
  assert.equal(names.includes("repo_query"), true);
  assert.equal(names.includes("impact_analysis"), true);
});

test("tool registry: verify remains in the reliability core tool set", () => {
  const names = selectToolsForRequest(ALL_TOOLS, "unrelated request", 1).map((tool) => tool.name);
  assert.ok(names.includes("verify"));
  assert.ok(names.includes("bg_reconcile"));
});
