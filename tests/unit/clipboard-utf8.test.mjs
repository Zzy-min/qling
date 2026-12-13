import test from "node:test";
import assert from "node:assert/strict";
import { readClipboardText, writeClipboardText } from "../../dist/runtime/clipboard.js";

test("clipboard roundtrip preserves Chinese UTF-8 characters on Windows", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-specific clipboard encoding test");
    return;
  }
  const previous = await readClipboardText();
  const sample = "轻灵拖选复制中文测试：你好世界！\n第二行 ABC 123";
  try {
    await writeClipboardText(sample);
    const actual = (await readClipboardText()).replace(/\r\n/g, "\n");
    assert.ok(actual === sample, "clipboard content changed or acquired extra characters");
  } finally {
    const current = (await readClipboardText()).replace(/\r\n/g, "\n");
    if (current === sample) await writeClipboardText(previous);
  }
});
