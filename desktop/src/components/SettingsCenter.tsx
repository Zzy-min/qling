import React, { useCallback, useEffect, useState } from "react";
import type {
  DesktopMcpServerItem,
  DesktopMemoryEntrySummary,
  DesktopMcpProbeResult,
  DesktopPermissionMode,
  DesktopSettingsSnapshot,
  DesktopSkillItem,
} from "@protocol";
import type { DesktopBridgeClient } from "../lib/desktop-client";
import type { DensityMode, FontScale, ThemeMode } from "../state/useDesktopWorkbench";
import type { DesktopLocale } from "../lib/i18n";

export type SettingsSection =
  | "models"
  | "mcp"
  | "skills"
  | "permissions"
  | "approvals"
  | "computerUse"
  | "memory"
  | "appearance"
  | "diagnostics";

interface SettingsCenterProps {
  client: DesktopBridgeClient;
  settings: DesktopSettingsSnapshot | null;
  theme: ThemeMode;
  fontScale: FontScale;
  density: DensityMode;
  onSettingsUpdated: (next: DesktopSettingsSnapshot) => void;
  onChangeTheme: (theme: ThemeMode) => void;
  onChangeFontScale: (scale: FontScale) => void;
  onChangeDensity: (density: DensityMode) => void;
  onChangePermissionMode: (mode: DesktopPermissionMode) => Promise<void>;
  onCompactContext: () => Promise<void>;
  onToast: (text: string, level?: "info" | "warn" | "error") => void;
  locale?: DesktopLocale;
  onChangeLocale?: (locale: DesktopLocale) => void;
  visibleModels?: string[] | null;
  onChangeVisibleModels?: (next: string[] | null) => void;
  initialSection?: SettingsSection;
  onSectionChange?: (section: SettingsSection) => void;
  approvalsSlot?: React.ReactNode;
  computerUseSlot?: React.ReactNode;
}

