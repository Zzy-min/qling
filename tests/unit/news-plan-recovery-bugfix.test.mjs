import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isPlanRelevantToPrompt, loadWorkspaceTaskPlan } from "../../dist/plan/task-plan.js";
import { classifyTaskDomain, evaluateTaskResult } from "../../dist/session/outcome-evidence.js";
import { ALL_TOOLS, createToolDispatcher } from "../../dist/tools/index.js";
import { runPlanner } from "../../dist/tools/planner.js";
import { isEmptyAssistantTurn } from "../../dist/agent/main-loop.js";
import {
  INTERNAL_CONTEXT_BLOCK,
  isInternalUserNoise,
  classifyReplayMessage,
} from "../../dist/session/session-title.js";
import { QlingAcpServer } from "../../dist/cli/acp-server.js";
import * as acp from "@agentclientprotocol/sdk";

test("isPlanRelevantToPrompt: distinguishes unrelated queries from plan-aligned prompts", () => {
  const codePlan = {
    planId: "p1",
    objective: "重构鉴权模块并增加单元测试",
    baselineObjectiveHash: "h1",
    strategyTier: "full_plan",
    status: "running",
    steps: [],
    replanCount: 0,
    replanHistory: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  // Unrelated queries must NOT match
  assert.equal(isPlanRelevantToPrompt(codePlan, "今天的新闻"), false);
  assert.equal(isPlanRelevantToPrompt(codePlan, "北京天气怎么样"), false);
  assert.equal(isPlanRelevantToPrompt(codePlan, "介绍一下微积分"), false);

  // Relevant queries must match (exact, substring, continuation, and non-substring Chinese bigram overlap)
  assert.equal(isPlanRelevantToPrompt(codePlan, "重构鉴权模块"), true);
  assert.equal(isPlanRelevantToPrompt(codePlan, "请帮我把鉴权模块优化一下"), true);
  assert.equal(isPlanRelevantToPrompt(codePlan, "增加鉴权系统的单元测试"), true);
  assert.equal(isPlanRelevantToPrompt(codePlan, "继续"), true);
  assert.equal(isPlanRelevantToPrompt(codePlan, "继续执行下一步"), true);
  assert.equal(isPlanRelevantToPrompt(codePlan, "按照计划实施"), true);

  // English queries
  const englishPlan = {
    ...codePlan,
    objective: "Refactor auth module and add unit tests",
  };
  assert.equal(isPlanRelevantToPrompt(englishPlan, "auth module tests"), true);
  assert.equal(isPlanRelevantToPrompt(englishPlan, "today's news"), false);

  // News plan matches news query
  const newsPlan = {
    ...codePlan,
    objective: "查询今天的新闻并汇总",
  };
  assert.equal(isPlanRelevantToPrompt(newsPlan, "今天的新闻"), true);
});


test("classifyTaskDomain: correctly classifies news and real-time queries as information_retrieval", () => {
  assert.equal(classifyTaskDomain("今天的新闻"), "information_retrieval");
  assert.equal(classifyTaskDomain("查看今日热点资讯"), "information_retrieval");
  assert.equal(classifyTaskDomain("北京实时天气预报"), "information_retrieval");
  assert.equal(classifyTaskDomain("search latest deepseek news"), "information_retrieval");
});

test("evaluateTaskResult: does not block unrelated query with unmet criteria from active plan", () => {
  const activePlan = {
    planId: "plan_unrelated",
    objective: "重构鉴权模块并完成全量验证",
    baselineObjectiveHash: "hash1",
    strategyTier: "full_plan",
    status: "running",
    steps: [
      {
        id: "step-1",
        title: "分析鉴权代码",
        dependsOn: [],
        order: 1,
        requiredTools: ["read"],
        expectedOutput: "分析报告",
        acceptanceCriteria: "确认调用链",
        status: "pending",
        recoveryStrategy: "",
        updatedAt: Date.now(),
      },
    ],
    replanCount: 0,
    replanHistory: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  // Asking "今天的新闻" when activePlan exists on disk
  const report = evaluateTaskResult({
    userPrompt: "今天的新闻",
    finalText: "今天的新闻摘要如下：1. 国内科技进展... 2. 国际要闻...",
    workspaceDir: process.cwd(),
    toolExecutions: [],
    activePlan,
  });

  // Must allow finish, must not have plan unmetCriteria
  assert.equal(report.allowFinish, true);
  assert.equal(report.completionStatus, "completed_unverified");
  assert.ok(
    !report.unmetCriteria.some((c) => c.includes("任务计划尚有")),
    `Unexpected plan blocking: ${report.unmetCriteria.join("; ")}`
  );

  // But if the prompt IS about the plan, it should check the plan
  const planReport = evaluateTaskResult({
    userPrompt: "继续执行重构鉴权模块计划",
    finalText: "重构已完成",
    workspaceDir: process.cwd(),
    toolExecutions: [],
    activePlan,
  });
  assert.equal(planReport.allowFinish, false);
  assert.ok(planReport.unmetCriteria.some((c) => c.includes("任务计划尚有")));
});

test("planner: generates information retrieval steps without code mutation for news/query goals", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qling-news-plan-test-"));
  try {
    const result = await runPlanner({
      action: "create",
      goal: "汇总今天的新闻头条",
      workspaceDir: tmpDir,
    });

    assert.equal(Boolean(result.is_error), false);
    const plan = loadWorkspaceTaskPlan(tmpDir);
    assert.ok(plan);
    const allTools = plan.steps.flatMap((s) => s.requiredTools);
    assert.ok(!allTools.includes("write"), "news plan should not require write");
    assert.ok(!allTools.includes("patch"), "news plan should not require patch");
    assert.ok(!allTools.includes("verify"), "news plan should not require verify");
    assert.ok(
      allTools.includes("deepseek_search") || allTools.includes("web_search"),
      "news plan should include search tool"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("tools: web_search and web_fetch are registered in ALL_TOOLS and dispatcher", async () => {
  assert.ok(ALL_TOOLS.some((t) => t.name === "web_search"));
  assert.ok(ALL_TOOLS.some((t) => t.name === "web_fetch"));

  const dispatcher = createToolDispatcher();
  const searchResult = await dispatcher({
    id: "call_web_search",
    name: "web_search",
    arguments: { query: "qling release" },
  });
  // Should NOT fail with unknown tool 'web_search'
  assert.notEqual(searchResult.output?.includes("unknown tool 'web_search'"), true);

  const fetchResult = await dispatcher({
    id: "call_web_fetch",
    name: "web_fetch",
    arguments: { url: "https://example.com" },
  });
  // Should NOT fail with unknown tool 'web_fetch'
  assert.notEqual(fetchResult.output?.includes("unknown tool 'web_fetch'"), true);
});

test("isEmptyAssistantTurn: reasoningContent prevents false empty turn detection", () => {
  // Empty content + no reasoning + no tools = empty
  assert.equal(isEmptyAssistantTurn("", []), true);
  assert.equal(isEmptyAssistantTurn(null, []), true);
  assert.equal(isEmptyAssistantTurn(undefined, undefined), true);

  // Content present = not empty
  assert.equal(isEmptyAssistantTurn("Hello", []), false);

  // Tools present = not empty
  assert.equal(isEmptyAssistantTurn("", [{ id: "t1", type: "function", function: { name: "read", arguments: "{}" } }]), false);

  // Reasoning content present (DeepSeek-R1) without primary content = not empty!
  assert.equal(isEmptyAssistantTurn("", [], "Thinking through today's news..."), false);
  assert.equal(isEmptyAssistantTurn(null, [], "Let me search for news..."), false);
});

test("session-title: INTERNAL_CONTEXT_BLOCK and isInternalUserNoise filter synthetic blocks", () => {
  const planStateBlock = "<plan_state>\n# Active Plan\n- step 1\n</plan_state>";
  const decisionLedgerBlock = "<decision_ledger>\n[turn 1] understand\n</decision_ledger>";
  const runtimeEnvBlock = "<runtime_environment>\nprovider: deepseek\nmodel: deepseek-chat\n</runtime_environment>";
  const recoveryInstruction = "【定向恢复】失败类别=tool_error；失败原因=network timeout";

  assert.equal(INTERNAL_CONTEXT_BLOCK.test(planStateBlock), true);
  assert.equal(INTERNAL_CONTEXT_BLOCK.test(decisionLedgerBlock), true);
  assert.equal(INTERNAL_CONTEXT_BLOCK.test(runtimeEnvBlock), true);

  assert.equal(isInternalUserNoise(recoveryInstruction), true);
  assert.equal(isInternalUserNoise(planStateBlock), true);
  assert.equal(isInternalUserNoise(runtimeEnvBlock), true);

  assert.equal(classifyReplayMessage({ role: "user", content: planStateBlock }), null);
  assert.equal(classifyReplayMessage({ role: "user", content: runtimeEnvBlock }), null);
  assert.equal(classifyReplayMessage({ role: "user", content: recoveryInstruction }), null);
  assert.equal(classifyReplayMessage({ role: "user", content: "今天的新闻", synthetic_reason: "plan_state" }), null);

  const realUserMessage = classifyReplayMessage({ role: "user", content: "今天的新闻" });
  assert.deepEqual(realUserMessage, { role: "user", text: "今天的新闻" });
});

test("acp-server: replayHistory strips synthetic and internal context messages", async (t) => {
  class FakeReplayAgent {
    constructor() {
      this.id = "acp-replay-test";
      this.messages = [
        {
          role: "user",
          content: "<runtime_environment>\nProvider: deepseek\nModel: deepseek-chat\n</runtime_environment>",
          synthetic_reason: "runtime_environment",
        },
        {
          role: "user",
          content: "<plan_state>\n# Active Plan\n</plan_state>",
          synthetic_reason: "plan_state",
        },
        {
          role: "user",
          content: "今天的新闻",
        },
        {
          role: "assistant",
          content: "以下是今天的新闻热点：...",
        },
      ];
    }
    async waitForInit() {}
    getSessionId() { return this.id; }
    getMessagesSnapshot() { return this.messages; }
    async restoreSession() { return { sessionId: this.id }; }
    setChannel(channel) { this.channel = channel; }
    setPlanMode() {}
    setPermissionMode() {}
    subscribeExecutionEvents() { return () => {}; }
    async shutdown() {}
  }

  const updates = [];
  const server = new QlingAcpServer(() => new FakeReplayAgent());
  const clientApp = acp.client({ name: "replay-client" })
    .onNotification(acp.methods.client.session.update, (ctx) => {
      updates.push(ctx.params.update);
    });
  const connection = clientApp.connect(server.createApp());
  t.after(async () => {
    connection.close();
    await server.shutdown();
  });

  await connection.agent.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities: {},
  });

  await connection.agent.request(acp.methods.agent.session.load, {
    sessionId: "acp-replay-test",
    cwd: process.cwd(),
    mcpServers: [],
  });

  const userChunks = updates
    .filter((u) => u.sessionUpdate === "user_message_chunk")
    .map((u) => u.content.text);

  // Must only contain the real user question, NOT runtime_environment or plan_state!
  assert.equal(userChunks.length, 1);
  assert.equal(userChunks[0], "今天的新闻");
});

import { removeSyntheticMessage, upsertSyntheticMessage } from "../../dist/agent/synthetic-messages.js";
import { ROLE_DEFINITIONS } from "../../dist/agents/roles.js";

test("synthetic-messages: removeSyntheticMessage removes target reason and preserves others", () => {
  const messages = [
    { role: "user", content: "hello" },
    { role: "user", content: "plan", synthetic_reason: "plan_state" },
    { role: "user", content: "env", synthetic_reason: "runtime_environment" },
  ];
  assert.equal(removeSyntheticMessage(messages, "plan_state"), true);
  assert.equal(messages.length, 2);
  assert.equal(messages.some((m) => m.synthetic_reason === "plan_state"), false);
  assert.equal(messages.some((m) => m.synthetic_reason === "runtime_environment"), true);
  assert.equal(removeSyntheticMessage(messages, "plan_state"), false);
});

test("tools: ALL_TOOLS includes web_search and web_fetch with correct aliases", () => {
  const search = ALL_TOOLS.find((t) => t.name === "web_search");
  const fetch = ALL_TOOLS.find((t) => t.name === "web_fetch");
  assert.ok(search);
  assert.ok(fetch);
  assert.match(search.description, /Alias of deepseek_search/);
  assert.match(fetch.description, /Alias of deepseek_fetch/);
});


test("session-title: filters synthetic_key and verification failure messages", () => {
  const verifyFailureMsg = "【定向验证失败】阶段=verify 命令=`npm test`\n失败测试=test1\n恢复策略=retry";
  assert.equal(isInternalUserNoise(verifyFailureMsg), true);

  // Message with synthetic_key but no synthetic_reason is also filtered
  assert.equal(classifyReplayMessage({ role: "user", content: "something", synthetic_key: "key1" }), null);
});

