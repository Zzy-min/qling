import stringWidth from "string-width";
import { padVisible, selectCells, stripAnsi, truncateVisible as truncatePlain, wrapCells as wrapFullscreenInput } from "./terminal-cells.js";
export { wrapFullscreenInput };
import { getPackageVersion } from "../package-version.js";
import { formatMarkdownForTerminal } from "./markdown.js";
import { formatSkillSummaryLines, summarizeSkillOutput } from "./skill-summary.js";
import {
  modeAccentHex,
  modeInputTopLabel,
  modePromptPrefix,
  resolveGrokUiMode,
  type GrokUiMode,
} from "./mode-chrome.js";
import {
  contentOffsetToScrollOffset,
  scrollbarClickToOffset,
  scrollbarThumb,
  type ScrollbarThumb,
} from "./scrollbar.js";
import { extractImportantSteps } from "./thinking-fold.js";
import { computeFullscreenLayout, type FullscreenLayout } from "./fullscreen-layout.js";
import { bgKey, fg, getActiveThemeId, paint, TUI_COLORS, type ThemeId, type TuiColorKey } from "./theme.js";

export type TuiMode = "auto" | "fullscreen" | "classic";
export type TuiIconMode = "unicode" | "nerd";

export type TuiColorMode = "truecolor" | "ansi256" | "ansi16" | "none";

export interface TerminalCapabilities {
  stdinTTY: boolean;
  stdoutTTY: boolean;
  columns: number;
  rows: number;
  colorMode?: TuiColorMode;
}

export interface FullscreenChrome {
  workspace: string;
  model: string;
  ready: boolean;
  tokens: number;
  branch: string;
  sessionMode?: string;
  permissionMode?: string;
}

type Entry =
  | { kind: "user" | "result" | "notice" | "error"; text: string }
  | { kind: "assistant"; text: string; streaming?: boolean }
  | { kind: "thinking"; text: string; durationMs?: number }
  | { kind: "tool"; tool: string; callId?: string; command: string; status: "running" | "success" | "error"; durationMs?: number; output?: string };

interface ScrollbarHit {
  column: number;
  firstRow: number;
  trackCells: number;
  totalLines: number;
  viewportLines: number;
  maxOffset: number;
}

export interface FullscreenMouseEvent {
  kind: "down" | "drag" | "up" | "move";
  column: number;
  row: number;
}

/**
 * 对标 grok-build `xai-grok-pager/src/app/event_loop.rs` `drain_and_process`：
 * 当单个输入批次中包含连续的鼠标 `drag` 事件时，仅保留最新的 `drag` 终点坐标，
 * 同时完整保留 `down` / `up` 边界，避免单次 I/O 批次触发数十次冗余重绘。
 */
export function coalesceMouseEvents(
  events: readonly FullscreenMouseEvent[]
): FullscreenMouseEvent[] {
  if (events.length <= 1) return [...events];
  const coalesced: FullscreenMouseEvent[] = [];
  for (const event of events) {
    if (
      (event.kind === "drag" || event.kind === "move") &&
      coalesced.length > 0 &&
      coalesced[coalesced.length - 1]?.kind === event.kind
    ) {
      coalesced[coalesced.length - 1] = event;
    } else {
      coalesced.push(event);
    }
  }
  return coalesced;
}

interface SelectionPoint {
  line: number;
  column: number;
}

interface EntryCacheRecord {
  width: number;
  expandThinking: boolean;
  expandToolOutput: boolean;
  styledLines: string[];
  plainLines: string[];
}

interface BodyCacheRecord {
  entriesRevision: number;
  expandThinking: boolean;
  expandToolOutput: boolean;
  transientOutput: string | null;
  progressLabel: string | null;
  progressDuration: string;
  overlayRef: string[] | null;
  styledLines: string[];
  plainLines: string[];
}

export function parseTuiMode(value: string | null | undefined): TuiMode | null {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized === "auto" || normalized === "fullscreen" || normalized === "classic"
    ? normalized
    : null;
}

export function resolveTuiMode(
  requested: string | null | undefined,
  capabilities: TerminalCapabilities
): "fullscreen" | "classic" {
  const mode = parseTuiMode(requested) ?? "auto";
  const capable =
    capabilities.stdinTTY &&
    capabilities.stdoutTTY &&
    capabilities.columns >= 80 &&
    capabilities.rows >= 24;
  if (mode === "classic") return "classic";
  return capable ? "fullscreen" : "classic";
}

export function resolveIconMode(value: string | null | undefined): TuiIconMode {
  return String(value ?? "").trim().toLowerCase() === "nerd" ? "nerd" : "unicode";
}

export function consumeMouseWheel(
  chunk: string,
  linesPerNotch = 3
): { rest: string; lineDelta: number } {
  const parsed = consumeMouseInput(chunk, linesPerNotch);
  return { rest: parsed.rest + parsed.pending, lineDelta: parsed.lineDelta };
}

