import test from "node:test";
import assert from "node:assert/strict";
import module from "node:module";
import { spawnSync } from "node:child_process";

test("adapting a web alias for a provider does not mutate the original tool schema", async () => {
  const m = await import("../../dist/tools/manifest.js");
  for (const [alias, original] of [[m.webSearchTool, m.deepseekSearchTool], [m.webFetchTool, m.deepseekFetchTool]]) {
    const field = Object.values(alias.parameters.properties)[0];
    const previous = field.description;
    const before = structuredClone(original.parameters);
    try {
      field.description = "provider-specific hint";
      assert.deepEqual(original.parameters, before);
    } finally { field.description = previous; }
  }
});

test("model and validation metadata agree on parameter types and read window", async () => {
  const manifest = await import("../../dist/tools/manifest.js");
  for (const tool of Object.values(manifest)) {
    for (const [name, spec] of Object.entries(tool.paramSchema ?? {})) {
      assert.equal(tool.parameters.properties[name].type, spec.type, tool.name + "." + name);
    }
  }
  const read = manifest.readTool;
  assert.ok(read.parameters.properties.limit.description.includes("default: " + read.paramSchema.limit.default));
});

for (const flag of ["--help", "--version"]) test("CLI " + flag + " avoids Agent, dotenv and remote channels", {
  skip: typeof module.registerHooks !== "function" && "requires Node module hooks",
}, () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { registerHooks } from "node:module";
    registerHooks({ load(url, context, next) {
      if (/[/]((slack|telegram)-channel|agent-loop)[.]js$|[/]dotenv[/]/.test(url)) throw Error("unexpected CLI load: " + url);
      return next(url, context);
    }});
    process.argv = ["node", "qling", "${flag}"];
    await import("./dist/index.js");
  `], { encoding: "utf8", timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /qling/i);
});

test("Markdown preview does not load the binary document engine", {
  skip: typeof module.registerHooks !== "function" && "requires Node module hooks",
}, async t => {
  const hooks = module.registerHooks({ load(url, context, next) {
    assert.ok(!url.endsWith("/documents/parser.js"), "unexpected binary parser load");
    return next(url, context);
  }});
  t.after(() => hooks.deregister());
  const { previewDesktopDocument } = await import("../../dist/desktop/document-preview-service.js");
  const preview = await previewDesktopDocument(process.cwd(), undefined, "README.md");
  assert.equal(preview.format, "markdown");
});

test("listing and rejecting tools require no execution modules; an allowed invocation loads its handler", {
  skip: typeof module.registerHooks !== "function" && "requires Node module hooks",
}, async t => {
  const loaded = new Set();
  const hooks = module.registerHooks({
    load(url, context, next) {
      const match = url.match(/\/dist\/tools\/([^/]+)\.js$/);
      if (match) loaded.add(match[1]);
      return next(url, context);
    },
  });
  t.after(() => hooks.deregister());
  const { buildToolRegistry, createToolDispatcher } = await import("../../dist/tools/index.js");
  assert.ok(buildToolRegistry().some(tool => tool.name === "read"));
  const denied = createToolDispatcher({ allowedNames: new Set() });
  const call = { id: "r", name: "read", arguments: { path: "package.json", limit: 2 } };
  assert.equal((await denied(call)).error.code, "TOOL_NOT_ALLOWED");
  for (const name of ["read", "verify", "vision-analyze", "browser-act", "lsp", "subtask"]) {
    assert.ok(!loaded.has(name), name + " loaded before dispatch");
  }
  const result = await createToolDispatcher()(call);
  assert.match(result.output, /qling/);
  assert.ok(loaded.has("read"));
  assert.ok(!loaded.has("browser-act"));
});
