import React, { useEffect, useMemo, useRef, useState } from "react";
import type { DesktopSessionListItem, DesktopWorktreeItem } from "@protocol";
import { t, type DesktopLocale } from "../lib/i18n";
import { basenameOf, formatCompactRelativeTime, statusMeta } from "../lib/format";
import type { ActiveNavView } from "../state/useDesktopWorkbench";
import {
  IconBranch,
  IconChat,
  IconChevronDown,
  IconChevronRight,
  IconCompose,
  IconFilter,
  IconFolder,
  IconFolderPlus,
  IconGlobe,
  IconMission,
  IconPin,
  IconPlus,
  IconSearch,
  IconSettings,
  IconShield,
  IconTrash,
  IconWindow,
  IconX,
} from "./Icons";
import "../styles/codex-sidebar.css";

interface SidebarProps {
  width: number;
  activeView: ActiveNavView;
  sessions: DesktopSessionListItem[];
  activeSessionId: string;
  pendingApprovalCount: number;
  activeMissionsCount: number;
  changedFilesCount: number;
  computerUseStreaming?: boolean;
  workspaceDir?: string;
  gitBranch?: string | null;
  browserActive?: boolean;
  onSelectView: (view: ActiveNavView) => void;
  onNewSession: () => void;
  onSelectSession: (sessionId: string) => void;
  onForkSession: (sessionId: string) => void;
  onDeleteSession: (sessionId: string) => void;
  onToggleBrowser?: () => void;
  onPickWorkspace?: () => void;
  onNewSessionInWorkspace?: (workspaceDir: string) => void;
  worktrees?: DesktopWorktreeItem[];
  onCreateWorktree?: (name: string) => Promise<void>;
  onRemoveWorktree?: (path: string) => Promise<void>;
  locale?: DesktopLocale;
  onChangeLocale?: (locale: DesktopLocale) => void;
}

type ThreadFilter = "all" | "running" | "pinned";

const PINNED_STORAGE_KEY = "qling.pinnedSessions";
const COLLAPSED_STORAGE_KEY = "qling.collapsedProjects";

function readStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeStorage(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore storage errors
  }
}

