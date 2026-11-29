# Windows Clipboard UTF-8 Encoding Fix Spec

## Problem Statement
On Windows (especially Chinese locale CP936/GBK), `writeClipboardText()` in `src/runtime/clipboard.ts` pipes UTF-8 text from Node.js to `powershell.exe` `stdin` and runs `Set-Clipboard -Value ([Console]::In.ReadToEnd())`. Because PowerShell's `[Console]::InputEncoding` defaults to the system OEM/ANSI codepage (CP936) rather than UTF-8, Chinese characters are decoded as GBK and written to the clipboard as mojibake (`涓枃` etc.). Similarly, `readClipboardText()` runs `Get-Clipboard -Raw` without setting `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`, causing UTF-8 decoding in Node.js to fail on Chinese clipboard text.

## Design
1. In `src/runtime/clipboard.ts` (`win32` branch):
   - `writeClipboardText`: Set `[Console]::InputEncoding = [System.Text.Encoding]::UTF8;` before `Set-Clipboard -Value ([Console]::In.ReadToEnd())`, and explicitly pass `"utf8"` encoding to `child.stdin.end(text, "utf8")`.
   - `readClipboardText`: Set `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;` before `Get-Clipboard -Raw`.
2. Add `tests/unit/clipboard-utf8.test.mjs` verifying Chinese + ASCII + newline roundtrip via `writeClipboardText` and `readClipboardText`.
