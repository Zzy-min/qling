# Implementation Plan: Fullscreen TUI Multi-line Render Overlap Fix

1. Edit `D:\Projects\Active\AI\qling\src\tui\fullscreen.ts`:
   - Update `sanitizeLine(value)` to replace `[\r\n]+` with `" "`.
   - In `entryLines()`:
     - For `entry.kind === "user"`, split with `/\r\n?|\n/`.
     - For `entry.kind === "tool"`, normalize `entry.command` by collapsing `/\s*(?:\r\n?|\n)\s*/g` to `" ↵ "`, and split `entry.output` with `/\r\n?|\n/`.
2. Add `D:\Projects\Active\AI\qling\tests\unit\fullscreen-render-singleline.test.mjs` testing `FullscreenTui` with multi-line `bash` heredoc commands, `setProgress(...)`, and small viewport height.
3. Run `npm run build` and `node --test tests/unit/fullscreen-render-singleline.test.mjs` + existing TUI unit tests.