export const SettingsCenter: React.FC<SettingsCenterProps> = ({
  client,
  settings,
  theme,
  fontScale,
  density,
  onSettingsUpdated,
  onChangeTheme,
  onChangeFontScale,
  onChangeDensity,
  onChangePermissionMode,
  onCompactContext,
  onToast,
  locale = "zh",
  onChangeLocale,
  visibleModels = null,
  onChangeVisibleModels,
  initialSection,
  onSectionChange,
  approvalsSlot,
  computerUseSlot,
}) => {
  const [section, setSection] = useState<SettingsSection>(initialSection ?? "models");

  useEffect(() => {
    if (initialSection) setSection(initialSection);
  }, [initialSection]);

  // Provider form (API Key is strictly write-only; never populated from server!)
  const [provider, setProvider] = useState(settings?.provider ?? "deepseek");
  const [model, setModel] = useState(settings?.model ?? "deepseek-flash");
  const [endpoint, setEndpoint] = useState(settings?.endpoint ?? "https://api.deepseek.com");
  const providerDirtyRef = React.useRef(false);
  const [newApiKey, setNewApiKey] = useState("");
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [savingProvider, setSavingProvider] = useState(false);
  const [rolePlanner, setRolePlanner] = useState(settings?.roles?.planner ?? "");
  const [roleFast, setRoleFast] = useState(settings?.roles?.fast ?? "");
  const [roleFallback, setRoleFallback] = useState(settings?.roles?.fallback ?? "");
  const [savingRoles, setSavingRoles] = useState(false);

  useEffect(() => {
    setRolePlanner(settings?.roles?.planner ?? "");
    setRoleFast(settings?.roles?.fast ?? "");
    setRoleFallback(settings?.roles?.fallback ?? "");
  }, [settings?.roles?.planner, settings?.roles?.fast, settings?.roles?.fallback]);

  const handleSaveRoles = async () => {
    setSavingRoles(true);
    try {
      const updated = await client.rpc<DesktopSettingsSnapshot>("settings.setModelRoles", {
        planner: rolePlanner.trim() || undefined,
        fast: roleFast.trim() || undefined,
        fallback: roleFallback.trim() || undefined,
      });
      onSettingsUpdated(updated);
      onToast(tr("模型角色分配已保存", "Model role allocations saved"));
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSavingRoles(false);
    }
  };

  // MCP
  const [mcpServers, setMcpServers] = useState<DesktopMcpServerItem[]>([]);
  const [mcpPresets, setMcpPresets] = useState<Array<{ id: string; description: string; requiredEnv: string[] }>>([]);
  const [customMcpName, setCustomMcpName] = useState("");
  const [customMcpCmd, setCustomMcpCmd] = useState("");
  const [customMcpArgs, setCustomMcpArgs] = useState("");

  // Skills
  const [skills, setSkills] = useState<DesktopSkillItem[]>([]);
  const [skillPreview, setSkillPreview] = useState<{ name: string; content: string } | null>(null);

  // Permissions simulator
  const [permTestTool, setPermTestTool] = useState("bash");
  const [permExplain, setPermExplain] = useState<{ decision: string; matchedRule: string; reason: string; effect: string } | null>(null);

  // MCP connectivity probe
  const [mcpProbes, setMcpProbes] = useState<Record<string, DesktopMcpProbeResult>>({});
  const [mcpProbing, setMcpProbing] = useState<string | null>(null);
  const [mcpToolPreview, setMcpToolPreview] = useState<string | null>(null);
  // Memory
  const [memoryQuery, setMemoryQuery] = useState("");
  const [memoryEntries, setMemoryEntries] = useState<DesktopMemoryEntrySummary[]>([]);
  const [memoryDraft, setMemoryDraft] = useState("");
  const [memoryScope, setMemoryScope] = useState<"workspace" | "global">("workspace");
  const [memoryEditingId, setMemoryEditingId] = useState<string | null>(null);
  const [memoryEditDraft, setMemoryEditDraft] = useState("");
  const [memoryBusy, setMemoryBusy] = useState(false);

  // Diagnostics
  const [overview, setOverview] = useState<Record<string, unknown> | null>(null);
  const [doctorChecks, setDoctorChecks] = useState<Array<{ name: string; status: string; detail: string }>>([]);

  useEffect(() => {
    if (!settings || providerDirtyRef.current) return;
    setProvider(settings.provider);
    setModel(settings.model);
    setEndpoint(settings.endpoint);
  }, [settings]);

  const loadSectionData = useCallback(async () => {
    try {
      if (section === "mcp") {
        const [list, presets] = await Promise.all([
          client.rpc<{ servers: DesktopMcpServerItem[] }>("mcp.list"),
          client.rpc<{ presets: Array<{ id: string; description: string; requiredEnv: string[] }> }>("mcp.presets"),
        ]);
        setMcpServers(list.servers);
        setMcpPresets(presets.presets);
      } else if (section === "skills") {
        const res = await client.rpc<{ skills: DesktopSkillItem[] }>("skills.list");
        setSkills(res.skills);
      } else if (section === "memory") {
        const res = await client.rpc<{ entries: DesktopMemoryEntrySummary[] }>("memory.list", { limit: 200 });
        setMemoryEntries(res.entries ?? []);
      } else if (section === "diagnostics") {
        const [ov, doc] = await Promise.all([
          client.rpc<Record<string, unknown>>("system.overview"),
          client.rpc<{ checks: Array<{ name: string; status: string; detail: string }> }>("system.doctor"),
        ]);
        setOverview(ov);
        setDoctorChecks(doc.checks ?? []);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  }, [client, onToast, section]);

  useEffect(() => {
    void loadSectionData();
  }, [loadSectionData]);

  const handleSaveProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingProvider(true);
    try {
      const updated = await client.rpc<DesktopSettingsSnapshot>("settings.saveProvider", {
        provider,
        model,
        endpoint,
        apiKey: newApiKey.trim() || undefined,
      });
      onSettingsUpdated(updated);
      providerDirtyRef.current = false;
      setNewApiKey("");
      onToast(tr("模型与连接配置已安全保存至本地 .env", "Model & connection settings saved to local .env"));
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSavingProvider(false);
    }
  };

  const handleTestConnection = async () => {
    setTestResult(null);
    try {
      const res = await client.rpc<{ ok: boolean; message: string }>("settings.testConnection", {
        provider,
        endpoint,
        apiKey: newApiKey.trim() || undefined,
      });
      setTestResult(res);
    } catch (err) {
      setTestResult({ ok: false, message: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleProbeMcp = async (name?: string) => {
    setMcpProbing(name ?? "__all__");
    try {
      const res = await client.rpc<{ servers: DesktopMcpProbeResult[] }>("mcp.probe", name ? { name } : {});
      setMcpProbes((prev) => {
        const next = { ...prev };
        for (const item of res.servers ?? []) next[item.name] = item;
        return next;
      });
      const ok = (res.servers ?? []).filter((item) => item.status === "connected").length;
      const failed = (res.servers ?? []).filter((item) => item.status === "failed").length;
      onToast(
        failed
          ? tr(`探测完成：${ok} 个可用，${failed} 个失败`, `Probe done: ${ok} reachable, ${failed} failed`)
          : tr(`探测完成：${ok} 个可用`, `Probe done: ${ok} reachable`),
        failed ? "warn" : "info"
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setMcpProbing(null);
    }
  };
  const handleAddMemory = async () => {
    const content = memoryDraft.trim();
    if (!content) {
      onToast(tr("请先填写记忆内容", "Enter memory content first"), "warn");
      return;
    }
    setMemoryBusy(true);
    try {
      await client.rpc("memory.add", { content, scope: memoryScope });
      setMemoryDraft("");
      await loadSectionData();
      onToast(
        memoryScope === "global"
          ? tr("已写入全局记忆", "Saved to global memory")
          : tr("已写入工作区记忆", "Saved to workspace memory")
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setMemoryBusy(false);
    }
  };

  const handleSaveMemory = async (id: string) => {
    const content = memoryEditDraft.trim();
    if (!content) {
      onToast(tr("记忆内容不能为空", "Memory content cannot be empty"), "warn");
      return;
    }
    setMemoryBusy(true);
    try {
      await client.rpc("memory.update", { id, content });
      setMemoryEditingId(null);
      setMemoryEditDraft("");
      await loadSectionData();
      onToast(tr("记忆已更新", "Memory updated"));
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setMemoryBusy(false);
    }
  };

  const handleDeleteMemory = async (id: string) => {
    setMemoryBusy(true);
    try {
      await client.rpc("memory.delete", { id });
      if (memoryEditingId === id) {
        setMemoryEditingId(null);
        setMemoryEditDraft("");
      }
      await loadSectionData();
      onToast(tr("记忆已删除", "Memory deleted"), "warn");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setMemoryBusy(false);
    }
  };

  const tr = (zh: string, en: string) => (locale === "en" ? en : zh);
  const navGroups: Array<{
    id: "core" | "governance" | "system";
    label: string;
    items: Array<{ id: SettingsSection; label: string }>;
  }> = [
    {
      id: "core",
      label: tr("核心与扩展", "Core & Extensions"),
      items: [
        { id: "models", label: tr("模型与 API 连接", "Models & API") },
        { id: "mcp", label: tr("MCP 外部工具", "MCP Servers") },
        { id: "skills", label: tr("Skills 技能库", "Skills Library") },
      ],
    },
    {
      id: "governance",
      label: tr("安全与控制", "Safety & Control"),
      items: [
        ...(approvalsSlot ? [{ id: "approvals" as const, label: tr("授权与急停治理", "Approvals & Kill Switch") }] : []),
        { id: "permissions", label: tr("权限与安全策略", "Permissions & Guard") },
        ...(computerUseSlot ? [{ id: "computerUse" as const, label: tr("桌面控制 (CUA)", "Computer Use (CUA)") }] : []),
      ],
    },
    {
      id: "system",
      label: tr("偏好与系统", "Preferences & System"),
      items: [
        { id: "memory", label: tr("记忆与上下文", "Memory & Context") },
        { id: "appearance", label: tr("外观、语言与快捷键", "Appearance, Language & Keys") },
        { id: "diagnostics", label: tr("日志、存储与诊断", "Logs, Storage & Doctor") },
      ],
    },
  ];

  return (
    <div className="full-view" data-testid="settings-center">
      <div className="view-header">
        <div>
          <h1 className="view-title">{tr("设置与系统管理", "Settings & System")}</h1>
          <p className="view-subtitle">
            {tr("统一管理模型提供商、MCP、Skills、安全权限、本地记忆与运行诊断。敏感凭据永不回传至渲染进程。", "Manage model providers, MCP servers, Skills, permissions, memory, and diagnostics. API keys are write-only and never sent back to the renderer.")}
          </p>
        </div>
      </div>

      <div className="split-view">
        <nav className="settings-nav" aria-label={tr("设置分组导航", "Settings navigation")}>
          {navGroups.map((group) => (
            <div key={group.id} className="settings-nav-group" data-testid={`settings-group-${group.id}`}>
              <div className="settings-nav-group-label">{group.label}</div>
              {group.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`nav-item ${section === item.id ? "active" : ""}`}
                  data-testid={`settings-tab-${item.id}`}
                  aria-current={section === item.id ? "page" : undefined}
                  onClick={() => {
                    setSection(item.id);
                    onSectionChange?.(item.id);
                  }}
                >
                  <span className="nav-item-label">{item.label}</span>
                </button>
              ))}
            </div>
          ))}
        </nav>

        <div
          className={`settings-panel ${
            section === "approvals"
              ? "settings-panel-slot"
              : section === "computerUse"
                ? "settings-panel-wide"
                : ""
          }`}
        >
          {section === "approvals" && approvalsSlot ? approvalsSlot : null}
          {section === "computerUse" && computerUseSlot ? computerUseSlot : null}
          {section === "models" ? (
            <>
              <div className="section-card">
                <div className="field-label">{tr("快捷切换模型预设", "Quick Model Presets")}</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {(settings?.presets ?? []).map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className={`btn ${provider === p.provider && (!p.endpoint || endpoint === p.endpoint) ? "btn-primary" : ""}`}
                      style={{ height: 28, fontSize: 12 }}
                      onClick={() => {
                        providerDirtyRef.current = true;
                        setProvider(p.provider);
                        setModel(p.model);
                        setEndpoint(p.endpoint);
                      }}
                    >
                      {p.displayName}
                    </button>
                  ))}
                </div>
              </div>

              <form className="section-card" onSubmit={(e) => void handleSaveProvider(e)}>
                <div className="field-group">
                  <label className="field-label" htmlFor="set-provider">{tr("Provider 标识", "Provider ID")}</label>
                  <input id="set-provider" className="field-input" value={provider} onChange={(e) => { providerDirtyRef.current = true; setProvider(e.target.value); }} />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="set-model">{tr("模型名称", "Model ID")}</label>
                  <input id="set-model" className="field-input" value={model} onChange={(e) => { providerDirtyRef.current = true; setModel(e.target.value); }} />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="set-endpoint">{tr("API 端点 URL", "API Endpoint URL")}</label>
                  <input id="set-endpoint" className="field-input" value={endpoint} onChange={(e) => { providerDirtyRef.current = true; setEndpoint(e.target.value); }} />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="set-apikey">
                    {tr("API Key（只写不读 · 当前状态：", "API Key (Write-only · Status: ")}
                    {settings?.hasApiKey ? `${tr("已配置", "Configured")} ${settings.apiKeyMasked ?? tr("本地免密钥", "Local / Keyless")}` : tr("未配置", "Not configured")}{tr("）", ")")}
                  </label>
                  <input
                    id="set-apikey"
                    type="password"
                    autoComplete="off"
                    className="field-input"
                    placeholder={tr("留空则保持当前已保存密钥不变；输入新密钥将安全写入本地 .env", "Leave blank to keep existing key; enter a new key to save securely to .env")}
                    value={newApiKey}
                    onChange={(e) => setNewApiKey(e.target.value)}
                  />
                </div>
                {testResult ? (
                  <div className={`notice-banner ${testResult.ok ? "" : "err"}`}>
                    {testResult.message}
                  </div>
                ) : null}
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="submit" className="btn btn-primary" disabled={savingProvider}>
                    {savingProvider ? tr("保存中…", "Saving…") : tr("保存配置", "Save Config")}
                  </button>
                  <button type="button" className="btn" onClick={() => void handleTestConnection()}>
                    {tr("测试端点连通性", "Test Connection")}
                  </button>
                </div>
              </form>

              {onChangeVisibleModels ? (
                <div className="section-card" data-testid="model-visibility-card">
                  <div className="row-between" style={{ gap: 8, flexWrap: "wrap" }}>
                    <div>
                      <div className="field-label">{tr("聊天界面模型选择器显示控制", "Chat Model Selector Visibility")}</div>
                      <div style={{ fontSize: 12, color: "var(--text-tertiary)" }}>
                        {tr("由你自主决定哪些模型出现在对话输入框下拉列表中（当前使用中的模型始终保留）。", "Choose which models appear in the chat composer dropdown (the active model is always kept).")}
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="btn"
                        style={{ height: 26, fontSize: 11.5 }}
                        onClick={() => {
                          const readyKeys = (settings?.presets ?? [])
                            .filter((p) => p.available)
                            .flatMap((p) => p.models.map((m) => `${p.id}::${m}`));
                          onChangeVisibleModels(readyKeys);
                        }}
                      >
                        {tr("全选可用", "Select Ready")}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        style={{ height: 26, fontSize: 11.5 }}
                        onClick={() => {
                          const activePreset = (settings?.presets ?? []).find((p) => p.provider === provider);
                          onChangeVisibleModels([`${activePreset?.id ?? provider}::${model}`]);
                        }}
                      >
                        {tr("仅保留当前", "Current Only")}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        style={{ height: 26, fontSize: 11.5 }}
                        onClick={() => onChangeVisibleModels(null)}
                      >
                        {tr("恢复默认", "Reset Default")}
                      </button>
                    </div>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 8 }}>
                    {(settings?.presets ?? []).map((p) => (
                      <div key={p.id} style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                        <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-secondary)", display: "flex", alignItems: "center", gap: 6 }}>
                          <span>{p.displayName}</span>
                          <span className={`status-pill ${p.available ? "tone-ok" : "tone-muted"}`} style={{ fontSize: 10.5, padding: "0 6px", height: 18 }}>
                            {p.available ? tr("API 就绪", "Ready") : tr("未配置", "No Key")}
                          </span>
                        </div>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                          {p.models.map((m) => {
                            const key = `${p.id}::${m}`;
                            const isChecked = visibleModels === null ? true : visibleModels.includes(key);
                            return (
                              <button
                                key={key}
                                type="button"
                                data-testid={`toggle-visible-model-${key}`}
                                className={`btn ${isChecked ? "btn-primary" : ""}`}
                                style={{ height: 26, fontSize: 11.5, padding: "0 9px" }}
                                onClick={() => {
                                  const allDefault = (settings?.presets ?? []).flatMap((pr) =>
                                    pr.models.map((mm) => `${pr.id}::${mm}`)
                                  );
                                  const base = visibleModels ?? allDefault;
                                  const next = base.includes(key)
                                    ? base.filter((x) => x !== key)
                                    : [...base, key];
                                  onChangeVisibleModels(next);
                                }}
                              >
                                {isChecked ? "✓ " : ""}{m}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              <div className="section-card" data-testid="model-roles-card">
                <div className="field-label">{tr("模型角色分配（规划 / 快速 / 降级兜底）", "Model Role Allocation (Planner / Fast / Fallback)")}</div>
                <div style={{ fontSize: 12, color: "var(--text-tertiary)" }}>
                  {tr("留空则默认使用当前主模型；支持 provider::model 或直接填模型 ID。", "Leave blank to follow the primary model; accepts provider::model or a bare model ID.")}
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="role-planner">{tr("规划 / 架构师 (Planner)", "Planner")}</label>
                  <input id="role-planner" className="field-input" placeholder={`${provider}::${model}`} value={rolePlanner} onChange={(e) => setRolePlanner(e.target.value)} />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="role-fast">{tr("快速执行 / 摘要 (Fast)", "Fast")}</label>
                  <input id="role-fast" className="field-input" placeholder="deepseek::deepseek-flash" value={roleFast} onChange={(e) => setRoleFast(e.target.value)} />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="role-fallback">{tr("降级兜底 (Fallback)", "Fallback")}</label>
                  <input id="role-fallback" className="field-input" placeholder="anthropic::claude-sonnet-4" value={roleFallback} onChange={(e) => setRoleFallback(e.target.value)} />
                </div>
                <div>
                  <button type="button" className="btn btn-primary" disabled={savingRoles} data-testid="save-model-roles-btn" onClick={() => void handleSaveRoles()}>
                    {savingRoles ? tr("保存中…", "Saving…") : tr("保存角色分配", "Save Roles")}
                  </button>
                </div>
              </div>
            </>
          ) : null}

          {section === "mcp" ? (
            <>
              <div className="section-card">
                <div className="row-between">
                  <div className="field-label">
                    {tr(
                      `已配置的 MCP 服务器（${mcpServers.length}）`,
                      `Configured MCP servers (${mcpServers.length})`
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn"
                    data-testid="mcp-probe-all"
                    disabled={mcpServers.length === 0 || mcpProbing === "__all__"}
                    onClick={() => void handleProbeMcp()}
                  >
                    {mcpProbing === "__all__" ? tr("探测中…", "Probing…") : tr("全部连通探测", "Probe all")}
                  </button>
                </div>
                {mcpServers.length === 0 ? (
                  <div className="empty-state" style={{ padding: 12 }}>
                    {tr("尚未配置外部 MCP 服务器", "No external MCP servers configured yet")}
                  </div>
                ) : (
                  mcpServers.map((s) => {
                    const probe = mcpProbes[s.name];
                    return (
                      <div key={s.name} className="timeline-item" data-testid={`mcp-server-${s.name}`}>
                        <div className="mcp-server-row">
                          <div className="mcp-server-info">
                            <strong>{s.name}</strong>
                            <span className="mcp-server-cmd">
                              {s.transport === "http" ? s.url : `${s.command} ${s.args.join(" ")}`}
                            </span>
                          </div>
                          <div className="mcp-server-actions">
                            <button
                              type="button"
                              className="btn"
                              data-testid={`mcp-probe-${s.name}`}
                              disabled={mcpProbing === s.name}
                              onClick={() => void handleProbeMcp(s.name)}
                            >
                              {mcpProbing === s.name ? tr("探测中…", "Probing…") : tr("连通探测", "Probe")}
                            </button>
                            <button
                              type="button"
                              className="btn"
                              onClick={async () => {
                                try {
                                  await client.rpc("mcp.toggle", { name: s.name });
                                  await loadSectionData();
                                } catch (err) {
                                  onToast(err instanceof Error ? err.message : String(err), "error");
                                }
                              }}
                            >
                              {s.enabled ? tr("已启用", "Enabled") : tr("已停用", "Disabled")}
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger"
                              onClick={async () => {
                                try {
                                  await client.rpc("mcp.remove", { name: s.name });
                                  await loadSectionData();
                                } catch (err) {
                                  onToast(err instanceof Error ? err.message : String(err), "error");
                                }
                              }}
                            >
                              {tr("移除", "Remove")}
                            </button>
                          </div>
                        </div>

                        {probe ? (
                          <div className="mcp-probe-result" data-testid={`mcp-probe-result-${s.name}`}>
                            <div
                              style={{
                                display: "flex",
                                gap: 8,
                                alignItems: "center",
                                flexWrap: "wrap",
                                fontSize: 12,
                              }}
                            >
                              <span
                                className={`status-pill tone-${
                                  probe.status === "connected" ? "ok" : probe.status === "failed" ? "err" : "warn"
                                }`}
                              >
                                {probe.status === "connected"
                                  ? tr("可用", "Reachable")
                                  : probe.status === "failed"
                                    ? tr("失败", "Failed")
                                    : tr("已停用", "Disabled")}
                              </span>
                              <span style={{ color: "var(--text-secondary)" }}>{probe.latencyMs} ms</span>
                              <span style={{ color: "var(--text-secondary)" }}>
                                {tr(`${probe.toolCount} 个工具`, `${probe.toolCount} tools`)}
                              </span>
                              {probe.tools.length > 0 ? (
                                <button
                                  type="button"
                                  className="text-btn"
                                  data-testid={`mcp-tools-toggle-${s.name}`}
                                  onClick={() => setMcpToolPreview(mcpToolPreview === s.name ? null : s.name)}
                                >
                                  {mcpToolPreview === s.name
                                    ? tr("收起工具列表", "Hide tool list")
                                    : tr("预览工具列表", "Preview tools")}
                                </button>
                              ) : null}
                            </div>
                            {probe.error ? (
                              <div style={{ fontSize: 12, color: "var(--status-err)", marginTop: 4 }}>{probe.error}</div>
                            ) : null}
                            {mcpToolPreview === s.name && probe.tools.length > 0 ? (
                              <div
                                className="mcp-tool-list"
                                data-testid={`mcp-tool-list-${s.name}`}
                                style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}
                              >
                                {probe.tools.map((tool) => (
                                  <div key={tool.name} style={{ fontSize: 12 }}>
                                    <code style={{ fontFamily: "var(--font-mono)" }}>{tool.name}</code>
                                    {tool.description ? (
                                      <span style={{ color: "var(--text-secondary)" }}> — {tool.description}</span>
                                    ) : null}
                                  </div>
                                ))}
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    );
                  })
                )}
              </div>

              <div className="section-card">
                <div className="field-label">{tr("官方 MCP 预设一键添加", "Add an official MCP preset")}</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {mcpPresets.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className="btn"
                      title={p.description}
                      onClick={async () => {
                        try {
                          const res = await client.rpc<{ ok: boolean; message: string }>("mcp.addPreset", {
                            presetId: p.id,
                          });
                          onToast(res.message, res.ok ? "info" : "error");
                          await loadSectionData();
                        } catch (err) {
                          onToast(err instanceof Error ? err.message : String(err), "error");
                        }
                      }}
                    >
                      + {p.id}
                    </button>
                  ))}
                </div>
              </div>

              <div className="section-card">
                <div className="field-label">{tr("添加自定义 Stdio MCP", "Add a custom stdio MCP")}</div>
                <div style={{ display: "flex", gap: 8 }}>
                  <input
                    className="field-input"
                    placeholder={tr("名称", "Name")}
                    value={customMcpName}
                    onChange={(e) => setCustomMcpName(e.target.value)}
                  />
                  <input
                    className="field-input"
                    placeholder={tr("命令 (如 npx)", "Command (e.g. npx)")}
                    value={customMcpCmd}
                    onChange={(e) => setCustomMcpCmd(e.target.value)}
                  />
                  <input
                    className="field-input"
                    style={{ flex: 1 }}
                    placeholder={tr("参数 (空格分隔)", "Arguments (space separated)")}
                    value={customMcpArgs}
                    onChange={(e) => setCustomMcpArgs(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={async () => {
                      const res = await client.rpc<{ ok: boolean; message: string }>("mcp.addCustom", {
                        name: customMcpName,
                        command: customMcpCmd,
                        args: customMcpArgs.split(/\s+/).filter(Boolean),
                      });
                      onToast(res.message, res.ok ? "info" : "error");
                      if (res.ok) {
                        setCustomMcpName("");
                        setCustomMcpCmd("");
                        setCustomMcpArgs("");
                        await loadSectionData();
                      }
                    }}
                  >
                    {tr("添加", "Add")}
                  </button>
                </div>
              </div>
            </>
          ) : null}

          {section === "skills" ? (
            <div className="section-card">
              <div className="field-label">
                {tr(`已发现 Skills 技能（${skills.length}）`, `Discovered skills (${skills.length})`)}
              </div>
              {skills.length === 0 ? (
                <div className="empty-state">
                  {tr("当前目录未发现已安装技能", "No installed skills found in this directory")}
                </div>
              ) : (
                skills.map((sk) => (
                  <div key={sk.path} className="timeline-item">
                    <div className="row-between">
                      <strong>{sk.name}</strong>
                      <button
                        type="button"
                        className="text-btn"
                        onClick={async () => {
                          const res = await client.rpc<{ content: string }>("skills.read", { path: sk.path });
                          setSkillPreview({ name: sk.name, content: res.content });
                        }}
                      >
                        {tr("查看定义", "View definition")}
                      </button>
                    </div>
                    <div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                      {sk.description || tr("无描述", "No description")}
                    </div>
                  </div>
                ))
              )}
              {skillPreview ? (
                <div style={{ marginTop: 10 }}>
                  <div className="row-between">
                    <strong>SKILL.md · {skillPreview.name}</strong>
                    <button type="button" className="text-btn" onClick={() => setSkillPreview(null)}>
                      {tr("关闭预览", "Close preview")}
                    </button>
                  </div>
                  <pre className="code-pre" style={{ background: "var(--bg-code)", padding: 10, borderRadius: 6 }}>
                    {skillPreview.content}
                  </pre>
                </div>
              ) : null}
            </div>
          ) : null}

          {section === "permissions" ? (
            <div className="section-card">
              <div className="field-group">
                <label className="field-label" htmlFor="perm-mode-sel">
                  {tr("默认工具授权策略", "Default tool approval policy")}
                </label>
                <select
                  id="perm-mode-sel"
                  className="field-input"
                  value={settings?.permissionMode ?? "ask"}
                  onChange={(e) => void onChangePermissionMode(e.target.value as DesktopPermissionMode)}
                >
                  <option value="ask">
                    {tr("ask — 执行高风险工具前弹出桌面确认", "ask — ask on the desktop before high-risk tools")}
                  </option>
                  <option value="allow">
                    {tr("allow — 自动放行常规工具", "allow — auto-approve routine tools")}
                  </option>
                  <option value="deny">
                    {tr("deny — 默认拒绝未显式允许的工具", "deny — reject every tool that is not explicitly allowed")}
                  </option>
                </select>
              </div>
              <div className="field-group">
                <label className="field-label" htmlFor="perm-explain-input">
                  {tr("策略模拟测试（输入工具名）", "Policy dry run (enter a tool name)")}
                </label>
                <div style={{ display: "flex", gap: 8 }}>
                  <input
                    id="perm-explain-input"
                    className="field-input"
                    style={{ flex: 1 }}
                    value={permTestTool}
                    onChange={(e) => setPermTestTool(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={async () => {
                      const res = await client.rpc<{
                        decision: string;
                        matchedRule: string;
                        reason: string;
                        effect: string;
                      }>("permissions.explain", { toolName: permTestTool });
                      setPermExplain(res);
                    }}
                  >
                    {tr("检测判定结果", "Evaluate")}
                  </button>
                </div>
                {permExplain ? (
                  <div className="timeline-item" style={{ marginTop: 6 }}>
                    <strong>
                      {tr(
                        `判定：${permExplain.decision}（${permExplain.effect}）`,
                        `Decision: ${permExplain.decision} (${permExplain.effect})`
                      )}
                    </strong>
                    <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                      {tr(
                        `命中规则：${permExplain.matchedRule} · ${permExplain.reason}`,
                        `Matched rule: ${permExplain.matchedRule} · ${permExplain.reason}`
                      )}
                    </div>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}

          {section === "memory" ? (
            <div className="section-card" data-testid="settings-memory-section">
              <div className="row-between">
                <span className="field-label">
                  {tr(
                    `本地持久化记忆（共 ${memoryEntries.length} 条）`,
                    `Local persistent memory (${memoryEntries.length} entries)`
                  )}
                </span>
                <button type="button" className="btn" onClick={() => void onCompactContext()}>
                  {tr("立即压缩当前会话上下文", "Compact current context now")}
                </button>
              </div>

              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
                <input
                  className="field-input"
                  style={{ flex: 1, minWidth: 220 }}
                  placeholder={tr(
                    "新增一条记忆，例如：本项目使用 pnpm，测试命令为 pnpm test",
                    "Add a memory, e.g. this project uses pnpm and tests run with pnpm test"
                  )}
                  data-testid="memory-add-input"
                  value={memoryDraft}
                  onChange={(e) => setMemoryDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) void handleAddMemory();
                  }}
                />
                <div className="codex-diff-view-toggle" role="group" aria-label={tr("记忆作用域", "Memory scope")}>
                  {(["workspace", "global"] as const).map((scope) => (
                    <button
                      key={scope}
                      type="button"
                      className={`text-btn ${memoryScope === scope ? "active" : ""}`}
                      data-testid={`memory-scope-${scope}`}
                      aria-pressed={memoryScope === scope}
                      onClick={() => setMemoryScope(scope)}
                    >
                      {scope === "global" ? tr("全局", "Global") : tr("工作区", "Workspace")}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  data-testid="memory-add-btn"
                  disabled={memoryBusy}
                  onClick={() => void handleAddMemory()}
                >
                  {tr("添加记忆", "Add memory")}
                </button>
              </div>

              <input
                className="field-input"
                style={{ marginTop: 8 }}
                placeholder={tr("按关键词过滤已保存的记忆…", "Filter saved memories by keyword…")}
                data-testid="memory-filter-input"
                value={memoryQuery}
                onChange={(e) => setMemoryQuery(e.target.value)}
              />

              {(() => {
                const q = memoryQuery.trim().toLowerCase();
                const visible = q
                  ? memoryEntries.filter((entry) => entry.content.toLowerCase().includes(q))
                  : memoryEntries;
                if (visible.length === 0) {
                  return (
                    <div className="empty-state">
                      {memoryEntries.length === 0
                        ? tr("暂无记忆条目，可在上方添加", "No memories yet — add one above")
                        : tr("没有匹配该关键词的记忆", "No memory matches that keyword")}
                    </div>
                  );
                }
                return visible.map((entry) => (
                  <div key={entry.id} className="timeline-item" data-testid={`memory-entry-${entry.id}`}>
                    {memoryEditingId === entry.id ? (
                      <>
                        <textarea
                          className="field-input"
                          style={{ minHeight: 72, fontFamily: "var(--font-mono)", fontSize: 12.5 }}
                          data-testid="memory-edit-input"
                          value={memoryEditDraft}
                          onChange={(e) => setMemoryEditDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                              e.preventDefault();
                              void handleSaveMemory(entry.id);
                            }
                          }}
                        />
                        <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                          <button
                            type="button"
                            className="btn btn-primary"
                            data-testid="memory-save-btn"
                            disabled={memoryBusy}
                            onClick={() => void handleSaveMemory(entry.id)}
                          >
                            {tr("保存", "Save")}
                          </button>
                          <button
                            type="button"
                            className="btn"
                            data-testid="memory-cancel-btn"
                            onClick={() => {
                              setMemoryEditingId(null);
                              setMemoryEditDraft("");
                            }}
                          >
                            {tr("取消", "Cancel")}
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        <div style={{ fontSize: 12.5 }}>{entry.content}</div>
                        <div className="timeline-item-meta" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                          <span>{entry.scope === "global" ? tr("全局", "Global") : tr("工作区", "Workspace")}</span>
                          <span>·</span>
                          <span>{entry.source}</span>
                          <span>·</span>
                          <span>{entry.id}</span>
                          <button
                            type="button"
                            className="text-btn"
                            data-testid={`memory-edit-${entry.id}`}
                            onClick={() => {
                              setMemoryEditingId(entry.id);
                              setMemoryEditDraft(entry.content);
                            }}
                          >
                            {tr("编辑", "Edit")}
                          </button>
                          <button
                            type="button"
                            className="text-btn"
                            data-testid={`memory-delete-${entry.id}`}
                            disabled={memoryBusy}
                            onClick={() => void handleDeleteMemory(entry.id)}
                          >
                            {tr("删除", "Delete")}
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                ));
              })()}
            </div>
          ) : null}

          {section === "appearance" ? (
            <>
              <div className="section-card">
                {onChangeLocale ? (
                  <>
                    <div className="field-label">{tr("界面语言 (Language)", "Interface Language")}</div>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
                      <button
                        type="button"
                        data-testid="settings-locale-zh"
                        className={`btn ${locale === "zh" ? "btn-primary" : ""}`}
                        onClick={() => onChangeLocale("zh")}
                      >
                        简体中文 (ZH)
                      </button>
                      <button
                        type="button"
                        data-testid="settings-locale-en"
                        className={`btn ${locale === "en" ? "btn-primary" : ""}`}
                        onClick={() => onChangeLocale("en")}
                      >
                        English (EN)
                      </button>
                    </div>
                  </>
                ) : null}

                <div className="field-label">{tr("主题模式（实时同步原生标题栏）", "Theme Mode (Syncs Native Titlebar)")}</div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className={`btn ${theme === "system" ? "btn-primary" : ""}`}
                    onClick={() => onChangeTheme("system")}
                  >
                    {tr("跟随系统 (System)", "Follow System")}
                  </button>
                  <button
                    type="button"
                    className={`btn ${theme === "dark" ? "btn-primary" : ""}`}
                    onClick={() => onChangeTheme("dark")}
                  >
                    {tr("深色墨玉 (Inkstone)", "Inkstone Dark")}
                  </button>
                  <button
                    type="button"
                    className={`btn ${theme === "light" ? "btn-primary" : ""}`}
                    onClick={() => onChangeTheme("light")}
                  >
                    {tr("浅色白瓷 (Porcelain)", "Porcelain Light")}
                  </button>
                </div>

                <div className="field-label" style={{ marginTop: 8 }}>{tr("界面密度（适配不同信息密度偏好）", "Layout Density")}</div>
                <div style={{ display: "flex", gap: 8 }}>
                  {(["comfortable", "compact"] as const).map((d) => (
                    <button
                      key={d}
                      type="button"
                      className={`btn ${density === d ? "btn-primary" : ""}`}
                      onClick={() => onChangeDensity(d)}
                    >
                      {d === "comfortable" ? tr("舒适 (默认)", "Comfortable") : tr("紧凑 (高密度)", "Compact")}
                    </button>
                  ))}
                </div>

                <div className="field-label" style={{ marginTop: 8 }}>{tr("界面字号缩放（适配高 DPI 显示器）", "Font Scale")}</div>
                <div style={{ display: "flex", gap: 8 }}>
                  {(["sm", "md", "lg"] as const).map((sz) => (
                    <button
                      key={sz}
                      type="button"
                      className={`btn ${fontScale === sz ? "btn-primary" : ""}`}
                      onClick={() => onChangeFontScale(sz)}
                    >
                      {sz === "sm" ? tr("紧凑 (92%)", "Small (92%)") : sz === "md" ? tr("标准 (100%)", "Default (100%)") : tr("舒适 (108%)", "Large (108%)")}
                    </button>
                  ))}
                </div>
              </div>

              <div className="section-card">
                <div className="field-label">{tr("全局与工作台快捷键", "Keyboard Shortcuts")}</div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: "6px 16px", fontSize: 13 }}>
                  <span>{tr("新建对话", "New Thread")}</span><span className="kbd-hint">Ctrl + N</span>
                  <span>{tr("新建独立工作台窗口", "New Window")}</span><span className="kbd-hint">Ctrl + Shift + N</span>
                  <span>{tr("命令面板与会话跳转", "Command Palette")}</span><span className="kbd-hint">Ctrl + K</span>
                  <span>{tr("打开/收起线程切换浮层", "Toggle Thread Switcher")}</span><span className="kbd-hint">Ctrl + B</span>
                  <span>{tr("折叠/展开右侧检查器", "Toggle Right Inspector")}</span><span className="kbd-hint">Ctrl + I</span>
                  <span>{tr("打开设置与系统管理", "Open Settings")}</span><span className="kbd-hint">Ctrl + ,</span>
                  <span>{tr("全局快捷提问浮窗（Quick Ask）", "Quick Ask Popup")}</span><span className="kbd-hint">Ctrl + Alt + Q</span>
                </div>
              </div>
            </>
          ) : null}

          {section === "diagnostics" ? (
            <>
              <div className="section-card">
                <div className="field-label">
                  {tr("本地数据目录（点击在资源管理器打开）", "Local data directories (reveal in file explorer)")}
                </div>
                {settings?.storagePaths ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12.5 }}>
                    {Object.entries(settings.storagePaths).map(([label, p]) => (
                      <div key={label} className="row-between">
                        <span
                          title={p}
                          style={{
                            fontFamily: "var(--font-mono)",
                            color: "var(--text-secondary)",
                            minWidth: 0,
                            flex: 1,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          <strong>{label}:</strong> {p}
                        </span>
                        <button
                          type="button"
                          className="text-btn"
                          style={{ flexShrink: 0 }}
                          onClick={() => void client.revealInFolder(p)}
                        >
                          {tr("定位", "Reveal")}
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>

              <div className="section-card">
                <div className="field-label">
                  {tr("运行时资源与健康检查（Doctor）", "Runtime resources & health checks (Doctor)")}
                </div>
                {overview ? (
                  <pre className="code-pre" style={{ background: "var(--bg-code)", padding: 10, borderRadius: 6 }}>
                    {JSON.stringify(overview, null, 2)}
                  </pre>
                ) : null}
                {doctorChecks.map((c, idx) => (
                  <div key={idx} className="timeline-item">
                    <div className="row-between">
                      <strong>{c.name}</strong>
                      <span
                        className={`status-pill tone-${c.status === "pass" ? "ok" : c.status === "warn" ? "warn" : "err"}`}
                      >
                        {c.status}
                      </span>
                    </div>
                    <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>{c.detail}</div>
                  </div>
                ))}
              </div>
            </>
          ) : null}

        </div>
      </div>
    </div>
  );
};
