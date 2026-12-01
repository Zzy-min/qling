import React, { useCallback, useEffect, useState } from "react";
import type {
  DesktopComputerUseStatus,
  DesktopComputerUseWindow,
} from "@protocol";
import type { DesktopBridgeClient } from "../lib/desktop-client";
import {
  ComputerUseLiveCanvas,
  formatActionSummary,
  type ComputerUseLiveActionOverlay,
  type ComputerUseLiveExecutionState,
} from "./ComputerUseLiveCanvas";
import { IconRefresh, IconShield, IconStop, IconWindow } from "./Icons";
import "../styles/computer-use-live.css";

type DesktopComputerUseStatusLive = DesktopComputerUseStatus & {
  activeExecution?: ComputerUseLiveExecutionState;
};

interface ComputerUseWorkspaceProps {
  client: DesktopBridgeClient;
  activeSessionId: string;
  liveState: DesktopComputerUseStatusLive | null;
  onStateUpdated: (state: DesktopComputerUseStatus) => void;
  onToast: (text: string, level?: "info" | "warn" | "error") => void;
}

const MODE_LABELS: Record<DesktopComputerUseStatus["mode"], { label: string; tone: "idle" | "info" | "warn" | "ok" | "err" }> = {
  idle: { label: "待机", tone: "idle" },
  observing: { label: "单帧观察", tone: "info" },
  streaming: { label: "实时画面流", tone: "ok" },
  paused: { label: "已暂停", tone: "warn" },
  takeover: { label: "人工接管中", tone: "warn" },
  error: { label: "驱动异常", tone: "err" },
};

