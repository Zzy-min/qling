import React, { useEffect, useMemo, useRef, useState } from "react";
import type { DesktopSessionListItem, DesktopWorktreeInfo } from "@protocol";
import { basenameOf, formatRelativeTime } from "../lib/format";
import { readStored, writeStored } from "../state/stored-preferences";
import {
  IconBranch,
  IconChevronDown,
  IconChevronRight,
  IconFolder,
  IconPin,
  IconPlus,
  IconSearch,
  IconTrash,
} from "./Icons";

export interface ThreadSwitcherPopoverProps {
  open: boolean;
  onClose: () => void;
  sessions: DesktopSessionListItem[];
  activeSessionId: string;
  workspaceDir: string;
  gitBranch: string | null;
  worktrees?: DesktopWorktreeInfo[];
  onSelectSession: (sessionId: string) => void;
  onNewSession: () => void;
  onNewSessionInWorkspace?: (workspaceDir: string) => void;
  onForkSession: (sessionId: string) => void;
  onDeleteSession: (sessionId: string) => void;
  onPickWorkspace?: () => void;
  onCreateWorktree?: (name?: string) => Promise<void> | void;
  onRemoveWorktree?: (worktreePath: string) => Promise<void> | void;
}

function normalizeWsKey(dir: string): string {
  return (dir || "").trim().replace(/[\\/]+$/, "").toLowerCase();
}

