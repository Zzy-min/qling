// ============================================================
// streaming-tui.ts - Claude Code 风格流式 Agent CLI
// ============================================================

import { resolveSlashUiPorts, type SlashUiPorts } from "../slash-ports.js";
import { InputBuffer } from "./input-buffer.js";
import type { OptionPickerSpec, SessionPickerItem } from "./overlay-panel.js";
import type { RecoveryState } from "../execution/types.js";
import { enterTuiQuietMode, leaveTuiQuietMode } from "../runtime/console-guard.js";
import type { JumpRestore } from "./actions.js";
import type { TuiFocus } from "./focus-model.js";
import { ScrollbackViewport } from "./scrollback-viewport.js";
import {
  FullscreenRenderer,
  resolveColorMode,
  resolveIconMode,
  resolveTuiMode,
  type FullscreenMouseEvent,
  type TuiMode,
} from "./fullscreen.js";
import { writeClipboardText } from "../runtime/clipboard.js";
import { fmtDur, overlayWheelStep } from "./input-layout.js";
import {
  BOLD,
  DIM,
  S,
  type AgentEvent,
  type DraftDisplaySource,
  type StreamUIHost,
  type TuiOverlayState,
} from "./tui-host.js";
import {
  acceptSlashCompletion,
  backToPrompt,
  clearInputIfSlashResidue,
  clearViewport,
  eraseContiguousChromeBlock,
  eraseSubmittedInputBlock,
  flushRedrawInput,
  flushSyncCursor,
  moveAfterInputFrame,
  moveSlashCompletionSelection,
  moveToInputContentStart,
  openSlashCommandPicker,
  printHeader,
  refilterSlashPicker,
  showPrompt,
  writeInputValue,
} from "./tui-input-frame.js";
import {
  armJumpRestore,
  closeOverlay,
  completeFilterableSelection,
  eraseOverlayBlock,
  focusPromptFromScrollback,
  handleOverlayEnter,
  handleOverlayMouse,
  handleSessionPickerToggle,
  isFilterableOverlay,
  moveOverlaySelection,
  navigateTurns,
  navigateViewportPage,
  openTurnBrowse,
  paintOverlay,
  requestPlanApproval,
  requestToolApproval,
  showOptionPicker,
  showSessionPicker,
  toggleSlashSection,
} from "./tui-overlay-manager.js";
import {
  afterPasteCommit,
  dispatchKey,
  handleBackspace,
  handleChar,
  handleCtrlC,
  handleCtrlD,
  handleCtrlO,
  handleCtrlZ,
  handleDelete,
  handleEnter,
  handleHistoryDown,
  handleHistorySearch,
  handleHistoryUp,
  handleShiftTab,
  handleSpaceKey,
  handleTab,
  insertBulkText,
  setupInput,
  submitSlashDraft,
} from "./tui-key-dispatcher.js";
import {
  appendAssistantDelta,
  appendFeedbackAndRedraw,
  appendFinal,
  appendNotice,
  appendOutput,
  appendRecoveryCard,
  appendSlashLine,
  appendThinking,
  appendToolStart,
  appendToolResult,
  appendUserInput,
  clearProgressLine,
  completeAssistantStream,
  ensureStreamMode,
  flushSlashMarkdown,
  foldStreamedThinking,
  printToolHeader,
  printToolOutput,
  replaySessionMessages,
  startProgress,
  stopProgress,
  writeMarkdownBlock,
} from "./tui-output-renderer.js";

export { overlayWheelStep, type AgentEvent };

