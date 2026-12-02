import { useCallback, useEffect, useState } from "react";
import type {
  DashboardArtifactItem,
  DashboardSnapshot,
  DashboardSystemOverview,
} from "../../dashboard/types";
import { compactNumber, formatTime, messageOf } from "../format";
import { Icon } from "./Icon";
import type { WorkbenchDrawerId } from "./Header";

interface PermissionsPayload {
  defaultMode: string;
  rules: Array<{ toolPattern: string; decision: string; reason: string | null }>;
  env?: { guardDefault: string | null; compatMode: string | null };
}

interface GovernancePayload {
  killSwitch: { active: boolean; reason?: string; triggeredBy?: string };
  sandbox: { activeKind: string; fallbackApplied: boolean };
  a2a: { protocolVersion: string; skillsCount: number; discoveryPath: string };
}

interface InspectorDrawerProps {
  active: WorkbenchDrawerId;
  snapshot: DashboardSnapshot | null;
  onClose: () => void;
  onNotify: (message: string, kind?: "status" | "error") => void;
}

export function InspectorDrawer({
  active,
  snapshot,
  onClose,
  onNotify,
}: InspectorDrawerProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [permissions, setPermissions] = useState<PermissionsPayload | null>(null);
  const [artifacts, setArtifacts] = useState<DashboardArtifactItem[]>([]);
  const [overview, setOverview] = useState<DashboardSystemOverview | null>(null);
  const [governance, setGovernance] = useState<GovernancePayload | null>(null);
  const [expandedPath, setExpandedPath] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (active === "none") return;
    setLoading(true);
    setError("");
    try {
      if (active === "permissions") {
        const res = await fetch("/api/permissions");
        if (!res.ok) throw new Error(`权限规则加载失败 (${res.status})`);
        setPermissions((await res.json()) as PermissionsPayload);
      } else if (active === "artifacts") {
        const res = await fetch("/api/workspace/artifacts");
        if (!res.ok) throw new Error(`工作区成果加载失败 (${res.status})`);
        const body = (await res.json()) as { artifacts?: DashboardArtifactItem[] };
        setArtifacts(Array.isArray(body.artifacts) ? body.artifacts : []);
      } else if (active === "system") {
        const [sysRes, govRes] = await Promise.all([
          fetch("/api/system/overview"),
          fetch("/api/governance").catch(() => null),
        ]);
        if (!sysRes.ok) throw new Error(`系统诊断加载失败 (${sysRes.status})`);
        setOverview((await sysRes.json()) as DashboardSystemOverview);
        if (govRes && govRes.ok) {
          const parsedGov = (await govRes.json()) as Partial<GovernancePayload>;
          if (parsedGov && parsedGov.killSwitch && typeof parsedGov.killSwitch.active === "boolean") {
            setGovernance(parsedGov as GovernancePayload);
          } else {
            setGovernance(null);
          }
        } else {
          setGovernance(null);
        }
      }
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setLoading(false);
    }
  }, [active]);

  useEffect(() => {
    void load();
  }, [load]);

  if (active === "none") return null;

  const sendRuntimeControl = async (action: "pause" | "resume") => {
    try {
      const res = await fetch(`/api/control/${action}`, { method: "POST" });
      if (!res.ok) throw new Error(`控制指令失败 (${res.status})`);
      onNotify(action === "pause" ? "已发送运行时暂停信号" : "已发送运行时恢复信号");
    } catch (err) {
      onNotify(messageOf(err), "error");
    }
  };

  const toggleKillSwitch = async () => {
    const action = governance?.killSwitch.active ? "reset" : "engage";
    try {
      const res = await fetch("/api/governance/kill-switch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      if (!res.ok) throw new Error(`急停控制失败 (${res.status})`);
      const next = (await res.json()) as GovernancePayload;
      setGovernance(next);
      onNotify(next.killSwitch.active ? "已激活全局急停 (KillSwitch)" : "已解除全局急停");
    } catch (err) {
      onNotify(messageOf(err), "error");
    }
  };

  const copyPath = async (relPath: string) => {
    try {
      const clipboard = window.navigator.clipboard;
      if (!clipboard?.writeText) throw new Error("剪贴板不可用");
      await clipboard.writeText(relPath);
      onNotify(`已复制路径：${relPath}`);
    } catch (err) {
      onNotify(messageOf(err), "error");
    }
  };

  const title =
    active === "permissions"
      ? "授权策略与安全控制中心"
      : active === "artifacts"
        ? "文件与成果工作区"
        : "系统运行态与资源诊断";

  return (
    <section className="inspector-drawer" aria-label={title}>
      <div className="drawer-header">
        <div>
          <p className="kicker">WORKBENCH INSPECTOR</p>
          <h3>{title}</h3>
        </div>
        <div className="workbench-toolbar-group">
          {active === "permissions" && (
            <>
              <button type="button" className="button button-ghost" onClick={() => void sendRuntimeControl("pause")}>
                暂停运行循环
              </button>
              <button type="button" className="button button-ghost" onClick={() => void sendRuntimeControl("resume")}>
                恢复运行循环
              </button>
            </>
          )}
          <button type="button" className="button button-ghost" onClick={() => void load()}>
            <Icon name="refresh" size={15} />
            <span>刷新检查</span>
          </button>
          <button type="button" className="button button-ghost" onClick={onClose}>
            <Icon name="close" size={15} />
            <span>收起面板</span>
          </button>
        </div>
      </div>

      <div className="drawer-body">
        {loading && <p className="muted">正在读取本地运行时数据…</p>}
        {error && (
          <p className="error-copy" role="alert">
            {error}
          </p>
        )}

        {active === "permissions" && !loading && (
          <>
            <div className="overview-grid">
              <div className="overview-cell">
                <span>默认授权模式</span>
                <strong>{permissions?.defaultMode ?? snapshot?.runtime.permissionMode ?? "ask"}</strong>
              </div>
              <div className="overview-cell">
                <span>策略规则数量</span>
                <strong>{permissions?.rules.length ?? 0} 条</strong>
              </div>
              <div className="overview-cell">
                <span>守护进程状态</span>
                <strong>{snapshot?.runtime.daemonHealthy ? "DAEMON 在线" : "LOCAL 模式"}</strong>
              </div>
            </div>
            {permissions?.rules.length ? (
              permissions.rules.map((rule, idx) => (
                <div className="permission-rule-row" key={`${rule.toolPattern}:${idx}`}>
                  <div className="permission-rule-top">
                    <code>{rule.toolPattern}</code>
                    <span className={`decision-badge decision-${rule.decision}`}>
                      {rule.decision}
                    </span>
                  </div>
                  {rule.reason && <small>{rule.reason}</small>}
                </div>
              ))
            ) : (
              <p className="log-empty">当前未配置自定义规则；危险操作将严格遵循默认策略与沙箱校验。</p>
            )}
          </>
        )}

        {active === "artifacts" && !loading && (
          <>
            {artifacts.length ? (
              artifacts.map((item) => (
                <div className="artifact-card" key={item.relativePath}>
                  <div className="artifact-top">
                    <div>
                      <strong>{item.name}</strong>
                      <small> · {item.category} · {item.bytes} B · {formatTime(item.updatedAt)}</small>
                    </div>
                    <div className="workbench-toolbar-group">
                      {item.preview && (
                        <button
                          type="button"
                          className="control-pill"
                          onClick={() =>
                            setExpandedPath((cur) => (cur === item.relativePath ? null : item.relativePath))
                          }
                        >
                          {expandedPath === item.relativePath ? "收起预览" : "预览内容"}
                        </button>
                      )}
                      <button
                        type="button"
                        className="control-pill"
                        onClick={() => void copyPath(item.relativePath)}
                      >
                        复制路径
                      </button>
                    </div>
                  </div>
                  <code>{item.relativePath}</code>
                  {expandedPath === item.relativePath && item.preview && (
                    <pre className="artifact-preview">{item.preview}</pre>
                  )}
                </div>
              ))
            ) : (
              <p className="log-empty">暂无已索引的文档或沙箱成果文件（docs/superpowers 或 state/artifacts）。</p>
            )}
          </>
        )}

        {active === "system" && !loading && (
          <>
            <div className="overview-grid">
              <div className="overview-cell">
                <span>Node 运行时</span>
                <strong>{overview?.nodeVersion ?? "—"}</strong>
              </div>
              <div className="overview-cell">
                <span>运行平台</span>
                <strong>{overview ? `${overview.platform} (${overview.arch})` : "win32"}</strong>
              </div>
              <div className="overview-cell">
                <span>内存占用 (RSS)</span>
                <strong>{overview ? `${overview.memoryRssMb} MB` : "—"}</strong>
              </div>
              <div className="overview-cell">
                <span>运行时长</span>
                <strong>{overview ? `${overview.uptimeSec}s` : "—"}</strong>
              </div>
              <div className="overview-cell">
                <span>活跃会话轮次</span>
                <strong>{overview?.turnCount ?? snapshot?.agentLive?.turnCount ?? 0}</strong>
              </div>
              <div className="overview-cell">
                <span>会话 Token 消耗</span>
                <strong>{compactNumber(overview?.sessionTokens ?? snapshot?.budget?.sessionTokens ?? 0)}</strong>
              </div>
            </div>
            {governance && (
              <div className="permission-rule-row" style={{ marginTop: "12px" }}>
                <div className="permission-rule-top">
                  <strong>安全治理与急停控制</strong>
                  <span className={`decision-badge ${governance.killSwitch.active ? "decision-deny" : "decision-allow"}`}>
                    {governance.killSwitch.active ? "急停已激活" : "运行正常"}
                  </span>
                </div>
                <small>
                  沙箱驱动：{governance.sandbox.activeKind} · A2A 协议：v{governance.a2a.protocolVersion}
                </small>
                <div className="workbench-toolbar-group" style={{ marginTop: "8px" }}>
                  <button type="button" className="control-pill" onClick={() => void toggleKillSwitch()}>
                    {governance.killSwitch.active ? "解除急停" : "触发急停"}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
