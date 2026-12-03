// ============================================================
// TUI 流式事件输出、进度脉冲、恢复卡片与历史回放渲染器
// ============================================================

import { formatProgressPulse } from "./progress.js";
import {
  formatRoleHeader,
  formatResultHighlight,
  formatToolOutputCard,
  formatToolTimelineRow,
} from "./shell.js";
import { formatMarkdownForTerminal, looksLikeMarkdown } from "./markdown.js";
import { formatSkillSummaryLines, summarizeSkillOutput } from "./skill-summary.js";
import { formatFlatInfoPanels } from "./info-card.js";
import type { RecoveryState } from "../execution/types.js";
import { paint } from "./theme.js";
import { classifyReplayMessage, type ReplayTranscriptItem } from "../session/session-title.js";
import { extractImportantSteps, formatThinkingSummary } from "./thinking-fold.js";
import { fmtDur } from "./input-layout.js";
import { BOLD, DIM, S, sanitizeStreamingText, type StreamUIHost } from "./tui-host.js";

export function appendRecoveryCard(host: StreamUIHost, state: RecoveryState): void {
  const failure = state.lastFailure;
  if (host.fullscreen) {
    host.fullscreen.appendError(
      [
        "执行已暂停",
        `原因 ${failure?.category ?? "unknown"}: ${failure?.message ?? "-"}`,
        `证据 ${failure?.fingerprint ?? "-"}  剩余预算 ${state.remainingStrategyAttempts}`,
        "R 重试  S 下一策略  E 编辑任务  C 取消并保存摘要",
      ].join("\n"),
    );
    return;
  }
  host.ensureStreamMode();
  process.stdout.write(
    "\n" +
      [
        S.y("执行已暂停"),
        `${DIM("原因")} ${failure?.category ?? "unknown"}: ${failure?.message ?? "-"}`,
        `${DIM("证据")} ${failure?.fingerprint ?? "-"}  ${DIM("剩余预算")} ${state.remainingStrategyAttempts}`,
        `${S.p("R")} 重试  ${S.p("S")} 下一策略  ${S.p("E")} 编辑任务  ${S.p("C")} 取消并保存摘要`,
      ].join("\n") +
      "\n",
  );
  host.streamActive = false;
  host.writeInputValue(true);
  host.syncCursor();
  host.promptLive = true;
}

export function startProgress(host: StreamUIHost, label = "agent", intervalMs = 80): void {
  host.stopProgress();
  if (host.overlay) return;
  if (host.fullscreen) {
    host.progressLabel = label.trim() || "agent";
    host.progressStartedAt = host.now();
    const paintPulse = () => {
      if (host.overlay || !host.fullscreen) return;
      host.fullscreen.setProgress(host.progressLabel, host.now() - host.progressStartedAt);
    };
    paintPulse();
    host.progressTimer = setInterval(paintPulse, Math.max(500, intervalMs));
    host.progressTimer.unref?.();
    return;
  }
  host.ensureStreamMode();
  if (host.overlay) return;
  host.progressLabel = label.trim() || "agent";
  host.progressStartedAt = Date.now();
  process.stdout.write("\n");
  const paintPulse = () => {
    if (host.overlay) return;
    process.stdout.write("\r\x1b[K" + formatProgressPulse(host.progressLabel, Date.now() - host.progressStartedAt));
  };
  paintPulse();
  host.progressTimer = setInterval(paintPulse, intervalMs);
  host.progressTimer.unref?.();
}

export function stopProgress(host: StreamUIHost): void {
  const hadTimer = Boolean(host.progressTimer);
  if (host.progressTimer) {
    clearInterval(host.progressTimer);
    host.progressTimer = null;
  }
  if (host.fullscreen) {
    host.fullscreen.setProgress(null);
    return;
  }
  if (!hadTimer) return;
  process.stdout.write("\r\x1b[K");
}

export function clearProgressLine(host: StreamUIHost): void {
  if (!host.progressTimer || host.fullscreen) return;
  process.stdout.write("\r\x1b[K");
}

