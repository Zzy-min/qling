// ============================================================
// TUI 共享宿主契约与 ANSI 样式常量（presentation 层）
// ============================================================

import type { SlashUiPorts } from "../slash-ports.js";
import type { InputBuffer } from "./input-buffer.js";
import type {
  OptionPickerItem,
  OptionPickerPanelRender,
  OptionPickerSpec,
  SessionPickerItem,
  TurnBrowseItem,
} from "./overlay-panel.js";
import type { RecoveryState } from "../execution/types.js";
import { boldAnsi, dimAnsi, paint } from "./theme.js";
import type { JumpRestore } from "./actions.js";
import type { TuiFocus } from "./focus-model.js";
import type { ScrollbackViewport } from "./scrollback-viewport.js";
import type { FullscreenMouseEvent, FullscreenRenderer, TuiMode } from "./fullscreen.js";

export const DIM = dimAnsi;
export const BOLD = boldAnsi;
export const S = {
  p: paint.primary,
  s: paint.secondary,
  d: paint.dim,
  b: paint.bright,
  g: paint.success,
  r: paint.error,
  y: paint.warn,
  m: paint.magenta,
};

export type AgentEvent =
  | { type: "tool_start"; tool: string; command: string }
  | { type: "tool_success"; tool: string; command: string; output: string; durationMs: number }
  | { type: "tool_error"; tool: string; command: string; error: string; durationMs: number }
  | { type: "thinking"; text: string }
  | { type: "cogitated"; durationMs: number }
  | { type: "validation"; status: "pass" | "fail" | "warn"; text: string }
  | { type: "repair"; reason: string; action: string; retryCount: number }
  | { type: "final"; text: string }
  | { type: "error"; text: string }
  | { type: "state"; from: string; to: string }
  | { type: "done"; durationMs: number };

export type DraftDisplaySource = "typed" | "pasted";

export type TuiOverlayState =
  | null
  | {
      kind: "sessions";
      items: SessionPickerItem[];
      selected: number;
      rowMap: Array<number | null>;
      hovered: number | null;
      lineCount: number;
      blockLines: number;
    }
  | {
      kind: "turns";
      items: TurnBrowseItem[];
      selected: number;
      lineCount: number;
      blockLines: number;
    }
  | {
      kind: "options";
      title: string;
      items: OptionPickerItem[];
      allItems?: OptionPickerItem[];
      filterable?: boolean;
      selected: number;
      footerHint?: string;
      onPick: (item: OptionPickerItem) => void | Promise<void>;
      onDismiss?: () => void;
      shortcuts?: Record<string, string>;
      collapsedSections: Set<string>;
      rowMap: Array<number | null>;
      hovered: number | null;
      lineCount: number;
      blockLines: number;
    };

export interface StreamUIHost {
  model: string;
  tools: number;
  chromeStatus: {
    tokens?: number;
    branch?: string | null;
    workspace?: string;
    ready?: boolean;
    permissionMode?: string;
    sessionMode?: string;
    memoryStatus?: string;
  };
  input: InputBuffer;
  running: boolean;
  inputCallback: ((cmd: string) => Promise<void>) | null;
  currentToolRunning: boolean;
  dataHandler: ((chunk: string) => void) | null;
  resizeHandler: (() => void) | null;
  exitRestoreHandler: (() => void) | null;
  termRestoreHandler: (() => void) | null;
  wheelScrollTimer: NodeJS.Timeout | null;
  pendingWheelLines: number;
  overlayScrollbar: OptionPickerPanelRender["scrollbar"] | null;
  overlayScrollDragging: boolean;
  statusLine: string | null;
  statusLineEnabled: boolean;
  progressTimer: NodeJS.Timeout | null;
  progressStartedAt: number;
  progressLabel: string;
  lastEmptyCtrlCAt: number;
  lastClearedDraft: string | null;
  lastClearedDraftDisplaySource: DraftDisplaySource | null;
  draftDisplaySource: DraftDisplaySource | null;
  expandLongToolOutput: boolean;
  lastInputContentLineCount: number;
  lastInputCursorLineIndex: number;
  lastInputHintLineCount: number;
  slashCompletionSelectedIndex: number;
  inputCursorAnchor: "current" | "bottom";
  inputStartRow: number;
  promptLive: boolean;
  streamActive: boolean;
  agentBusy: boolean;
  slashMdBuffer: string[];
  chromeContiguous: boolean;
  readonly headerLineCount: number;
  recoveryState: RecoveryState | null;
  readonly now: () => number;
  readonly doubleCtrlCExitWindowMs: number;
  slashUi: SlashUiPorts | null;
  readonly slashUiPromise: Promise<SlashUiPorts>;
  fullscreen: FullscreenRenderer | null;
  readonly requestedTuiMode: TuiMode;
  overlay: TuiOverlayState;
  slashOutputActive: boolean;
  assistantStreamOpen: boolean;
  assistantStreamText: string;
  chainStartedAt: number;
  turnLog: Array<{ preview: string; fullText: string }>;
  scrollbackViewport: ScrollbackViewport;
  lastToolOutputBlob: string | null;
  onRequestSessionList: (() => void | Promise<void>) | null;
  onSessionPick: ((sessionId: string) => void | Promise<void>) | null;
  onModeCycle: (() => void | Promise<void>) | null;
  onInterrupt: (() => boolean | void) | null;
  focus: TuiFocus;
  jumpRestore: JumpRestore | null;
  turnSelected: number;
  inputBatchDepth: number;
  pendingInputRedraw: boolean;
  pendingCursorSync: boolean;

