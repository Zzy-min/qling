// ============================================================
// TUI 浮层与审批管理器：SessionPicker / OptionPicker / TurnBrowse / 鼠标命中
// ============================================================

import {
  formatScrollbackViewportPanel,
  paintOptionPickerPanel,
  paintScrollbackViewportPanel,
  paintSessionPickerPanel,
  renderOptionPickerPanel,
  renderSessionPickerPanel,
  type OptionPickerItem,
  type OptionPickerPanelRender,
  type OptionPickerSpec,
  type SessionPickerItem,
  type TurnBrowseItem,
} from "./overlay-panel.js";
import { sortSessionFleet } from "./session-fleet.js";
import { truncateVisible } from "./shell.js";
import { captureJumpRestore } from "./actions.js";
import type { FullscreenMouseEvent } from "./fullscreen.js";
import { DIM, S, type StreamUIHost } from "./tui-host.js";

export function showSessionPicker(host: StreamUIHost, items: SessionPickerItem[]): void {
  host.streamActive = false;
  if (host.overlay) {
    host.closeOverlay(undefined, true);
  }
  const mapped = sortSessionFleet(items).map((row) => ({
    sessionId: row.sessionId,
    name: row.name,
    updatedAt: row.updatedAt,
    turnCount: row.turnCount,
    messageCount: row.messageCount,
    sessionTokens: row.sessionTokens,
    workspaceDir: row.workspaceDir,
    active: row.active,
  }));
  host.armJumpRestore();
  host.focus = "scrollback";
  host.overlay = {
    kind: "sessions",
    items: mapped,
    selected: Math.max(0, mapped.findIndex((i) => i.active)),
    rowMap: [],
    hovered: null,
    lineCount: 0,
    blockLines: 0,
  };
  if (host.overlay.selected < 0) host.overlay.selected = 0;
  host.paintOverlay(false);
}

export function showOptionPicker(host: StreamUIHost, spec: OptionPickerSpec): void {
  if (!host.running) return;
  const items = [...(spec.items ?? [])];
  if (items.length === 0) return;

  host.stopProgress();
  host.streamActive = false;
  if (host.overlay) {
    host.closeOverlay(undefined, true);
  }

  let selected = items.findIndex((i) => !i.disabled && !i.section);
  if (selected < 0) selected = 0;
  if (spec.selectedId) {
    const byId = items.findIndex((i) => i.id === spec.selectedId);
    if (byId >= 0) selected = byId;
  } else {
    const byActive = items.findIndex((i) => i.active);
    if (byActive >= 0) selected = byActive;
  }

  host.armJumpRestore();
  host.focus = spec.filterable ? "prompt" : "scrollback";
  const filterable = Boolean(spec.filterable);
  host.overlay = {
    kind: "options",
    title: spec.title || "选择",
    items,
    allItems: filterable ? [...items] : undefined,
    filterable,
    selected,
    footerHint: spec.footerHint,
    onPick: spec.onPick,
    onDismiss: spec.onDismiss,
    shortcuts: spec.shortcuts,
    collapsedSections: new Set(spec.defaultCollapsed ?? []),
    rowMap: [],
    hovered: null,
    lineCount: 0,
    blockLines: 0,
  };
  if (filterable && (host.input.value.trim() || host.overlay.collapsedSections.size > 0)) {
    host.refilterSlashPicker();
  } else {
    host.paintOverlay(false);
  }
}

export function requestToolApproval(
  host: StreamUIHost,
  request: {
    id: string;
    toolName: string;
    arguments: Record<string, unknown>;
    reason: string;
    timestamp: number;
  },
): Promise<{ requestId: string; decision: "allow" | "deny"; timestamp: number }> {
  const argsPreview = truncateVisible(JSON.stringify(request.arguments ?? {}).replace(/\s+/g, " "), 72);
  return new Promise((resolve) => {
    let settled = false;
    const settle = (decision: "allow" | "deny") => {
      if (settled) return;
      settled = true;
      resolve({ requestId: request.id, decision, timestamp: Date.now() });
    };
    if (!host.running) {
      settle("deny");
      return;
    }
    host.showOptionPicker({
      title: `审批 · ${request.toolName}`,
      selectedId: "allow_once",
      footerHint: "↑/↓ 选择 · Enter 确认 · Esc 取消",
      items: [
        { id: "allow_once", label: "允许一次", description: request.reason || "执行本次工具调用" },
        { id: "allow_always", label: "本会话始终允许", description: `记住 ${request.toolName}，本会话不再询问` },
        { id: "deny", label: "拒绝", description: argsPreview ? `args: ${argsPreview}` : "阻止本次工具调用" },
      ],
      onPick: async (item) => {
        if (item.id === "allow_always") {
          try {
            const { getPermissionGrantStore } = await import("../guard/permission-grants.js");
            getPermissionGrantStore().remember(request.toolName, { reason: "tui allow_always" });
          } catch {
            // grant 失败不阻断 allow
          }
          settle("allow");
          return;
        }
        settle(item.id === "allow_once" ? "allow" : "deny");
      },
      onDismiss: () => settle("deny"),
    });
  });
}

