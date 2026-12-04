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
import { useDesktopWorkbench } from "./state/useDesktopWorkbench";
import { useWorktreeManager } from "./state/useWorktreeManager";
import { useWorkbenchPreferences } from "./state/useWorkbenchPreferences";

interface AppProps {
  client?: DesktopBridgeClient;
}

export const App: React.FC<AppProps> = ({ client: injectedClient }) => {
  const client = useMemo(() => injectedClient ?? getDesktopClient(), [injectedClient]);
  const wb = useDesktopWorkbench(client);
  const wt = useWorktreeManager(client);
  const prefs = useWorkbenchPreferences();
  const [draggingPane, setDraggingPane] = useState<"left" | "right" | null>(null);
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(
    () => typeof window !== "undefined" && window.innerWidth < 1100
  );
  const dragStartRef = useRef<{ x: number; initial: number } | null>(null);

  useEffect(() => {
    const onResize = () => setIsNarrowViewport(window.innerWidth < 1100);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const showNarrowInspectorDrawer =
    isNarrowViewport &&
    wb.inspectorOpen &&
    (wb.inspectorTab === "document" || wb.inspectorTab === "browser");

  useEffect(() => {
    if (!showNarrowInspectorDrawer) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") wb.toggleInspector();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showNarrowInspectorDrawer, wb.toggleInspector]);

  const beginDrag = (side: "left" | "right", startX: number) => {
    setDraggingPane(side);
    dragStartRef.current = {
      x: startX,
      initial: side === "left" ? wb.sidebarWidth : wb.inspectorWidth,
    };

    const onMove = (ev: MouseEvent) => {
      if (!dragStartRef.current) return;
      const dx = ev.clientX - dragStartRef.current.x;
      if (side === "left") {
        wb.updateSidebarWidth(dragStartRef.current.initial + dx);
      } else {
        wb.updateInspectorWidth(dragStartRef.current.initial - dx);
      }
    };

    const onUp = () => {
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
        <span className="brand-dot" style={{ width: 28, height: 28, fontSize: 15 }}>Q</span>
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

  return (
    <div className="desktop-shell">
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
        {wb.sidebarOpen ? (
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
                await wt.createWorktree(name);
              }}
              onRemoveWorktree={async (wtPath) => {
                await wt.removeWorktree(wtPath);
              }}
              locale={prefs.locale}
              onChangeLocale={prefs.setLocale}
            />
            <div
              className={`pane-resizer ${draggingPane === "left" ? "dragging" : ""}`}
              role="separator"
              aria-orientation="vertical"
              aria-label="调整左侧边栏宽度"
              onMouseDown={(e) => beginDrag("left", e.clientX)}
            />
          </>
        ) : null}

        {wb.activeView === "chat" ? (
          <ChatWorkbench
            session={activeSession}
            presets={wb.settings?.presets ?? []}
            draft={wb.composerDraft}
            onDraftChange={wb.setComposerDraft}
            onSend={wb.sendMessage}
            onCancel={wb.cancelRun}
            onRegenerate={wb.regenerateLast}
            onRewind={wb.rewindSession}
            onCompact={wb.compactSession}
            onDismissInterrupted={wb.dismissInterruptedNotice}
            onPickFiles={() => client.pickFiles()}
            onDropFiles={client.resolveDroppedFiles ? (files) => client.resolveDroppedFiles!(files) : undefined}
            onChangeMode={wb.setAgentMode}
            onChangeModel={wb.setModel}
            onResolveApproval={wb.resolveApproval}
            onRecoveryAction={wb.applyRecovery}
            onOpenExternal={(url) => void client.openExternal(url)}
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

        {wb.activeView === "computerUse" ? (
          <ComputerUseWorkspace
            client={client}
            activeSessionId={wb.activeSessionId}
            liveState={wb.computerUseState}
            onStateUpdated={wb.setComputerUseState}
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

        {wb.activeView === "approvals" ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 12, flex: 1, minHeight: 0, overflow: "auto" }}>
            <GovernancePanel
              posture={{
                killSwitchActive: false,
                sandboxKind: "soft-path",
                a2aProtocolVersion: "1.0.0",
              }}
              cards={wb.pendingApprovals.map((item) => ({
                surfaceId: `approval-${item.requestId}`,
                title: `审批请求：${item.toolName}`,
                severity: "warning" as const,
                summary: item.reason ?? "等待人工确认",
                requestId: item.requestId,
              }))}
              onToggleKillSwitch={async (nextActive) => {
                wb.pushToast(nextActive ? "已在控制面请求激活急停" : "已请求解除急停", nextActive ? "warn" : "info");
              }}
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
        ) : null}

        {wb.activeView === "settings" ? (
          <SettingsCenter
            client={client}
            settings={wb.settings}
            theme={wb.theme}
            fontScale={wb.fontScale}
            density={wb.density}
            onSettingsUpdated={wb.setSettings}
            onChangeTheme={wb.setTheme}
            onChangeFontScale={wb.setFontScale}
            onChangeDensity={wb.setDensity}
            onChangePermissionMode={wb.setPermissionMode}
            onCompactContext={wb.compactSession}
            onToast={wb.pushToast}
          />
        ) : null}

        {wb.inspectorOpen && wb.activeView === "chat" && !isNarrowViewport ? (
          <>
            <div
              className={`pane-resizer ${draggingPane === "right" ? "dragging" : ""}`}
              role="separator"
              aria-orientation="vertical"
              aria-label="调整右侧检查器宽度"
              onMouseDown={(e) => beginDrag("right", e.clientX)}
            />
            <InspectorPane
              width={wb.inspectorWidth}
              activeTab={wb.inspectorTab}
              onSelectTab={wb.setInspectorTab}
              session={activeSession}
              allPendingApprovals={wb.pendingApprovals}
              gitDiff={wb.gitDiff}
              onResolveApproval={wb.resolveApproval}
              onRefreshGitDiff={wb.refreshGitDiff}
              onApplyDiffHunk={async (relativePath, patch, action) => {
                const res = await client.rpc<{ ok: boolean; error?: string }>("workspace.applyHunk", {
                  relativePath,
                  patch,
                  action,
                });
                if (!res?.ok) wb.pushToast(res?.error || "应用 Hunk 失败", "error");
                await wb.refreshGitDiff();
              }}
              onOpenFile={wb.openFileInWorkspace}
              onCompact={wb.compactSession}
              onClose={wb.toggleInspector}
              onResizeWidth={wb.updateInspectorWidth}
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
              onSendBrowserToChat={wb.appendToComposerDraft}
              onOpenExternalUrl={(url) => void client.openExternal(url)}
              onToast={wb.pushToast}
            />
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
              onApplyDiffHunk={async (relativePath, patch, action) => {
                const res = await client.rpc<{ ok: boolean; error?: string }>("workspace.applyHunk", {
                  relativePath,
                  patch,
                  action,
                });
                if (!res?.ok) wb.pushToast(res?.error || "应用 Hunk 失败", "error");
                await wb.refreshGitDiff();
              }}
              onOpenFile={wb.openFileInWorkspace}
              onCompact={wb.compactSession}
              onClose={wb.toggleInspector}
              client={client}
              activeDocumentPath={wb.activeDocumentPath}
              recentDocuments={wb.recentDocuments}
              autoOpenDocuments={wb.autoOpenDocuments}
              onSelectDocument={(p) => wb.openDocumentInSidebar(p)}
              onCloseDocument={wb.closeDocumentInSidebar}
              onToggleAutoOpenDocuments={wb.setAutoOpenDocuments}
              pendingBrowserNavigation={wb.pendingBrowserNavigation}
              onSendBrowserToChat={wb.appendToComposerDraft}
              onOpenExternalUrl={(url) => void client.openExternal(url)}
              onToast={wb.pushToast}
            />
          </div>
        </>
      ) : null}

      {wb.activeView === "chat" && !wb.cuaPipDismissed ? (
        <div
          className="cua-pip-anchor"
          style={
            {
              "--cua-pip-right": `${wb.inspectorOpen && !isNarrowViewport ? wb.inspectorWidth + 20 : 20}px`,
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
            <span>{wb.bootError ? "宿主已断开" : "就绪"}</span>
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
            Ctrl+K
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
