// ============================================================
// TUI 键盘序列调度、行编辑、粘贴与快捷键处理器
// ============================================================

import { isInsertableInputChar } from "./input-buffer.js";
import { tabStructuralFocus } from "./focus-model.js";
import { coalesceMouseEvents, consumeMouseInput } from "./fullscreen.js";
import { readClipboardText } from "../runtime/clipboard.js";
import { overlayWheelStep } from "./input-layout.js";
import { DIM, S, type StreamUIHost } from "./tui-host.js";
import { createVimState, isTuiVimEnabled, stepVimState, type VimModeState } from "./vim-mode.js";

function resetDraftDisplaySourceIfEmpty(host: StreamUIHost): void {
  if (!host.input.value) host.draftDisplaySource = null;
}

export function submitSlashDraft(host: StreamUIHost, cmd: string): void {
  const text = cmd.trim();
  if (!text) return;
  if (host.overlay) host.closeOverlay(undefined, false);
  host.focus = "prompt";
  host.input.clear();
  for (const ch of text) {
    if (ch === "\n") host.input.insertNewline();
    else host.input.insertChar(ch);
  }
  host.inputStartRow = 0;
  host.moveAfterInputFrame();
  process.stdout.write("\n");
  host.promptLive = false;
  host.streamActive = true;
  host.input.submit();
  host.draftDisplaySource = null;
  if (host.inputCallback) void host.inputCallback(text);
}

export function handleEnter(host: StreamUIHost): void {
  const cmd = host.input.value.trim();
  if (!cmd) return;
  host.lastEmptyCtrlCAt = 0;
  if (cmd === "/") {
    if (host.slashUi) host.openSlashCommandPicker();
    else void host.slashUiPromise.then(() => host.openSlashCommandPicker());
    return;
  }
  submitSlashDraft(host, cmd);
}

export function afterPasteCommit(host: StreamUIHost): void {
  if (host.input.value) host.draftDisplaySource = "pasted";
  if (host.isFilterableOverlay()) {
    host.refilterSlashPicker();
    return;
  }
  host.redrawInput();
}

export function insertBulkText(host: StreamUIHost, text: string): void {
  if (!text) return;
  if (host.overlay && !host.isFilterableOverlay()) return;
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  for (const ch of normalized) {
    if (ch === "\n") {
      if (host.isFilterableOverlay()) host.input.insertChar(" ");
      else host.input.insertNewline();
    } else if (isInsertableInputChar(ch)) {
      host.input.insertChar(ch);
    }
  }
  afterPasteCommit(host);
}

async function pasteFromClipboard(host: StreamUIHost): Promise<void> {
  if (host.overlay && !host.isFilterableOverlay()) return;
  try {
    let text = await readClipboardText();
    text = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (host.isFilterableOverlay()) {
      text = text.replace(/\n+/g, " ").trimEnd();
    }
    if (text) insertBulkText(host, text);
  } catch {
    // 静默：依赖终端原生粘贴
  }
}

export function handleTab(host: StreamUIHost): void {
  if (host.overlay) {
    if (host.overlay.kind === "turns") host.focusPromptFromScrollback();
    else if (host.overlay.kind === "options" && host.overlay.filterable) host.completeFilterableSelection();
    return;
  }
  const next = tabStructuralFocus({ focus: host.focus, overlay: "none" }, !host.input.value.trim());
  if (next === "scrollback" && host.turnLog.length > 0) {
    host.openTurnBrowse(0);
    return;
  }
  if (next === "prompt") {
    host.focusPromptFromScrollback();
    return;
  }
  if (!host.input.value) {
    host.lastEmptyCtrlCAt = 0;
    process.stdout.write("\n");
    if (host.inputCallback) void host.inputCallback("/agents");
    return;
  }
  if (host.acceptSlashCompletion()) return;
  host.appendFeedbackAndRedraw(S.y("Tab agents 仅在空输入时打开；当前草稿已保留，补全未启用"));
}