export function requestPlanApproval(
  host: StreamUIHost,
  options: { planPath?: string | null; planPreview?: string | null } = {},
): Promise<"approve" | "revise" | "quit"> {
  const pathHint = options.planPath ? truncateVisible(options.planPath, 64) : "(no plan file)";
  const preview = truncateVisible(
    String(options.planPreview ?? "")
      .split("\n")
      .filter((l) => l.trim())
      .slice(0, 2)
      .join(" · ") || "确认后将退出 plan 并开始实施",
    72,
  );
  return new Promise((resolve) => {
    let settled = false;
    const settle = (v: "approve" | "revise" | "quit") => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    if (!host.running) {
      settle("quit");
      return;
    }
    host.showOptionPicker({
      title: "计划审批 · Plan",
      selectedId: "approve",
      footerHint: "↑/↓ 选择 · Enter 确认 · Esc 退出规划",
      items: [
        { id: "approve", label: "批准并实施", description: pathHint },
        { id: "revise", label: "继续修改计划", description: preview },
        { id: "quit", label: "退出规划不实施", description: "关闭 plan mode，不注入实施任务" },
      ],
      onPick: (item) => {
        if (item.id === "approve") settle("approve");
        else if (item.id === "revise") settle("revise");
        else settle("quit");
      },
      onDismiss: () => settle("quit"),
    });
  });
}

export function isFilterableOverlay(host: StreamUIHost): boolean {
  return host.overlay?.kind === "options" && Boolean(host.overlay.filterable);
}

export function armJumpRestore(host: StreamUIHost): void {
  if (!host.jumpRestore) {
    host.jumpRestore = captureJumpRestore(host.focus, host.turnSelected);
  }
}

export function handleSessionPickerToggle(host: StreamUIHost): void {
  if (host.overlay?.kind === "sessions") {
    host.dismissOverlay();
    return;
  }
  if (host.overlay) host.closeOverlay(undefined, true);
  host.openSessionPicker();
}

export function moveOverlaySelection(host: StreamUIHost, delta: number, wrap = true): void {
  if (!host.overlay || host.overlay.items.length === 0) return;
  const n = host.overlay.items.length;
  const selectable = (idx: number) => {
    if (host.overlay!.kind !== "options") return true;
    const item = (host.overlay!.items as OptionPickerItem[])[idx];
    if (!item) return false;
    if (item.section) return Boolean(item.collapsible);
    return !item.disabled;
  };
  if (!wrap) {
    let next = Math.max(0, Math.min(n - 1, host.overlay.selected + delta));
    const step = delta >= 0 ? 1 : -1;
    while (next >= 0 && next < n && !selectable(next)) next += step;
    if (next < 0 || next >= n || !selectable(next)) return;
    host.overlay.selected = next;
    if (host.overlay.kind === "turns") {
      host.turnSelected = next;
      host.scrollbackViewport.selectTurn(next, "start");
    }
    host.paintOverlay(true);
    return;
  }
  let next = host.overlay.selected;
  for (let step = 0; step < n; step++) {
    next = (next + delta + n) % n;
    if (selectable(next)) break;
  }
  if (!selectable(next)) return;
  host.overlay.selected = next;
  if (host.overlay.kind === "turns") {
    host.turnSelected = host.overlay.selected;
    host.scrollbackViewport.selectTurn(host.turnSelected, "start");
  }
  host.paintOverlay(true);
}

export function completeFilterableSelection(host: StreamUIHost): void {
  if (host.overlay?.kind !== "options" || !host.overlay.filterable) return;
  const draft = host.input.value.trim();
  if (!draft || /\s/.test(draft)) return;
  const item = host.overlay.items[host.overlay.selected] as OptionPickerItem | undefined;
  if (!item || !item.id || item.disabled || item.section) return;
  host.input.value = `${item.id} `;
  host.input.cursorPos = host.input.value.length;
  host.draftDisplaySource = null;
  host.closeOverlay(undefined, false);
  host.focus = "prompt";
}

