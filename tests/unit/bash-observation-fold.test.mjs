import assert from "node:assert/strict";
import test from "node:test";

import {
  observationKey,
  supersedeStaleObservations,
} from "../../dist/context-tool-hygiene.js";

function bashCall(id, command, extra = {}) {
  return {
    id,
    type: "function",
    function: { name: "bash", arguments: JSON.stringify({ command, ...extra }) },
  };
}

function bashPair(id, command, content) {
  return [
    { role: "assistant", content: "", tool_calls: [bashCall(id, command)] },
    { role: "tool", tool_call_id: id, content },
  ];
}

test("observationKey folds idempotent bash commands", () => {
  const key = observationKey(bashCall("a", "git status"));
  assert.ok(key, "git status 应可折叠");
  assert.match(key, /^bash:/);
  // 大小写与多余空白归一化后应得到同一个键。
  assert.equal(key, observationKey(bashCall("b", "  GIT   status  ")));
});

test("observationKey ignores commands that can change state", () => {
  // 这些命令每次执行都可能产生新结果，折叠会把真实变化误判成重复。
  for (const command of [
    "npm test",
    "npx tsc",
    "node build.js",
    "git commit -m x",
    "git push",
    "rm -rf dist",
    "echo hi > out.txt",
    "curl https://example.com",
    "npm install",
  ]) {
    assert.equal(observationKey(bashCall("x", command)), null, `不应折叠: ${command}`);
  }
});

test("observationKey keeps different cwd apart", () => {
  const a = observationKey(bashCall("a", "ls", { cwd: "src" }));
  const b = observationKey(bashCall("b", "ls", { cwd: "tests" }));
  assert.ok(a && b);
  assert.notEqual(a, b, "不同工作目录是不同观察对象");
});

test("supersedeStaleObservations folds repeated idempotent bash output", () => {
  const messages = [
    { role: "user", content: "看看状态" },
    ...bashPair("c1", "git status", "On branch main\n".padEnd(600, "x")),
    ...bashPair("c2", "git status", "On branch main\n".padEnd(600, "x")),
  ];
  const report = supersedeStaleObservations(messages);
  assert.equal(report.changed, true);
  assert.equal(report.duplicates + report.superseded, 1);
  assert.match(messages[2].content, /已折叠/);
  // 最新一次保留原文。
  assert.match(messages[4].content, /On branch main/);
});

test("supersedeStaleObservations leaves test runs alone", () => {
  const messages = [
    { role: "user", content: "跑测试" },
    ...bashPair("t1", "npm test", "FAIL 3 tests\n".padEnd(600, "y")),
    ...bashPair("t2", "npm test", "PASS 3 tests\n".padEnd(600, "y")),
  ];
  const report = supersedeStaleObservations(messages);
  // 两次测试结果不同（失败 → 通过），绝不能折叠。
  assert.equal(report.changed, false);
  assert.match(messages[2].content, /FAIL/);
  assert.match(messages[4].content, /PASS/);
});
