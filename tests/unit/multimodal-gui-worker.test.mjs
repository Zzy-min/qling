import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";

import {
  loadImageAsDataUrl,
  pruneHistoricalMessageImages,
  toAnthropicUserBlocks,
  toOpenAiMessageContent,
  toResponsesUserContent,
} from "../../dist/providers/multimodal.js";
import { runGuiWorkerStdio } from "../../dist/cli/gui-worker.js";
import { parseCliArgs } from "../../dist/cli/startup-contract.js";

const execFileAsync = promisify(execFile);

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAD0lEQVR42mP8z8BQz0AEAAALCwH9hY3+WAAAAABJRU5ErkJggg==",
  "base64",
);

describe("Native Multimodal & Persistent GUI Worker", () => {
  it("1. Serializes OpenAI, Anthropic, and Responses user messages with and without images", () => {
    const plain = { role: "user", content: "hello" };
    assert.equal(toOpenAiMessageContent(plain), "hello");
    assert.deepEqual(toAnthropicUserBlocks(plain), [{ type: "text", text: "hello" }]);
    assert.equal(toResponsesUserContent(plain), "hello");

    const imgMsg = {
      role: "user",
      content: "click button",
      images: [{ url: "data:image/png;base64,AAAA", detail: "high" }],
    };
    assert.deepEqual(toOpenAiMessageContent(imgMsg), [
      { type: "text", text: "click button" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "high" } },
    ]);
    assert.deepEqual(toAnthropicUserBlocks(imgMsg), [
      { type: "text", text: "click button" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
    ]);
    assert.deepEqual(toResponsesUserContent(imgMsg), [
      { type: "input_text", text: "click button" },
      { type: "input_image", image_url: "data:image/png;base64,AAAA" },
    ]);
  });

  it("2. pruneHistoricalMessageImages retains only last N images without mutating originals", () => {
    const messages = [
      { role: "user", content: "step 1", images: [{ url: "data:image/png;base64,1" }] },
      { role: "assistant", content: "ok 1" },
      { role: "user", content: "step 2", images: [{ url: "data:image/png;base64,2" }] },
      { role: "assistant", content: "ok 2" },
      { role: "user", content: "step 3", images: [{ url: "data:image/png;base64,3" }] },
    ];
    const pruned = pruneHistoricalMessageImages(messages, 2);
    assert.equal(pruned[0].images, undefined);
    assert.ok(pruned[0].content.includes("[earlier screenshot omitted]"));
    assert.equal(pruned[2].images.length, 1);
    assert.equal(pruned[4].images.length, 1);
    // Original messages remain untouched
    assert.equal(messages[0].images.length, 1);
  });

  it("3. loadImageAsDataUrl validates PNG magic bytes and rejects invalid files", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-mm-"));
    try {
      const pngPath = path.join(tmpDir, "shot.png");
      await fs.writeFile(pngPath, TINY_PNG);
      const att = await loadImageAsDataUrl(pngPath);
      assert.equal(att.mimeType, "image/png");
      assert.equal(att.detail, "high");
      assert.ok(att.url.startsWith("data:image/png;base64,"));

      const badPath = path.join(tmpDir, "bad.bin");
      await fs.writeFile(badPath, Buffer.from("not an image"));
      await assert.rejects(() => loadImageAsDataUrl(badPath), /Unsupported or unrecognized image format/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("4. parseCliArgs supports gui-worker mode and repeatable --image flags", () => {
    const gw = parseCliArgs(["gui-worker", "--model", "grok-4.7"]);
    assert.equal(gw.kind, "ok");
    assert.equal(gw.mode, "gui-worker");
    assert.deepEqual(gw.subArgs, ["--model", "grok-4.7"]);

    const runImg = parseCliArgs(["run", "--image", "a.png", "--image=b.jpg", "inspect"]);
    assert.equal(runImg.kind, "ok");
    assert.equal(runImg.mode, "run");
    assert.deepEqual(runImg.global.images, ["a.png", "b.jpg"]);
    assert.equal(runImg.task, "inspect");
  });

  it("5. runGuiWorkerStdio handles ready -> reset -> step -> shutdown", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines = [];
    output.on("data", (chunk) => {
      for (const l of chunk.toString("utf8").split(/\r?\n/)) {
        if (l.trim()) lines.push(JSON.parse(l));
      }
    });

    const recorded = [];
    const fakeAgent = {
      async waitForInit() {},
      getProvider: () => "grok-account",
      getModel: () => "grok-4.7",
      getSessionId: () => "sess-1",
      reset(sp) {
        recorded.push({ op: "reset", sp });
      },
      addUserMessage(text, _disp, images) {
        recorded.push({ op: "add", text, images });
      },
      async runDetailed() {
        return { status: "succeeded", text: '{"thought":"ok","actions":["DONE"]}' };
      },
      getSessionStats() {
        return { sessionId: "sess-1", turnCount: 1, tokens: 42, promptTokens: 30, completionTokens: 12 };
      },
      async shutdown() {
        recorded.push({ op: "shutdown" });
      },
    };

    const workerPromise = runGuiWorkerStdio({
      createAgent: () => fakeAgent,
      input,
      output,
    });

    input.write(JSON.stringify({ id: "1", op: "reset", systemPrompt: "SYS" }) + "\n");
    input.write(
      JSON.stringify({
        id: "2",
        op: "step",
        text: "go",
        images: [{ dataUrl: `data:image/png;base64,${TINY_PNG.toString("base64")}`, detail: "high" }],
      }) + "\n",
    );
    input.write(JSON.stringify({ id: "3", op: "shutdown" }) + "\n");
    input.end();

    await workerPromise;

    assert.equal(lines[0].type, "ready");
    assert.equal(lines[1].id, "1");
    assert.equal(lines[1].ok, true);
    assert.equal(lines[2].id, "2");
    assert.equal(lines[2].ok, true);
    assert.ok(lines[2].text.includes("DONE"));
    assert.equal(lines[3].id, "3");
    assert.equal(lines[3].op, "shutdown");
    assert.equal(recorded[0].sp, "SYS");
    assert.equal(recorded[1].images.length, 1);
    assert.equal(recorded[2].op, "shutdown");
  });

  it("6. Python OSWorld agent handles interactive A11y, click_mark, diff ratio, and grid JPEG", async () => {
    const pyCandidates = [
      process.env.QLING_PYTHON_BIN,
      process.platform === "win32"
        ? "C:\\Users\\Lenovo\\AppData\\Local\\Programs\\Python\\Python312\\python.exe"
        : "python3",
      "python",
    ].filter(Boolean);
    let pyBin = null;
    for (const c of pyCandidates) {
      try {
        await execFileAsync(c, ["--version"]);
        pyBin = c;
        break;
      } catch {
        // try next
      }
    }
    if (!pyBin) return;

    const pyScript = `
import sys, tempfile, base64
from pathlib import Path
sys.path.insert(0, "benchmarks/osworld")
import qling_osworld_agent as oa

xml = '''<desktop>
  <application name="gnome-shell"><panel name="Top" screencoord="(0,0)" size="(1920,32)" showing="true"/></application>
  <application name="Google Chrome">
    <panel name="EmptyContainer" screencoord="(0,0)" size="(1920,1080)" showing="true"/>
    <push-button name="New Tab" screencoord="(100,40)" size="(30,30)" showing="true"/>
    <push-button name="More actions" screencoord="(1200,500)" size="(24,24)" showing="true"/>
  </application>
</desktop>'''
text, boxes = oa.extract_a11y_elements(xml)
assert len(boxes) >= 2, boxes
target = next(b for b in boxes if b["label"] == "More actions")
resolved = oa.resolve_som_action(f"click_mark({target['id']})", {b["id"]: b for b in boxes})
assert resolved == f"pyautogui.click({target['cx']}, {target['cy']})", resolved

with tempfile.TemporaryDirectory() as td:
    p = Path(td)
    png = base64.b64decode("${TINY_PNG.toString("base64")}")
    out = oa.save_grounded_screenshot({"screenshot": png}, p, 1, boxes)
    assert out and Path(out).exists()
    raw1 = str(p / "step_001.png")
    diff0 = oa.compute_screen_diff_ratio(raw1, raw1)
    assert diff0 is None or diff0 == 0.0
print("PY_OSWORLD_OK")
`;
    const { stdout } = await execFileAsync(pyBin, ["-c", pyScript]);
    assert.ok(stdout.includes("PY_OSWORLD_OK"), stdout);
  });
});
