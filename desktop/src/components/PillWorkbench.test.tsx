import fs from "node:fs";
import path from "node:path";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { DesktopSessionListItem } from "@protocol";
import type { DesktopBridgeClient } from "../lib/desktop-client";
import { SettingsCenter } from "./SettingsCenter";
import { ThreadSwitcherPopover } from "./ThreadSwitcherPopover";
import { TitleBar } from "./TitleBar";

function makeSessionItem(overrides: Partial<DesktopSessionListItem> = {}): DesktopSessionListItem {
  const id = overrides.sessionId ?? "sess-1";
  return {
    sessionId: id,
    name: id,
    title: "默认线程",
    workspaceDir: "D:\\Projects\\Alpha",
    createdAt: new Date(Date.now() - 120_000).toISOString(),
    updatedAt: new Date(Date.now() - 120_000).toISOString(),
    turnCount: 3,
    messageCount: 6,
    sessionTokens: 1200,
    compactionCount: 0,
    runStatus: "idle",
    hasPendingApproval: false,
    ...overrides,
  };
}

describe("Stitch Option 2 Zero-Sidebar Pill Workbench", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("TitleBar renders thread switcher pill, new task +, 5 pill tabs, terracotta alert, and kill switch", () => {
    const onSelectView = vi.fn();
    const onNewSession = vi.fn();
    const onToggleKillSwitch = vi.fn();
    const onToggleSwitcher = vi.fn();

    render(
      <TitleBar
        workspaceDir="D:\\Projects\\qling"
        gitBranch="main"
        sessionTitle="OAuth2 回调修复"
        runStatus="awaiting_approval"
        activeView="chat"
        pendingApprovalCount={2}
        activeMissionsCount={1}
        changedFilesCount={3}
        killSwitchActive={false}
        inspectorOpen={true}
        inspectorBadgeCount={2}
        theme="light"
        resolvedTheme="light"
        onToggleThreadSwitcher={onToggleSwitcher}
        onSelectView={onSelectView}
        onNewSession={onNewSession}
        onToggleKillSwitch={onToggleKillSwitch}
        onToggleInspector={vi.fn()}
        onPickWorkspace={vi.fn()}
        onToggleTheme={vi.fn()}
        onOpenPalette={vi.fn()}
        onNewWindow={vi.fn()}
      />,
    );

    const pill = screen.getByTestId("thread-switcher-pill");
    expect(pill.textContent).toContain("qling");
    expect(pill.textContent).toContain("OAuth2 回调修复");
    fireEvent.click(pill);
    expect(onToggleSwitcher).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("new-thread-btn"));
    expect(onNewSession).toHaveBeenCalledTimes(1);

    const approvalsTab = screen.getByTestId("nav-approvals");
    expect(approvalsTab.className).toContain("is-alert");
    expect(approvalsTab.textContent).toContain("2");
    fireEvent.click(approvalsTab);
    expect(onSelectView).toHaveBeenCalledWith("approvals");

    const killBtn = screen.getByTestId("titlebar-kill-switch");
    expect(killBtn.textContent).toContain("紧急停止");
    fireEvent.click(killBtn);
    expect(onToggleKillSwitch).toHaveBeenCalledWith(true);
  });

  it("ThreadSwitcherPopover groups by workspace, folds case, supports pin/collapse/filter/create", () => {
    const onNewInWs = vi.fn();
    const onPickWs = vi.fn();
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const sessions: DesktopSessionListItem[] = [
      makeSessionItem({
        sessionId: "sess-beta",
        title: "Beta API 调试",
        workspaceDir: "D:\\Projects\\Beta",
        updatedAt: new Date(Date.now() - 60_000).toISOString(),
      }),
      makeSessionItem({
        sessionId: "sess-alpha",
        title: "Alpha UI 优化",
        workspaceDir: "d:\\projects\\alpha\\",
        updatedAt: new Date(Date.now() - 300_000).toISOString(),
      }),
    ];

    render(
      <ThreadSwitcherPopover
        open
        onClose={onClose}
        sessions={sessions}
        activeSessionId="sess-alpha"
        workspaceDir={"D:\\Projects\\Alpha"}
        gitBranch="main"
        onSelectSession={onSelect}
        onNewSession={vi.fn()}
        onNewSessionInWorkspace={onNewInWs}
        onForkSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onPickWorkspace={onPickWs}
      />,
    );

    const alphaGroup = screen.getByTestId("project-group-Alpha");
    const betaGroup = screen.getByTestId("project-group-Beta");
    expect(alphaGroup.compareDocumentPosition(betaGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(alphaGroup.textContent).toContain("Alpha UI 优化");

    // Per-project `+`
    fireEvent.click(screen.getByTestId("project-new-Beta"));
    expect(onNewInWs).toHaveBeenCalledWith("D:\\Projects\\Beta");

    // Pin persistence
    fireEvent.click(screen.getByTestId("session-pin-sess-alpha"));
    expect(JSON.parse(localStorage.getItem("qling.pinnedSessions") || "[]")).toContain("sess-alpha");

    // Collapse hides thread
    fireEvent.click(screen.getByTestId("project-toggle-Alpha"));
    expect(screen.queryByTestId("session-item-sess-alpha")).toBeNull();

    // Workspace picker
    fireEvent.click(screen.getByTestId("sidebar-add-project"));
    expect(onPickWs).toHaveBeenCalledTimes(1);
  });

  it("Permanent architectural invariants: legacy sidebar removed, Stitch tokens active, CSS budget enforced", () => {
    const desktopSrc = path.resolve(__dirname, "..");
    expect(fs.existsSync(path.join(desktopSrc, "components", "Sidebar.tsx"))).toBe(false);
    expect(fs.existsSync(path.join(desktopSrc, "styles", "codex-sidebar.css"))).toBe(false);

    const tokens = fs.readFileSync(path.join(desktopSrc, "styles", "tokens.css"), "utf8");
    expect(tokens).toContain("#fbf9f6");
    expect(tokens).toContain("#131412");

    const stylesDir = path.join(desktopSrc, "styles");
    const totalCssLines = fs
      .readdirSync(stylesDir)
      .filter((f) => f.endsWith(".css"))
      .reduce((sum, f) => sum + fs.readFileSync(path.join(stylesDir, f), "utf8").split(/\r?\n/).length, 0);
    expect(totalCssLines).toBeLessThan(4700);

    // Electron smoke gate must assert the active thread switcher pill instead of deleted Sidebar
    const electronMain = fs.readFileSync(path.join(desktopSrc, "..", "electron", "main.cjs"), "utf8");
    expect(electronMain).toContain('data-testid="thread-switcher-pill"');
    expect(electronMain).not.toContain('data-testid="desktop-sidebar"');

    // High-risk confirm button warning style must not be shadowed by a duplicate rule
    const appCss = fs.readFileSync(path.join(stylesDir, "app.css"), "utf8");
    expect((appCss.match(/^\.btn-high-risk-confirm\s*\{/gm) || []).length).toBe(1);
  });

  it("SettingsCenter organizes left navigation into 3 clear groups and reports section changes", () => {
    const mockClient = { rpc: vi.fn(async () => ({})) } as unknown as DesktopBridgeClient;
    const onSectionChange = vi.fn();
    render(
      <SettingsCenter
        client={mockClient}
        settings={null}
        theme="light"
        fontScale="md"
        density="comfortable"
        approvalsSlot={<div>Approvals</div>}
        computerUseSlot={<div>CUA</div>}
        onSectionChange={onSectionChange}
        onSettingsUpdated={vi.fn()}
        onChangeTheme={vi.fn()}
        onChangeFontScale={vi.fn()}
        onChangeDensity={vi.fn()}
        onChangePermissionMode={vi.fn(async () => {})}
        onCompactContext={vi.fn(async () => {})}
        onToast={vi.fn()}
      />,
    );
    expect(screen.getByTestId("settings-group-core")).toBeTruthy();
    expect(screen.getByTestId("settings-group-governance")).toBeTruthy();
    expect(screen.getByTestId("settings-group-system")).toBeTruthy();

    fireEvent.click(screen.getByTestId("settings-tab-approvals"));
    expect(onSectionChange).toHaveBeenCalledWith("approvals");

    const desktopSrc = path.resolve(__dirname, "..");
    const appCss = fs.readFileSync(path.join(desktopSrc, "styles", "app.css"), "utf8");
    expect(appCss).toContain(".approvals-embedded { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; overflow: hidden; }");
    expect(appCss).toContain("padding: 12px 24px;");
  });
});
