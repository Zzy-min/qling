import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { ComputerUseController } from "../../dist/computer-use/controller.js";
import { registerComputerUseTelemetrySink } from "../../dist/computer-use/telemetry.js";
import {
  clearVisionAnalyzeCache,
  extractPngDimensions,
  runVisionAnalyze,
} from "../../dist/tools/vision-analyze.js";

function makePng(width, height, fillByte = 1) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from("IHDR", "ascii");
  const ihdrData = Buffer.alloc(13, fillByte);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  const crc = Buffer.alloc(4, fillByte);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, crc]);
}

function makeMockDriver() {
  let frameByte = 1;
  const calls = [];
  const driver = {
    generation: 1,
    setFrameByte(b) { frameByte = b; },
    calls,
    async connect() {},
    async close() {},
    async call(name, args) {
      calls.push({ name, args });
      if (name === "list_windows") {
        return {
          structuredContent: {
            ok: true,
            windows: [
              {
                pid: 77,
                window_id: 200,
                title: "Paint",
                is_on_screen: true,
                minimized: false,
                bounds: { x: 0, y: 0, width: 1000, height: 700 },
              },
            ],
          },
        };
      }
      if (name === "get_window_state") {
        const png = makePng(1000, 700, frameByte);
        const maxEl = args.max_elements ?? 300;
        const elements = maxEl <= 1
          ? []
          : [
              { index: 1, role: "button", label: "Heart", enabled: true, bbox: { x: 100, y: 50, width: 40, height: 40 } },
              { index: 2, role: "button", label: "Red", enabled: true, bbox: { x: 200, y: 50, width: 30, height: 30 } },
              { index: 3, role: "textbox", label: "Search", enabled: true, value: "abc", bbox: { x: 300, y: 50, width: 120, height: 28 } },
            ];
        return {
          structuredContent: {
            ok: true,
            pid: 77,
            window_id: 200,
            title: "Paint",
            snapshot_id: `native-${calls.length}`,
            screenshot_width: 1000,
            screenshot_height: 700,
            elements,
          },
          content: [{ type: "image", mimeType: "image/png", data: png.toString("base64") }],
        };
      }
      return { structuredContent: { ok: true, verdict: "confirmed" } };
    },
  };
  return driver;
}

