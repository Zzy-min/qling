# Implementation Plan: Windows Clipboard UTF-8 Fix

1. Edit `D:\Projects\Active\AI\qling\src\runtime\clipboard.ts`:
   - Pass `"utf8"` to `child.stdin.end(text, "utf8")`.
   - Update `win32` `writeClipboardText` PowerShell command to set `[Console]::InputEncoding = [System.Text.Encoding]::UTF8;`.
   - Update `win32` `readClipboardText` PowerShell command to set `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;`.
2. Add `D:\Projects\Active\AI\qling\tests\unit\clipboard-utf8.test.mjs`.
3. Run `npm run build`, `node --test tests/unit/clipboard-utf8.test.mjs`, and `npm run eval:smoke`.