export function consumeMouseInput(
  chunk: string,
  linesPerNotch = 3
): {
  rest: string;
  pending: string;
  lineDelta: number;
  events: FullscreenMouseEvent[];
} {
  let lineDelta = 0;
  const events: FullscreenMouseEvent[] = [];
  const incomplete = chunk.match(/\x1b\[<[\d;]*$/);
  const pending = incomplete?.[0] ?? "";
  const complete = pending ? chunk.slice(0, -pending.length) : chunk;
  const rest = complete.replace(
    /\x1b\[<(\d+);(\d+);(\d+)([mM])/g,
    (_sequence, rawCode: string, rawColumn: string, rawRow: string, phase: string) => {
      const code = Number(rawCode);
      const column = Math.max(1, Number(rawColumn) || 1);
      const row = Math.max(1, Number(rawRow) || 1);
      if ((code & 64) !== 0) {
        if (phase === "M") {
          lineDelta += (code & 1) === 0 ? linesPerNotch : -linesPerNotch;
        }
        return "";
      }
      const button = code & 3;
      // 1003 任意移动：无按键移动 = move；带按键移动 = drag
      if ((code & 32) !== 0 && button === 3) {
        events.push({ kind: "move", column, row });
        return "";
      }
      if (button !== 0) {
        if (phase === "m") events.push({ kind: "up", column, row });
        return "";
      }
      if (phase === "m") {
        events.push({ kind: "up", column, row });
      } else if ((code & 32) !== 0) {
        events.push({ kind: "drag", column, row });
      } else {
        events.push({ kind: "down", column, row });
      }
      return "";
    }
  );
  return { rest, pending, lineDelta, events };
}


/** 终端行内不允许出现 Tab/CR 等控制字符，否则实际列宽会与 string-width 不一致。 */
function sanitizeLine(value: string): string {
  return value
    .replace(/\r/g, "")
    .replace(/\n+/g, " ")
    .replace(/\t/g, "    ")
    // 保留 SGR 颜色，剔除光标移动/清屏等会破坏行宽计算的 CSI
    .replace(/\x1b\[(?![\d;]*[mG])[0-?]*[ -\/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, "");
}

function compareSelectionPoint(left: SelectionPoint, right: SelectionPoint): number {
  return left.line - right.line || left.column - right.column;
}


const XTERM_CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

/** Nearest xterm-256 color across both the 6×6×6 cube and grayscale ramp. */
export function rgbToAnsi256(red: number, green: number, blue: number): number {
  const clamp = (value: number) => Math.max(0, Math.min(255, Math.round(value)));
  const r = clamp(red);
  const g = clamp(green);
  const b = clamp(blue);
  let bestIndex = 16;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (let ri = 0; ri < 6; ri++) {
    for (let gi = 0; gi < 6; gi++) {
      for (let bi = 0; bi < 6; bi++) {
        const cr = XTERM_CUBE_LEVELS[ri];
        const cg = XTERM_CUBE_LEVELS[gi];
        const cb = XTERM_CUBE_LEVELS[bi];
        const distance = (cr - r) ** 2 + (cg - g) ** 2 + (cb - b) ** 2;
        if (distance < bestDistance) {
          bestDistance = distance;
          bestIndex = 16 + 36 * ri + 6 * gi + bi;
        }
      }
    }
  }
  for (let step = 0; step < 24; step++) {
    const level = 8 + 10 * step;
    const distance = (level - r) ** 2 + (level - g) ** 2 + (level - b) ** 2;
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = 232 + step;
    }
  }
  return bestIndex;
}

const TRUECOLOR_FG = /\x1b\[38;2;(\d+);(\d+);(\d+)m/g;
const ANSI256_CACHE = new Map<string, number>();
const ANSI16_CACHE = new Map<string, number>();
const ANSI16_STANDARD: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, 0, 30],
  [128, 0, 0, 31],
  [0, 128, 0, 32],
  [128, 128, 0, 33],
  [0, 0, 128, 34],
  [128, 0, 128, 35],
  [0, 128, 128, 36],
  [192, 192, 192, 37],
  [128, 128, 128, 90],
  [255, 0, 0, 91],
  [0, 255, 0, 92],
  [255, 255, 0, 93],
  [0, 0, 255, 94],
  [255, 0, 255, 95],
  [0, 255, 255, 96],
  [255, 255, 255, 97],
];
const ANSI16_ROLE_CODES: Record<ThemeId, Record<TuiColorKey, number>> = {
  bamboo: {
    primary: 92,
    secondary: 96,
    dim: 90,
    bright: 97,
    success: 92,
    error: 91,
    warn: 93,
    magenta: 95,
    thinking: 94,
    tool: 36,
    recovery: 93,
    scrollbarTrack: 90,
    scrollbarThumb: 92,
  },
  night: {
    primary: 96,
    secondary: 95,
    dim: 90,
    bright: 97,
    success: 96,
    error: 91,
    warn: 93,
    magenta: 95,
    thinking: 94,
    tool: 36,
    recovery: 93,
    scrollbarTrack: 90,
    scrollbarThumb: 96,
  },
  mono: {
    primary: 97,
    secondary: 96,
    dim: 90,
    bright: 97,
    success: 37,
    error: 91,
    warn: 93,
    magenta: 37,
    thinking: 90,
    tool: 37,
    recovery: 93,
    scrollbarTrack: 90,
    scrollbarThumb: 97,
  },
};

function clampRgb(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

/** Nearest ANSI-16 foreground code for colors not owned by the active theme. */
export function rgbToAnsi16Code(red: number, green: number, blue: number): number {
  const r = clampRgb(red);
  const g = clampRgb(green);
  const b = clampRgb(blue);
  let bestCode = 37;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const [cr, cg, cb, code] of ANSI16_STANDARD) {
    const distance = (cr - r) ** 2 + (cg - g) ** 2 + (cb - b) ** 2;
    if (distance < bestDistance) {
      bestDistance = distance;
      bestCode = code;
    }
  }
  return bestCode;
}

function ansi16RoleCode(hex: string): number | null {
  const normalized = hex.toLowerCase();
  const roleCodes = ANSI16_ROLE_CODES[getActiveThemeId()];
  for (const [key, value] of Object.entries(TUI_COLORS) as Array<[TuiColorKey, string]>) {
    if (value.toLowerCase() === normalized) return roleCodes[key];
  }
  return null;
}

function toAnsi16(value: string): string {
  if (!value.includes("\x1b[38;2;")) return value;
  return value.replace(
    TRUECOLOR_FG,
    (_match, red, green, blue) => {
      const key = `${getActiveThemeId()}:${red};${green};${blue}`;
      let code = ANSI16_CACHE.get(key);
      if (code === undefined) {
        const r = clampRgb(Number(red));
        const g = clampRgb(Number(green));
        const b = clampRgb(Number(blue));
        const hex = `#${[r, g, b]
          .map((channel) => channel.toString(16).padStart(2, "0"))
          .join("")}`;
        code = ansi16RoleCode(hex) ?? rgbToAnsi16Code(r, g, b);
        if (ANSI16_CACHE.size >= 512) ANSI16_CACHE.clear();
        ANSI16_CACHE.set(key, code);
      }
      return `\x1b[${code}m`;
    }
  );
}

function toAnsi256(value: string): string {
  if (!value.includes("\x1b[38;2;")) return value;
  return value.replace(
    TRUECOLOR_FG,
    (_match, red, green, blue) => {
      const key = `${red};${green};${blue}`;
      let index = ANSI256_CACHE.get(key);
      if (index === undefined) {
        index = rgbToAnsi256(Number(red), Number(green), Number(blue));
        if (ANSI256_CACHE.size >= 512) ANSI256_CACHE.clear();
        ANSI256_CACHE.set(key, index);
      }
      return `\x1b[38;5;${index}m`;
    }
  );
}

export function resolveColorMode(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env
): TuiColorMode {
  if (Object.prototype.hasOwnProperty.call(env, "NO_COLOR")) return "none";
  const colorTerm = String(env.COLORTERM ?? "").toLowerCase();
  if (colorTerm.includes("truecolor") || colorTerm.includes("24bit")) return "truecolor";
  const term = String(env.TERM ?? "").toLowerCase();
  if (!term) return "ansi256";
  if (term === "dumb") return "none";
  if (term.includes("256color")) return "ansi256";
  if (/(kitty|wezterm|alacritty|ghostty|iterm|vscode|truecolor|direct)/.test(term)) return "truecolor";
  return "ansi16";
}

function fit(value: string, width: number): string {
  return padVisible(truncatePlain(sanitizeLine(value), width), width);
}

function tokenCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}m`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.max(0, Math.floor(value)));
}

function duration(value?: number): string {
  if (value === undefined) return "";
  if (value < 1000) return `${value}ms`;
  return `${(value / 1000).toFixed(1).replace(/\.0$/, "")}s`;
}


function workspaceLabel(value: string, includeParent = false): string {
  const normalized = String(value || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 0) return "-";
  return includeParent && parts.length > 1
    ? parts.slice(-2).join("/")
    : parts.at(-1) ?? "-";
}

function packHeaderLine(segments: string[], width: number): string {
  if (segments.length === 0) return " ".repeat(width);
  const contentWidth = segments.reduce((sum, item) => sum + stringWidth(item), 0);
  const gap = Math.max(2, Math.floor((width - contentWidth) / Math.max(1, segments.length - 1)));
  return fit(segments.join(" ".repeat(gap)), width);
}

export function formatFullscreenHeader(chrome: FullscreenChrome, width: number): string[] {
  const left = width >= 100 ? `◈ 轻灵 Qling  v${getPackageVersion()}` : "◈ 轻灵 Qling";
  const mode =
    chrome.sessionMode === "plan"
      ? "Plan"
      : chrome.permissionMode === "allow" ||
          chrome.permissionMode === "always" ||
          chrome.permissionMode === "always-approve"
        ? "Auto"
        : "Normal";
  const ready = `${chrome.ready ? "● Ready" : "○ Busy"} · ${mode}`;
  const tokens = `Tokens: ${tokenCount(chrome.tokens)}`;
  const branch = `⌘ Git: ${truncatePlain(chrome.branch || "-", 18)}`;
  const gaps = width >= 120 ? 10 : width >= 100 ? 8 : 6;
  const rightWidth = stringWidth(ready) + (width >= 120 ? stringWidth(tokens) + stringWidth(branch) : width >= 100 ? stringWidth(branch) : 0);
  const contextBudget = Math.max(10, width - stringWidth(left) - rightWidth - gaps);
  const model = truncatePlain(
    `Model: ${String(chrome.model || "unknown").trim() || "unknown"}`,
    width >= 120 ? 36 : 24
  );
  const workspace = truncatePlain(
    `Workspace: ${workspaceLabel(chrome.workspace, width >= 120)}`,
    Math.min(width >= 120 ? 28 : 18, Math.max(10, contextBudget - stringWidth(model) - 2))
  );
  const segments = width >= 120
    ? [left, workspace, model, ready, tokens, branch]
    : width >= 100
      ? [left, workspace, model, ready, branch]
      : width >= 72
        ? [left, workspace, model, ready]
        : [left, ready];
  return [packHeaderLine(segments, width), "─".repeat(width)];
}

export function paintFullscreenHeader(
  line: string,
  uiMode: GrokUiMode,
  accent = modeAccentHex(uiMode)
): string {
  return line
    .replace(/(◈ [^ ]+ [^ ]+)(\s+v\S+)?/, (_match, brand, version) =>
      paint.primary(brand) + (version ? paint.dim(version) : ""))
    .replace(/(Workspace: )(\S+)/, (_match, label, value) =>
      paint.dim(label) + paint.secondary(value))
    .replace(/(Model: )(\S+)/, (_match, label, value) =>
      paint.dim(label) + paint.tool(value))
    .replace(/(Tokens: )(\S+)/, (_match, label, value) =>
      paint.dim(label) + paint.bright(value))
    .replace(/(⌘ Git: )(\S+)/, (_match, label, value) =>
      paint.dim(label) + paint.magenta(value))
    .replace(/(● Ready)/, paint.success("$1"))
    .replace(/(○ Busy)/, paint.warn("$1"))
    .replace(/( · )(Plan|Auto|Normal)\b/, (_match, separator, label) =>
      separator + fg(accent, label));
}

export function paintFullscreenFooter(
  line: string,
  overlayOpen = false
): string {
  const parts = line.split("│");
  if (parts.length !== 3) return paint.dim(line);
  const third = parts[2];
  const clockIndex = third.search(/\d{2}:\d{2}:\d{2}/);
  const commands = clockIndex >= 0 ? third.slice(0, clockIndex) : third;
  const clock = clockIndex >= 0 ? third.slice(clockIndex) : "";
  const actionPaint = overlayOpen ? paint.warn : paint.secondary;
  return [
    actionPaint(parts[0]),
    paint.primary("│"),
    paint.magenta(parts[1]),
    paint.primary("│"),
    paint.tool(commands),
    paint.dim(clock),
  ].join("");
}

export function formatFullscreenFooterHints(
  selectionActive: boolean,
  width: number,
  clock = "00:00:00",
  overlayOpen = false
): string {
  const safeWidth = Math.max(40, width);
  const actions = overlayOpen
    ? safeWidth >= 96
      ? "↑/↓ 选择  Enter 确认"
      : safeWidth >= 80
        ? "↑/↓  Enter  Esc"
        : safeWidth >= 48
          ? "↑↓  Enter 确认"
          : "↑↓ Enter"
    : safeWidth >= 120
      ? "Enter 发送  Shift+Tab 模式  Ctrl+C 中断"
      : safeWidth >= 96
        ? "Enter 发送  Shift+Tab 模式"
        : safeWidth >= 80
          ? selectionActive
            ? "Enter 发送  Shift+Tab  Ctrl+C"
            : "Enter 发送  Shift+Tab 模式  Ctrl+C 中断"
          : safeWidth >= 48
            ? "Enter 发送"
            : "Enter";
  const center = overlayOpen
    ? safeWidth >= 96
      ? "浮层导航 · Esc"
      : safeWidth >= 80
        ? "浮层"
        : "Esc"
    : selectionActive
      ? safeWidth >= 96
        ? "已选文本  Alt+C 重复制"
        : safeWidth >= 80
          ? "已选文本  Alt+C 复制"
          : "Alt+C"
      : safeWidth >= 96
        ? "拖选复制  Alt+C 重复制"
        : safeWidth >= 80
          ? "Alt+C 复制"
          : "Alt+C";
  const commands = overlayOpen
    ? safeWidth >= 96
      ? "PgUp/PgDn 浏览"
      : safeWidth >= 48
        ? "PgUp/PgDn"
        : "Pg"
    : safeWidth >= 96
      ? "/help  /clear  /model  /exit"
      : "/ 命令";
  const clockText = String(clock || "00:00:00");
  const groups = [actions, center, commands];
  const fixedWidth =
    groups.reduce((sum, item) => sum + stringWidth(item), 0) +
    10 +
    2 +
    stringWidth(clockText);
  const spare = Math.max(0, safeWidth - fixedWidth);
  const firstGap = 5 + Math.floor(spare / 2);
  const secondGap = 5 + spare - Math.floor(spare / 2);
  const gap = (size: number) =>
    `${" ".repeat(Math.max(0, Math.floor((size - 1) / 2)))}│${" ".repeat(Math.max(0, Math.ceil((size - 1) / 2)))}`;
  const line = `${actions}${gap(firstGap)}${center}${gap(secondGap)}${commands}  ${clockText}`;
  return fit(line, safeWidth);
}

export class FullscreenRenderer {
  private entries: Entry[] = [];
  private chrome: FullscreenChrome;
  private input = "";
  private inputCursor = 0;
  private cursorColumn = 5;
  private cursorRow = 1;
  private placeholder = "输入任务，/help 查看命令";
  private overlay: string[] | null = null;
  private overlayBodyStart = 0;
  private lastBodyLength = 0;
  private expandToolOutput = false;
  private expandThinking = false;
  private scrollbarDragging = false;
  private scrollbarDragTimer: NodeJS.Timeout | null = null;
  private pendingScrollbarRow: number | null = null;
  private scrollbarHit: ScrollbarHit | null = null;
  private progress: { label: string; elapsedMs: number } | null = null;
  private transientOutput: string | null = null;
  private previous: string[] = [];
  private scrollOffset = 0;
  private maxScrollOffset = 0;
  /** True while the viewport is glued to the newest line. */
  private followTail = true;
  /** Body line kept at the top of the viewport while the user is reading history. */
  private anchoredTop: number | null = null;
  private active = false;
  private frame: FullscreenLayout | null = null;
  private selectionAnchor: SelectionPoint | null = null;
  private selectionHead: SelectionPoint | null = null;
  private selectionDragging = false;
  private selectionMoved = false;
  private lastSelectedText: string | null = null;
  private selectionFeedback: string | null = null;
  private logicalBodyPlain: string[] = [];
  private screenBodyRows = new Map<number, number>();
  private visibleBodyFirstRow = 0;
  private visibleBodyLastRow = 0;
  private entriesRevision = 0;
  private prefixRevision = 0;
  private entryRenderCache = new WeakMap<Entry, Map<number, EntryCacheRecord>>();
  private prefixCacheByWidth = new Map<
    number,
    {
      prefixRevision: number;
      expandThinking: boolean;
      expandToolOutput: boolean;
      styledLines: string[];
      plainLines: string[];
    }
  >();
  private streamBlockCache = new Map<string, string[]>();
  private bodyCacheByWidth = new Map<number, BodyCacheRecord>();
  private lastThemeId: ThemeId = getActiveThemeId();
  private streamRenderTimer: NodeJS.Timeout | null = null;
  private streamRenderPending = false;
  private lastStreamRenderAt = 0;
  private lastDragScrollAt = 0;
  private dragScrollSteps = 0;
  private readonly iconMode: TuiIconMode;
  private readonly writeRaw: (value: string) => void | boolean;
  private readonly writeClipboard: (value: string) => void | Promise<void>;
  private readonly now: () => Date;
  /** Presenter 水位：阻塞时只保留最新一帧，避免终端停止消费时堆积整段历史。 */
  private writeBlocked = false;
  private pendingWrite: string | null = null;
  private drainHandler: (() => void) | null = null;
  private queuedFrames = 0;
  private writtenFrames = 0;

  constructor(
    chrome: FullscreenChrome,
    private capabilities: TerminalCapabilities,
    options: {
      write?: (value: string) => void | boolean;
      now?: () => Date;
      iconMode?: TuiIconMode;
      writeClipboard?: (value: string) => void | Promise<void>;
    } = {}
  ) {
    this.chrome = chrome;
    this.writeRaw = options.write ?? ((value) => process.stdout.write(value));
    this.now = options.now ?? (() => new Date());
    this.iconMode = options.iconMode ?? "unicode";
    this.writeClipboard = options.writeClipboard ?? (() => {});
  }

  private attachDrain(): void {
    if (this.drainHandler) return;
    this.drainHandler = () => {
      this.drainHandler = null;
      this.writeBlocked = false;
      this.pendingWrite = null;
      // 不能只补写上一帧的差分：被覆盖的帧可能修改了不同行。
      // drain 后按当前状态强制重绘完整帧，保证屏幕与模型一致。
      if (this.active) this.render(true);
    };
    process.stdout.once("drain", this.drainHandler);
  }

  private queueWrite(value: string): void {
    if (!value) return;
    if (this.writeBlocked) {
      // 合并期间丢弃差分帧；drain 时按当前模型重绘完整帧，避免依赖前帧的增量丢失。
      this.pendingWrite = value;
      this.queuedFrames++;
      return;
    }
    const accepted = this.writeRaw(value);
    this.writtenFrames++;
    if (accepted === false) {
      this.writeBlocked = true;
      this.attachDrain();
    }
  }

  /** 测试/退出前：立即冲刷被背压合并的最新帧。 */
  flushWriteQueue(): void {
    this.flushPendingStreamRender(true);
    if (this.drainHandler) {
      process.stdout.removeListener("drain", this.drainHandler);
      this.drainHandler = null;
    }
    this.writeBlocked = false;
    this.pendingWrite = null;
    // 与 drain 相同：完整重绘，而不是补写可能失真的差分帧。
    if (this.active) this.render(true);
  }

  private clearStreamRenderTimer(): void {
    if (this.streamRenderTimer) {
      clearTimeout(this.streamRenderTimer);
      this.streamRenderTimer = null;
    }
    this.streamRenderPending = false;
  }

  private flushPendingStreamRender(skipRender = false): void {
    const hadPending = this.streamRenderPending;
    this.clearStreamRenderTimer();
    if (hadPending && !skipRender && this.active) {
      this.lastStreamRenderAt = this.now().getTime();
      this.render();
    }
  }

  getWriteWatermark(): { blocked: boolean; queuedFrames: number; writtenFrames: number } {
    return {
      blocked: this.writeBlocked,
      queuedFrames: this.queuedFrames,
      writtenFrames: this.writtenFrames,
    };
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.writeRaw(
      "\x1b[?1049h" +
        "\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h" +
        "\x1b[?25l\x1b[2J\x1b[H"
    );
    this.render(true);
  }

  stop(): void {
    if (!this.active) return;
    this.active = false;
    this.clearStreamRenderTimer();
    this.streamBlockCache.clear();
    if (this.scrollbarDragTimer) {
      clearTimeout(this.scrollbarDragTimer);
      this.scrollbarDragTimer = null;
    }
    this.pendingScrollbarRow = null;
    if (this.drainHandler) {
      process.stdout.removeListener("drain", this.drainHandler);
      this.drainHandler = null;
    }
    this.pendingWrite = null;
    this.writeBlocked = false;
    this.writeRaw("\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[?1049l");
    this.previous = [];
  }

  resize(capabilities: TerminalCapabilities): void {
    this.capabilities = capabilities;
    this.previous = [];
    this.render(true);
  }

  private invalidateThemeCachesIfChanged(): boolean {
    const current = getActiveThemeId();
    if (current === this.lastThemeId) return false;
    this.lastThemeId = current;
    this.entryRenderCache = new WeakMap();
    this.prefixCacheByWidth.clear();
    this.streamBlockCache.clear();
    this.bodyCacheByWidth.clear();
    this.previous = [];
    return true;
  }

  updateChrome(patch: Partial<FullscreenChrome>): void {
    this.chrome = { ...this.chrome, ...patch };
    const themeChanged = this.invalidateThemeCachesIfChanged();
    this.render(themeChanged, true);
  }

  setInput(value: string, placeholder?: string, cursorIndex = value.length): void {
    this.input = value;
    this.inputCursor = Math.max(0, Math.min(cursorIndex, value.length));
    if (placeholder) this.placeholder = placeholder;
    this.render();
  }

  setProgress(
    label: string | null,
    elapsedMs = 0,
    repairChrome = false
  ): void {
    this.progress = label ? { label, elapsedMs: Math.max(0, elapsedMs) } : null;
    this.render(false, repairChrome);
  }

  setTransientOutput(
    text: string | null,
    input?: { value: string; cursorIndex?: number; placeholder?: string }
  ): void {
    this.flushPendingStreamRender(true);
    this.transientOutput = text;
    if (input) {
      this.input = input.value;
      this.inputCursor = Math.max(
        0,
        Math.min(input.cursorIndex ?? input.value.length, input.value.length)
      );
      if (input.placeholder) this.placeholder = input.placeholder;
    }
    this.render();
  }

  setOverlay(lines: string[] | null): void {
    this.flushPendingStreamRender(true);
    this.overlay = lines;
    this.render();
  }

  /** 浮层滚动条所在终端列（内容右侧 2 列：gap + track）。 */
  overlayScrollbarColumn(): number {
    const line = this.overlay?.find((value) => value.trim().length > 0);
    const width = line ? stringWidth(stripAnsi(line)) : this.capabilities.columns;
    return Math.max(1, width - 2);
  }

  /** 鼠标命中的浮层面板行（0 = 顶边框）；不在浮层内返回 null。 */
  overlayRowAt(row: number, column: number): number | null {
    if (!this.overlay) return null;
    if (column < 1 || column > Math.max(1, this.capabilities.columns)) {
      return null;
    }
    const bodyIndex = this.screenBodyRows.get(row);
    if (bodyIndex === undefined) return null;
    const line = bodyIndex - this.overlayBodyStart;
    return line >= 0 && line < this.overlay.length ? line : null;
  }

  setExpandToolOutput(expanded: boolean): void {
    this.expandToolOutput = expanded;
    this.render();
  }

  appendUser(text: string): void { this.append({ kind: "user", text }); }
  appendAssistant(text: string): void { this.append({ kind: "assistant", text }); }
  appendResult(text: string): void { this.append({ kind: "result", text }); }
  appendNotice(text: string): void { this.append({ kind: "notice", text }); }
  appendError(text: string): void { this.append({ kind: "error", text }); }
  appendThinking(text: string, durationMs?: number): void {
    const raw = String(text ?? "").trim();
    if (!raw) return;
    this.append({ kind: "thinking", text: raw, durationMs });
  }

  /** Replace a live assistant stream with a collapsed thinking block. */
  foldAssistantIntoThinking(text: string, durationMs?: number): void {
    const raw = String(text ?? "").trim();
    if (!raw) return;
    this.clearStreamRenderTimer();
    this.streamBlockCache.clear();
    const previous = this.entries.at(-1);
    const entry: Entry = { kind: "thinking", text: raw, durationMs };
    if (previous?.kind === "assistant" && previous.streaming) {
      this.entries[this.entries.length - 1] = entry;
      this.entriesRevision += 1;
      this.prefixRevision += 1;
      this.render();
      return;
    }
    this.append(entry);
  }

  finishThinking(durationMs: number): void {
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      const entry = this.entries[index];
      if (entry?.kind === "thinking" && entry.durationMs === undefined) {
        this.entries[index] = { ...entry, durationMs };
        this.entriesRevision += 1;
        this.prefixRevision += 1;
        this.render();
        return;
      }
    }
  }

  toggleThinking(): boolean {
    if (!this.entries.some((entry) => entry.kind === "thinking")) return false;
    this.expandThinking = !this.expandThinking;
    this.render();
    return true;
  }

  streamAssistant(text: string): void {
    const previous = this.entries.at(-1);
    if (previous?.kind === "assistant" && previous.streaming) {
      this.entries[this.entries.length - 1] = { kind: "assistant", text, streaming: true };
      this.entriesRevision += 1;
      const now = this.now().getTime();
      const elapsed = now - this.lastStreamRenderAt;
      if (elapsed >= 16) {
        this.clearStreamRenderTimer();
        this.lastStreamRenderAt = now;
        this.render();
      } else {
        this.streamRenderPending = true;
        if (!this.streamRenderTimer) {
          this.streamRenderTimer = setTimeout(() => {
            this.streamRenderTimer = null;
            if (!this.streamRenderPending) return;
            this.streamRenderPending = false;
            this.lastStreamRenderAt = this.now().getTime();
            if (this.active) this.render();
          }, Math.max(1, 16 - elapsed));
          this.streamRenderTimer.unref?.();
        }
      }
      return;
    }
    this.clearStreamRenderTimer();
    this.streamBlockCache.clear();
    this.lastStreamRenderAt = this.now().getTime();
    this.append({ kind: "assistant", text, streaming: true });
  }

  completeAssistant(text: string): void {
    this.clearStreamRenderTimer();
    this.streamBlockCache.clear();
    const previous = this.entries.at(-1);
    if (previous?.kind === "assistant" && previous.streaming) {
      this.entries[this.entries.length - 1] = { kind: "assistant", text };
      this.entriesRevision += 1;
      this.prefixRevision += 1;
      this.render();
      return;
    }
    this.appendAssistant(text);
  }
  appendTool(tool: string, command: string, status: "running" | "success" | "error", durationMs?: number, output?: string, callId?: string): void {
    this.flushPendingStreamRender(true);
    if (status !== "running") {
      for (let i = this.entries.length - 1; i >= 0; i--) {
        const row = this.entries[i];
        if (row.kind !== "tool" || row.status !== "running" || row.tool !== tool) continue;
        if (row.callId !== callId || (!callId && command && row.command !== command)) continue;
        this.entries[i] = { ...row, command: row.command || command, status, durationMs, output };
        this.entriesRevision++;
        this.prefixRevision++;
        this.render();
        return;
      }
    }
    this.append({ kind: "tool", tool, command, status, durationMs, output, callId });
  }

  clearEntries(): void {
    this.clearStreamRenderTimer();
    this.streamBlockCache.clear();
    this.entries = [];
    this.entriesRevision += 1;
    this.prefixRevision += 1;
    this.prefixCacheByWidth.clear();
    this.bodyCacheByWidth.clear();
    this.scrollOffset = 0;
    this.followTail = true;
    this.anchoredTop = null;
    this.clearSelection();
    this.render();
  }

  clearConversationView(placeholder = "输入任务，/help 查看命令"): void {
    this.clearStreamRenderTimer();
    this.streamBlockCache.clear();
    this.entries = [];
    this.entriesRevision += 1;
    this.prefixRevision += 1;
    this.prefixCacheByWidth.clear();
    this.bodyCacheByWidth.clear();
    this.transientOutput = null;
    this.progress = null;
    this.overlay = null;
    this.input = "";
    this.inputCursor = 0;
    this.placeholder = placeholder;
    this.scrollOffset = 0;
    this.followTail = true;
    this.anchoredTop = null;
    this.clearSelection();
    this.render();
  }

  scrollLines(delta: number): void {
    const nextOffset = Math.max(
      0,
      Math.min(this.maxScrollOffset, this.scrollOffset + delta)
    );
    if (nextOffset === this.scrollOffset) return;
    this.scrollOffset = nextOffset;
    this.noteUserScroll();
    this.render(false, false);
  }

  scrollPages(delta: number): void {
    const page = Math.max(4, this.capabilities.rows - 8);
    this.scrollLines(delta * page);
  }

  scrollEnd(): void {
    this.scrollOffset = 0;
    this.followTail = true;
    this.anchoredTop = null;
    this.render();
  }

handleMouse(event: FullscreenMouseEvent): boolean {
    const onScrollbar = this.hitScrollbar(event.column, event.row);
    // 只有按下/拖动（或已进入拖动）才接管滚动条；纯悬停 move 绝不改变滚动位置。
    const scrollbarIntent =
      this.scrollbarDragging ||
      ((event.kind === "down" || event.kind === "drag") && onScrollbar);
    if (scrollbarIntent) {
      if (event.kind === "move") {
        // 1003 的纯移动不代表按键仍按下：取消拖动状态，避免“悬停继续滚动”。
        this.scrollbarDragging = false;
        return true;
      }
      if (event.kind === "up") {
        this.scrollbarDragging = false;
        if (this.scrollbarDragTimer) {
          clearTimeout(this.scrollbarDragTimer);
          this.scrollbarDragTimer = null;
        }
        const row = this.pendingScrollbarRow ?? event.row;
        this.pendingScrollbarRow = null;
        this.applyScrollbar(row);
        return true;
      }
      this.scrollbarDragging = true;
      this.selectionDragging = false;
      this.selectionAnchor = null;
      this.selectionHead = null;
      this.selectionMoved = false;
      if (event.kind === "drag") {
        // 拖动时合并到下一帧，避免每个 mousemove 全量 render
        this.pendingScrollbarRow = event.row;
        if (!this.scrollbarDragTimer) {
          this.scrollbarDragTimer = setTimeout(() => {
            this.scrollbarDragTimer = null;
            const pending = this.pendingScrollbarRow;
            this.pendingScrollbarRow = null;
            if (pending !== null && this.scrollbarDragging) {
              this.applyScrollbar(pending);
            }
          }, 16);
          this.scrollbarDragTimer.unref?.();
        }
        return true;
      }
      this.pendingScrollbarRow = null;
      this.applyScrollbar(event.row);
      return true;
    }
    if (event.kind === "down") {
      const point = this.selectionPointAt(event.column, event.row);
      const hadActiveSelection =
        this.selectionAnchor !== null ||
        this.selectionHead !== null ||
        this.selectionFeedback !== null;
      this.selectionAnchor = point;
      this.selectionHead = point;
      this.selectionDragging = point !== null;
      this.selectionMoved = false;
      this.selectionFeedback = null;
      this.lastDragScrollAt = 0;
      this.dragScrollSteps = 0;
      if (hadActiveSelection) {
        this.render();
      }
      return point !== null;
    }
    if (!this.selectionDragging || !this.selectionAnchor) return false;

    let scrolledDuringDrag = false;
    if (event.kind === "drag") {
      const scrollDelta =
        event.row <= this.visibleBodyFirstRow
          ? 2
          : event.row >= this.visibleBodyLastRow
            ? -2
            : 0;
      if (scrollDelta !== 0) {
        // 对标 grok-build `textarea.rs` `drag_scroll_interval`: 80ms -> 60ms -> 40ms 阶梯节流
        const nowMs = this.now().getTime();
        const minInterval =
          this.dragScrollSteps === 0 ? 80 : this.dragScrollSteps === 1 ? 60 : 40;
        if (this.lastDragScrollAt === 0 || nowMs - this.lastDragScrollAt >= minInterval) {
          this.lastDragScrollAt = nowMs;
          this.dragScrollSteps += 1;
          scrolledDuringDrag = this.applyScrollLinesSilent(scrollDelta);
        }
      } else {
        this.lastDragScrollAt = 0;
        this.dragScrollSteps = 0;
      }
    }
    const prevHead = this.selectionHead;
    const prevMoved = this.selectionMoved;
    const point = this.selectionPointAt(event.column, event.row, true);
    if (point) {
      this.selectionHead = point;
      this.selectionMoved =
        this.selectionMoved ||
        compareSelectionPoint(this.selectionAnchor, point) !== 0;
    }
    if (event.kind === "up") {
      this.selectionDragging = false;
      this.lastDragScrollAt = 0;
      this.dragScrollSteps = 0;
      if (!this.selectionMoved) {
        this.selectionAnchor = null;
        this.selectionHead = null;
        if (prevMoved) this.render();
        return false;
      }
      const text = this.selectedTextFromActiveRange();
      this.selectionAnchor = null;
      this.selectionHead = null;
      this.selectionMoved = false;
      this.lastSelectedText = text;
      const copied = this.copySelection(text);
      this.render();
      return copied;
    }
    // 对标 grok-build `selection.rs` `update_active_text_drag`：
    // 当选区终点与滚动位置均未变化时返回 false，跳过无意义的整帧重绘
    const headChanged =
      !prevHead ||
      !this.selectionHead ||
      compareSelectionPoint(prevHead, this.selectionHead) !== 0 ||
      prevMoved !== this.selectionMoved;
    if (!headChanged && !scrolledDuringDrag) {
      return false;
    }
    this.render();
    return true;
  }

  private applyScrollLinesSilent(delta: number): boolean {
    const nextOffset = Math.max(
      0,
      Math.min(this.maxScrollOffset, this.scrollOffset + delta)
    );
    if (nextOffset === this.scrollOffset) return false;
    this.scrollOffset = nextOffset;
    this.noteUserScroll();
    return true;
  }

  getSelectedText(): string | null {
    return this.selectedTextFromActiveRange() ?? this.lastSelectedText;
  }

  private selectedTextFromActiveRange(): string | null {
    const anchor = this.selectionAnchor;
    const head = this.selectionHead;
    if (!anchor || !head || !this.selectionMoved) return null;
    const [start, end] =
      compareSelectionPoint(anchor, head) <= 0
        ? [anchor, head]
        : [head, anchor];
    const selected: string[] = [];
    for (let line = start.line; line <= end.line; line++) {
      const source = this.logicalBodyPlain[line] ?? "";
      const startCell = line === start.line ? Math.max(0, start.column - 1) : 0;
      const endCell =
        line === end.line ? Math.max(startCell, end.column) : Number.MAX_SAFE_INTEGER;
      selected.push(selectCells(source, startCell, endCell));
    }
    return selected.join("\n");
  }

  copySelection(selectedText?: string | null): boolean {
    const text = selectedText ?? this.getSelectedText();
    if (!text) return false;
    try {
      this.selectionFeedback = `复制中 · ${text.length} 字符`;
      void Promise.resolve(this.writeClipboard(text)).then(
        () => {
          this.selectionFeedback = `已复制 · ${text.length} 字符`;
          this.render();
        },
        () => {
          this.selectionFeedback = "复制失败 · 剪贴板不可用";
          this.render();
        }
      );
      return true;
    } catch {
      this.selectionFeedback = "复制失败 · 剪贴板不可用";
      this.render();
      return false;
    }
  }

  snapshot(): string[] {
    this.flushPendingStreamRender(true);
    return this.compose().map(stripAnsi);
  }

  private append(entry: Entry): void {
    this.flushPendingStreamRender(true);
    this.entries.push(entry);
    if (this.entries.length > 240) {
      this.entries.splice(0, this.entries.length - 240);
      this.clearSelection();
      this.anchoredTop = null;
    }
    this.entriesRevision += 1;
    this.prefixRevision += 1;
    this.render();
  }

  private clearSelection(): void {
    this.selectionAnchor = null;
    this.selectionHead = null;
    this.selectionDragging = false;
    this.selectionMoved = false;
    this.lastSelectedText = null;
    this.selectionFeedback = null;
  }

  private selectionPointAt(
    column: number,
    row: number,
    clampToVisible = false
  ): SelectionPoint | null {
    if (this.screenBodyRows.size === 0) return null;
    let resolvedRow = row;
    if (!this.screenBodyRows.has(resolvedRow) && clampToVisible) {
      resolvedRow = Math.max(
        this.visibleBodyFirstRow,
        Math.min(this.visibleBodyLastRow, resolvedRow)
      );
    }
    const line = this.screenBodyRows.get(resolvedRow);
    if (line === undefined) return null;
    return {
      line,
      column: Math.max(1, Math.min(this.capabilities.columns, column)),
    };
  }

  private selectedCellsForLine(line: number): [number, number] | null {
    const anchor = this.selectionAnchor;
    const head = this.selectionHead;
    if (!anchor || !head || (!this.selectionMoved && !this.selectionDragging)) {
      return null;
    }
    const [start, end] =
      compareSelectionPoint(anchor, head) <= 0
        ? [anchor, head]
        : [head, anchor];
    if (line < start.line || line > end.line) return null;
    const startCell = line === start.line ? Math.max(0, start.column - 1) : 0;
    const endCell =
      line === end.line
        ? Math.max(startCell, end.column)
        : Number.MAX_SAFE_INTEGER;
    return [startCell, endCell];
  }

  private entryLines(entry: Entry, width: number): string[] {
    const bodyWidth = Math.max(20, width - 6);
    const userIcon = this.iconMode === "nerd" ? "" : "❯";
    const assistantIcon = this.iconMode === "nerd" ? "󰚩" : "✦";
    if (entry.kind === "user") return [fg(TUI_COLORS.secondary, `${userIcon}  You`), ...entry.text.split(/\r\n?|\n/).map((line) => `    ${line}`), ""];
    if (entry.kind === "assistant") {
      const label = entry.streaming ? `${assistantIcon}  轻灵  ·  流式` : `${assistantIcon}  轻灵`;
      const mdLines = entry.streaming
        ? this.formatStreamingMarkdown(entry.text, bodyWidth)
        : formatMarkdownForTerminal(entry.text, { width: bodyWidth });
      const out = [paint.primary(label)];
      for (let i = 0; i < mdLines.length; i++) out.push(`    ${mdLines[i]}`);
      out.push("");
      return out;
    }
    if (entry.kind === "thinking") {
      const folded = extractImportantSteps(entry.text, 3);
      const header = entry.durationMs !== undefined
        ? `◇  思考了 ${duration(entry.durationMs)}`
        : "◇  思考";
      if (this.expandThinking) {
        const markdown = formatMarkdownForTerminal(entry.text, { width: bodyWidth });
        return [
          paint.thinking(header),
          ...markdown.map((line) => paint.dim(`│  ${line}`)),
          paint.dim("   Ctrl+E 折叠"),
          "",
        ];
      }
      const lines = [
        paint.thinking(header),
        ...folded.steps.map((step) => paint.dim(`│  ${step}`)),
      ];
      if (folded.expandable) {
        lines.push(paint.dim(`   … ${folded.hidden > 0 ? `另有 ${folded.hidden} 步 · ` : ""}Ctrl+E 展开`));
      }
      lines.push("");
      return lines;
    }
    if (entry.kind === "notice") {
      return [
        ...entry.text.split(/\r\n?|\n/).map((line) => paint.dim(line)),
        "",
      ];
    }
    if (entry.kind === "error") {
      const lines = entry.text.split(/\r\n?|\n/);
      return [
        ...lines.map((line, index) =>
          paint.error(index === 0 ? `×  ${line}` : `   ${line}`)
        ),
        "",
      ];
    }
    if (entry.kind === "tool") {
      const icon = entry.status === "error" ? "×" : entry.status === "success" ? "✓" : "◌";
      const isSkill = entry.tool.toLowerCase() === "skill";
      const skillTarget = entry.command.replace(/^skill\s+/i, "").trim();
      const action = isSkill
        ? skillTarget === "list"
          ? "技能列表"
          : skillTarget.startsWith("search")
            ? "检索技能"
            : "加载技能"
        : /read|file/i.test(entry.tool)
          ? "读取文件"
          : /search|list/i.test(entry.tool)
            ? "读取目录"
            : /bash|exec|shell/i.test(entry.tool)
              ? "执行命令"
              : "工具调用";
      const right = entry.status === "running" ? "进行中…" : duration(entry.durationMs);
      const compactCommand = entry.command.replace(/\s*(?:\r\n?|\n)\s*/g, " ↵ ").trim();
      const plainBase = `  ${icon}  ${action}    ${compactCommand}`;
      const styledBase = `  ${entry.status === "error" ? paint.error(icon) : entry.status === "success" ? paint.success(icon) : paint.magenta(icon)}  ${paint.bright(action)}    ${paint.dim(compactCommand)}`;
      const room = width - stringWidth(plainBase) - stringWidth(right) - 1;
      const line = right && room > 1
        ? `${styledBase}${" ".repeat(room)}${paint.dim(right)}`
        : fit(plainBase, width);
      const lines = [line];
      if (entry.output?.trim()) {
        const skillLoad =
          isSkill &&
          entry.status === "success" &&
          skillTarget.length > 0 &&
          skillTarget !== "list" &&
          !skillTarget.startsWith("search");
        if (skillLoad) {
          // Grok 对齐：skill 正文吸收进上下文，界面只展示可传播的摘要
          const summary = summarizeSkillOutput(entry.output, skillTarget);
          const summaryLines = formatSkillSummaryLines(summary, { indent: "     " });
          lines.push(paint.success(summaryLines[0] ?? ""));
          lines.push(...summaryLines.slice(1).map((value) => paint.dim(value)));
        } else {
          const outputLines = entry.output.split(/\r\n?|\n/);
          const visible = this.expandToolOutput
            ? outputLines
            : entry.status === "error"
              ? outputLines.slice(0, 4)
              : [];
          lines.push(...visible.map((value) => `     ${value}`));
          if (entry.status === "error" && !this.expandToolOutput && outputLines.length > visible.length) {
            lines.push(`     … ${outputLines.length - visible.length} 行已折叠 · Ctrl+O 展开`);
          }
        }
      }
      return lines;
    }
    const markdown = formatMarkdownForTerminal(entry.text, { width: bodyWidth });
    const title = " ☑ 分析完成 ";
    const dashAfter = Math.max(1, width - 3 - stringWidth(title));
    const top = `${paint.success("╭─")}${paint.success(title)}${paint.dim("─".repeat(dashAfter))}${paint.success("╮")}`;
    const bottom = paint.dim(`╰${"─".repeat(Math.max(1, width - 2))}╯`);
    const side = paint.dim("│");
    return [
      fit(top, width),
      ...markdown.map((line) => `${side} ${fit(line, width - 4)} ${side}`),
      fit(bottom, width),
      "",
    ];
  }

  private cachedEntryLines(entry: Entry, width: number): EntryCacheRecord {
    let byWidth = this.entryRenderCache.get(entry);
    if (!byWidth) {
      byWidth = new Map<number, EntryCacheRecord>();
      this.entryRenderCache.set(entry, byWidth);
    }
    const existing = byWidth.get(width);
    if (
      existing &&
      existing.expandThinking === this.expandThinking &&
      existing.expandToolOutput === this.expandToolOutput
    ) {
      return existing;
    }
    const styledLines = this.entryLines(entry, width);
    const plainLines = styledLines.map(stripAnsi);
    const record: EntryCacheRecord = {
      width,
      expandThinking: this.expandThinking,
      expandToolOutput: this.expandToolOutput,
      styledLines,
      plainLines,
    };
    byWidth.set(width, record);
    return record;
  }

  private formatStreamingMarkdown(text: string, bodyWidth: number): string[] {
    // Split on blank-line boundaries outside fenced code blocks so completed blocks stay cached.
    const blocks: string[] = [];
    const lines = text.split(/\r\n?|\n/);
    let current: string[] = [];
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*```/.test(line)) inFence = !inFence;
      if (!inFence && line === "" && current.length > 0) {
        blocks.push(current.join("\n"));
        current = [];
      } else {
        current.push(line);
      }
    }
    if (current.length > 0) blocks.push(current.join("\n"));
    if (blocks.length <= 1) {
      return formatMarkdownForTerminal(text, { width: bodyWidth });
    }
    const out: string[] = [];
    for (let b = 0; b < blocks.length - 1; b++) {
      const block = blocks[b];
      const key = `${bodyWidth}\0${block}`;
      let rendered = this.streamBlockCache.get(key);
      if (!rendered) {
        rendered = formatMarkdownForTerminal(block, { width: bodyWidth });
        if (this.streamBlockCache.size > 128) this.streamBlockCache.clear();
        this.streamBlockCache.set(key, rendered);
      }
      for (let j = 0; j < rendered.length; j++) out.push(rendered[j]);
      out.push("");
    }
    const tail = formatMarkdownForTerminal(blocks[blocks.length - 1], { width: bodyWidth });
    for (let j = 0; j < tail.length; j++) out.push(tail[j]);
    return out;
  }

  private appendLinesSafe(target: string[], source: string[]): void {
    for (let i = 0; i < source.length; i++) target.push(source[i]);
  }

  private buildBodyWithPlain(width: number): { styledLines: string[]; plainLines: string[] } {
    const progressLabel = this.progress?.label ?? null;
    const progressDuration = this.progress ? duration(this.progress.elapsedMs) : "";
    const cached = this.bodyCacheByWidth.get(width);
    if (
      cached &&
      cached.entriesRevision === this.entriesRevision &&
      cached.expandThinking === this.expandThinking &&
      cached.expandToolOutput === this.expandToolOutput &&
      cached.transientOutput === this.transientOutput &&
      cached.progressLabel === progressLabel &&
      cached.progressDuration === progressDuration &&
      cached.overlayRef === this.overlay
    ) {
      return cached;
    }

    const styledLines: string[] = [];
    const plainLines: string[] = [];
    const lastEntry = this.entries.length > 0 ? this.entries[this.entries.length - 1] : null;
    const hasStreamingTail = Boolean(lastEntry && lastEntry.kind === "assistant" && lastEntry.streaming);

    if (hasStreamingTail && this.entries.length > 1) {
      let prefix = this.prefixCacheByWidth.get(width);
      if (
        !prefix ||
        prefix.prefixRevision !== this.prefixRevision ||
        prefix.expandThinking !== this.expandThinking ||
        prefix.expandToolOutput !== this.expandToolOutput
      ) {
        const pStyled: string[] = [];
        const pPlain: string[] = [];
        for (let i = 0; i < this.entries.length - 1; i++) {
          const rendered = this.cachedEntryLines(this.entries[i], width);
          this.appendLinesSafe(pStyled, rendered.styledLines);
          this.appendLinesSafe(pPlain, rendered.plainLines);
        }
        if (this.prefixCacheByWidth.size >= 2 && !this.prefixCacheByWidth.has(width)) {
          const oldest = this.prefixCacheByWidth.keys().next().value;
          if (oldest !== undefined) this.prefixCacheByWidth.delete(oldest);
        }
        prefix = {
          prefixRevision: this.prefixRevision,
          expandThinking: this.expandThinking,
          expandToolOutput: this.expandToolOutput,
          styledLines: pStyled,
          plainLines: pPlain,
        };
        this.prefixCacheByWidth.set(width, prefix);
      }
      this.appendLinesSafe(styledLines, prefix.styledLines);
      this.appendLinesSafe(plainLines, prefix.plainLines);
      const tailRendered = this.cachedEntryLines(lastEntry!, width);
      this.appendLinesSafe(styledLines, tailRendered.styledLines);
      this.appendLinesSafe(plainLines, tailRendered.plainLines);
    } else {
      for (let i = 0; i < this.entries.length; i++) {
        const rendered = this.cachedEntryLines(this.entries[i], width);
        this.appendLinesSafe(styledLines, rendered.styledLines);
        this.appendLinesSafe(plainLines, rendered.plainLines);
      }
    }
    if (this.transientOutput?.trim()) {
      const transientStyled = [
        ...formatMarkdownForTerminal(this.transientOutput, {
          width: Math.max(20, width - 6),
        }).map((line) => `    ${line}`),
        "",
      ];
      this.appendLinesSafe(styledLines, transientStyled);
      for (let i = 0; i < transientStyled.length; i++) plainLines.push(stripAnsi(transientStyled[i]));
    }
    if (this.progress) {
      const progressLine = paint.magenta(
        `◯ 正在执行…  ${this.progress.label}  ·  等待 ${progressDuration}`
      );
      styledLines.push(progressLine, "");
      plainLines.push(stripAnsi(progressLine), "");
    }
    if (this.overlay) {
      this.appendLinesSafe(styledLines, this.overlay);
      for (let i = 0; i < this.overlay.length; i++) plainLines.push(stripAnsi(this.overlay[i]));
    }

    const record: BodyCacheRecord = {
      entriesRevision: this.entriesRevision,
      expandThinking: this.expandThinking,
      expandToolOutput: this.expandToolOutput,
      transientOutput: this.transientOutput,
      progressLabel,
      progressDuration,
      overlayRef: this.overlay,
      styledLines,
      plainLines,
    };
    if (this.bodyCacheByWidth.size >= 2 && !this.bodyCacheByWidth.has(width)) {
      const oldestWidth = this.bodyCacheByWidth.keys().next().value;
      if (oldestWidth !== undefined) this.bodyCacheByWidth.delete(oldestWidth);
    }
    this.bodyCacheByWidth.set(width, record);
    return record;
  }