test("computer_use v3: auto_capture chains fresh snapshot_id inline, computes element center, and filters elements", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-cu-v3-auto-"));
  const driver = makeMockDriver();
  const frames = [];
  const actions = [];
  const controller = new ComputerUseController({
    enabled: true,
    driver,
    stateDir,
    identity: () => "sess-v3:run-1",
    telemetry: {
      onFrameCaptured: (f) => frames.push(f),
      onActionEvent: (a) => actions.push(a),
    },
  });

  try {
    // 1. capture with element_filter narrows returned elements and computes center
    const cap1 = JSON.parse((await controller.execute({
      action: "capture",
      pid: 77,
      window_id: 200,
      element_filter: "heart",
    })).output);
    assert.equal(cap1.ok, true);
    assert.equal(cap1.data.total_elements, 3);
    assert.equal(cap1.data.returned_elements, 1);
    assert.equal(cap1.data.elements[0].label, "Heart");
    assert.deepEqual(cap1.data.elements[0].center, { x: 120, y: 70 });
    assert.equal(frames.length, 1);
    assert.equal(frames[0].sessionId, "sess-v3");

    // 2. click with auto_capture:true returns post_capture with a fresh usable snapshot_id
    driver.setFrameByte(2);
    const clickRes = JSON.parse((await controller.execute({
      action: "click",
      snapshot_id: cap1.snapshot_id,
      element: 1,
      auto_capture: true,
      settle_ms: 0,
    })).output);
    assert.equal(clickRes.ok, true);
    assert.equal(clickRes.next, "use_post_capture_snapshot_id");
    assert.ok(clickRes.post_capture?.snapshot_id);
    assert.notEqual(clickRes.post_capture.snapshot_id, cap1.snapshot_id);
    assert.equal(clickRes.post_capture.screen_changed, true);
    assert.equal(frames.length, 2);
    assert.equal(actions.filter((a) => a.action === "click" && a.phase === "end")[0]?.status, "succeeded");

    // 3. Immediately use post_capture.snapshot_id for next click without separate capture!
    const click2 = JSON.parse((await controller.execute({
      action: "click",
      snapshot_id: clickRes.post_capture.snapshot_id,
      element: 2,
    })).output);
    assert.equal(click2.ok, true);
  } finally {
    await controller.close();
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("computer_use v3: batch executes multi-step background macro with single preflight and emits per-step telemetry", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-cu-v3-batch-"));
  const driver = makeMockDriver();
  const actions = [];
  const unsub = registerComputerUseTelemetrySink({
    onActionEvent: (a) => actions.push(a),
  });
  const controller = new ComputerUseController({ enabled: true, driver, stateDir });

  try {
    const cap = JSON.parse((await controller.execute({
      action: "capture",
      pid: 77,
      window_id: 200,
    })).output);
    assert.equal(cap.ok, true);

    driver.setFrameByte(1); // Keep same frame for batch preflight
    const batchRes = JSON.parse((await controller.execute({
      action: "batch",
      snapshot_id: cap.snapshot_id,
      settle_ms: 0,
      steps: [
        { action: "click", element: 1, delay_after_ms: 0 },
        { action: "click", element: 2, delay_after_ms: 0 },
        { action: "drag", x: 300, y: 200, to_x: 600, to_y: 450, delay_after_ms: 0 },
      ],
    })).output);

    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.steps_executed, 3);
    assert.equal(batchRes.steps_total, 3);
    assert.ok(batchRes.post_capture?.snapshot_id, "batch defaults to auto_capture:true");
    // Verify all dispatched actions used background delivery_mode
    const inputCalls = driver.calls.filter((c) => c.name === "click" || c.name === "drag");
    assert.equal(inputCalls.length, 3);
    for (const c of inputCalls) {
      assert.equal(c.args.delivery_mode, "background");
    }
    // Verify per-step telemetry emitted
    const ended = actions.filter((a) => a.phase === "end");
    assert.equal(ended.length, 3);
    assert.equal(ended[2].action, "drag");
    assert.equal(ended[2].batchIndex, 3);
    assert.equal(ended[2].batchTotal, 3);
  } finally {
    unsub();
    await controller.close();
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("computer_use v3: a batch that fails after dispatching input reports unknown_outcome", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-cu-v3-batch-fail-"));
  const driver = makeMockDriver();
  const baseCall = driver.call.bind(driver);
  let inputDispatched = 0;
  // Step 1 dispatches, step 2 rejects at the driver: a partial batch with real GUI side effects.
  driver.call = async (name, args) => {
    if ((name === "click" || name === "drag") && ++inputDispatched === 2) {
      throw new Error("driver transport lost");
    }
    return baseCall(name, args);
  };
  const controller = new ComputerUseController({ enabled: true, driver, stateDir });

  try {
    const cap = JSON.parse((await controller.execute({ action: "capture", pid: 77, window_id: 200 })).output);
    assert.equal(cap.ok, true);
    driver.setFrameByte(1);
    const res = await controller.execute({
      action: "batch",
      snapshot_id: cap.snapshot_id,
      settle_ms: 0,
      steps: [
        { action: "click", element: 1, delay_after_ms: 0 },
        { action: "click", element: 2, delay_after_ms: 0 },
      ],
    });
    const out = JSON.parse(res.output);
    assert.equal(out.ok, false);
    assert.equal(out.verdict, "unknown_outcome");
    // Recovery must see that input was actually dispatched so it cannot replay the batch blindly.
    assert.equal(res.meta?.computerUse?.inputDispatchAttempted, true);
  } finally {
    await controller.close();
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("computer_use v3: restore_window invokes non-intrusive restore and supports auto_capture", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-cu-v3-restore-"));
  const driver = makeMockDriver();
  let restoredHwnd = null;
  const controller = new ComputerUseController({
    enabled: true,
    driver,
    stateDir,
    restoreWindowImpl: async (hwnd) => {
      restoredHwnd = hwnd;
      return true;
    },
  });

  try {
    const res = JSON.parse((await controller.execute({
      action: "restore_window",
      pid: 77,
      window_id: 200,
      settle_ms: 0,
      auto_capture: true,
    })).output);
    assert.equal(res.ok, true);
    assert.equal(res.non_intrusive, true);
    assert.equal(restoredHwnd, 200);
    assert.ok(res.post_capture?.snapshot_id);
  } finally {
    await controller.close();
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("vision_analyze v3: locate mode caps max_tokens, injects PNG IHDR dimensions, and caches identical queries", async () => {
  clearVisionAnalyzeCache();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-vision-v3-"));
  const imgPath = path.join(tmpDir, "paint.png");
  const png = makePng(1280, 720, 5);
  await fs.writeFile(imgPath, png);

  assert.deepEqual(extractPngDimensions(png), { width: 1280, height: 720 });

  let postCount = 0;
  let lastPayload = null;
  const mockPost = async (_url, payload) => {
    postCount++;
    lastPayload = payload;
    return {
      data: {
        choices: [{ message: { content: '{"targets":[{"label":"Heart","x":412,"y":96}]}' } }],
      },
    };
  };

  try {
    const env = {
      QLING_VISION_PROVIDER: "deepseek",
      QLING_VISION_MODEL: "deepseek-flash",
      QLING_VISION_API_KEY: "sk-test-key",
      QLING_WORKSPACE_DIR: tmpDir,
    };

    const first = await runVisionAnalyze(
      { image_path: imgPath, prompt: "Find Heart icon", mode: "locate" },
      { env, postImpl: mockPost, enableCache: true }
    );
    assert.equal(first.is_error, undefined);
    assert.equal(postCount, 1);
    assert.equal(lastPayload.max_tokens, 1024);
    assert.equal(lastPayload.messages[0].role, "system");
    const userText = lastPayload.messages[1].content[0].text;
    assert.match(userText, /1280x720 px/);

    // Identical query hits LRU cache without calling network again
    const second = await runVisionAnalyze(
      { image_path: imgPath, prompt: "Find Heart icon", mode: "locate" },
      { env, postImpl: mockPost, enableCache: true }
    );
    assert.equal(postCount, 1);
    assert.equal(second.meta?.cached, true);
  } finally {
    clearVisionAnalyzeCache();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
