// ============================================================
// TUI 输入框布局、光标同步、草稿折叠与斜杠命令补全
// ============================================================

import { formatTopBar, padVisible, truncateVisible } from "./shell.js";
import { formatFlatInfoPanels } from "./info-card.js";
import { getPackageVersion } from "../package-version.js";
import {
  modeBorderHex,
  modeCapabilityFooter,
  modeInputTopLabel,
  modePlaceholder,
  modePromptPrefix,
  paintModeSegment,
  resolveGrokUiMode,
} from "./mode-chrome.js";
import { fg, getBorderChars } from "./theme.js";
import {
  displayWidth as sw,
  wrapInputVisualLines as wrapInputVisualLinesHelper,
  formatByteSize as formatByteSizeHelper,
  countInputLines as countInputLinesHelper,
  formatInputFrameBorder as formatInputFrameBorderHelper,
} from "./input-layout.js";
import {
  groupSlashItems as groupSlashItemsHelper,
  applySlashCollapse as applySlashCollapseHelper,
  filterSlashItems as filterSlashItemsHelper,
} from "./slash-picker-filter.js";
import { BOLD, DIM, S, type StreamUIHost } from "./tui-host.js";

export function eraseContiguousChromeBlock(host: StreamUIHost): void {
  if (host.inputCursorAnchor === "current") {
    const down = Math.max(
      0,
      host.lastInputContentLineCount + host.lastInputHintLineCount - host.lastInputCursorLineIndex,
    );
    if (down > 0) process.stdout.write("\x1b[" + down + "B");
  }
  const inputBlock = Math.max(1, host.lastInputContentLineCount + host.lastInputHintLineCount);
  const total = host.headerLineCount + inputBlock;
  const rowsUp = Math.max(1, total - 1);
  process.stdout.write("\x1b[" + rowsUp + "A\r\x1b[J");
  host.promptLive = false;
  host.inputCursorAnchor = "current";
  host.lastInputCursorLineIndex = 0;
  host.lastInputContentLineCount = 1;
  host.lastInputHintLineCount = 0;
}

export function printHeader(host: StreamUIHost): void {
  const width = process.stdout.columns || 120;
  const sessionMode = host.chromeStatus.sessionMode ?? "agent";
  const permissionMode = host.chromeStatus.permissionMode ?? "ask";
  const uiMode = resolveGrokUiMode(sessionMode, permissionMode);
  const lines = formatTopBar({
    productName: "轻灵",
    englishName: "Qling",
    version: getPackageVersion(),
    model: host.model,
    workspace: host.chromeStatus.workspace ?? process.cwd(),
    tokens: host.chromeStatus.tokens ?? 0,
    branch: host.chromeStatus.branch ?? "-",
    ready: host.chromeStatus.ready ?? true,
    sessionMode,
    permissionMode,
    width,
  });
  const plain = lines[0] ?? "";
  const modeToken = `Mode:${uiMode}`;
  const at = plain.indexOf(modeToken);
  let headLine: string;
  if (at >= 0) {
    const before = plain.slice(0, at);
    const after = plain.slice(at + modeToken.length);
    headLine = S.p(BOLD(before)) + paintModeSegment(uiMode) + S.p(BOLD(after));
  } else {
    headLine = S.p(BOLD(plain));
  }
  const sepW = Math.max(20, width);
  const accentLen = Math.min(14, sepW);
  const accentHex = modeBorderHex(uiMode);
  const sep =
    fg(accentHex, "━".repeat(accentLen)) + S.d("─".repeat(Math.max(0, sepW - accentLen)));
  process.stdout.write(headLine + "\n" + sep + "\n");
}

export function backToPrompt(host: StreamUIHost): void {
  if (host.fullscreen) {
    host.promptLive = false;
    return;
  }
  host.moveToInputContentStart();
  process.stdout.write("\r\x1b[J");
  host.promptLive = false;
}

export function eraseSubmittedInputBlock(host: StreamUIHost): void {
  if (host.fullscreen) {
    host.promptLive = false;
    return;
  }
  const rows = Math.max(0, host.lastInputContentLineCount + host.lastInputHintLineCount);
  if (rows > 0) {
    process.stdout.write("\x1b[" + rows + "A\r\x1b[J");
  } else {
    process.stdout.write("\r\x1b[J");
  }
  host.lastInputCursorLineIndex = 0;
  host.inputCursorAnchor = "current";
  host.lastInputContentLineCount = 1;
  host.lastInputHintLineCount = 0;
  host.promptLive = false;
}

