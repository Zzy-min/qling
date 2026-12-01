# Fullscreen TUI Multi-line Tool Command Render Overlap Fix Spec

## Problem Statement
When a tool call (such as `bash` with a multi-line heredoc `python - <<'PYEOF'\n...`) has embedded `\n` / `\r\n` characters in `entry.command`, `FullscreenTui.entryLines()` puts the multi-line string into a single array element in `lines`. `sanitizeLine()` strips `\r` and most control characters (`\x00-\x08`, `\x0b-\x1f`), **but leaves `\n` (`\x0a`) intact**.

Because `compose()` and `render()` assume a strict 1-to-1 mapping (`1 array element == 1 terminal row`), an element containing `\n` advances the terminal cursor down multiple rows during `\x1b[${row};1H\x1b[2K${line}`, causing:
1. Tool command lines to bleed into the `◯ 正在执行…` progress indicator and overlap the bottom input box border (`⚡ 输入任务，/help 查看命令`).
2. Row-diff rendering (`this.previous[index] === lines[index]`) to leave stale/interleaved text across adjacent rows.

## Design
1. **Normalize `entry.command` in `entryLines()` (`kind === "tool"`)**: Collapse any `\r\n?|\n` sequences in `entry.command` into `" ↵ "` before computing `plainBase`, `styledBase`, `room`, and `fit(...)`.
2. **Enforce single-line invariant in `sanitizeLine()`**: Replace any remaining `[\r\n]+` with `" "` so `fit()` and all single-row chrome helpers can never emit an embedded newline.
3. **Normalize line splits**: Use `/\r\n?|\n/` in `entry.kind === "user"` and `entry.output` splits so `\r` never leaks into rendered lines.
4. **Unit verification**: Add a unit test rendering a `FullscreenTui` frame with a multi-line `bash` heredoc command + active progress indicator, asserting every output frame row contains zero `\r`/`\n`, exact row count equals terminal height, and the input box border remains intact.
