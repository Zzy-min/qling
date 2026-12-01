import React, { useEffect, useMemo, useRef, useState } from "react";
import type { DesktopSessionListItem } from "@protocol";
import type { ActiveNavView, DensityMode, ResolvedTheme, ThemeMode } from "../state/useDesktopWorkbench";

interface CommandPaletteProps {
  open: boolean;
  sessions: DesktopSessionListItem[];
  theme: ThemeMode;
  resolvedTheme: ResolvedTheme;
  density: DensityMode;
  onClose: () => void;
  onNewSession: () => void;
  onSelectSession: (sessionId: string) => void;
  onSelectView: (view: ActiveNavView) => void;
  onPickWorkspace: () => void;
  onToggleTheme: () => void;
  onToggleDensity: () => void;
  onNewWindow: () => void;
  onOpenBrowser?: () => void;
}

interface PaletteCommand {
  id: string;
  label: string;
  hint: string;
  run: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  sessions,
  theme,
  resolvedTheme,
  density,
  onClose,
  onNewSession,
  onSelectSession,
  onSelectView,
  onPickWorkspace,
  onToggleTheme,
  onToggleDensity,
  onNewWindow,
  onOpenBrowser,
}) => {
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (open) {
      previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setQuery("");
      setSelectedIdx(0);
      setTimeout(() => inputRef.current?.focus(), 16);
    } else if (previousFocusRef.current) {
      previousFocusRef.current.focus();
      previousFocusRef.current = null;
    }
  }, [open]);

  const commands = useMemo<PaletteCommand[]>(() => {
    const base: PaletteCommand[] = [
      { id: "new-chat", label: "新建对话", hint: "Ctrl+N", run: onNewSession },
      ...(onOpenBrowser
        ? [{ id: "open-browser", label: "打开侧边栏网页搜索 / 内置浏览器", hint: "Ctrl+Shift+B", run: onOpenBrowser }]
        : []),
      { id: "pick-ws", label: "切换项目工作区文件夹…", hint: "Workspace", run: onPickWorkspace },
      { id: "v-chat", label: "前往：对话工作台", hint: "View", run: () => onSelectView("chat") },
      { id: "v-missions", label: "前往：Mission 任务中心", hint: "View", run: () => onSelectView("missions") },
      { id: "v-cua", label: "前往：Computer Use 桌面控制工作区", hint: "View", run: () => onSelectView("computerUse") },
      { id: "v-files", label: "前往：文件与成果工作区", hint: "View", run: () => onSelectView("files") },
      { id: "v-approvals", label: "前往：授权与审计中心", hint: "View", run: () => onSelectView("approvals") },
      { id: "v-settings", label: "前往：设置与系统管理", hint: "Ctrl+,", run: () => onSelectView("settings") },
      {
        id: "theme",
        label:
          resolvedTheme === "dark"
            ? `切换为浅色主题 (Alabaster) · 当前 ${theme}`
            : `切换为深色主题 (Obsidian) · 当前 ${theme}`,
        hint: "Theme",
        run: onToggleTheme,
      },
      {
        id: "density",
        label: density === "compact" ? "切换为舒适界面密度" : "切换为紧凑界面密度",
        hint: "Density",
        run: onToggleDensity,
      },
      { id: "new-win", label: "新建独立桌面窗口", hint: "Ctrl+Shift+N", run: onNewWindow },
      ...sessions.slice(0, 15).map((s) => ({
        id: `sess-${s.sessionId}`,
        label: `切换会话：${s.title}`,
        hint: `${s.turnCount} 轮`,
        run: () => onSelectSession(s.sessionId),
      })),
    ];
    const q = query.trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      (c) => c.label.toLowerCase().includes(q) || c.hint.toLowerCase().includes(q)
    );
  }, [
    density,
    onNewSession,
    onNewWindow,
    onOpenBrowser,
    onPickWorkspace,
    onSelectSession,
    onSelectView,
    onToggleDensity,
    onToggleTheme,
    query,
    resolvedTheme,
    sessions,
    theme,
  ]);

  if (!open) return null;

  const activeCommandId = commands[selectedIdx]?.id;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="命令面板"
      data-testid="command-palette"
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.key === "Tab") {
          e.preventDefault();
          inputRef.current?.focus();
        }
      }}
    >
      <div className="palette-box" onClick={(e) => e.stopPropagation()}>
        <input
          ref={inputRef}
          className="palette-input"
          role="combobox"
          aria-expanded="true"
          aria-controls="command-palette-listbox"
          aria-activedescendant={activeCommandId ? `palette-opt-${activeCommandId}` : undefined}
          placeholder="搜索命令、切换页面或跳转历史会话…"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setSelectedIdx(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setSelectedIdx((i) => Math.min(commands.length - 1, i + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSelectedIdx((i) => Math.max(0, i - 1));
            } else if (e.key === "Enter" && commands[selectedIdx]) {
              e.preventDefault();
              commands[selectedIdx].run();
              onClose();
            } else if (e.key === "Escape") {
              e.preventDefault();
              onClose();
            }
          }}
        />
        <div className="palette-list" id="command-palette-listbox" role="listbox">
          {commands.length === 0 ? (
            <div className="empty-state">无匹配项</div>
          ) : (
            commands.map((cmd, idx) => (
              <button
                key={cmd.id}
                id={`palette-opt-${cmd.id}`}
                type="button"
                role="option"
                aria-selected={idx === selectedIdx}
                className={`palette-item ${idx === selectedIdx ? "selected" : ""}`}
                onClick={() => {
                  cmd.run();
                  onClose();
                }}
              >
                <span>{cmd.label}</span>
                <span className="kbd-hint">{cmd.hint}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
