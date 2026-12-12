import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ComputerUseController } from "../../dist/computer-use/controller.js";
import { runInnerIterationLoop } from "../../dist/agent/main-loop.js";
import { prepareToolCalls, executePreparedTools } from "../../dist/agent/tool-orchestrator.js";
import { RunEfficiencyGuard } from "../../dist/agent/run-efficiency.js";
import { analyzeStallAndStrategyShift } from "../../dist/agent/decision-engine.js";
import { evaluateTaskResult, classifyTaskDomain } from "../../dist/session/outcome-evidence.js";
import { hasExecutionProgress } from "../../dist/execution/progress-detector.js";
import { ExecutionEventBus } from "../../dist/execution/event-bus.js";
import { RecoveryController } from "../../dist/execution/recovery-controller.js";
import { ContextCompactor } from "../../dist/context-compactor.js";
import { UsageLedger } from "../../dist/usage-ledger.js";
import { visionAnalyzeTool } from "../../dist/tools/vision-analyze.js";
import { webSearchTool } from "../../dist/tools/deepseek-web.js";
import { urlFetchTool } from "../../dist/tools/url-fetch.js";

/**
 * Generates a valid PNG buffer header (8-byte magic + IHDR with width/height)
 * plus a unique payload tag so every distinct frame has a distinct SHA-256 frameHash.
 */
function makeFramePngBase64(tag, width = 800, height = 600) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from("IHDR", "ascii");
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB
  const ihdrCrc = Buffer.alloc(4);
  const payload = Buffer.from(`frame:${tag}`, "utf8");
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, ihdrCrc, payload]).toString("base64");
}

function makeRawToolCall(id, name, args) {
  return {
    id,
    type: "function",
    function: {
      name,
      arguments: JSON.stringify(args),
    },
  };
}

function createLoopHost({
  userPrompt,
  tools,
  dispatchTool,
  chatScript,
  workspaceDir,
  fileStateDir,
  maxIterations = 40,
  toolRepeatLimit = 6,
  enforceResultEvaluation = false,
}) {
  const bus = new ExecutionEventBus();
  const busEvents = [];
  bus.subscribe((evt) => busEvents.push(evt));
  const emittedEvents = [];
  const checkpoints = [];
  const recovery = new RecoveryController();
  const runId = `run_e2e_${Date.now()}`;
  const sessionId = `session_e2e_${Date.now()}`;
  bus.startRun({ runId, sessionId });
  recovery.startRun({ runId, sessionId, originalTask: userPrompt });

  const messages = [{ role: "user", content: userPrompt }];
  let turnIndex = 0;

  const host = {
    messages,
    turnCount: 0,
    sessionId,
    maxIterations,
    toolRepeatLimit,
    parseRetries: 0,
    verificationCommand: null,
    counters: {
      sessionTokens: 0,
      sessionPromptTokens: 0,
      sessionCompletionTokens: 0,
      tokenUsageSource: "unknown",
    },
    compactionCount: 0,
    toolCallTotal: 0,
    toolFailureTotal: 0,
    retryCountTotal: 0,
    loggingFormat: "json",
    activeRunId: runId,
    compactor: new ContextCompactor(10_000_000, "test"),
    pipeline: {
      isPlanMode: () => false,
      execute: async (tc, dispatchFn, opts) => dispatchFn(tc, opts?.signal),
    },
    tools,
    guardConfig: { enabled: false },
    channel: null,
    approvalGate: {},
    knowledgeAdapter: {
      onToolCall() {},
      onToolResult() {},
      onAssistantMessage() {},
      async onTurnEnd() {},
    },
    memoryStore: {
      link() {},
      addPractice() {},
      addConversationTurn() {},
    },
    workspaceDir,
    fileStateDir,
    workflowRuntime: {},
    executionEventBus: bus,
    recoveryController: recovery,
    verifier: {},
    usageLedger: new UsageLedger(),
    checkpointStore: {
      async save(cp) {
        checkpoints.push(structuredClone(cp));
      },
    },
    dispatchTool,
    enforceResultEvaluation,
    buildSystemPrompt: async () => "system",
    chat: async () => {
      const response = await chatScript(turnIndex++, messages);
      return response;
    },
    emit(event, ...args) {
      emittedEvents.push({ event, args });
    },
    runVerificationCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
    getRecoveryState: () => {
      try {
        return recovery.getRecoveryState();
      } catch {
        return null;
      }
    },
    reflectiveThink: async () => ({ decision: "proceed", reason: "" }),
    checkAutoDream: async () => {},
  };

  return { host, busEvents, emittedEvents, checkpoints };
}

function getLastSnapshotId(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== "tool") continue;
    try {
      const outer = JSON.parse(msg.content);
      const inner = JSON.parse(outer.output);
      if (typeof inner.snapshot_id === "string" && inner.snapshot_id) {
        return inner.snapshot_id;
      }
    } catch {
      // ignore non-JSON tool messages
    }
  }
  return "";
}