function normalizeWorkspaceKey(rawDir: string | null | undefined): string {
  const cleaned = String(rawDir ?? "").trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "__unscoped__";
  // Windows drive / backslash paths are case-insensitive for project grouping
  if (/^[A-Za-z]:/.test(cleaned) || cleaned.includes("\\")) {
    return cleaned.replace(/\//g, "\\").toLowerCase();
  }
  return cleaned;
}

function isSessionRunning(runStatus: DesktopSessionListItem["runStatus"]): boolean {
  return (
    runStatus === "queued" ||
    runStatus === "planning" ||
    runStatus === "running" ||
    runStatus === "retrying"
  );
}

interface ProjectGroup {
  key: string;
  rawDir: string;
  label: string;
  isCurrent: boolean;
  latestMs: number;
  sessions: DesktopSessionListItem[];
}

export const Sidebar: React.FC<SidebarProps> = ({
  width,
  activeView,
  sessions,
  activeSessionId,
  pendingApprovalCount,
  activeMissionsCount,
  changedFilesCount,
  computerUseStreaming,
  workspaceDir,
  gitBranch,
  browserActive,
  onSelectView,
  onNewSession,
  onSelectSession,
  onForkSession,
  onDeleteSession,
  onToggleBrowser,
  onPickWorkspace,
  onNewSessionInWorkspace,
  worktrees,
  onCreateWorktree,
  onRemoveWorktree,
  locale = "zh",
  onChangeLocale,
}) => {
  const [searchOpen, setSearchOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [threadFilter, setThreadFilter] = useState<ThreadFilter>("all");
  const [moreOpenManual, setMoreOpenManual] = useState(false);
  const [worktreeCreating, setWorktreeCreating] = useState(false);
  const [worktreeDraft, setWorktreeDraft] = useState("");
  const [pinnedIds, setPinnedIds] = useState<string[]>(() =>
    readStorage<string[]>(PINNED_STORAGE_KEY, [])
  );
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>(() =>
    readStorage<Record<string, boolean>>(COLLAPSED_STORAGE_KEY, {})
  );
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const moreAutoActive =
    activeView === "computerUse" ||
    activeView === "approvals" ||
    pendingApprovalCount > 0 ||
    Boolean(computerUseStreaming);
  const moreOpen = moreOpenManual || moreAutoActive;

  useEffect(() => {
    if (searchOpen) {
      searchInputRef.current?.focus();
    }
  }, [searchOpen]);

  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);

  const togglePin = (sessionId: string) => {
    setPinnedIds((prev) => {
      const next = prev.includes(sessionId)
        ? prev.filter((id) => id !== sessionId)
        : [sessionId, ...prev];
      writeStorage(PINNED_STORAGE_KEY, next);
      return next;
    });
  };

  const toggleProjectCollapsed = (projectKey: string) => {
    setCollapsedProjects((prev) => {
      const next = { ...prev, [projectKey]: !prev[projectKey] };
      writeStorage(COLLAPSED_STORAGE_KEY, next);
      return next;
    });
  };

  const runningCount = useMemo(
    () => sessions.filter((s) => isSessionRunning(s.runStatus)).length,
    [sessions]
  );

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sessions.filter((s) => {
      if (threadFilter === "running" && !isSessionRunning(s.runStatus) && !s.hasPendingApproval) {
        return false;
      }
      if (threadFilter === "pinned" && !pinnedSet.has(s.sessionId)) {
        return false;
      }
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        s.sessionId.toLowerCase().includes(q) ||
        (s.workspaceDir ?? "").toLowerCase().includes(q)
      );
    });
  }, [pinnedSet, query, sessions, threadFilter]);

  const pinnedSessions = useMemo(
    () => filteredSessions.filter((s) => pinnedSet.has(s.sessionId)),
    [filteredSessions, pinnedSet]
  );

  const projectGroups = useMemo<ProjectGroup[]>(() => {
    const currentKey = workspaceDir?.trim() ? normalizeWorkspaceKey(workspaceDir) : null;
    const map = new Map<string, ProjectGroup>();

    if (currentKey && workspaceDir && !query.trim() && threadFilter === "all") {
      map.set(currentKey, {
        key: currentKey,
        rawDir: workspaceDir,
        label: basenameOf(workspaceDir),
        isCurrent: true,
        latestMs: Number.MAX_SAFE_INTEGER,
        sessions: [],
      });
    }

    for (const sess of filteredSessions) {
      if (pinnedSet.has(sess.sessionId) && threadFilter !== "pinned") continue;
      const key = normalizeWorkspaceKey(sess.workspaceDir);
      const rawDir = sess.workspaceDir?.trim() || "";
      const ts = Date.parse(sess.updatedAt || sess.createdAt || "") || 0;
      let group = map.get(key);
      if (!group) {
        group = {
          key,
          rawDir,
          label: rawDir ? basenameOf(rawDir) : "未绑定目录",
          isCurrent: currentKey !== null && key === currentKey,
          latestMs: ts,
          sessions: [],
        };
        map.set(key, group);
      } else if (!group.isCurrent && ts > group.latestMs) {
        group.latestMs = ts;
      }
      if (!group.rawDir && rawDir) {
        group.rawDir = rawDir;
        group.label = basenameOf(rawDir);
      }
      group.sessions.push(sess);
    }

    const groups = Array.from(map.values());
    for (const g of groups) {
      g.sessions.sort((a, b) => {
        const ta = Date.parse(a.updatedAt || a.createdAt || "") || 0;
        const tb = Date.parse(b.updatedAt || b.createdAt || "") || 0;
        return tb - ta;
      });
    }

    groups.sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      return b.latestMs - a.latestMs;
    });

    return groups;
  }, [filteredSessions, pinnedSet, query, threadFilter, workspaceDir]);

  const renderThreadRow = (sess: DesktopSessionListItem, inPinnedSection: boolean) => {
    const isActive = sess.sessionId === activeSessionId && activeView === "chat";
    const isPinned = pinnedSet.has(sess.sessionId);
    const run = statusMeta(sess.runStatus);
    const running = isSessionRunning(sess.runStatus);
    const displayTitle =
      sess.turnCount === 0 && sess.title === sess.sessionId ? "新线程" : sess.title;
    const relativeTime = formatCompactRelativeTime(sess.updatedAt);

    let statusNode: React.ReactNode = null;
    if (running) {
      statusNode = <span className="codex-spinner" aria-label={run.label} />;
    } else if (sess.runStatus === "awaiting_approval" || sess.hasPendingApproval) {
      statusNode = <span className="codex-dot warn" aria-label="等待授权" />;
    } else if (sess.runStatus === "failed") {
      statusNode = <span className="codex-dot err" aria-label={run.label} />;
    } else if (sess.runStatus === "paused" || sess.hasInterruptedRun) {
      statusNode = <span className="codex-dot paused" aria-label={run.label} />;
    } else if (inPinnedSection) {
      statusNode = <IconPin size={11} filled />;
    } else {
      statusNode = <span className="codex-dot idle" aria-hidden="true" />;
    }

    return (
      <div
        key={`${inPinnedSection ? "pin-" : ""}${sess.sessionId}`}
        role="listitem"
        className={`codex-thread-row ${isActive ? "active" : ""} ${inPinnedSection ? "is-pinned-item" : ""}`}
        data-testid={`session-item-${sess.sessionId}`}
        onClick={() => onSelectSession(sess.sessionId)}
        tabIndex={0}
        title={`${displayTitle}\n${sess.workspaceDir ?? "未绑定目录"} · ${sess.turnCount} 轮`}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelectSession(sess.sessionId);
          }
        }}
      >
        <span className="codex-status-slot">{statusNode}</span>
        <span className="codex-thread-title">{displayTitle}</span>
        {sess.hasPendingApproval ? (
          <span className="codex-approval-tag">待授权</span>
        ) : null}
        <div className="codex-thread-tail" onClick={(e) => e.stopPropagation()}>
          <span className="codex-thread-time">{relativeTime}</span>
          <div className="codex-thread-actions">
            <button
              type="button"
              className={`codex-mini-btn ${isPinned ? "pinned" : ""}`}
              title={isPinned ? "取消置顶" : "置顶线程"}
              aria-label={`${isPinned ? "取消置顶" : "置顶"}线程 ${displayTitle}`}
              data-testid={`pin-session-${sess.sessionId}`}
              onClick={() => togglePin(sess.sessionId)}
            >
              <IconPin size={11} filled={isPinned} />
            </button>
            <button
              type="button"
              className="codex-mini-btn"
              title="分支此线程"
              aria-label={`分支会话 ${sess.title}`}
              onClick={() => onForkSession(sess.sessionId)}
            >
              <IconBranch size={11} />
            </button>
            <button
              type="button"
              className="codex-mini-btn"
              title="删除线程"
              aria-label={`删除会话 ${sess.title}`}
              onClick={() => onDeleteSession(sess.sessionId)}
            >
              <IconTrash size={11} />
            </button>
          </div>
        </div>
      </div>
    );
  };

  return (
    <aside
      className={`codex-sidebar ${width < 230 ? "is-narrow" : ""}`}
      style={{ width }}
      data-testid="desktop-sidebar"
      aria-label="导航与线程列表"
    >
      {/* Zone 1: Top Borderless Action Stack */}
      <nav className="codex-sidebar-top" aria-label="主工作区导航">
        <button
          type="button"
          className="codex-action-row primary-compose"
          data-testid="new-session-btn"
          onClick={onNewSession}
        >
          <span className="codex-action-left">
            <IconCompose size={14} />
            <span>新建线程</span>
          </span>
          <span className="codex-row-kbd">Ctrl+N</span>
        </button>

        <button
          type="button"
          className={`codex-action-row ${activeView === "chat" ? "active" : ""}`}
          data-testid="nav-chat"
          onClick={() => onSelectView("chat")}
        >
          <span className="codex-action-left">
            <IconChat size={14} />
            <span>对话</span>
          </span>
        </button>

        <button
          type="button"
          className={`codex-action-row ${activeView === "missions" ? "active" : ""}`}
          data-testid="nav-missions"
          onClick={() => onSelectView("missions")}
        >
          <span className="codex-action-left">
            <IconMission size={14} />
            <span>自动任务</span>
          </span>
          {activeMissionsCount > 0 ? (
            <span className="codex-nav-badge">{activeMissionsCount}</span>
          ) : null}
        </button>

        <button
          type="button"
          className={`codex-action-row ${activeView === "files" ? "active" : ""}`}
          data-testid="nav-files"
          onClick={() => onSelectView("files")}
        >
          <span className="codex-action-left">
            <IconFolder size={14} />
            <span>文件</span>
          </span>
          {changedFilesCount > 0 ? (
            <span className="codex-nav-badge">{changedFilesCount}</span>
          ) : null}
        </button>

        {onToggleBrowser ? (
          <button
            type="button"
            className={`codex-action-row ${browserActive ? "active" : ""}`}
            data-testid="nav-browser"
            onClick={onToggleBrowser}
          >
            <span className="codex-action-left">
              <IconGlobe size={14} />
              <span>网页搜索</span>
            </span>
            <span className="codex-row-kbd">Ctrl+Shift+B</span>
          </button>
        ) : null}

        <button
          type="button"
          className="codex-more-toggle"
          data-testid="nav-more-toggle"
          aria-expanded={moreOpen}
          onClick={() => setMoreOpenManual((v) => !v)}
        >
          <span className="codex-action-left">
            {moreOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
            <span>更多工具</span>
          </span>
          {pendingApprovalCount > 0 ? (
            <span className="codex-nav-badge warn">{pendingApprovalCount}</span>
          ) : computerUseStreaming ? (
            <span className="codex-nav-badge warn">LIVE</span>
          ) : null}
        </button>

        {moreOpen ? (
          <div className="codex-sublist">
            <button
              type="button"
              className={`codex-action-row ${activeView === "computerUse" ? "active" : ""}`}
              data-testid="nav-computer-use"
              onClick={() => onSelectView("computerUse")}
            >
              <span className="codex-action-left">
                <IconWindow size={14} />
                <span>桌面控制</span>
              </span>
              {computerUseStreaming ? <span className="codex-nav-badge warn">LIVE</span> : null}
            </button>

            <button
              type="button"
              className={`codex-action-row ${activeView === "approvals" ? "active" : ""}`}
              data-testid="nav-approvals"
              onClick={() => onSelectView("approvals")}
            >
              <span className="codex-action-left">
                <IconShield size={14} />
                <span>授权与审计</span>
              </span>
              {pendingApprovalCount > 0 ? (
                <span className="codex-nav-badge warn">{pendingApprovalCount}</span>
              ) : null}
            </button>
          </div>
        ) : null}
      </nav>

      {/* Zone 2: Threads Header & On-Demand Search / Filter */}
      <div className="codex-threads-header">
        <div className="codex-threads-title-group">
          <span className="codex-threads-title">线程</span>
          {runningCount > 0 ? (
            <span className="codex-running-chip" data-testid="sidebar-running-count">
              {runningCount} 运行中
            </span>
          ) : null}
        </div>
        <div className="codex-threads-tools">
          {onPickWorkspace ? (
            <button
              type="button"
              className="codex-hdr-btn"
              title="切换 / 添加项目文件夹"
              aria-label="切换或添加项目文件夹"
              data-testid="sidebar-add-project"
              onClick={onPickWorkspace}
            >
              <IconFolderPlus size={13} />
            </button>
          ) : null}
          <button
            type="button"
            className={`codex-hdr-btn ${filterOpen || threadFilter !== "all" ? "active" : ""}`}
            title="筛选线程状态"
            aria-label="筛选线程状态"
            data-testid="sidebar-filter-toggle"
            onClick={() => setFilterOpen((v) => !v)}
          >
            <IconFilter size={13} />
          </button>
          <button
            type="button"
            className={`codex-hdr-btn ${searchOpen || query ? "active" : ""}`}
            title="搜索线程"
            aria-label="搜索线程"
            data-testid="sidebar-search-toggle"
            onClick={() => {
              if (searchOpen) {
                setQuery("");
                setSearchOpen(false);
              } else {
                setSearchOpen(true);
              }
            }}
          >
            <IconSearch size={13} />
          </button>
        </div>
      </div>

      {searchOpen || filterOpen ? (
        <div className="codex-inline-panel">
          {searchOpen ? (
            <div className="codex-inline-search-box">
              <span className="codex-inline-search-icon">
                <IconSearch size={12} />
              </span>
              <input
                ref={searchInputRef}
                type="search"
                className="codex-inline-search-input"
                placeholder="搜索线程或目录…"
                aria-label="搜索线程或目录"
                data-testid="sidebar-search-input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setQuery("");
                    setSearchOpen(false);
                  }
                }}
              />
              {query ? (
                <button
                  type="button"
                  className="codex-inline-search-clear"
                  aria-label="清空搜索"
                  onClick={() => setQuery("")}
                >
                  <IconX size={11} />
                </button>
              ) : null}
            </div>
          ) : null}
          {filterOpen ? (
            <div className="codex-filter-bar" role="group" aria-label="线程状态筛选">
              <button
                type="button"
                className={`codex-filter-pill ${threadFilter === "all" ? "active" : ""}`}
                data-testid="filter-all"
                onClick={() => setThreadFilter("all")}
              >
                全部
              </button>
              <button
                type="button"
                className={`codex-filter-pill ${threadFilter === "running" ? "active" : ""}`}
                data-testid="filter-running"
                onClick={() => setThreadFilter("running")}
              >
                运行中
              </button>
              <button
                type="button"
                className={`codex-filter-pill ${threadFilter === "pinned" ? "active" : ""}`}
                data-testid="filter-pinned"
                onClick={() => setThreadFilter("pinned")}
              >
                已置顶
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Zone 3: Scrollable Pinned + Project-Grouped Threads */}
      <div className="codex-threads-scroll" role="list">
        {pinnedSessions.length > 0 ? (
          <div className="codex-group-block" data-testid="pinned-threads-section">
            <div className="codex-sub-label">已置顶</div>
            {pinnedSessions.map((sess) => renderThreadRow(sess, true))}
          </div>
        ) : null}

        {projectGroups.length === 0 && pinnedSessions.length === 0 ? (
          <div className="codex-empty-state">
            {query || threadFilter !== "all" ? "未找到匹配线程" : "暂无线程，点击上方新建"}
          </div>
        ) : (
          projectGroups.map((group) => {
            const isCollapsed = Boolean(collapsedProjects[group.key]);
            return (
              <div
                key={group.key}
                className="codex-group-block"
                data-testid={`project-group-${group.label}`}
              >
                <div
                  className={`codex-project-row ${group.isCurrent ? "is-current" : ""}`}
                  title={group.rawDir || "未绑定项目目录"}
                >
                  <button
                    type="button"
                    className="codex-project-toggle"
                    aria-expanded={!isCollapsed}
                    data-testid={`project-toggle-${group.label}`}
                    onClick={() => toggleProjectCollapsed(group.key)}
                  >
                    <span className="codex-project-chevron">
                      {isCollapsed ? <IconChevronRight size={11} /> : <IconChevronDown size={11} />}
                    </span>
                    <IconFolder size={13} />
                    <span className="codex-project-name">{group.label}</span>
                    {group.isCurrent && gitBranch ? (
                      <span className="codex-branch-pill" title={`Git 分支: ${gitBranch}`}>
                        {gitBranch}
                      </span>
                    ) : null}
                  </button>
                  {group.rawDir ? (
                    <button
                      type="button"
                      className="codex-project-add"
                      title={`在 ${group.label} 中新建线程`}
                      aria-label={`在项目 ${group.label} 中新建线程`}
                      data-testid={`project-new-${group.label}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (onNewSessionInWorkspace) {
                          onNewSessionInWorkspace(group.rawDir);
                        } else {
                          onNewSession();
                        }
                      }}
                    >
                      <IconPlus size={12} />
                    </button>
                  ) : null}
                </div>

                {!isCollapsed ? (
                  <div className="codex-project-threads">
                    {group.sessions.length === 0 ? (
                      <div className="codex-project-empty">暂无线程</div>
                    ) : (
                      group.sessions.map((sess) => renderThreadRow(sess, false))
                    )}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      {/* Zone 4: Pinned Bottom Footer */}
      <div className="codex-sidebar-footer">
        {worktrees && worktrees.length > 0 ? (
          <div className="codex-worktree-strip" data-testid="sidebar-worktrees">
            <div className="codex-worktree-header">
              <span className="codex-worktree-title">
                <IconBranch size={11} />
                <span>{t(locale, "worktrees")} ({worktrees.length})</span>
              </span>
              {onCreateWorktree ? (
                <button
                  type="button"
                  className={`mini-action-btn ${worktreeCreating ? "active" : ""}`}
                  data-testid="sidebar-worktree-create"
                  title={t(locale, "newWorktree")}
                  onClick={() => setWorktreeCreating((v) => !v)}
                >
                  {worktreeCreating ? <IconX size={10} /> : "+"}
                </button>
              ) : null}
            </div>
            {worktreeCreating && onCreateWorktree ? (
              <form
                className="codex-worktree-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  const branchName = worktreeDraft.trim() || `wt-${Date.now().toString(36).slice(-4)}`;
                  setWorktreeDraft("");
                  setWorktreeCreating(false);
                  void onCreateWorktree(branchName);
                }}
              >
                <input
                  type="text"
                  className="codex-worktree-input"
                  data-testid="sidebar-worktree-name-input"
                  placeholder="分支/目录名（留空自动命名）"
                  value={worktreeDraft}
                  autoFocus
                  onChange={(e) => setWorktreeDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      setWorktreeCreating(false);
                    }
                  }}
                />
                <button
                  type="submit"
                  className="mini-action-btn"
                  data-testid="sidebar-worktree-submit"
                >
                  创建
                </button>
              </form>
            ) : null}
            <div className="codex-worktree-list">
              {worktrees.slice(0, 3).map((wt) => (
                <div key={wt.path} className="codex-worktree-row">
                  <button
                    type="button"
                    className="codex-worktree-item"
                    onClick={() => onNewSessionInWorkspace?.(wt.path)}
                    title={`${wt.name} (${wt.path})`}
                  >
                    <IconBranch size={11} className="codex-worktree-branch-icon" />
                    <span className="codex-worktree-name">{wt.name}</span>
                  </button>
                  {!wt.isMain && onRemoveWorktree ? (
                    <button
                      type="button"
                      className="mini-action-btn"
                      title={t(locale, "removeWorktree")}
                      onClick={() => void onRemoveWorktree(wt.path)}
                    >
                      <IconX size={10} />
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        ) : null}
        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <button
            type="button"
            className={`codex-action-row ${activeView === "settings" ? "active" : ""}`}
            data-testid="nav-settings"
            style={{ flex: 1 }}
            onClick={() => onSelectView("settings")}
          >
            <span className="codex-action-left">
              <IconSettings size={14} />
              <span>{locale === "en" ? "Settings" : "设置"}</span>
            </span>
            <span className="codex-row-kbd">Ctrl+,</span>
          </button>
          {onChangeLocale ? (
            <button
              type="button"
              className="mini-action-btn"
              data-testid="locale-toggle-btn"
              onClick={() => onChangeLocale(locale === "zh" ? "en" : "zh")}
              title={t(locale, "languageLabel")}
            >
              {locale.toUpperCase()}
            </button>
          ) : null}
        </div>
      </div>
    </aside>
  );
};
