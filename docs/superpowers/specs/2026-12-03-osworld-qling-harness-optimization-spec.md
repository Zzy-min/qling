# OSWorld Qling Harness Forensic Audit & Optimization Spec

**Date**: 2026-12-03  
**Base Commit**: `c2268d1`

## 1. Harness Confirmation
Forensic inspection of `~/.qling/sessions/session-1796305109150.json` and `E:\qling-benchmarks\runs\grok47-*` confirmed that **all benchmarks ran through Qling's real Agent harness** (`AgentLoop` + `runInnerLoop` + Qling tools + permission guard + `grok-account / grok-4.7` and `deepseek-v4-1-flash-1017`), NOT a mock or bare LLM call.

## 2. Root Causes Found in OSWorld 0/10 Run
1. **Missing `WSLENV` blocked `vision_analyze` (`[Approval Denied]`)**:
   - WSL2 Python spawned Windows `qling` without `WSLENV`, so `QLING_PERMISSIONS_MODE=allow` and `QLING_TRUST_ALL_WORKSPACES=true` were dropped across the WSL2→Win32 boundary. Every `vision_analyze` call was rejected with `APPROVAL_DENIED`.
2. **WSL PATH resolved to `/mnt/e/Tools/npm-global/qling` instead of `dist/index.js`**:
   - `is_windows_cli` evaluated to `False`, so `/mnt/e/...` paths were passed to Windows `node.exe` instead of `E:\...`.
3. **Foreground app truncated by hidden `gnome-shell` elements**:
   - `compact_a11y_tree()` iterated XML in document order without filtering invisible/zero-bounds `gnome-shell` calendar/notification nodes (`01..31`), exhausting `max_chars=5000` before the active foreground app (Settings, VS Code, LibreOffice, Chrome) appeared.
4. **No Set-of-Mark (SoM) visual grounding & unhandled `TimeoutExpired`**:
   - Raw screenshots lacked numbered bounding-box overlays, and `subprocess.TimeoutExpired` crashed 2 tasks at Step 1.

## 3. Fixes
- Under WSL2, prefer `["/mnt/c/nvm4w/nodejs/node.exe", "D:\\Projects\\Active\\AI\\qling\\dist\\index.js"]`, set `is_windows_cli=True`, pass `--workspace <win_screenshot_dir>`, and export `WSLENV` with `QLING_PERMISSIONS_MODE:QLING_TRUST_ALL_WORKSPACES:QLING_RUN_DEADLINE_MS`.
- Rewrite `compact_a11y_tree()` / `extract_a11y_elements()` to filter invisible/zero-bounds nodes, prioritize foreground non-shell applications (80% budget) before compact `gnome-shell` controls (20% budget), and assign `[1]`, `[2]`, ... SoM IDs.
- Render Set-of-Mark bounding boxes into `step_NNN_som.png` via PIL when available.
- Catch `subprocess.TimeoutExpired` gracefully, rotate `session_id` every 6 steps, and instruct Qling explicitly not to run local-host `bash`/`edit`/`computer_use` on the remote-VM task.
