import React from "react";
import type { DesktopTimelineStatus } from "@protocol";
import { basenameOf, statusMeta } from "../lib/format";
import { t, type DesktopLocale } from "../lib/i18n";
import type { ResolvedTheme, ThemeMode } from "../state/useDesktopWorkbench";
import {
  IconBranch,
  IconFolder,
  IconGlobe,
  IconInspector,
  IconMoon,
  IconSearch,
  IconSidebar,
  IconSun,
} from "./Icons";

interface TitleBarProps {
  workspaceDir: string;
  gitBranch: string | null;
  sessionTitle: string;
  runStatus: DesktopTimelineStatus | "idle";
  sidebarOpen: boolean;
  inspectorOpen: boolean;
  inspectorBadgeCount: number;
  browserActive?: boolean;
  theme: ThemeMode;
  resolvedTheme: ResolvedTheme;
  onToggleSidebar: () => void;
  onToggleInspector: () => void;
  onToggleBrowser?: () => void;
  onPickWorkspace: () => void;
  onToggleTheme: () => void;
  onOpenPalette: () => void;
  onNewWindow: () => void;
  locale?: DesktopLocale;
}

export const TitleBar: React.FC<TitleBarProps> = ({
  workspaceDir,
  gitBranch,
  sessionTitle,
  runStatus,
  sidebarOpen,
  inspectorOpen,
  inspectorBadgeCount,
  browserActive,
  theme,
  resolvedTheme,
  onToggleSidebar,
  onToggleInspector,
  onToggleBrowser,
  onPickWorkspace,
  onToggleTheme,
  onOpenPalette,
  onNewWindow: _onNewWindow,
  locale = "zh",
}) => {
  const status = statusMeta(runStatus);
  const isQuietStatus = runStatus === "idle" || runStatus === "succeeded";
  const isMac =
    typeof navigator !== "undefined" &&
    /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || "");
  const paletteShortcut = isMac ? "⌘K" : "Ctrl+K";

  return (
    <header className="titlebar" data-testid="desktop-titlebar">
      <div className="titlebar-left">
        <button
          type="button"
          className={`icon-btn ${sidebarOpen ? "active" : ""}`}
          title="折叠/展开左侧边栏 (Ctrl+B)"
          aria-label="折叠或展开左侧边栏"
          onClick={onToggleSidebar}
        >
          <IconSidebar />
        </button>

        <span className="brand-mark">
          <span className="brand-dot" aria-hidden="true">轻</span>
          <span>Qling Studio</span>
        </span>

        <button
          type="button"
          className="workspace-pill"
          title={`当前工作区：${workspaceDir}\n点击切换项目目录`}
          onClick={onPickWorkspace}
        >
          <IconFolder size={13} />
          <span className="ws-name">{workspaceDir ? basenameOf(workspaceDir) : "未选择工作区"}</span>
          {gitBranch ? (
            <span className="git-branch" title={`Git 分支：${gitBranch}`}>
              <IconBranch size={11} /> {gitBranch}
            </span>
          ) : null}
        </button>
      </div>

      <div className="titlebar-center">
        <span className="session-title-crumb" title={sessionTitle}>
          {sessionTitle || "新对话"}
        </span>
        <span
          className={`status-pill tone-${status.tone} ${status.pulsing ? "pulse" : ""} ${isQuietStatus ? "status-pill-quiet" : ""}`}
          data-testid="titlebar-run-status"
        >
          <span className="status-dot" />
          <span>{status.label}</span>
        </span>
      </div>

      <div className="titlebar-right">
        <button
          type="button"
          className="composer-pill-btn"
          title={`命令面板与快速跳转 (${paletteShortcut})`}
          aria-label="打开命令面板"
          onClick={onOpenPalette}
        >
          <IconSearch />
          <span className="palette-btn-label">{t(locale, "commandPalette")}</span>
          <span className="kbd-chip" data-testid="palette-kbd-chip">{paletteShortcut}</span>
        </button>

        <button
          type="button"
          className="icon-btn"
          title={
            theme === "system"
              ? `当前跟随系统（${resolvedTheme === "dark" ? "深色" : "浅色"}）· 点击切换`
              : resolvedTheme === "dark"
                ? "切换到浅色主题"
                : "切换到深色主题"
          }
          aria-label="切换深浅主题"
          data-testid="theme-toggle-btn"
          onClick={onToggleTheme}
        >
          {resolvedTheme === "dark" ? <IconSun /> : <IconMoon />}
        </button>

        {onToggleBrowser ? (
          <button
            type="button"
            className={`icon-btn ${browserActive ? "active" : ""}`}
            title="侧边栏网页搜索 / 内置浏览器 (Ctrl+Shift+B)"
            aria-label="打开或收起侧边栏内置浏览器"
            data-testid="browser-toggle-btn"
            onClick={onToggleBrowser}
          >
            <IconGlobe />
          </button>
        ) : null}

        <button
          type="button"
          className={`icon-btn ${inspectorOpen ? "active" : ""}`}
          title="展开/收起执行检查器 (Ctrl+I)"
          aria-label="折叠或展开右侧检查器"
          data-testid="inspector-toggle-btn"
          onClick={onToggleInspector}
        >
          <IconInspector />
          {inspectorBadgeCount > 0 ? (
            <span className="icon-badge">{inspectorBadgeCount > 9 ? "9+" : inspectorBadgeCount}</span>
          ) : null}
        </button>
      </div>
    </header>
  );
};