export function toggleSlashSection(host: StreamUIHost, label: string): void {
  if (host.overlay?.kind !== "options" || !host.overlay.filterable) return;
  if (host.overlay.collapsedSections.has(label)) {
    host.overlay.collapsedSections.delete(label);
  } else {
    host.overlay.collapsedSections.add(label);
  }
  host.refilterSlashPicker();
  if (host.overlay?.kind !== "options") return;
  const idx = host.overlay.items.findIndex((item) => item.section && item.label === label);
  if (idx >= 0) host.overlay.selected = idx;
  host.paintOverlay(true);
}

function scrollOverlayToPanelRow(
  host: StreamUIHost,
  row: number,
  meta: NonNullable<OptionPickerPanelRender["scrollbar"]>,
): void {
  if (!host.overlay) return;
  const span = Math.max(1, meta.bottomLine - meta.topLine);
  const ratio = Math.max(0, Math.min(1, (row - meta.topLine) / span));
  const maxStart = Math.max(0, meta.totalItems - meta.viewportItems);
  const start = Math.round(maxStart * ratio);
  const total = host.overlay.items.length;
  let target = Math.max(0, Math.min(total - 1, start + Math.floor(meta.viewportItems / 2)));
  const selectable = (idx: number): boolean => {
    if (idx < 0 || idx >= total) return false;
    if (host.overlay!.kind !== "options") return true;
    const item = (host.overlay!.items as OptionPickerItem[])[idx];
    if (!item) return false;
    if (item.section) return Boolean(item.collapsible);
    return !item.disabled;
  };
  const direction = target > host.overlay.selected ? 1 : -1;
  while (!selectable(target)) {
    target += direction;
    if (target < 0 || target >= total) return;
  }
  host.overlay.selected = target;
  host.paintOverlay(true);
}

export function handleOverlayMouse(host: StreamUIHost, event: FullscreenMouseEvent): boolean {
  if (
    !host.overlay ||
    (host.overlay.kind !== "options" && host.overlay.kind !== "sessions") ||
    !host.fullscreen
  ) {
    return false;
  }
  const row = host.fullscreen.overlayRowAt(event.row, event.column);
  if (row === null) {
    if (event.kind === "move" && host.overlay.hovered !== null) {
      host.overlay.hovered = null;
      host.paintOverlay(true);
      return true;
    }
    return false;
  }
  const scrollbar = host.overlayScrollbar;
  if (
    scrollbar &&
    event.column === host.fullscreen.overlayScrollbarColumn() &&
    row >= scrollbar.topLine &&
    row <= scrollbar.bottomLine
  ) {
    if (event.kind === "down") host.overlayScrollDragging = true;
    if (event.kind === "down" || event.kind === "drag") {
      scrollOverlayToPanelRow(host, row, scrollbar);
      return true;
    }
    if (event.kind === "up") {
      host.overlayScrollDragging = false;
      return true;
    }
    return true;
  }
  if (event.kind === "up" || event.kind === "drag") {
    host.overlayScrollDragging = false;
    return true;
  }
  const index = host.overlay.rowMap[row] ?? null;
  if (index === null) return true;
  if (host.overlay.kind === "sessions") {
    const session = host.overlay.items[index];
    if (!session) return true;
    if (event.kind === "move") {
      if (host.overlay.hovered !== index) {
        host.overlay.hovered = index;
        host.paintOverlay(true);
      }
      return true;
    }
    if (event.kind === "down") {
      host.overlay.hovered = index;
      host.overlay.selected = index;
      host.paintOverlay(true);
      host.handleOverlayEnter();
    }
    return true;
  }
  const item = host.overlay.items[index] as OptionPickerItem | undefined;
  if (!item) return true;
  if (event.kind === "move") {
    if (item.disabled && !item.section) return true;
    if (host.overlay.hovered !== index) {
      host.overlay.hovered = index;
      host.paintOverlay(true);
    }
    return true;
  }
  if (event.kind === "down") {
    host.overlay.hovered = index;
    if (item.section) {
      host.toggleSlashSection(item.label);
      return true;
    }
    if (item.disabled || !item.id) return true;
    host.overlay.selected = index;
    host.paintOverlay(true);
    host.handleOverlayEnter();
    return true;
  }
  return true;
}

