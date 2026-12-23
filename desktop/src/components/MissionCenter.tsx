import React, { useCallback, useEffect, useRef, useState } from "react";
import type { DesktopMissionDetailPayload, DesktopMissionSummary } from "@protocol";
import type { DesktopBridgeClient } from "../lib/desktop-client";
import { formatRelativeTime, statusMeta } from "../lib/format";
import { IconPlus, IconRefresh } from "./Icons";

const ACTIVE_MISSION_STATUSES = new Set(["queued", "running", "blocked", "paused"]);

export function formatMissionDisplayTitle(mission: Pick<DesktopMissionSummary, "name" | "description">): string {
  const rawName = (mission.name ?? "").trim();
  const isRawId = !rawName || /^mission[-_][a-z0-9-]+$/i.test(rawName);
  if (!isRawId) return rawName;
  const firstLine = (mission.description ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .find(Boolean);
  if (!firstLine) return "未命名自动任务";
  return firstLine.length > 42 ? `${firstLine.slice(0, 42).trim()}…` : firstLine;
}

function shortMissionCode(id: string): string {
  return id.length > 14 ? `#${id.slice(-6)}` : `#${id}`;
}

interface MissionCenterProps {
  client: DesktopBridgeClient;
  activeSessionId: string;
  missionSnapshot?: DesktopMissionSummary[];
  onJumpToSession: (sessionId: string) => void;
  onToast: (text: string, level?: "info" | "warn" | "error") => void;
}

export const MissionCenter: React.FC<MissionCenterProps> = ({
  client,
  activeSessionId,
  missionSnapshot,
  onJumpToSession,
  onToast,
}) => {
  const [missions, setMissions] = useState<DesktopMissionSummary[]>([]);
  const [filter, setFilter] = useState<"all" | "active" | "failed">("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedEventIdx, setExpandedEventIdx] = useState<number | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<DesktopMissionDetailPayload | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const listRequest = useRef(0);
  const pendingListRequest = useRef<number | null>(null);

  const updateMissions = useCallback((items: DesktopMissionSummary[]) => {
    setMissions(items);
    setSelectedId((current) =>
      items.some((mission) => mission.id === current) ? current : items[0]?.id ?? null
    );
  }, []);

  const loadMissions = useCallback(async (reportError = true) => {
    if (!reportError && pendingListRequest.current !== null) return;
    const request = ++listRequest.current;
    pendingListRequest.current = request;
    try {
      const res = await client.rpc<{ missions: DesktopMissionSummary[] }>("mission.list");
      if (request === listRequest.current) updateMissions(res.missions);
    } catch (err) {
      if (reportError && request === listRequest.current) {
        onToast(err instanceof Error ? err.message : String(err), "error");
      }
    } finally {
      if (pendingListRequest.current === request) pendingListRequest.current = null;
    }
  }, [client, onToast, updateMissions]);

  useEffect(() => {
    void loadMissions();
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadMissions(false);
    }, 3000);
    return () => {
      ++listRequest.current;
      pendingListRequest.current = null;
      window.clearInterval(timer);
    };
  }, [loadMissions]);

  useEffect(() => {
    if (missionSnapshot) {
      ++listRequest.current;
      updateMissions(missionSnapshot);
    }
  }, [missionSnapshot, updateMissions]);

  const selectedUpdate = missions.find((mission) => mission.id === selectedId)?.updatedAt;
  useEffect(() => {
    if (!selectedId) return;
    let current = true;
    void client.rpc<DesktopMissionDetailPayload>("mission.detail", { id: selectedId }).then(
      (result) => { if (current) setDetail(result); },
      () => { if (current) setDetail(null); }
    );
    return () => { current = false; };
  }, [client, selectedId, selectedUpdate]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newDesc.trim()) return;
    try {
      const res = await client.rpc<{
        mission: DesktopMissionSummary;
        missions: DesktopMissionSummary[];
        daemonDispatched?: boolean;
      }>("mission.create", {
        name: newName.trim() || "新建桌面使命",
        description: newDesc.trim(),
        sessionId: activeSessionId,
      });
      ++listRequest.current;
      updateMissions(res.missions);
      setSelectedId(res.mission.id);
      setNewName("");
      setNewDesc("");
      setCreating(false);
      if (res.daemonDispatched === false) {
        onToast(`已写入本地队列：${res.mission.name}（守护进程 qlingd 未运行，启动后自动执行）`, "warn");
      } else {
        onToast(`已创建 Mission：${res.mission.name}`);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleAction = async (id: string, action: "pause" | "resume" | "cancel" | "retry") => {
    try {
      const res = await client.rpc<{
        mission?: DesktopMissionSummary;
        missions?: DesktopMissionSummary[];
        daemonDispatched?: boolean;
      }>("mission.action", {
        id,
        action,
      });
      if (Array.isArray(res?.missions)) {
        ++listRequest.current;
        updateMissions(res.missions);
      } else {
        await loadMissions();
      }
      if (res?.daemonDispatched === false && action === "retry") {
        onToast("已重新入队（守护进程 qlingd 未运行，启动后自动执行）", "warn");
      } else {
        onToast(`Mission 操作成功：${action}`);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const visibleMissions = missions
    .filter((m) => {
      if (filter === "active" && !ACTIVE_MISSION_STATUSES.has(m.status)) return false;
      if (filter === "failed" && !["failed", "exhausted"].includes(m.status)) return false;
      const q = searchQuery.trim().toLowerCase();
      if (q) {
        const displayTitle = formatMissionDisplayTitle(m).toLowerCase();
        if (
          !displayTitle.includes(q) &&
          !(m.name ?? "").toLowerCase().includes(q) &&
          !(m.description ?? "").toLowerCase().includes(q) &&
          !m.id.toLowerCase().includes(q)
        ) {
          return false;
        }
      }
      return true;
    })
    .sort((a, b) => {
      const aActive = ACTIVE_MISSION_STATUSES.has(a.status) ? 1 : 0;
      const bActive = ACTIVE_MISSION_STATUSES.has(b.status) ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return b.updatedAt - a.updatedAt;
    });

  const activeGroup = visibleMissions.filter((m) => ACTIVE_MISSION_STATUSES.has(m.status));
  const historyGroup = visibleMissions.filter((m) => !ACTIVE_MISSION_STATUSES.has(m.status));
  const activeCount = missions.filter((m) => ACTIVE_MISSION_STATUSES.has(m.status)).length;
  const failedCount = missions.filter((m) => ["failed", "exhausted"].includes(m.status)).length;

  const renderMissionRow = (m: DesktopMissionSummary) => {
    const st = statusMeta(m.status);
    const displayTitle = formatMissionDisplayTitle(m);
    return (
      <button
        key={m.id}
        type="button"
        className={`session-row ${selectedId === m.id ? "active" : ""}`}
        data-testid={`mission-item-${m.id}`}
        onClick={() => setSelectedId(m.id)}
      >
        <div className="session-row-top">
          <span className="session-row-title" title={displayTitle}>{displayTitle}</span>
          <span className={`status-pill tone-${st.tone}`} style={{ height: 18, fontSize: 10.5, flexShrink: 0 }}>
            <span className="status-dot" />
            {st.label}
          </span>
        </div>
        <div className="session-row-meta">
          <span>{shortMissionCode(m.id)}</span>
          <span>·</span>
          <span>{formatRelativeTime(m.updatedAt)}</span>
        </div>
      </button>
    );
  };

  return (
    <div className="full-view" data-testid="mission-center">
      <div className="view-header">
        <div>
          <h1 className="view-title">自动任务</h1>
          <p className="view-subtitle">
            基于持久化 MissionManager 队列，支持暂停、恢复、取消、重试与执行审计回溯。
          </p>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className="btn" onClick={() => void loadMissions()}>
            <IconRefresh size={13} /> 刷新
          </button>
          <button
            type="button"
            className="btn btn-primary"
            data-testid="mission-new-toggle"
            onClick={() => setCreating((v) => !v)}
          >
            <IconPlus size={13} /> 新建任务
          </button>
        </div>
      </div>

      {creating ? (
        <form
          onSubmit={(e) => void handleCreate(e)}
          style={{ padding: "12px 24px", borderBottom: "1px solid var(--border-subtle)", display: "flex", flexDirection: "column", gap: 8, background: "var(--bg-sidebar)" }}
        >
          <div style={{ display: "flex", gap: 8 }}>
            <input
              className="field-input"
              style={{ width: 260 }}
              placeholder="任务名称（如：夜间回归测试）"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
            <input
              className="field-input"
              style={{ flex: 1 }}
              placeholder="完整任务目标描述（必填）"
              data-testid="mission-desc-input"
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
            />
            <button type="submit" className="btn btn-primary" data-testid="mission-submit-btn">
              创建入队
            </button>
          </div>
        </form>
      ) : null}

      <div className="split-view">
        <div className="split-left">
          <input
            type="search"
            className="sidebar-search"
            placeholder="搜索任务名称、描述或编号…"
            aria-label="搜索 Mission"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          <div className="mission-filter-tabs" role="tablist" aria-label="任务状态筛选">
            {(["all", "active", "failed"] as const).map((f) => (
              <button
                key={f}
                type="button"
                role="tab"
                aria-selected={filter === f}
                className={`mission-filter-btn ${filter === f ? "active" : ""}`}
                onClick={() => setFilter(f)}
              >
                {f === "all"
                  ? `全部 (${missions.length})`
                  : f === "active"
                    ? `进行中${activeCount > 0 ? ` (${activeCount})` : ""}`
                    : `异常${failedCount > 0 ? ` (${failedCount})` : ""}`}
              </button>
            ))}
          </div>

          {visibleMissions.length === 0 ? (
            <div className="empty-state">暂无自动任务记录</div>
          ) : filter === "all" && activeGroup.length > 0 && historyGroup.length > 0 ? (
            <>
              <div className="mission-group-label" data-testid="mission-group-active">
                进行中 · {activeGroup.length}
              </div>
              {activeGroup.map(renderMissionRow)}
              <div className="mission-group-label" data-testid="mission-group-history">
                历史任务 · {historyGroup.length}
              </div>
              {historyGroup.map(renderMissionRow)}
            </>
          ) : (
            visibleMissions.map(renderMissionRow)
          )}
        </div>

        <div className="split-right">
          {!detail || detail.mission.id !== selectedId ? (
            <div className="empty-state">选择左侧 Mission 查看任务详情与执行日志</div>
          ) : (
            <>
              <div className="section-card">
                <div className="row-between">
                  <div>
                    <h2 style={{ margin: 0, fontSize: 16 }}>{formatMissionDisplayTitle(detail.mission)}</h2>
                    <div style={{ fontSize: 12, color: "var(--text-tertiary)", fontFamily: "var(--font-mono)" }}>
                      {shortMissionCode(detail.mission.id)} · 会话 {detail.mission.sessionId}
                    </div>
                  </div>
                  <span className={`status-pill tone-${statusMeta(detail.mission.status).tone}`}>
                    <span className="status-dot" />
                    {statusMeta(detail.mission.status).label}
                  </span>
                </div>

                <p style={{ margin: 0, fontSize: 13.5, color: "var(--text-secondary)" }}>
                  {detail.mission.description}
                </p>

                {detail.mission.error ? (
                  <div className="notice-banner err">
                    <strong>[{detail.mission.error.code}]</strong>
                    <span>{detail.mission.error.message}</span>
                  </div>
                ) : null}

                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  {["queued", "running", "blocked"].includes(detail.mission.status) ? (
                    <button type="button" className="btn" onClick={() => void handleAction(detail.mission.id, "pause")}>
                      暂停任务
                    </button>
                  ) : null}
                  {detail.mission.status === "paused" ? (
                    <button type="button" className="btn btn-primary" onClick={() => void handleAction(detail.mission.id, "resume")}>
                      恢复执行
                    </button>
                  ) : null}
                  {!["succeeded", "exhausted", "failed", "canceled"].includes(detail.mission.status) ? (
                    <button type="button" className="btn btn-danger" onClick={() => void handleAction(detail.mission.id, "cancel")}>
                      取消任务
                    </button>
                  ) : (
                    <button type="button" className="btn btn-primary" onClick={() => void handleAction(detail.mission.id, "retry")}>
                      重新创建重试
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn"
                    onClick={() => onJumpToSession(detail.mission.sessionId)}
                  >
                    定位关联会话
                  </button>
                </div>
              </div>

              <div className="section-card">
                <div className="field-label">执行日志与状态变迁（{detail.events.length} 条）</div>
                {detail.events.length === 0 ? (
                  <div className="empty-state">暂无事件日志</div>
                ) : (
                  <div className="timeline-list">
                    {detail.events.map((ev, idx) => {
                      const dataObj = (ev.data && typeof ev.data === "object" ? ev.data : {}) as Record<string, unknown>;
                      const summary =
                        typeof dataObj.message === "string"
                          ? dataObj.message
                          : typeof dataObj.reason === "string"
                            ? dataObj.reason
                            : typeof dataObj.status === "string"
                              ? `状态变更 → ${dataObj.status}`
                              : null;
                      const isExpanded = expandedEventIdx === idx;
                      return (
                        <div key={idx} className="timeline-item">
                          <div className="timeline-item-head">
                            <span className="timeline-item-title">{ev.type}</span>
                            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                              <span style={{ fontSize: 11, color: "var(--text-tertiary)" }}>
                                {formatRelativeTime(ev.timestamp)}
                              </span>
                              <button
                                type="button"
                                className="text-btn"
                                onClick={() => setExpandedEventIdx(isExpanded ? null : idx)}
                              >
                                {isExpanded ? "收起 JSON" : "查看明细"}
                              </button>
                            </div>
                          </div>
                          {summary ? (
                            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>{summary}</div>
                          ) : null}
                          {isExpanded ? (
                            <pre className="code-pre" style={{ background: "var(--bg-code)", padding: 8, borderRadius: 6 }}>
                              {JSON.stringify(ev.data, null, 2)}
                            </pre>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
