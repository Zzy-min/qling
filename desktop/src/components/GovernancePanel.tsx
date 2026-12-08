import React from "react";

export interface GovernancePanelPosture {
  killSwitchActive: boolean;
  sandboxKind: string;
  a2aProtocolVersion: string;
}

export interface A2UiSurfaceCardItem {
  surfaceId: string;
  title: string;
  severity: "info" | "warning" | "danger" | "success";
  summary: string;
  requestId?: string;
}

export interface GovernancePanelProps {
  posture: GovernancePanelPosture;
  cards?: A2UiSurfaceCardItem[];
  onToggleKillSwitch: (nextActive: boolean) => void | Promise<void>;
  onResolveSurfaceAction?: (requestId: string, decision: "allow" | "deny") => void | Promise<void>;
}

export function GovernancePanel({
  posture,
  cards = [],
  onToggleKillSwitch,
  onResolveSurfaceAction,
}: GovernancePanelProps) {
  return (
    <section className="governance-panel" aria-label="安全治理与 A2UI 控制台">
      <div className="governance-header">
        <div className="governance-header-title">
          <strong>安全治理控制面</strong>
          <span
            data-testid="kill-switch-badge"
            className={posture.killSwitchActive ? "badge-danger" : "badge-ok"}
          >
            {posture.killSwitchActive ? "急停已激活" : "运行正常"}
          </span>
        </div>
        <button
          type="button"
          className={posture.killSwitchActive ? "btn btn-primary" : "btn btn-danger"}
          onClick={() => void onToggleKillSwitch(!posture.killSwitchActive)}
        >
          {posture.killSwitchActive ? "解除急停" : "触发急停"}
        </button>
      </div>

      <div className="governance-meta">
        <span>沙箱驱动：{posture.sandboxKind}</span>
        <span>A2A 协议：v{posture.a2aProtocolVersion}</span>
      </div>

      {cards.length > 0 && (
        <div className="a2ui-card-list">
          {cards.map((card) => (
            <article key={card.surfaceId} className={`a2ui-card a2ui-${card.severity}`}>
              <h4>{card.title}</h4>
              <p>{card.summary}</p>
              {card.requestId && onResolveSurfaceAction && (
                <div className="a2ui-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void onResolveSurfaceAction(card.requestId!, "allow")}
                  >
                    允许
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    onClick={() => void onResolveSurfaceAction(card.requestId!, "deny")}
                  >
                    拒绝
                  </button>
                </div>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