export function handleShiftTab(host: StreamUIHost): void {
  host.lastEmptyCtrlCAt = 0;
  if (host.onModeCycle) {
    void host.onModeCycle();
    return;
  }
  host.moveAfterInputFrame();
  process.stdout.write("\n");
  if (host.inputCallback) void host.inputCallback("/mode cycle");
}

export function handleCtrlC(host: StreamUIHost): void {
  if (host.agentBusy) {
    const interrupted = host.onInterrupt?.();
    host.appendFeedbackAndRedraw(
      interrupted === false ? S.y("当前任务已在停止中") : S.y("^C") + " " + DIM("正在中断当前任务"),
      true,
    );
    return;
  }
  if (!host.input.value) {
    const now = host.now();
    const shouldExit = host.lastEmptyCtrlCAt > 0 && now - host.lastEmptyCtrlCAt <= host.doubleCtrlCExitWindowMs;
    host.lastEmptyCtrlCAt = shouldExit ? 0 : now;
    if (shouldExit) {
      process.stdout.write("\n" + DIM("再次 Ctrl+C 已确认退出") + "\n");
      if (host.inputCallback) void host.inputCallback("exit");
      return;
    }
    host.appendFeedbackAndRedraw(S.r("^C") + " " + DIM("再次 Ctrl+C 退出，或输入 exit"), true);
    return;
  }
  host.lastEmptyCtrlCAt = 0;
  host.lastClearedDraft = host.input.value;
  host.lastClearedDraftDisplaySource = host.draftDisplaySource;
  host.input.clear();
  host.draftDisplaySource = null;
  host.inputStartRow = 0;
  host.appendFeedbackAndRedraw(S.r("^C") + " " + DIM("草稿已清空，Ctrl+Z 恢复"), true);
}

export function handleCtrlZ(host: StreamUIHost): void {
  if (host.input.value) {
    host.appendFeedbackAndRedraw(S.y("当前输入不会被覆盖，草稿未恢复"));
    return;
  }
  if (!host.lastClearedDraft) {
    host.appendFeedbackAndRedraw(S.y("没有可恢复的草稿"), true);
    return;
  }
  for (const ch of host.lastClearedDraft) {
    if (ch === "\n") host.input.insertNewline();
    else host.input.insertChar(ch);
  }
  host.draftDisplaySource = host.lastClearedDraftDisplaySource;
  host.lastClearedDraft = null;
  host.lastClearedDraftDisplaySource = null;
  host.appendFeedbackAndRedraw(S.g("已恢复草稿"));
}

export function handleBackspace(host: StreamUIHost): void {
  if (host.overlay?.kind === "options" && host.overlay.filterable) {
    const before = host.input.value;
    const beforeCursor = host.input.cursorPos;
    host.input.backspace();
    if (host.input.value === before && host.input.cursorPos === beforeCursor) {
      host.syncCursor();
      return;
    }
    if (!host.input.value) {
      host.closeOverlay(undefined, true);
      return;
    }
    host.refilterSlashPicker();
    return;
  }
  const beforeValue = host.input.value;
  const beforeCursor = host.input.cursorPos;
  host.input.backspace();
  if (host.input.value === beforeValue && host.input.cursorPos === beforeCursor) {
    host.syncCursor();
    return;
  }
  resetDraftDisplaySourceIfEmpty(host);
  host.slashCompletionSelectedIndex = 0;
  host.redrawInput();
}

export function handleDelete(host: StreamUIHost): void {
  const beforeValue = host.input.value;
  const beforeCursor = host.input.cursorPos;
  host.input.deleteAfterCursorChar();
  if (host.input.value === beforeValue && host.input.cursorPos === beforeCursor) {
    host.syncCursor();
    return;
  }
  resetDraftDisplaySourceIfEmpty(host);
  host.redrawInput();
}

