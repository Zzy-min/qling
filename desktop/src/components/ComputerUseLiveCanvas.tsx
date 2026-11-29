import React from "react";
import type { DesktopComputerUseFrame } from "@protocol";
import "../styles/computer-use-live.css";

export interface ComputerUseLiveBbox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ComputerUseLiveActionOverlay {
  id: string;
  action: string;
  phase: "start" | "end";
  status: "running" | "succeeded" | "failed";
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  elementIndex?: number;
  elementLabel?: string;
  elementBbox?: ComputerUseLiveBbox;
  keys?: string;
  textPreview?: string;
  batchIndex?: number;
  batchTotal?: number;
  verdict?: string;
  durationMs?: number;
  timestamp: number;
}

export interface ComputerUseLiveExecutionState {
  active: boolean;
  sessionId?: string;
  runId?: string;
  deliveryMode: "background";
  currentAction: ComputerUseLiveActionOverlay | null;
  recentActions: ComputerUseLiveActionOverlay[];
  startedAt?: number;
  updatedAt: number;
}

export interface ComputerUseLiveCanvasProps {
  frame: DesktopComputerUseFrame;
  activeAction?: ComputerUseLiveActionOverlay | null;
  showOverlay?: boolean;
  compact?: boolean;
}

export function formatActionSummary(action: ComputerUseLiveActionOverlay): string {
  const stepTag = action.batchIndex && action.batchTotal ? ` [${action.batchIndex}/${action.batchTotal}]` : "";
  if (action.action === "drag" && action.x !== undefined && action.y !== undefined && action.toX !== undefined && action.toY !== undefined) {
    return `拖拽 (${action.x},${action.y} → ${action.toX},${action.toY})${stepTag}`;
  }
  if (["click", "double_click", "right_click", "middle_click"].includes(action.action)) {
    const verb = action.action === "double_click" ? "双击" : action.action === "right_click" ? "右键" : "点击";
    if (action.elementLabel) return `${verb}「${action.elementLabel.slice(0, 22)}」${stepTag}`;
    if (action.x !== undefined && action.y !== undefined) return `${verb} (${action.x}, ${action.y})${stepTag}`;
    return `${verb}${stepTag}`;
  }
  if (action.action === "type" || action.action === "set_value") {
    return `输入 ${action.textPreview ? `「${action.textPreview}」` : ""}${stepTag}`.trim();
  }
  if (action.action === "key") {
    return `按键 ${action.keys ?? ""}${stepTag}`.trim();
  }
  if (action.action === "restore_window") {
    return "无焦点恢复窗口";
  }
  return `${action.action}${stepTag}`;
}

