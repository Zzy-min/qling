import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { DesktopSessionListItem } from "@protocol";
import { Sidebar } from "./Sidebar";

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

describe("Codex-style Sidebar", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("groups threads by project, prioritizes active workspace, supports collapse and per-project + creation", () => {
    const onNewInWs = vi.fn();
    const onPickWs = vi.fn();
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
        workspaceDir: "d:\\projects\\alpha\\", // different casing/trailing slash should fold into Alpha
        updatedAt: new Date(Date.now() - 300_000).toISOString(),
      }),
    ];

    render(
      <Sidebar
        width={256}
        activeView="chat"
        sessions={sessions}
        activeSessionId="sess-alpha"
        pendingApprovalCount={0}
        activeMissionsCount={1}
        changedFilesCount={2}
        workspaceDir={"D:\\Projects\\Alpha"}
        gitBranch="main"
        onSelectView={vi.fn()}
        onNewSession={vi.fn()}
        onSelectSession={vi.fn()}
        onForkSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onPickWorkspace={onPickWs}
        onNewSessionInWorkspace={onNewInWs}
      />
    );

    const alphaGroup = screen.getByTestId("project-group-Alpha");
    const betaGroup = screen.getByTestId("project-group-Beta");
    // Active workspace Alpha appears before Beta despite older timestamp
    expect(alphaGroup.compareDocumentPosition(betaGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Active workspace git branch chip renders
    expect(screen.getByText("main")).toBeTruthy();

    // Case-folded Alpha session appears under Alpha
    expect(alphaGroup.textContent).toContain("Alpha UI 优化");

    // Per-project `+` invokes workspace-scoped session creation
    fireEvent.click(screen.getByTestId("project-new-Beta"));
    expect(onNewInWs).toHaveBeenCalledWith("D:\\Projects\\Beta");

    // Collapse Alpha group hides its thread
    fireEvent.click(screen.getByTestId("project-toggle-Alpha"));
    expect(screen.queryByTestId("session-item-sess-alpha")).toBeNull();

    // Add project button calls onPickWorkspace
    fireEvent.click(screen.getByTestId("sidebar-add-project"));
    expect(onPickWs).toHaveBeenCalledTimes(1);
  });

  it("renders status micro-indicators and supports pin/unpin persistence", () => {
    const sessions: DesktopSessionListItem[] = [
      makeSessionItem({
        sessionId: "sess-run",
        title: "长任务跑测中",
        runStatus: "running",
      }),
      makeSessionItem({
        sessionId: "sess-wait",
        title: "等待授权确认",
        runStatus: "awaiting_approval",
        hasPendingApproval: true,
      }),
    ];

    const { rerender } = render(
      <Sidebar
        width={256}
        activeView="chat"
        sessions={sessions}
        activeSessionId="sess-run"
        pendingApprovalCount={1}
        activeMissionsCount={0}
        changedFilesCount={0}
        workspaceDir={"D:\\Projects\\Alpha"}
        onSelectView={vi.fn()}
        onNewSession={vi.fn()}
        onSelectSession={vi.fn()}
        onForkSession={vi.fn()}
        onDeleteSession={vi.fn()}
      />
    );

    expect(screen.getByTestId("sidebar-running-count").textContent).toContain("1 运行中");
    expect(screen.getByLabelText("正在执行")).toBeTruthy();
    expect(screen.getByText("待授权")).toBeTruthy();

    // Pin the running thread -> creates pinned section & persists in localStorage
    fireEvent.click(screen.getByTestId("pin-session-sess-run"));
    expect(screen.getByTestId("pinned-threads-section")).toBeTruthy();
    expect(JSON.parse(localStorage.getItem("qling.pinnedSessions") || "[]")).toContain("sess-run");

    // Rerender preserves pinned state cleanly
    rerender(
      <Sidebar
        width={256}
        activeView="chat"
        sessions={sessions}
        activeSessionId="sess-run"
        pendingApprovalCount={1}
        activeMissionsCount={0}
        changedFilesCount={0}
        workspaceDir={"D:\\Projects\\Alpha"}
        onSelectView={vi.fn()}
        onNewSession={vi.fn()}
        onSelectSession={vi.fn()}
        onForkSession={vi.fn()}
        onDeleteSession={vi.fn()}
      />
    );
    expect(screen.getByTestId("pinned-threads-section")).toBeTruthy();

    // Unpin removes pinned section
    fireEvent.click(screen.getByTestId("pin-session-sess-run"));
    expect(screen.queryByTestId("pinned-threads-section")).toBeNull();
  });

  it("provides on-demand inline search, status filter pills, locale switching, and footer settings", () => {
    const onSelectView = vi.fn();
    const sessions: DesktopSessionListItem[] = [
      makeSessionItem({ sessionId: "sess-a", title: "修复登录鉴权", runStatus: "running" }),
      makeSessionItem({ sessionId: "sess-b", title: "重构侧边栏样式", runStatus: "idle" }),
    ];

    const { rerender } = render(
      <Sidebar
        width={256}
        activeView="chat"
        sessions={sessions}
        activeSessionId="sess-a"
        pendingApprovalCount={0}
        activeMissionsCount={0}
        changedFilesCount={0}
        workspaceDir={"D:\\Projects\\Alpha"}
        onSelectView={onSelectView}
        onNewSession={vi.fn()}
        onSelectSession={vi.fn()}
        onForkSession={vi.fn()}
        onDeleteSession={vi.fn()}
      />
    );

    // Search input is hidden by default until toggled
    expect(screen.queryByTestId("sidebar-search-input")).toBeNull();
    fireEvent.click(screen.getByTestId("sidebar-search-toggle"));
    const searchInput = screen.getByTestId("sidebar-search-input") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "侧边栏" } });
    expect(screen.queryByTestId("session-item-sess-a")).toBeNull();
    expect(screen.getByTestId("session-item-sess-b")).toBeTruthy();

    // Esc clears query and closes inline search
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(screen.queryByTestId("sidebar-search-input")).toBeNull();
    expect(screen.getByTestId("session-item-sess-a")).toBeTruthy();

    // Status filter: running
    fireEvent.click(screen.getByTestId("sidebar-filter-toggle"));
    fireEvent.click(screen.getByTestId("filter-running"));
    expect(screen.getByTestId("session-item-sess-a")).toBeTruthy();
    expect(screen.queryByTestId("session-item-sess-b")).toBeNull();

    // Footer settings & English locale
    fireEvent.click(screen.getByTestId("nav-settings"));
    expect(onSelectView).toHaveBeenCalledWith("settings");

    rerender(
      <Sidebar
        width={256}
        activeView="chat"
        sessions={sessions}
        activeSessionId="sess-a"
        pendingApprovalCount={0}
        activeMissionsCount={0}
        changedFilesCount={0}
        workspaceDir={"D:\\Projects\\Alpha"}
        locale="en"
        onSelectView={onSelectView}
        onNewSession={vi.fn()}
        onSelectSession={vi.fn()}
        onForkSession={vi.fn()}
        onDeleteSession={vi.fn()}
      />
    );
    expect(screen.getByText("New thread")).toBeTruthy();
    expect(screen.getByText("Settings")).toBeTruthy();
  });

  it("supports inline worktree naming form and submits custom branch name", () => {
    const onCreateWorktree = vi.fn();
    render(
      <Sidebar
        width={256}
        activeView="chat"
        sessions={[]}
        activeSessionId=""
        pendingApprovalCount={0}
        activeMissionsCount={0}
        changedFilesCount={0}
        workspaceDir={"D:\\Projects\\Alpha"}
        worktrees={[
          { name: "main", path: "D:\\Projects\\Alpha", branch: "main", head: "abc1234", isMain: true },
        ]}
        onCreateWorktree={onCreateWorktree}
        onSelectView={vi.fn()}
        onNewSession={vi.fn()}
        onSelectSession={vi.fn()}
        onForkSession={vi.fn()}
        onDeleteSession={vi.fn()}
      />
    );

    fireEvent.click(screen.getByTestId("sidebar-worktree-create"));
    const input = screen.getByTestId("sidebar-worktree-name-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "feat/celadon-ui" } });
    fireEvent.click(screen.getByTestId("sidebar-worktree-submit"));
    expect(onCreateWorktree).toHaveBeenCalledWith("feat/celadon-ui");
  });
});
