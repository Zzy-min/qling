import React, { useMemo, useState } from "react";
import type {
  DesktopApprovalDecision,
  DesktopApprovalItem,
  DesktopGitDiffPayload,
  DesktopGitFileChange,
  DesktopSessionDetail,
} from "@protocol";
import {
  buildHunkAnnotationMarkdown,
  buildSideBySideRows,
  buildSingleHunkPatch,
  parseDiffHunks,
  parseUnifiedDiff,
  type DiffHunk,
} from "../lib/diff";
import {
  formatDuration,
  formatRelativeTime,
  formatTokens,
  humanizeTimelineTitle,
  resolveEffectiveTimelineStatus,
  statusMeta,
} from "../lib/format";
import type { DesktopBridgeClient } from "../lib/desktop-client";
import { t, type DesktopLocale } from "../lib/i18n";
import type { InspectorTab } from "../state/useDesktopWorkbench";
import { ApprovalCard } from "./ApprovalCard";
import {
  BrowserPane,
  type BrowserAgentCommand,
  type BrowserCommandReply,
  type BrowserPendingNavigation,
} from "./BrowserPane";
import { DocumentViewerPane, type RecentDocumentItem } from "./DocumentViewerPane";
import {
  IconBranch,
  IconChevronDown,
  IconChevronRight,
  IconExternal,
  IconFile,
  IconMaximize,
  IconMinimize,
  IconPanelExpand,
  IconRefresh,
  IconSearch,
  IconX,
} from "./Icons";
import "../styles/codex-inspector.css";

const TIMELINE_PAGE_SIZE = 120;
const INITIAL_DIFF_LINE_LIMIT = 260;

interface InspectorPaneProps {
  width: number;
  activeTab: InspectorTab;
  onSelectTab: (tab: InspectorTab) => void;
  session: DesktopSessionDetail;
  allPendingApprovals: DesktopApprovalItem[];
  gitDiff: DesktopGitDiffPayload | null;
  onResolveApproval: (requestId: string, decision: DesktopApprovalDecision) => Promise<void>;
  onRefreshGitDiff: () => Promise<void>;
  onApplyDiffHunk?: (relativePath: string, patch: string, action: "stage" | "revert") => Promise<void>;
  /** 把某个 hunk 连同文件与行号范围引用到对话输入框，用于批注追问。 */
  onAnnotateDiffHunk?: (markdown: string) => void;
  onOpenFile: (relativePath: string) => void;
  onCompact: () => Promise<void>;
  onExportDiagnostics?: (defaultName: string, content: string) => Promise<void>;
  onClose?: () => void;
  onResizeWidth?: (width: number) => void;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
  client?: DesktopBridgeClient;
  activeDocumentPath?: string | null;
  recentDocuments?: RecentDocumentItem[];
  autoOpenDocuments?: boolean;
  onSelectDocument?: (path: string) => void;
  onCloseDocument?: () => void;
  onToggleAutoOpenDocuments?: (enabled: boolean) => void;
  pendingBrowserNavigation?: BrowserPendingNavigation | null;
  /** Agent 下发的浏览器动作（browser.command 推送）。 */
  browserCommand?: BrowserAgentCommand | null;
  onBrowserCommandResult?: (requestId: string, reply: BrowserCommandReply) => void;
  onCaptureBrowserPage?: (webContentsId: number) => Promise<{ path: string; bytes: number }>;
  /** Agent 写改当前文档时递增，触发文档预览热刷新。 */
  documentReloadVersion?: number;
  /** 把文档选区/路径引用到对话输入框。 */
  onSendDocumentToChat?: (markdownSnippet: string) => void;
  onSendBrowserToChat?: (markdownSnippet: string) => void;
  onOpenExternalUrl?: (url: string) => void;
  onToast?: (text: string, level?: "info" | "warn" | "error") => void;
  locale?: DesktopLocale;
}

const SECRET_PATTERN = /\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|ghp_[A-Za-z0-9]{10,}|xai-[A-Za-z0-9_-]{8,})\b/g;

function sanitizeForExport(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || value === undefined) return value;
  if (typeof value === "string") return value.replace(SECRET_PATTERN, "[REDACTED]");
  if (Array.isArray(value)) return value.map((item) => sanitizeForExport(item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = /(api[_-]?key|secret|token|password|authorization|cookie|credential)/i.test(k)
        ? "[REDACTED]"
        : sanitizeForExport(v, depth + 1);
    }
    return out;
  }
  return value;
}

function splitRelativePath(relPath: string): { fileName: string; dirName: string } {
  const normalized = relPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx < 0) return { fileName: normalized, dirName: "" };
  return {
    fileName: normalized.slice(idx + 1),
    dirName: normalized.slice(0, idx),
  };
}

function fileStatusBadge(status: DesktopGitFileChange["status"]): { letter: string; cls: string } {
  switch (status) {
    case "added":
      return { letter: "A", cls: "added" };
    case "untracked":
      return { letter: "U", cls: "untracked" };
    case "deleted":
      return { letter: "D", cls: "deleted" };
    case "renamed":
      return { letter: "R", cls: "modified" };
    default:
      return { letter: "M", cls: "modified" };
  }
}

