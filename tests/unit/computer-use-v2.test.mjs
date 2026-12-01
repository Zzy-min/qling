import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { ComputerUseController } from "../../dist/computer-use/controller.js";
import { isComputerObservation } from "../../dist/computer-use/schema.js";

function makePng(width, height, fillByte = 1) {
  // Minimal PNG header + IHDR chunk with exact dimensions (validates signature & IHDR check)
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

test("computer_use v2: wait observation, drag action, richer element metadata, screen_changed, and error diagnostics", async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-cu-v2-"));
  const calls = [];
  let frameByte = 1;
  let nextActionFails = false;

  const driver = {
    generation: 1,
    async connect() {},
    async close() {},
    async call(name, args) {
      calls.push({ name, args });
      if (name === "list_windows") return { structuredContent: { windows: [{
        pid: 42, window_id: 100, is_on_screen: true, minimized: false,
        bounds: { x: 0, y: 0, width: 800, height: 600 },
      }] } };
      if (name === "get_window_state") {
        const png = makePng(800, 600, frameByte);
        return {
          structuredContent: {
            ok: true,
            pid: 42,
            window_id: 100,
            snapshot_id: `native-${calls.length}`,
            screenshot_width: 800,
            screenshot_height: 600,
            elements: [
              {
                index: 1,
                role: "textbox",
                label: "Search",
                enabled: true,
                value: "hello",
                focused: true,
                bbox: { x: 10, y: 20, width: 200, height: 32 },
              },
              {
                index: 2,
                role: "checkbox",
                label: "Remember",
                enabled: true,
                checked: true,
                bounds: { left: 10, top: 60, right: 30, bottom: 80 },
              },
            ],
          },
          content: [{ type: "image", mimeType: "image/png", data: png.toString("base64") }],
        };
      }
      if (name === "drag") {
        if (nextActionFails) {
          nextActionFails = false;
          const errPng = makePng(800, 600, 9);
          return {
            isError: true,
            structuredContent: { ok: false, message: "target occluded during drag" },
            content: [{ type: "image", mimeType: "image/png", data: errPng.toString("base64") }],
          };
        }
        return { structuredContent: { ok: true, verdict: "confirmed" } };
      }
      return { structuredContent: { ok: true } };
    },
  };

  const controller = new ComputerUseController({ enabled: true, driver, stateDir });

  try {
    // 1. wait is an observation action and works without driver capture
    assert.equal(isComputerObservation({ action: "wait" }), true);
    const waitRes = await controller.execute({ action: "wait", duration_ms: 60 });
    assert.equal(waitRes.is_error, false);
    const waitJson = JSON.parse(waitRes.output);
    assert.equal(waitJson.waited_ms, 60);

    // 2. capture returns richer element metadata + screen_changed=true on first frame
    const cap1 = JSON.parse((await controller.execute({ action: "capture", pid: 42, window_id: 100 })).output);
    assert.equal(cap1.ok, true);
    assert.equal(cap1.data.screen_changed, true);
    assert.equal(cap1.data.elements[0].value, "hello");
    assert.equal(cap1.data.elements[0].focused, true);
    assert.deepEqual(cap1.data.elements[0].bbox, { x: 10, y: 20, width: 200, height: 32 });
    assert.equal(cap1.data.elements[1].checked, true);
    assert.deepEqual(cap1.data.elements[1].bbox, { x: 10, y: 60, width: 20, height: 20 });

    // 3. identical capture reports screen_changed=false
    const cap2 = JSON.parse((await controller.execute({ action: "capture", pid: 42, window_id: 100 })).output);
    assert.equal(cap2.data.screen_changed, false);

    // 4. drag pixel-to-pixel with current snapshot_id
    const dragRes = JSON.parse(
      (await controller.execute({
        action: "drag",
        snapshot_id: cap2.snapshot_id,
        x: 50,
        y: 60,
        to_x: 300,
        to_y: 400,
      })).output
    );
    assert.equal(dragRes.ok, true);
    assert.equal(dragRes.verdict, "confirmed");
    const lastDragCall = calls.at(-1);
    assert.equal(lastDragCall.name, "drag");
    assert.equal(lastDragCall.args.delivery_mode, "background");
    assert.equal(lastDragCall.args.to_x, 300);

    // 5. changed frame reports screen_changed=true; failed drag preserves driver_message + error_screenshot
    frameByte = 2;
    const cap3 = JSON.parse((await controller.execute({ action: "capture", pid: 42, window_id: 100 })).output);
    assert.equal(cap3.data.screen_changed, true);

    nextActionFails = true;
    const failDrag = JSON.parse(
      (await controller.execute({
        action: "drag",
        snapshot_id: cap3.snapshot_id,
        element: 1,
        to_element: 2,
      })).output
    );
    assert.equal(failDrag.ok, false);
    assert.equal(failDrag.driver_message, "target occluded during drag");
    assert.ok(failDrag.error_screenshot?.path, "error screenshot artifact should be persisted");
  } finally {
    await controller.close();
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