export function appendFeedbackAndRedraw(
  host: StreamUIHost,
  message: string,
  usePlaceholder = false,
): void {
  if (host.fullscreen) {
    host.fullscreen.appendNotice(message.replace(/\x1b\[[0-9;]*m/g, ""));
    host.fullscreen.setInput(
      host.input.value,
      usePlaceholder ? "输入任务，/help 查看命令" : undefined,
      host.input.cursorPos,
    );
    return;
  }
  if (host.overlay) {
    host.stopProgress();
    host.eraseOverlayBlock();
    process.stdout.write(message + "\n");
    host.paintOverlay(false);
    return;
  }
  if (host.agentBusy || host.streamActive || !host.promptLive) {
    host.clearProgressLine();
    process.stdout.write("\n" + message + "\n");
    return;
  }
  host.moveAfterInputFrame();
  process.stdout.write("\n" + message + "\n");
  host.writeInputValue(usePlaceholder);
  host.syncCursor();
  host.promptLive = true;
}

export function ensureStreamMode(host: StreamUIHost): void {
  if (host.fullscreen) {
    host.streamActive = true;
    host.chromeContiguous = false;
    return;
  }
  if (host.overlay) {
    host.stopProgress();
    return;
  }
  if (host.promptLive) {
    host.moveAfterInputFrame();
    process.stdout.write("\n");
    host.promptLive = false;
  }
  host.streamActive = true;
  host.chromeContiguous = false;
}

export function printToolHeader(
  tool: string,
  command: string,
  status: "running" | "success" | "error",
  durationMs = 0,
): void {
  const w = process.stdout.columns || 100;
  const row = formatToolTimelineRow({ tool, command, status, durationMs, width: w });
  const color = status === "error" ? S.r : status === "success" ? S.g : S.m;
  process.stdout.write("\n" + color(row));
}

export function printToolOutput(
  host: StreamUIHost,
  output: string,
  _status: "success" | "error",
  tool = "",
  command = "",
): void {
  if (output.trim()) host.lastToolOutputBlob = output;
  const skillTarget = command.replace(/^skill\s+/i, "").trim();
  if (
    _status === "success" &&
    tool.toLowerCase() === "skill" &&
    skillTarget.length > 0 &&
    skillTarget !== "list" &&
    !skillTarget.startsWith("search")
  ) {
    const summary = summarizeSkillOutput(output, skillTarget);
    const lines = formatSkillSummaryLines(summary);
    if (lines[0]) process.stdout.write("  " + S.g(lines[0]) + "\n");
    for (const line of lines.slice(1)) process.stdout.write("  " + DIM(line) + "\n");
    return;
  }
  if (looksLikeMarkdown(output) && output.split("\n").length <= 80) {
    const mdWidth = Math.max(36, (process.stdout.columns || 100) - 6);
    for (const line of formatMarkdownForTerminal(output, { width: mdWidth })) {
      process.stdout.write("  " + line + "\n");
    }
    return;
  }
  const card = formatToolOutputCard(output, {
    expand: host.expandLongToolOutput,
    maxTop: 8,
    maxBottom: 2,
    longThreshold: 12,
  });
  const chunks: string[] = [];
  for (const line of card.displayLines) chunks.push("  " + DIM(line) + "\n");
  if (card.footer) chunks.push("  " + DIM(card.footer) + "\n");
  if (chunks.length > 0) process.stdout.write(chunks.join(""));
}

export function writeMarkdownBlock(
  text: string,
  options: { roleHeader?: boolean; dimEmpty?: boolean } = {},
): void {
  const raw = String(text ?? "");
  if (!raw.trim()) {
    if (options.dimEmpty) process.stdout.write(DIM("(空)") + "\n");
    return;
  }
  const mdWidth = Math.max(40, (process.stdout.columns || 100) - 4);
  if (options.roleHeader) process.stdout.write("\n" + S.p(formatRoleHeader("assistant")) + "\n");
  for (const line of formatMarkdownForTerminal(raw, { width: mdWidth })) {
    process.stdout.write(line + "\n");
  }
}

export function flushSlashMarkdown(host: StreamUIHost): void {
  if (host.slashMdBuffer.length === 0) return;
  const width = Math.max(40, Math.min(84, (process.stdout.columns || 100) - 6));
  const text = formatFlatInfoPanels(host.slashMdBuffer.join("\n"), width);
  host.slashMdBuffer = [];
  host.writeMarkdownBlock(text);
}

export function writeFoldedThinking(raw: string): void {
  const folded = extractImportantSteps(raw, 3);
  const lines = [
    paint.thinking("◇  思考"),
    ...folded.steps.map((step) => paint.dim(`│  ${step}`)),
  ];
  if (folded.expandable) {
    lines.push(paint.dim(`   … ${folded.hidden > 0 ? `另有 ${folded.hidden} 步 · ` : ""}已折叠`));
  }
  process.stdout.write("\n" + lines.join("\n") + "\n");
}

export function appendToolStart(host: StreamUIHost, tool: string, command: string): void {
  if (host.fullscreen) {
    host.currentToolRunning = true;
    host.fullscreen.appendTool(tool, command, "running");
    return;
  }
  host.ensureStreamMode();
  host.clearProgressLine();
  host.currentToolRunning = true;
  process.stdout.write("\n" + S.m(formatRoleHeader("executing")));
  host.printToolHeader(tool, command, "running");
}

export function appendToolSuccess(
  host: StreamUIHost,
  tool: string,
  command: string,
  output: string,
  durationMs: number,
): void {
  if (host.fullscreen) {
    host.currentToolRunning = false;
    host.fullscreen.appendTool(tool, command, "success", durationMs, output);
    host.scrollbackViewport.appendTool(
      tool,
      [`${command} · success · ${fmtDur(durationMs)}`, output].filter(Boolean).join("\n"),
    );
    return;
  }
  host.ensureStreamMode();
  host.clearProgressLine();
  host.currentToolRunning = false;
  host.printToolHeader(tool, command, "success", durationMs);
  process.stdout.write("\n");
  if (output.trim()) host.printToolOutput(output, "success", tool, command);
  host.scrollbackViewport.appendTool(
    tool,
    [`${command} · success · ${fmtDur(durationMs)}`, output].filter(Boolean).join("\n"),
  );
}

export function appendToolError(
  host: StreamUIHost,
  tool: string,
  command: string,
  error: string,
  durationMs: number,
): void {
  if (host.fullscreen) {
    host.currentToolRunning = false;
    host.fullscreen.appendTool(tool, command, "error", durationMs, error);
    host.scrollbackViewport.appendTool(tool, `${command} · error · ${fmtDur(durationMs)}\n${error}`);
    return;
  }
  host.ensureStreamMode();
  host.clearProgressLine();
  host.currentToolRunning = false;
  host.printToolHeader(tool, command, "error", durationMs);
  process.stdout.write("\n  " + S.r("Error: ") + S.r(error.split("\n")[0]) + "\n");
  const rest = error.split("\n");
  if (rest.length > 1) host.printToolOutput(rest.slice(1).join("\n"), "error");
  host.scrollbackViewport.appendTool(tool, `${command} · error · ${fmtDur(durationMs)}\n${error}`);
}

export function appendThinking(host: StreamUIHost, text: string): void {
  host.ensureStreamMode();
  host.clearProgressLine();
  const raw = String(text ?? "").trim();
  if (!raw) return;
  const summary = formatThinkingSummary(raw);
  if (host.fullscreen) {
    host.fullscreen.appendThinking(raw);
    host.scrollbackViewport.appendAssistant(summary);
    return;
  }
  writeFoldedThinking(raw);
  host.scrollbackViewport.appendAssistant(summary);
}

export function foldStreamedThinking(host: StreamUIHost, text: string): void {
  const raw = String(text ?? "").trim();
  if (!raw) {
    host.cancelAssistantStream();
    return;
  }
  const durationMs = host.chainStartedAt > 0 ? Math.max(0, host.now() - host.chainStartedAt) : undefined;
  host.chainStartedAt = 0;
  if (host.fullscreen) {
    host.fullscreen.foldAssistantIntoThinking(raw, durationMs && durationMs > 0 ? durationMs : undefined);
    host.scrollbackViewport.appendAssistant(formatThinkingSummary(raw));
    host.assistantStreamOpen = false;
    host.assistantStreamText = "";
    return;
  }
  if (host.assistantStreamOpen) {
    host.assistantStreamOpen = false;
    host.assistantStreamText = "";
    return;
  }
  host.appendThinking(raw);
}

export function appendAssistantDelta(host: StreamUIHost, delta: string): void {
  const visibleDelta = sanitizeStreamingText(delta);
  if (!visibleDelta) return;
  if (host.fullscreen) {
    if (!host.assistantStreamOpen) host.chainStartedAt = host.now();
    host.assistantStreamOpen = true;
    host.assistantStreamText += visibleDelta;
    host.fullscreen.streamAssistant(host.assistantStreamText);
    return;
  }
  host.ensureStreamMode();
  host.stopProgress();
  if (!host.assistantStreamOpen) {
    host.assistantStreamOpen = true;
    host.chainStartedAt = host.now();
    host.assistantStreamText = "";
    process.stdout.write("\n" + S.p(BOLD(formatRoleHeader("assistant"))) + "  " + S.g(BOLD("流式")) + "\n");
  }
  host.assistantStreamText += visibleDelta;
  process.stdout.write(visibleDelta);
}

export function completeAssistantStream(host: StreamUIHost, finalText?: string): boolean {
  if (!host.assistantStreamOpen) return false;
  const text = String(finalText ?? host.assistantStreamText);
  if (host.fullscreen) {
    host.fullscreen.completeAssistant(text);
    host.scrollbackViewport.appendAssistant(text);
    host.assistantStreamOpen = false;
    host.assistantStreamText = "";
    return true;
  }
  const visibleText = sanitizeStreamingText(text);
  if (visibleText.startsWith(host.assistantStreamText)) {
    process.stdout.write(visibleText.slice(host.assistantStreamText.length));
  }
  process.stdout.write("\n");
  host.scrollbackViewport.appendAssistant(text);
  host.assistantStreamOpen = false;
  host.assistantStreamText = "";
  return true;
}

export function appendOutput(host: StreamUIHost, text: string): void {
  if (host.fullscreen) {
    host.fullscreen.appendAssistant(String(text ?? ""));
    host.scrollbackViewport.appendAssistant(String(text ?? ""));
    return;
  }
  host.ensureStreamMode();
  const raw = String(text ?? "");
  if (!raw.trim()) {
    process.stdout.write("\n");
    return;
  }
  if (!looksLikeMarkdown(raw) && raw.split("\n").length <= 2) {
    for (const line of raw.split("\n")) {
      process.stdout.write(line.trim() ? "\n" + S.b("› ") + line : "\n");
    }
  } else {
    process.stdout.write("\n");
    host.writeMarkdownBlock(raw);
  }
  host.scrollbackViewport.appendAssistant(raw);
}

export function appendSlashLine(host: StreamUIHost, text = ""): void {
  if (!host.running) return;
  if (host.overlay) host.closeOverlay(undefined, false);
  if (host.fullscreen) {
    if (!host.slashOutputActive) {
      host.slashOutputActive = true;
      host.slashMdBuffer = [];
    }
    if (host.input.value === "/" || host.input.value.trim() === "/") host.input.clear();
    host.slashMdBuffer.push(String(text ?? ""));
    host.streamActive = true;
    host.promptLive = true;
    host.fullscreen.setTransientOutput(host.slashMdBuffer.join("\n"), {
      value: host.input.value,
      cursorIndex: host.input.cursorPos,
      placeholder: "输入任务，/help 查看命令",
    });
    return;
  }
  if (!host.slashOutputActive) {
    if (host.promptLive) host.backToPrompt();
    else host.eraseSubmittedInputBlock();
    host.slashOutputActive = true;
    host.slashMdBuffer = [];
  }
  host.streamActive = true;
  host.promptLive = false;
  if (host.input.value === "/" || host.input.value.trim() === "/") host.input.clear();
  host.slashMdBuffer.push(String(text ?? ""));
}

export function appendNotice(host: StreamUIHost, text: string): void {
  if (!host.running) return;
  const msg = String(text ?? "").trim();
  if (!msg) return;
  if (host.fullscreen) {
    host.fullscreen.appendNotice(msg);
    return;
  }
  if (host.agentBusy || (host.streamActive && !host.promptLive)) {
    process.stdout.write(S.d(msg) + "\n");
    return;
  }
  if (host.overlay) return;
  const painted = S.d(msg);
  if (host.promptLive) {
    host.moveAfterInputFrame();
    process.stdout.write("\n" + painted + "\n");
    if (host.input.value === "/") host.input.clear();
    host.writeInputValue(!host.input.value);
    host.syncCursor();
    host.promptLive = true;
    return;
  }
  process.stdout.write("\n" + painted + "\n");
  if (host.input.value === "/") host.input.clear();
  host.writeInputValue(true);
  host.syncCursor();
  host.promptLive = true;
  host.streamActive = false;
}

export function appendUserInput(host: StreamUIHost, text: string): void {
  if (host.fullscreen) {
    host.fullscreen.appendUser(text);
    host.fullscreen.setInput("", undefined, 0);
    const preview = text.replace(/\s+/g, " ").trim().slice(0, 64);
    host.turnLog.push({ preview: preview || "(空)", fullText: text });
    if (host.turnLog.length > 40) host.turnLog.shift();
    host.scrollbackViewport.startUserTurn(text);
    return;
  }
  host.ensureStreamMode();
  process.stdout.write("\n" + S.s(formatRoleHeader("user")) + "\n");
  for (const line of text.split("\n")) process.stdout.write(line + "\n");
  const preview = text.replace(/\s+/g, " ").trim().slice(0, 64);
  host.turnLog.push({ preview: preview || "(空)", fullText: text });
  if (host.turnLog.length > 40) host.turnLog.shift();
  host.scrollbackViewport.startUserTurn(text);
}

function clipReplayLines(lines: string[], maxLines: number): string[] {
  if (lines.length <= maxLines) return lines;
  const head = Math.max(1, Math.floor(maxLines * 0.7));
  const tail = Math.max(1, maxLines - head - 1);
  return [...lines.slice(0, head), DIM(`… 省略 ${lines.length - head - tail} 行 …`), ...lines.slice(-tail)];
}

export function replaySessionMessages(
  host: StreamUIHost,
  messages: Array<{
    role?: string;
    content?: unknown;
    tool_calls?: Array<{ function?: { name?: string } }>;
    synthetic_reason?: string;
  }>,
  options: { maxMessages?: number; label?: string; statusLine?: string; drawInput?: boolean } = {},
): void {
  const maxMessages = Math.max(4, Math.min(options.maxMessages ?? 24, 60));
  const label = options.label?.trim() || "已载入会话内容";
  const drawInput = options.drawInput !== false;

  host.turnLog = [];
  host.turnSelected = 0;
  host.scrollbackViewport.clear();

  const dialog = (Array.isArray(messages) ? messages : [])
    .map((m) => classifyReplayMessage(m))
    .filter((m): m is ReplayTranscriptItem => m !== null);

  if (host.fullscreen) {
    host.fullscreen.clearEntries();
    host.fullscreen.appendNotice(`── ${label} ──`);
    if (dialog.length === 0) {
      host.fullscreen.appendNotice("(该会话暂无可显示的对话消息)");
    } else {
      const hidden = Math.max(0, dialog.length - maxMessages);
      if (hidden > 0) {
        host.fullscreen.appendNotice(`(仅显示最近 ${maxMessages} 条对话，另有 ${hidden} 条已折叠；模型上下文仍完整)`);
      }
      for (const msg of dialog.slice(-maxMessages)) {
        if (msg.role === "user") {
          host.fullscreen.appendUser(msg.text);
          const preview = msg.text.replace(/\s+/g, " ").trim().slice(0, 64);
          host.turnLog.push({ preview: preview || "(空)", fullText: msg.text });
          if (host.turnLog.length > 40) host.turnLog.shift();
          host.scrollbackViewport.startUserTurn(msg.text);
        } else if (msg.role === "thinking") {
          host.appendThinking(msg.text);
        } else {
          host.appendFinal(msg.text);
        }
      }
    }
    host.fullscreen.appendNotice("── 以上为历史回放；继续输入即可在该会话上下文中对话 ──");
    if (options.statusLine?.trim()) host.fullscreen.appendNotice(options.statusLine.trim());
    if (drawInput) {
      host.fullscreen.setInput(host.input.value, "输入任务，/help 查看命令", host.input.cursorPos);
      host.promptLive = true;
      host.streamActive = false;
    } else {
      host.promptLive = false;
      host.streamActive = true;
    }
    return;
  }

  host.backToPrompt();
  process.stdout.write(S.s(`── ${label} ──`) + "\n");
  if (dialog.length === 0) {
    process.stdout.write(DIM("(该会话暂无可显示的对话消息)") + "\n");
  } else {
    const hidden = Math.max(0, dialog.length - maxMessages);
    if (hidden > 0) {
      process.stdout.write(DIM(`(仅显示最近 ${maxMessages} 条对话，另有 ${hidden} 条已折叠；模型上下文仍完整)`) + "\n");
    }
    for (const msg of dialog.slice(-maxMessages)) {
      if (msg.role === "user") {
        process.stdout.write("\n" + S.s(formatRoleHeader("user")) + "\n");
        for (const line of clipReplayLines(msg.text.split("\n"), 24)) process.stdout.write(line + "\n");
        const preview = msg.text.replace(/\s+/g, " ").trim().slice(0, 64);
        host.turnLog.push({ preview: preview || "(空)", fullText: msg.text });
        if (host.turnLog.length > 40) host.turnLog.shift();
        host.scrollbackViewport.startUserTurn(msg.text);
      } else if (msg.role === "thinking") {
        host.appendThinking(msg.text);
      } else {
        host.appendFinal(msg.text);
      }
    }
  }
  process.stdout.write("\n" + DIM("── 以上为历史回放；继续输入即可在该会话上下文中对话 ──") + "\n");
  if (options.statusLine?.trim()) process.stdout.write(options.statusLine.trim() + "\n");
  if (drawInput) {
    host.writeInputValue(!host.input.value);
    host.syncCursor();
    host.promptLive = true;
    host.streamActive = false;
  } else {
    host.promptLive = false;
    host.streamActive = true;
  }
}

export function appendFinal(host: StreamUIHost, text: string): void {
  if (host.fullscreen) {
    host.fullscreen.appendResult(String(text ?? ""));
    host.scrollbackViewport.appendAssistant(String(text ?? ""));
    return;
  }
  host.ensureStreamMode();
  host.clearProgressLine();
  if (host.slashMdBuffer.length > 0) {
    host.flushSlashMarkdown();
    host.slashOutputActive = false;
  }
  const width = process.stdout.columns || 100;
  const mdLines = formatMarkdownForTerminal(String(text ?? ""), { width: Math.max(40, width - 4) });
  process.stdout.write("\n" + S.p(BOLD(formatRoleHeader("assistant"))) + "  " + S.g(BOLD("结果")) + "\n");
  const box = formatResultHighlight({ header: "结果", lines: mdLines, width });
  for (let i = 0; i < box.length; i++) {
    const line = box[i];
    if (i === 0 || i === box.length - 1) {
      process.stdout.write(S.g(BOLD(line)) + "\n");
    } else if (line.startsWith("│ ") && line.endsWith(" │")) {
      process.stdout.write(S.g("│ ") + line.slice(2, line.length - 2) + S.g(" │") + "\n");
    } else {
      process.stdout.write(S.g(line) + "\n");
    }
  }
  host.scrollbackViewport.appendAssistant(String(text ?? ""));
}