export function flushRedrawInput(host: StreamUIHost): void {
  if (host.fullscreen) {
    host.fullscreen.setInput(host.input.value, "输入任务，/help 查看命令", host.input.cursorPos);
    host.promptLive = true;
    return;
  }
  if (host.shouldSuppressInputChrome()) return;
  if (host.streamActive && !host.overlay) return;
  if (host.overlay) {
    host.paintOverlay(true);
    return;
  }
  if (host.promptLive) {
    host.moveToInputContentStart();
    process.stdout.write("\r\x1b[J");
  }
  host.writeInputValue(!host.input.value);
  host.flushSyncCursor();
  host.promptLive = true;
}

function inputFrameWidth(): number {
  return Math.max(40, process.stdout.columns || 80);
}

function inputFrameContentWidth(): number {
  return Math.max(20, inputFrameWidth() - 4);
}

function maxVisibleInputLines(): number {
  const rows = Number(process.stdout.rows || 24);
  return Math.max(3, Math.min(24, rows - 8));
}

function shouldUseCompactDraft(
  host: StreamUIHost,
  value: string,
  wrappedLineCount: number,
  isPlaceholder: boolean,
): boolean {
  if (isPlaceholder || !value) return false;
  if (host.draftDisplaySource !== "pasted") return false;
  return countInputLinesHelper(value) > 16 || wrappedLineCount > 20;
}

function formatDraftChip(host: StreamUIHost, value: string): string {
  const source = host.draftDisplaySource === "pasted" ? "pasted" : "typed";
  const size = formatByteSizeHelper(value);
  if (source === "pasted") {
    const lines = countInputLinesHelper(value);
    return lines > 1 ? `[Pasted: ${lines} lines]` : `[Pasted: ${size}]`;
  }
  return `[Draft: ${countInputLinesHelper(value)} lines, ${size}]`;
}

function inputCursorPosition(
  host: StreamUIHost,
  wrapped: { cursorRow: number; cursorCol: number; lines: string[] },
): { lineIndex: number; columnText: string } {
  const visualCursorRow = wrapped.cursorRow - host.inputStartRow;
  return {
    lineIndex: 2 + visualCursorRow,
    columnText: " ".repeat(wrapped.cursorCol),
  };
}

export function flushSyncCursor(host: StreamUIHost): void {
  if (host.fullscreen) {
    host.fullscreen.setInput(host.input.value, undefined, host.input.cursorPos);
    return;
  }
  const uiMode = resolveGrokUiMode(host.chromeStatus.sessionMode, host.chromeStatus.permissionMode);
  const prefix = modePromptPrefix(uiMode);
  const prefixW = Math.max(1, sw(prefix));
  const contentWidth = inputFrameContentWidth();
  const wrapWidth = Math.max(4, contentWidth - prefixW);
  if (host.focus === "prompt" && !host.overlay && host.input.cursorPos > host.input.value.length) {
    host.input.cursorPos = host.input.value.length;
  }
  const wrapped = wrapInputVisualLinesHelper(host.input.value, wrapWidth, host.input.cursorPos);
  const compactDraft = shouldUseCompactDraft(host, host.input.value, wrapped.lines.length, false);
  const cursor = compactDraft
    ? {
        lineIndex: 2,
        columnText: " ".repeat(
          Math.min(contentWidth - 1, prefixW + sw(formatDraftChip(host, host.input.value))),
        ),
      }
    : inputCursorPosition(host, wrapped);

  if (host.inputCursorAnchor === "bottom") {
    const rowsUp = Math.max(0, host.lastInputContentLineCount + host.lastInputHintLineCount - cursor.lineIndex);
    if (rowsUp > 0) process.stdout.write("\x1b[" + rowsUp + "A");
  } else {
    const rowDelta = cursor.lineIndex - host.lastInputCursorLineIndex;
    if (rowDelta > 0) process.stdout.write("\x1b[" + rowDelta + "B");
    else if (rowDelta < 0) process.stdout.write("\x1b[" + Math.abs(rowDelta) + "A");
  }
  const b = getBorderChars();
  const leftChrome = sw(b.v) + 1 + prefixW;
  const textCols = compactDraft ? sw(formatDraftChip(host, host.input.value)) : wrapped.cursorCol;
  const col = Math.max(1, 1 + leftChrome + textCols);
  process.stdout.write("\x1b[" + col + "G");
  host.lastInputCursorLineIndex = cursor.lineIndex;
  host.inputCursorAnchor = "current";
}