export function handleChar(host: StreamUIHost, ch: string): void {
  if (host.overlay?.kind === "options" && host.overlay.filterable) {
    host.input.insertChar(ch);
    if (host.draftDisplaySource !== "pasted") host.draftDisplaySource = "typed";
    host.refilterSlashPicker();
    return;
  }
  host.input.insertChar(ch);
  if (host.draftDisplaySource !== "pasted") host.draftDisplaySource = "typed";
  host.slashCompletionSelectedIndex = 0;
  if (host.input.value === "/") {
    host.openSlashCommandPicker();
    return;
  }
  host.redrawInput();
}

export function handleSpaceKey(host: StreamUIHost): void {
  if (host.overlay?.kind === "options" && host.overlay.filterable) {
    handleChar(host, " ");
    return;
  }
  if (host.overlay?.kind === "sessions" || host.overlay?.kind === "options") return;
  if (host.overlay?.kind === "turns" || host.focus === "scrollback") {
    host.focusPromptFromScrollback("输入焦点");
    return;
  }
  handleChar(host, " ");
}

export function handleHistoryUp(host: StreamUIHost): void {
  if (host.moveSlashCompletionSelection(-1)) return;
  host.input.historyUp();
  host.draftDisplaySource = host.input.value ? "typed" : null;
  host.redrawInput();
}

export function handleHistoryDown(host: StreamUIHost): void {
  if (host.moveSlashCompletionSelection(1)) return;
  host.input.historyDown();
  host.draftDisplaySource = host.input.value ? "typed" : null;
  host.redrawInput();
}

export function handleHistorySearch(host: StreamUIHost): void {
  if (!host.input.searchHistory()) {
    host.appendFeedbackAndRedraw(S.y("无匹配历史"));
    return;
  }
  host.draftDisplaySource = host.input.value ? "typed" : null;
  host.redrawInput();
}

export function handleCtrlO(host: StreamUIHost): void {
  const expanded = host.toggleExpandLongToolOutput();
  const state = expanded ? "展开后续工具输出" : "折叠后续工具输出";
  host.appendFeedbackAndRedraw(S.s("长输出：") + DIM(state), !host.input.value);
}

export function handleCtrlD(host: StreamUIHost): void {
  if (host.input.value) {
    host.appendFeedbackAndRedraw(S.y("非空输入不会退出，草稿已保留"));
    return;
  }
  host.lastEmptyCtrlCAt = 0;
  if (host.inputCallback) void host.inputCallback("exit");
}

