// ============================================================
// 轻灵 - TUI 输入布局与显示宽度辅助函数（从 streaming-tui.ts 抽出）
// presentation 层
// ============================================================

import { default as stringWidth } from "string-width";
import { getBorderChars } from "./theme.js";

/**
 * 将 SGR 滚轮行增量换算为选择器步数。
 * 约定与全屏正文一致：lineDelta > 0 = 滚轮向上 = 选择更靠前的项。
 */
export function overlayWheelStep(lineDelta: number, linesPerNotch = 3): number {
  if (lineDelta === 0) return 0;
  const notches = Math.max(1, Math.round(Math.abs(lineDelta) / Math.max(1, linesPerNotch)));
  return lineDelta > 0 ? -notches : notches;
}

export function displayWidth(s: string): number {
  return stringWidth(s);
}

export function trunc(s: string, maxW: number): string {
  if (displayWidth(s) <= maxW) return s;
  let col = 0;
  let i = 0;
  while (i < s.length && col < maxW - 1) {
    const cw = displayWidth(s[i]);
    if (col + cw > maxW - 1) break;
    col += cw;
    i++;
  }
  return s.slice(0, i) + "…";
}

export function fmtDur(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

export function wrapInputVisualLines(
  value: string,
  width: number,
  cursor: number
): {
  lines: string[];
  cursorRow: number;
  cursorCol: number;
} {
  if (width <= 0) {
    return { lines: [value], cursorRow: 0, cursorCol: 0 };
  }
  const lines: string[] = [""];
  let currentWidth = 0;
  let cursorRow = 0;
  let cursorCol = 0;
  let charIndex = 0;

  const chars = Array.from(value);
  for (const ch of chars) {
    if (charIndex === cursor) {
      cursorRow = lines.length - 1;
      cursorCol = currentWidth;
    }

    if (ch === "\n") {
      lines.push("");
      currentWidth = 0;
      charIndex += 1;
      continue;
    }

    const w = displayWidth(ch);
    if (currentWidth + w > width) {
      lines.push("");
      currentWidth = 0;
    }

    lines[lines.length - 1] += ch;
    currentWidth += w;
    charIndex += ch.length;
  }

  if (charIndex === cursor) {
    cursorRow = lines.length - 1;
    cursorCol = currentWidth;
  }

  return { lines, cursorRow, cursorCol };
}

export function formatByteSize(value: string): string {
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 10) return `${kb.toFixed(1)} KB`;
  return `${Math.round(kb)} KB`;
}

export function countInputLines(value: string): number {
  if (!value) return 0;
  return value.split("\n").length;
}

export function formatInputFrameBorder(
  left: string,
  right: string,
  label: string,
  totalWidth: number
): string {
  const h = getBorderChars().h;
  if (!label) {
    return left + h.repeat(totalWidth - 2) + right;
  }
  const text = " " + label + " ";
  const textLen = displayWidth(text);
  const borderLen = totalWidth - 2;
  if (borderLen <= textLen) {
    return left + text.slice(0, borderLen) + right;
  }
  const leftDash = Math.floor((borderLen - textLen) / 2);
  const rightDash = borderLen - textLen - leftDash;
  return left + h.repeat(leftDash) + text + h.repeat(rightDash) + right;
}