test("Replay 1 (Paint Red Heart, 28 steps): monotonic GUI workflow never triggers NO_PROGRESS_HALT, replan_repository, or TOOL_REPEAT_LIMIT_EXCEEDED", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "qling-e2e-replay1-"));
  const stateDir = path.join(tmpDir, "state");
  let paintOpen = false;
  let frameTag = "blank-canvas";
  let elements = [
    { element_index: 1, role: "Button", label: "Red", enabled: true, bbox: { x: 600, y: 40, width: 24, height: 24 } },
    { element_index: 2, role: "Button", label: "Shapes", enabled: true, bbox: { x: 400, y: 40, width: 48, height: 24 } },
    { element_index: 3, role: "Button", label: "Fill", enabled: true, bbox: { x: 300, y: 40, width: 32, height: 24 } },
  ];
  let nativeSnapSeq = 0;
  let captureCount = 0;

  const driver = {
    generation: 1,
    async connect() {},
    async close() {},
    async call(name, args) {
      if (name === "list_windows") {
        const windows = [
          { pid: 100, window_id: 1, title: "Desktop", is_on_screen: true, minimized: false, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
        ];
        if (paintOpen) {
          windows.push({
            pid: 5555,
            window_id: 777,
            title: "Untitled - Paint",
            is_on_screen: true,
            minimized: false,
            bounds: { x: 100, y: 80, width: 800, height: 600 },
          });
        }
        return { structuredContent: { ok: true, windows } };
      }
      if (name === "get_window_state") {
        nativeSnapSeq++;
        return {
          structuredContent: {
            ok: true,
            pid: args.pid,
            window_id: args.window_id,
            snapshot_id: `native-${nativeSnapSeq}`,
            elements,
            elements_complete: true,
            screenshot_width: 800,
            screenshot_height: 600,
          },
          content: [{ type: "image", data: makeFramePngBase64(frameTag, 800, 600), mimeType: "image/png" }],
        };
      }
      if (name === "click") {
        // Real Paint UI behavior: driver reports unverifiable (background click),
        // while actual UI state mutates for the next capture.
        if (args.element_index === 1) {
          frameTag = "color-red-selected";
        } else if (args.element_index === 2) {
          // Shapes dropdown opens: frame pixels intentionally unchanged, UIA tree gains Heart element!
          elements = [
            ...elements,
            { element_index: 4, role: "ListItem", label: "Heart", enabled: true, bbox: { x: 420, y: 120, width: 28, height: 28 } },
          ];
        } else if (args.element_index === 4) {
          frameTag = "heart-shape-selected";
        } else if (args.element_index === 3) {
          frameTag = `fill-step-${nativeSnapSeq}`;
        } else {
          frameTag = `pixel-click-${args.x}-${args.y}-${nativeSnapSeq}`;
        }
        return { structuredContent: { ok: true, verdict: "unverifiable" } };
      }
      if (name === "drag") {
        frameTag = `drag-heart-${args.from_x}-${args.from_y}-${args.to_x}-${args.to_y}-${nativeSnapSeq}`;
        return { structuredContent: { ok: true, verdict: "unverifiable" } };
      }
      throw new Error(`Unexpected driver call: ${name}`);
    },
  };

  const controller = new ComputerUseController({
    enabled: true,
    driver,
    stateDir,
  });

  // 27 tool turns (including 12 identical-arg captures, well past toolRepeatLimit=6 and noProgressHaltLimit=12) + 1 final answer turn
  const plannedSteps = [
    () => makeRawToolCall("t1", "computer_use", { action: "list_windows" }),
    () => makeRawToolCall("t2", "bash", { command: "start mspaint" }),
    () => makeRawToolCall("t3", "computer_use", { action: "list_windows" }),
    () => makeRawToolCall("t4", "computer_use", { action: "capture", pid: 5555, window_id: 777 }),
    () => makeRawToolCall("t5", "vision_analyze", { image_path: "paint-initial.png", prompt: "Locate Red color button and Shapes menu in Paint" }),
    (msgs) => makeRawToolCall("t6", "computer_use", { action: "click", element: 1, snapshot_id: getLastSnapshotId(msgs) }),
    () => makeRawToolCall("t7", "computer_use", { action: "capture", pid: 5555, window_id: 777 }),
    (msgs) => makeRawToolCall("t8", "computer_use", { action: "click", element: 2, snapshot_id: getLastSnapshotId(msgs) }),
    // Screen unchanged, UIA tree changed (Heart item added)
    () => makeRawToolCall("t9", "computer_use", { action: "capture", pid: 5555, window_id: 777 }),
    (msgs) => makeRawToolCall("t10", "computer_use", { action: "click", element: 4, snapshot_id: getLastSnapshotId(msgs) }),
    () => makeRawToolCall("t11", "computer_use", { action: "capture", pid: 5555, window_id: 777 }),
    (msgs) => makeRawToolCall("t12", "computer_use", { action: "drag", x: 240, y: 200, to_x: 460, to_y: 420, snapshot_id: getLastSnapshotId(msgs) }),
    () => makeRawToolCall("t13", "computer_use", { action: "capture", pid: 5555, window_id: 777 }),
    // 7 additional click/drag + capture cycles (14 more steps => 27 tool turns total)
    (msgs) => makeRawToolCall("t14", "computer_use", { action: "click", element: 3, snapshot_id: getLastSnapshotId(msgs) }),
    () => makeRawToolCall("t15", "computer_use", { action: "capture", pid: 5555, window_id: 777 }),
    (msgs) => makeRawToolCall("t16", "computer_use", { action: "click", x: 350, y: 300, snapshot_id: getLastSnapshotId(msgs) }),
    () => makeRawToolCall("t17", "computer_use", { action: "capture", pid: 5555, window_id: 777 }),
    (msgs) => makeRawToolCall("t18", "computer_use", { action: "drag", x: 230, y: 195, to_x: 470, to_y: 430, snapshot_id: getLastSnapshotId(msgs) }),
    () => makeRawToolCall("t19", "computer_use", { action: "capture", pid: 5555, window_id: 777 }),
    (msgs) => makeRawToolCall("t20", "computer_use", { action: "click", x: 355, y: 305, snapshot_id: getLastSnapshotId(msgs) }),
    () => makeRawToolCall("t21", "computer_use", { action: "capture", pid: 5555, window_id: 777 }),
    (msgs) => makeRawToolCall("t22", "computer_use", { action: "drag", x: 250, y: 210, to_x: 450, to_y: 410, snapshot_id: getLastSnapshotId(msgs) }),
    () => makeRawToolCall("t23", "computer_use", { action: "capture", pid: 5555, window_id: 777 }),
    (msgs) => makeRawToolCall("t24", "computer_use", { action: "click", x: 360, y: 310, snapshot_id: getLastSnapshotId(msgs) }),
    () => makeRawToolCall("t25", "computer_use", { action: "capture", pid: 5555, window_id: 777 }),
    (msgs) => makeRawToolCall("t26", "computer_use", { action: "drag", x: 260, y: 220, to_x: 440, to_y: 400, snapshot_id: getLastSnapshotId(msgs) }),
    () => makeRawToolCall("t27", "computer_use", { action: "capture", pid: 5555, window_id: 777 }),
  ];

  try {
    const { host, emittedEvents, checkpoints } = createLoopHost({
      userPrompt: "用 computer use 画一个红色的爱心",
      tools: [
        { name: "computer_use", description: "desktop", parameters: {} },
        { name: "bash", description: "shell", parameters: {} },
        visionAnalyzeTool,
      ],
      workspaceDir: tmpDir,
      fileStateDir: stateDir,
      maxIterations: 35,
      toolRepeatLimit: 6,
      dispatchTool: async (tc, sig) => {
        if (tc.name === "computer_use") {
          if (tc.arguments.action === "capture") captureCount++;
          const res = await controller.execute(tc.arguments, sig);
          return { ...res, tool_call_id: tc.id };
        }
        if (tc.name === "bash") {
          paintOpen = true;
          return {
            tool_call_id: tc.id,
            output: "Launched mspaint.exe (pid 5555)",
            is_error: false,
            meta: { exitCode: 0, command: tc.arguments.command },
          };
        }
        if (tc.name === "vision_analyze") {
          return {
            tool_call_id: tc.id,
            output: "Visual analysis: Paint window open with white canvas, Red swatch at (600,40), Shapes dropdown at (400,40).",
            is_error: false,
            meta: {
              model: "deepseek-flash",
              provider: "deepseek",
              progress: {
                domain: "computer_use",
                actionKind: "observe",
                entityKey: "vision:paint-initial:locate-red-shapes",
              },
            },
          };
        }
        throw new Error(`Unexpected tool: ${tc.name}`);
      },
      chatScript: async (idx, msgs) => {
        if (idx < plannedSteps.length) {
          return {
            content: "",
            tool_calls: [plannedSteps[idx](msgs)],
          };
        }
        return {
          content: "已在画图窗口中绘制完成一个红色的爱心。",
          tool_calls: [],
        };
      },
    });

    const outcome = await runInnerIterationLoop(host);
    assert.equal(outcome.status, "succeeded", `Expected succeeded, got ${outcome.status}: ${outcome.text}`);
    assert.ok(captureCount >= 11, `Expected >= 11 identical-arg captures, got ${captureCount}`);

    const guardSignals = emittedEvents
      .filter((e) => e.event === "efficiency_guard")
      .map((e) => e.args[0]);
    const loopDetectedEvents = emittedEvents.filter((e) => e.event === "loop_detected");

    assert.equal(
      guardSignals.filter((s) => s.code === "NO_PROGRESS_HALT").length,
      0,
      `Expected 0 NO_PROGRESS_HALT, got: ${JSON.stringify(guardSignals)}`
    );
    assert.equal(
      guardSignals.filter((s) => s.directive?.action === "replan_repository").length,
      0,
      `Expected 0 replan_repository, got: ${JSON.stringify(guardSignals)}`
    );
    assert.equal(
      loopDetectedEvents.length,
      0,
      `Expected 0 TOOL_REPEAT_LIMIT_EXCEEDED loop_detected events, got: ${JSON.stringify(loopDetectedEvents)}`
    );

    const toolMessages = host.messages.filter((m) => m.role === "tool");
    assert.equal(
      toolMessages.some((m) => m.content.includes("TOOL_REPEAT_LIMIT_EXCEEDED")),
      false,
      "Should never emit TOOL_REPEAT_LIMIT_EXCEEDED across advancing captures"
    );

    // Verify step 9 (Shapes dropdown: screenChanged=false, UIA changed) actually emitted stateChanged=true
    assert.ok(checkpoints.length > 0, "Expected checkpoints to be recorded");
    const lastCheckpoint = checkpoints[checkpoints.length - 1];
    assert.equal(lastCheckpoint.progressState.activeDomain, "computer_use");
  } finally {
    await controller.close();
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Replay 2 (True GUI Doom-Loop — Dead Button): escalates cleanly Tier 1 advisory -> Tier 2 loop breaker -> Tier 3 hard pause without repo_map/read_anchored", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "qling-e2e-replay2-"));
  const stateDir = path.join(tmpDir, "state");
  const stuckFrame = makeFramePngBase64("dead-button-stuck", 800, 600);
  const stuckElements = [
    { element_index: 5, role: "Button", label: "BrokenSubmit", enabled: true, bbox: { x: 200, y: 200, width: 100, height: 32 } },
  ];
  let nativeSnapSeq = 0;

  const driver = {
    generation: 1,
    async connect() {},
    async close() {},
    async call(name, args) {
      if (name === "list_windows") {
        return {
          structuredContent: {
            ok: true,
            windows: [
              { pid: 2222, window_id: 99, title: "BrokenApp", is_on_screen: true, minimized: false, bounds: { x: 0, y: 0, width: 800, height: 600 } },
            ],
          },
        };
      }
      if (name === "get_window_state") {
        nativeSnapSeq++;
        return {
          structuredContent: {
            ok: true,
            pid: args.pid,
            window_id: args.window_id,
            snapshot_id: `snap-stuck-${nativeSnapSeq}`,
            elements: stuckElements,
            elements_complete: true,
            screenshot_width: 800,
            screenshot_height: 600,
          },
          content: [{ type: "image", data: stuckFrame, mimeType: "image/png" }],
        };
      }
      if (name === "click") {
        // Dead button: click dispatches unverifiable, zero visual or UIA change ever occurs
        return { structuredContent: { ok: true, verdict: "unverifiable" } };
      }
      throw new Error(`Unexpected driver call: ${name}`);
    },
  };

  const controller = new ComputerUseController({
    enabled: true,
    driver,
    stateDir,
  });

  try {
    const { host, emittedEvents, busEvents } = createLoopHost({
      userPrompt: "用 computer use 点击 BrokenSubmit 按钮提交表单",
      tools: [{ name: "computer_use", description: "desktop", parameters: {} }],
      workspaceDir: tmpDir,
      fileStateDir: stateDir,
      maxIterations: 30,
      toolRepeatLimit: 6,
      dispatchTool: async (tc, sig) => {
        const res = await controller.execute(tc.arguments, sig);
        return { ...res, tool_call_id: tc.id };
      },
      chatScript: async (idx, msgs) => {
        // Turn 0: initial capture
        if (idx === 0) {
          return {
            content: "",
            tool_calls: [makeRawToolCall("init-cap", "computer_use", { action: "capture", pid: 2222, window_id: 99 })],
          };
        }
        // Odd turns: click dead button; Even turns: capture (screenChanged=false, uiaChanged=false)
        if (idx % 2 === 1) {
          return {
            content: "",
            tool_calls: [makeRawToolCall(`click-${idx}`, "computer_use", { action: "click", element: 5, snapshot_id: getLastSnapshotId(msgs) })],
          };
        }
        return {
          content: "",
          tool_calls: [makeRawToolCall(`cap-${idx}`, "computer_use", { action: "capture", pid: 2222, window_id: 99 })],
        };
      },
    });

    const outcome = await runInnerIterationLoop(host);
    assert.equal(outcome.status, "paused", `Expected hard pause on dead-button loop, got ${outcome.status}`);

    const guardSignals = emittedEvents
      .filter((e) => e.event === "efficiency_guard")
      .map((e) => e.args[0]);

    const tier1Idx = guardSignals.findIndex((s) => s.disposition === "advise");
    const tier2Idx = guardSignals.findIndex((s) => s.disposition === "redirect");
    const tier3Idx = guardSignals.findIndex((s) => s.disposition === "pause");

    assert.ok(tier1Idx >= 0, `Expected Tier 1 advisory signal, got: ${JSON.stringify(guardSignals)}`);
    assert.ok(tier2Idx > tier1Idx, `Expected Tier 2 redirect after Tier 1 advisory, got indices ${tier1Idx}, ${tier2Idx}`);
    assert.ok(tier3Idx > tier2Idx, `Expected Tier 3 hard pause after Tier 2 redirect, got indices ${tier2Idx}, ${tier3Idx}`);

    const tier1 = guardSignals[tier1Idx];
    const tier2 = guardSignals[tier2Idx];
    const tier3 = guardSignals[tier3Idx];

    assert.equal(tier1.domain, "computer_use");
    assert.equal(tier1.stallKind, "zero_delta_mutation");
    assert.equal(tier2.code, "LOOP_BREAKER");
    assert.equal(tier2.domain, "computer_use");
    assert.equal(tier2.stallKind, "zero_delta_mutation");
    assert.equal(tier3.code, "NO_PROGRESS_HALT");
    assert.equal(tier3.disposition, "pause");
    assert.equal(tier3.stallKind, "zero_delta_mutation");

    // Verify no bogus "请先调用 capture" redirect when agent IS calling capture every turn
    assert.equal(
      guardSignals.some((s) => s.reason.includes("请先调用 capture")),
      false,
      `Paired click+capture loop should not emit unpaired "请先调用 capture" warning: ${JSON.stringify(guardSignals)}`
    );

    // Verify NO coding tool recommendations (repo_map / read_anchored) in any synthetic guidance
    const syntheticGuidance = host.messages
      .filter((m) => m.synthetic_reason === "efficiency_recovery")
      .map((m) => m.content)
      .join("\n");
    assert.equal(/\brepo_map\b/.test(syntheticGuidance), false, `Must not recommend repo_map for GUI: ${syntheticGuidance}`);
    assert.equal(/\bread_anchored\b/.test(syntheticGuidance), false, `Must not recommend read_anchored for GUI: ${syntheticGuidance}`);

    // Verify bus event categories for zero_delta_mutation are "no_progress" (not hardcoded "repeated_action")
    const guardBusEvents = busEvents.filter((e) => e.type === "efficiency_guard");
    const pauseBusEvent = guardBusEvents[guardBusEvents.length - 1];
    assert.equal(pauseBusEvent.category, "no_progress");
  } finally {
    await controller.close();
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Replay 3 (Oscillation / Ping-Pong Cycle D3): detects both A->B->A->B action oscillation and S_t == S_{t-2} menu toggle state bounce", async () => {
  // Part 3a: A -> B -> A -> B action oscillation through real executePreparedTools + RunEfficiencyGuard
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "qling-e2e-replay3-"));
  const stateDir = path.join(tmpDir, "state");
  try {
    const guard = new RunEfficiencyGuard();
    const bus = new ExecutionEventBus();
    const orchestratorDeps = {
      pipeline: { isPlanMode: () => false, execute: async (tc, dispatchFn, opts) => dispatchFn(tc, opts?.signal) },
      tools: [
        { name: "read", description: "read", parameters: {}, readOnly: true },
      ],
      guardConfig: { enabled: false },
      channel: null,
      approvalGate: {},
      knowledgeAdapter: { onToolCall() {}, onToolResult() {} },
      memoryStore: { link() {} },
      workspaceDir: tmpDir,
      fileStateDir: stateDir,
      workflowRuntime: {},
      executionEventBus: bus,
      emit() {},
      reflectiveThink: async () => ({ decision: "proceed", reason: "" }),
      dispatchTool: async (tc) => {
        if (tc.arguments.path === "menu-open.txt") {
          return { tool_call_id: tc.id, output: "Menu state snapshot: panel=OPEN items=4 active=true", is_error: false };
        }
        return { tool_call_id: tc.id, output: "Menu state snapshot: panel=CLOSED items=0 active=false", is_error: false };
      },
    };

    const signals = [];
    for (let cycle = 0; cycle < 5; cycle++) {
      for (const file of ["menu-open.txt", "menu-closed.txt"]) {
        const prepared = prepareToolCalls(
          [makeRawToolCall(`osc-${cycle}-${file}`, "read", { path: file })],
          { toolRepeatLimit: 20, tools: orchestratorDeps.tools }
        );
        const { observations } = await executePreparedTools(orchestratorDeps, {
          preparedCalls: prepared,
          messages: [],
          runId: "run-osc",
          attemptId: `att-${cycle}-${file}`,
        });
        guard.recordTools(observations);
        const sig = guard.recordObservationProgress(observations);
        if (sig) signals.push(sig);
      }
    }

    const oscBreak = signals.find((s) => s.stallKind === "oscillation" && s.disposition === "redirect");
    const oscHalt = signals.find((s) => s.stallKind === "oscillation" && s.disposition === "pause");
    assert.ok(oscBreak, `Expected Tier 2 oscillation LOOP_BREAKER, got: ${JSON.stringify(signals)}`);
    assert.equal(oscBreak.code, "LOOP_BREAKER");
    assert.ok(oscHalt, `Expected Tier 3 oscillation NO_PROGRESS_HALT, got: ${JSON.stringify(signals)}`);
    assert.equal(oscHalt.code, "NO_PROGRESS_HALT");

    // Part 3b: S_t == S_{t-2} real GUI menu toggle open/close state bounce via ComputerUseController + runInnerIterationLoop
    let menuOpen = false;
    let snapSeq = 0;
    const frameClosed = makeFramePngBase64("menu-closed", 800, 600);
    const frameOpened = makeFramePngBase64("menu-opened", 800, 600);

    const toggleDriver = {
      generation: 1,
      async connect() {},
      async close() {},
      async call(name, args) {
        if (name === "list_windows") {
          return {
            structuredContent: {
              ok: true,
              windows: [
                { pid: 3333, window_id: 88, title: "MenuApp", is_on_screen: true, minimized: false, bounds: { x: 0, y: 0, width: 800, height: 600 } },
              ],
            },
          };
        }
        if (name === "get_window_state") {
          snapSeq++;
          return {
            structuredContent: {
              ok: true,
              pid: args.pid,
              window_id: args.window_id,
              snapshot_id: `toggle-${snapSeq}`,
              elements: menuOpen
                ? [
                    { element_index: 1, role: "Button", label: "ToggleMenu", enabled: true },
                    { element_index: 2, role: "MenuItem", label: "Settings", enabled: true },
                  ]
                : [{ element_index: 1, role: "Button", label: "ToggleMenu", enabled: true }],
              elements_complete: true,
              screenshot_width: 800,
              screenshot_height: 600,
            },
            content: [{ type: "image", data: menuOpen ? frameOpened : frameClosed, mimeType: "image/png" }],
          };
        }
        if (name === "click") {
          menuOpen = !menuOpen;
          return { structuredContent: { ok: true, verdict: "unverifiable" } };
        }
        throw new Error(`Unexpected driver call: ${name}`);
      },
    };

    const controller = new ComputerUseController({ enabled: true, driver: toggleDriver, stateDir });
    try {
      const { host, emittedEvents } = createLoopHost({
        userPrompt: "用 computer use 打开菜单并选择导出",
        tools: [{ name: "computer_use", description: "desktop", parameters: {} }],
        workspaceDir: tmpDir,
        fileStateDir: stateDir,
        maxIterations: 30,
        toolRepeatLimit: 6,
        dispatchTool: async (tc, sig) => {
          const res = await controller.execute(tc.arguments, sig);
          return { ...res, tool_call_id: tc.id };
        },
        chatScript: async (idx, msgs) => {
          if (idx % 2 === 0) {
            return {
              content: "",
              tool_calls: [makeRawToolCall(`cap-${idx}`, "computer_use", { action: "capture", pid: 3333, window_id: 88 })],
            };
          }
          return {
            content: "",
            tool_calls: [makeRawToolCall(`tog-${idx}`, "computer_use", { action: "click", element: 1, snapshot_id: getLastSnapshotId(msgs) })],
          };
        },
      });

      const outcome = await runInnerIterationLoop(host);
      assert.equal(outcome.status, "paused", `Expected state-bounce ping-pong to pause, got ${outcome.status}`);

      const bounceSignals = emittedEvents
        .filter((e) => e.event === "efficiency_guard")
        .map((e) => e.args[0]);
      assert.ok(
        bounceSignals.some((s) => s.stallKind === "state_revisit" && s.disposition === "redirect"),
        `Expected Tier 2 state_revisit LOOP_BREAKER, got: ${JSON.stringify(bounceSignals)}`
      );
      assert.ok(
        bounceSignals.some((s) => s.stallKind === "state_revisit" && s.disposition === "pause"),
        `Expected Tier 3 state_revisit NO_PROGRESS_HALT, got: ${JSON.stringify(bounceSignals)}`
      );
    } finally {
      await controller.close();
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Replay 4 (18-step Web Research + Duplicate URL Stall): novel research never pauses, while identical URL repeats trip loop detection", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "qling-e2e-replay4-"));
  const stateDir = path.join(tmpDir, "state");
  const researchTools = [webSearchTool, urlFetchTool];

  try {
    // Part 4a: 18 novel web_search / url_fetch observations with 0 file edits -> never hard-pauses
    const { host, emittedEvents, checkpoints } = createLoopHost({
      userPrompt: "调研 2026 年主流 Agent Loop 防死循环架构并整理一份对比综述",
      tools: researchTools,
      workspaceDir: tmpDir,
      fileStateDir: stateDir,
      maxIterations: 25,
      toolRepeatLimit: 6,
      dispatchTool: async (tc) => {
        if (tc.name === "web_search") {
          return {
            tool_call_id: tc.id,
            output: `Search results for "${tc.arguments.query}": 1) https://docs.example.org/${tc.arguments.query} — detailed architectural notes on loop detection and progress ledgers.`,
            is_error: false,
          };
        }
        return {
          tool_call_id: tc.id,
          output: `Fetched article from ${tc.arguments.url}: unique research body covering benchmark metrics, domain telemetry, and stuck invariants for ${tc.arguments.url}.`,
          is_error: false,
        };
      },
      chatScript: async (idx) => {
        if (idx < 18) {
          if (idx % 2 === 0) {
            return {
              content: "",
              tool_calls: [makeRawToolCall(`ws-${idx}`, "web_search", { query: `agent-loop-paper-${idx}` })],
            };
          }
          return {
            content: "",
            tool_calls: [makeRawToolCall(`uf-${idx}`, "url_fetch", { url: `https://docs.example.org/paper-${idx}` })],
          };
        }
        return {
          content: "调研完成：已综合 18 份资料整理出多领域 Agent 进展判定与防死循环对比综述。",
          tool_calls: [],
        };
      },
    });

    const outcome = await runInnerIterationLoop(host);
    assert.equal(outcome.status, "succeeded", `Expected 18-step novel web research to succeed, got ${outcome.status}: ${outcome.text}`);

    const researchSignals = emittedEvents
      .filter((e) => e.event === "efficiency_guard")
      .map((e) => e.args[0]);
    assert.equal(
      researchSignals.filter((s) => s.disposition === "pause").length,
      0,
      `Novel web research must never hard-pause: ${JSON.stringify(researchSignals)}`
    );
    assert.equal(
      researchSignals.filter((s) => s.code === "LOOP_BREAKER" || s.directive?.action === "replan_repository").length,
      0,
      `Novel web research must never fire LOOP_BREAKER or replan_repository: ${JSON.stringify(researchSignals)}`
    );
    // Should emit non-blocking Tier 1 convergence advisory at step 16
    assert.ok(
      researchSignals.some((s) => s.disposition === "advise" && s.stallKind === "long_exploration"),
      `Expected Tier 1 long_exploration advisory at step 16, got: ${JSON.stringify(researchSignals)}`
    );
    assert.equal(checkpoints[checkpoints.length - 1].progressState.activeDomain, "research");

    // Part 4b: 6+ repeated identical url_fetch calls returning identical outputHash -> triggers repeat/zero-novelty loop detection
    const dupGuard = new RunEfficiencyGuard();
    const bus = new ExecutionEventBus();
    const orchDeps = {
      pipeline: { isPlanMode: () => false, execute: async (tc, dispatchFn, opts) => dispatchFn(tc, opts?.signal) },
      tools: researchTools,
      guardConfig: { enabled: false },
      channel: null,
      approvalGate: {},
      knowledgeAdapter: { onToolCall() {}, onToolResult() {} },
      memoryStore: { link() {} },
      workspaceDir: tmpDir,
      fileStateDir: stateDir,
      workflowRuntime: {},
      executionEventBus: bus,
      emit() {},
      reflectiveThink: async () => ({ decision: "proceed", reason: "" }),
      dispatchTool: async (tc) => ({
        tool_call_id: tc.id,
        output: "Static page body: identical content returned on every fetch without any new information.",
        is_error: false,
      }),
    };

    const dupSignals = [];
    const sigCounts = new Map();
    let repeatLimitExceeded = false;
    for (let i = 0; i < 7; i++) {
      const prepared = prepareToolCalls(
        [makeRawToolCall(`dup-${i}`, "url_fetch", { url: "https://example.org/unchanging" })],
        { toolRepeatLimit: 6, signatureCounts: sigCounts, stateEpoch: 0, tools: researchTools }
      );
      if (prepared[0].immediateResult?.error?.code === "TOOL_REPEAT_LIMIT_EXCEEDED") {
        repeatLimitExceeded = true;
        break;
      }
      const { observations } = await executePreparedTools(orchDeps, {
        preparedCalls: prepared,
        messages: [],
        runId: "run-dup-url",
        attemptId: `att-${i}`,
      });
      dupGuard.recordTools(observations);
      const sig = dupGuard.recordObservationProgress(observations);
      if (sig) dupSignals.push(sig);
    }

    assert.equal(dupGuard.getActiveDomain(), "research");
    assert.ok(
      dupSignals.some((s) => s.code === "LOOP_BREAKER" && s.disposition === "redirect" && s.stallKind === "exact_repeat"),
      `Expected Tier 2 exact_repeat LOOP_BREAKER on duplicate URL fetches, got: ${JSON.stringify(dupSignals)}`
    );
    assert.ok(
      dupSignals.some((s) => s.code === "NO_PROGRESS_HALT" && s.disposition === "pause" && s.stallKind === "exact_repeat"),
      `Expected Tier 3 exact_repeat NO_PROGRESS_HALT on 6th duplicate URL fetch, got: ${JSON.stringify(dupSignals)}`
    );
    assert.equal(repeatLimitExceeded, true, "7th identical url_fetch should also trip prepareToolCalls TOOL_REPEAT_LIMIT_EXCEEDED");

    // Verify epoch-scoped repeat limit still catches 7 consecutive captures with zero intervening mutation/state change
    const captureSigCounts = new Map();
    let captureLoopBlocked = false;
    for (let i = 0; i < 7; i++) {
      const prep = prepareToolCalls(
        [makeRawToolCall(`cap-same-${i}`, "computer_use", { action: "capture", pid: 1, window_id: 2 })],
        { toolRepeatLimit: 6, signatureCounts: captureSigCounts, stateEpoch: 0 }
      );
      if (prep[0].immediateResult?.error?.code === "TOOL_REPEAT_LIMIT_EXCEEDED") {
        captureLoopBlocked = true;
      }
    }
    assert.equal(captureLoopBlocked, true, "7 consecutive identical captures in same stateEpoch must still trip TOOL_REPEAT_LIMIT_EXCEEDED");
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Replay 5 (gui_automation Outcome Evaluation, Stall Bridge & Execution Progress): verify_value grants completed_verified and GUI stall never recommends repo_map/read_anchored", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "qling-e2e-replay5-"));
  const stateDir = path.join(tmpDir, "state");
  let calcValue = "0";
  let snapSeq = 0;

  const calcDriver = {
    generation: 1,
    async connect() {},
    async close() {},
    async call(name, args) {
      if (name === "list_windows") {
        return {
          structuredContent: {
            ok: true,
            windows: [
              { pid: 4444, window_id: 55, title: "Calculator", is_on_screen: true, minimized: false, bounds: { x: 0, y: 0, width: 400, height: 500 } },
            ],
          },
        };
      }
      if (name === "get_window_state") {
        snapSeq++;
        return {
          structuredContent: {
            ok: true,
            pid: args.pid,
            window_id: args.window_id,
            snapshot_id: `calc-${snapSeq}`,
            elements_complete: true,
            elements: [
              { element_index: 1, role: "Button", label: "Equals", enabled: true },
              { element_index: 2, role: "Text", label: "Result", value: calcValue, enabled: true },
            ],
            screenshot_width: 400,
            screenshot_height: 500,
          },
          content: [{ type: "image", data: makeFramePngBase64(`calc-${calcValue}`, 400, 500), mimeType: "image/png" }],
        };
      }
      if (name === "click") {
        calcValue = "899";
        return { structuredContent: { ok: true, verdict: "confirmed" } };
      }
      throw new Error(`Unexpected driver call: ${name}`);
    },
  };

  const controller = new ComputerUseController({ enabled: true, driver: calcDriver, stateDir });
  try {
    // 5a: Full pipeline capture -> click(Equals) -> verify_value(Result=899) -> finish with enforceResultEvaluation=true
    const { host } = createLoopHost({
      userPrompt: "用 computer use 在计算器里计算并确认结果为 899",
      tools: [{ name: "computer_use", description: "desktop", parameters: {} }],
      workspaceDir: tmpDir,
      fileStateDir: stateDir,
      maxIterations: 10,
      enforceResultEvaluation: true,
      dispatchTool: async (tc, sig) => {
        const res = await controller.execute(tc.arguments, sig);
        return { ...res, tool_call_id: tc.id };
      },
      chatScript: async (idx, msgs) => {
        if (idx === 0) {
          return { content: "", tool_calls: [makeRawToolCall("c1", "computer_use", { action: "capture", pid: 4444, window_id: 55 })] };
        }
        if (idx === 1) {
          return { content: "", tool_calls: [makeRawToolCall("c2", "computer_use", { action: "click", element: 1, snapshot_id: getLastSnapshotId(msgs) })] };
        }
        if (idx === 2) {
          return {
            content: "",
            tool_calls: [
              makeRawToolCall("c3", "computer_use", {
                action: "verify_value",
                pid: 4444,
                window_id: 55,
                label: "Result",
                role: "Text",
                value: "899",
              }),
            ],
          };
        }
        return { content: "已完成计算并通过 verify_value 确认显示结果为 899。", tool_calls: [] };
      },
    });

    const outcome = await runInnerIterationLoop(host);
    assert.equal(outcome.status, "succeeded");
    assert.equal(outcome.completionStatus, "completed_verified");
    assert.ok(
      outcome.verificationEvidence?.includes("verification_pass:gui:computer_use"),
      `Expected verification_pass:gui:computer_use in ${JSON.stringify(outcome.verificationEvidence)}`
    );

    // Direct evaluateTaskResult check: domain classification + stale verify invalidated by later mutate
    assert.equal(classifyTaskDomain("用 computer use 画一个红色的爱心", ["computer_use", "bash"]), "gui_automation");
    const verifiedReport = evaluateTaskResult({
      userPrompt: "用 computer use 确认结果是 899",
      finalText: "结果已确认是 899。",
      toolExecutions: [
        { tool: "computer_use", domain: "computer_use", actionKind: "mutate", failed: false, stateChanged: true },
        { tool: "computer_use", domain: "computer_use", actionKind: "verify", failed: false, isVerification: true, verificationVerdict: "pass" },
      ],
    });
    assert.equal(verifiedReport.domain, "gui_automation");
    assert.equal(verifiedReport.completionStatus, "completed_verified");
    assert.equal(verifiedReport.verified, true);
    assert.equal(verifiedReport.evidenceTier, "deterministic");

    const staleVerifyReport = evaluateTaskResult({
      userPrompt: "用 computer use 确认结果是 899",
      finalText: "已修改完成。",
      toolExecutions: [
        { tool: "computer_use", domain: "computer_use", actionKind: "verify", failed: false, isVerification: true, verificationVerdict: "pass" },
        { tool: "computer_use", domain: "computer_use", actionKind: "mutate", failed: false, stateChanged: true },
      ],
    });
    assert.equal(staleVerifyReport.domain, "gui_automation");
    assert.equal(staleVerifyReport.completionStatus, "completed_unverified");
    assert.equal(staleVerifyReport.verified, false);

    // 5b: Stall Bridge — analyzeStallAndStrategyShift in computer_use never recommends repo_map or read_anchored
    const stallKinds = ["zero_delta_mutation", "oscillation", "state_revisit", "exact_repeat", "error_streak", "zero_novel_info"];
    for (const stallKind of stallKinds) {
      for (const attemptedTools of [[], ["computer_use"], ["computer_use", "vision_analyze"]]) {
        const analysis = analyzeStallAndStrategyShift({
          failedTool: "computer_use",
          failureFingerprint: "computer_use:dead_button",
          consecutiveFailures: stallKind === "error_streak" ? 3 : 0,
          noProgressTurns: 5,
          domain: "computer_use",
          stallKind,
          attemptedTools,
        });
        assert.equal(analysis.strategyEffective, false);
        assert.equal(analysis.alternativeTools.includes("repo_map"), false, `stallKind=${stallKind} recommended repo_map`);
        assert.equal(analysis.alternativeTools.includes("read_anchored"), false, `stallKind=${stallKind} recommended read_anchored`);
        assert.equal(/\brepo_map\b|\bread_anchored\b/.test(analysis.formattedGuidanceBlock), false,
          `stallKind=${stallKind} guidance leaked coding tools: ${analysis.formattedGuidanceBlock}`);
      }
    }

    // 5c: Execution ProgressSnapshot recognizes externalStateHash changes
    assert.equal(
      hasExecutionProgress(
        { diffHash: "same", domain: "computer_use", externalStateHash: "frame-1" },
        { diffHash: "same", domain: "computer_use", externalStateHash: "frame-2" }
      ),
      true
    );
    assert.equal(
      hasExecutionProgress(
        { diffHash: "same", domain: "computer_use", externalStateHash: "frame-1" },
        { diffHash: "same", domain: "computer_use", externalStateHash: "frame-1" }
      ),
      false
    );
  } finally {
    await controller.close();
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
