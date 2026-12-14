import React, { useCallback, useEffect, useRef, useState } from "react";
import type {
  DesktopAgentMode,
  DesktopApprovalDecision,
  DesktopAttachment,
  DesktopChatMessage,
  DesktopMessagePartToolCall,
  DesktopProviderPresetSummary,
  DesktopSessionDetail,
} from "@protocol";
import { basenameOf, formatDuration, statusMeta } from "../lib/format";
import { t, type DesktopLocale } from "../lib/i18n";
import { MarkdownRenderer } from "../lib/markdown";
import { ApprovalCard } from "./ApprovalCard";
import { Composer } from "./Composer";
import { IconChevronDown, IconChevronRight, IconCopy, IconMinimize, IconRefresh, IconTerminal } from "./Icons";
import { ToolCallCard } from "./ToolCallCard";

interface ChatWorkbenchProps {
  session: DesktopSessionDetail;
  presets: DesktopProviderPresetSummary[];
  visibleModels?: string[] | null;
  draft: string;
  onDraftChange: React.Dispatch<React.SetStateAction<string>>;
  onSend: (text: string, attachments?: DesktopAttachment[]) => Promise<boolean>;
  onPause?: () => Promise<void>;
  onCancel: () => Promise<void>;
  locale?: DesktopLocale;
  onRegenerate: () => Promise<void>;
  onRewind: (turns?: number) => Promise<void>;
  onCompact: () => Promise<void>;
  onDismissInterrupted?: () => void;
  onPickFiles: () => Promise<DesktopAttachment[]>;
  onDropFiles?: (files: File[]) => Promise<DesktopAttachment[]>;
  onChangeMode: (mode: DesktopAgentMode) => Promise<void>;
  onChangeModel: (patch: { provider?: string; endpoint?: string; model: string }) => Promise<void>;
  onResolveApproval: (requestId: string, decision: DesktopApprovalDecision) => Promise<void>;
  onRecoveryAction: (action: "retry" | "next" | "edit" | "cancel") => Promise<void>;
  onOpenExternal: (url: string, options?: { external?: boolean }) => void;
  /** 剪贴板贴图：主进程落盘后返回附件。 */
  onPasteImage?: (dataUrl: string) => Promise<DesktopAttachment | null>;
  /** @ 引用的上下文候选。 */
  mentionCandidates?: Array<{ id: string; label: string; insert: string; hint?: string }>;
  /** / 命令候选。 */
  slashCommands?: Array<{ id: string; label: string; hint?: string }>;
  onOpenFile: (relativePath: string) => void;
  floating?: boolean;
  floatingExpanded?: boolean;
  onToggleFloatingExpanded?: () => void;
  onExitFullscreen?: () => void;
}

const WINDOW_BATCH = 60;
const TOOL_GROUP_THRESHOLD = 4;

/**
 * Collapses >= 4 consecutive completed tool calls in a single assistant turn into a clean
 * expandable step group so long multi-step runs never flood the conversation viewport.
 * Running, awaiting_approval, and failed tool cards always stay visible at top level.
 */
