import React, { useCallback, useEffect, useState } from "react";
import type { DesktopApprovalDecision, DesktopApprovalItem, DesktopPermissionMode } from "@protocol";
import type { DesktopBridgeClient } from "../lib/desktop-client";
import { formatRelativeTime } from "../lib/format";
import { ApprovalCard } from "./ApprovalCard";
import { IconRefresh } from "./Icons";

interface ApprovalsViewProps {
  client: DesktopBridgeClient;
  pendingApprovals: DesktopApprovalItem[];
  permissionMode: DesktopPermissionMode;
  onResolveApproval: (requestId: string, decision: DesktopApprovalDecision) => Promise<void>;
  onChangePermissionMode: (mode: DesktopPermissionMode) => Promise<void>;
  embedded?: boolean;
}

export const ApprovalsView: React.FC<ApprovalsViewProps> = ({
  client,
  pendingApprovals,
  permissionMode,
  onResolveApproval,
  onChangePermissionMode,
  embedded = false,
}) => {
  const [auditItems, setAuditItems] = useState<DesktopApprovalItem[]>([]);
  const [rules, setRules] = useState<Array<{ toolPattern: string; decision: string; reason: string | null }>>([]);

  const loadData = useCallback(async () => {
    try {
      const [auditRes, permRes] = await Promise.all([
        client.rpc<{ items: DesktopApprovalItem[] }>("approval.audit", { limit: 100 }),
        client.rpc<{ rules: Array<{ toolPattern: string; decision: string; reason: string | null }> }>("permissions.get"),
      ]);
      setAuditItems(auditRes.items ?? []);
      setRules(permRes.rules ?? []);
    } catch {
      // ignore load failure
    }
  }, [client]);

  useEffect(() => {
    void loadData();
  }, [loadData, pendingApprovals.length]);

  return (
    <div className={embedded ? "approvals-embedded" : "full-view"} data-testid="approvals-view">
      {embedded ? (
        <div className="approvals-embedded-bar">
          <div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
            高风险工具调用经后端 Guard / ApprovalGate 强阻断，支持人工授权与审计追溯。
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexShrink: 0 }}>
            <select
              className="composer-select"
              aria-label="全局默认权限模式"
              value={permissionMode}
              onChange={(e) => void onChangePermissionMode(e.target.value as DesktopPermissionMode)}
            >
              <option value="ask">默认策略：敏感操作询问 (ask)</option>
              <option value="allow">默认策略：自动允许 (allow)</option>
              <option value="deny">默认策略：默认拒绝 (deny)</option>
            </select>
            <button type="button" className="btn" onClick={() => void loadData()}>
              <IconRefresh size={13} /> 刷新审计
            </button>
          </div>
        </div>
      ) : (
        <div className="view-header">
          <div>
            <h1 className="view-title">工具调用授权与审计中心</h1>
            <p className="view-subtitle">
              所有高风险工具调用均通过后端 Guard 与 ApprovalGate 强阻断，GUI 仅用于显式人工授权与可追溯审计。
            </p>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <select
              className="composer-select"
              aria-label="全局默认权限模式"
              value={permissionMode}
              onChange={(e) => void onChangePermissionMode(e.target.value as DesktopPermissionMode)}
            >
              <option value="ask">默认策略：敏感操作询问 (ask)</option>
              <option value="allow">默认策略：自动允许 (allow)</option>
              <option value="deny">默认策略：默认拒绝 (deny)</option>
            </select>
            <button type="button" className="btn" onClick={() => void loadData()}>
              <IconRefresh size={13} /> 刷新审计
            </button>
          </div>
        </div>
      )}

      <div className="split-view">
        <div className="split-left" style={{ width: "clamp(280px, 34%, 380px)" }}>
          <div className="field-label" style={{ padding: "4px 6px" }}>
            待处理授权请求（{pendingApprovals.length}）
          </div>
          {pendingApprovals.length === 0 ? (
            <div className="empty-state">当前无待审批操作</div>
          ) : (
            pendingApprovals.map((item) => (
              <ApprovalCard
                key={item.requestId}
                approval={item}
                onResolve={onResolveApproval}
              />
            ))
          )}

          <div className="field-label" style={{ padding: "12px 6px 4px" }}>
            后端安全策略规则（{rules.length}）
          </div>
          {rules.length === 0 ? (
            <div className="empty-state" style={{ padding: 12 }}>
              当前遵循默认策略 <code>{permissionMode}</code>，未配置额外覆盖规则。
            </div>
          ) : (
            rules.map((r, i) => (
              <div key={i} className="timeline-item">
                <div className="row-between">
                  <code>{r.toolPattern}</code>
                  <span className={`status-pill tone-${r.decision === "deny" ? "err" : r.decision === "ask" ? "warn" : "ok"}`}>
                    {r.decision}
                  </span>
                </div>
                {r.reason ? <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>{r.reason}</div> : null}
              </div>
            ))
          )}
        </div>

        <div className="split-right">
          <div className="field-label">历史授权审计记录（{auditItems.length} 条）</div>
          {auditItems.length === 0 ? (
            <div className="empty-state">暂无历史授权记录</div>
          ) : (
            <div className="timeline-list">
              {auditItems.map((item) => (
                <div key={`${item.requestId}-${item.resolvedAt}`} className="timeline-item">
                  <div className="timeline-item-head">
                    <div className="audit-item-main">
                      <span className="tool-name-badge">{item.toolName}</span>
                      <span className="timeline-item-title" title={item.argSummary}>{item.argSummary}</span>
                    </div>
                    <span className={`status-pill tone-${item.status === "allowed" ? "ok" : "err"}`}>
                      {item.status === "allowed" ? "已批准" : "已拒绝"}
                    </span>
                  </div>
                  <div className="timeline-item-meta">
                    <span>会话 {item.sessionId}</span>
                    <span>·</span>
                    <span>{formatRelativeTime(item.resolvedAt ?? item.timestamp)}</span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--text-secondary)", overflowWrap: "anywhere" }}>{item.reason}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
