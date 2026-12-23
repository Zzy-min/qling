import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

afterEach(cleanup);
import type { DesktopApprovalItem, DesktopSessionDetail } from "@protocol";
import { ApprovalCard } from "./ApprovalCard";
import { ChatWorkbench } from "./ChatWorkbench";
import { CommandPalette } from "./CommandPalette";
import { TitleBar } from "./TitleBar";
import { ApprovalsView } from "./ApprovalsView";
import { SettingsCenter } from "./SettingsCenter";
import type { DesktopBridgeClient } from "../lib/desktop-client";
import { MarkdownRenderer } from "../lib/markdown";
import { humanizeTimelineTitle, resolveEffectiveTimelineStatus, statusMeta } from "../lib/format";

function makeSession(overrides: Partial<DesktopSessionDetail> = {}): DesktopSessionDetail {
  return {
    sessionId: "sess-fe11",
    name: "sess-fe11",
    title: "Frontend 11.0 Test",
    workspaceDir: "D:\\Projects\\Active\\AI\\qling",
    mode: "agent",
    permissionMode: "ask",
    model: "deepseek-flash",
    provider: "deepseek",
    endpoint: "https://api.deepseek.com",
    contextWindow: 128000,
    sessionTokens: 12000,
    promptTokens: 8000,
    completionTokens: 4000,
    turnCount: 1,
    compactionCount: 0,
    runStatus: "paused",
    activeRunId: null,
    recoveryState: null,
    messages: [],
    timeline: [],
    pendingApprovals: [],
    interruptedRunNotice: "上一轮在完成前被中断",
    toolCount: 12,
    ...overrides,
  };
}