const ToolCallStack: React.FC<{
  toolCalls: DesktopMessagePartToolCall[];
  onRetry?: () => void;
  onOpenFile?: (path: string) => void;
}> = React.memo(({ toolCalls, onRetry, onOpenFile }) => {
  const [groupExpanded, setGroupExpanded] = useState(false);

  const completed = toolCalls.filter((tc) => tc.status === "succeeded");
  const activeOrFailed = toolCalls.filter((tc) => tc.status !== "succeeded");
  const shouldGroup = completed.length >= TOOL_GROUP_THRESHOLD;

  if (!shouldGroup) {
    return (
      <div className="tool-cards-stack">
        {toolCalls.map((tc) => (
          <ToolCallCard key={tc.id} toolCall={tc} onRetry={onRetry} onOpenFile={onOpenFile} />
        ))}
      </div>
    );
  }

  const toolCounts = new Map<string, number>();
  let totalDurationMs = 0;
  for (const tc of completed) {
    toolCounts.set(tc.toolName, (toolCounts.get(tc.toolName) ?? 0) + 1);
    if (tc.durationMs) totalDurationMs += tc.durationMs;
  }
  const summaryParts = Array.from(toolCounts.entries())
    .slice(0, 4)
    .map(([name, count]) => `${name} ×${count}`);

  return (
    <div className="tool-cards-stack">
      <div className="tool-group-card" data-testid="tool-call-group">
        <button
          type="button"
          className="tool-group-head"
          aria-expanded={groupExpanded}
          data-testid="tool-call-group-toggle"
          onClick={() => setGroupExpanded((v) => !v)}
        >
          <span className="tool-card-left">
            {groupExpanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
            <IconTerminal size={13} />
            <span className="tool-group-title">
              已完成 {completed.length} 步工具执行
            </span>
            <span className="tool-group-chips">{summaryParts.join(" · ")}</span>
          </span>
          <span className="tool-card-right">
            {totalDurationMs > 0 ? <span>{formatDuration(totalDurationMs)}</span> : null}
            <span className="status-pill tone-ok">
              <span className="status-symbol" aria-hidden="true">✓</span>
              <span>{groupExpanded ? "收起" : "展开明细"}</span>
            </span>
          </span>
        </button>
        {groupExpanded ? (
          <div className="tool-group-body">
            {completed.map((tc) => (
              <ToolCallCard key={tc.id} toolCall={tc} onRetry={onRetry} onOpenFile={onOpenFile} />
            ))}
          </div>
        ) : null}
      </div>

      {activeOrFailed.map((tc) => (
        <ToolCallCard key={tc.id} toolCall={tc} onRetry={onRetry} onOpenFile={onOpenFile} />
      ))}
    </div>
  );
});

const ProgressBlock: React.FC<{ content: string }> = ({ content }) => {
  const [open, setOpen] = useState(false);
  return (
    <div className="thinking-block" data-testid="assistant-progress">
      <button
        type="button"
        className="thinking-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
        <span>执行说明</span>
      </button>
      {open ? <div className="thinking-body">{content}</div> : null}
    </div>
  );
};

const STARTERS = [
  {
    title: "理解当前项目架构",
    desc: "梳理目录结构、关键入口与模块依赖关系",
    prompt: "请分析当前工作区的核心架构、主要入口文件与关键模块依赖，并给出简明结构图。",
  },
  {
    title: "排查最近改动与 Diff",
    desc: "审查当前 Git 变更中的潜在缺陷和回归风险",
    prompt: "请检查当前工作区的 git status 和主要改动，列出潜在风险点与建议验证步骤。",
  },
  {
    title: "编写并运行自动化测试",
    desc: "定位待测模块，补充边界单测并执行验证",
    prompt: "请检查当前项目的测试配置，找出最需要补充覆盖的核心逻辑并运行相关测试。",
  },
  {
    title: "起草工程设计文档",
    desc: "生成清晰的技术规范与分步实施清单",
    prompt: "请先进入只读调研，帮我起草一份清晰的功能重构技术方案和验证清单。",
  },
];

const ChatMessageRow: React.FC<{
  msg: DesktopChatMessage;
  isLast: boolean;
  isRunning: boolean;
  sessionRunStatus: DesktopSessionDetail["runStatus"];
  copied: boolean;
  onCopy: (msg: DesktopChatMessage) => void;
  onDraftChange: React.Dispatch<React.SetStateAction<string>>;
  onRegenerate: () => Promise<void>;
  onRewind: (turns?: number) => Promise<void>;
  onOpenExternal: (url: string, options?: { external?: boolean }) => void;
  onOpenFile: (relativePath: string) => void;
}> = React.memo(
  ({
    msg,
    isLast,
    isRunning,
    sessionRunStatus,
    copied,
    onCopy,
    onDraftChange,
    onRegenerate,
    onRewind,
    onOpenExternal,
    onOpenFile,
  }) => {
    const handleRetry = useCallback(() => {
      void onRegenerate();
    }, [onRegenerate]);

    if (msg.role === "user") {
      return (
        <div className="msg-group" data-testid="chat-msg-user">
          <div className="msg-user-wrap">
            <div className="msg-user-bubble">
              <div>{msg.content}</div>
              {msg.attachments && msg.attachments.length > 0 ? (
                <div className="msg-attachments">
                  {msg.attachments.map((att, ai) => (
                    <span key={`${att.path}-${ai}`} className="attachment-chip">
                      {att.previewDataUrl ? (
                        <img src={att.previewDataUrl} alt={att.name} className="attachment-thumb" />
                      ) : null}
                      <span>{att.name}</span>
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
            <div className="msg-actions">
              <button type="button" className="text-btn" onClick={() => onCopy(msg)}>
                <IconCopy size={12} /> {copied ? "已复制" : "复制"}
              </button>
              <button
                type="button"
                className="text-btn"
                onClick={() => onDraftChange(msg.content)}
              >
                编辑重发
              </button>
            </div>
          </div>
        </div>
      );
    }

    const msgStatus = msg.status === "streaming" ? statusMeta(sessionRunStatus) : null;
    return (
      <div className="msg-group" data-testid="chat-msg-assistant">
        <div className="msg-assistant-wrap">
          <div className="msg-role-row">
            <div className="msg-role-tag">
              <span className="brand-dot" style={{ width: 16, height: 16, fontSize: 10 }}>Q</span>
              <span>Qling</span>
              {msgStatus ? (
                <span className={`status-pill tone-${msgStatus.tone} ${msgStatus.pulsing ? "pulse" : ""}`}>
                  <span className="status-symbol" aria-hidden="true">{msgStatus.symbol}</span>
                  <span>{msgStatus.label}</span>
                </span>
              ) : null}
            </div>
            {msg.status !== "streaming" ? (
              <div className="msg-actions">
                {msg.content ? (
                  <button type="button" className="text-btn" onClick={() => onCopy(msg)}>
                    <IconCopy size={12} /> {copied ? "已复制" : "复制"}
                  </button>
                ) : null}
                {isLast && !isRunning ? (
                  <>
                    <button
                      type="button"
                      className="text-btn"
                      data-testid="regenerate-btn"
                      onClick={() => void onRegenerate()}
                    >
                      <IconRefresh size={12} /> 重新生成
                    </button>
                    <button
                      type="button"
                      className="text-btn"
                      onClick={() => void onRewind(1)}
                    >
                      回退本轮
                    </button>
                  </>
                ) : null}
              </div>
            ) : null}
          </div>

          {msg.progressText ? <ProgressBlock content={msg.progressText} /> : null}

          {msg.toolCalls && msg.toolCalls.length > 0 ? (
            <ToolCallStack
              toolCalls={msg.toolCalls}
              onRetry={!isRunning ? handleRetry : undefined}
              onOpenFile={onOpenFile}
            />
          ) : null}

          {msg.content ? (
            <MarkdownRenderer
              content={msg.content}
              onOpenExternal={onOpenExternal}
              onOpenFile={onOpenFile}
            />
          ) : msg.status === "streaming" && (!msg.toolCalls || msg.toolCalls.length === 0) ? (
            <div style={{ color: "var(--text-tertiary)", fontSize: 13 }}>正在等待模型响应…</div>
          ) : null}

          {msg.status === "error" && msg.errorMessage ? (
            <div className="notice-banner err" data-testid="chat-error-banner">
              <strong>执行遇到错误</strong>
              <span>{msg.errorMessage}</span>
              {!isRunning ? (
                <div className="notice-actions">
                  <button type="button" className="btn" onClick={() => void onRegenerate()}>
                    重新执行
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          {msg.status === "canceled" ? (
            <div className="notice-banner" style={{ color: "var(--text-secondary)" }}>
              本次任务已由用户中止。
            </div>
          ) : null}
        </div>
      </div>
    );
  }
);

export const ChatWorkbench: React.FC<ChatWorkbenchProps> = ({
  session,
  presets,
  visibleModels,
  draft,
  onDraftChange,
  onSend,
  onPause,
  onCancel,
  locale = "zh",
  onRegenerate,
  onRewind,
  onCompact,
  onDismissInterrupted,
  onPickFiles,
  onDropFiles,
  onChangeMode,
  onChangeModel,
  onResolveApproval,
  onRecoveryAction,
  onOpenExternal,
  onPasteImage,
  mentionCandidates,
  slashCommands,
  onOpenFile,
  floating = false,
  floatingExpanded = false,
  onToggleFloatingExpanded,
  onExitFullscreen,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [visibleLimit, setVisibleLimit] = useState(WINDOW_BATCH);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  // 用户主动上滚后锁住自动吸底，流式输出不再把视图拽回最下方
  const stickToBottomRef = useRef(true);

  const isRunning =
    Boolean(session.activeRunId) ||
    session.runStatus === "queued" ||
    session.runStatus === "planning" ||
    session.runStatus === "running" ||
    session.runStatus === "awaiting_approval" ||
    session.runStatus === "retrying";

  useEffect(() => {
    setVisibleLimit(WINDOW_BATCH);
    setShowScrollBottom(false);
    stickToBottomRef.current = true;
    const raf = requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
    return () => cancelAnimationFrame(raf);
  }, [session.sessionId]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distanceFromBottom < 120;
    setShowScrollBottom(distanceFromBottom > 240);
  }, []);

  // 滚轮/触摸上滚即视为「用户要看历史」，立刻解除吸底
  const handleWheel = useCallback((event: React.WheelEvent<HTMLDivElement>) => {
    if (event.deltaY < 0) stickToBottomRef.current = false;
  }, []);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    stickToBottomRef.current = true;
    setShowScrollBottom(false);
  }, []);

  // Smoothly keep pinned to bottom during active streaming when user is near bottom
  const lastMsg = session.messages[session.messages.length - 1];
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (!el || !stickToBottomRef.current) return;
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (distanceFromBottom < 180) {
        el.scrollTop = el.scrollHeight;
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [session.messages.length, lastMsg?.content.length, lastMsg?.toolCalls?.length, session.pendingApprovals.length]);

  const totalMessages = session.messages.length;
  const hiddenCount = Math.max(0, totalMessages - visibleLimit);
  const displayedMessages = hiddenCount > 0 ? session.messages.slice(hiddenCount) : session.messages;

  const handleCopy = useCallback((msg: DesktopChatMessage) => {
    void navigator.clipboard?.writeText(msg.content).catch(() => {});
    setCopiedId(msg.id);
    setTimeout(() => setCopiedId((cur) => (cur === msg.id ? null : cur)), 1500);
  }, []);

  const floatingSessionTitle =
    session.turnCount === 0 && session.title === session.sessionId
      ? (locale === "en" ? "New thread" : "新对话")
      : session.title;
  const showMessagesArea = !floating || floatingExpanded;

  return (
    <div
      className={`center-pane ${floating ? `is-floating ${floatingExpanded ? "expanded" : "compact"}` : ""}`}
      data-testid="chat-workbench"
    >
      {floating ? (
        <div className="floating-chat-bar" data-testid="floating-chat-bar">
          <div className="floating-chat-meta">
            <span className={`status-pill status-pill-quiet tone-${statusMeta(session.runStatus).tone}`}>
              <span className="status-dot" />
            </span>
            <span className="floating-chat-title">{floatingSessionTitle}</span>
            {session.messages.length > 0 ? (
              <span className="floating-chat-count">{session.messages.length}</span>
            ) : null}
            {session.pendingApprovals.length > 0 ? (
              <span className="codex-tab-count warn">{session.pendingApprovals.length}</span>
            ) : null}
          </div>
          <div className="floating-chat-actions">
            {onToggleFloatingExpanded ? (
              <button
                type="button"
                className="floating-chat-btn"
                data-testid="floating-chat-toggle-btn"
                onClick={onToggleFloatingExpanded}
              >
                {floatingExpanded
                  ? (locale === "en" ? "Collapse chat" : "收起对话")
                  : (locale === "en" ? "Show chat" : "展开对话")}
              </button>
            ) : null}
            {onExitFullscreen ? (
              <button
                type="button"
                className="floating-chat-btn"
                data-testid="floating-exit-fullscreen-btn"
                title={locale === "en" ? "Exit fullscreen (Esc)" : "退出全屏 (Esc)"}
                onClick={onExitFullscreen}
              >
                <IconMinimize size={12} />
                <span>{locale === "en" ? "Exit fullscreen" : "退出全屏"}</span>
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      {session.mode === "plan" ? (
        <div className="plan-mode-banner" data-testid="plan-mode-banner">
          <span>
            🛡 <strong>{t(locale, "planBannerPrefix")}</strong> — {t(locale, "planBannerDesc")}
          </span>
          <button
            type="button"
            className="composer-pill-btn active"
            data-testid="exit-plan-mode-btn"
            onClick={() => void onChangeMode("agent")}
          >
            {t(locale, "exitPlanMode")}
          </button>
        </div>
      ) : null}
      {showMessagesArea ? (
      <div className="chat-scroll-wrap">
      <div className="chat-scroll" ref={scrollRef} onScroll={handleScroll} onWheel={handleWheel}>
        {session.messages.length === 0 ? (
          <div className="welcome-stage">
            <h1 className="welcome-heading">{t(locale, "welcomeHeading")}</h1>
            <p className="welcome-sub">
              直接下达编码、分析、文件整理或自动化指令。Qling 会实时展示每一步工具执行，并在高风险操作前请求你的明确授权。
            </p>
            <div className="welcome-meta-row">
              <span className="meta-chip">工作区：{basenameOf(session.workspaceDir)}</span>
              <span className="meta-chip">模型：{session.provider} / {session.model}</span>
              <span className="meta-chip">可用工具：{session.toolCount} 个</span>
              <span className="meta-chip">安全策略：{session.permissionMode}</span>
            </div>
            <div className="prompt-starters">
              {STARTERS.map((s) => (
                <button
                  key={s.title}
                  type="button"
                  className="starter-btn"
                  onClick={() => onDraftChange(s.prompt)}
                >
                  <span className="starter-title">{s.title}</span>
                  <span className="starter-desc">{s.desc}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="chat-column">
            {hiddenCount > 0 ? (
              <div style={{ display: "flex", justifyContent: "center" }}>
                <button
                  type="button"
                  className="btn"
                  data-testid="load-older-messages-btn"
                  onClick={() => setVisibleLimit((v) => v + WINDOW_BATCH)}
                >
                  加载更早的 {Math.min(WINDOW_BATCH, hiddenCount)} 条消息（共隐藏 {hiddenCount} 条）
                </button>
              </div>
            ) : null}

            {session.interruptedRunNotice ? (
              <div className="notice-banner warn" data-testid="interrupted-run-banner">
                <div className="row-between">
                  <strong>检测到重启前中断的任务</strong>
                  <div className="notice-actions">
                    {!isRunning ? (
                      <button
                        type="button"
                        className="btn"
                        style={{ height: 24, fontSize: 11.5 }}
                        onClick={() => onDraftChange("请先核对中断前的工具结果与文件状态，然后继续完成未完成的步骤。")}
                      >
                        填充继续指令
                      </button>
                    ) : null}
                    {onDismissInterrupted ? (
                      <button
                        type="button"
                        className="text-btn"
                        onClick={onDismissInterrupted}
                      >
                        知道了
                      </button>
                    ) : null}
                  </div>
                </div>
                <span>{session.interruptedRunNotice}</span>
              </div>
            ) : null}

            {displayedMessages.map((msg, index) => {
              const isLast = index === displayedMessages.length - 1;
              return (
                <ChatMessageRow
                  key={msg.id}
                  msg={msg}
                  isLast={isLast}
                  isRunning={isLast ? isRunning : false}
                  sessionRunStatus={isLast ? session.runStatus : "idle"}
                  copied={copiedId === msg.id}
                  onCopy={handleCopy}
                  onDraftChange={onDraftChange}
                  onRegenerate={onRegenerate}
                  onRewind={onRewind}
                  onOpenExternal={onOpenExternal}
                  onOpenFile={onOpenFile}
                />
              );
            })}

            {session.pendingApprovals.map((appr) => (
              <ApprovalCard
                key={appr.requestId}
                approval={appr}
                onResolve={onResolveApproval}
              />
            ))}

            {session.recoveryState && session.recoveryState.status === "paused" ? (
              <div className="notice-banner warn" data-testid="recovery-paused-banner">
                <strong>任务执行已暂停等待恢复决策</strong>
                <span>
                  {session.recoveryState.lastFailure?.message ||
                    `已尝试 ${session.recoveryState.strategyAttempts} 次策略，剩余 ${session.recoveryState.remainingStrategyAttempts} 次。`}
                </span>
                <div className="notice-actions">
                  <button type="button" className="btn btn-primary" onClick={() => void onRecoveryAction("retry")}>
                    重试当前策略
                  </button>
                  <button type="button" className="btn" onClick={() => void onRecoveryAction("next")}>
                    切换下一策略
                  </button>
                  <button type="button" className="btn" onClick={() => void onRecoveryAction("edit")}>
                    编辑任务重发
                  </button>
                  <button type="button" className="btn btn-danger" onClick={() => void onRecoveryAction("cancel")}>
                    取消恢复
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        )}
      </div>
      {showScrollBottom ? (
        <button
          type="button"
          className="scroll-bottom-btn"
          aria-label="滚动到最新消息"
          data-testid="scroll-to-bottom-btn"
          onClick={scrollToBottom}
        >
          ↓ 回到最新
        </button>
      ) : null}
      </div>
      ) : null}

      <Composer
        draft={draft}
        onDraftChange={onDraftChange}
        isRunning={isRunning}
        model={session.model}
        provider={session.provider}
        mode={session.mode}
        presets={presets}
        visibleModels={visibleModels}
        sessionTokens={session.sessionTokens}
        contextWindow={session.contextWindow}
        costUsd={session.costUsd}
        cacheHitRate={session.cacheHitRate}
        onSend={onSend}
        onPause={onPause}
        onCancel={onCancel}
        locale={locale}
        onPickFiles={onPickFiles}
        onDropFiles={onDropFiles}
        onChangeMode={onChangeMode}
        onChangeModel={onChangeModel}
        onCompact={onCompact}
        onPasteImage={onPasteImage}
        mentionCandidates={mentionCandidates}
        slashCommands={slashCommands}
      />
    </div>
  );
};