export function dispatchKey(host: StreamUIHost, seq: string): void {
  if (!host.running) return;
  if (host.fullscreen && (seq === "\x1bc" || seq === "\x1bC")) {
    host.fullscreen.copySelection();
    return;
  }
  if (
    host.fullscreen &&
    !host.overlay &&
    (seq === "\x1b[5~" || seq === "\x1b[6~" || seq === "\x1b[F" || seq === "\x1b[4~")
  ) {
    if (seq === "\x1b[5~") host.fullscreen.scrollPages(1);
    else if (seq === "\x1b[6~") host.fullscreen.scrollPages(-1);
    else host.fullscreen.scrollEnd();
    return;
  }
  if (seq === "\x1c") { host.handleSessionPickerToggle(); return; }
  if (seq === "\x1b") { if (host.overlay) host.dismissOverlay(); return; }
  if (seq === "\r" || seq === "\n") {
    if (host.overlay) host.handleOverlayEnter();
    else handleEnter(host);
    return;
  }
  if (seq === " ") { handleSpaceKey(host); return; }
  if (seq === "i" && (host.overlay?.kind === "turns" || host.focus === "scrollback")) {
    host.focusPromptFromScrollback("输入焦点");
    return;
  }
  if (seq === "\t") { handleTab(host); return; }
  if (seq === "\x1b[Z" || seq === "\x1b[1;2Z" || seq === "\x1b[9;2u" || seq === "\x1b[27;2;9~") {
    handleShiftTab(host);
    return;
  }
  if (seq === "\x03") {
    if (host.overlay) host.dismissOverlay();
    else handleCtrlC(host);
    return;
  }
  if (seq === "\x1b[A") {
    if (host.overlay) host.moveOverlaySelection(-1);
    else if (host.focus === "scrollback") host.navigateTurns(-1);
    else handleHistoryUp(host);
    return;
  }
  if (seq === "\x1b[B") {
    if (host.overlay) host.moveOverlaySelection(1);
    else if (host.focus === "scrollback") host.navigateTurns(1);
    else handleHistoryDown(host);
    return;
  }
  if (seq === "\x1b[5~") {
    if (host.overlay?.kind === "options") host.moveOverlaySelection(-5);
    else if (host.overlay?.kind === "turns") host.navigateViewportPage(-1);
    else host.navigateTurns(-1);
    return;
  }
  if (seq === "\x1b[6~") {
    if (host.overlay?.kind === "options") host.moveOverlaySelection(5);
    else if (host.overlay?.kind === "turns") host.navigateViewportPage(1);
    else host.navigateTurns(1);
    return;
  }
  if (seq === "\x1b[1;2A") { host.navigateTurns(-1); return; }
  if (seq === "\x1b[1;2B") { host.navigateTurns(1); return; }
  if (seq === "\x0f") { if (!host.overlay) handleCtrlO(host); return; }
  if (seq === "\x1b[D") { if (host.isFilterableOverlay()) { host.input.moveLeft(); host.syncCursor(); } return; }
  if (seq === "\x1b[C") { if (host.isFilterableOverlay()) { host.input.moveRight(); host.syncCursor(); } return; }
  if (seq === "\x1b[H" || seq === "\x1b[1~") { if (host.isFilterableOverlay()) { host.input.moveStart(); host.redrawInput(); } return; }
  if (seq === "\x1b[F" || seq === "\x1b[4~") { if (host.isFilterableOverlay()) { host.input.moveEnd(); host.redrawInput(); } return; }
  if (seq.length === 1 && seq >= " ") {
    if (!host.overlay || (host.overlay.kind === "options" && host.overlay.filterable)) {
      handleChar(host, seq);
    }
  }
}

export function queueFullscreenWheel(host: StreamUIHost, lineDelta: number): void {
  if (!host.fullscreen || lineDelta === 0) return;
  host.pendingWheelLines += lineDelta;
  if (host.wheelScrollTimer) return;
  host.wheelScrollTimer = setTimeout(() => {
    host.wheelScrollTimer = null;
    const pending = host.pendingWheelLines;
    host.pendingWheelLines = 0;
    host.fullscreen?.scrollLines(pending);
  }, 16);
  host.wheelScrollTimer.unref?.();
}

