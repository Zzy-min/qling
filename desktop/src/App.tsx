import React, { useEffect, useMemo, useRef, useState } from "react";
import { ApprovalsView } from "./components/ApprovalsView";
import { GovernancePanel } from "./components/GovernancePanel";
import { ChatWorkbench } from "./components/ChatWorkbench";
import { CommandPalette } from "./components/CommandPalette";
import { ComputerUseMiniPip } from "./components/ComputerUseMiniPip";
import { ComputerUseWorkspace } from "./components/ComputerUseWorkspace";
import { FilesWorkspace } from "./components/FilesWorkspace";
import { InspectorPane } from "./components/InspectorPane";
import { MissionCenter } from "./components/MissionCenter";
import { SettingsCenter } from "./components/SettingsCenter";
import { Sidebar } from "./components/Sidebar";
import { TitleBar } from "./components/TitleBar";
import { OnboardingWizard } from "./components/OnboardingWizard";
import { getDesktopClient, type DesktopBridgeClient } from "./lib/desktop-client";
import { t } from "./lib/i18n";
import { useDesktopWorkbench } from "./state/useDesktopWorkbench";
import { useWorktreeManager } from "./state/useWorktreeManager";
import { useWorkbenchPreferences } from "./state/useWorkbenchPreferences";

interface AppProps {
  client?: DesktopBridgeClient;
}