export function moveToInputContentStart(host: StreamUIHost): void {
  const rowsUp =
    host.inputCursorAnchor === "bottom"
      ? host.lastInputContentLineCount + host.lastInputHintLineCount
      : Math.max(0, host.lastInputCursorLineIndex - 1);
  if (rowsUp > 0) process.stdout.write("\x1b[" + rowsUp + "A");
  host.lastInputCursorLineIndex = 0;
  host.inputCursorAnchor = "current";
}

export function moveAfterInputFrame(host: StreamUIHost): void {
  if (host.inputCursorAnchor === "current") {
    const rowsDown = Math.max(
      0,
      host.lastInputContentLineCount + host.lastInputHintLineCount - host.lastInputCursorLineIndex,
    );
    if (rowsDown > 0) process.stdout.write("\x1b[" + rowsDown + "B");
  }
  process.stdout.write("\r");
  host.lastInputCursorLineIndex = 0;
  host.inputCursorAnchor = "current";
}

export function writeInputValue(host: StreamUIHost, usePlaceholder = false): void {
  if (host.fullscreen) {
    host.fullscreen.setInput(
      host.input.value,
      usePlaceholder ? "输入任务，/help 查看命令" : "",
      host.input.cursorPos,
    );
    host.lastInputContentLineCount = 3;
    host.lastInputHintLineCount = 1;
    return;
  }
  if (host.shouldSuppressInputChrome()) return;
  const contentWidth = inputFrameContentWidth();
  const uiMode = resolveGrokUiMode(host.chromeStatus.sessionMode, host.chromeStatus.permissionMode);
  const valueToWrap = host.input.value || (usePlaceholder ? modePlaceholder(uiMode) : "");
  const isPlaceholder = !host.input.value && usePlaceholder;
  const prefixW = Math.max(1, sw(modePromptPrefix(uiMode)));
  const wrapWidth = Math.max(4, contentWidth - prefixW);
  if (!isPlaceholder && host.input.cursorPos > host.input.value.length) {
    host.input.cursorPos = host.input.value.length;
  }
  const wrapped = wrapInputVisualLinesHelper(valueToWrap, wrapWidth, isPlaceholder ? 0 : host.input.cursorPos);
  const compactDraft = shouldUseCompactDraft(host, host.input.value, wrapped.lines.length, isPlaceholder);
  const maxVis = maxVisibleInputLines();
  const visibleCount = compactDraft ? 1 : Math.min(maxVis, Math.max(1, wrapped.lines.length));
  if (wrapped.cursorRow < host.inputStartRow) {
    host.inputStartRow = wrapped.cursorRow;
  } else if (wrapped.cursorRow >= host.inputStartRow + visibleCount) {
    host.inputStartRow = wrapped.cursorRow - visibleCount + 1;
  }
  host.inputStartRow = compactDraft
    ? 0
    : Math.max(0, Math.min(host.inputStartRow, Math.max(0, wrapped.lines.length - visibleCount)));

  const visibleLines = compactDraft
    ? [formatDraftChip(host, host.input.value)]
    : wrapped.lines.slice(host.inputStartRow, host.inputStartRow + visibleCount);

  const scrollUp =
    !compactDraft && host.inputStartRow > 0
      ? "▲ 更多内容 (当前第 " + (wrapped.cursorRow + 1) + " 行)"
      : "";
  const topLabel = modeInputTopLabel(uiMode, scrollUp);
  const scrollDown =
    !compactDraft && host.inputStartRow + visibleCount < wrapped.lines.length
      ? "▼ 更多内容 (共 " + wrapped.lines.length + " 行)"
      : "";
  const bottomLabel = scrollDown || modeCapabilityFooter(uiMode);
  const frameWidth = contentWidth + 4;
  const b = getBorderChars();
  const topBorder = formatInputFrameBorderHelper(b.tl, b.tr, topLabel, frameWidth);
  const bottomBorder = formatInputFrameBorderHelper(b.bl, b.br, bottomLabel, frameWidth);
  const borderPaint = (s: string) => fg(modeBorderHex(uiMode), s);
  const chunks: string[] = [borderPaint(topBorder)];
  const promptPrefix = modePromptPrefix(uiMode);

  for (let i = 0; i < visibleLines.length; i++) {
    const absoluteRow = host.inputStartRow + i;
    const prefix = compactDraft || absoluteRow === 0 ? promptPrefix : "  ";
    const rendered = truncateVisible(prefix + (visibleLines[i] ?? ""), contentWidth);
    const padded = padVisible(rendered, contentWidth);
    chunks.push("\n" + borderPaint(b.v + " ") + (isPlaceholder ? S.d(padded) : S.b(padded)) + borderPaint(" " + b.v));
  }
  chunks.push("\n" + borderPaint(bottomBorder));

  const extraHint = compactDraft ? S.y("多行草稿：Enter 发送全部内容") : "";
  if (extraHint) chunks.push("\n" + extraHint);

  process.stdout.write(chunks.join(""));
  host.lastInputContentLineCount = 1 + visibleLines.length + 1;
  host.lastInputHintLineCount = extraHint ? 1 : 0;
  const cursor = compactDraft
    ? {
        lineIndex: 2,
        columnText: " ".repeat(
          Math.min(contentWidth - 1, 2 + sw(formatDraftChip(host, host.input.value))),
        ),
      }
    : inputCursorPosition(host, wrapped);
  host.lastInputCursorLineIndex = cursor.lineIndex;
  host.inputCursorAnchor = "bottom";
}