export function setupInput(host: StreamUIHost): void {
  if (typeof process.stdin.setRawMode === "function") process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");

  host.resizeHandler = () => {
    if (host.fullscreen) {
      const capabilities = host.terminalCapabilities();
      if (capabilities.columns < 80 || capabilities.rows < 24) {
        host.fullscreen.stop();
        host.fullscreen = null;
        process.stdout.write("终端尺寸低于 80×24，已切换到经典模式；扩大窗口后重新启动可恢复全屏界面。\n");
        host.printHeader();
        host.writeInputValue(!host.input.value);
        host.syncCursor();
        return;
      }
      host.fullscreen.resize(capabilities);
      return;
    }
    if (host.running && !host.agentBusy && !host.streamActive) host.redrawInput();
  };
  process.stdout.on("resize", host.resizeHandler);

  let partial = "";
  let mousePartial = "";
  let bracketedPaste = false;
  let pasteSawCarriageReturn = false;
  let vimState: VimModeState | null = isTuiVimEnabled() ? { ...createVimState(), mode: "INSERT" } : null;

  const syncHostInputFromVim = (next: VimModeState) => {
    if (host.input.value !== next.value) {
      host.input.clear();
      for (const c of next.value) {
        if (c === "\n") host.input.insertNewline();
        else host.input.insertChar(c);
      }
    }
    host.input.moveStart();
    for (let i = 0; i < next.cursor; i++) host.input.moveRight();
    host.redrawInput();
  };

  host.dataHandler = (chunk: string) => {
    if (!host.running) return;
    if (host.fullscreen) {
      const mouse = consumeMouseInput(mousePartial + chunk);
      mousePartial = mouse.pending;
      chunk = mouse.rest;
      if (host.overlay && mouse.lineDelta !== 0) {
        host.moveOverlaySelection(overlayWheelStep(mouse.lineDelta), false);
      } else {
        queueFullscreenWheel(host, mouse.lineDelta);
      }
      for (const event of coalesceMouseEvents(mouse.events)) {
        if (host.handleOverlayMouse(event)) continue;
        host.fullscreen.handleMouse(event);
      }
      if (!chunk) return;
    }
    if (chunk === "\x1c") { partial = ""; host.handleSessionPickerToggle(); return; }
    if (host.recoveryState?.status === "paused" && !host.input.value && !host.overlay && /^[rsec]$/i.test(chunk)) {
      const action = ({ r: "retry", s: "next", e: "edit", c: "cancel" } as const)[chunk.toLowerCase() as "r" | "s" | "e" | "c"];
      void host.inputCallback?.(`/recover ${action}`);
      return;
    }
    if (chunk === "\x1b") {
      partial = "";
      if (host.overlay) { host.dismissOverlay(); return; }
      if (vimState && host.focus === "prompt") {
        vimState = stepVimState({ ...vimState, value: host.input.value, cursor: host.input.cursorPos }, "\x1b");
        syncHostInputFromVim(vimState);
      }
      return;
    }

    const isPurePasteableChunk =
      !bracketedPaste &&
      !chunk.includes("\x1b") &&
      chunk.length > 1 &&
      Array.from(chunk).every((c) => c === "\r" || c === "\n" || isInsertableInputChar(c));
    if (isPurePasteableChunk) {
      const normalized = chunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      if (!process.stdin.isTTY && normalized.endsWith("\n")) {
        const line = normalized.replace(/\n+$/, "");
        if (!line.includes("\n") && (!host.overlay || host.isFilterableOverlay())) {
          if (line) insertBulkText(host, line);
          if (host.overlay) host.handleOverlayEnter();
          else handleEnter(host);
          return;
        }
      }
      if (!host.overlay || host.isFilterableOverlay()) {
        insertBulkText(host, normalized);
        return;
      }
    }

    host.inputBatchDepth += 1;
    try {
      for (const ch of chunk) {
        if (!partial && ch === "\x1b") { partial = ch; continue; }
        const seq = partial + ch;
        if (seq === "\x1b[200~") {
          partial = ""; bracketedPaste = true; pasteSawCarriageReturn = false;
        } else if (seq === "\x1b[201~") {
          partial = ""; bracketedPaste = false; pasteSawCarriageReturn = false; afterPasteCommit(host);
        } else if (seq === "\x1b[" || /^\x1b\[\d*(?:;\d*)?$/.test(seq)) {
          partial = seq;
        } else if (bracketedPaste) {
          partial = "";
          if (host.overlay && !host.isFilterableOverlay()) continue;
          if (seq === "\r") {
            if (host.isFilterableOverlay()) host.input.insertChar(" ");
            else host.input.insertNewline();
            pasteSawCarriageReturn = true;
          } else if (seq === "\n") {
            if (!pasteSawCarriageReturn) {
              if (host.isFilterableOverlay()) host.input.insertChar(" ");
              else host.input.insertNewline();
            }
            pasteSawCarriageReturn = false;
          } else if (isInsertableInputChar(ch)) {
            pasteSawCarriageReturn = false;
            host.input.insertChar(ch);
          }
        } else if (seq === "\r" || seq === "\n") {
          partial = ""; if (host.overlay) host.handleOverlayEnter(); else handleEnter(host);
        } else if (seq === " ") {
          partial = ""; handleSpaceKey(host);
        } else if (seq === "\t") {
          partial = ""; handleTab(host);
        } else if (seq === "\x1b[Z" || seq === "\x1b[1;2Z" || seq === "\x1b[9;2u" || seq === "\x1b[27;2;9~") {
          partial = ""; if (host.overlay) return; handleShiftTab(host);
        } else if (seq === "\x16") {
          partial = ""; void pasteFromClipboard(host);
        } else if (seq === "\x03") {
          partial = ""; if (host.overlay) { host.closeOverlay(undefined, true); return; } handleCtrlC(host);
        } else if (seq === "\x7f" || seq === "\x08") {
          partial = ""; if (host.overlay && !(host.overlay.kind === "options" && host.overlay.filterable)) continue; handleBackspace(host);
        } else if (seq === "\x01") {
          partial = ""; if (host.overlay) return; host.input.moveStart(); host.redrawInput();
        } else if (seq === "\x05") {
          partial = ""; if (host.overlay) return; if (!host.input.value && host.fullscreen?.toggleThinking()) return; host.input.moveEnd(); host.redrawInput();
        } else if (seq === "\x15") {
          partial = ""; if (host.overlay?.kind === "options" && host.overlay.filterable) return; if (host.overlay) return; host.input.deleteBeforeCursor(); resetDraftDisplaySourceIfEmpty(host); host.redrawInput();
        } else if (seq === "\x0b") {
          partial = ""; if (host.overlay) return; host.input.deleteAfterCursor(); resetDraftDisplaySourceIfEmpty(host); host.redrawInput();
        } else if (seq === "\x17") {
          partial = ""; if (host.overlay) return; host.input.deleteWordBeforeCursor(); resetDraftDisplaySourceIfEmpty(host); host.redrawInput();
        } else if (seq === "\x1a") {
          partial = ""; if (host.overlay) return; handleCtrlZ(host);
        } else if (seq === "\x0c") {
          partial = ""; host.repaintChrome({ clearScreen: true });
        } else if (seq === "\x04") {
          partial = ""; if (host.overlay) { host.closeOverlay(undefined, true); return; } handleCtrlD(host);
        } else if (seq === "\x1b[A") {
          partial = ""; if (host.overlay) host.moveOverlaySelection(-1); else if (host.focus === "scrollback") host.navigateTurns(-1); else handleHistoryUp(host);
        } else if (seq === "\x1b[B") {
          partial = ""; if (host.overlay) host.moveOverlaySelection(1); else if (host.focus === "scrollback") host.navigateTurns(1); else handleHistoryDown(host);
        } else if (seq === "\x1b[5~") {
          partial = ""; if (host.fullscreen && !host.overlay) host.fullscreen.scrollPages(1); else if (host.overlay?.kind === "options") host.moveOverlaySelection(-5); else if (host.overlay?.kind === "turns") host.navigateViewportPage(-1); else host.navigateTurns(-1);
        } else if (seq === "\x1b[6~") {
          partial = ""; if (host.fullscreen && !host.overlay) host.fullscreen.scrollPages(-1); else if (host.overlay?.kind === "options") host.moveOverlaySelection(5); else if (host.overlay?.kind === "turns") host.navigateViewportPage(1); else host.navigateTurns(1);
        } else if (seq === "\x1b[1;2A") {
          partial = ""; host.navigateTurns(-1);
        } else if (seq === "\x1b[1;2B") {
          partial = ""; host.navigateTurns(1);
        } else if (seq === "\x1b[1;3A" || seq === "\x1b[1;5A" || seq === "\x1b[5A") {
          partial = ""; if (host.overlay) host.moveOverlaySelection(-1); else { host.input.moveLineUp(); host.syncCursor(); }
        } else if (seq === "\x1b[1;3B" || seq === "\x1b[1;5B" || seq === "\x1b[5B") {
          partial = ""; if (host.overlay) host.moveOverlaySelection(1); else { host.input.moveLineDown(); host.syncCursor(); }
        } else if (seq === "\x1b[3~") {
          partial = ""; if (host.overlay && !host.isFilterableOverlay()) return; handleDelete(host);
        } else if (host.fullscreen && (seq === "\x1bc" || seq === "\x1bC")) {
          partial = ""; host.fullscreen.copySelection();
        } else if (seq === "\x1bd" || seq === "\x1b[3;5~" || seq === "\x1b[3;3~") {
          partial = ""; if (host.overlay && !host.isFilterableOverlay()) return; host.input.deleteWordAfterCursor(); resetDraftDisplaySourceIfEmpty(host); host.redrawInput();
        } else if (seq === "\x1bb" || seq === "\x1b[1;3D" || seq === "\x1b[1;5D" || seq === "\x1b[5D") {
          partial = ""; if (host.overlay && !host.isFilterableOverlay()) return; host.input.moveWordLeft(); host.syncCursor();
        } else if (seq === "\x1bf" || seq === "\x1b[1;3C" || seq === "\x1b[1;5C" || seq === "\x1b[5C") {
          partial = ""; if (host.overlay && !host.isFilterableOverlay()) return; host.input.moveWordRight(); host.syncCursor();
        } else if (seq === "\x1b[C") {
          partial = ""; if (host.overlay && !host.isFilterableOverlay()) return; host.input.moveRight(); host.syncCursor();
        } else if (seq === "\x1b[D") {
          partial = ""; if (host.overlay && !host.isFilterableOverlay()) return; host.input.moveLeft(); host.syncCursor();
        } else if (seq === "\x1b[H" || seq === "\x1b[1~") {
          partial = ""; if (host.overlay && !host.isFilterableOverlay()) return; host.input.moveStart(); host.redrawInput();
        } else if (seq === "\x1b[F" || seq === "\x1b[4~") {
          partial = "";
          if (host.fullscreen && !host.overlay && !host.input.value) { host.fullscreen.scrollEnd(); continue; }
          if (host.overlay && !host.isFilterableOverlay()) return;
          host.input.moveEnd(); host.redrawInput();
        } else if (seq === "\x0f") {
          partial = ""; if (host.overlay) return; handleCtrlO(host);
        } else if (seq === "\x0e") {
          partial = ""; if (host.overlay) return; host.input.insertNewline(); if (host.draftDisplaySource !== "pasted") host.draftDisplaySource = "typed"; host.redrawInput();
        } else if (seq === "\x12") {
          partial = ""; if (host.overlay) return; handleHistorySearch(host);
        } else if (seq === "\x1c") {
          partial = ""; host.handleSessionPickerToggle();
        } else if (seq === "i" && (host.overlay?.kind === "turns" || host.focus === "scrollback")) {
          partial = ""; host.focusPromptFromScrollback("输入焦点");
        } else if (isInsertableInputChar(ch)) {
          partial = "";
          if (host.overlay && !(host.overlay.kind === "options" && host.overlay.filterable)) continue;
          if (vimState && !host.overlay && host.focus === "prompt" && vimState.mode === "NORMAL") {
            vimState = stepVimState({ ...vimState, value: host.input.value, cursor: host.input.cursorPos }, ch);
            syncHostInputFromVim(vimState);
            continue;
          }
          handleChar(host, ch);
        } else {
          partial = "";
        }
      }
    } finally {
      host.inputBatchDepth = Math.max(0, host.inputBatchDepth - 1);
      if (host.inputBatchDepth === 0) {
        if (host.pendingInputRedraw) {
          host.pendingInputRedraw = false;
          host.pendingCursorSync = false;
          host.flushRedrawInput();
        } else if (host.pendingCursorSync) {
          host.pendingCursorSync = false;
          host.flushSyncCursor();
        }
      }
    }
  };
  process.stdin.on("data", host.dataHandler);
}