describe("Qling Frontend 11.0 verification", () => {
  it("P0: high-risk ApprovalCard avoids deceptive btn-primary and renders impact guidance", () => {
    const onResolve = vi.fn();
    const approval: DesktopApprovalItem = {
      requestId: "req-high-1",
      sessionId: "sess-fe11",
      runId: "run-1",
      toolName: "bash",
      arguments: { command: "rm -rf ./dist-temp" },
      argSummary: "rm -rf ./dist-temp",
      reason: "执行删除命令需要人工确认",
      riskLevel: "high",
      timestamp: Date.now(),
      status: "pending",
    };

    render(<ApprovalCard approval={approval} onResolve={onResolve} />);
    const allowBtn = screen.getByTestId("approval-allow-req-high-1");
    expect(allowBtn.className).not.toContain("btn-primary");
    expect(allowBtn.className).toContain("btn-high-risk-confirm");
    expect(screen.getByText(/可能不可撤销/)).toBeTruthy();
    expect(screen.getByText(/影响说明/)).toBeTruthy();

    fireEvent.click(screen.getByTestId("approval-deny-req-high-1"));
    expect(onResolve).toHaveBeenCalledWith("req-high-1", "deny");
  });

  it("P0: format helpers prevent stale blinking running state and humanize internal event titles", () => {
    expect(resolveEffectiveTimelineStatus("running", "paused")).toBe("interrupted");
    expect(resolveEffectiveTimelineStatus("queued", "idle")).toBe("interrupted");
    expect(resolveEffectiveTimelineStatus("running", "running")).toBe("running");
    expect(humanizeTimelineTitle("attempt_started")).toBe("开始尝试执行");
    expect(humanizeTimelineTitle("attempt_completed")).toBe("执行尝试完成");
    expect(humanizeTimelineTitle("finish · result_evaluated")).toBe("结束 · 结果已评估");
    expect(statusMeta("interrupted").pulsing).toBe(false);
    expect(statusMeta("succeeded").symbol).toBe("✓");
  });

  it("P1: ChatWorkbench collapses >= 4 completed tool calls into an expandable group while keeping failed tools visible", () => {
    const onDraftChange = vi.fn();
    const onDismissInterrupted = vi.fn();
    const session = makeSession({
      messages: [
        {
          id: "msg-a1",
          role: "assistant",
          content: "已完成全部代码检查。",
          timestamp: Date.now(),
          status: "complete",
          toolCalls: [
            { id: "t1", toolName: "read", args: {}, summary: "a.ts", status: "succeeded", startedAt: 1, durationMs: 20 },
            { id: "t2", toolName: "read", args: {}, summary: "b.ts", status: "succeeded", startedAt: 2, durationMs: 30 },
            { id: "t3", toolName: "patch", args: {}, summary: "c.ts", status: "succeeded", startedAt: 3, durationMs: 40 },
            { id: "t4", toolName: "bash", args: {}, summary: "npm test", status: "succeeded", startedAt: 4, durationMs: 50 },
            { id: "t5", toolName: "bash", args: {}, summary: "npm run lint", status: "failed", isError: true, startedAt: 5, durationMs: 60 },
          ],
        },
      ],
    });

    render(
      <ChatWorkbench
        session={session}
        presets={[]}
        draft=""
        onDraftChange={onDraftChange}
        onSend={vi.fn(async () => true)}
        onCancel={vi.fn(async () => {})}
        onRegenerate={vi.fn(async () => {})}
        onRewind={vi.fn(async () => {})}
        onCompact={vi.fn(async () => {})}
        onDismissInterrupted={onDismissInterrupted}
        onPickFiles={vi.fn(async () => [])}
        onChangeMode={vi.fn(async () => {})}
        onChangeModel={vi.fn(async () => {})}
        onResolveApproval={vi.fn(async () => {})}
        onRecoveryAction={vi.fn(async () => {})}
        onOpenExternal={vi.fn()}
        onOpenFile={vi.fn()}
      />
    );

    expect(screen.getByTestId("tool-call-group")).toBeTruthy();
    expect(screen.getByText(/已完成 4 步工具执行/)).toBeTruthy();
    // Failed tool stays visible outside the collapsed group
    expect(screen.getByText("npm run lint")).toBeTruthy();

    // Expanding the group reveals the 4 completed tool calls
    fireEvent.click(screen.getByTestId("tool-call-group-toggle"));
    expect(screen.getByText("a.ts")).toBeTruthy();

    // Interrupted banner provides actionable recovery & dismiss controls
    fireEvent.click(screen.getByText("知道了"));
    expect(onDismissInterrupted).toHaveBeenCalledTimes(1);
  });

  it("P1: MarkdownRenderer renders inline and block math expressions safely", () => {
    render(
      <MarkdownRenderer
        content={"公式 $a^2 + b^2 = c^2$ 如下：\n\n$$\nE = mc^2\n$$"}
      />
    );
    expect(screen.getByText("a^2 + b^2 = c^2")).toBeTruthy();
    expect(screen.getByRole("math").textContent).toContain("E = mc^2");
  });

  it("P4: CommandPalette exposes ARIA listbox/option semantics and keyboard execution", () => {
    const onToggleDensity = vi.fn();
    const onClose = vi.fn();
    render(
      <CommandPalette
        open
        sessions={[]}
        theme="system"
        resolvedTheme="dark"
        density="comfortable"
        onClose={onClose}
        onNewSession={vi.fn()}
        onSelectSession={vi.fn()}
        onSelectView={vi.fn()}
        onPickWorkspace={vi.fn()}
        onToggleTheme={vi.fn()}
        onToggleDensity={onToggleDensity}
        onNewWindow={vi.fn()}
      />
    );

    const listbox = screen.getByRole("listbox");
    expect(listbox).toBeTruthy();
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "紧凑" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onToggleDensity).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Qling Studio v2: TitleBar pill nav streamlines primary views while SettingsCenter mounts Approvals and Computer Use slots cleanly", () => {
    const onSelectView = vi.fn();
    render(
      <TitleBar
        workspaceDir="D:\\Projects\\qling"
        gitBranch="main"
        sessionTitle="新对话"
        runStatus="idle"
        activeView="chat"
        inspectorOpen={false}
        inspectorBadgeCount={0}
        theme="light"
        resolvedTheme="light"
        onSelectView={onSelectView}
        onToggleInspector={vi.fn()}
        onPickWorkspace={vi.fn()}
        onToggleTheme={vi.fn()}
        onOpenPalette={vi.fn()}
        onNewWindow={vi.fn()}
      />
    );
    expect(screen.getByTestId("nav-chat")).toBeTruthy();
    expect(screen.getByTestId("nav-missions")).toBeTruthy();
    expect(screen.getByTestId("nav-files")).toBeTruthy();
    expect(screen.getByTestId("nav-approvals")).toBeTruthy();
    expect(screen.getByTestId("nav-settings")).toBeTruthy();
    expect(screen.queryByTestId("nav-more-toggle")).toBeNull();

    cleanup();
    const mockClient = { rpc: vi.fn(async () => ({})) } as unknown as DesktopBridgeClient;
    const { container } = render(
      <SettingsCenter
        client={mockClient}
        settings={null}
        theme="light"
        fontScale="md"
        density="comfortable"
        initialSection="approvals"
        approvalsSlot={<div data-testid="slot-approvals">Approvals Slot</div>}
        computerUseSlot={<div data-testid="slot-cua">CUA Slot</div>}
        onSettingsUpdated={vi.fn()}
        onChangeTheme={vi.fn()}
        onChangeFontScale={vi.fn()}
        onChangeDensity={vi.fn()}
        onChangePermissionMode={vi.fn(async () => {})}
        onCompactContext={vi.fn(async () => {})}
        onToast={vi.fn()}
      />
    );
    expect(screen.getByTestId("slot-approvals")).toBeTruthy();
    expect(container.querySelector(".settings-panel-slot")).toBeTruthy();
    fireEvent.click(screen.getByText("桌面控制 (CUA)"));
    expect(screen.getByTestId("slot-cua")).toBeTruthy();
    expect(container.querySelector(".settings-panel-wide")).toBeTruthy();
  });

  it("Qling Studio: ApprovalCard collapses raw JSON by default and ChatWorkbench renders Plan banner", () => {
    const onResolve = vi.fn();
    const approval: DesktopApprovalItem = {
      requestId: "req-studio-1",
      sessionId: "sess-fe11",
      runId: "run-1",
      toolName: "bash",
      arguments: { command: "git status --short" },
      argSummary: "git status --short",
      reason: "检查工作区变更",
      riskLevel: "medium",
      timestamp: Date.now(),
      status: "pending",
    };

    render(<ApprovalCard approval={approval} onResolve={onResolve} />);
    expect(screen.getByTestId("approval-cmd-req-studio-1").textContent).toContain("$ git status --short");
    expect(screen.queryByTestId("approval-raw-json-req-studio-1")).toBeNull();
    fireEvent.click(screen.getByTestId("approval-toggle-json-req-studio-1"));
    expect(screen.getByTestId("approval-raw-json-req-studio-1")).toBeTruthy();

    const onChangeMode = vi.fn(async () => {});
    render(
      <ChatWorkbench
        session={makeSession({ mode: "plan" })}
        presets={[]}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn(async () => true)}
        onCancel={vi.fn(async () => {})}
        onRegenerate={vi.fn(async () => {})}
        onRewind={vi.fn(async () => {})}
        onCompact={vi.fn(async () => {})}
        onPickFiles={vi.fn(async () => [])}
        onChangeMode={onChangeMode}
        onChangeModel={vi.fn(async () => {})}
        onResolveApproval={vi.fn(async () => {})}
        onRecoveryAction={vi.fn(async () => {})}
        onOpenExternal={vi.fn()}
        onOpenFile={vi.fn()}
      />
    );
    expect(screen.getByTestId("plan-mode-banner")).toBeTruthy();
    fireEvent.click(screen.getByTestId("exit-plan-mode-btn"));
    expect(onChangeMode).toHaveBeenCalledWith("agent");
  });

  it("renders assistant message actions (copy/regenerate/rewind) below the assistant content", () => {
    const { container } = render(
      <ChatWorkbench
        session={makeSession({
          messages: [
            { id: "u1", role: "user", content: "你好", timestamp: 1, status: "complete" },
            { id: "a1", role: "assistant", content: "你好，我是轻灵。", timestamp: 2, status: "complete" },
          ],
        })}
        presets={[]}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn(async () => true)}
        onCancel={vi.fn(async () => {})}
        onRegenerate={vi.fn(async () => {})}
        onRewind={vi.fn(async () => {})}
        onCompact={vi.fn(async () => {})}
        onPickFiles={vi.fn(async () => [])}
        onChangeMode={vi.fn(async () => {})}
        onChangeModel={vi.fn(async () => {})}
        onResolveApproval={vi.fn(async () => {})}
        onRecoveryAction={vi.fn(async () => {})}
        onOpenExternal={vi.fn()}
        onOpenFile={vi.fn()}
      />
    );
    const assistant = container.querySelector('[data-testid="chat-msg-assistant"]');
    const contentEl = assistant?.querySelector(".md-content");
    const actionsEl = screen.getByTestId("assistant-msg-actions");
    expect(contentEl).toBeTruthy();
    expect(
      Boolean(contentEl && (contentEl.compareDocumentPosition(actionsEl) & Node.DOCUMENT_POSITION_FOLLOWING))
    ).toBe(true);
    expect(actionsEl.textContent).toContain("复制");
    expect(actionsEl.textContent).toContain("重新生成");
    expect(actionsEl.textContent).toContain("回退本轮");
  });

  it("Qling Studio: TitleBar renders Ctrl+K on Windows and ⌘K on macOS", () => {
    const platformSpy = vi.spyOn(navigator, "platform", "get");
    platformSpy.mockReturnValue("Win32");
    const { rerender, container } = render(
      <TitleBar
        workspaceDir="D:\\Projects\\qling"
        gitBranch="main"
        sessionTitle="新对话"
        runStatus="idle"
        sidebarOpen
        inspectorOpen={false}
        inspectorBadgeCount={0}
        theme="dark"
        resolvedTheme="dark"
        onToggleSidebar={vi.fn()}
        onToggleInspector={vi.fn()}
        onPickWorkspace={vi.fn()}
        onToggleTheme={vi.fn()}
        onOpenPalette={vi.fn()}
        onNewWindow={vi.fn()}
      />
    );
    expect(screen.getByTestId("palette-kbd-chip").textContent).toBe("Ctrl+K");
    expect(container.querySelector(".palette-btn-label")?.textContent).toBe("命令面板");

    platformSpy.mockReturnValue("MacIntel");
    rerender(
      <TitleBar
        workspaceDir="/Users/dev/qling"
        gitBranch="main"
        sessionTitle="新对话"
        runStatus="idle"
        sidebarOpen
        inspectorOpen={false}
        inspectorBadgeCount={0}
        theme="dark"
        resolvedTheme="dark"
        onToggleSidebar={vi.fn()}
        onToggleInspector={vi.fn()}
        onPickWorkspace={vi.fn()}
        onToggleTheme={vi.fn()}
        onOpenPalette={vi.fn()}
        onNewWindow={vi.fn()}
      />
    );
    expect(screen.getByTestId("palette-kbd-chip").textContent).toBe("⌘K");
    platformSpy.mockRestore();
  });

  it("Qling Studio: ApprovalsView truncates long audit args and SettingsCenter wraps long MCP paths without crushing buttons", async () => {
    const longArg = "action=click, pid=7448, snapshot_id=e2012148-cc58-416b-b49f-fd788a0a1d25, window_id=1640284, x=500, y=400";
    const mockClient = {
      rpc: vi.fn(async (method: string) => {
        if (method === "approval.audit") {
          return {
            items: [
              {
                requestId: "aud-1",
                sessionId: "session-1795803212502",
                runId: "run-1",
                toolName: "computer_use",
                arguments: {},
                argSummary: longArg,
                reason: "这个操作可能具有破坏性",
                riskLevel: "high",
                timestamp: Date.now(),
                resolvedAt: Date.now(),
                status: "allowed",
              },
            ],
          };
        }
        if (method === "permissions.get") return { rules: [] };
        if (method === "mcp.list") {
          return {
            servers: [
              {
                name: "rea",
                transport: "stdio",
                command: "node",
                args: ["C:\\Users\\Lenovo\\AppData\\Roaming\\npm\\node_modules\\rea-agents\\scripts\\rea.mjs", "--mcp"],
                enabled: true,
              },
            ],
            presets: [],
          };
        }
        if (method === "mcp.presets") return { presets: [] };
        if (method === "skills.list") return { skills: [] };
        if (method === "memory.summary") return { totalEntries: 0, entries: [] };
        if (method === "diagnostics.overview") return { ok: true };
        return {};
      }),
    } as unknown as DesktopBridgeClient;

    const { container } = render(
      <ApprovalsView
        client={mockClient}
        pendingApprovals={[]}
        permissionMode="allow"
        onResolveApproval={vi.fn(async () => {})}
        onChangePermissionMode={vi.fn(async () => {})}
      />
    );
    const titleEl = await screen.findByText(longArg);
    expect(titleEl.getAttribute("title")).toBe(longArg);
    expect(container.querySelector(".audit-item-main")).toBeTruthy();

    cleanup();
    const { container: settingsContainer } = render(
      <SettingsCenter
        client={mockClient}
        settings={null}
        theme="light"
        fontScale="md"
        density="comfortable"
        onSettingsUpdated={vi.fn()}
        onChangeTheme={vi.fn()}
        onChangeFontScale={vi.fn()}
        onChangeDensity={vi.fn()}
        onChangePermissionMode={vi.fn(async () => {})}
        onCompactContext={vi.fn(async () => {})}
        onToast={vi.fn()}
      />
    );
    fireEvent.click(screen.getByText("MCP 外部工具"));
    await screen.findByText("rea");
    expect(settingsContainer.querySelector(".mcp-server-row")).toBeTruthy();
    expect(settingsContainer.querySelector(".mcp-server-info")).toBeTruthy();
    expect(settingsContainer.querySelector(".mcp-server-actions")).toBeTruthy();
  });

  it("Qling Studio v3: SettingsCenter renders model-visibility-card and Appearance locale switches", () => {
    const mockClient = { rpc: vi.fn(async () => ({})) } as unknown as DesktopBridgeClient;
    const onChangeVisibleModels = vi.fn();
    const onChangeLocale = vi.fn();

    render(
      <SettingsCenter
        client={mockClient}
        settings={{
          provider: "deepseek",
          model: "deepseek-chat",
          endpoint: "https://api.deepseek.com",
          hasApiKey: true,
          apiKeyMasked: "sk-1••••99",
          requiresApiKey: true,
          contextWindow: 128000,
          permissionMode: "ask",
          presets: [
            {
              id: "deepseek",
              displayName: "DeepSeek",
              provider: "deepseek",
              endpoint: "https://api.deepseek.com",
              model: "deepseek-chat",
              requiresApiKey: true,
              models: ["deepseek-chat", "deepseek-reasoner"],
              available: true,
            },
          ],
          storagePaths: {
            workspaceDir: "D:\\repo",
            stateDir: "D:\\state",
            envFile: "D:\\.env",
            sessionsDir: "D:\\sessions",
            missionsDir: "D:\\missions",
          },
        }}
        theme="dark"
        fontScale="md"
        density="comfortable"
        locale="zh"
        visibleModels={null}
        onChangeLocale={onChangeLocale}
        onChangeVisibleModels={onChangeVisibleModels}
        onSettingsUpdated={vi.fn()}
        onChangeTheme={vi.fn()}
        onChangeFontScale={vi.fn()}
        onChangeDensity={vi.fn()}
        onChangePermissionMode={vi.fn(async () => {})}
        onCompactContext={vi.fn(async () => {})}
        onToast={vi.fn()}
      />
    );

    expect(screen.getByTestId("model-visibility-card")).toBeTruthy();
    fireEvent.click(screen.getByTestId("toggle-visible-model-deepseek::deepseek-reasoner"));
    expect(onChangeVisibleModels).toHaveBeenCalledWith(["deepseek::deepseek-chat"]);

    fireEvent.click(screen.getByText("外观、语言与快捷键"));
    fireEvent.click(screen.getByTestId("settings-locale-en"));
    expect(onChangeLocale).toHaveBeenCalledWith("en");
  });
});
