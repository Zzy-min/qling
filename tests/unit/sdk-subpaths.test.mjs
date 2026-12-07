import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateSdkExports } from "../../scripts/validate-sdk-exports.mjs";
import { buildSdkPackage } from "../../scripts/build-sdk-package.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("all 6 SDK subpaths expose runtime symbols cleanly", async () => {
  const [llm, metrics, mcp, mission, guard, channels] = await Promise.all([
    import(pathToFileURL(resolve(root, "dist/sdk/llm.js")).href),
    import(pathToFileURL(resolve(root, "dist/sdk/metrics.js")).href),
    import(pathToFileURL(resolve(root, "dist/sdk/mcp.js")).href),
    import(pathToFileURL(resolve(root, "dist/sdk/mission.js")).href),
    import(pathToFileURL(resolve(root, "dist/sdk/guard.js")).href),
    import(pathToFileURL(resolve(root, "dist/sdk/channels.js")).href),
  ]);

  assert.equal(typeof llm.LlmHttpClient, "function");
  assert.equal(typeof llm.resolveActiveLlm, "function");
  assert.ok(Array.isArray(llm.listProviderPresets()) && llm.listProviderPresets().length > 0);

  const ledger = new metrics.TaskCostLedger();
  assert.equal(typeof ledger.recordUsage, "function");
  assert.equal(typeof ledger.summarizeTask, "function");

  assert.equal(typeof mcp.MCPRegistry, "function");
  assert.equal(typeof mcp.loadMcpStore, "function");

  assert.equal(typeof mission.MissionManager, "function");
  assert.equal(typeof mission.formatAgUiSseFrame, "function");

  const ks = new guard.KillSwitchController();
  assert.equal(typeof ks.getState, "function");
  assert.equal(ks.getState().active, false);
  assert.equal(typeof guard.evaluateGovernanceGate, "function");

  assert.equal(typeof channels.FeishuWebhookChannel, "function");
  assert.equal(typeof channels.FeishuWsChannel, "function");
  assert.equal(typeof channels.buildFeishuInteractiveCard, "function");
});

test("validateSdkExports passes on repo with zero banned ABI/UI/OTel imports", async () => {
  const res = await validateSdkExports(root);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(Object.keys(res.subpaths).sort(), [
    "./channels",
    "./guard",
    "./llm",
    "./mcp",
    "./metrics",
    "./mission",
  ]);
  assert.deepEqual(res.allExternalPackages, ["axios", "jose"]);
});

test("validateSdkExports rejects subpaths importing better-sqlite3 or playwright", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qling-sdk-neg-"));
  try {
    await mkdir(join(dir, "dist/sdk"), { recursive: true });
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "fixture",
        version: "1.0.0",
        exports: {
          ".": "./dist/sdk.js",
          "./bad-sqlite": {
            types: "./dist/sdk/bad-sqlite.d.ts",
            import: "./dist/sdk/bad-sqlite.js",
          },
          "./bad-pw": {
            types: "./dist/sdk/bad-pw.d.ts",
            import: "./dist/sdk/bad-pw.js",
          },
        },
      })
    );
    await writeFile(join(dir, "dist/sdk/bad-sqlite.js"), 'import "better-sqlite3";\n');
    await writeFile(join(dir, "dist/sdk/bad-sqlite.d.ts"), "export {};\n");
    await writeFile(join(dir, "dist/sdk/bad-pw.js"), 'import { chromium } from "playwright";\n');
    await writeFile(join(dir, "dist/sdk/bad-pw.d.ts"), "export {};\n");

    const res = await validateSdkExports(dir);
    assert.ok(res.errors.length >= 2);
    const joined = res.errors.join("\n");
    assert.match(joined, /better-sqlite3/);
    assert.match(joined, /playwright/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildSdkPackage emits standalone zero-ABI package with axios/jose-only dependencies", async () => {
  const tmpOut = await mkdtemp(join(root, ".tmp-sdk-"));
  try {
    const built = await buildSdkPackage(root, tmpOut);
    assert.equal(built.subpaths.length, 6);
    assert.deepEqual(Object.keys(built.dependencies).sort(), ["axios", "jose"]);

    const sdkPkg = JSON.parse(await readFile(join(tmpOut, "package.json"), "utf8"));
    assert.equal(sdkPkg.name, "@qlingzzy/qling-sdk");
    assert.deepEqual(Object.keys(sdkPkg.dependencies).sort(), ["axios", "jose"]);
    assert.equal(sdkPkg.dependencies["better-sqlite3"], undefined);
    assert.equal(sdkPkg.dependencies["@ast-grep/napi"], undefined);
    assert.equal(sdkPkg.dependencies.playwright, undefined);
    assert.equal(sdkPkg.dependencies.react, undefined);
    assert.equal(sdkPkg.dependencies.zod, undefined);

    for (const sub of ["llm", "metrics", "mcp", "mission", "guard", "channels"]) {
      const target = join(tmpOut, "dist", "sdk", `${sub}.js`);
      assert.ok(existsSync(target), `missing built subpath: ${target}`);
      const mod = await import(pathToFileURL(target).href);
      assert.ok(Object.keys(mod).length > 0);
    }
  } finally {
    await rm(tmpOut, { recursive: true, force: true });
  }
});