export function handleOverlayEnter(
  host: StreamUIHost,
  submitSlashDraft: (cmd: string) => void,
): void {
  if (!host.overlay) return;
  if (host.overlay.kind === "sessions") {
    const item = host.overlay.items[host.overlay.selected];
    host.closeOverlay(undefined, false);
    host.focus = "prompt";
    if (item) void host.onSessionPick?.(item.sessionId);
    return;
  }
  if (host.overlay.kind === "options") {
    const filterable = Boolean(host.overlay.filterable);
    const draftBefore = host.input.value.trim();
    if (filterable && draftBefore.startsWith("/") && /\s+\S/.test(draftBefore)) {
      submitSlashDraft(draftBefore);
      return;
    }
    const item = host.overlay.items[host.overlay.selected];
    if (item?.section) {
      host.toggleSlashSection(item.label);
      return;
    }
    if (item?.disabled) return;
    const onPick = host.overlay.onPick;
    host.closeOverlay(undefined, false);
    host.focus = "prompt";
    if (item && item.id && onPick) {
      void Promise.resolve(onPick(item)).catch(() => {});
    } else if (filterable && draftBefore.startsWith("/") && draftBefore.length > 1) {
      submitSlashDraft(draftBefore);
    }
    return;
  }
  const turn = host.overlay.items[host.overlay.selected];
  const full = turn ? host.turnLog[turn.index]?.fullText : null;
  host.closeOverlay(undefined, false);
  host.focus = "prompt";
  if (full) {
    host.moveAfterInputFrame();
    process.stdout.write("\n" + S.s(`↩ 轮次 #${(turn?.index ?? 0) + 1}`) + "\n");
    for (const line of full.split("\n").slice(0, 12)) {
      process.stdout.write(S.d(line) + "\n");
    }
    host.writeInputValue(true);
    host.syncCursor();
  }
}

export function navigateTurns(host: StreamUIHost, delta: number): void {
  if (
    host.overlay?.kind === "sessions" ||
    host.overlay?.kind === "turns" ||
    host.overlay?.kind === "options"
  ) {
    host.moveOverlaySelection(delta);
    return;
  }
  if (host.input.value.trim()) return;
  host.openTurnBrowse(delta);
}

function viewportBodyHeight(): number {
  const rows = Number(process.stdout.rows || 24);
  return Math.max(6, Math.min(16, rows - 8));
}

export function navigateViewportPage(host: StreamUIHost, delta: number): void {
  if (host.overlay?.kind !== "turns") {
    host.navigateTurns(delta);
    return;
  }
  host.scrollbackViewport.scrollPage(delta, process.stdout.columns || 80, viewportBodyHeight());
  host.paintOverlay(true);
}

export function openTurnBrowse(host: StreamUIHost, delta = 0): void {
  const items: TurnBrowseItem[] = host.turnLog.map((t, index) => ({ index, preview: t.preview }));
  host.armJumpRestore();
  host.focus = "scrollback";
  let selected = items.length > 0 ? items.length - 1 : 0;
  if (items.length > 0 && delta < 0) selected = Math.max(0, items.length - 2);
  host.turnSelected = selected;
  host.scrollbackViewport.selectTurn(selected, selected === items.length - 1 ? "tail" : "start");
  host.overlay = { kind: "turns", items, selected, lineCount: 0, blockLines: 0 };
  host.paintOverlay(false);
}

export function focusPromptFromScrollback(host: StreamUIHost, hint = "输入焦点"): void {
  if (host.overlay) host.closeOverlay(hint, false);
  host.focus = "prompt";
  host.jumpRestore = null;
}

export function eraseOverlayBlock(host: StreamUIHost): void {
  if (!host.overlay || host.overlay.blockLines <= 0) return;
  let rowsUp: number;
  if (host.inputCursorAnchor === "bottom") {
    rowsUp = Math.max(1, host.overlay.blockLines - 1);
  } else {
    const cursorLine = Math.max(1, host.lastInputCursorLineIndex);
    rowsUp = Math.max(1, host.overlay.lineCount + cursorLine - 1);
  }
  process.stdout.write("\x1b[" + rowsUp + "A\r\x1b[J");
  host.lastInputCursorLineIndex = 0;
  host.inputCursorAnchor = "current";
  host.overlay.blockLines = 0;
}