export const ThreadSwitcherPopover: React.FC<ThreadSwitcherPopoverProps> = ({
  open,
  onClose,
  sessions,
  activeSessionId,
  workspaceDir,
  gitBranch,
  worktrees = [],
  onSelectSession,
  onNewSession,
  onNewSessionInWorkspace,
  onForkSession,
  onDeleteSession,
  onPickWorkspace,
  onCreateWorktree,
  onRemoveWorktree,
}) => {
  const [query, setQuery] = useState("");
  const [pinnedIds, setPinnedIds] = useState<string[]>(() =>
    readStored<string[]>("qling.pinnedSessions", []),
  );
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const containerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    const timer = window.setTimeout(() => searchRef.current?.focus(), 0);
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") onClose();
    };
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (containerRef.current?.contains(target)) return;
      const trigger = (target as HTMLElement).closest?.('[data-testid="thread-switcher-pill"]');
      if (trigger) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onPointerDown);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onPointerDown);
    };
  }, [open, onClose]);

  const togglePin = (sessionId: string) => {
    setPinnedIds((prev) => {
      const next = prev.includes(sessionId)
        ? prev.filter((id) => id !== sessionId)
        : [sessionId, ...prev];
      writeStored("qling.pinnedSessions", next);
      return next;
    });
  };

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const activeKey = normalizeWsKey(workspaceDir);
    const pinSet = new Set(pinnedIds);

    const map = new Map<string, { key: string; name: string; dir: string; items: DesktopSessionListItem[] }>();
    for (const s of sessions) {
      const name = s.workspaceDir ? basenameOf(s.workspaceDir) : "未分类工作区";
      const key = normalizeWsKey(s.workspaceDir) || "__default__";
      if (q) {
        const hay = `${s.title} ${name} ${s.workspaceDir}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      const existing = map.get(key);
      if (existing) {
        existing.items.push(s);
      } else {
        const displayName = key === activeKey && workspaceDir ? basenameOf(workspaceDir) : name;
        map.set(key, { key, name: displayName, dir: s.workspaceDir, items: [s] });
      }
    }

    const list = Array.from(map.values());
    for (const group of list) {
      group.items.sort((a, b) => {
        const pa = pinSet.has(a.sessionId) ? 1 : 0;
        const pb = pinSet.has(b.sessionId) ? 1 : 0;
        if (pa !== pb) return pb - pa;
        return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      });
    }

    list.sort((a, b) => {
      const aa = a.key === activeKey ? 1 : 0;
      const ab = b.key === activeKey ? 1 : 0;
      if (aa !== ab) return ab - aa;
      const ta = a.items[0] ? Date.parse(a.items[0].updatedAt) : 0;
      const tb = b.items[0] ? Date.parse(b.items[0].updatedAt) : 0;
      return tb - ta;
    });

    return list;
  }, [sessions, workspaceDir, query, pinnedIds]);

  if (!open) return null;

  const activeWsKey = normalizeWsKey(workspaceDir);

  return (
    <div
      ref={containerRef}
      className="thread-popover"
      role="dialog"
      aria-label="切换线程与工作区"
      data-testid="thread-switcher-popover"
    >
      <div className="thread-popover-head">
        <div className="thread-popover-search-wrap">
          <IconSearch size={13} />
          <input
            ref={searchRef}
            type="text"
            className="thread-popover-search"
            placeholder="搜索线程或项目..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            onNewSession();
            onClose();
          }}
        >
          <IconPlus size={12} /> 新任务
        </button>
      </div>

      <div className="thread-popover-ws-bar">
        <div className="thread-popover-ws-meta">
          <IconFolder size={13} />
          <span className="thread-popover-ws-name">
            {workspaceDir ? basenameOf(workspaceDir) : "未选择工作区"}
          </span>
          {gitBranch ? (
            <span className="thread-popover-branch">
              <IconBranch size={11} /> {gitBranch}
            </span>
          ) : null}
        </div>
        {onPickWorkspace ? (
          <button
            type="button"
            className="link-action-btn"
            data-testid="sidebar-add-project"
            onClick={() => {
              onPickWorkspace();
              onClose();
            }}
          >
            切换目录
          </button>
        ) : null}
      </div>

      <div className="thread-popover-list">
        {groups.length === 0 ? (
          <div className="thread-popover-empty">
            {query ? "未找到匹配的线程" : "暂无会话，点击上方“新任务”开始"}
          </div>
        ) : (
          groups.map((group) => {
            const collapsed = Boolean(collapsedGroups[group.key]);
            const isActiveWs = group.key === activeWsKey;
            return (
              <section
                key={group.key}
                className="thread-group"
                data-testid={`project-group-${group.name}`}
              >
                <div className="thread-group-head">
                  <button
                    type="button"
                    className="thread-group-toggle"
                    data-testid={`project-toggle-${group.name}`}
                    onClick={() =>
                      setCollapsedGroups((prev) => ({ ...prev, [group.key]: !prev[group.key] }))
                    }
                  >
                    {collapsed ? <IconChevronRight size={12} /> : <IconChevronDown size={12} />}
                    <span className="thread-group-name">{group.name}</span>
                    {isActiveWs && gitBranch ? (
                      <span className="thread-group-branch">{gitBranch}</span>
                    ) : null}
                    <span className="thread-group-count">{group.items.length}</span>
                  </button>
                  {onNewSessionInWorkspace && group.dir ? (
                    <button
                      type="button"
                      className="mini-action-btn"
                      title={`在 ${group.name} 中新建任务`}
                      data-testid={`project-new-${group.name}`}
                      onClick={() => {
                        onNewSessionInWorkspace(group.dir);
                        onClose();
                      }}
                    >
                      <IconPlus size={12} />
                    </button>
                  ) : null}
                </div>

                {!collapsed ? (
                  <div className="thread-group-items">
                    {group.items.map((item) => {
                      const isActive = item.sessionId === activeSessionId;
                      const isPinned = pinnedIds.includes(item.sessionId);
                      const statusClass =
                        item.hasPendingApproval || item.runStatus === "awaiting_approval"
                          ? "awaiting"
                          : item.runStatus === "running"
                            ? "running"
                            : "";
                      return (
                        <div
                          key={item.sessionId}
                          className={`thread-item ${isActive ? "active" : ""}`}
                          data-testid={`session-item-${item.sessionId}`}
                        >
                          <button
                            type="button"
                            className="thread-item-main"
                            onClick={() => {
                              onSelectSession(item.sessionId);
                              onClose();
                            }}
                          >
                            {statusClass ? (
                              <span
                                className={`thread-status-dot ${statusClass}`}
                                aria-label={statusClass === "awaiting" ? "等待审批" : "运行中"}
                              />
                            ) : null}
                            <span className="thread-item-title">{item.title || "新对话"}</span>
                            <span className="thread-item-time">
                              {formatRelativeTime(item.updatedAt)}
                            </span>
                          </button>
                          <div className="thread-item-actions">
                            <button
                              type="button"
                              className={`mini-action-btn ${isPinned ? "pinned" : ""}`}
                              title={isPinned ? "取消置顶" : "置顶线程"}
                              aria-label={isPinned ? "取消置顶" : "置顶线程"}
                              data-testid={`session-pin-${item.sessionId}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                togglePin(item.sessionId);
                              }}
                            >
                              <IconPin size={11} />
                            </button>
                            <button
                              type="button"
                              className="mini-action-btn"
                              title="分叉线程"
                              aria-label="分叉线程"
                              onClick={(e) => {
                                e.stopPropagation();
                                onForkSession(item.sessionId);
                                onClose();
                              }}
                            >
                              <IconBranch size={11} />
                            </button>
                            <button
                              type="button"
                              className="mini-action-btn danger"
                              title="删除线程"
                              aria-label="删除线程"
                              onClick={(e) => {
                                e.stopPropagation();
                                onDeleteSession(item.sessionId);
                              }}
                            >
                              <IconTrash size={11} />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </section>
            );
          })
        )}
      </div>

      {onCreateWorktree || worktrees.length > 0 ? (
        <div className="thread-popover-worktrees">
          <div className="thread-popover-wt-head">
            <span>仓外 Worktree ({worktrees.length})</span>
            {onCreateWorktree ? (
              <button
                type="button"
                className="link-action-btn"
                onClick={() => void onCreateWorktree()}
              >
                + 新建
              </button>
            ) : null}
          </div>
          {worktrees.map((wt) => (
            <div key={wt.path} className="thread-wt-row">
              <button
                type="button"
                className="thread-wt-open"
                title={wt.path}
                onClick={() => {
                  onNewSessionInWorkspace?.(wt.path);
                  onClose();
                }}
              >
                <IconBranch size={11} />
                <span>{wt.name}</span>
              </button>
              {onRemoveWorktree ? (
                <button
                  type="button"
                  className="mini-action-btn danger"
                  title="移除 Worktree"
                  onClick={() => void onRemoveWorktree(wt.path)}
                >
                  <IconTrash size={11} />
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
};
