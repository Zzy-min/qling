import React, { useState } from "react";
import type { DesktopMessagePartToolCall } from "@protocol";
import { basenameOf, formatDuration, statusMeta } from "../lib/format";
import { IconChevronDown, IconChevronRight, IconFile, IconTerminal } from "./Icons";

interface ToolCallCardProps {
  toolCall: DesktopMessagePartToolCall;
  onRetry?: () => void;
  onOpenFile?: (path: string) => void;
}

const FILE_PATH_TOOLS = new Set(["write", "read", "patch", "anchored_edit"]);

function extractToolFilePath(toolCall: DesktopMessagePartToolCall): string | null {
  if (toolCall.status !== "succeeded" || toolCall.isError) return null;
  const args = toolCall.args ?? {};
  if (FILE_PATH_TOOLS.has(toolCall.toolName)) {
    const p = args.path ?? args.filePath ?? args.file_path ?? args.target;
    if (typeof p === "string" && p.trim()) return p.trim();
  }
  if (typeof toolCall.output === "string" && toolCall.output.length > 0) {
    const m = /(?:["'`])([^"'`\r\n]+?\.(?:pdf|docx|pptx|xlsx|md|markdown|html|csv|json|png|svg))(?:["'`])|((?:[A-Za-z]:\\|[\w./-]+\/)[\w./\\-]+?\.(?:pdf|docx|pptx|xlsx|md|markdown|html|csv|png|svg))/i.exec(
      toolCall.output
    );
    const hit = (m?.[1] || m?.[2] || "").trim();
    if (hit) return hit;
  }
  return null;
}

export const ToolCallCard: React.FC<ToolCallCardProps> = ({ toolCall, onRetry, onOpenFile }) => {
  const [expanded, setExpanded] = useState(toolCall.status === "failed");
  const st = statusMeta(toolCall.status);
  const deliverablePath = onOpenFile ? extractToolFilePath(toolCall) : null;

  return (
    <div
      className={`tool-card status-${toolCall.status}`}
      data-testid={`tool-card-${toolCall.toolName}`}
    >
      <div className="tool-card-head-row" style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <button
          type="button"
          className="tool-card-head"
          style={{ flex: 1, minWidth: 0 }}
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <div className="tool-card-left">
            {expanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
            <IconTerminal size={13} />
            <span className="tool-name-badge">{toolCall.toolName}</span>
            <span className="tool-summary" title={toolCall.summary}>
              {toolCall.summary || "(无参数)"}
            </span>
          </div>

          <div className="tool-card-right">
            {toolCall.durationMs ? <span>{formatDuration(toolCall.durationMs)}</span> : null}
            <span className={`status-pill tone-${st.tone} ${st.pulsing ? "pulse" : ""}`}>
              <span className="status-dot" />
              <span>{st.label}</span>
            </span>
          </div>
        </button>

        {deliverablePath && onOpenFile ? (
          <button
            type="button"
            className="tool-deliverable-pill"
            data-testid="tool-deliverable-pill"
            title={`在侧边栏预览 ${deliverablePath}`}
            onClick={() => onOpenFile(deliverablePath)}
          >
            <IconFile size={11} />
            <span>{basenameOf(deliverablePath)}</span>
          </button>
        ) : null}
      </div>

      {expanded ? (
        <div className="tool-card-body">
          <div>
            <div className="tool-section-label">输入参数</div>
            <pre className="code-pre">{JSON.stringify(toolCall.args ?? {}, null, 2)}</pre>
          </div>
          {toolCall.output !== undefined ? (
            <div>
              <div className="row-between">
                <span className="tool-section-label">
                  {toolCall.isError ? "执行异常输出" : "执行结果预览"}
                </span>
                {toolCall.isError && onRetry ? (
                  <button type="button" className="text-btn" onClick={onRetry}>
                    重新生成重试
                  </button>
                ) : null}
              </div>
              <pre
                className="code-pre"
                style={toolCall.isError ? { color: "var(--status-err)" } : undefined}
              >
                {toolCall.output || "(无输出)"}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};