export function openSlashCommandPicker(host: StreamUIHost): void {
  if (!host.running) return;
  if (host.overlay?.kind === "options" && host.overlay.filterable) {
    host.refilterSlashPicker();
    return;
  }
  if (host.overlay?.kind === "options") return;
  host.streamActive = false;
  host.slashOutputActive = false;

  const openWith = (
    listFn: () => Array<{
      id: string;
      label: string;
      description: string;
      argumentHint: string;
      aliases?: string[];
      category?: string;
      categoryLabel?: string;
    }>,
  ) => {
    const raw = listFn();
    if (!raw.length) return;
    if (!host.input.value.startsWith("/")) {
      host.input.clear();
      host.input.insertChar("/");
    }
    host.draftDisplaySource = null;
    host.slashCompletionSelectedIndex = 0;
    const mapped = raw.map((c) => ({
      id: c.id,
      label: c.label,
      description: c.description,
      tag: c.categoryLabel || undefined,
      hint: c.argumentHint || (c.aliases?.length ? c.aliases.join(" ") : undefined),
      aliases: c.aliases ?? [],
      _argumentHint: c.argumentHint,
    }));
    host.showOptionPicker({
      title: "命令切换 · Slash",
      footerHint: "键入检索 · ↑/↓ · PgUp/PgDn · Tab 补全 · 可带参数 · Enter · Esc",
      filterable: true,
      defaultCollapsed: ["高级"],
      items: groupSlashItemsHelper(mapped),
      onPick: (item) => {
        if (!item.id) return;
        const full = raw.find((c) => c.id === item.id);
        if (full?.argumentHint?.trim()) {
          host.input.clear();
          for (const ch of item.id + " ") {
            if (ch === "\n") host.input.insertNewline();
            else host.input.insertChar(ch);
          }
          host.draftDisplaySource = null;
          host.streamActive = false;
          host.redrawInput();
          return;
        }
        host.input.clear();
        host.draftDisplaySource = null;
        if (host.inputCallback) void host.inputCallback(item.id);
      },
    });
  };

  const listFn = host.slashUi?.listExecutableSlashCommands;
  if (typeof listFn === "function") {
    openWith(listFn);
    return;
  }
  void import("../commands/index.js").then((mod) => {
    if (typeof mod.listExecutableSlashCommandsForPicker === "function") {
      if (host.slashUi) host.slashUi.listExecutableSlashCommands = mod.listExecutableSlashCommandsForPicker;
      openWith(mod.listExecutableSlashCommandsForPicker);
    }
  });
}

