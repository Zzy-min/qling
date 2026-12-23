import React from "react";
import type {
  DesktopSessionListItem,
  DesktopTimelineStatus,
  DesktopWorktreeInfo,
} from "@protocol";
import { basenameOf, statusMeta } from "../lib/format";
import { t, type DesktopLocale } from "../lib/i18n";
import type {
  ActiveNavView,
  ResolvedTheme,
  ThemeMode,
} from "../state/useDesktopWorkbench";
import {
  IconChevronDown,
  IconGlobe,
  IconInspector,
  IconMoon,
  IconPlus,
  IconSearch,
  IconStop,
  IconSun,
} from "./Icons";
import { ThreadSwitcherPopover } from "./ThreadSwitcherPopover";

export interface TitleBarProps {
  workspaceDir: string;
  gitBranch: string | null;
  sessionTitle: string;
  runStatus: DesktopTimelineStatus | "idle";
  sidebarOpen?: boolean;
  inspectorOpen: boolean;
  inspectorBadgeCount: number;
  browserActive?: boolean;
  theme: ThemeMode;
  resolvedTheme: ResolvedTheme;
  activeView?: ActiveNavView;
  sessions?: DesktopSessionListItem[];
  activeSessionId?: string;
  pendingApprovalCount?: number;
  activeMissionsCount?: number;
  changedFilesCount?: number;
  worktrees?: DesktopWorktreeInfo[];
  killSwitchActive?: boolean;
  threadSwitcherOpen?: boolean;
  onToggleThreadSwitcher?: () => void;
  onCloseThreadSwitcher?: () => void;
  onSelectView?: (view: ActiveNavView) => void;
  onNewSession?: () => void;
  onSelectSession?: (sessionId: string) => void;
  onForkSession?: (sessionId: string) => void;
  onDeleteSession?: (sessionId: string) => void;
  onNewSessionInWorkspace?: (workspaceDir: string) => void;
  onCreateWorktree?: (name?: string) => Promise<void> | void;
  onRemoveWorktree?: (worktreePath: string) => Promise<void> | void;
  onToggleKillSwitch?: (nextActive: boolean) => void | Promise<void>;
  onToggleSidebar?: () => void;
  onToggleInspector: () => void;
  onToggleBrowser?: () => void;
  onPickWorkspace: () => void;
  onToggleTheme: () => void;
  onOpenPalette: () => void;
  onNewWindow: () => void;
  locale?: DesktopLocale;
  onChangeLocale?: (next: DesktopLocale) => void;
}

