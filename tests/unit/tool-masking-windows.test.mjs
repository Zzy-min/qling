import test from "node:test";
import assert from "node:assert/strict";

import {
  checkPlanModeToolGate,
  isBashCommandReadOnly,
} from "../../dist/agent/tool-masking.js";

test("batch4: win32 plan mode rejects bare executables resolved through cmd cwd", () => {
  const context = { platform: "win32", cwd: "C:\\work\\repo" };
  for (const command of ["git status", "ls -la", "echo hello", "where git"]) {
    assert.equal(isBashCommandReadOnly(command, context), false, command);
    assert.equal(
      checkPlanModeToolGate("bash", { command }, "plan", false, context).allowed,
      false,
      command,
    );
  }
});

test("batch4: win32 plan mode rejects relative and workspace-local absolute executables", () => {
  const context = { platform: "win32", cwd: "C:\\work\\repo" };
  for (const command of [
    ".\\git.exe status",
    "C:\\work\\repo\\git.exe status",
    "C:\\work\\repo\\tools\\git.exe status",
  ]) {
    assert.equal(isBashCommandReadOnly(command, context), false, command);
  }
});

test("batch4: win32 plan mode permits only external absolute read-only executables", () => {
  const context = { platform: "win32", cwd: "C:\\work\\repo" };
  assert.equal(isBashCommandReadOnly("C:\\Tools\\git.exe status", context), true);
  assert.equal(isBashCommandReadOnly("C:/Tools/git.exe log --oneline -n 5", context), true);
  assert.equal(
    checkPlanModeToolGate(
      "bash",
      { command: "C:\\Tools\\git.exe status" },
      "plan",
      false,
      context,
    ).allowed,
    true,
  );
});

test("batch4: platform-neutral and non-plan classifier behavior remains unchanged", () => {
  assert.equal(isBashCommandReadOnly("git status"), true);
  assert.equal(isBashCommandReadOnly("git status", { platform: "linux", cwd: "/repo" }), true);
  assert.equal(
    checkPlanModeToolGate(
      "bash",
      { command: "git status" },
      "agent",
      false,
      { platform: "win32", cwd: "C:\\work\\repo" },
    ).allowed,
    true,
  );
});
