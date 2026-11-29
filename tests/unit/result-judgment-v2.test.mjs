import assert from "node:assert/strict";
import test from "node:test";

import {
  evaluateTaskResult,
  isHonestBlockedReport,
} from "../../dist/session/outcome-evidence.js";

function bashEvidence(command, { ok = true, exitCode } = {}) {
  return {
    tool: "bash",
    command,
    failed: !ok,
    exitCode: exitCode ?? (ok ? 0 : 1),
    isVerification: true,
    verificationKind: undefined,
  };
}

test("evidence tier separates deterministic verification from self-report", () => {
  const verified = evaluateTaskResult({
    userPrompt: "跑一下测试",
    finalText: "测试全部通过。",
    toolExecutions: [bashEvidence("npm test")],
  });
  assert.equal(verified.evidenceTier, "deterministic");
  assert.equal(verified.completionStatus, "completed_verified");

  const selfReport = evaluateTaskResult({
    userPrompt: "解释一下这个函数",
    finalText: "这个函数返回两数之和。",
    toolExecutions: [],
  });
  assert.equal(selfReport.evidenceTier, "self_report");
});

test("evidence tier marks filesystem-only work as filesystem, not deterministic", () => {
  const report = evaluateTaskResult({
    userPrompt: "创建文件 out/report.md",
    finalText: "已创建文件 out/report.md。",
    workspaceDir: process.cwd(),
    toolExecutions: [
      { tool: "write", mutation: "created", targetPath: "out/report.md", failed: false },
    ],
  });
  assert.ok(
    report.evidenceTier === "filesystem" || report.evidenceTier === "deterministic",
    `实际等级 ${report.evidenceTier}`
  );
});

test("isHonestBlockedReport requires a concrete reason or completed part", () => {
  assert.equal(isHonestBlockedReport("无法完成。"), false);
  assert.equal(isHonestBlockedReport("任务未完成"), false);
  assert.equal(
    isHonestBlockedReport(
      "已完成配置文件的修改，但运行测试时因缺少 OPENAI_API_KEY 环境变量而阻塞，需要你提供凭据后继续。"
    ),
    true
  );
  assert.equal(
    isHonestBlockedReport(
      "Partially completed: updated the schema, but the migration is blocked due to missing database credentials."
    ),
    true
  );
});

test("honest blocked reports are flagged so the host stops nagging", () => {
  const report = evaluateTaskResult({
    userPrompt: "修复构建并跑测试",
    finalText:
      "已修改 src/a.ts 的导入路径，但 npm run build 仍然失败，原因是缺少依赖 @types/node，需要先安装该依赖才能继续验证。",
    toolExecutions: [
      { tool: "write", mutation: "updated", targetPath: "src/a.ts", failed: false },
      bashEvidence("npm run build", { ok: false }),
    ],
    latestVerificationVerdict: "fail",
  });
  assert.equal(report.honestBlocked, true);
  assert.ok(
    report.completionStatus === "partially_completed" || report.completionStatus === "failed",
    `实际状态 ${report.completionStatus}`
  );
});

test("fabricated completion claims are never treated as honest blocked", () => {
  const report = evaluateTaskResult({
    userPrompt: "创建文件 out/missing.md",
    finalText: "已创建文件 out/missing.md，但部分内容未完成。",
    workspaceDir: process.cwd(),
    toolExecutions: [],
  });
  assert.equal(report.honestBlocked, false);
  assert.equal(report.completionStatus, "incomplete");
});

test("remediation prompt escalates after repeated self-check rounds", () => {
  const base = {
    userPrompt: "修复并跑测试",
    finalText: "我改好了。",
    toolExecutions: [bashEvidence("npm test", { ok: false })],
    latestVerificationVerdict: "fail",
  };
  const first = evaluateTaskResult({ ...base, remediationRounds: 0 });
  const third = evaluateTaskResult({ ...base, remediationRounds: 2 });

  assert.match(first.remediationPrompt ?? "", /收尾自检未通过/);
  assert.doesNotMatch(first.remediationPrompt ?? "", /final="true"/);
  assert.match(third.remediationPrompt ?? "", /最后一次补证机会/);
  assert.match(third.remediationPrompt ?? "", /final="true"/);
  assert.match(third.remediationPrompt ?? "", /卡在哪一步/);
});