export const App: React.FC<AppProps> = ({ client: injectedClient }) => {
  const client = useMemo(() => injectedClient ?? getDesktopClient(), [injectedClient]);
  const wb = useDesktopWorkbench(client);
  const wt = useWorktreeManager(client, wb.workspaceDir);
  const [governancePosture, setGovernancePosture] = useState({
    killSwitchActive: false,
    sandboxKind: "soft-path",
    a2aProtocolVersion: "1.0.0",
  });
  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");

  useEffect(() => {
    let active = true;
    void client
      .rpc<{ killSwitchActive: boolean; sandboxKind: string; a2aProtocolVersion: string }>("governance.status")
      .then((res) => {
        if (active && res && typeof res.killSwitchActive === "boolean") {
          setGovernancePosture({
            killSwitchActive: res.killSwitchActive,
            sandboxKind: res.sandboxKind || "soft-path",
            a2aProtocolVersion: res.a2aProtocolVersion || "1.0.0",
          });
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [client]);

  const handleToggleKillSwitch = async (nextActive: boolean) => {
    try {
      const res = await client.rpc<{
        killSwitchActive: boolean;
        sandboxKind: string;
        a2aProtocolVersion: string;
        canceledRuns?: number;
      }>("governance.setKillSwitch", { active: nextActive });
      if (res && typeof res.killSwitchActive === "boolean") {
        setGovernancePosture({
          killSwitchActive: res.killSwitchActive,
          sandboxKind: res.sandboxKind || "soft-path",
          a2aProtocolVersion: res.a2aProtocolVersion || "1.0.0",
        });
      }
      wb.pushToast(
        nextActive
          ? `已激活后端急停${res?.canceledRuns ? `并中止 ${res.canceledRuns} 个运行中任务` : ""}`
          : "已解除后端急停，恢复受控工具执行",
        nextActive ? "warn" : "info",
      );
    } catch (err) {
      wb.pushToast(err instanceof Error ? err.message : "切换急停状态失败", "error");
    }
  };

  const handleApplyDiffHunk = async (relativePath: string, patch: string, action: "stage" | "revert") => {
    try {
      const res = await client.rpc<{ ok: boolean; error?: string }>("workspace.applyHunk", {
        relativePath,
        patch,
        action,
        sessionId: wb.activeSessionId || undefined,
      });
      if (!res?.ok) {
        wb.pushToast(res?.error || "应用 Hunk 失败", "error");
      } else {
        wb.pushToast(action === "revert" ? `已回滚 ${relativePath} 片段` : `已暂存 ${relativePath} 片段`, "info");
      }
      await wb.refreshGitDiff();
    } catch (err) {
      wb.pushToast(err instanceof Error ? err.message : "应用 Hunk 失败", "error");
    }
  };
  const prefs = useWorkbenchPreferences();
  const [draggingPane, setDraggingPane] = useState<"left" | "right" | null>(null);
  const [floatingChatExpanded, setFloatingChatExpanded] = useState(false);
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(
    () => typeof window !== "undefined" && window.innerWidth < 1100
  );
  const dragStartRef = useRef<{ x: number; initial: number } | null>(null);

  useEffect(() => {
    const onResize = () => {
      setIsNarrowViewport(window.innerWidth < 1100);
      const maxInsp = Math.max(300, window.innerWidth - (wb.sidebarOpen ? wb.sidebarWidth : 0) - 296);
      if (wb.inspectorOpen && wb.inspectorWidth > maxInsp) {
        wb.updateInspectorWidth(maxInsp);
      }
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [wb.inspectorOpen, wb.inspectorWidth, wb.sidebarOpen, wb.sidebarWidth, wb.updateInspectorWidth]);

  const showNarrowInspectorDrawer =
    isNarrowViewport &&
    wb.inspectorOpen &&
    !wb.inspectorFullscreen &&
    wb.activeView === "chat";

  const isInspectorFullscreen =
    wb.inspectorOpen &&
    wb.inspectorFullscreen &&
    wb.activeView === "chat";

  useEffect(() => {
    if (!wb.inspectorFullscreen) {
      setFloatingChatExpanded(false);
    }
  }, [wb.inspectorFullscreen]);

  useEffect(() => {
    if (wb.pendingApprovals.length > 0 && isInspectorFullscreen) {
      setFloatingChatExpanded(true);
    }
  }, [wb.pendingApprovals.length, isInspectorFullscreen]);

  useEffect(() => {
    if (!showNarrowInspectorDrawer && !isInspectorFullscreen) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || wb.paletteOpen) return;
      if (isInspectorFullscreen) {
        wb.setInspectorFullscreen(false);
      } else if (showNarrowInspectorDrawer) {
        wb.toggleInspector();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showNarrowInspectorDrawer, isInspectorFullscreen, wb.paletteOpen, wb.setInspectorFullscreen, wb.toggleInspector]);

  const beginDrag = (side: "left" | "right", startX: number) => {
    setDraggingPane(side);
    dragStartRef.current = {
      x: startX,
      initial: side === "left" ? wb.sidebarWidth : wb.inspectorWidth,
    };

    const onMove = (ev: MouseEvent) => {
      if (!dragStartRef.current) return;
      const dx = ev.clientX - dragStartRef.current.x;
      const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
      if (side === "left") {
        const raw = dragStartRef.current.initial + dx;
        const maxLeft = Math.max(216, vw - (wb.inspectorOpen ? wb.inspectorWidth : 0) - 296);
        wb.updateSidebarWidth(Math.min(raw, maxLeft));
      } else {
        const raw = dragStartRef.current.initial - dx;
        const maxRight = Math.max(300, vw - (wb.sidebarOpen ? wb.sidebarWidth : 0) - 296);
        wb.updateInspectorWidth(Math.min(raw, maxRight));
      }
    };

    const onUp = (ev: MouseEvent) => {
      if (dragStartRef.current) {
        const dx = ev.clientX - dragStartRef.current.x;
        if (side === "left" && dragStartRef.current.initial + dx < 145 && wb.sidebarOpen) {
          wb.toggleSidebar();
        } else if (side === "right" && dragStartRef.current.initial - dx < 210 && wb.inspectorOpen) {
          wb.toggleInspector();
        }
      }
      setDraggingPane(null);
      dragStartRef.current = null;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  if (wb.loading && !wb.activeSession) {
    return (
      <div className="desktop-shell" style={{ alignItems: "center", justifyContent: "center", gap: 10 }}>
        <span className="brand-dot" style={{ width: 28, height: 28, fontSize: 15 }}>轻</span>
        <div style={{ color: "var(--text-secondary)", fontSize: 13.5 }}>
          正在连接本地 Qling Agent 内核…
        </div>
      </div>
    );
  }

  if (wb.bootError && !wb.activeSession) {
    return (
      <div className="desktop-shell" style={{ alignItems: "center", justifyContent: "center", padding: 32 }}>
        <div className="section-card" style={{ maxWidth: 480 }}>
          <h2 style={{ margin: 0, fontSize: 16 }}>桌面宿主初始化失败</h2>
          <p style={{ margin: 0, fontSize: 13, color: "var(--text-secondary)" }}>{wb.bootError}</p>
          <div>
            <button type="button" className="btn btn-primary" onClick={() => void wb.bootstrap()}>
              重新连接
            </button>
          </div>
        </div>
      </div>
    );
  }

  const activeSession = wb.activeSession!;
  const inspectorBadgeCount = wb.pendingApprovals.length + (wb.gitDiff?.files.length ?? 0);
  const displaySessionTitle =
    activeSession.turnCount === 0 && activeSession.title === activeSession.sessionId
      ? "新对话"
      : activeSession.title;

  const mentionCandidates = [
    ...(wb.activeDocumentPath
      ? [
          {
            id: "doc",
            label: `当前文档 · ${wb.activeDocumentPath}`,
            insert: `@${wb.activeDocumentPath}`,
            hint: "文档路径",
          },
        ]
      : []),
    ...(wb.pendingBrowserNavigation?.target
      ? [
          {
            id: "page",
            label: `当前网页 · ${wb.pendingBrowserNavigation.target}`,
            insert: `@${wb.pendingBrowserNavigation.target}`,
            hint: "网页链接",
          },
        ]
      : []),
    ...wb.mentionFiles.map((file) => ({
      id: `file:${file}`,
      label: file,
      insert: `@${file}`,
      hint: "工作区文件",
    })),
  ];

  const slashCommands = [
    { id: "plan", label: "/plan", hint: "只读规划模式" },
    { id: "compact", label: "/compact", hint: "压缩上下文" },
    { id: "review", label: "/review", hint: "审查当前改动" },
    { id: "clear", label: "/clear", hint: "清空输入" },
  ];

  const effectiveInspectorWidth = isNarrowViewport
    ? wb.inspectorWidth
    : Math.min(
        wb.inspectorWidth,
        Math.max(300, (typeof window !== "undefined" ? window.innerWidth : 1280) - (wb.sidebarOpen ? wb.sidebarWidth : 0) - 296),
      );

  return (
    <div className={`desktop-shell ${draggingPane ? "is-resizing" : ""}`}>
      <TitleBar
        workspaceDir={wb.workspaceDir}
        gitBranch={wb.gitBranch}
        sessionTitle={displaySessionTitle}
        runStatus={activeSession.runStatus}
        sidebarOpen={wb.sidebarOpen}
        inspectorOpen={wb.inspectorOpen}
        inspectorBadgeCount={inspectorBadgeCount}
        browserActive={wb.inspectorOpen && wb.inspectorTab === "browser"}
        theme={wb.theme}
        resolvedTheme={wb.resolvedTheme}
        onToggleSidebar={wb.toggleSidebar}
        onToggleInspector={wb.toggleInspector}
        onToggleBrowser={wb.toggleBrowserInSidebar}
        onPickWorkspace={() => void wb.pickWorkspaceDirectory()}
        onToggleTheme={() => wb.setTheme(wb.resolvedTheme === "dark" ? "light" : "dark")}
        onOpenPalette={() => wb.setPaletteOpen(true)}
        onNewWindow={() => void client.newWindow()}
        locale={prefs.locale}
      />

      {wb.bootError || wb.loading ? (
        <div className="notice-banner warn" role="status">
          <span>{wb.loading ? "正在同步本地会话…" : wb.bootError}</span>
          <button type="button" className="btn" disabled={wb.loading} onClick={() => void wb.bootstrap()}>
            重新连接
          </button>
        </div>
      ) : null}
      <div className="desktop-body">
        {wb.sidebarOpen && !isInspectorFullscreen ? (
          <>
            <Sidebar
              width={wb.sidebarWidth}
              activeView={wb.activeView}
              sessions={wb.sessions}
              activeSessionId={wb.activeSessionId}
              pendingApprovalCount={wb.pendingApprovals.length}
              activeMissionsCount={wb.activeMissionsCount}
              changedFilesCount={wb.gitDiff?.files.length ?? 0}
              computerUseStreaming={Boolean(wb.computerUseState?.streaming)}
              workspaceDir={wb.workspaceDir}
              gitBranch={wb.gitBranch}
              browserActive={wb.inspectorOpen && wb.inspectorTab === "browser"}
              onSelectView={wb.setActiveView}
              onNewSession={() => void wb.createSession()}
              onSelectSession={(id) => void wb.selectSession(id)}
              onForkSession={(id) => void wb.forkSession(id)}
              onDeleteSession={(id) => void wb.deleteSession(id)}
              onToggleBrowser={wb.toggleBrowserInSidebar}
              onPickWorkspace={() => void wb.pickWorkspaceDirectory()}
              onNewSessionInWorkspace={(dir) => void wb.createSession(dir)}
              worktrees={wt.worktrees}
              onCreateWorktree={async (name) => {
                try {
                  const created = await wt.createWorktree(name);
                  wb.pushToast(`已创建仓外 Worktree：${created.name}`, "info");
                  if (created?.path) void wb.createSession(created.path);
                } catch (err) {
                  wb.pushToast(err instanceof Error ? err.message : "创建 Worktree 失败", "error");
                }
              }}
              onRemoveWorktree={async (wtPath) => {
                try {
                  await wt.removeWorktree(wtPath);
                  wb.pushToast("已移除 Worktree", "info");
                } catch (err) {
                  wb.pushToast(err instanceof Error ? err.message : "移除 Worktree 失败", "error");
                }
              }}
              locale={prefs.locale}
              onChangeLocale={prefs.setLocale}
            />
            <div
              className={`pane-resizer ${draggingPane === "left" ? "dragging" : ""}`}
              role="separator"
              aria-orientation="vertical"
              aria-label="调整左侧边栏宽度（双击恢复默认）"
              onMouseDown={(e) => beginDrag("left", e.clientX)}
              onDoubleClick={() => wb.updateSidebarWidth(256)}
            />
          </>
        ) : null}

        {wb.activeView === "chat" && !isInspectorFullscreen ? (
          <ChatWorkbench
            session={activeSession}
            presets={wb.settings?.presets ?? []}
            visibleModels={prefs.visibleModels}
            draft={wb.composerDraft}
            onDraftChange={wb.setComposerDraft}
            onSend={wb.sendMessage}
            onPause={wb.pauseRun}
            onCancel={wb.cancelRun}
            locale={prefs.locale}
            onRegenerate={wb.regenerateLast}
            onRewind={wb.rewindSession}
            onCompact={wb.compactSession}
            onDismissInterrupted={wb.dismissInterruptedNotice}
            onPickFiles={() => client.pickFiles()}
            onDropFiles={client.resolveDroppedFiles ? (files) => client.resolveDroppedFiles!(files) : undefined}
            onChangeMode={wb.setAgentMode}
            onChangeModel={wb.setModel}
            onPasteImage={
              client.saveClipboardImage
                ? (dataUrl: string) => client.saveClipboardImage!(dataUrl)
                : undefined
            }
            mentionCandidates={mentionCandidates}
            slashCommands={slashCommands}
            onResolveApproval={wb.resolveApproval}
            onRecoveryAction={wb.applyRecovery}
            onOpenExternal={(url, options) => {
              // 默认在侧边栏网页打开（可与 Agent 共享登录态）；Ctrl/Cmd 点击才交给系统浏览器
              if (options?.external) void client.openExternal(url);
              else wb.openBrowserInSidebar(url, true);
            }}
            onOpenFile={(filePath) => wb.openDocumentInSidebar(filePath)}
          />
        ) : null}

        {wb.activeView === "missions" ? (
          <MissionCenter
            client={client}
            missionSnapshot={wb.missionSnapshot}
            activeSessionId={wb.activeSessionId}
            onJumpToSession={(id) => void wb.selectSession(id)}
            onToast={wb.pushToast}
          />
        ) : null}

        {wb.activeView === "files" ? (
          <FilesWorkspace
            client={client}
            workspaceDir={wb.workspaceDir}
            initialFilePath={wb.focusFilePath}
            gitDiff={wb.gitDiff}
            onRefreshGitDiff={wb.refreshGitDiff}
            onOpenInSidebar={(filePath) => wb.openDocumentInSidebar(filePath)}
            onToast={wb.pushToast}
          />
        ) : null}

        {wb.activeView === "settings" || wb.activeView === "approvals" || wb.activeView === "computerUse" ? (
          <SettingsCenter
            client={client}
            settings={wb.settings}
            theme={wb.theme}
            fontScale={wb.fontScale}
            density={wb.density}
            initialSection={
              wb.activeView === "approvals"
                ? "approvals"
                : wb.activeView === "computerUse"
                  ? "computerUse"
                  : undefined
            }
            approvalsSlot={
              <div className="approvals-shell">
                <GovernancePanel
                  posture={governancePosture}
                  cards={wb.pendingApprovals.map((item) => ({
                    surfaceId: `approval-${item.requestId}`,
                    title: `审批请求：${item.toolName}`,
                    severity: "warning" as const,
                    summary: item.reason ?? "等待人工确认",
                    requestId: item.requestId,
                  }))}
                  onToggleKillSwitch={handleToggleKillSwitch}
                  onResolveSurfaceAction={wb.resolveApproval}
                />
                <ApprovalsView
                  client={client}
                  pendingApprovals={wb.pendingApprovals}
                  permissionMode={activeSession.permissionMode}
                  onResolveApproval={wb.resolveApproval}
                  onChangePermissionMode={wb.setPermissionMode}
                />
              </div>
            }
            computerUseSlot={
              <ComputerUseWorkspace
                client={client}
                activeSessionId={wb.activeSessionId}
                liveState={wb.computerUseState}
                onStateUpdated={wb.setComputerUseState}
                onToast={wb.pushToast}
              />
            }
            onSettingsUpdated={wb.setSettings}
            onChangeTheme={wb.setTheme}
            onChangeFontScale={wb.setFontScale}
            onChangeDensity={wb.setDensity}
            onChangePermissionMode={wb.setPermissionMode}
            onCompactContext={wb.compactSession}
            onToast={wb.pushToast}
            locale={prefs.locale}
            onChangeLocale={prefs.setLocale}
            visibleModels={prefs.visibleModels}
            onChangeVisibleModels={prefs.setVisibleModels}
          />
        ) : null}

        {wb.inspectorOpen && wb.activeView === "chat" && (!isNarrowViewport || isInspectorFullscreen) ? (
          <>
            {!isInspectorFullscreen ? (
              <div
                className={`pane-resizer ${draggingPane === "right" ? "dragging" : ""}`}
                role="separator"
                aria-orientation="vertical"
                aria-label="调整右侧检查器宽度（双击恢复默认）"
                onMouseDown={(e) => beginDrag("right", e.clientX)}
                onDoubleClick={() => wb.updateInspectorWidth(380)}
              />
            ) : null}
            <InspectorPane
              width={effectiveInspectorWidth}
              activeTab={wb.inspectorTab}
              onSelectTab={wb.setInspectorTab}
              session={activeSession}
              allPendingApprovals={wb.pendingApprovals}
              gitDiff={wb.gitDiff}
              onResolveApproval={wb.resolveApproval}
              onRefreshGitDiff={wb.refreshGitDiff}
              onApplyDiffHunk={handleApplyDiffHunk}
              onAnnotateDiffHunk={wb.appendToComposerDraft}
              onOpenFile={wb.openFileInWorkspace}
              onCompact={wb.compactSession}
              onClose={wb.toggleInspector}
              isFullscreen={isInspectorFullscreen}
              onToggleFullscreen={wb.toggleInspectorFullscreen}
              onResizeWidth={(nextW) => {
                const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
                if (nextW > 540 && wb.sidebarOpen && vw - wb.sidebarWidth - nextW < 300) {
                  wb.toggleSidebar();
                }
                wb.updateInspectorWidth(nextW);
              }}
              onExportDiagnostics={async (defaultName, content) => {
                const res = await client.saveFile(defaultName, content);
                if (res.saved) wb.pushToast(`已导出脱敏诊断：${res.filePath ?? defaultName}`);
              }}
              client={client}
              activeDocumentPath={wb.activeDocumentPath}
              recentDocuments={wb.recentDocuments}
              autoOpenDocuments={wb.autoOpenDocuments}
              onSelectDocument={(p) => wb.openDocumentInSidebar(p)}
              onCloseDocument={wb.closeDocumentInSidebar}
              onToggleAutoOpenDocuments={wb.setAutoOpenDocuments}
              pendingBrowserNavigation={wb.pendingBrowserNavigation}
              documentReloadVersion={wb.documentReloadVersion}
              onSendDocumentToChat={wb.appendToComposerDraft}
              browserCommand={wb.browserCommand}
              onBrowserCommandResult={wb.replyBrowserCommand}
              onCaptureBrowserPage={
                client.captureBrowserPage
                  ? (webContentsId: number) => client.captureBrowserPage!(webContentsId)
                  : undefined
              }
              onSendBrowserToChat={wb.appendToComposerDraft}
              onOpenExternalUrl={(url) => void client.openExternal(url)}
              onToast={wb.pushToast}
              locale={prefs.locale}
            />
            {isInspectorFullscreen ? (
              <div className="floating-chat-layer" data-testid="floating-chat-layer">
                <ChatWorkbench
                  session={activeSession}
                  presets={wb.settings?.presets ?? []}
                  visibleModels={prefs.visibleModels}
                  draft={wb.composerDraft}
                  onDraftChange={wb.setComposerDraft}
                  onSend={wb.sendMessage}
                  onPause={wb.pauseRun}
                  onCancel={wb.cancelRun}
                  locale={prefs.locale}
                  onRegenerate={wb.regenerateLast}
                  onRewind={wb.rewindSession}
                  onCompact={wb.compactSession}
                  onDismissInterrupted={wb.dismissInterruptedNotice}
                  onPickFiles={() => client.pickFiles()}
                  onDropFiles={client.resolveDroppedFiles ? (files) => client.resolveDroppedFiles!(files) : undefined}
                  onChangeMode={wb.setAgentMode}
                  onChangeModel={wb.setModel}
            onPasteImage={
              client.saveClipboardImage
                ? (dataUrl: string) => client.saveClipboardImage!(dataUrl)
                : undefined
            }
            mentionCandidates={mentionCandidates}
            slashCommands={slashCommands}
                  onResolveApproval={wb.resolveApproval}
                  onRecoveryAction={wb.applyRecovery}
                  onOpenExternal={(url, options) => {
              // 默认在侧边栏网页打开（可与 Agent 共享登录态）；Ctrl/Cmd 点击才交给系统浏览器
              if (options?.external) void client.openExternal(url);
              else wb.openBrowserInSidebar(url, true);
            }}
                  onOpenFile={(filePath) => wb.openDocumentInSidebar(filePath)}
                  floating
                  floatingExpanded={floatingChatExpanded}
                  onToggleFloatingExpanded={() => setFloatingChatExpanded((v) => !v)}
                  onExitFullscreen={() => wb.setInspectorFullscreen(false)}
                />
              </div>
            ) : null}
          </>
        ) : null}
      </div>

      {showNarrowInspectorDrawer ? (
        <>
          <div
            className="inspector-drawer-backdrop"
            onClick={wb.toggleInspector}
            aria-hidden="true"
          />
          <div className="inspector-drawer" data-testid="inspector-narrow-drawer">
            <InspectorPane
              width={wb.inspectorWidth}
              activeTab={wb.inspectorTab}
              onSelectTab={wb.setInspectorTab}
              session={activeSession}
              allPendingApprovals={wb.pendingApprovals}
              gitDiff={wb.gitDiff}
              onResolveApproval={wb.resolveApproval}
              onRefreshGitDiff={wb.refreshGitDiff}
              onApplyDiffHunk={handleApplyDiffHunk}
              onAnnotateDiffHunk={wb.appendToComposerDraft}
              onOpenFile={wb.openFileInWorkspace}
              onCompact={wb.compactSession}
              onClose={wb.toggleInspector}
              onToggleFullscreen={wb.toggleInspectorFullscreen}
              client={client}
              activeDocumentPath={wb.activeDocumentPath}
              recentDocuments={wb.recentDocuments}
              autoOpenDocuments={wb.autoOpenDocuments}
              onSelectDocument={(p) => wb.openDocumentInSidebar(p)}
              onCloseDocument={wb.closeDocumentInSidebar}
              onToggleAutoOpenDocuments={wb.setAutoOpenDocuments}
              pendingBrowserNavigation={wb.pendingBrowserNavigation}
              documentReloadVersion={wb.documentReloadVersion}
              onSendDocumentToChat={wb.appendToComposerDraft}
              browserCommand={wb.browserCommand}
              onBrowserCommandResult={wb.replyBrowserCommand}
              onCaptureBrowserPage={
                client.captureBrowserPage
                  ? (webContentsId: number) => client.captureBrowserPage!(webContentsId)
                  : undefined
              }
              onSendBrowserToChat={wb.appendToComposerDraft}
              onOpenExternalUrl={(url) => void client.openExternal(url)}
              onToast={wb.pushToast}
              locale={prefs.locale}
            />
          </div>
        </>
      ) : null}

      {wb.activeView === "chat" && !wb.cuaPipDismissed ? (
        <div
          className="cua-pip-anchor"
          style={
            {
              "--cua-pip-right": `${wb.inspectorOpen && !isNarrowViewport ? effectiveInspectorWidth + 20 : 20}px`,
            } as React.CSSProperties
          }
        >
          <ComputerUseMiniPip
            liveState={wb.computerUseState}
            minimized={wb.cuaPipMinimized}
            onToggleMinimized={() => wb.setCuaPipMinimized((v) => !v)}
            onDismiss={() => wb.setCuaPipDismissed(true)}
            onExpandToWorkspace={() => wb.setActiveView("computerUse")}
            onTakeover={() => {
              void client
                .rpc("computerUse.takeover")
                .then(() => wb.pushToast("已接管桌面控制", "warn"))
                .catch((err) => wb.pushToast(err instanceof Error ? err.message : String(err), "error"));
            }}
          />
        </div>
      ) : null}

      <footer className="desktop-statusbar" data-testid="desktop-statusbar" aria-label="工作台状态栏">
        <div className="statusbar-left">
          <span className={`statusbar-conn ${wb.bootError ? "err" : "ok"}`}>
            <span className="status-dot" />
            <span>{wb.bootError ? t(prefs.locale, "statusDisconnected") : t(prefs.locale, "statusReady")}</span>
          </span>
          <span className="statusbar-sep">·</span>
          <span>{activeSession.mode === "plan" ? "Plan 只读规划" : activeSession.mode === "turbo" ? "Turbo 全部放行" : activeSession.mode === "auto" ? "Auto 自动" : "Agent 模式"}</span>
          {wb.activeMissionsCount > 0 ? (
            <>
              <span className="statusbar-sep">·</span>
              <button type="button" className="statusbar-link" onClick={() => wb.setActiveView("missions")}>
                运行中任务 ({wb.activeMissionsCount})
              </button>
            </>
          ) : null}
          {wb.computerUseState?.activeExecution?.active || wb.computerUseState?.streaming ? (
            <>
              <span className="statusbar-sep">·</span>
              <button
                type="button"
                className="statusbar-link"
                data-testid="statusbar-cua-live"
                onClick={() => {
                  if (wb.activeView === "chat") {
                    wb.setCuaPipDismissed(false);
                    wb.setCuaPipMinimized(false);
                  } else {
                    wb.setActiveView("computerUse");
                  }
                }}
              >
                后台执行实时画面
              </button>
            </>
          ) : null}
        </div>
        <div className="statusbar-right">
          <button type="button" className="statusbar-link" onClick={() => wb.setPaletteOpen(true)}>
            {isMac ? "⌘K" : "Ctrl+K"}
          </button>
          <span className="statusbar-sep">·</span>
          <span>v{wb.version}</span>
        </div>
      </footer>

      <CommandPalette
        open={wb.paletteOpen}
        sessions={wb.sessions}
        theme={wb.theme}
        resolvedTheme={wb.resolvedTheme}
        density={wb.density}
        onClose={() => wb.setPaletteOpen(false)}
        onNewSession={() => void wb.createSession()}
        onSelectSession={(id) => void wb.selectSession(id)}
        onSelectView={wb.setActiveView}
        onPickWorkspace={() => void wb.pickWorkspaceDirectory()}
        onToggleTheme={() => wb.setTheme(wb.resolvedTheme === "dark" ? "light" : "dark")}
        onToggleDensity={() => wb.setDensity(wb.density === "compact" ? "comfortable" : "compact")}
        onNewWindow={() => void client.newWindow()}
        onOpenBrowser={() => wb.openBrowserInSidebar()}
        currentMode={activeSession.mode}
        onChangeMode={(mode) => void wb.setAgentMode(mode)}
        onCompact={() => void wb.compactSession()}
        killSwitchActive={governancePosture.killSwitchActive}
        onToggleKillSwitch={(next) => void handleToggleKillSwitch(next)}
      />

      <OnboardingWizard
        open={!prefs.onboardingDone}
        locale={prefs.locale}
        provider={activeSession.provider}
        model={activeSession.model}
        workspaceDir={wb.workspaceDir}
        onChangeLocale={prefs.setLocale}
        onPickWorkspace={() => void wb.pickWorkspaceDirectory()}
        onComplete={prefs.completeOnboarding}
      />

      {wb.toasts.length > 0 ? (
        <div className="toast-rack" aria-live="polite">
          {wb.toasts.map((t) => (
            <div key={t.id} className={`toast-item ${t.level}`}>
              {t.text}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
};
