import React, { useCallback, useEffect, useState } from "react";
import type {
  DesktopMcpServerItem,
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
  const [newApiKey, setNewApiKey] = useState("");
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [savingProvider, setSavingProvider] = useState(false);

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

  // Memory
  const [memoryQuery, setMemoryQuery] = useState("");
  const [memorySummary, setMemorySummary] = useState<{ totalEntries: number; entries: Array<{ id: string; content: string; source: string }> } | null>(null);

  // Diagnostics
  const [overview, setOverview] = useState<Record<string, unknown> | null>(null);
  const [doctorChecks, setDoctorChecks] = useState<Array<{ name: string; status: string; detail: string }>>([]);

  useEffect(() => {
    if (!settings) return;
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
        const rep = await client.rpc<{ totalEntries: number; entries: Array<{ id: string; content: string; source: string }> }>("memory.report", { limit: 20 });
        setMemorySummary(rep);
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
      setNewApiKey("");
      onToast("模型与连接配置已安全保存至本地 .env");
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
        endpoint,
        apiKey: newApiKey.trim() || undefined,
      });
      setTestResult(res);
    } catch (err) {
      setTestResult({ ok: false, message: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleSearchMemory = async () => {
    if (!memoryQuery.trim()) {
      await loadSectionData();
      return;
    }
    try {
      const res = await client.rpc<{ totalMatches: number; entries: Array<{ id: string; content: string; source: string }> }>(
        "memory.search",
        { query: memoryQuery.trim() }
      );
      setMemorySummary({ totalEntries: res.totalMatches, entries: res.entries });
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const tr = (zh: string, en: string) => (locale === "en" ? en : zh);
  const navItems: Array<{ id: SettingsSection; label: string }> = [
    { id: "models", label: tr("模型与 API 连接", "Models & API") },
    { id: "mcp", label: tr("MCP 外部工具", "MCP Servers") },
    { id: "skills", label: tr("Skills 技能库", "Skills Library") },
    { id: "permissions", label: tr("权限与安全策略", "Permissions & Guard") },
    ...(approvalsSlot ? [{ id: "approvals" as const, label: tr("授权与急停治理", "Approvals & Kill Switch") }] : []),
    ...(computerUseSlot ? [{ id: "computerUse" as const, label: tr("桌面控制 (CUA)", "Computer Use (CUA)") }] : []),
    { id: "memory", label: tr("记忆与上下文", "Memory & Context") },
    { id: "appearance", label: tr("外观、语言与快捷键", "Appearance, Language & Keys") },
    { id: "diagnostics", label: tr("日志、存储与诊断", "Logs, Storage & Doctor") },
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
        <div className="settings-nav">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`nav-item ${section === item.id ? "active" : ""}`}
              data-testid={`settings-tab-${item.id}`}
              onClick={() => setSection(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>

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
                      className={`btn ${provider === p.provider ? "btn-primary" : ""}`}
                      style={{ height: 28, fontSize: 12 }}
                      onClick={() => {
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
                  <input id="set-provider" className="field-input" value={provider} onChange={(e) => setProvider(e.target.value)} />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="set-model">{tr("模型名称", "Model ID")}</label>
                  <input id="set-model" className="field-input" value={model} onChange={(e) => setModel(e.target.value)} />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="set-endpoint">{tr("API 端点 URL", "API Endpoint URL")}</label>
                  <input id="set-endpoint" className="field-input" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} />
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
                            .flatMap((p) => p.models.slice(0, 5).map((m) => `${p.provider}::${m}`));
                          onChangeVisibleModels(readyKeys);
                        }}
                      >
                        {tr("全选可用", "Select Ready")}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        style={{ height: 26, fontSize: 11.5 }}
                        onClick={() => onChangeVisibleModels([`${provider}::${model}`])}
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
                          {p.models.slice(0, 5).map((m) => {
                            const key = `${p.provider}::${m}`;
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
                                    pr.models.slice(0, 5).map((mm) => `${pr.provider}::${mm}`)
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
            </>
          ) : null}

          {section === "mcp" ? (
            <>
              <div className="section-card">
                <div className="field-label">已配置的 MCP 服务器（{mcpServers.length}）</div>
                {mcpServers.length === 0 ? (
                  <div className="empty-state" style={{ padding: 12 }}>尚未配置外部 MCP 服务器</div>
                ) : (
                  mcpServers.map((s) => (
                    <div key={s.name} className="timeline-item">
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
                            onClick={async () => {
                              await client.rpc("mcp.toggle", { name: s.name });
                              await loadSectionData();
                            }}
                          >
                            {s.enabled ? "已启用" : "已停用"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger"
                            onClick={async () => {
                              await client.rpc("mcp.remove", { name: s.name });
                              await loadSectionData();
                            }}
                          >
                            移除
                          </button>
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="section-card">
                <div className="field-label">官方 MCP 预设一键添加</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {mcpPresets.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className="btn"
                      title={p.description}
                      onClick={async () => {
                        const res = await client.rpc<{ ok: boolean; message: string }>("mcp.addPreset", { presetId: p.id });
                        onToast(res.message, res.ok ? "info" : "error");
                        await loadSectionData();
                      }}
                    >
                      + {p.id}
                    </button>
                  ))}
                </div>
              </div>

              <div className="section-card">
                <div className="field-label">添加自定义 Stdio MCP</div>
                <div style={{ display: "flex", gap: 8 }}>
                  <input className="field-input" placeholder="名称" value={customMcpName} onChange={(e) => setCustomMcpName(e.target.value)} />
                  <input className="field-input" placeholder="命令 (如 npx)" value={customMcpCmd} onChange={(e) => setCustomMcpCmd(e.target.value)} />
                  <input className="field-input" style={{ flex: 1 }} placeholder="参数 (空格分隔)" value={customMcpArgs} onChange={(e) => setCustomMcpArgs(e.target.value)} />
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
                    添加
                  </button>
                </div>
              </div>
            </>
          ) : null}

          {section === "skills" ? (
            <div className="section-card">
              <div className="field-label">已发现 Skills 技能（{skills.length}）</div>
              {skills.length === 0 ? (
                <div className="empty-state">当前目录未发现已安装技能</div>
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
                        查看定义
                      </button>
                    </div>
                    <div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>{sk.description || "无描述"}</div>
                  </div>
                ))
              )}
              {skillPreview ? (
                <div style={{ marginTop: 10 }}>
                  <div className="row-between">
                    <strong>SKILL.md · {skillPreview.name}</strong>
                    <button type="button" className="text-btn" onClick={() => setSkillPreview(null)}>关闭预览</button>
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
                <label className="field-label" htmlFor="perm-mode-sel">默认工具授权策略</label>
                <select
                  id="perm-mode-sel"
                  className="field-input"
                  value={settings?.permissionMode ?? "ask"}
                  onChange={(e) => void onChangePermissionMode(e.target.value as DesktopPermissionMode)}
                >
                  <option value="ask">ask — 执行高风险工具前弹出桌面确认</option>
                  <option value="allow">allow — 自动放行常规工具</option>
                  <option value="deny">deny — 默认拒绝未显式允许的工具</option>
                </select>
              </div>
              <div className="field-group">
                <label className="field-label" htmlFor="perm-explain-input">策略模拟测试（输入工具名）</label>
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
                      const res = await client.rpc<{ decision: string; matchedRule: string; reason: string; effect: string }>(
                        "permissions.explain",
                        { toolName: permTestTool }
                      );
                      setPermExplain(res);
                    }}
                  >
                    检测判定结果
                  </button>
                </div>
                {permExplain ? (
                  <div className="timeline-item" style={{ marginTop: 6 }}>
                    <strong>判定：{permExplain.decision}（{permExplain.effect}）</strong>
                    <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                      命中规则：{permExplain.matchedRule} · {permExplain.reason}
                    </div>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}

          {section === "memory" ? (
            <div className="section-card">
              <div className="row-between">
                <span className="field-label">本地持久化记忆（共 {memorySummary?.totalEntries ?? 0} 条）</span>
                <button type="button" className="btn" onClick={() => void onCompactContext()}>
                  立即压缩当前会话上下文
                </button>
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  className="field-input"
                  style={{ flex: 1 }}
                  placeholder="搜索记忆条目关键词…"
                  value={memoryQuery}
                  onChange={(e) => setMemoryQuery(e.target.value)}
                />
                <button type="button" className="btn btn-primary" onClick={() => void handleSearchMemory()}>
                  搜索记忆
                </button>
              </div>
              {(memorySummary?.entries ?? []).length === 0 ? (
                <div className="empty-state">暂无记忆条目</div>
              ) : (
                (memorySummary?.entries ?? []).map((entry) => (
                  <div key={entry.id} className="timeline-item">
                    <div style={{ fontSize: 12.5 }}>{entry.content}</div>
                    <div className="timeline-item-meta">{entry.source} · {entry.id}</div>
                  </div>
                ))
              )}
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
                  <span>{tr("折叠/展开左侧边栏", "Toggle Left Sidebar")}</span><span className="kbd-hint">Ctrl + B</span>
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
                <div className="field-label">本地数据目录（点击在资源管理器打开）</div>
                {settings?.storagePaths ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12.5 }}>
                    {Object.entries(settings.storagePaths).map(([label, p]) => (
                      <div key={label} className="row-between">
                        <span
                          title={p}
                          style={{ fontFamily: "var(--font-mono)", color: "var(--text-secondary)", minWidth: 0, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                        >
                          <strong>{label}:</strong> {p}
                        </span>
                        <button type="button" className="text-btn" style={{ flexShrink: 0 }} onClick={() => void client.revealInFolder(p)}>
                          定位
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>

              <div className="section-card">
                <div className="field-label">运行时资源与健康检查（Doctor）</div>
                {overview ? (
                  <pre className="code-pre" style={{ background: "var(--bg-code)", padding: 10, borderRadius: 6 }}>
                    {JSON.stringify(overview, null, 2)}
                  </pre>
                ) : null}
                {doctorChecks.map((c, idx) => (
                  <div key={idx} className="timeline-item">
                    <div className="row-between">
                      <strong>{c.name}</strong>
                      <span className={`status-pill tone-${c.status === "pass" ? "ok" : c.status === "warn" ? "warn" : "err"}`}>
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
