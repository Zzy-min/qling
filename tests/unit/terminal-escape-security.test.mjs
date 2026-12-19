import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { stripTerminalEscapes } from "../../dist/ui-semantics.js";
import { formatStatusLine, resolveGitBranch } from "../../dist/statusline.js";
import { formatTopBar } from "../../dist/tui/shell.js";
import { buildDoctorReport, formatDoctorReport } from "../../dist/doctor.js";
import { buildDefaultConfig } from "../../dist/config.js";
import { buildLocalStatusReport, formatLocalStatusReport } from "../../dist/local-status-report.js";

const ESC = "\x1b";
const ST = `${ESC}\\`;
const BEL = "\x07";

function assertClean(text) {
  assert.doesNotMatch(text, /[\x00-\x08\x0b-\x1f\x7f\x80-\x9f]/);
}

test("batch4: stripTerminalEscapes covers CSI, OSC, DCS, ESC, and C0/C1 controls", () => {
  const cases = [
    [`A${ESC}[31mB${ESC}[0m`, "AB"],
    [`A${ESC}]0;title${BEL}B`, "AB"],
    [`A${ESC}]8;;https://example.invalid${ST}B`, "AB"],
    [`A${ESC}P1;2|payload${ST}B`, "AB"],
    [`A${ESC}Xpayload${ST}B`, "AB"],
    [`A${ESC}^payload${ST}B`, "AB"],
    [`A${ESC}_payload${ST}B`, "AB"],
    [`A\u009b31mB`, "AB"],
    [`A\u009d0;title\u009cB`, "AB"],
    [`A\u0090payload\u009cB`, "AB"],
    [`A${ESC}(BB`, "AB"],
    [`A${ESC}B`, "AB"],
    ["A\x00\x07\x09\rB\nC\x7f", "AB\nC"],
    ["A\u0080\u009cB", "AB"],
    [`A${ESC}[31`, "A"],
    [`A${ESC}]0;unterminated`, "A"],
    [`A${ESC}Punterminated`, "A"],
  ];
  for (const [input, expected] of cases) {
    const stripped = stripTerminalEscapes(input);
    assert.equal(stripped, expected, JSON.stringify(input));
    assert.equal(stripTerminalEscapes(stripped), stripped, "sanitizing must be idempotent");
    assertClean(stripped);
  }

  const unicode = "主分支 main 🌿\n第二行";
  assert.equal(stripTerminalEscapes(unicode), unicode);
});

test("batch4: resolveGitBranch sanitizes malicious HEAD and rejects multiline ref data", () => {
  const root = mkdtempSync(join(tmpdir(), "qling-head-security-"));
  try {
    mkdirSync(join(root, ".git"), { recursive: true });
    const headPath = join(root, ".git", "HEAD");
    writeFileSync(headPath, `ref: refs/heads/main${ESC}[31m${ESC}]0;evil${BEL}\n`, "utf8");
    assert.equal(resolveGitBranch(root), "main");

    writeFileSync(headPath, "ref: refs/heads/main\nINJECTED\n", "utf8");
    assert.equal(resolveGitBranch(root), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("batch4: statusline and TUI branch rendering remove injected controls", () => {
  const branch = `main${ESC}[31m${ESC}]0;evil${BEL}`;
  const status = formatStatusLine({
    model: "model",
    sessionId: "session",
    branch,
    activeTasks: 0,
    tokens: 0,
  });
  assert.match(status, /分支=main/);
  assert.doesNotMatch(status, /evil/);
  assertClean(status);

  const topBar = formatTopBar({
    workspace: "C:/repo",
    model: "model",
    branch,
    width: 240,
  }).join("\n");
  assert.match(topBar, /Git:main/);
  assert.doesNotMatch(topBar, /evil/);
  assertClean(topBar);
});

test("batch4: Doctor report and formatter sanitize injected branch and recommendation controls", async () => {
  const context = {
    workspaceDir: "C:\\repo",
    agentLoop: {
      getSessionId: () => "session",
      getSessionStats: () => ({ sessionId: "session" }),
      getPermissionMode: () => "ask",
    },
  };
  const report = await buildDoctorReport(context, {
    env: {},
    exists: () => true,
    gitBranch: () => `main${ESC}[31m${ESC}]0;evil${BEL}`,
    nodeVersion: "22.0.0",
    daemonProbe: async () => ({ ok: true, detail: "running" }),
    ollamaProbe: async () => ({ ok: false, detail: "offline" }),
  });
  report.recommendations.push(`recommendation${ESC}Ppayload${ST}`);
  const git = report.checks.find((check) => check.id === "git");
  assert.equal(git?.detail, "branch=main");
  const text = formatDoctorReport(report).join("\n");
  assert.doesNotMatch(text, /evil|payload/);
  assertClean(text);
});

test("batch4: local status sanitizes injected branch and final rendered lines", async () => {
  const root = mkdtempSync(join(tmpdir(), "qling-local-status-security-"));
  try {
    const config = buildDefaultConfig();
    config.runtime.workspace_dir = root;
    config.runtime.file_state_dir = root;
    config.runtime.file_cache_dir = join(root, "cache");
    const report = await buildLocalStatusReport(config, {
      gitBranch: () => `main${ESC}[31m${ESC}]0;evil${BEL}`,
    });
    assert.equal(report.branch, "main");
    report.model = `model${ESC}_payload${ST}`;
    const text = formatLocalStatusReport(report).join("\n");
    assert.match(text, /branch=main/);
    assert.doesNotMatch(text, /evil|payload/);
    assertClean(text);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
