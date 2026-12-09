import React, { useState } from "react";
import type { DesktopApprovalDecision, DesktopApprovalItem } from "@protocol";
import { IconShield } from "./Icons";

interface ApprovalCardProps {
  approval: DesktopApprovalItem;
  onResolve: (requestId: string, decision: DesktopApprovalDecision) => Promise<void> | void;
}

const RISK_LABEL: Record<DesktopApprovalItem["riskLevel"], string> = {
  high: "高风险 · 可能不可撤销",
  medium: "中风险 · 写入/变更",
  low: "常规确认",
};

const RISK_IMPACT: Record<DesktopApprovalItem["riskLevel"], string> = {
  high: "可能修改系统状态、执行外部命令或不可逆删除，请仔细核对参数后再决定。",
  medium: "将对工作区文件或本地配置产生修改，操作完成后可通过 Git/备份核查。",
  low: "常规受控工具调用，经由后端 Guard 策略请求确认。",
};

function extractCommandPreview(approval: DesktopApprovalItem): string {
  const args = approval.arguments as Record<string, unknown> | undefined;
  const cmd = args?.command ?? args?.cmd;
  if (typeof cmd === "string" && cmd.trim()) return cmd.trim();
  if (approval.argSummary && approval.argSummary.trim()) return approval.argSummary.trim();
  return `${approval.toolName}(${JSON.stringify(args ?? {})})`;
}

export const ApprovalCard: React.FC<ApprovalCardProps> = ({ approval, onResolve }) => {
  const [submitting, setSubmitting] = useState(false);
  const [showRawJson, setShowRawJson] = useState(false);
  const isHighRisk = approval.riskLevel === "high";
  const commandPreview = extractCommandPreview(approval);

  const handleDecision = async (decision: DesktopApprovalDecision) => {
    setSubmitting(true);
    try {
      await onResolve(approval.requestId, decision);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className={`approval-card risk-${approval.riskLevel}`}
      role="alertdialog"
      aria-label={`工具授权请求 ${approval.toolName}`}
      data-testid={`approval-card-${approval.requestId}`}
    >
      <div className="approval-strip-head">
        <div className="approval-title">
          <IconShield size={14} />
          <span>待授权工具</span>
          <span className="tool-name-badge">{approval.toolName}</span>
        </div>
        <span className={`risk-pill ${approval.riskLevel}`}>
          {RISK_LABEL[approval.riskLevel]}
        </span>
      </div>

      <div className="approval-strip-cmd" data-testid={`approval-cmd-${approval.requestId}`}>
        $ {commandPreview}
      </div>

      <div className="approval-strip-foot">
        <div className="approval-foot-meta">
          <div className="approval-reason">{approval.reason}</div>
          <div className="approval-impact-meta">
            <span><strong>影响说明：</strong>{RISK_IMPACT[approval.riskLevel]}</span>
          </div>
        </div>
        <div className="approval-actions">
          <button
            type="button"
            className="text-btn"
            data-testid={`approval-toggle-json-${approval.requestId}`}
            onClick={() => setShowRawJson((v) => !v)}
          >
            {showRawJson ? "收起参数" : "参数明细"}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={submitting}
            data-testid={`approval-deny-${approval.requestId}`}
            onClick={() => void handleDecision("deny")}
          >
            拒绝执行
          </button>
          {isHighRisk ? null : (
            <button
              type="button"
              className="btn"
              disabled={submitting}
              title={`本会话内不再询问 ${approval.toolName}`}
              data-testid={`approval-allow-session-${approval.requestId}`}
              onClick={() => void handleDecision("allow_session")}
            >
              本会话允许
            </button>
          )}
          <button
            type="button"
            className={isHighRisk ? "btn btn-high-risk-confirm" : "btn btn-primary"}
            disabled={submitting}
            data-testid={`approval-allow-${approval.requestId}`}
            onClick={() => void handleDecision("allow")}
          >
            {isHighRisk ? "确认高风险执行" : "批准本次执行"}
          </button>
        </div>
      </div>

      {showRawJson ? (
        <div className="approval-args-box" data-testid={`approval-raw-json-${approval.requestId}`}>
          <div className="tool-section-label" style={{ marginBottom: 4 }}>
            待执行参数明细（严格经由后端 Guard 校验）
          </div>
          <pre className="code-pre">{JSON.stringify(approval.arguments, null, 2)}</pre>
        </div>
      ) : null}
    </div>
  );
};
