import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { guardConfigFromEnv, loadQlingConfig } from "../../dist/config.js";
import { FullscreenRenderer } from "../../dist/tui/fullscreen.js";
import { getActiveThemeId, setTheme } from "../../dist/tui/theme.js";

const REPO = path.resolve(import.meta.dirname, "../..");

test("W8 invariant: isActionBlocked contradiction is completely removed", () => {
  for (const rel of [
    "src/agent/run-efficiency.ts",
    "src/agent/loop-tool-batch.ts",
    "src/agent/tool-orchestrator.ts",
  ]) {
    const content = fs.readFileSync(path.join(REPO, rel), "utf8");
    assert.equal(content.includes("isActionBlocked"), false, `${rel} must not contain isActionBlocked`);
    assert.equal(content.includes("blockedActionFingerprints"), false, `${rel} must not contain blockedActionFingerprints`);
    assert.equal(content.includes("EFFICIENCY_ACTION_BLOCKED"), false, `${rel} must not contain EFFICIENCY_ACTION_BLOCKED`);
  }
});

test("W8 invariant: loadQlingConfig honors explicit --file-cache-dir outside file_state_dir", async () => {
  const tmpState = path.join(os.tmpdir(), "qling-w8-state");
  const tmpCache = path.join(os.tmpdir(), "qling-w8-explicit-cache");
  const loaded = await loadQlingConfig(
    { fileStateDir: tmpState, fileCacheDir: tmpCache, noWorkspace: true },
    { env: {} },
  );
  assert.equal(path.resolve(loaded.config.runtime.file_cache_dir), path.resolve(tmpCache));
});

test("W8 invariant: guardConfigFromEnv uses unified parseEnvValue and duplicate parsers are removed", () => {
  const cfgSrc = fs.readFileSync(path.join(REPO, "src/config.ts"), "utf8");
  assert.equal(/function\s+parseBoolean\s*\(/.test(cfgSrc), false);
  assert.equal(/function\s+parseNumber\s*\(/.test(cfgSrc), false);
  assert.equal(/function\s+parseStringArray\s*\(/.test(cfgSrc), false);

  const g = guardConfigFromEnv({
    QLING_GUARD_ENABLED: "true",
    QLING_GUARD_RATE_LIMIT_MAX_PER_MINUTE: "42",
    QLING_GUARD_REDACTION_PATTERNS: "a, b, c",
  });
  assert.equal(g.enabled, true);
  assert.equal(g.rate_limit.max_per_minute, 42);
  assert.deepEqual(g.redaction.patterns, ["a", "b", "c"]);
});

test("W8 invariant: FullscreenRenderer invalidates body caches on theme switch", () => {
  const prevTheme = getActiveThemeId();
  const chunks = [];
  try {
    setTheme("dark");
    const renderer = new FullscreenRenderer(
      { workspace: "qling", model: "test", mode: "agent", permission: "ask", tokens: "0", status: "idle" },
      { stdinTTY: true, stdoutTTY: true, columns: 100, rows: 30, colorMode: "truecolor" },
      { write: (s) => chunks.push(s) },
    );
    renderer.start();
    renderer.appendAssistant("Hello theme check");
    chunks.length = 0;
    setTheme("light");
    renderer.updateChrome({ status: "idle" });
    assert.ok(chunks.join("").length > 0, "theme switch must repaint body and chrome");
    renderer.stop();
  } finally {
    setTheme(prevTheme);
  }
});

test("W8 invariant: daemon.ts constructs missionScheduler before heartbeatRunner.start()", () => {
  const daemonSrc = fs.readFileSync(path.join(REPO, "src/daemon.ts"), "utf8");
  const schedIdx = daemonSrc.indexOf("const missionScheduler = new DaemonMissionScheduler");
  const startIdx = daemonSrc.indexOf("heartbeatRunner?.start()");
  assert.ok(schedIdx > 0 && startIdx > schedIdx, "missionScheduler must be declared before heartbeatRunner?.start()");
});
