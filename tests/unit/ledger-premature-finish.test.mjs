import test from "node:test";
import assert from "node:assert/strict";

import { buildFactLedger, unresolvedVerifications } from "../../dist/context-compactor.js";
import { evaluateTaskResult } from "../../dist/session/outcome-evidence.js";

/**
 * 台账 → 结果判定的反哺。
 *
 * 背景：`latestVerificationVerdict` 只看"最近一次验证"。于是 `npm test` 红过之后，
 * 只要再跑一条能通过的 `npx tsc`，判定器就认为"已验证"，模型可以据此宣布完成。
 * 确定性事实台账按命令分别记录每条命令**各自最后一次**的结果，能抓住这种掩盖。
 */

function bashExchange(id, command, output, isError = true) {
  return [
    {
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id,
          type: "function",
          function: { name: "bash", arguments: JSON.stringify({ cmd: command }) },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: id,
      content: JSON.stringify({ output, is_error: isError }),
    },
  ];
}

test("unresolvedVerifications surfaces a command whose last run failed", () => {
  const messages = [
    { role: "user", content: "fix the build" },
    ...bashExchange("c1", "npm test", "FAIL src/a.test.ts", true),
  ];
  const ledger = buildFactLedger(messages);
  assert.deepEqual(unresolvedVerifications(ledger), ["npm test"]);
});

test("unresolvedVerifications is empty once the same command finally passes", () => {
  const messages = [
    { role: "user", content: "fix the build" },
    ...bashExchange("c1", "npm test", "FAIL src/a.test.ts", true),
    ...bashExchange("c2", "npm test", "Tests: 12 passed", false),
  ];
  const ledger = buildFactLedger(messages);
  assert.deepEqual(unresolvedVerifications(ledger), []);
});

test("a passing command does not clear a different command's failure", () => {
  // 这正是 latestVerificationVerdict 会误判的场景：最近一次是 pass，但 npm test 仍是 ✘。
  const messages = [
    { role: "user", content: "fix the build" },
    ...bashExchange("c1", "npm test", "FAIL src/a.test.ts", true),
    ...bashExchange("c2", "npx tsc --noEmit", "", false),
  ];
  const ledger = buildFactLedger(messages);
  assert.deepEqual(unresolvedVerifications(ledger), ["npm test"]);
});

test("ledger failures block an unbacked completion claim", () => {
  const report = evaluateTaskResult({
    userPrompt: "修复构建",
    finalText: "修复完成，构建已通过。",
    toolExecutions: [],
    unresolvedVerifications: ["npm test"],
  });
  assert.equal(report.allowFinish, false);
  assert.equal(report.completionStatus, "incomplete");
  assert.ok(
    report.unmetCriteria.some((item) => item.includes("npm test")),
    "the unmet criterion must name the failing command"
  );
  assert.match(report.remediationPrompt ?? "", /npm test/);
});

test("the ledger adds the failing command on top of the existing unbacked-claim check", () => {
  // 单独一条"构建已通过"其实已经被 unbacked_verification_claim 拦住了；
  // 台账的增量价值是**指名到具体命令**，让提示语能直接告诉模型该重跑哪一条。
  const base = {
    userPrompt: "修复构建",
    finalText: "修复完成，构建已通过。",
    toolExecutions: [],
  };
  const without = evaluateTaskResult(base);
  const withLedger = evaluateTaskResult({ ...base, unresolvedVerifications: ["npm test"] });
  assert.equal(without.allowFinish, false);
  assert.equal(withLedger.allowFinish, false);
  assert.ok(
    !without.unmetCriteria.some((item) => item.includes("npm test")),
    "baseline cannot name the failing command"
  );
  assert.ok(
    withLedger.unmetCriteria.some((item) => item.includes("npm test")),
    "the ledger names the failing command"
  );
  assert.ok(withLedger.unmetCriteria.length > without.unmetCriteria.length);
});

test("an honest blocked report is still allowed to finish despite ledger failures", () => {
  const report = evaluateTaskResult({
    userPrompt: "修复构建",
    finalText:
      "已完成 package.json 的依赖声明修改，但 npm test 仍然失败：缺少 jest-environment-jsdom 依赖，当前环境无法安装。",
    toolExecutions: [],
    unresolvedVerifications: ["npm test"],
  });
  // 诚实报告不该因为台账里还有 ✘ 就被判定为"未完成"。
  assert.equal(report.allowFinish, true);
  assert.ok(
    !report.unmetCriteria.some((item) => item.includes("npm test")),
    "a report that admits the failure must not be scolded for it"
  );
});

test("empty unresolved list leaves evaluation untouched", () => {
  const base = {
    userPrompt: "修复构建",
    finalText: "修复完成，构建已通过。",
    toolExecutions: [],
  };
  const withEmpty = evaluateTaskResult({ ...base, unresolvedVerifications: [] });
  const without = evaluateTaskResult(base);
  assert.equal(withEmpty.allowFinish, without.allowFinish);
  assert.deepEqual(withEmpty.unmetCriteria, without.unmetCriteria);
});

test("honestBlocked is reported separately from completion so callers can pause", () => {
  const blocked = evaluateTaskResult({
    userPrompt: "Modify report.md",
    finalText: "因无权限无法修改，尚未完成，待授权后继续。",
    workspaceDir: process.cwd(),
    toolExecutions: [{ tool: "write", failed: true, blocked: true }],
  });
  assert.equal(blocked.honestBlocked, true);
  // 允许收尾（不再无限催问），但状态不是"完成"——调用方据此返回 paused。
  assert.equal(blocked.allowFinish, true);
  assert.equal(blocked.completionStatus, "incomplete");
  assert.equal(blocked.verified, false);
});

test("a bare give-up is NOT honestBlocked and must not be allowed to finish", () => {
  const report = evaluateTaskResult({
    userPrompt: "修复构建",
    finalText: "我无法完成这个任务。",
    toolExecutions: [],
    unresolvedVerifications: ["npm test"],
  });
  assert.equal(report.honestBlocked, false);
  assert.equal(report.allowFinish, false);
});
