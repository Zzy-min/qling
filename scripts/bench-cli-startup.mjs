// Compare whole CLI subprocesses with the audited release, not just a graph microbenchmark.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
const base = "7e53a982c7fbc9f31d9978c0ed94bbeaef4694b1";
const cwd = mkdtempSync(resolve(".tmp-qling-benchmark-"));
try {
  const archive = execFileSync("git", ["archive", base, "src", "tsconfig.json", "package.json"], { maxBuffer: 64 << 20 });
  execFileSync("tar", ["-xf", "-"], { cwd, input: archive });
  execFileSync(process.execPath, [resolve("node_modules/typescript/bin/tsc")], { cwd, stdio: "inherit" });
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, USERPROFILE: cwd,
    HOME: cwd, QLING_FILE_STATE_DIR: join(cwd, "state"), QLING_WORKSPACE_DIR: cwd };
  for (const command of ["--version", "--help"]) {
    const times = [[], []];
    const paths = [join(cwd, "dist/index.js"), resolve("dist/index.js")];
    for (let i = -2; i < 9; i++) {
      const output = [];
      for (const index of i % 2 ? [1,0] : [0,1]) {
        const start = performance.now();
        output[index] = execFileSync(process.execPath, [paths[index], command], {
          env, cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000,
        });
        if (i >= 0) times[index].push(performance.now() - start);
      }
      assert.ok(output[0].trim().length);
      assert.equal(output[1], output[0]);
    }
    const [oldMs, newMs] = times.map(samples => samples.sort((a,b) => a-b)[4]);
    console.log(JSON.stringify({base, command, samples: 9, oldMs, newMs, speedup: oldMs/newMs}));
  }
} finally {
  rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
}
