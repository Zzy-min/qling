/**
 * Shared UI semantics for both surfaces:
 * - TUI true-color palette (bamboo)
 * - Dashboard CSS tokens
 * - Dashboard task status labels
 *
 * Keep this module free of Node/DOM dependencies so it can be bundled into
 * the browser and imported by the TUI build.
 */
export const UI_SEMANTIC_COLORS = {
  ink: "#e8efe9",
  dim: "#87998c",
  primary: "#66d58b",
  secondary: "#a6eab9",
  warning: "#e7b65f",
  error: "#f095a2",
} as const;

export const TASK_STATUS_LABELS = {
  running: "运行中",
  queued: "等待",
  blocked: "阻塞",
  paused: "暂停",
  exhausted: "未完成",
  succeeded: "完成",
  failed: "失败",
  canceled: "取消",
} as const;

export type TaskStatusLabelKey = keyof typeof TASK_STATUS_LABELS;

export function taskStatusLabel(status: string): string {
  return TASK_STATUS_LABELS[status as TaskStatusLabelKey] ?? status;
}

function consumeCsi(input: string, start: number): number {
  let index = start;
  while (index < input.length) {
    const code = input.charCodeAt(index);
    if (code >= 0x40 && code <= 0x7e) return index + 1;
    index += 1;
  }
  return input.length;
}

function consumeControlString(input: string, start: number, bellTerminated: boolean): number {
  let index = start;
  while (index < input.length) {
    const code = input.charCodeAt(index);
    if (bellTerminated && code === 0x07) return index + 1;
    if (code === 0x9c) return index + 1;
    if (code === 0x1b && input.charCodeAt(index + 1) === 0x5c) return index + 2;
    index += 1;
  }
  return input.length;
}

function isControlStringStart(code: number): boolean {
  return code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f;
}

/**
 * Remove terminal control sequences without dropping printable Unicode or newlines.
 * Unterminated CSI/OSC/DCS-style sequences consume the remainder (fail closed).
 */
export function stripTerminalEscapes(value: unknown): string {
  const input = String(value ?? "");
  let output = "";
  let index = 0;

  while (index < input.length) {
    const code = input.charCodeAt(index);
    if (code === 0x0a) {
      output += "\n";
      index += 1;
      continue;
    }

    if (code === 0x1b) {
      const next = input.charCodeAt(index + 1);
      if (next === 0x5b) {
        index = consumeCsi(input, index + 2);
        continue;
      }
      if (next === 0x5d) {
        index = consumeControlString(input, index + 2, true);
        continue;
      }
      if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        index = consumeControlString(input, index + 2, false);
        continue;
      }
      if (next === 0x5c) {
        index += 2;
        continue;
      }
      if (next >= 0x20 && next <= 0x2f) {
        // Charset and other multi-byte ESC sequences: intermediates plus one final byte.
        let end = index + 1;
        while (end < input.length) {
          const intermediate = input.charCodeAt(end);
          if (intermediate < 0x20 || intermediate > 0x2f) break;
          end += 1;
        }
        if (end < input.length) {
          const final = input.charCodeAt(end);
          if (final >= 0x30 && final <= 0x7e) end += 1;
        }
        index = end;
        continue;
      }
      // A stray/unknown ESC is removed by itself; printable following text remains.
      index += 1;
      continue;
    }

    if (code === 0x9b) {
      index = consumeCsi(input, index + 1);
      continue;
    }
    if (code === 0x9d) {
      index = consumeControlString(input, index + 1, true);
      continue;
    }
    if (isControlStringStart(code)) {
      index = consumeControlString(input, index + 1, false);
      continue;
    }

    if (
      (code >= 0x00 && code <= 0x09) ||
      (code >= 0x0b && code <= 0x1f) ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f)
    ) {
      index += 1;
      continue;
    }

    output += input[index];
    index += 1;
  }
  return output;
}