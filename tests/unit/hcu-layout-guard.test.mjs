import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { prepareDriverArgs } from "../../dist/computer-use/driver.js";
import { ComputerUseController } from "../../dist/computer-use/controller.js";
import { isBrowserActEnabled } from "../../dist/tools/browser-act.js";

// Valid 1x1 PNG (8x8/1x1 IHDR matches 1x1)
const ONE_BY_ONE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

describe("Batch 3: HCU Layout Guard & Browser Act", () => {
  it("prepareDriverArgs preserves snapshot_id when schema is snapshot-only or element_index is set, and strips it on pixel calls", () => {
    const withSnapshotOnlySchema = prepareDriverArgs(
      "click",
      { pid: 1, window_id: 2, x: 10, y: 20, snapshot_id: "snap-1" },
      { pid: {}, window_id: {}, x: {}, y: {}, snapshot_id: {} }
    );
    assert.equal(withSnapshotOnlySchema.snapshot_id, "snap-1");

    const pixelWithElementSchema = prepareDriverArgs(
      "click",
      { pid: 1, window_id: 2, x: 10, y: 20, snapshot_id: "snap-1" },
      { pid: {}, window_id: {}, x: {}, y: {}, element_index: {}, snapshot_id: {} }
    );
    assert.equal("snapshot_id" in pixelWithElementSchema, false);

    const withoutSchemaSnapshot = prepareDriverArgs(
      "click",
      { pid: 1, window_id: 2, x: 10, y: 20, snapshot_id: "snap-1" },
      { pid: {}, window_id: {}, x: {}, y: {} }
    );
    assert.equal("snapshot_id" in withoutSchemaSnapshot, false);

    const withElementIndex = prepareDriverArgs(
      "click",
      { pid: 1, window_id: 2, element_index: 3, snapshot_id: "snap-1" },
      { pid: {}, window_id: {}, element_index: {}, snapshot_id: {} }
    );
    assert.equal(withElementIndex.snapshot_id, "snap-1");
  });

  it("emits layout_lease_hash and refuses with GUI_FRAME_STALE when title/focus drifts while bounds stay identical", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-hcu-guard-"));
    let windowTitle = "Inbox - Mail";
    let focused = true;

    const driver = {
      generation: 1,
      async connect() {},
      async close() {},
      async call(name) {
        if (name === "list_windows") {
          return {
            structuredContent: {
              ok: true,
              windows: [
                {
                  pid: 42,
                  window_id: 100,
                  title: windowTitle,
                  is_on_screen: true,
                  minimized: false,
                  focused,
                  bounds: { x: 10, y: 20, width: 800, height: 600 },
                },
              ],
            },
          };
        }
        if (name === "get_window_state") {
          return {
            structuredContent: {
              ok: true,
              pid: 42,
              window_id: 100,
              snapshot_id: "native-snap-1",
              screenshot_width: 1,
              screenshot_height: 1,
              screenshot_png_b64: ONE_BY_ONE_PNG_B64,
              elements: [
                { element_index: 1, role: "button", label: "Send", enabled: true },
              ],
            },
          };
        }
        return { structuredContent: { ok: true } };
      },
    };

    try {
      const controller = new ComputerUseController({
        enabled: true,
        driver,
        stateDir: tmpDir,
      });

      const capRes = await controller.execute({
        action: "capture",
        pid: 42,
        window_id: 100,
      });
      assert.equal(capRes.is_error, false);
      const capBody = JSON.parse(capRes.output);
      assert.ok(capBody.data.layout_lease_hash);
      const snapId = capBody.snapshot_id;

      // Invalid element must still strictly refuse with ELEMENT_NOT_IN_SNAPSHOT
      const missingEl = JSON.parse(
        (await controller.execute({
          action: "click",
          element: 999,
          snapshot_id: snapId,
        })).output
      );
      assert.equal(missingEl.code, "ELEMENT_NOT_IN_SNAPSHOT");

      // Re-capture and mutate window title/focus while keeping bounds identical
      const capRes2 = JSON.parse(
        (await controller.execute({
          action: "capture",
          pid: 42,
          window_id: 100,
        })).output
      );
      windowTitle = "Delete Confirmation Modal";
      focused = false;

      const clickAfterDrift = JSON.parse(
        (await controller.execute({
          action: "click",
          x: 0,
          y: 0,
          snapshot_id: capRes2.snapshot_id,
        })).output
      );
      assert.equal(clickAfterDrift.ok, false);
      assert.equal(clickAfterDrift.code, "GUI_FRAME_STALE");
      assert.match(clickAfterDrift.hint ?? "", /capture/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("browser_act is enabled by default and respects opt-out values", () => {
    assert.equal(isBrowserActEnabled({}), true);
    assert.equal(isBrowserActEnabled({ QLING_BROWSER_ACT: "0" }), false);
    assert.equal(isBrowserActEnabled({ QLING_BROWSER_ACT: "false" }), false);
    assert.equal(isBrowserActEnabled({ QLING_BROWSER_ACT: "off" }), false);
    assert.equal(isBrowserActEnabled({ QLING_BROWSER_ACT: "no" }), false);
  });
});