export class StreamUI {
  private model: string;
  private tools: number;
  private chromeStatus: {
    tokens?: number;
    branch?: string | null;
    workspace?: string;
    ready?: boolean;
    permissionMode?: string;
    sessionMode?: string;
    memoryStatus?: string;
  } = {};
  private input = new InputBuffer();
  private running = false;
  private inputCallback: ((cmd: string) => Promise<void>) | null = null;
  private currentToolRunning = false;
  private dataHandler: ((chunk: string) => void) | null = null;
  private resizeHandler: (() => void) | null = null;
  private exitRestoreHandler: (() => void) | null = null;
  private termRestoreHandler: (() => void) | null = null;
  private wheelScrollTimer: NodeJS.Timeout | null = null;
  private pendingWheelLines = 0;
  private overlayScrollbar: import("./overlay-panel.js").OptionPickerPanelRender["scrollbar"] | null = null;
  private overlayScrollDragging = false;
  private statusLine: string | null = null;
  private statusLineEnabled = true;
  private progressTimer: NodeJS.Timeout | null = null;
  private progressStartedAt = 0;
  private progressLabel = "agent";
  private lastEmptyCtrlCAt = 0;
  private lastClearedDraft: string | null = null;
  private lastClearedDraftDisplaySource: DraftDisplaySource | null = null;
  private draftDisplaySource: DraftDisplaySource | null = null;
  private expandLongToolOutput = false;
  private lastInputContentLineCount = 1;
  private lastInputCursorLineIndex = 0;
  private lastInputHintLineCount = 0;
  private slashCompletionSelectedIndex = 0;
  private inputCursorAnchor: "current" | "bottom" = "current";
  private inputStartRow = 0;
  private promptLive = false;
  private streamActive = false;
  private agentBusy = false;
  private slashMdBuffer: string[] = [];
  private chromeContiguous = true;
  private readonly headerLineCount = 2;
  private recoveryState: RecoveryState | null = null;
  private readonly now: () => number;
  private readonly doubleCtrlCExitWindowMs = 2_000;
  private slashUi: SlashUiPorts | null = null;
  private readonly slashUiPromise: Promise<SlashUiPorts>;
  private fullscreen: FullscreenRenderer | null = null;
  private readonly requestedTuiMode: TuiMode;
  private overlay: TuiOverlayState = null;
  private slashOutputActive = false;
  private assistantStreamOpen = false;
  private assistantStreamText = "";
  private chainStartedAt = 0;
  private turnLog: Array<{ preview: string; fullText: string }> = [];
  private scrollbackViewport = new ScrollbackViewport({ maxTurns: 40 });
  private lastToolOutputBlob: string | null = null;
  private onRequestSessionList: (() => void | Promise<void>) | null = null;
  private onSessionPick: ((sessionId: string) => void | Promise<void>) | null = null;
  private onModeCycle: (() => void | Promise<void>) | null = null;
  private onInterrupt: (() => boolean | void) | null = null;
  private focus: TuiFocus = "prompt";
  private jumpRestore: JumpRestore | null = null;
  private turnSelected = 0;
  private inputBatchDepth = 0;
  private pendingInputRedraw = false;
  private pendingCursorSync = false;

  constructor(
    model = "deepseek-flash",
    tools = 0,
    options: { now?: () => number; slashUi?: SlashUiPorts; tuiMode?: TuiMode } = {},
  ) {
    this.model = model;
    this.tools = tools;
    this.now = options.now ?? (() => Date.now());
    this.requestedTuiMode =
      options.tuiMode ??
      (["auto", "fullscreen", "classic"].includes(String(process.env.QLING_TUI_MODE))
        ? (process.env.QLING_TUI_MODE as TuiMode)
        : "auto");
    const capabilities = this.terminalCapabilities();
    if (resolveTuiMode(this.requestedTuiMode, capabilities) === "fullscreen") {
      const writeFullscreen = process.stdout.write.bind(process.stdout);
      this.fullscreen = new FullscreenRenderer(
        {
          workspace: process.cwd(),
          model: this.model,
          ready: true,
          tokens: 0,
          branch: "-",
          sessionMode: "agent",
          permissionMode: "ask",
        },
        capabilities,
        {
          iconMode: resolveIconMode(process.env.QLING_TUI_ICONS),
          write: (value) => writeFullscreen(value),
          writeClipboard: (value) => writeClipboardText(value),
        },
      );
    }
    if (options.slashUi) {
      this.slashUi = options.slashUi;
      this.slashUiPromise = Promise.resolve(options.slashUi);
    } else {
      this.slashUiPromise = resolveSlashUiPorts().then((ports) => {
        this.slashUi = ports;
        return ports;
      });
    }
  }