function formatClock(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export const ComputerUseWorkspace: React.FC<ComputerUseWorkspaceProps> = ({
  client,
  activeSessionId,
  liveState,
  onStateUpdated,
  onToast,
}) => {
  const [windows, setWindows] = useState<DesktopComputerUseWindow[]>([]);
  const [selectedWin, setSelectedWin] = useState<DesktopComputerUseWindow | null>(liveState?.target ?? null);
  const [intervalMs, setIntervalMs] = useState<number>(liveState?.intervalMs ?? 1200);
  const [showOverlay, setShowOverlay] = useState<boolean>(true);
  const [selectedActionId, setSelectedActionId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadStatus = useCallback(async () => {
    try {
      const status = await client.rpc<DesktopComputerUseStatus>("computerUse.status");
      onStateUpdated(status);
      if (status.target) setSelectedWin(status.target);
      if (status.driverAvailable) {
        const res = await client.rpc<{ windows: DesktopComputerUseWindow[]; state: DesktopComputerUseStatus }>(
          "computerUse.listWindows"
        );
        setWindows(res.windows);
        onStateUpdated(res.state);
        if (!status.target && res.windows.length > 0) {
          setSelectedWin(res.windows[0]);
        }
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  }, [client, onStateUpdated, onToast]);

  const loadWindows = useCallback(async () => {
    setBusy(true);
    try {
      const res = await client.rpc<{ windows: DesktopComputerUseWindow[]; state: DesktopComputerUseStatus }>(
        "computerUse.listWindows"
      );
      setWindows(res.windows);
      onStateUpdated(res.state);
      if (!selectedWin && res.windows.length > 0) {
        setSelectedWin(res.windows[0]);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  }, [client, onStateUpdated, onToast, selectedWin]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    if (liveState?.target) {
      setSelectedWin(liveState.target);
    }
  }, [liveState?.target]);

  const handleCaptureOnce = async (target = selectedWin) => {
    if (!target) {
      onToast("请先从左侧选择一个目标桌面窗口", "warn");
      return;
    }
    setBusy(true);
    try {
      const res = await client.rpc<{ state: DesktopComputerUseStatus }>("computerUse.capture", {
        pid: target.pid,
        windowId: target.windowId,
        windowTitle: target.title,
        appName: target.appName,
      });
      onStateUpdated(res.state);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };

  const handleStartStream = async () => {
    if (!selectedWin) {
      onToast("请先从左侧选择一个目标桌面窗口", "warn");
      return;
    }
    setBusy(true);
    try {
      const state = await client.rpc<DesktopComputerUseStatus>("computerUse.startStream", {
        pid: selectedWin.pid,
        windowId: selectedWin.windowId,
        windowTitle: selectedWin.title,
        appName: selectedWin.appName,
        intervalMs,
      });
      onStateUpdated(state);
      onToast(`已开启节流实时画面流（${state.intervalMs}ms）`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };

  const handlePause = async () => {
    try {
      const state = await client.rpc<DesktopComputerUseStatus>("computerUse.pause");
      onStateUpdated(state);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleResume = async () => {
    try {
      const state = await client.rpc<DesktopComputerUseStatus>("computerUse.resume");
      onStateUpdated(state);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleStopStream = async () => {
    try {
      const state = await client.rpc<DesktopComputerUseStatus>("computerUse.stopStream");
      onStateUpdated(state);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleTakeover = async () => {
    try {
      const state = await client.rpc<DesktopComputerUseStatus>("computerUse.takeover", {
        sessionId: activeSessionId,
      });
      onStateUpdated(state);
      onToast("已人工接管：Runtime 已确认停止自动输入与画面流", "warn");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const modeMeta = MODE_LABELS[liveState?.mode ?? "idle"];
  const frame = liveState?.latestFrame ?? null;
  const activeExecution = liveState?.activeExecution;
  const recentActions = activeExecution?.recentActions ?? [];
  const displayedAction: ComputerUseLiveActionOverlay | null =
    (selectedActionId ? recentActions.find((a) => a.id === selectedActionId) : null) ??
    activeExecution?.currentAction ??
    recentActions.at(-1) ??
    null;

  return (
    <div className="full-view" data-testid="computer-use-workspace">
      <div className="view-header">
        <div>
          <h1 className="view-title">Computer Use 后台实时可视化工作区</h1>
          <p className="view-subtitle">
            严格后台无干扰执行（delivery_mode=background，绝不抢占前台鼠标与焦点），实时同步后端窗口画面与 AI 操作轨迹。
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <span className="cua-bg-badge" data-testid="cua-bg-nonintrusive-badge">
            <span className="cua-pulse-dot" />
            <span>{activeExecution?.active ? "后台实时执行中 · 不影响鼠标" : "后台无干扰模式就绪"}</span>
          </span>
          <span className={`status-pill tone-${modeMeta.tone} ${liveState?.streaming ? "pulse" : ""}`} data-testid="cua-mode-pill">
            <span className="status-dot" />
            <span>{modeMeta.label}</span>
          </span>
          <button
            type="button"
            className="btn"
            disabled={busy || !liveState?.driverAvailable}
            data-testid="cua-list-windows-btn"
            onClick={() => void loadWindows()}
          >
            <IconRefresh size={13} /> 枚举桌面窗口
          </button>
          <button
            type="button"
            className="btn btn-danger"
            data-testid="cua-takeover-btn"
            onClick={() => void handleTakeover()}
          >
            <IconShield size={13} /> 人工接管
          </button>
        </div>
      </div>

      {liveState && !liveState.driverAvailable ? (
        <div style={{ padding: "14px 24px" }}>
          <div className="notice-banner warn" data-testid="cua-driver-unavailable">
            <strong>未检测到本地 Computer Use 驱动</strong>
            <span>{liveState.lastError || "请设置 QLING_COMPUTER_USE_DRIVER_PATH 指向本机 cua-driver.exe 后重新连接。"}</span>
          </div>
        </div>
      ) : null}

      {liveState?.inputStoppedConfirmed ? (
        <div style={{ padding: "10px 24px 0" }}>
          <div className="notice-banner warn" data-testid="cua-takeover-confirmed">
            <strong>✓ Runtime 已确认停止自动输入</strong>
            <span>当前会话的自动执行与桌面画面流均已中止，你可以安全地手动操作目标应用。</span>
          </div>
        </div>
      ) : null}

      <div className="split-view">
        <div className="split-left">
          <div className="field-label" style={{ padding: "2px 6px" }}>
            桌面目标窗口（{windows.length}）
          </div>
          {windows.length === 0 ? (
            <div className="empty-state">
              点击右上角“枚举桌面窗口”获取当前本机可观察窗口列表。
            </div>
          ) : (
            windows.map((win) => {
              const isSelected = selectedWin?.pid === win.pid && selectedWin?.windowId === win.windowId;
              return (
                <button
                  key={`${win.pid}-${win.windowId}`}
                  type="button"
                  className={`session-row ${isSelected ? "active" : ""}`}
                  data-testid={`cua-window-${win.windowId}`}
                  onClick={() => {
                    setSelectedWin(win);
                    void handleCaptureOnce(win);
                  }}
                >
                  <div className="session-row-top">
                    <span className="session-row-title" title={win.title}>
                      <IconWindow size={12} /> {win.title}
                    </span>
                  </div>
                  <div className="session-row-meta">
                    <span>PID {win.pid}</span>
                    <span>·</span>
                    <span>#{win.windowId}</span>
                    {win.width && win.height ? (
                      <>
                        <span>·</span>
                        <span>{win.width}×{win.height}</span>
                      </>
                    ) : null}
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="split-right">
          <div className="section-card">
            <div className="row-between" style={{ flexWrap: "wrap", gap: 8 }}>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                <button
                  type="button"
                  className="btn"
                  disabled={busy || !selectedWin || !liveState?.driverAvailable}
                  data-testid="cua-capture-btn"
                  onClick={() => void handleCaptureOnce()}
                >
                  单帧抓拍
                </button>

                {!liveState?.streaming ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy || !selectedWin || !liveState?.driverAvailable}
                    data-testid="cua-start-stream-btn"
                    onClick={() => void handleStartStream()}
                  >
                    开启实时画面
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="btn"
                      data-testid="cua-pause-stream-btn"
                      onClick={() => void handlePause()}
                    >
                      暂停画面
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger"
                      data-testid="cua-stop-stream-btn"
                      onClick={() => void handleStopStream()}
                    >
                      <IconStop size={12} /> 停止画面
                    </button>
                  </>
                )}

                {liveState?.mode === "paused" && selectedWin ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    data-testid="cua-resume-stream-btn"
                    onClick={() => void handleResume()}
                  >
                    恢复画面流
                  </button>
                ) : null}

                <button
                  type="button"
                  className={`btn ${showOverlay ? "btn-primary" : ""}`}
                  data-testid="cua-toggle-overlay-btn"
                  onClick={() => setShowOverlay((v) => !v)}
                >
                  {showOverlay ? "轨迹标注：开" : "轨迹标注：关"}
                </button>
              </div>

              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <label className="field-label" htmlFor="cua-interval-select">刷新节流</label>
                <select
                  id="cua-interval-select"
                  className="composer-select"
                  value={intervalMs}
                  onChange={(e) => setIntervalMs(Number(e.target.value))}
                >
                  <option value={800}>800ms</option>
                  <option value={1200}>1.2s (推荐)</option>
                  <option value={2000}>2.0s</option>
                  <option value={3000}>3.0s</option>
                </select>
              </div>
            </div>

            {liveState?.lastError && liveState.driverAvailable ? (
              <div className="notice-banner err">{liveState.lastError}</div>
            ) : null}

            {frame ? (
              <div className="cua-stage" data-testid="cua-frame-stage">
                <div className="cua-frame-meta">
                  <span>
                    <strong>{frame.windowTitle}</strong> · {frame.width}×{frame.height} · UI 元素 {frame.elementCount}
                  </span>
                  <span style={{ fontFamily: "var(--font-mono)" }}>
                    {activeExecution?.active ? "Agent 实时流" : liveState?.streaming ? "实时流" : "静态快照"} · 捕获于 {formatClock(frame.capturedAt)} · #{frame.frameHash.slice(0, 8)}
                  </span>
                </div>
                <ComputerUseLiveCanvas
                  frame={frame}
                  activeAction={displayedAction}
                  showOverlay={showOverlay}
                  compact={false}
                />
              </div>
            ) : (
              <div className="empty-state" style={{ padding: "48px 16px" }}>
                尚未捕获真实窗口画面。当 Agent 在对话中调用 computer_use 时，后台画面将自动实时同步至此；你也可以手动枚举并选择目标窗口。
              </div>
            )}

            {recentActions.length > 0 ? (
              <div style={{ marginTop: 10 }} data-testid="cua-action-timeline">
                <div className="row-between" style={{ marginBottom: 4 }}>
                  <span className="field-label">后台操作轨迹（最近 {recentActions.length} 步）</span>
                  {selectedActionId ? (
                    <button
                      type="button"
                      className="btn"
                      style={{ height: 22, padding: "0 8px", fontSize: 11 }}
                      onClick={() => setSelectedActionId(null)}
                    >
                      跟随最新步骤
                    </button>
                  ) : null}
                </div>
                <div className="cua-action-feed">
                  {[...recentActions].reverse().map((act) => {
                    const isSelected = displayedAction?.id === act.id;
                    const tone =
                      act.status === "failed" ? "err" : act.status === "running" ? "info" : "ok";
                    return (
                      <button
                        key={act.id}
                        type="button"
                        className={`cua-action-row ${isSelected ? "selected" : ""}`}
                        onClick={() => setSelectedActionId(act.id)}
                      >
                        <span className="cua-action-row-main">
                          <span className={`status-pill tone-${tone}`} style={{ padding: "1px 6px", fontSize: 10.5 }}>
                            {act.status === "running" ? "执行中" : act.status === "failed" ? "失败" : "完成"}
                          </span>
                          <span>{formatActionSummary(act)}</span>
                        </span>
                        <span className="cua-action-row-meta">
                          {act.durationMs !== undefined ? `${act.durationMs}ms · ` : ""}
                          {formatClock(act.timestamp)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
};
