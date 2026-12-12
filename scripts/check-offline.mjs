import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

if (!process.env.npm_execpath || !process.argv[2]) throw Error("npm run check:offline -- <core.tgz>");
const cwd = await mkdtemp(join(tmpdir(), "qling-empty-cache-"));
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
  HOME: cwd, USERPROFILE: cwd, TEMP: cwd, TMP: cwd, QLING_FILE_STATE_DIR: join(cwd, "state") };
const run = args => execFileSync(process.execPath, args, { cwd, env, stdio: "inherit", timeout: 120000 });
try {
  run([process.env.npm_execpath, "install", "--prefix", cwd, "--cache", join(cwd, "cache"),
    "--offline", "--ignore-scripts", "--no-fund", "--no-audit", ...process.argv.slice(2).map(file => resolve(file))]);
  run(["node_modules/@qlingzzy/qling/dist/index.js", "--version"]);
  run(["--input-type=module", "-e", `
    import {createRequire} from 'node:module';
    import {AgentLoop} from '@qlingzzy/qling';
    import assert from 'node:assert/strict';
    const load = createRequire(import.meta.resolve('@qlingzzy/qling'));
    const db = new (load('better-sqlite3'))(':memory:');
    assert.equal(db.prepare('select 1 as ok').get().ok, 1);
    db.close();
    assert.equal(typeof AgentLoop, 'function');
    await import('@qlingzzy/qling/runtime/tui/streaming-repl.js');
    await import('@qlingzzy/qling/runtime/desktop/session-supervisor.js');
    if (process.argv[1] === "full") {
      for (const id of ["channels","eval","computer-use","documents","dashboard"]) {
        await import("@qlingzzy/qling-" + id);
      }
      console.log("All five optional packages loaded");
    }
    console.log('offline core, SQLite, TUI and Desktop supervisor OK');
  `, process.argv.length === 8 ? "full" : "core"]);
} finally {
  await rm(cwd, {recursive:true, force:true, maxRetries:3});
}