  private asHost(): StreamUIHost { return this as unknown as StreamUIHost; }

  private terminalCapabilities() {
    return {
      stdinTTY: process.stdin.isTTY === true,
      stdoutTTY: process.stdout.isTTY === true,
      columns: Number(process.stdout.columns || 80),
      rows: Number(process.stdout.rows || 24),
      colorMode: resolveColorMode(),
    };
  }

  setSessionPickerHandlers(handlers: {
    onRequestSessionList: () => void | Promise<void>;
    onSessionPick: (sessionId: string) => void | Promise<void>;
  }): void {
    this.onRequestSessionList = handlers.onRequestSessionList;
    this.onSessionPick = handlers.onSessionPick;
  }
  setModeCycleHandler(handler: () => void | Promise<void>): void { this.onModeCycle = handler; }
  setInterruptHandler(handler: () => boolean | void): void { this.onInterrupt = handler; }

  applySessionChrome(patch: { sessionMode?: string; permissionMode?: string }): void {
    if (patch.sessionMode !== undefined) this.chromeStatus.sessionMode = patch.sessionMode;
    if (patch.permissionMode !== undefined) this.chromeStatus.permissionMode = patch.permissionMode;
    if (this.fullscreen) {
      this.fullscreen.updateChrome({
        model: this.model,
        workspace: this.chromeStatus.workspace ?? process.cwd(),
        tokens: this.chromeStatus.tokens ?? 0,
        branch: this.chromeStatus.branch ?? "-",
        ready: this.chromeStatus.ready ?? true,
        sessionMode: this.chromeStatus.sessionMode ?? "agent",
        permissionMode: this.chromeStatus.permissionMode ?? "ask",
      });
      this.redrawInput();
      return;
    }
    if (!this.running || this.streamActive || this.overlay) return;
    if (this.chromeContiguous && this.promptLive) {
      this.eraseContiguousChromeBlock();
      this.printHeader();
      this.printInputBar();
      this.syncCursor();
      return;
    }
    if (this.promptLive) this.redrawInput();
  }

  showSessionPicker(items: SessionPickerItem[]): void { showSessionPicker(this.asHost(), items); }
  openSessionPicker(): void {
    if (this.overlay) this.closeOverlay(undefined, true);
    void this.onRequestSessionList?.();
  }
  showOptionPicker(spec: OptionPickerSpec): void { showOptionPicker(this.asHost(), spec); }
  openOptionPicker(spec: OptionPickerSpec): void { this.showOptionPicker(spec); }
  requestToolApproval(request: {
    id: string;
    toolName: string;
    arguments: Record<string, unknown>;
    reason: string;
    timestamp: number;
  }) {
    return requestToolApproval(this.asHost(), request);
  }
  requestPlanApproval(options: { planPath?: string | null; planPreview?: string | null } = {}) {
    return requestPlanApproval(this.asHost(), options);
  }
  isOverlayOpen(): boolean { return this.overlay !== null; }
  getFocus(): TuiFocus { return this.focus; }
  dismissOverlay(hint?: string): void { this.closeOverlay(hint, true); }
  confirmOverlay(): void { this.handleOverlayEnter(); }
  moveOverlay(delta: number): void { this.moveOverlaySelection(delta); }
  openTurnBrowser(delta = 0): void { if (!this.input.value.trim()) this.openTurnBrowse(delta); }
  getOverlayKind(): "sessions" | "turns" | "options" | null { return this.overlay?.kind ?? null; }
  getOverlaySelectedIndex(): number { return this.overlay?.selected ?? -1; }
  getViewportSnapshot(width = 80, height = 10) { return this.scrollbackViewport.snapshot(width, height); }
  dispatchKey(seq: string): void { dispatchKey(this.asHost(), seq); }

