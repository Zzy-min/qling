import React, { useState } from "react";
import type { DesktopComputerUseStatus } from "@protocol";
import {
  ComputerUseLiveCanvas,
  formatActionSummary,
  type ComputerUseLiveExecutionState,
} from "./ComputerUseLiveCanvas";
import { IconShield } from "./Icons";
import "../styles/computer-use-live.css";

export type DesktopComputerUseStatusLive = DesktopComputerUseStatus & {
  activeExecution?: ComputerUseLiveExecutionState;
};

export interface ComputerUseMiniPipProps {
  liveState: DesktopComputerUseStatusLive | null;
  minimized: boolean;
  onToggleMinimized: () => void;
  onDismiss: () => void;
  onExpandToWorkspace: () => void;
  onTakeover: () => void;
}

export const ComputerUseMiniPip: React.FC<ComputerUseMiniPipProps> = ({
  liveState,
  minimized,
  onToggleMinimized,
  onDismiss,
  onExpandToWorkspace,
  onTakeover,
}) => {
  const [expanded, setExpanded] = useState(false);

  const exec = liveState?.activeExecution;
  const frame = liveState?.latestFrame ?? null;
  const isRunning = Boolean(exec?.active);

  if (!liveState || (!isRunning && !frame)) {
    return null;
  }

  const currentAction = exec?.currentAction ?? exec?.recentActions.at(-1) ?? null;
  const stepText = currentAction
    ? formatActionSummary(currentAction)
    : liveState.lastAction || "等待后台画面…";
  const windowTitle = frame?.windowTitle ?? liveState.target?.title ?? "后台窗口";

  if (minimized) {
    return (
      <button
        type="button"
        className="cua-pip-pill"
        data-testid="cua-pip-pill"
        onClick={onToggleMinimized}
        title="展开后台实时画面预览"
      >
        <span className="cua-bg-badge" style={{ padding: "1px 6px" }}>
          <span className="cua-pulse-dot" />
          <span>{isRunning ? "后台执行中" : "后台预览"}</span>
        </span>
        <span style={{ maxWidth: 160, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {windowTitle}
        </span>
      </button>
    );
  }

  return (
    <aside
      className={`cua-pip-dock ${expanded ? "expanded" : ""}`}
      data-testid="cua-mini-pip"
      aria-label="后台实时执行画面预览"
    >
      <div className="cua-pip-header">
        <div className="cua-pip-title-wrap">
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span className="cua-bg-badge">
              <span className="cua-pulse-dot" />
              <span>{isRunning ? "后台实时执行 · 不影响鼠标" : "后台执行预览"}</span>
            </span>
          </div>
          <span className="cua-pip-window-title" title={windowTitle}>
            {windowTitle}
            {exec?.recentActions.length ? ` · ${exec.recentActions.length} 步` : ""}
          </span>
        </div>

        <div className="cua-pip-actions">
          <button
            type="button"
            className="btn"
            style={{ height: 24, padding: "0 7px", fontSize: 11 }}
            onClick={() => setExpanded((v) => !v)}
            title={expanded ? "缩小预览窗" : "放大预览窗"}
          >
            {expanded ? "缩小" : "放大"}
          </button>
          <button
            type="button"
            className="btn"
            style={{ height: 24, padding: "0 7px", fontSize: 11 }}
            onClick={onToggleMinimized}
            data-testid="cua-pip-minimize-btn"
            title="收起为悬浮胶囊"
          >
            收起
          </button>
          {!isRunning ? (
            <button
              type="button"
              className="btn"
              style={{ height: 24, padding: "0 7px", fontSize: 11 }}
              onClick={onDismiss}
              data-testid="cua-pip-close-btn"
              title="关闭预览"
            >
              ×
            </button>
          ) : null}
        </div>
      </div>

      <div className="cua-pip-body">
        {frame ? (
          <ComputerUseLiveCanvas
            frame={frame}
            activeAction={currentAction}
            showOverlay={true}
            compact={true}
          />
        ) : (
          <div className="empty-state" style={{ padding: "32px 12px", fontSize: 12 }}>
            正在获取后台窗口首帧…
          </div>
        )}
      </div>

      <div className="cua-pip-footer">
        <span className="cua-pip-step-text" title={stepText}>
          {stepText}
        </span>
        <div className="cua-pip-actions">
          <button
            type="button"
            className="btn"
            style={{ height: 24, padding: "0 8px", fontSize: 11 }}
            onClick={onExpandToWorkspace}
            data-testid="cua-pip-expand-btn"
          >
            全屏查看
          </button>
          {isRunning ? (
            <button
              type="button"
              className="btn btn-danger"
              style={{ height: 24, padding: "0 8px", fontSize: 11 }}
              onClick={onTakeover}
              data-testid="cua-pip-takeover-btn"
            >
              <IconShield size={11} /> 接管
            </button>
          ) : null}
        </div>
      </div>
    </aside>
  );
};