export function refilterSlashPicker(host: StreamUIHost): void {
  if (host.overlay?.kind !== "options" || !host.overlay.filterable) return;
  const all = host.overlay.allItems ?? host.overlay.items;
  const query = host.input.value.trim();
  const rawFiltered = filterSlashItemsHelper(all, host.input.value);
  const filtered =
    query && query !== "/"
      ? rawFiltered
      : applySlashCollapseHelper(rawFiltered, host.overlay.collapsedSections);
  host.overlay.items =
    filtered.length > 0
      ? filtered
      : [
          {
            id: "",
            label: "(无匹配)",
            description: "继续输入或 Backspace · Enter 直接执行当前草稿",
            disabled: true,
          },
        ];
  const firstSelectable = host.overlay.items.findIndex((item) => !item.disabled && !item.section);
  host.overlay.selected = firstSelectable >= 0 ? firstSelectable : 0;
  host.paintOverlay(true);
}

export function acceptSlashCompletion(host: StreamUIHost): boolean {
  const trimmed = host.input.value.trim();
  if (!trimmed.startsWith("/") || /\s/.test(trimmed)) return false;
  const ports = host.slashUi;
  if (!ports) {
    void host.slashUiPromise;
    return false;
  }
  const matches = ports.findSlashCompletion(host.input.value, 8);
  const completion = matches[host.slashCompletionSelectedIndex] ?? matches[0];
  if (!completion) return false;
  host.input.value = completion.name + " ";
  host.input.cursorPos = host.input.value.length;
  host.draftDisplaySource = null;
  host.slashCompletionSelectedIndex = 0;
  host.lastEmptyCtrlCAt = 0;
  host.redrawInput();
  return true;
}

export function moveSlashCompletionSelection(host: StreamUIHost, delta: number): boolean {
  const trimmed = host.input.value.trim();
  if (!trimmed.startsWith("/") || /\s/.test(trimmed)) return false;
  const ports = host.slashUi;
  if (!ports) {
    void host.slashUiPromise;
    return false;
  }
  const matches = ports.findSlashCompletion(host.input.value, 8);
  if (matches.length <= 1) return false;
  host.slashCompletionSelectedIndex =
    (host.slashCompletionSelectedIndex + delta + matches.length) % matches.length;
  host.redrawInput();
  return true;
}

export function showPrompt(host: StreamUIHost): void {
  if (!host.running) return;
  if (host.agentBusy && !host.overlay) return;
  if (host.slashMdBuffer.length > 0) {
    if (host.fullscreen) {
      const width = Math.max(40, Math.min(84, (process.stdout.columns || 100) - 6));
      const text = formatFlatInfoPanels(host.slashMdBuffer.join("\n"), width);
      host.slashMdBuffer = [];
      host.fullscreen.setTransientOutput(null);
      host.fullscreen.appendAssistant(text);
    } else {
      host.flushSlashMarkdown();
    }
    host.slashOutputActive = false;
  }
  if (host.overlay) {
    host.streamActive = false;
    return;
  }
  if (host.fullscreen) {
    host.inputStartRow = 0;
    host.streamActive = false;
    host.slashOutputActive = false;
    clearInputIfSlashResidue(host);
    host.fullscreen.setInput(host.input.value, "输入任务，/help 查看命令", host.input.cursorPos);
    host.promptLive = true;
    return;
  }
  host.inputStartRow = 0;
  host.streamActive = false;
  host.slashOutputActive = false;
  clearInputIfSlashResidue(host);
  if (host.promptLive) {
    host.redrawInput();
    return;
  }
  process.stdout.write("\n");
  host.printPromptHint();
  host.writeInputValue(true);
  host.syncCursor();
  host.promptLive = true;
  host.chromeContiguous = false;
}

export function clearInputIfSlashResidue(host: StreamUIHost): void {
  if (host.input.value === "/" || host.input.value.trim() === "/") {
    host.input.clear();
    host.draftDisplaySource = null;
    host.slashCompletionSelectedIndex = 0;
  }
}

export function clearViewport(out: NodeJS.WriteStream = process.stdout): void {
  try {
    if (typeof (out as any).cursorTo === "function") (out as any).cursorTo(0, 0);
    else out.write("\x1b[H");
    if (typeof (out as any).clearScreenDown === "function") (out as any).clearScreenDown();
    else out.write("\x1b[0J");
  } catch {
    // fall through to CSI
  }
  out.write("\x1b[2J\x1b[3J\x1b[H");
}