export const TitleBar: React.FC<TitleBarProps> = ({
  workspaceDir,
  gitBranch,
  sessionTitle,
  runStatus,
  inspectorOpen,
  inspectorBadgeCount,
  browserActive,
  theme,
  resolvedTheme,
  activeView = "chat",
  sessions = [],
  activeSessionId = "",
  pendingApprovalCount = 0,
  activeMissionsCount = 0,
  changedFilesCount = 0,
  worktrees = [],
  killSwitchActive = false,
  threadSwitcherOpen = false,
  onToggleThreadSwitcher,
  onCloseThreadSwitcher,
  onSelectView,
  onNewSession,
  onSelectSession,
  onForkSession,
  onDeleteSession,
  onNewSessionInWorkspace,
  onCreateWorktree,
  onRemoveWorktree,
  onToggleKillSwitch,
  onToggleSidebar,
  onToggleInspector,
  onToggleBrowser,
  onPickWorkspace,
  onToggleTheme,
  onOpenPalette,
  onNewWindow: _onNewWindow,
  locale = "zh",
  onChangeLocale,
}) => {
  const status = statusMeta(runStatus);
  const isActiveRun = runStatus !== "idle" && runStatus !== "succeeded";
  const isMac =
    typeof navigator !== "undefined" &&
    /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || "");
  const paletteShortcut = isMac ? "⌘K" : "Ctrl+K";
  const wsName = workspaceDir ? basenameOf(workspaceDir) : "未选工作区";
  const shortTitle = sessionTitle || "新对话";

  const handleToggleSwitcher = () => {
    if (onToggleThreadSwitcher) onToggleThreadSwitcher();
    else if (onToggleSidebar) onToggleSidebar();
    else onPickWorkspace();
  };

  const navItems: Array<{
    id: ActiveNavView;
    testId: string;
    label: string;
    badge?: number;
    alert?: boolean;
    active: boolean;
  }> = [
    {
      id: "chat",
      testId: "nav-chat",
      label: locale === "en" ? "Chat" : "对话",
      active: activeView === "chat",
    },
    {
      id: "missions",
      testId: "nav-missions",
      label: locale === "en" ? "Missions" : "自动任务",
      badge: activeMissionsCount > 0 ? activeMissionsCount : undefined,
      active: activeView === "missions",
    },
    {
      id: "files",
      testId: "nav-files",
      label: locale === "en" ? "Files" : "文件",
      badge: changedFilesCount > 0 ? changedFilesCount : undefined,
      active: activeView === "files",
    },
    {
      id: "approvals",
      testId: "nav-approvals",
      label: locale === "en" ? "Approvals" : "授权与审计",
      badge: pendingApprovalCount > 0 ? pendingApprovalCount : undefined,
      alert: pendingApprovalCount > 0,
      active: activeView === "approvals",
    },
    {
      id: "settings",
      testId: "nav-settings",
      label: locale === "en" ? "MCP & Settings" : "MCP & 设置",
      active: activeView === "settings" || activeView === "computerUse",
    },
  ];

  return (
    <header className="titlebar" data-testid="desktop-titlebar">
      {/* Left: Brand mark + Thread Switcher Pill + New Task + */}
      <div className="titlebar-left">
        <span className="brand-dot" aria-hidden="true" title="Qling Studio">轻</span>

        <div className="thread-switcher-anchor">
          <button
            type="button"
            className={`thread-pill ${threadSwitcherOpen ? "open" : ""}`}
            data-testid="thread-switcher-pill"
            aria-expanded={threadSwitcherOpen}
            aria-haspopup="dialog"
            title={`当前工作区：${workspaceDir || wsName}\n点击切换线程或工作区 (Ctrl+B)`}
            onClick={handleToggleSwitcher}
          >
            {isActiveRun ? (
              <span
                className={`thread-pill-dot tone-${status.tone} ${status.pulsing ? "pulse" : ""}`}
                data-testid="titlebar-run-status"
                title={status.label}
              />
            ) : null}
            <span className="thread-pill-ws">{wsName}</span>
            <span className="thread-pill-sep">·</span>
            <span className="thread-pill-title">{shortTitle}</span>
            <IconChevronDown size={13} className="thread-pill-caret" />
          </button>

          {onCloseThreadSwitcher && onSelectSession && onNewSession && onForkSession && onDeleteSession ? (
            <ThreadSwitcherPopover
              open={threadSwitcherOpen}
              onClose={onCloseThreadSwitcher}
              sessions={sessions}
              activeSessionId={activeSessionId}
              workspaceDir={workspaceDir}
              gitBranch={gitBranch}
              worktrees={worktrees}
              onSelectSession={onSelectSession}
              onNewSession={onNewSession}
              onNewSessionInWorkspace={onNewSessionInWorkspace}
              onForkSession={onForkSession}
              onDeleteSession={onDeleteSession}
              onPickWorkspace={onPickWorkspace}
              onCreateWorktree={onCreateWorktree}
              onRemoveWorktree={onRemoveWorktree}
            />
          ) : null}
        </div>

        <button
          type="button"
          className="new-thread-btn"
          data-testid="new-thread-btn"
          title="新任务 (Ctrl+N)"
          aria-label="新任务"
          onClick={() => (onNewSession ? onNewSession() : onPickWorkspace())}
        >
          <IconPlus size={14} />
        </button>
      </div>

      {/* Center: Minimal Pill Mode Tabs */}
      <nav className="titlebar-center" aria-label="主工作区切换">
        <div className="mode-tabs-pill">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              data-testid={item.testId}
              className={`mode-tab-btn ${item.active ? "active" : ""} ${item.alert ? "is-alert" : ""}`}
              aria-current={item.active ? "page" : undefined}
              onClick={() => onSelectView?.(item.id)}
            >
              <span>{item.label}</span>
              {item.badge !== undefined ? (
                <span className="mode-tab-badge">{item.badge > 99 ? "99+" : item.badge}</span>
              ) : null}
            </button>
          ))}
        </div>
      </nav>

      {/* Right: Command Palette, Theme, Locale, Browser, Inspector, Kill Switch */}
      <div className="titlebar-right">
        <button
          type="button"
          className="palette-trigger-btn"
          title={`命令面板与快速跳转 (${paletteShortcut})`}
          aria-label="打开命令面板"
          onClick={onOpenPalette}
        >
          <IconSearch size={13} />
          <span className="palette-btn-label">{t(locale, "commandPalette")}</span>
          <span className="kbd-chip" data-testid="palette-kbd-chip">{paletteShortcut}</span>
        </button>

        <button
          type="button"
          className="icon-btn"
          title={
            theme === "system"
              ? `跟随系统（${resolvedTheme === "dark" ? "深色" : "浅色"}）· 点击切换`
              : resolvedTheme === "dark"
                ? "切换到浅色主题"
                : "切换到深色主题"
          }
          aria-label="切换深浅主题"
          data-testid="theme-toggle-btn"
          onClick={onToggleTheme}
        >
          {resolvedTheme === "dark" ? <IconSun size={15} /> : <IconMoon size={15} />}
        </button>

        {onChangeLocale ? (
          <button
            type="button"
            className="locale-pill-btn"
            data-testid="titlebar-locale-toggle"
            title="切换语言 (ZH / EN)"
            onClick={() => onChangeLocale(locale === "zh" ? "en" : "zh")}
          >
            {locale === "zh" ? "ZH" : "EN"}
          </button>
        ) : null}

        {onToggleBrowser ? (
          <button
            type="button"
            className={`icon-btn ${browserActive ? "active" : ""}`}
            title="内嵌浏览器 (Ctrl+Shift+B)"
            aria-label="打开或收起内嵌浏览器"
            data-testid="browser-toggle-btn"
            onClick={onToggleBrowser}
          >
            <IconGlobe size={15} />
          </button>
        ) : null}

        <button
          type="button"
          className={`icon-btn ${inspectorOpen ? "active" : ""}`}
          title="展开/收起工件舞台 (Ctrl+I)"
          aria-label="折叠或展开右侧工件舞台"
          data-testid="inspector-toggle-btn"
          onClick={onToggleInspector}
        >
          <IconInspector size={15} />
          {inspectorBadgeCount > 0 ? (
            <span className="icon-badge">{inspectorBadgeCount > 9 ? "9+" : inspectorBadgeCount}</span>
          ) : null}
        </button>

        {onToggleKillSwitch ? (
          <button
            type="button"
            className={`kill-switch-btn ${killSwitchActive ? "active" : ""}`}
            data-testid="titlebar-kill-switch"
            title={killSwitchActive ? "解除后端急停，恢复工具执行" : "立即中止所有运行中任务并锁定工具"}
            onClick={() => void onToggleKillSwitch(!killSwitchActive)}
          >
            <IconStop size={12} />
            <span>{killSwitchActive ? "解除急停" : "紧急停止"}</span>
          </button>
        ) : null}
      </div>
    </header>
  );
};
