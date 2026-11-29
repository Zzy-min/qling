import test from "node:test";
import assert from "node:assert/strict";
import { FullscreenRenderer } from "../../dist/tui/fullscreen.js";

test("multiline bash tool command never emits embedded newlines or bleeds into input box", () => {
  const writes = [];
  const renderer = new FullscreenRenderer(
    { workspace: "Users/Lenovo", model: "deepseek-v4-1-flash-1017", ready: false, tokens: 128000 },
    { stdinTTY: true, stdoutTTY: true, columns: 96, rows: 24, colorMode: "none" },
    {
      write: (chunk) => writes.push(chunk),
      now: () => new Date("2026-11-16T10:14:11+08:00"),
    }
  );

  renderer.start();
  renderer.appendTool(
    "bash",
    "python - <<'PYEOF'\np = r\"C:\\Users\\Lenovo\\build_huang_pdf.py\"\ns = io.open(p, encoding=\"utf-8\").read()\nprint(len(s))\nPYEOF",
    "running"
  );
  renderer.setProgress("agent", 251600);
  renderer.setInput("", "输入任务，/help 查看命令", 0);

  const lines = renderer.compose();
  assert.equal(lines.length, 24, "composed frame height must match terminal rows");
  for (let i = 0; i < lines.length; i++) {
    assert.equal(
      /[\r\n]/.test(lines[i]),
      false,
      `row ${i} must not contain embedded CR/LF: ${JSON.stringify(lines[i])}`
    );
  }
  const joined = lines.join("\n");
  assert.match(joined, /执行命令/);
  assert.match(joined, /输入任务，\/help 查看命令/);
  renderer.stop();
});