private decorateScrollbar(
    line: string,
    rowIndex: number,
    thumb: ScrollbarThumb | null,
    following: boolean,
    contentWidth: number,
  ): string {
    const inThumb = thumb !== null && rowIndex >= thumb.start && rowIndex < thumb.start + thumb.length;
    // Grok render_scrollbar_styled：深色轨道背景 + 实心 thumb 背景
    const mark = inThumb
      ? following
        ? paint.dim("█")
        : bgKey("scrollbarThumb", "█")
      : bgKey("scrollbarTrack", " ");
    // 绝对列定位：即使该行含歧义宽度字符，轨道也不会左右漂移
    const railColumn = Math.max(1, contentWidth + 1);
    return `${line}\x1b[${railColumn}G ${mark}`;
  }

  private hitScrollbar(column: number, row: number): boolean {
    const hit = this.scrollbarHit;
    if (!hit) return false;
    return column === hit.column && row >= hit.firstRow && row < hit.firstRow + hit.trackCells;
  }

  private applyScrollbar(row: number): void {
    const hit = this.scrollbarHit;
    if (!hit || hit.trackCells <= 0) return;
    const cell = Math.max(0, Math.min(hit.trackCells - 1, row - hit.firstRow));
    const decision = scrollbarClickToOffset(
      cell,
      hit.trackCells,
      hit.totalLines,
      hit.viewportLines,
    );
    const span = Math.max(0, hit.totalLines - hit.viewportLines);
    const contentOffset = decision.kind === "bottom"
      ? span
      : decision.kind === "offset"
        ? decision.offsetFromTop
        : 0;
    const nextOffset = contentOffsetToScrollOffset(
      contentOffset,
      hit.maxOffset,
      hit.totalLines,
      hit.viewportLines,
    );
    if (nextOffset === this.scrollOffset) return;
    this.scrollOffset = nextOffset;
    this.noteUserScroll();
    this.render(false, false);
  }

  /** A manual scroll parks the viewport. Reaching the bottom follows again. */
  private noteUserScroll(): void {
    this.followTail = this.scrollOffset === 0;
    this.anchoredTop = null;
  }

  private composeDegraded(layout: FullscreenLayout): string[] {
    this.frame = layout;
    this.maxScrollOffset = 0;
    this.scrollOffset = 0;
    this.followTail = true;
    this.anchoredTop = null;
    this.logicalBodyPlain = [];
    this.screenBodyRows.clear();
    this.visibleBodyFirstRow = 0;
    this.visibleBodyLastRow = 0;
    this.scrollbarHit = null;
    this.cursorRow = 1;
    this.cursorColumn = 1;
    if (layout.width <= 0 || layout.height <= 0) return [];
    const blank = " ".repeat(layout.width);
    const lines = Array.from({ length: layout.height }, () => blank);
    const overflowMessage = `轻灵 · 终端 ${layout.width}×${layout.height} 过小，请扩大窗口`;
    const compactMessage = `终端 ${layout.width}×${layout.height} 过小`;
    lines[0] = fit(layout.width >= 34 ? overflowMessage : compactMessage, layout.width);
    if (layout.height >= 2) {
      lines[layout.height - 1] = fit("Ctrl+C 退出", layout.width);
    }
    return lines;
  }

  private compose(): string[] {
    const requestedWidth = Number.isFinite(this.capabilities.columns)
      ? Math.max(0, Math.floor(this.capabilities.columns))
      : 0;
    const requestedHeight = Number.isFinite(this.capabilities.rows)
      ? Math.max(0, Math.floor(this.capabilities.rows))
      : 0;
    const initial = computeFullscreenLayout(requestedWidth, requestedHeight, 1);
    if (initial.degraded) return this.composeDegraded(initial);

    const width = initial.width;
    const rows = initial.height;
    const header = formatFullscreenHeader(this.chrome, width);
    const uiMode = resolveGrokUiMode(
      this.chrome.sessionMode,
      this.chrome.permissionMode
    );
    const accent = modeAccentHex(uiMode);
    header[0] = paintFullscreenHeader(header[0], uiMode, accent);
    header[1] = paint.dim(header[1]);
    const clock = this.now().toLocaleTimeString("zh-CN", { hour12: false });
    const footer = formatFullscreenFooterHints(
      this.selectionAnchor !== null && this.selectionMoved,
      width,
      clock,
      this.overlay !== null
    );
    const inputWidth = Math.max(1, width - 4);
    const promptPrefix = modePromptPrefix(uiMode);
    const prefixWidth = stringWidth(promptPrefix);
    const textWidth = Math.max(1, inputWidth - prefixWidth);
    const wrapped = this.input
      ? wrapFullscreenInput(this.input, textWidth, this.inputCursor)
      : { lines: [this.placeholder], cursorRow: 0, cursorCol: 0 };

    const frame = computeFullscreenLayout(width, rows, wrapped.lines.length);
    this.frame = frame;
    const maxInputLines = frame.inputContentRows;
    let windowStart = 0;
    if (wrapped.cursorRow >= maxInputLines) windowStart = wrapped.cursorRow - maxInputLines + 1;
    windowStart = Math.max(0, Math.min(windowStart, Math.max(0, wrapped.lines.length - maxInputLines)));
    const visibleWrapped = wrapped.lines.slice(windowStart, windowStart + maxInputLines);
    const cursorVisibleRow = wrapped.cursorRow - windowStart;
    const continuation = " ".repeat(prefixWidth);
    const inputBody = visibleWrapped.map((line, index) => {
      const prefix = !this.input || windowStart + index === 0 ? promptPrefix : continuation;
      const fitted = fit(prefix + line, inputWidth);
      const content = fitted.startsWith(prefix) ? fitted.slice(prefix.length) : fitted;
      return fg(accent, "│ ")
        + fg(accent, prefix)
        + (this.input ? content : paint.dim(content))
        + fg(accent, " │");
    });
    this.cursorColumn = Math.max(
      1,
      Math.min(
        width - 1,
        3 + prefixWidth + (this.input ? wrapped.cursorCol : 0)
      )
    );
    const hidden = wrapped.lines.length > visibleWrapped.length;
    const inputLabel = hidden
      ? `${windowStart + 1}-${windowStart + visibleWrapped.length}/${wrapped.lines.length}`
      : modeInputTopLabel(uiMode, "");
    let topLabel = inputLabel;
    while (stringWidth(`╭─ ${topLabel} ╮`) > width && topLabel.length > 1) {
      topLabel = topLabel.slice(0, -1);
    }
    const topPrefix = `╭─ ${topLabel} `;
    const topDash = Math.max(1, width - stringWidth(topPrefix) - 1);
    const topBorder = topPrefix + "─".repeat(topDash) + "╮";
    const inputBlock = [
      fg(accent, fit(topBorder, width)),
      ...inputBody,
      fg(accent, `╰${"─".repeat(width - 2)}╯`),
    ];
    const footerLine = paintFullscreenFooter(footer, this.overlay !== null);

    const contentHeight = frame.body.height;
    const feedbackLineCount = this.selectionFeedback ? 1 : 0;
    const bottomContentHeight = Math.max(1, contentHeight - feedbackLineCount);
    const narrowedWidth = width - 2;
    const cachedNarrow = width >= 44 ? this.bodyCacheByWidth.get(narrowedWidth) : undefined;
    const predictScrollbar =
      width >= 44 &&
      (this.lastBodyLength > bottomContentHeight ||
        Boolean(cachedNarrow && cachedNarrow.styledLines.length > bottomContentHeight));
    let bodyRecord: { styledLines: string[]; plainLines: string[] };
    let showScrollbar = false;
    if (predictScrollbar) {
      // 滚动条已激活用窄宽度优先渲染，避免每帧先算 width 再算 width - 2
      bodyRecord = this.buildBodyWithPlain(narrowedWidth);
      showScrollbar = bodyRecord.styledLines.length > bottomContentHeight;
      if (!showScrollbar) {
        bodyRecord = this.buildBodyWithPlain(width);
      }
    } else {
      bodyRecord = this.buildBodyWithPlain(width);
      showScrollbar = bodyRecord.styledLines.length > bottomContentHeight && width >= 44;
      if (showScrollbar) {
        bodyRecord = this.buildBodyWithPlain(narrowedWidth);
      }
    }
    const contentWidth = showScrollbar ? narrowedWidth : width;
    const body = bodyRecord.styledLines;
    this.lastBodyLength = body.length;
    this.overlayBodyStart = this.overlay ? body.length - this.overlay.length : 0;
    this.logicalBodyPlain = bodyRecord.plainLines;
    const maxOffset =
      body.length > bottomContentHeight
        ? Math.max(0, body.length - Math.max(1, bottomContentHeight - 1))
        : 0;
    this.maxScrollOffset = maxOffset;
    if (this.followTail) {
      this.scrollOffset = 0;
      this.anchoredTop = null;
    } else if (this.anchoredTop !== null) {
      const parkedHeight = Math.max(1, bottomContentHeight - 1);
      const next = body.length - (this.anchoredTop + parkedHeight);
      this.scrollOffset = Math.max(0, Math.min(maxOffset, next));
    }
    const offset = Math.min(maxOffset, this.scrollOffset);
    this.scrollOffset = offset;
    if (offset === 0) {
      this.followTail = true;
      this.anchoredTop = null;
    } else {
      const parkedHeight = Math.max(1, bottomContentHeight - 1);
      const end = body.length - offset;
      this.anchoredTop = Math.max(0, end - parkedHeight);
      this.followTail = false;
    }
    const end = body.length - offset;
    const visibleHeight = Math.max(
      1,
      bottomContentHeight - (offset > 0 ? 1 : 0)
    );
    const visibleStart = Math.max(0, end - visibleHeight);
    const visible = body
      .slice(visibleStart, end)
      .map((line, index) => {
        const fitted = fit(line, contentWidth);
        const selected = this.selectedCellsForLine(visibleStart + index);
        return selected
          ? selectCells(fitted, selected[0], selected[1], true)
          : fitted;
      });
    const scrollStatus = [
      ...(offset > 0
        ? [fit(paint.warn(`↑ 已离开底部 · ${offset} 行`), contentWidth)]
        : []),
      ...(this.selectionFeedback
        ? [fit(paint.success(`✓ ${this.selectionFeedback}`), contentWidth)]
        : []),
    ];
    const padded = [
      ...scrollStatus,
      ...visible,
      ...Array(Math.max(0, contentHeight - scrollStatus.length - visible.length)).fill(""),
    ].map((line) => stringWidth(stripAnsi(line)) === contentWidth ? line : fit(line, contentWidth));
    const thumb = showScrollbar
      ? scrollbarThumb(
          padded.length,
          body.length,
          Math.max(1, visibleHeight),
          visibleStart,
        )
      : null;
    const railed = showScrollbar
      ? padded.map((line, index) => this.decorateScrollbar(line, index, thumb, offset === 0, contentWidth))
      : padded;
    this.scrollbarHit = showScrollbar
      ? {
          column: width,
          firstRow: frame.body.y + 1,
          trackCells: padded.length,
          totalLines: body.length,
          viewportLines: bottomContentHeight,
          maxOffset,
        }
      : null;
    this.screenBodyRows.clear();
    const firstBodyRow = frame.body.y + scrollStatus.length + 1;
    for (let index = 0; index < visible.length; index++) {
      this.screenBodyRows.set(firstBodyRow + index, visibleStart + index);
    }
    this.visibleBodyFirstRow = firstBodyRow;
    this.visibleBodyLastRow = Math.max(firstBodyRow, firstBodyRow + visible.length - 1);

    const lines = Array.from({ length: rows }, () => " ".repeat(width));
    const place = (start: number, source: string[], limit: number) => {
      for (let index = 0; index < Math.min(source.length, limit); index++) {
        const row = start + index;
        if (row >= 0 && row < rows) lines[row] = fit(source[index] ?? "", width);
      }
    };
    place(frame.header.y, header, frame.header.height);
    place(frame.body.y, railed, frame.body.height);
    place(frame.input.y, inputBlock, frame.input.height);
    place(frame.footer.y, [footerLine], frame.footer.height);

    this.cursorRow = Math.max(
      1,
      Math.min(rows, frame.input.y + 2 + cursorVisibleRow)
    );
    if (this.capabilities.colorMode === "none") return lines.map(stripAnsi);
    if (this.capabilities.colorMode === "ansi16") return lines.map(toAnsi16);
    if (this.capabilities.colorMode === "ansi256") return lines.map(toAnsi256);
    return lines;
  }

  private render(force = false, refreshChrome = false): void {
    if (!this.active) return;
    if (this.invalidateThemeCachesIfChanged()) force = true;
    if (force) this.clearStreamRenderTimer();
    const lines = this.compose();
    const fixedRows = new Set<number>();
    if (this.frame?.degraded) {
      for (let row = 0; row < lines.length; row++) fixedRows.add(row);
    } else if (this.frame) {
      for (let row = 0; row < this.frame.header.height; row++) fixedRows.add(row);
      for (let row = this.frame.input.y; row < this.frame.height; row++) fixedRows.add(row);
    }
    let frameBuffer = "";
    for (let index = 0; index < lines.length; index++) {
      if (
        !force &&
        this.previous[index] === lines[index] &&
        (!refreshChrome || !fixedRows.has(index))
      ) continue;
      frameBuffer += `\x1b[${index + 1};1H\x1b[2K${lines[index]}`;
    }
    this.previous = lines;
    const cursorRow = Math.max(1, Math.min(Math.max(1, lines.length), this.cursorRow));
    const cursorColumn = Math.max(
      1,
      Math.min(Math.max(1, this.capabilities.columns), this.cursorColumn)
    );
    frameBuffer += `\x1b[${cursorRow};${cursorColumn}H\x1b[?25h`;
    this.queueWrite(frameBuffer);
  }
}













