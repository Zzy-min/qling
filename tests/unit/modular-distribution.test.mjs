import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

test("SDK root doesn't pull benchmark fixtures into production consumers", async () => {
  const sdk = await import("../../dist/sdk.js");
  assert.equal(typeof sdk.AgentLoop, "function");
  assert.equal("runEvalSuite" in sdk, false);
});

test("isolated core runs without add-ons and restores each installed implementation", async t => {
  const { buildModules } = await import("../../scripts/build-modules.mjs");
  const dir = mkdtempSync(join(process.cwd(), ".tmp-modules-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modules = await buildModules(dir);
  let core = modules.core;
  for (const file of ["dashboard-server.js", "dashboard-web/index.html", "eval/runner.js",
    "channels/telegram-channel.js", "documents/parser.js", "computer-use/controller.js"]) {
    assert.equal(existsSync(join(core, "dist", file)), false, file);
  }
  const run = source => {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
      cwd: core, timeout: 30000, encoding: "utf8",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir },
    });
    assert.equal(child.status, 0, child.stderr);
  };
  run(`
    import assert from "node:assert/strict";
    import { createToolDispatcher } from "@qlingzzy/qling";
    await import("./dist/daemon.js");
    await import("./dist/tui/streaming-repl.js");
    await import("./dist/desktop/document-preview-service.js");
    const d = createToolDispatcher();
    const r = await d({ id:"t", name:"computer_use", arguments:{ action:"list_windows" } });
    assert.equal(r.is_error, true);
    assert.match(r.output, /qling-computer-use/);
    await d.close();
  `);
  const { mkdir, rename } = await import("node:fs/promises");
  const parent = join(dir, "node_modules", "@qlingzzy");
  await mkdir(parent, { recursive: true });
  for (const [id, path] of Object.entries(modules)) {
    if (id !== "core") await rename(path, join(parent, "qling-" + id));
  }
  await rename(core, join(parent, "qling"));
  core = join(parent, "qling");
  run(`
    import assert from "node:assert/strict";
    import { DashboardServer } from "@qlingzzy/qling-dashboard";
    import { parseDocument } from "@qlingzzy/qling-documents";
    import { ComputerUseController } from "@qlingzzy/qling-computer-use";
    import { resolveRunModeChannel } from "@qlingzzy/qling-channels";
    import { buildEvalSmokeTasks } from "@qlingzzy/qling-eval";
    import { createToolDispatcher } from "@qlingzzy/qling";
    import { access } from "node:fs/promises";
    await import("@qlingzzy/qling-eval/runtime/eval/swebench-runner.js");
    const d = createToolDispatcher({computerUseConfig:{enabled:false,driverPath:"",stateDir:process.cwd()}});
    const result = await d({id:"t",name:"computer_use",arguments:{action:"list_windows"}});
    assert.equal(JSON.parse(result.output).code, "COMPUTER_USE_DISABLED");
    await d.close();
    for (const file of ["index.html","assets/dashboard.js","assets/dashboard.css"]) {
      await access("../qling-dashboard/dist/dashboard-web/" + file);
    }
    await access("../qling-documents/scripts/doc_engine.py");
    assert.ok((await parseDocument("skills/qling.md")).nodes.length);
    for (const fn of [DashboardServer, parseDocument, ComputerUseController]) assert.equal(typeof fn, "function");
    assert.ok(buildEvalSmokeTasks().length > 0);
    assert.equal(resolveRunModeChannel("run", {default:"telegram", telegram:{token:"fake"}}).name, "telegram");
  `);
});