export const ComputerUseLiveCanvas: React.FC<ComputerUseLiveCanvasProps> = ({
  frame,
  activeAction = null,
  showOverlay = true,
  compact = false,
}) => {
  const w = Math.max(1, frame.width || 1);
  const h = Math.max(1, frame.height || 1);

  const hasPoint = activeAction && typeof activeAction.x === "number" && typeof activeAction.y === "number";
  const hasDrag =
    hasPoint &&
    activeAction?.action === "drag" &&
    typeof activeAction.toX === "number" &&
    typeof activeAction.toY === "number";

  const cursorX = hasDrag && activeAction.phase === "end"
    ? activeAction.toX!
    : hasPoint
      ? activeAction.x!
      : undefined;
  const cursorY = hasDrag && activeAction.phase === "end"
    ? activeAction.toY!
    : hasPoint
      ? activeAction.y!
      : undefined;

  const isClick =
    hasPoint &&
    ["click", "double_click", "right_click", "middle_click"].includes(activeAction.action);
  const rippleColor = activeAction?.action === "right_click" ? "#f59e0b" : "#22d3ee";

  const hudText =
    activeAction?.action === "key" && activeAction.keys
      ? `⌨ ${activeAction.keys}`
      : (activeAction?.action === "type" || activeAction?.action === "set_value") && activeAction.textPreview
        ? `⌨ "${activeAction.textPreview}"`
        : null;

  return (
    <div
      className={`cua-live-canvas ${compact ? "compact" : "full"}`}
      data-testid="cua-live-canvas"
    >
      <div className="cua-live-stage-box">
        <img
          src={frame.dataUrl}
          alt={`窗口截图：${frame.windowTitle}`}
          className="cua-live-img"
          data-testid="cua-frame-img"
        />

        {showOverlay && activeAction ? (
          <svg
            className="cua-live-overlay-svg"
            viewBox={`0 0 ${w} ${h}`}
            preserveAspectRatio="xMidYMid meet"
            data-testid="cua-live-overlay-svg"
            aria-hidden="true"
          >
            <defs>
              <marker
                id="cua-drag-arrow"
                markerWidth="10"
                markerHeight="10"
                refX="7"
                refY="3.5"
                orient="auto"
              >
                <polygon points="0 0, 8 3.5, 0 7" fill="#a78bfa" />
              </marker>
            </defs>

            {/* Target UIA Element Bounding Box */}
            {activeAction.elementBbox ? (
              <g data-testid="cua-overlay-bbox">
                <rect
                  x={activeAction.elementBbox.x}
                  y={activeAction.elementBbox.y}
                  width={activeAction.elementBbox.width}
                  height={activeAction.elementBbox.height}
                  rx={4}
                  fill="rgba(139, 92, 246, 0.16)"
                  stroke="#a78bfa"
                  strokeWidth={Math.max(2, Math.round(w / 450))}
                />
              </g>
            ) : null}

            {/* Drag Trajectory Arrow */}
            {hasDrag ? (
              <g data-testid="cua-overlay-drag">
                <circle
                  cx={activeAction.x}
                  cy={activeAction.y}
                  r={Math.max(5, Math.round(w / 160))}
                  fill="#22d3ee"
                  fillOpacity={0.9}
                />
                <line
                  x1={activeAction.x}
                  y1={activeAction.y}
                  x2={activeAction.toX}
                  y2={activeAction.toY}
                  stroke="#a78bfa"
                  strokeWidth={Math.max(3, Math.round(w / 320))}
                  strokeDasharray="10 6"
                  markerEnd="url(#cua-drag-arrow)"
                  className="cua-drag-line"
                />
                <circle
                  cx={activeAction.toX}
                  cy={activeAction.toY}
                  r={Math.max(6, Math.round(w / 140))}
                  fill="none"
                  stroke="#a78bfa"
                  strokeWidth={Math.max(2, Math.round(w / 400))}
                />
              </g>
            ) : null}

            {/* Click Ripple Rings */}
            {isClick ? (
              <g key={`${activeAction.id}-${activeAction.phase}`} data-testid="cua-overlay-ripple">
                <circle
                  cx={activeAction.x}
                  cy={activeAction.y}
                  r={8}
                  fill="none"
                  stroke={rippleColor}
                  className="cua-click-ripple"
                />
                {activeAction.action === "double_click" ? (
                  <circle
                    cx={activeAction.x}
                    cy={activeAction.y}
                    r={14}
                    fill="none"
                    stroke={rippleColor}
                    strokeOpacity={0.6}
                    strokeWidth={2}
                  />
                ) : null}
              </g>
            ) : null}

            {/* Animated Virtual AI Cursor (distinct from OS cursor) */}
            {cursorX !== undefined && cursorY !== undefined ? (
              <g
                className="cua-ai-cursor"
                transform={`translate(${cursorX}, ${cursorY})`}
                data-testid="cua-overlay-cursor"
              >
                <path
                  d="M0 0 L0 24 L6.5 18.5 L11.5 28 L15 26.2 L10 17 L18.5 17 Z"
                  fill="#8b5cf6"
                  stroke="#ffffff"
                  strokeWidth={1.8}
                  strokeLinejoin="round"
                />
                <rect x={16} y={18} width={28} height={16} rx={8} fill="#111827" stroke="#a78bfa" strokeWidth={1.2} />
                <text
                  x={30}
                  y={29.5}
                  textAnchor="middle"
                  fill="#f8fafc"
                  fontSize="10"
                  fontWeight="700"
                  fontFamily="ui-sans-serif, system-ui, sans-serif"
                >
                  AI
                </text>
              </g>
            ) : null}
          </svg>
        ) : null}
      </div>

      {/* Floating Keystroke / Text HUD Pill */}
      {showOverlay && hudText ? (
        <div className="cua-live-hud-pill" data-testid="cua-live-hud-pill">
          {hudText}
        </div>
      ) : null}
    </div>
  );
};