  expandLastToolOutput(): boolean {
    if (!this.lastToolOutputBlob?.trim()) return false;
    this.expandLongToolOutput = true;
    this.moveAfterInputFrame();
    process.stdout.write("\n" + S.s("📄 重放最近工具输出（展开）") + "\n");
    this.printToolOutput(this.lastToolOutputBlob, "success");
    this.writeInputValue(true);
    this.syncCursor();
    return true;
  }

  start(): void {
    this.running = true;
    enterTuiQuietMode(
      this.fullscreen
        ? (level, text) => {
            if (!this.fullscreen) return;
            if (level === "error") this.fullscreen.appendError(text);
            else this.fullscreen.appendNotice(text);
          }
        : undefined,
    );
    void this.slashUiPromise;
    try {
      if (this.fullscreen) {
        this.fullscreen.start();
        this.exitRestoreHandler = () => this.fullscreen?.stop();
        this.termRestoreHandler = () => {
          this.stop();
          process.exitCode = 143;
        };
        process.once("exit", this.exitRestoreHandler);
        process.once("SIGTERM", this.termRestoreHandler);
        this.fullscreen.setInput("", "输入任务，/help 查看命令", 0);
        this.promptLive = true;
        this.streamActive = false;
      } else {
        this.printHeader();
        this.printInputBar();
      }
      setupInput(this.asHost());
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  stop(): void {
    this.running = false;
    this.stopProgress();
    if (this.wheelScrollTimer) {
      clearTimeout(this.wheelScrollTimer);
      this.wheelScrollTimer = null;
      this.pendingWheelLines = 0;
    }
    this.fullscreen?.stop();
    leaveTuiQuietMode();
    if (this.dataHandler) { process.stdin.off("data", this.dataHandler); this.dataHandler = null; }
    if (this.resizeHandler) { process.stdout.off("resize", this.resizeHandler); this.resizeHandler = null; }
    if (this.exitRestoreHandler) { process.off("exit", this.exitRestoreHandler); this.exitRestoreHandler = null; }
    if (this.termRestoreHandler) { process.off("SIGTERM", this.termRestoreHandler); this.termRestoreHandler = null; }
    if (typeof process.stdin.setRawMode === "function") process.stdin.setRawMode(false);
    process.stdin.pause();
    if (!this.fullscreen) process.stdout.write("\n");
  }

  onInput(cb: (cmd: string) => Promise<void>): void { this.inputCallback = cb; }
  setAgentBusy(busy: boolean): void {
    this.agentBusy = Boolean(busy);
    if (this.fullscreen) {
      this.fullscreen.updateChrome({ ready: !this.agentBusy });
      this.fullscreen.setInput(this.input.value, "输入任务，/help 查看命令", this.input.cursorPos);
    }
    if (this.agentBusy) this.streamActive = true;
  }
  isAgentBusy(): boolean { return this.agentBusy; }
  setStatusLine(line: string | null): void { this.statusLine = line; }
  setStatusLineEnabled(enabled: boolean): void { this.statusLineEnabled = enabled; }
  setChromeStatus(status: {
    tokens?: number;
    branch?: string | null;
    workspace?: string;
    ready?: boolean;
    permissionMode?: string;
    sessionMode?: string;
    memoryStatus?: string;
  }): void {
    this.chromeStatus = { ...this.chromeStatus, ...status };
    this.fullscreen?.updateChrome({
      tokens: this.chromeStatus.tokens ?? 0,
      branch: this.chromeStatus.branch ?? "-",
      workspace: this.chromeStatus.workspace ?? process.cwd(),
      ready: this.chromeStatus.ready ?? true,
      model: this.model,
      sessionMode: this.chromeStatus.sessionMode ?? "agent",
      permissionMode: this.chromeStatus.permissionMode ?? "ask",
    });
  }
  setModel(model: string): void {
    const next = String(model ?? "").trim();
    if (next) {
      this.model = next;
      this.fullscreen?.updateChrome({ model: next });
    }
  }
  setRecoveryState(state: RecoveryState | null): void {
    this.recoveryState = state ? { ...state } : null;
    if (state?.status === "paused") appendRecoveryCard(this.asHost(), state);
  }
  setInputDraft(draft: string): void {
    this.input.clear();
    for (const ch of draft) ch === "\n" ? this.input.insertNewline() : this.input.insertChar(ch);
    this.draftDisplaySource = draft.includes("\n") ? "typed" : null;
    this.redrawInput();
  }
  getInputDraft(): string { return this.input.value; }
  isExpandLongToolOutput(): boolean { return this.expandLongToolOutput; }
  setExpandLongToolOutput(expanded: boolean): void {
    this.expandLongToolOutput = Boolean(expanded);
    this.fullscreen?.setExpandToolOutput(this.expandLongToolOutput);
  }
  toggleExpandLongToolOutput(): boolean {
    this.expandLongToolOutput = !this.expandLongToolOutput;
    this.fullscreen?.setExpandToolOutput(this.expandLongToolOutput);
    return this.expandLongToolOutput;
  }
  setHistory(entries: string[]): void { this.input.setHistory(entries); }
  startProgress(label = "agent", intervalMs = 80): void { startProgress(this.asHost(), label, intervalMs); }
  stopProgress(): void { stopProgress(this.asHost()); }
  openSlashCommandPicker(): void { openSlashCommandPicker(this.asHost()); }
  showPrompt(): void { showPrompt(this.asHost()); }
  clearInputIfSlashResidue(): void { clearInputIfSlashResidue(this.asHost()); }
  getExpandLongToolOutput(): boolean { return this.expandLongToolOutput; }

  repaintChrome(options: { clearScreen?: boolean } = {}): void {
    if (!this.running) return;
    this.streamActive = false;
    if (this.fullscreen) {
      if (this.overlay) {
        this.overlay = null;
        this.jumpRestore = null;
        this.focus = "prompt";
        this.fullscreen.setOverlay(null);
      }
      this.fullscreen.updateChrome({
        model: this.model,
        workspace: this.chromeStatus.workspace ?? process.cwd(),
        tokens: this.chromeStatus.tokens ?? 0,
        branch: this.chromeStatus.branch ?? "-",
        ready: this.chromeStatus.ready ?? true,
        sessionMode: this.chromeStatus.sessionMode ?? "agent",
        permissionMode: this.chromeStatus.permissionMode ?? "ask",
      });
      this.fullscreen.setInput(this.input.value, "输入任务，/help 查看命令", this.input.cursorPos);
      this.promptLive = true;
      this.chromeContiguous = false;
      return;
    }
    if (this.overlay) {
      this.overlay = null;
      this.jumpRestore = null;
      this.focus = "prompt";
    }
    if (options.clearScreen !== false) clearViewport();
    this.chromeContiguous = true;
    this.printHeader();
    this.printInputBar();
    this.syncCursor();
  }

  clearConversationView(): void {
    if (!this.running) return;
    if (this.progressTimer) { clearInterval(this.progressTimer); this.progressTimer = null; }
    this.progressLabel = "";
    this.progressStartedAt = 0;
    this.streamActive = false;
    this.slashOutputActive = false;
    this.slashMdBuffer = [];
    this.assistantStreamOpen = false;
    this.assistantStreamText = "";
    this.currentToolRunning = false;
    this.turnLog = [];
    this.scrollbackViewport = new ScrollbackViewport({ maxTurns: 40 });
    this.lastToolOutputBlob = null;
    this.input.clear();
    this.draftDisplaySource = null;
    this.slashCompletionSelectedIndex = 0;
    this.overlay = null;
    this.jumpRestore = null;
    this.focus = "prompt";
    if (this.fullscreen) {
      this.fullscreen.clearConversationView();
      this.promptLive = true;
      return;
    }
    this.repaintChrome({ clearScreen: true });
  }

  appendToolStart(tool: string, command: string, callId?: string): void { appendToolStart(this.asHost(), tool, command, callId); }
  appendToolSuccess(tool: string, command: string, output: string, durationMs: number, callId?: string): void {
    appendToolResult(this.asHost(), "success", tool, command, output, durationMs, callId);
  }
  appendToolError(tool: string, command: string, error: string, durationMs: number, callId?: string): void {
    appendToolResult(this.asHost(), "error", tool, command, error, durationMs, callId);
  }
  appendThinking(text: string): void { appendThinking(this.asHost(), text); }
  foldStreamedThinking(text: string): void { foldStreamedThinking(this.asHost(), text); }
  appendAssistantDelta(delta: string): void { appendAssistantDelta(this.asHost(), delta); }
  completeAssistantStream(finalText?: string): boolean { return completeAssistantStream(this.asHost(), finalText); }
  cancelAssistantStream(): void {
    if (this.assistantStreamOpen && !this.fullscreen) process.stdout.write("\n");
    this.assistantStreamOpen = false;
    this.assistantStreamText = "";
  }
  appendCogitated(durationMs: number): void {
    if (this.fullscreen) { this.fullscreen.finishThinking(durationMs); return; }
    this.ensureStreamMode();
    this.clearProgressLine();
    process.stdout.write("\n" + DIM("◆ Cogitated for " + fmtDur(durationMs)));
  }
  appendValidation(status: "pass" | "fail" | "warn", text: string): void {
    if (this.fullscreen) {
      if (status === "fail") this.fullscreen.appendError(text);
      else this.fullscreen.appendNotice(`${status === "pass" ? "● pass" : "● warn"}  ${text}`);
      return;
    }
    const icon = status === "pass" ? S.g("●") : status === "fail" ? S.r("●") : S.y("●");
    const label = status === "pass" ? S.g("pass") : status === "fail" ? S.r("fail") : S.y("warn");
    this.appendFeedbackAndRedraw(icon + " " + label + "  " + S.d(text), !this.input.value);
  }
  appendOutput(text: string): void { appendOutput(this.asHost(), text); }
  appendSlashLine(text = ""): void { appendSlashLine(this.asHost(), text); }
  appendNotice(text: string): void { appendNotice(this.asHost(), text); }
  appendUserInput(text: string): void { appendUserInput(this.asHost(), text); }
  replaySessionMessages(
    messages: Array<{
      role?: string;
      content?: unknown;
      tool_calls?: Array<{ function?: { name?: string } }>;
      synthetic_reason?: string;
    }>,
    options: { maxMessages?: number; label?: string; statusLine?: string; drawInput?: boolean } = {},
  ): void {
    replaySessionMessages(this.asHost(), messages, options);
  }
  appendFinal(text: string): void { appendFinal(this.asHost(), text); }
  appendError(text: string): void {
    if (this.fullscreen) { this.fullscreen.appendError(text); return; }
    this.appendFeedbackAndRedraw(S.r("● error") + "  " + S.r(text), !this.input.value);
  }
  appendState(from: string, to: string): void {
    if (this.fullscreen) {
      if (to === "thinking" || to === "running") this.fullscreen.appendNotice(`◯ 正在执行…  ${from} → ${to}`);
      return;
    }
    this.ensureStreamMode();
    this.clearProgressLine();
    process.stdout.write("\n" + DIM("[state] ") + S.y(from) + " " + DIM("→") + " " + S.g(to) + "\n");
  }
  appendDone(durationMs: number): void {
    if (this.fullscreen) { this.fullscreen.appendNotice(`☑ 任务完成  ${fmtDur(durationMs)}`); return; }
    this.ensureStreamMode();
    this.clearProgressLine();
    process.stdout.write("\n" + S.g(BOLD("☑ 任务完成")) + "  " + S.p(fmtDur(durationMs)) + "\n");
  }
  appendRepair(reason: string, action: string, retryCount: number): void {
    if (this.fullscreen) {
      this.fullscreen.appendNotice(`◆ 恢复 #${retryCount} · ${reason} → ${action}`);
      return;
    }
    this.ensureStreamMode();
    this.clearProgressLine();
    process.stdout.write("\n" + S.y("[repair]"));
    process.stdout.write("\n  " + S.d("原因:") + " " + S.r(reason));
    process.stdout.write("\n  " + S.d("动作:") + " " + S.b(action));
    process.stdout.write("\n  " + S.d("retry:") + " " + S.y(String(retryCount)) + "\n");
  }

  // --- Internal controller forwarders (keep prototype hookable) ---
  private shouldSuppressInputChrome(): boolean { return this.agentBusy && !this.overlay; }
  private eraseContiguousChromeBlock(): void { eraseContiguousChromeBlock(this.asHost()); }
  private printHeader(): void { printHeader(this.asHost()); }
  private printPromptHint(): void {}
  private printInputBar(): void { this.printPromptHint(); this.writeInputValue(true); this.syncCursor(); this.promptLive = true; this.streamActive = false; }
  private backToPrompt(): void { backToPrompt(this.asHost()); }
  private eraseSubmittedInputBlock(): void { eraseSubmittedInputBlock(this.asHost()); }
  private clearInputChromeForOverlay(): void {
    if (this.promptLive) this.backToPrompt();
    else if (this.lastInputContentLineCount + this.lastInputHintLineCount > 0) this.eraseSubmittedInputBlock();
  }
  private redrawInput(): void {
    if (this.inputBatchDepth > 0) { this.pendingInputRedraw = true; return; }
    this.flushRedrawInput();
  }
  private flushRedrawInput(): void { flushRedrawInput(this.asHost()); }
  private syncCursor(): void {
    if (this.inputBatchDepth > 0) { this.pendingCursorSync = true; return; }
    this.flushSyncCursor();
  }
  private flushSyncCursor(): void { flushSyncCursor(this.asHost()); }
  private moveToInputContentStart(): void { moveToInputContentStart(this.asHost()); }
  private moveAfterInputFrame(): void { moveAfterInputFrame(this.asHost()); }
  private writeInputValue(usePlaceholder = false): void { writeInputValue(this.asHost(), usePlaceholder); }
  private refilterSlashPicker(): void { refilterSlashPicker(this.asHost()); }
  private acceptSlashCompletion(): boolean { return acceptSlashCompletion(this.asHost()); }
  private moveSlashCompletionSelection(delta: number): boolean { return moveSlashCompletionSelection(this.asHost(), delta); }
  private isFilterableOverlay(): boolean { return isFilterableOverlay(this.asHost()); }
  private armJumpRestore(): void { armJumpRestore(this.asHost()); }
  private handleSessionPickerToggle(): void { handleSessionPickerToggle(this.asHost()); }
  private moveOverlaySelection(delta: number, wrap = true): void { moveOverlaySelection(this.asHost(), delta, wrap); }
  private completeFilterableSelection(): void { completeFilterableSelection(this.asHost()); }
  private toggleSlashSection(label: string): void { toggleSlashSection(this.asHost(), label); }
  private handleOverlayMouse(event: FullscreenMouseEvent): boolean { return handleOverlayMouse(this.asHost(), event); }
  private handleOverlayEnter(): void { handleOverlayEnter(this.asHost(), (cmd) => submitSlashDraft(this.asHost(), cmd)); }
  private navigateTurns(delta: number): void { navigateTurns(this.asHost(), delta); }
  private navigateViewportPage(delta: number): void { navigateViewportPage(this.asHost(), delta); }
  private openTurnBrowse(delta = 0): void { openTurnBrowse(this.asHost(), delta); }
  private focusPromptFromScrollback(hint = "输入焦点"): void { focusPromptFromScrollback(this.asHost(), hint); }
  private eraseOverlayBlock(): void { eraseOverlayBlock(this.asHost()); }
  private paintOverlay(replace = false): void { paintOverlay(this.asHost(), replace); }
  private closeOverlay(hint?: string, restoreJump = true): void { closeOverlay(this.asHost(), hint, restoreJump); }
  private clearProgressLine(): void { clearProgressLine(this.asHost()); }
  private appendFeedbackAndRedraw(message: string, usePlaceholder = false): void { appendFeedbackAndRedraw(this.asHost(), message, usePlaceholder); }
  private ensureStreamMode(): void { ensureStreamMode(this.asHost()); }
  private printToolHeader(tool: string, command: string, status: "running" | "success" | "error", durationMs = 0): void {
    printToolHeader(tool, command, status, durationMs);
  }
  private printToolOutput(output: string, _status: "success" | "error", tool = "", command = ""): void {
    printToolOutput(this.asHost(), output, _status, tool, command);
  }
  private writeMarkdownBlock(text: string, options: { roleHeader?: boolean; dimEmpty?: boolean } = {}): void {
    writeMarkdownBlock(text, options);
  }
  private flushSlashMarkdown(): void { flushSlashMarkdown(this.asHost()); }
  private setupInput(): void { setupInput(this.asHost()); }
  private handleEnter(): void { handleEnter(this.asHost()); }
  private afterPasteCommit(): void { afterPasteCommit(this.asHost()); }
  private insertBulkText(text: string): void { insertBulkText(this.asHost(), text); }
  private handleTab(): void { handleTab(this.asHost()); }
  private handleShiftTab(): void { handleShiftTab(this.asHost()); }
  private handleCtrlC(): void { handleCtrlC(this.asHost()); }
  private handleCtrlZ(): void { handleCtrlZ(this.asHost()); }
  private handleCtrlA(): void { this.input.moveStart(); this.redrawInput(); }
  private handleCtrlE(): void { if (!this.input.value && this.fullscreen?.toggleThinking()) return; this.input.moveEnd(); this.redrawInput(); }
  private handleBackspace(): void { handleBackspace(this.asHost()); }
  private handleCtrlU(): void { if (this.overlay?.kind === "options" && this.overlay.filterable) return; this.input.deleteBeforeCursor(); if (!this.input.value) this.draftDisplaySource = null; this.redrawInput(); }
  private handleCtrlK(): void { this.input.deleteAfterCursor(); if (!this.input.value) this.draftDisplaySource = null; this.redrawInput(); }
  private handleCtrlW(): void { this.input.deleteWordBeforeCursor(); if (!this.input.value) this.draftDisplaySource = null; this.redrawInput(); }
  private handleAltD(): void { this.input.deleteWordAfterCursor(); if (!this.input.value) this.draftDisplaySource = null; this.redrawInput(); }
  private handleDelete(): void { handleDelete(this.asHost()); }
  private handleCtrlL(): void { this.repaintChrome({ clearScreen: true }); }
  private handleCtrlO(): void { handleCtrlO(this.asHost()); }
  private handleCtrlD(): void { handleCtrlD(this.asHost()); }
  private handleHistoryUp(): void { handleHistoryUp(this.asHost()); }
  private handleHistoryDown(): void { handleHistoryDown(this.asHost()); }
  private handleHistorySearch(): void { handleHistorySearch(this.asHost()); }
  private handleLeft(): void { this.input.moveLeft(); this.syncCursor(); }
  private handleRight(): void { this.input.moveRight(); this.syncCursor(); }
  private handleWordLeft(): void { this.input.moveWordLeft(); this.syncCursor(); }
  private handleWordRight(): void { this.input.moveWordRight(); this.syncCursor(); }
  private handleLineUp(): void { this.input.moveLineUp(); this.syncCursor(); }
  private handleLineDown(): void { this.input.moveLineDown(); this.syncCursor(); }
  private handleHome(): void { this.input.moveStart(); this.redrawInput(); }
  private handleEnd(): void { this.input.moveEnd(); this.redrawInput(); }
  private handleSpaceKey(): void { handleSpaceKey(this.asHost()); }
  private handleChar(ch: string): void { handleChar(this.asHost(), ch); }
  private handleNewline(): void { this.input.insertNewline(); if (this.draftDisplaySource !== "pasted") this.draftDisplaySource = "typed"; this.redrawInput(); }
}