  terminalCapabilities(): {
    stdinTTY: boolean;
    stdoutTTY: boolean;
    columns: number;
    rows: number;
    colorMode: ReturnType<typeof import("./fullscreen.js").resolveColorMode>;
  };
  shouldSuppressInputChrome(): boolean;
  printHeader(): void;
  printPromptHint(): void;
  printInputBar(): void;
  backToPrompt(): void;
  eraseSubmittedInputBlock(): void;
  clearInputChromeForOverlay(): void;
  redrawInput(): void;
  flushRedrawInput(): void;
  syncCursor(): void;
  flushSyncCursor(): void;
  writeInputValue(usePlaceholder?: boolean): void;
  moveToInputContentStart(): void;
  moveAfterInputFrame(): void;
  ensureStreamMode(): void;
  appendFeedbackAndRedraw(message: string, usePlaceholder?: boolean): void;
  openSlashCommandPicker(): void;
  refilterSlashPicker(): void;
  acceptSlashCompletion(): boolean;
  moveSlashCompletionSelection(delta: number): boolean;
  showOptionPicker(spec: OptionPickerSpec): void;
  openSessionPicker(): void;
  dismissOverlay(hint?: string): void;
  closeOverlay(hint?: string, restoreJump?: boolean): void;
  paintOverlay(replace?: boolean): void;
  eraseOverlayBlock(): void;
  isFilterableOverlay(): boolean;
  armJumpRestore(): void;
  moveOverlaySelection(delta: number, wrap?: boolean): void;
  completeFilterableSelection(): void;
  toggleSlashSection(label: string): void;
  handleOverlayMouse(event: FullscreenMouseEvent): boolean;
  handleOverlayEnter(): void;
  handleSessionPickerToggle(): void;
  navigateTurns(delta: number): void;
  navigateViewportPage(delta: number): void;
  openTurnBrowse(delta?: number): void;
  focusPromptFromScrollback(hint?: string): void;
  startProgress(label?: string, intervalMs?: number): void;
  stopProgress(): void;
  clearProgressLine(): void;
  stop(): void;
  repaintChrome(options?: { clearScreen?: boolean }): void;
  toggleExpandLongToolOutput(): boolean;
  printToolHeader(tool: string, command: string, status: "running" | "success" | "error", durationMs?: number): void;
  printToolOutput(output: string, _status: "success" | "error", tool?: string, command?: string): void;
  writeMarkdownBlock(text: string, options?: { roleHeader?: boolean; dimEmpty?: boolean }): void;
  flushSlashMarkdown(): void;
  appendThinking(text: string): void;
  appendFinal(text: string): void;
  cancelAssistantStream(): void;
}

export function sanitizeStreamingText(text: string): string {
  return String(text ?? "")
    .replace(/\x1b/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0d\x0e-\x1f\x7f]/g, "");
}