export function paintOverlay(host: StreamUIHost, replace = false): void {
  if (!host.overlay) return;
  const width = process.stdout.columns || 80;
  let plain: string[];
  let painted: string;
  if (host.overlay.kind === "sessions") {
    const rendered = renderSessionPickerPanel(host.overlay.items, host.overlay.selected, width);
    plain = rendered.lines;
    host.overlay.rowMap = rendered.rowItems;
    host.overlayScrollbar = rendered.scrollbar ?? null;
    const hoverRows = new Set<number>();
    const hoveredIndex = host.overlay.hovered;
    if (hoveredIndex !== null) {
      host.overlay.rowMap.forEach((itemIndex, row) => {
        if (itemIndex === hoveredIndex) hoverRows.add(row);
      });
    }
    painted = paintSessionPickerPanel(plain, host.overlay.selected, hoverRows);
  } else if (host.overlay.kind === "options") {
    const rendered = renderOptionPickerPanel(
      host.overlay.title,
      host.overlay.items,
      host.overlay.selected,
      width,
      host.overlay.footerHint,
      {
        terminalRows: Number(process.stdout.rows || 24),
        inputRows: Math.max(1, host.lastInputContentLineCount + host.lastInputHintLineCount),
        statusRows: host.statusLineEnabled && host.statusLine ? 1 : 0,
      },
    );
    plain = rendered.lines;
    host.overlay.rowMap = rendered.rowItems;
    host.overlayScrollbar = rendered.scrollbar ?? null;
    const hoverRows = new Set<number>();
    const hoveredIndex = host.overlay.hovered;
    if (hoveredIndex !== null) {
      host.overlay.rowMap.forEach((itemIndex, row) => {
        if (itemIndex === hoveredIndex) hoverRows.add(row);
      });
    }
    painted = paintOptionPickerPanel(plain, host.overlay.filterable ? host.input.value : undefined, hoverRows);
  } else {
    const viewport = host.scrollbackViewport.snapshot(width, viewportBodyHeight());
    plain = formatScrollbackViewportPanel(viewport, width);
    painted = paintScrollbackViewportPanel(plain);
  }
  const lineCount = plain.length;

  if (host.fullscreen) {
    host.fullscreen.setInput(host.input.value, "输入任务，/help 查看命令", host.input.cursorPos);
    host.fullscreen.setOverlay(painted.split("\n"));
    host.overlay.lineCount = lineCount;
    host.overlay.blockLines = lineCount;
    host.promptLive = true;
    return;
  }
  if (replace && host.overlay.blockLines > 0) {
    host.eraseOverlayBlock();
  } else if (host.overlay.blockLines > 0) {
    host.eraseOverlayBlock();
  } else {
    host.clearInputChromeForOverlay();
  }

  process.stdout.write(painted + "\n");
  host.writeInputValue(!host.input.value);
  const inputBlock = host.lastInputContentLineCount + host.lastInputHintLineCount;
  host.overlay.lineCount = lineCount;
  host.overlay.blockLines = lineCount + inputBlock;
  host.syncCursor();
  host.promptLive = true;
}

export function closeOverlay(host: StreamUIHost, hint?: string, restoreJump = true): void {
  if (!host.overlay) return;
  const wasOptions = host.overlay.kind === "options";
  const onDismiss = wasOptions && host.overlay.kind === "options" ? host.overlay.onDismiss : undefined;
  if (host.fullscreen) {
    host.fullscreen.setOverlay(null);
  } else if (host.overlay.blockLines > 0) {
    host.eraseOverlayBlock();
  } else {
    process.stdout.write("\r\x1b[J");
  }
  host.overlay = null;

  if (restoreJump && host.jumpRestore) {
    host.turnSelected = host.jumpRestore.turnSelected;
  }
  host.focus = "prompt";
  host.jumpRestore = null;

  if (wasOptions && restoreJump) {
    if (host.input.value === "/" || host.input.value.trim() === "") {
      host.input.clear();
    }
    if (onDismiss) {
      try {
        onDismiss();
      } catch {
        // ignore dismiss handler errors
      }
    }
  }

  if (host.fullscreen) {
    if (hint) host.fullscreen.appendNotice(hint);
    host.fullscreen.setInput(host.input.value, "输入任务，/help 查看命令", host.input.cursorPos);
    host.promptLive = true;
    host.streamActive = false;
    return;
  }
  if (hint) process.stdout.write(DIM(hint) + "\n");
  host.writeInputValue(!host.input.value);
  host.syncCursor();
  host.promptLive = true;
  host.streamActive = false;
}