function sameFields<T extends object>(a: T, b: T) {
  const keys = Object.keys(a) as (keyof T)[];
  return keys.length === Object.keys(b).length &&
    keys.every(key => Object.hasOwn(b, key) && Object.is(a[key], b[key]));
}

function sameInspectorProps(a: InspectorPaneProps, b: InspectorPaneProps) {
  const { session: left, ...prev } = a;
  const { session: right, ...next } = b;
  if (!sameFields(prev, next)) return false;
  if (left === right) return true;
  const { messages: _old, ...before } = left;
  const { messages: _new, ...after } = right;
  return sameFields(before, after);
}

export const InspectorPane = React.memo<InspectorPaneProps>(({
  width,
  activeTab,
  onSelectTab,
  session,
  allPendingApprovals,
  gitDiff,
  onResolveApproval,
  onRefreshGitDiff,
  onApplyDiffHunk,
  onAnnotateDiffHunk,
  onOpenFile,
  onCompact,
  onExportDiagnostics,
  onClose,
  onResizeWidth,
  isFullscreen = false,
  onToggleFullscreen,
  client,
  activeDocumentPath = null,
  recentDocuments = [],
  autoOpenDocuments = true,
  onSelectDocument,
  onCloseDocument,
  onToggleAutoOpenDocuments,
  pendingBrowserNavigation = null,
  browserCommand = null,
  onBrowserCommandResult,
  onCaptureBrowserPage,
  documentReloadVersion = 0,
  onSendDocumentToChat,
  onSendBrowserToChat,
  onOpenExternalUrl,
  onToast,
  locale = "zh",
}) => {
  const [timelineFilter, setTimelineFilter] = useState<"all" | "tool" | "error">("all");
  const [inspectorLevel, setInspectorLevel] = useState<"l1" | "l2" | "l3">("l2");
  const [replayIndex, setReplayIndex] = useState<number | null>(null);
  const [olderPage, setOlderPage] = useState<{ sessionId: string; endId: string } | null>(null);
  const [expandedNodeId, setExpandedNodeId] = useState<string | null>(null);
  const [diffQuery, setDiffQuery] = useState("");
  const [collapsedDiffFiles, setCollapsedDiffFiles] = useState<Record<string, boolean>>({});
  const [expandedDiffLines, setExpandedDiffLines] = useState<Record<string, boolean>>({});
  const [diffViewMode, setDiffViewMode] = useState<"unified" | "side">("unified");
  /** 双栏对照需要宽度：窄侧栏放不下两列代码，全屏时始终可用。 */
  const sideBySideAvailable = isFullscreen || width >= 860;
  const effectiveDiffViewMode = sideBySideAvailable && diffViewMode === "side" ? "side" : "unified";

  const errorNodes = useMemo(
    () => session.timeline.filter((n) => n.status === "failed" || n.kind === "error" || Boolean(n.errorReason)),
    [session.timeline]
  );
  const toolNodesCount = useMemo(
    () => session.timeline.filter((n) => n.kind === "tool" || Boolean(n.toolName)).length,
    [session.timeline]
  );
  const completedNodesCount = useMemo(
    () => session.timeline.filter((n) => n.status === "succeeded").length,
    [session.timeline]
  );
  const replayActive = replayIndex !== null && session.timeline.length > 0;
  const boundedReplayIdx = replayActive
    ? Math.max(0, Math.min(session.timeline.length - 1, replayIndex))
    : null;
  const replayNode = boundedReplayIdx !== null ? session.timeline[boundedReplayIdx] : null;

  const filteredTimeline = useMemo(() => {
    const items = session.timeline;
    if (timelineFilter === "tool") return items.filter((n) => n.kind === "tool" || Boolean(n.toolName));
    if (timelineFilter === "error") return items.filter((n) => n.status === "failed" || n.kind === "error" || Boolean(n.errorReason));
    return items;
  }, [session.timeline, timelineFilter]);
  const olderEnd = olderPage?.sessionId === session.sessionId
    ? filteredTimeline.findIndex((node) => node.id === olderPage.endId)
    : -1;
  const end = olderEnd >= 0 ? olderEnd + 1 : filteredTimeline.length;
  const start = Math.max(0, end - TIMELINE_PAGE_SIZE);
  const visibleTimeline = filteredTimeline.slice(start, end);

  const diffFiles = gitDiff?.files ?? [];
  const getDiff = useMemo(() => {
    const cache = new Map<string, ReturnType<typeof parseFileDiff>>();
    return (path: string) => {
      const hit = cache.get(path);
      if (hit) return hit;
      const result = parseFileDiff(gitDiff?.diffByPath[path] ?? "");
      cache.set(path, result);
      return result;
    };
  }, [gitDiff]);
  const filteredDiffFiles = useMemo(() => {
    const q = diffQuery.trim().toLowerCase();
    if (!q) return diffFiles;
    return diffFiles.filter((f) => f.relativePath.toLowerCase().includes(q));
  }, [diffFiles, diffQuery]);

  const { totalAdditions, totalDeletions } = useMemo(() => {
    let add = 0;
    let del = 0;
    for (const f of diffFiles) {
      add += f.additions;
      del += f.deletions;
    }
    return { totalAdditions: add, totalDeletions: del };
  }, [diffFiles]);

  const isFileExpanded = (relativePath: string, index: number): boolean => {
    if (relativePath in collapsedDiffFiles) {
      return !collapsedDiffFiles[relativePath];
    }
    return index < 3;
  };

  const anyDiffExpanded = filteredDiffFiles.some((f, idx) => isFileExpanded(f.relativePath, idx));
  const toggleAllDiffCards = () => {
    const nextCollapsed: Record<string, boolean> = {};
    for (const f of filteredDiffFiles) {
      nextCollapsed[f.relativePath] = anyDiffExpanded;
    }
    setCollapsedDiffFiles(nextCollapsed);
  };

  const ctxPct =
    session.contextWindow && session.contextWindow > 0
      ? Math.min(100, Math.round((session.sessionTokens / session.contextWindow) * 100))
      : null;
  const isWide = width >= 540;

  return (
    <aside
      className={`inspector-pane codex-inspector ${isFullscreen ? "is-fullscreen" : ""}`}
      style={isFullscreen ? undefined : { width }}
      data-testid="desktop-inspector"
      aria-label="执行检查器与代码审查"
    >
      {/* Top Segmented Pill Chrome Header */}
      <div className="codex-inspector-header">
        <div className="codex-inspector-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "changes"}
            className={`codex-inspector-tab ${activeTab === "changes" ? "active" : ""}`}
            data-testid="inspector-tab-changes"
            onClick={() => onSelectTab("changes")}
          >
            <span>{t(locale, "tabChanges")}</span>
            {diffFiles.length > 0 ? <span className="codex-tab-count">{diffFiles.length}</span> : null}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "document"}
            className={`codex-inspector-tab ${activeTab === "document" ? "active" : ""}`}
            data-testid="inspector-tab-document"
            onClick={() => onSelectTab("document")}
          >
            <span>{t(locale, "tabDocument")}</span>
            {activeDocumentPath ? <span className="codex-tab-dot" aria-hidden="true" /> : null}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "browser"}
            className={`codex-inspector-tab ${activeTab === "browser" ? "active" : ""}`}
            data-testid="inspector-tab-browser"
            onClick={() => onSelectTab("browser")}
          >
            <span>{t(locale, "tabBrowser")}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "timeline"}
            className={`codex-inspector-tab ${activeTab === "timeline" ? "active" : ""}`}
            data-testid="inspector-tab-timeline"
            onClick={() => onSelectTab("timeline")}
          >
            <span>{t(locale, "tabTimeline")}</span>
            {session.timeline.length > 0 ? (
              <span className="codex-tab-count">{session.timeline.length}</span>
            ) : null}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "approvals"}
            className={`codex-inspector-tab ${activeTab === "approvals" ? "active" : ""}`}
            data-testid="inspector-tab-approvals"
            onClick={() => onSelectTab("approvals")}
          >
            <span>{t(locale, "tabApprovals")}</span>
            {allPendingApprovals.length > 0 ? (
              <span className="codex-tab-count warn">{allPendingApprovals.length}</span>
            ) : null}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "context"}
            className={`codex-inspector-tab ${activeTab === "context" ? "active" : ""}`}
            data-testid="inspector-tab-context"
            onClick={() => onSelectTab("context")}
          >
            <span>{t(locale, "tabContext")}</span>
          </button>
        </div>

        {onResizeWidth || onToggleFullscreen || onClose ? (
          <div className="codex-inspector-chrome">
            {onResizeWidth && !isFullscreen ? (
              <button
                type="button"
                className={`codex-chrome-btn ${isWide ? "active" : ""}`}
                title={isWide ? (locale === "en" ? "Restore inspector width" : "还原侧边栏宽度") : (locale === "en" ? "Expand inspector width" : "加宽侧边栏")}
                aria-label={isWide ? "还原右侧栏宽度" : "加宽右侧栏"}
                data-testid="inspector-expand-width"
                onClick={() => onResizeWidth(isWide ? 380 : Math.max(640, Math.floor((typeof window !== "undefined" ? window.innerWidth : 1280) * 0.66)))}
              >
                <IconPanelExpand size={13} />
              </button>
            ) : null}
            {onToggleFullscreen ? (
              <button
                type="button"
                className={`codex-chrome-btn ${isFullscreen ? "active" : ""}`}
                title={isFullscreen ? (locale === "en" ? "Exit fullscreen (Esc)" : "退出全屏 (Esc)") : (locale === "en" ? "Fullscreen sidebar" : "全屏显示侧边栏")}
                aria-label={isFullscreen ? "退出全屏" : "全屏显示侧边栏"}
                data-testid="inspector-fullscreen-btn"
                onClick={onToggleFullscreen}
              >
                {isFullscreen ? <IconMinimize size={13} /> : <IconMaximize size={13} />}
              </button>
            ) : null}
            {onClose ? (
              <button
                type="button"
                className="codex-chrome-btn"
                title={locale === "en" ? "Close sidebar (Ctrl+I)" : "收起右侧边栏 (Ctrl+I)"}
                aria-label="收起右侧边栏"
                data-testid="inspector-close-btn"
                onClick={onClose}
              >
                <IconX size={14} />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className={`inspector-body ${activeTab === "document" || activeTab === "browser" ? "flush" : ""}`}>
        {activeTab === "timeline" ? (
          <>
            <div className="codex-seg-bar">
              <div className="codex-seg-group" role="group" aria-label="检查层级">
                {([
                  ["l1", "L1 概览"],
                  ["l2", "L2 时间线"],
                  ["l3", "L3 技术"],
                ] as const).map(([lvl, label]) => (
                  <button
                    key={lvl}
                    type="button"
                    className={`codex-seg-btn ${inspectorLevel === lvl ? "active" : ""}`}
                    data-testid={`inspector-level-${lvl}`}
                    onClick={() => setInspectorLevel(lvl)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {session.timeline.length > 0 ? (
                <button
                  type="button"
                  className={`codex-seg-btn ${replayActive ? "active" : ""}`}
                  style={{ border: "1px solid var(--border-subtle)" }}
                  data-testid="replay-toggle"
                  onClick={() => {
                    setInspectorLevel("l2");
                    setReplayIndex(replayActive ? null : 0);
                  }}
                >
                  {replayActive ? "退出回放" : "只读回放"}
                </button>
              ) : null}
            </div>

            {inspectorLevel === "l1" ? (
              <div className="codex-ctx-card" data-testid="inspector-overview-l1">
                <div className="row-between">
                  <strong style={{ fontSize: 12.5 }}>执行概览（L1）</strong>
                  <span className={`status-pill tone-${statusMeta(session.runStatus).tone}`}>
                    <span className="status-dot" />
                    <span>{statusMeta(session.runStatus).label}</span>
                  </span>
                </div>
                <div className="codex-ctx-grid">
                  <div>
                    <div className="field-label">事件节点</div>
                    <strong>{session.timeline.length}</strong>
                  </div>
                  <div>
                    <div className="field-label">已完成步骤</div>
                    <strong>{completedNodesCount}</strong>
                  </div>
                  <div>
                    <div className="field-label">工具调用</div>
                    <strong>{toolNodesCount}</strong>
                  </div>
                  <div>
                    <div className="field-label">异常节点</div>
                    <strong style={{ color: errorNodes.length > 0 ? "var(--status-err)" : undefined }}>
                      {errorNodes.length}
                    </strong>
                  </div>
                  <div>
                    <div className="field-label">变更文件</div>
                    <strong>{diffFiles.length}</strong>
                  </div>
                  <div>
                    <div className="field-label">待审批</div>
                    <strong>{allPendingApprovals.length}</strong>
                  </div>
                </div>
                {errorNodes.length > 0 ? (
                  <button
                    type="button"
                    className="btn"
                    style={{ height: 26, fontSize: 11.5 }}
                    onClick={() => {
                      const firstErrIdx = session.timeline.findIndex((n) => n.id === errorNodes[0].id);
                      setInspectorLevel("l2");
                      setTimelineFilter("error");
                      if (firstErrIdx >= 0) setReplayIndex(firstErrIdx);
                    }}
                  >
                    定位首个异常（{errorNodes[0].title}）
                  </button>
                ) : null}
              </div>
            ) : null}

            {inspectorLevel === "l3" ? (
              <div className="codex-ctx-card" data-testid="inspector-technical-l3">
                <div className="row-between">
                  <strong style={{ fontSize: 12.5 }}>技术检查与脱敏诊断（L3）</strong>
                  {onExportDiagnostics ? (
                    <button
                      type="button"
                      className="btn btn-primary"
                      style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                      data-testid="export-diagnostics-btn"
                      onClick={() => {
                        const bundle = sanitizeForExport({
                          exportedAt: new Date().toISOString(),
                          sessionId: session.sessionId,
                          runStatus: session.runStatus,
                          model: session.model,
                          provider: session.provider,
                          turnCount: session.turnCount,
                          sessionTokens: session.sessionTokens,
                          timelineCount: session.timeline.length,
                          timeline: session.timeline.slice(-100),
                        });
                        void onExportDiagnostics(
                          `qling-diagnostics-${session.sessionId.slice(0, 12)}.json`,
                          JSON.stringify(bundle, null, 2)
                        );
                      }}
                    >
                      导出脱敏诊断
                    </button>
                  ) : null}
                </div>
                <pre
                  className="code-pre"
                  style={{
                    maxHeight: 360,
                    overflow: "auto",
                    background: "var(--bg-code)",
                    padding: 8,
                    borderRadius: 6,
                    fontSize: 11,
                  }}
                >
                  {JSON.stringify(
                    sanitizeForExport({
                      sessionId: session.sessionId,
                      activeRunId: session.activeRunId,
                      runStatus: session.runStatus,
                      recentEvents: session.timeline.slice(-8),
                    }),
                    null,
                    2
                  )}
                </pre>
              </div>
            ) : null}

            {replayActive && replayNode ? (
              <div className="codex-ctx-card" data-testid="execution-replay-bar" style={{ gap: 6, borderColor: "var(--accent)" }}>
                <div className="row-between">
                  <strong style={{ fontSize: 12 }}>
                    只读回放 {(boundedReplayIdx ?? 0) + 1} / {session.timeline.length}
                  </strong>
                  <span style={{ fontSize: 10.5, color: "var(--text-tertiary)" }}>不重新调用工具</span>
                </div>
                <div style={{ fontSize: 12, fontWeight: 500 }}>{replayNode.title}</div>
                {replayNode.inputSummary ? (
                  <div style={{ fontSize: 11, fontFamily: "var(--font-mono)", color: "var(--text-secondary)" }}>
                    {replayNode.inputSummary}
                  </div>
                ) : null}
                {replayNode.errorReason ? (
                  <div style={{ fontSize: 11, color: "var(--status-err)" }}>{replayNode.errorReason}</div>
                ) : null}
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    className="btn"
                    style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                    disabled={(boundedReplayIdx ?? 0) <= 0}
                    onClick={() => setReplayIndex((i) => Math.max(0, (i ?? 0) - 1))}
                  >
                    上一步
                  </button>
                  <button
                    type="button"
                    className="btn"
                    style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                    disabled={(boundedReplayIdx ?? 0) >= session.timeline.length - 1}
                    onClick={() => setReplayIndex((i) => Math.min(session.timeline.length - 1, (i ?? 0) + 1))}
                  >
                    下一步
                  </button>
                </div>
              </div>
            ) : null}

            {inspectorLevel === "l2" ? (
              <>
                <div className="row-between">
                  <div className="codex-seg-group" role="group" aria-label="时间线筛选">
                    {(["all", "tool", "error"] as const).map((f) => (
                      <button
                        key={f}
                        type="button"
                        className={`codex-seg-btn ${timelineFilter === f ? "active" : ""}`}
                        onClick={() => {
                          setTimelineFilter(f);
                          setOlderPage(null);
                        }}
                      >
                        {f === "all" ? "全部" : f === "tool" ? "工具" : "异常"}
                      </button>
                    ))}
                  </div>
                  <span style={{ fontSize: 11, color: "var(--text-tertiary)" }}>实时后端事件</span>
                </div>

                {filteredTimeline.length === 0 ? (
                  <div className="empty-state">
                    暂无执行时间线节点。发送任务后，此面板将实时呈现真实规划、工具调用、授权与结果状态。
                  </div>
                ) : (
                  <div className="codex-rail-list" data-testid="timeline-list">
                    {filteredTimeline.length > TIMELINE_PAGE_SIZE ? (
                      <div className="row-between">
                        <button
                          type="button"
                          className="btn"
                          disabled={start === 0}
                          onClick={() =>
                            setOlderPage({ sessionId: session.sessionId, endId: filteredTimeline[start - 1].id })
                          }
                        >
                          更早记录
                        </button>
                        <span style={{ fontSize: 11, color: "var(--text-tertiary)" }}>
                          {start + 1}–{end} / {filteredTimeline.length}
                        </span>
                        <button
                          type="button"
                          className="btn"
                          disabled={olderEnd < 0}
                          onClick={() => setOlderPage(null)}
                        >
                          回到最新
                        </button>
                      </div>
                    ) : null}
                    {visibleTimeline.map((node) => {
                      const effectiveStatus = resolveEffectiveTimelineStatus(node.status, session.runStatus);
                      const st = statusMeta(effectiveStatus);
                      const displayTitle = humanizeTimelineTitle(node.title);
                      const isOpen = expandedNodeId === node.id;
                      return (
                        <div key={node.id} className="codex-rail-item" data-testid={`timeline-node-${node.status}`}>
                          <span className={`codex-rail-marker tone-${st.tone}`} aria-hidden="true" />
                          <div className="timeline-item-head">
                            <span className="timeline-item-title" title={displayTitle}>
                              {displayTitle}
                            </span>
                            <span className={`status-pill tone-${st.tone} ${st.pulsing ? "pulse" : ""}`}>
                              <span className="status-symbol" aria-hidden="true">
                                {st.symbol}
                              </span>
                              <span>{st.label}</span>
                            </span>
                          </div>

                          <div className="timeline-item-meta">
                            {node.toolName ? <span>{node.toolName}</span> : null}
                            {node.durationMs ? <span>{formatDuration(node.durationMs)}</span> : null}
                            <span>{formatRelativeTime(node.startedAt)}</span>
                          </div>

                          {node.inputSummary ? (
                            <div
                              style={{
                                fontSize: 11.5,
                                color: "var(--text-secondary)",
                                fontFamily: "var(--font-mono)",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {node.inputSummary}
                            </div>
                          ) : null}

                          {node.errorReason ? (
                            <div style={{ fontSize: 11.5, color: "var(--status-err)" }}>{node.errorReason}</div>
                          ) : null}

                          {node.outputSummary || node.rawEvent ? (
                            <div>
                              <button
                                type="button"
                                className="text-btn"
                                onClick={() => setExpandedNodeId(isOpen ? null : node.id)}
                              >
                                {isOpen ? "收起详情" : "查看详情"}
                              </button>
                              {isOpen ? (
                                <pre
                                  className="code-pre"
                                  style={{ marginTop: 4, background: "var(--bg-code)", padding: 8, borderRadius: 6 }}
                                >
                                  {node.outputSummary || JSON.stringify(node.rawEvent, null, 2)}
                                </pre>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            ) : null}
          </>
        ) : null}

        {activeTab === "approvals" ? (
          <>
            {allPendingApprovals.length === 0 ? (
              <div className="empty-state">
                当前没有待审批的工具操作。当 Agent 尝试执行高风险命令或写入敏感目标时，授权卡片会立即在此和对话流中出现。
              </div>
            ) : (
              allPendingApprovals.map((appr) => (
                <ApprovalCard key={appr.requestId} approval={appr} onResolve={onResolveApproval} />
              ))
            )}
          </>
        ) : null}

        {activeTab === "changes" ? (
          <>
            <div className="codex-review-bar">
              <div className="codex-review-top">
                <div className="codex-review-meta">
                  {gitDiff?.isGitRepo ? (
                    <>
                      <span className="codex-review-branch" title={`Git 分支 ${gitDiff.branch ?? "-"}`}>
                        <IconBranch size={11} />
                        <span>{gitDiff.branch ?? "-"}</span>
                      </span>
                      <span data-testid="diff-summary-counts">{diffFiles.length} 个文件</span>
                      {diffFiles.length > 0 ? (
                        <>
                          <span className="codex-stat-add">+{totalAdditions}</span>
                          <span className="codex-stat-del">-{totalDeletions}</span>
                        </>
                      ) : null}
                    </>
                  ) : (
                    <span>当前工作区非 Git 仓库</span>
                  )}
                </div>

                <div className="codex-review-actions">
                  {sideBySideAvailable ? (
                    <span className="codex-diff-view-toggle" role="group" aria-label="Diff 视图模式">
                      <button
                        type="button"
                        className={`text-btn ${effectiveDiffViewMode === "unified" ? "active" : ""}`}
                        data-testid="diff-view-unified"
                        aria-pressed={effectiveDiffViewMode === "unified"}
                        onClick={() => setDiffViewMode("unified")}
                      >
                        单栏
                      </button>
                      <button
                        type="button"
                        className={`text-btn ${effectiveDiffViewMode === "side" ? "active" : ""}`}
                        data-testid="diff-view-side"
                        aria-pressed={effectiveDiffViewMode === "side"}
                        onClick={() => setDiffViewMode("side")}
                      >
                        双栏
                      </button>
                    </span>
                  ) : null}
                  {filteredDiffFiles.length > 0 ? (
                    <button
                      type="button"
                      className="text-btn"
                      data-testid="diff-expand-all-toggle"
                      onClick={toggleAllDiffCards}
                    >
                      {anyDiffExpanded ? "全部折叠" : "全部展开"}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="codex-chrome-btn"
                    title="刷新工作区变更"
                    aria-label="刷新工作区变更"
                    data-testid="diff-refresh-btn"
                    onClick={() => void onRefreshGitDiff()}
                  >
                    <IconRefresh size={12} />
                  </button>
                </div>
              </div>

              {diffFiles.length > 2 ? (
                <div className="codex-review-filter">
                  <span className="codex-review-filter-icon">
                    <IconSearch size={12} />
                  </span>
                  <input
                    type="search"
                    className="codex-review-filter-input"
                    placeholder="过滤变更文件…"
                    aria-label="过滤变更文件"
                    data-testid="diff-file-filter-input"
                    value={diffQuery}
                    onChange={(e) => setDiffQuery(e.target.value)}
                  />
                </div>
              ) : null}
            </div>

            {diffFiles.length === 0 ? (
              <div className="empty-state">工作区当前没有未提交的代码变更。</div>
            ) : filteredDiffFiles.length === 0 ? (
              <div className="empty-state">未找到匹配该路径的变更文件。</div>
            ) : (
              <div className="codex-diff-accordion">
                {filteredDiffFiles.map((file, idx) => {
                  const expanded = isFileExpanded(file.relativePath, idx);
                  const { fileName, dirName } = splitRelativePath(file.relativePath);
                  const badge = fileStatusBadge(file.status);
                  const { parsed, hunks } = expanded ? getDiff(file.relativePath) : { parsed: [], hunks: [] };
                  let hunkCursor = -1;
                  let sbsHunkCursor = -1;
                  const showAllLines = Boolean(expandedDiffLines[file.relativePath]);
                  const visibleLines = showAllLines ? parsed : parsed.slice(0, INITIAL_DIFF_LINE_LIMIT);
                  const hiddenCount = parsed.length - visibleLines.length;
                  const sideRows = effectiveDiffViewMode === "side" ? buildSideBySideRows(visibleLines) : [];
                  const renderHunkActions = (hunk: DiffHunk) => (
                    <span className="codex-diff-hunk-actions">
                      {onApplyDiffHunk ? (
                        <>
                          <button
                            type="button"
                            className="mini-action-btn"
                            data-testid={`diff-stage-hunk-${file.relativePath}-${hunk.index}`}
                            onClick={() =>
                              void onApplyDiffHunk(file.relativePath, buildSingleHunkPatch(file.relativePath, hunk), "stage")
                            }
                          >
                            暂存
                          </button>
                          <button
                            type="button"
                            className="mini-action-btn"
                            data-testid={`diff-revert-hunk-${file.relativePath}-${hunk.index}`}
                            onClick={() =>
                              void onApplyDiffHunk(file.relativePath, buildSingleHunkPatch(file.relativePath, hunk), "revert")
                            }
                          >
                            回滚
                          </button>
                        </>
                      ) : null}
                      {onAnnotateDiffHunk ? (
                        <button
                          type="button"
                          className="mini-action-btn"
                          title="把该 hunk 引用到对话并追问"
                          data-testid={`diff-annotate-hunk-${file.relativePath}-${hunk.index}`}
                          onClick={() => onAnnotateDiffHunk(buildHunkAnnotationMarkdown(file.relativePath, hunk))}
                        >
                          批注
                        </button>
                      ) : null}
                    </span>
                  );

                  return (
                    <div
                      key={file.relativePath}
                      className={`codex-diff-card ${expanded ? "expanded" : ""}`}
                      data-testid={`diff-file-card-${file.relativePath}`}
                    >
                      <div className="codex-diff-card-head">
                        <button
                          type="button"
                          className="codex-diff-card-toggle"
                          aria-expanded={expanded}
                          data-testid={`diff-card-toggle-${file.relativePath}`}
                          onClick={() =>
                            setCollapsedDiffFiles((prev) => ({
                              ...prev,
                              [file.relativePath]: expanded,
                            }))
                          }
                        >
                          {expanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                          <span className={`codex-file-badge ${badge.cls}`}>{badge.letter}</span>
                          <span className="codex-diff-path" title={file.relativePath}>
                            <span className="codex-diff-filename">{fileName}</span>
                            {dirName ? <span className="codex-diff-dir">{dirName}</span> : null}
                          </span>
                        </button>

                        <div className="codex-diff-head-right">
                          <span className="codex-stat-add">+{file.additions}</span>
                          <span className="codex-stat-del">-{file.deletions}</span>
                          {onSelectDocument ? (
                            <button
                              type="button"
                              className="mini-action-btn"
                              title="在文档预览中打开"
                              aria-label={`在文档预览中打开 ${file.relativePath}`}
                              data-testid={`diff-preview-doc-${file.relativePath}`}
                              onClick={() => onSelectDocument(file.relativePath)}
                            >
                              <IconFile size={12} />
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="mini-action-btn"
                            title="在文件工作区打开"
                            aria-label={`在文件工作区打开 ${file.relativePath}`}
                            data-testid={`diff-open-file-${file.relativePath}`}
                            onClick={() => onOpenFile(file.relativePath)}
                          >
                            <IconExternal size={12} />
                          </button>
                        </div>
                      </div>

                      {expanded ? (
                        parsed.length > 0 ? (
                          <div
                            className={`codex-diff-table ${effectiveDiffViewMode === "side" ? "sbs" : ""}`}
                            data-testid="inspector-diff-view"
                          >
                            {effectiveDiffViewMode === "side"
                              ? sideRows.map((row, i) => {
                                  if (row.kind === "hunk") {
                                    const hunkForRow = hunks[++sbsHunkCursor];
                                    return (
                                      <div key={i} className="codex-diff-row hunk">
                                        <span className="codex-diff-code">{row.text}</span>
                                        {hunkForRow ? renderHunkActions(hunkForRow) : null}
                                      </div>
                                    );
                                  }
                                  if (row.kind !== "pair") return null;
                                  const sideCell = (cell: typeof row.left, side: "old" | "new") => (
                                    <span
                                      className={`codex-diff-sbs-cell ${cell ? cell.kind : "empty"}`}
                                      data-side={side}
                                    >
                                      <span className="codex-diff-ln">{cell?.line ?? ""}</span>
                                      <span className="codex-diff-code">{cell?.text ?? ""}</span>
                                    </span>
                                  );
                                  return (
                                    <div key={i} className="codex-diff-row pair">
                                      {sideCell(row.left, "old")}
                                      {sideCell(row.right, "new")}
                                    </div>
                                  );
                                })
                              : visibleLines.map((line, i) => {
                              const currentHunk = line.kind === "hunk" && !line.isMeta ? hunks[++hunkCursor] : undefined;
                              return (
                                <div key={i} className={`codex-diff-row ${line.kind}`}>
                                  <span className="codex-diff-gutter">
                                    <span className="codex-diff-ln">{line.oldLine ?? ""}</span>
                                    <span className="codex-diff-ln">{line.newLine ?? ""}</span>
                                  </span>
                                  <span className="codex-diff-code">{line.text || " "}</span>
                                  {currentHunk ? renderHunkActions(currentHunk) : null}
                                </div>
                              );
                            })}
                            {hiddenCount > 0 ? (
                              <button
                                type="button"
                                className="codex-diff-more"
                                onClick={() =>
                                  setExpandedDiffLines((prev) => ({
                                    ...prev,
                                    [file.relativePath]: true,
                                  }))
                                }
                              >
                                展开剩余 {hiddenCount} 行
                              </button>
                            ) : null}
                          </div>
                        ) : (
                          <div style={{ padding: "8px 10px", fontSize: 11.5, color: "var(--text-tertiary)" }}>
                            {file.status === "untracked" ? "新增未跟踪文件，暂无统一 diff 文本。" : "暂无可读 diff 内容。"}
                          </div>
                        )
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        ) : null}

        {activeTab === "context" ? (
          <>
            <div className="codex-ctx-card">
              <div className="row-between">
                <strong style={{ fontSize: 12.5 }}>上下文窗口用量</strong>
                <button
                  type="button"
                  className="btn"
                  style={{ height: 24, fontSize: 11.5 }}
                  data-testid="context-compact-btn"
                  onClick={() => void onCompact()}
                >
                  压缩上下文
                </button>
              </div>

              <div className="codex-ctx-meter-wrap" data-testid="context-usage-meter">
                <div className="row-between" style={{ fontSize: 11.5 }}>
                  <span style={{ color: "var(--text-secondary)" }}>
                    {formatTokens(session.sessionTokens)}
                    {session.contextWindow ? ` / ${formatTokens(session.contextWindow)} tokens` : " tokens"}
                  </span>
                  <strong style={{ fontVariantNumeric: "tabular-nums" }}>
                    {ctxPct !== null ? `${ctxPct}%` : "未知"}
                  </strong>
                </div>
                <div className="codex-ctx-bar" role="progressbar" aria-valuenow={ctxPct ?? 0} aria-valuemin={0} aria-valuemax={100}>
                  <div
                    className={`codex-ctx-fill ${ctxPct !== null && ctxPct >= 85 ? "err" : ctxPct !== null && ctxPct >= 65 ? "warn" : ""}`}
                    style={{ width: `${ctxPct ?? 0}%` }}
                  />
                </div>
              </div>

              <div className="codex-ctx-grid">
                <div>
                  <div className="field-label">对话轮次</div>
                  <strong>{session.turnCount}</strong>
                </div>
                <div>
                  <div className="field-label">压缩次数</div>
                  <strong>{session.compactionCount}</strong>
                </div>
              </div>
            </div>

            <div className="codex-ctx-card">
              <strong style={{ fontSize: 12.5 }}>运行环境与安全边界</strong>
              <div className="codex-kv-list">
                <div className="codex-kv-row">
                  <span className="codex-kv-key">模型</span>
                  <span className="codex-kv-val">{session.provider} / {session.model}</span>
                </div>
                <div className="codex-kv-row">
                  <span className="codex-kv-key">模式</span>
                  <span className="codex-kv-val">{session.mode}（{session.permissionMode}）</span>
                </div>
                <div className="codex-kv-row">
                  <span className="codex-kv-key">已装载工具</span>
                  <span className="codex-kv-val">{session.toolCount}</span>
                </div>
                <div className="codex-kv-row">
                  <span className="codex-kv-key">IPC 通道</span>
                  <span className="codex-kv-val">私有 Stdio JSON-RPC</span>
                </div>
                <div className="codex-kv-row">
                  <span className="codex-kv-key">密钥边界</span>
                  <span className="codex-kv-val">仅宿主可见</span>
                </div>
              </div>
            </div>
          </>
        ) : null}

        {activeTab === "document" ? (
          client ? (
            <DocumentViewerPane
              client={client}
              externalReloadVersion={documentReloadVersion}
              onSendToChat={onSendDocumentToChat}
              activeDocumentPath={activeDocumentPath}
              recentDocuments={recentDocuments}
              autoOpenDocuments={autoOpenDocuments}
              onSelectDocument={(p) => onSelectDocument?.(p)}
              onCloseDocument={onCloseDocument}
              onOpenInFilesWorkspace={onOpenFile}
              onToggleAutoOpen={onToggleAutoOpenDocuments}
              onOpenExternalUrl={onOpenExternalUrl}
              onToast={onToast}
            />
          ) : (
            <div className="empty-state" style={{ margin: 12 }}>
              点击对话中的文件路径或成果卡片，即可在此侧边栏预览文档。
            </div>
          )
        ) : null}

        {activeTab === "browser" ? (
          <BrowserPane
            command={browserCommand}
            onCommandResult={onBrowserCommandResult}
            onCapturePage={onCaptureBrowserPage}
            pendingNavigation={pendingBrowserNavigation}
            onSendToChat={onSendBrowserToChat}
            onOpenExternal={(url) => onOpenExternalUrl?.(url)}
            onToast={onToast}
          />
        ) : null}
      </div>
    </aside>
  );
}, sameInspectorProps);

function parseFileDiff(rawDiff: string) {
  return { parsed: parseUnifiedDiff(rawDiff).filter(line => !line.isMeta), hunks: parseDiffHunks(rawDiff) };
}
