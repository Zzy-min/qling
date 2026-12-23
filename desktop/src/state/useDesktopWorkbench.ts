import { useCallback, useEffect, useRef, useState } from "react";
import { readStored, writeStored } from "./stored-preferences";
import type {
  DesktopBrowserCommandAction,
  DesktopAgentMode,
  DesktopApprovalItem,
  DesktopAttachment,
  DesktopApprovalDecision,
  DesktopBootstrapPayload,
  DesktopChatMessage,
  DesktopComputerUseFrame,
  DesktopComputerUseStatus,
  DesktopEventFrame,
  DesktopGitDiffPayload,
  DesktopMissionSummary,
  DesktopPermissionMode,
  DesktopPushEvent,
  DesktopSessionDetail,
  DesktopSessionListItem,
  DesktopSettingsSnapshot,
  DesktopTimelineNode,
} from "@protocol";

/** Snapshot attempts before the workbench surfaces a hard boot error (with backoff). */
const BOOTSTRAP_ATTEMPTS = 5;
import type { DesktopBridgeClient } from "../lib/desktop-client";
import { DesktopEventSync } from "../lib/desktop-event-sync";
import { basenameOf } from "../lib/format";
import type { BrowserPendingNavigation } from "../components/BrowserPane";
import type { DesktopComputerUseStatusLive } from "../components/ComputerUseMiniPip";
import type { RecentDocumentItem } from "../components/DocumentViewerPane";

export function mergeComputerUseState(
  prev: DesktopComputerUseStatusLive | null,
  nextState: DesktopComputerUseStatusLive,
  incomingFrame?: DesktopComputerUseFrame | null,
): DesktopComputerUseStatusLive {
  let latestFrame = nextState.latestFrame;
  if (incomingFrame && incomingFrame.dataUrl) {
    latestFrame = incomingFrame;
  } else if (
    nextState.latestFrame &&
    !nextState.latestFrame.dataUrl &&
    prev?.latestFrame?.dataUrl &&
    prev.latestFrame.frameHash === nextState.latestFrame.frameHash
  ) {
    latestFrame = { ...nextState.latestFrame, dataUrl: prev.latestFrame.dataUrl };
  }
  return { ...nextState, latestFrame };
}

export type ActiveNavView = "chat" | "missions" | "computerUse" | "files" | "approvals" | "settings";
export type InspectorTab = "timeline" | "approvals" | "changes" | "context" | "document" | "browser";
export type ThemeMode = "system" | "dark" | "light";
export type ResolvedTheme = "dark" | "light";
export type FontScale = "sm" | "md" | "lg";
export type DensityMode = "comfortable" | "compact";

function resolveSystemTheme(): ResolvedTheme {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  return "dark";
}

export interface ToastNotice {
  id: string;
  level: "info" | "warn" | "error";
  text: string;
}

export interface GovernancePostureState {
  killSwitchActive: boolean;
  sandboxKind: string;
  a2aProtocolVersion: string;
}

function defaultInspectorWidth() {
  const viewport = typeof window !== "undefined" ? window.innerWidth : 1440;
  return Math.max(360, Math.min(600, Math.round(viewport * 0.42)));
}

function inspectorSize(width: number) {
  const viewport = typeof window !== "undefined" ? window.innerWidth : 1440;
  return Number.isFinite(width)
    ? Math.max(300, Math.min(Math.max(360, viewport - 320), Math.round(width)))
    : defaultInspectorWidth();
}

function appendOrUpdateTimeline(list: DesktopTimelineNode[], node: DesktopTimelineNode): DesktopTimelineNode[] {
  const idx = list.findIndex((item) => item.id === node.id);
  if (idx >= 0) {
    const next = list.slice();
    next[idx] = { ...next[idx], ...node };
    return next;
  }
  const next = [...list, node];
  return next.length > 400 ? next.slice(next.length - 400) : next;
}

// Unknown tools (including extensions) may write even when they return an error.
const WORKSPACE_READS = new Set([
  "read", "read_anchored", "search", "code_symbols", "repo_map", "repo_query", "impact_analysis",
]);

/** 会改写文件的工具：命中当前预览文档时触发静默热刷新。 */
const WRITE_TOOL_NAMES = new Set([
  "write",
  "edit",
  "patch",
  "anchored_edit",
  "patch_anchored",
  "apply_patch",
  "multi_edit",
  "file_write",
]);

export function useDesktopWorkbench(client: DesktopBridgeClient) {
  const [loading, setLoading] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [version, setVersion] = useState("2.0.0");
  const [workspaceDir, setWorkspaceDir] = useState("");
  const [gitBranch, setGitBranch] = useState<string | null>(null);

  const [sessions, setSessions] = useState<DesktopSessionListItem[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>("");
  const [sessionCache, setSessionCache] = useState<Record<string, DesktopSessionDetail>>({});
  const cacheRef = useRef(sessionCache);
  useEffect(() => { cacheRef.current = sessionCache; }, [sessionCache]);
  const flushPending = useRef<() => void>(() => {});
  const [pendingApprovals, setPendingApprovals] = useState<DesktopApprovalItem[]>([]);
  const [settings, setSettings] = useState<DesktopSettingsSnapshot | null>(null);
  const [gitDiff, setGitDiff] = useState<DesktopGitDiffPayload | null>(null);
  const [activeMissionsCount, setActiveMissionsCount] = useState(0);
  const [missionSnapshot, setMissionSnapshot] = useState<DesktopMissionSummary[] | undefined>();
  const [computerUseState, setComputerUseState] = useState<DesktopComputerUseStatusLive | null>(null);
  const [cuaPipMinimized, setCuaPipMinimized] = useState(false);
  const [cuaPipDismissed, setCuaPipDismissed] = useState(false);

  const [activeView, setActiveView] = useState<ActiveNavView>("chat");
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("timeline");
  const [activeDocBySession, setActiveDocBySession] = useState<Record<string, string | null>>({});
  const [recentDocsBySession, setRecentDocsBySession] = useState<Record<string, RecentDocumentItem[]>>(() =>
    readStored<Record<string, RecentDocumentItem[]>>("qling.recentDocsBySession", {})
  );
  const activeDocumentPath = activeSessionId ? (activeDocBySession[activeSessionId] ?? null) : null;
  const recentDocuments = activeSessionId ? (recentDocsBySession[activeSessionId] ?? []) : [];
  const [autoOpenDocuments, setAutoOpenDocumentsState] = useState<boolean>(() =>
    readStored<boolean>("qling.autoOpenDocuments", true)
  );
  const [pendingBrowserNavigation, setPendingBrowserNavigation] = useState<BrowserPendingNavigation | null>(null);
  const [mentionFiles, setMentionFiles] = useState<string[]>([]);
  const [documentReloadVersion, setDocumentReloadVersion] = useState(0);
  const [browserCommand, setBrowserCommand] = useState<{
    requestId: string;
    action: DesktopBrowserCommandAction;
    params: Record<string, unknown>;
  } | null>(null);
  const [threadSwitcherOpen, setThreadSwitcherOpen] = useState<boolean>(false);
  const [governancePosture, setGovernancePosture] = useState<GovernancePostureState>({
    killSwitchActive: false,
    sandboxKind: "soft-path",
    a2aProtocolVersion: "1.0.0",
  });
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(() => readStored("qling.inspectorOpen", false));
  const [inspectorFullscreen, setInspectorFullscreen] = useState<boolean>(false);
  const [inspectorWidth, setInspectorWidth] = useState(() =>
    inspectorSize(readStored("qling.inspectorWidth", defaultInspectorWidth()))
  );
  const [theme, setThemeState] = useState<ThemeMode>(() => readStored<ThemeMode>("qling.theme", "light"));
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(() => resolveSystemTheme());
  const [fontScale, setFontScaleState] = useState<FontScale>(() => readStored<FontScale>("qling.fontScale", "md"));
  const [density, setDensityState] = useState<DensityMode>(() => readStored<DensityMode>("qling.density", "comfortable"));
  const [draftsBySession, setDraftsBySession] = useState<Record<string, string>>(() =>
    readStored<Record<string, string>>("qling.drafts", {})
  );
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [focusFilePath, setFocusFilePath] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastNotice[]>([]);

  const resolvedTheme: ResolvedTheme = theme === "system" ? systemTheme : theme;
  const activeSessionRef = useRef(activeSessionId);
  activeSessionRef.current = activeSessionId;
  const autoOpenDocumentsRef = useRef(autoOpenDocuments);
  autoOpenDocumentsRef.current = autoOpenDocuments;
  const browserNavNonceRef = useRef(1);
  const wasCuaActiveRef = useRef(false);
  const sessionSelection = useRef(0);
  const eventSync = useRef(new DesktopEventSync());
  const snapshotRequest = useRef<Promise<void> | null>(null);

  const latestDrafts = useRef(draftsBySession);
  const savedDrafts = useRef(draftsBySession);
  const flushDrafts = useCallback(() => {
    if (latestDrafts.current === savedDrafts.current) return;
    writeStored("qling.drafts", latestDrafts.current);
    savedDrafts.current = latestDrafts.current;
  }, []);
  useEffect(() => {
    latestDrafts.current = draftsBySession;
    if (draftsBySession === savedDrafts.current) return;
    const timer = window.setTimeout(flushDrafts, 300);
    return () => window.clearTimeout(timer);
  }, [draftsBySession, flushDrafts]);
  useEffect(() => {
    const onVisibility = () => { if (document.hidden) flushDrafts(); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flushDrafts);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flushDrafts);
      flushDrafts();
    };
  }, [flushDrafts]);

  const composerDraft = draftsBySession[activeSessionId || "__default__"] ?? "";
  const setComposerDraft: React.Dispatch<React.SetStateAction<string>> = useCallback(
    (updater) => {
      const key = activeSessionRef.current || "__default__";
      setDraftsBySession((prev) => {
        const cur = prev[key] ?? "";
        const nextVal = typeof updater === "function" ? updater(cur) : updater;
        if (nextVal === cur) return prev;
        const nextMap = { ...prev };
        if (nextVal) nextMap[key] = nextVal;
        else delete nextMap[key];
        return nextMap;
      });
    },
    []
  );

  const pushToast = useCallback((text: string, level: "info" | "warn" | "error" = "info") => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-3), { id, level, text }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3800);
  }, []);

  const setTheme = useCallback((next: ThemeMode) => {
    setThemeState(next);
    writeStored("qling.theme", next);
  }, []);

  const setFontScale = useCallback((next: FontScale) => {
    setFontScaleState(next);
    writeStored("qling.fontScale", next);
    document.documentElement.dataset.fontSize = next;
  }, []);

  const setDensity = useCallback((next: DensityMode) => {
    setDensityState(next);
    writeStored("qling.density", next);
    document.documentElement.dataset.density = next;
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const onChange = (ev: MediaQueryListEvent) => setSystemTheme(ev.matches ? "light" : "dark");
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme;
    document.documentElement.dataset.fontSize = fontScale;
    document.documentElement.dataset.density = density;
    void client.setThemeOverlay(resolvedTheme).catch(() => {});
  }, [client, resolvedTheme, fontScale, density]);

  const toggleSidebar = useCallback(() => {
    setThreadSwitcherOpen((v) => !v);
  }, []);

  const closeThreadSwitcher = useCallback(() => {
    setThreadSwitcherOpen(false);
  }, []);

  const toggleInspector = useCallback(() => {
    setInspectorOpen((v) => {
      const next = !v;
      writeStored("qling.inspectorOpen", next);
      if (!next) setInspectorFullscreen(false);
      return next;
    });
  }, []);

  const toggleInspectorFullscreen = useCallback(() => {
    setInspectorFullscreen((v) => {
      const next = !v;
      if (next) {
        setInspectorOpen(true);
        writeStored("qling.inspectorOpen", true);
      }
      return next;
    });
  }, []);

  const updateInspectorWidth = useCallback((w: number) => {
    const clamped = inspectorSize(w);
    setInspectorWidth(clamped);
    writeStored("qling.inspectorWidth", clamped);
  }, []);

  const setAutoOpenDocuments = useCallback((enabled: boolean) => {
    setAutoOpenDocumentsState(enabled);
    writeStored("qling.autoOpenDocuments", enabled);
  }, []);

  const openDocumentInSidebar = useCallback(
    (
      docPath: string,
      opts?: { title?: string; reason?: "generated" | "edited" | "opened" | "user" }
    ) => {
      const normalized = docPath.trim();
      if (!normalized) return;
      const title = (opts?.title ?? "").trim() || basenameOf(normalized);
      const sid = activeSessionRef.current || "__global__";
      setActiveDocBySession((prev) => ({ ...prev, [sid]: normalized }));
      setRecentDocsBySession((prev) => {
        const cur = prev[sid] ?? [];
        const nextList: RecentDocumentItem[] = [
          { path: normalized, title, openedAt: Date.now(), reason: opts?.reason ?? "user" },
          ...cur.filter((item) => item.path !== normalized),
        ].slice(0, 12);
        const nextMap = { ...prev, [sid]: nextList };
        writeStored("qling.recentDocsBySession", nextMap);
        return nextMap;
      });
      setActiveView("chat");
      setInspectorOpen(true);
      writeStored("qling.inspectorOpen", true);
      setInspectorTab("document");
    },
    []
  );

  const closeDocumentInSidebar = useCallback(() => {
    const sid = activeSessionRef.current || "__global__";
    setActiveDocBySession((prev) => ({ ...prev, [sid]: null }));
    setInspectorTab((cur) => (cur === "document" ? "timeline" : cur));
  }, []);

  const openBrowserInSidebar = useCallback((urlOrQuery?: string, newTab = false) => {
    setActiveView("chat");
    setInspectorOpen(true);
    writeStored("qling.inspectorOpen", true);
    setInspectorTab("browser");
    if (urlOrQuery !== undefined) {
      setPendingBrowserNavigation({
        id: browserNavNonceRef.current++,
        target: urlOrQuery,
        newTab,
      });
    }
  }, []);

  // @ 引用的工作区文件候选（浅层列举，输入 @ 时即时过滤）
  useEffect(() => {
    let cancelled = false;
    void client
      .rpc<{ entries: Array<{ relativePath: string; kind: string; children?: unknown[] }> }>("workspace.tree", {
        maxDepth: 3,
      })
      .then((res) => {
        if (cancelled) return;
        const flatten = (entries: Array<{ relativePath: string; kind: string; children?: unknown[] }>): string[] =>
          entries.flatMap((entry) =>
            entry.kind === "file"
              ? [entry.relativePath]
              : Array.isArray(entry.children)
                ? flatten(entry.children as Array<{ relativePath: string; kind: string; children?: unknown[] }>)
                : []
          );
        setMentionFiles(flatten(res.entries ?? []).slice(0, 400));
      })
      .catch(() => {
        if (!cancelled) setMentionFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [client, workspaceDir]);

  /** Renderer → Host 回执：Agent 下发的浏览器动作结果。 */
  const replyBrowserCommand = useCallback(
    (requestId: string, reply: { ok: boolean; error?: string; result?: Record<string, unknown>; cancelled?: boolean }) => {
      void client
        .rpc<{ delivered: boolean }>("browser.commandResult", {
          requestId,
          ...reply,
        })
        .catch((err) => {
          pushToast(err instanceof Error ? err.message : String(err), "error");
        });
    },
    [client, pushToast]
  );

  // 渲染进程就绪即向宿主声明桥可用；卸载时撤销，避免 Agent 空等超时。
  useEffect(() => {
    void client.rpc("browser.attach").catch(() => {});
    return () => {
      void client.rpc("browser.detach").catch(() => {});
    };
  }, [client]);

  const toggleBrowserInSidebar = useCallback(() => {
    if (activeView === "chat" && inspectorOpen && inspectorTab === "browser") {
      setInspectorOpen(false);
      writeStored("qling.inspectorOpen", false);
    } else {
      openBrowserInSidebar();
    }
  }, [activeView, inspectorOpen, inspectorTab, openBrowserInSidebar]);

  const appendToComposerDraft = useCallback(
    (snippet: string) => {
      const clean = snippet.trim();
      if (!clean) return;
      setActiveView("chat");
      setComposerDraft((prev) => (prev.trim() ? `${prev.trimEnd()}\n\n${clean}` : clean));
    },
    [setComposerDraft]
  );

  const refreshGitDiff = useCallback(async (targetSessionId?: string) => {
    try {
      const sid = targetSessionId ?? (activeSessionRef.current || undefined);
      const diff = await client.rpc<DesktopGitDiffPayload>("workspace.gitDiff", {
        ...(sid ? { sessionId: sid } : {}),
      });
      setGitDiff(diff);
      if (diff.branch !== undefined) setGitBranch(diff.branch);
    } catch {
      // ignore non-git errors
    }
  }, [client]);

  const activeDocumentRef = useRef<string | null>(null);
  activeDocumentRef.current = activeDocumentPath;

  const applyEvent = useCallback((event: DesktopPushEvent) => {
      if (event.type === "host.disconnected") {
        ++sessionSelection.current;
        setBootError("本地 Agent 已断开。重新连接后将读取已保存的状态。");
        return;
      }
      if (event.type === "workspace.changed") {
        setWorkspaceDir(event.workspaceDir);
        setGitBranch(event.gitBranch);
        void refreshGitDiff();
        void refreshGovernanceStatus();
        return;
      }

      if (event.type === "mission.updated") {
        setMissionSnapshot(event.missions);
        setActiveMissionsCount(
          event.missions.filter((m) => m.status === "running" || m.status === "queued" || m.status === "blocked").length
        );
        return;
      }

      const rawEvent = event as unknown as {
        type: string;
        state?: DesktopComputerUseStatusLive;
        frame?: DesktopComputerUseFrame;
        path?: string;
        title?: string;
        reason?: "generated" | "edited" | "opened" | "user";
        autoOpen?: boolean;
      };

      if (
        rawEvent.type === "computerUse.status" ||
        rawEvent.type === "computerUse.frame" ||
        rawEvent.type === "computerUse.action"
      ) {
        if (rawEvent.state) {
          const isNowActive = Boolean(rawEvent.state.activeExecution?.active);
          if (isNowActive && !wasCuaActiveRef.current) {
            setCuaPipDismissed(false);
          }
          wasCuaActiveRef.current = isNowActive;
          setComputerUseState((prev) => mergeComputerUseState(prev, rawEvent.state!, rawEvent.frame));
        }
        return;
      }

      if (rawEvent.type === "document.open" && rawEvent.path) {
        if (rawEvent.autoOpen !== false && autoOpenDocumentsRef.current) {
          openDocumentInSidebar(rawEvent.path, {
            title: rawEvent.title,
            reason: rawEvent.reason ?? "generated",
          });
        } else {
          const normalized = rawEvent.path.trim();
          const title = (rawEvent.title ?? "").trim() || basenameOf(normalized);
          const sid = activeSessionRef.current || "__global__";
          setRecentDocsBySession((prev) => {
            const cur = prev[sid] ?? [];
            const nextList: RecentDocumentItem[] = [
              { path: normalized, title, openedAt: Date.now(), reason: rawEvent.reason ?? "generated" },
              ...cur.filter((item) => item.path !== normalized),
            ].slice(0, 12);
            const nextMap = { ...prev, [sid]: nextList };
            writeStored("qling.recentDocsBySession", nextMap);
            return nextMap;
          });
        }
        return;
      }

      if (event.type === "session.updated") {
        setSessions(event.sessions);
        if (event.activeSessionSummary?.sessionId) {
          const sid = event.activeSessionSummary.sessionId;
          setSessionCache((prev) => {
            const existing = prev[sid];
            if (!existing) return prev;
            return {
              ...prev,
              [sid]: {
                ...existing,
                ...event.activeSessionSummary,
                messages: existing.messages,
                timeline: existing.timeline,
              },
            };
          });
        }
        return;
      }

      if (event.type === "approval.request") {
        setPendingApprovals((prev) => [
          ...prev.filter((a) => a.requestId !== event.approval.requestId),
          event.approval,
        ]);
        setSessionCache((prev) => {
          const target = prev[event.sessionId];
          if (!target) return prev;
          return {
            ...prev,
            [event.sessionId]: {
              ...target,
              runStatus: "awaiting_approval",
              pendingApprovals: [
                ...target.pendingApprovals.filter((a) => a.requestId !== event.approval.requestId),
                event.approval,
              ],
              timeline: appendOrUpdateTimeline(target.timeline, event.timelineNode),
            },
          };
        });
        pushToast(`需要授权：${event.approval.toolName}`, "warn");
        return;
      }

      if (event.type === "approval.resolved") {
        setPendingApprovals((prev) => prev.filter((a) => a.requestId !== event.approval.requestId));
        setSessionCache((prev) => {
          const target = prev[event.sessionId];
          if (!target) return prev;
          return {
            ...prev,
            [event.sessionId]: {
              ...target,
              runStatus: target.runStatus === "awaiting_approval" ? "running" : target.runStatus,
              pendingApprovals: target.pendingApprovals.filter((a) => a.requestId !== event.approval.requestId),
              timeline: appendOrUpdateTimeline(target.timeline, event.timelineNode),
            },
          };
        });
        return;
      }

      if (event.type === "chat.run_started") {
        setSessionCache((prev) => {
          const target = prev[event.sessionId];
          if (!target) return prev;
          if (target.messages.some((m) => m.id === event.assistantMessageId)) return prev;
          const nextMessages: DesktopChatMessage[] = [
            ...target.messages,
            event.userMessage,
            {
              id: event.assistantMessageId,
              role: "assistant",
              content: "",
              toolCalls: [],
              timestamp: event.timestamp,
              status: "streaming",
            },
          ];
          return {
            ...prev,
            [event.sessionId]: {
              ...target,
              runStatus: "queued",
              activeRunId: event.runId,
              interruptedRunNotice: null,
              messages: nextMessages,
            },
          };
        });
        return;
      }

      if (event.type === "chat.delta") {
        setSessionCache((prev) => {
          const target = prev[event.sessionId];
          if (!target || target.activeRunId !== event.runId) return prev;
          const nextMessages = target.messages.map((m) =>
            m.id === event.assistantMessageId ? { ...m, content: m.content + event.delta } : m
          );
          return {
            ...prev,
            [event.sessionId]: {
              ...target,
              runStatus: target.runStatus === "queued" || target.runStatus === "planning" ? "running" : target.runStatus,
              messages: nextMessages,
            },
          };
        });
        return;
      }

      if (event.type === "chat.progress") {
        setSessionCache((prev) => {
          const target = prev[event.sessionId];
          if (!target || target.activeRunId !== event.runId) return prev;
          const nextMessages = target.messages.map((m) =>
            m.id === event.assistantMessageId
              ? { ...m, progressText: m.progressText ? `${m.progressText}\n\n${event.content}` : event.content }
              : m
          );
          return {
            ...prev,
            [event.sessionId]: {
              ...target,
              messages: nextMessages,
            },
          };
        });
        return;
      }

      if (event.type === "tool.start") {
        setSessionCache((prev) => {
          const target = prev[event.sessionId];
          if (!target || target.activeRunId !== event.runId) return prev;
          const nextMessages = target.messages.map((m) => {
            if (m.id !== event.assistantMessageId) return m;
            const existing = m.toolCalls ?? [];
            if (existing.some((tc) => tc.id === event.toolCall.id)) return m;
            const progressText = m.content.trim()
              ? m.progressText
                ? `${m.progressText}\n\n${m.content.trim()}`
                : m.content.trim()
              : m.progressText;
            return {
              ...m,
              content: m.content.trim() ? "" : m.content,
              progressText,
              toolCalls: [...existing, event.toolCall],
            };
          });
          return {
            ...prev,
            [event.sessionId]: {
              ...target,
              runStatus: "running",
              messages: nextMessages,
              timeline: appendOrUpdateTimeline(target.timeline, event.timelineNode),
            },
          };
        });
        return;
      }

      if (event.type === "tool.result") {
        setSessionCache((prev) => {
          const target = prev[event.sessionId];
          if (!target || target.activeRunId !== event.runId) return prev;
          const nextMessages = target.messages.map((m) => {
            if (m.id !== event.assistantMessageId) return m;
            const updatedTools = (m.toolCalls ?? []).map((tc) =>
              tc.id === event.toolCallId
                ? {
                    ...tc,
                    status: (event.isError ? "failed" : "succeeded") as "failed" | "succeeded",
                    output: event.output,
                    isError: event.isError,
                    durationMs: event.durationMs,
                    finishedAt: event.finishedAt,
                  }
                : tc
            );
            return { ...m, toolCalls: updatedTools };
          });
          return {
            ...prev,
            [event.sessionId]: {
              ...target,
              messages: nextMessages,
              timeline: appendOrUpdateTimeline(target.timeline, event.timelineNode),
            },
          };
        });
        if (!WORKSPACE_READS.has(event.toolName)) void refreshGitDiff();
        // Agent 改写了正在预览的文档 → 触发静默热刷新（路径或文件名命中即可）
        if (!event.isError && WRITE_TOOL_NAMES.has(event.toolName)) {
          const doc = activeDocumentRef.current;
          if (doc) {
            const fileName = doc.split(/[\/]/).pop() ?? doc;
            const output = String(event.output ?? "");
            if (output.includes(doc) || (fileName.length > 3 && output.includes(fileName))) {
              setDocumentReloadVersion((version) => version + 1);
            }
          }
        }
        return;
      }

      if (event.type === "execution.event") {
        setSessionCache((prev) => {
          const target = prev[event.sessionId];
          if (!target) return prev;
          const nextStatus =
            target.activeRunId === event.runId && target.runStatus !== "awaiting_approval"
              ? event.status
              : target.runStatus;
          const shouldAppend = !event.rawEvent.tool || Boolean(event.rawEvent.category) || Boolean(event.rawEvent.policyRedirect);
          return {
            ...prev,
            [event.sessionId]: {
              ...target,
              runStatus: nextStatus,
              timeline: shouldAppend
                ? appendOrUpdateTimeline(target.timeline, event.timelineNode)
                : target.timeline,
            },
          };
        });
        return;
      }

      if (event.type === "run.notice") {
        if (event.timelineNode) {
          setSessionCache((prev) => {
            const target = prev[event.sessionId];
            if (!target) return prev;
            return {
              ...prev,
              [event.sessionId]: {
                ...target,
                timeline: appendOrUpdateTimeline(target.timeline, event.timelineNode!),
              },
            };
          });
        }
        pushToast(`${event.title}：${event.detail}`, event.level === "error" ? "error" : event.level);
        return;
      }

      if (event.type === "run.recovery_paused") {
        setSessionCache((prev) => {
          const target = prev[event.sessionId];
          if (!target || target.activeRunId !== event.runId) return prev;
          return {
            ...prev,
            [event.sessionId]: {
              ...target,
              runStatus: "paused",
              recoveryState: event.recoveryState,
            },
          };
        });
        return;
      }

      if (event.type === "chat.run_finished") {
        setSessionCache((prev) => {
          const target = prev[event.sessionId];
          if (!target || target.activeRunId !== event.runId) return prev;
          const nextMessages = target.messages.map((m) =>
            m.id === event.assistantMessageId
              ? {
                  ...m,
                  content: event.finalText || m.content,
                  status: (event.status === "failed"
                    ? "error"
                    : event.status === "canceled"
                      ? "canceled"
                      : "complete") as DesktopChatMessage["status"],
                  errorMessage: event.errorMessage,
                }
              : m
          );
          const nextRunStatus =
            event.status === "succeeded"
              ? "succeeded"
              : event.status === "paused"
                ? "paused"
                : event.status === "canceled"
                  ? "canceled"
                  : "failed";
          return {
            ...prev,
            [event.sessionId]: {
              ...target,
              runStatus: nextRunStatus,
              activeRunId: null,
              sessionTokens: event.sessionTokens,
              promptTokens: event.promptTokens,
              completionTokens: event.completionTokens,
              turnCount: event.turnCount,
              messages: nextMessages,
            },
          };
        });
        void refreshGitDiff();
      }
  }, [openDocumentInSidebar, pushToast, refreshGitDiff]);

  const bootstrap = useCallback(() => {
    flushPending.current();
    if (snapshotRequest.current) return snapshotRequest.current;
    ++sessionSelection.current;
    setLoading(true);
    setBootError(null);
    const sync = eventSync.current;
    let request: Promise<void>;
    const work = (async () => {
      // The host can restart while the very first snapshot is in flight; two attempts ran out and left
      // the window on a stale view (I-SYNC). Retry with bounded backoff, then fail loudly.
      for (let attempt = 0; attempt < BOOTSTRAP_ATTEMPTS; attempt++) {
        if (attempt > 0) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(1000, 60 * 2 ** (attempt - 1))));
          // A disconnect, unmount or newer bootstrap retired this retry.
          if (snapshotRequest.current !== request!) return;
        }
        const token = sync.beginSnapshot();
        const boot = await client.rpc<DesktopBootstrapPayload>("app.bootstrap", {
          sessionId: activeSessionRef.current || undefined,
        });
        const result = sync.acceptSnapshot(token, boot.cursor);
        if (result.status === "stale") return;
        if (result.status === "retry") continue;
        if (result.status === "incompatible") {
          throw new Error("桌面事件协议版本不兼容。请确认界面与本地 Agent 使用同一构建。");
        }

        setVersion(boot.version);
        setWorkspaceDir(boot.workspaceDir);
        setGitBranch(boot.gitBranch);
        setSessions(boot.sessions);
        setActiveSessionId(boot.activeSession.sessionId);
        setSessionCache({ [boot.activeSession.sessionId]: boot.activeSession });
        setPendingApprovals(boot.pendingApprovals);
        setSettings(boot.settings);
        setActiveMissionsCount(boot.activeMissionsCount);
        setMissionSnapshot(boot.missions);
        if (result.status === "ready") {
          for (const frame of result.replay) applyEvent(frame);
        }
        void refreshGitDiff();
        void refreshGovernanceStatus();
        return;
      }
      throw new Error(
        `本地事件在 ${BOOTSTRAP_ATTEMPTS} 次重连后仍未同步，请手动重新连接以更新会话状态。`
      );
    })();
    request = work.then(
      () => {
        if (snapshotRequest.current !== request) return;
        snapshotRequest.current = null;
        setLoading(false);
      },
      (err: unknown) => {
        if (snapshotRequest.current !== request) return;
        snapshotRequest.current = null;
        setBootError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    );
    snapshotRequest.current = request;
    return request;
  }, [applyEvent, client, refreshGitDiff]);

  useEffect(() => {
    const sync = eventSync.current;
    let pending: Extract<DesktopPushEvent, { type: "chat.delta" }> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(timer);
      timer = undefined;
      const batch = pending;
      pending = undefined;
      if (batch) applyEvent(batch);
    };
    flushPending.current = flush;
    const unsub = client.onEvent((frame: DesktopEventFrame) => {
      if (frame.type === "host.disconnected") {
        flush();
        sync.disconnect();
        snapshotRequest.current = null;
        setLoading(false);
        applyEvent(frame);
        return;
      }
      const decision = sync.receive(frame);
      // Validate each cursor first. Never coalesce across a run or snapshot boundary.
      if (decision === "apply" && frame.type === "chat.delta") {
        if (pending && (pending.runId !== frame.runId || pending.sessionId !== frame.sessionId ||
          pending.assistantMessageId !== frame.assistantMessageId)) flush();
        pending = { ...frame, delta: (pending?.delta ?? "") + frame.delta };
        timer ??= setTimeout(flush, 16);
        return;
      }
      if (decision !== "drop") flush();
      if (frame.type === "browser.command" && decision !== "drop") {
        // Agent 驱动侧边栏网页：切到「网页」Tab 并交给 BrowserPane 执行
        setActiveView("chat");
        setInspectorOpen(true);
        writeStored("qling.inspectorOpen", true);
        setInspectorTab("browser");
        setBrowserCommand({
          requestId: frame.requestId,
          action: frame.action,
          params: frame.params ?? {},
        });
      }
      if (decision === "apply") applyEvent(frame);
      if (decision === "resync") void bootstrap();
      if (decision === "incompatible") {
        setBootError("桌面事件协议版本不兼容。请确认界面与本地 Agent 使用同一构建。");
      }
    });
    void bootstrap();
    const unsubCompose = client.onComposeText((payload) => {
      setActiveView("chat");
      if (payload.autoSend && payload.text.trim()) {
        const sid = activeSessionRef.current;
        if (sid) {
          void client.rpc("chat.send", { sessionId: sid, text: payload.text.trim() }).catch((err) => {
            pushToast(err instanceof Error ? err.message : String(err), "error");
          });
        }
      } else {
        setComposerDraft(payload.text);
      }
    });

    const unsubBrowserTab = client.onBrowserOpenTab?.((payload) => {
      if (payload?.url) {
        openBrowserInSidebar(payload.url, true);
      }
    });

    return () => {
      clearTimeout(timer);
      flushPending.current = () => {};
      sync.disconnect();
      snapshotRequest.current = null;
      unsub();
      unsubCompose();
      unsubBrowserTab?.();
    };
  }, [applyEvent, bootstrap, client, openBrowserInSidebar, pushToast]);

  const activeSession = activeSessionId ? sessionCache[activeSessionId] ?? null : null;

  // Actions
  const createSession = useCallback(async (targetWorkspaceDir?: string) => {
    const selection = ++sessionSelection.current;
    try {
      const created = await client.rpc<DesktopSessionDetail>(
        "session.create",
        targetWorkspaceDir ? { workspaceDir: targetWorkspaceDir } : undefined
      );
      setSessionCache((prev) => ({ ...prev, [created.sessionId]: created }));
      if (selection === sessionSelection.current) {
        setActiveSessionId(created.sessionId);
        setActiveView("chat");
      }
      const list = await client.rpc<{ sessions: DesktopSessionListItem[] }>("session.list");
      setSessions(list.sessions);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "error");
    }
  }, [client, pushToast]);

  const selectSession = useCallback(
    async (sessionId: string) => {
      const selection = ++sessionSelection.current;
      setActiveView("chat");
      if (cacheRef.current[sessionId]) {
        setActiveSessionId(sessionId);
        void client.rpc("session.load", { sessionId }).catch(() => {});
        void refreshGitDiff(sessionId);
        return;
      }
      try {
        const loaded = await client.rpc<DesktopSessionDetail>("session.load", { sessionId });
        if (selection !== sessionSelection.current) return;
        setSessionCache((prev) => ({ ...prev, [loaded.sessionId]: loaded }));
        setActiveSessionId(loaded.sessionId);
        void refreshGitDiff(loaded.sessionId);
      } catch (err) {
        if (selection === sessionSelection.current) {
          pushToast(err instanceof Error ? err.message : String(err), "error");
        }
      }
    },
    [client, pushToast]
  );

  const deleteSession = useCallback(
    async (sessionId: string) => {
      try {
        const res = await client.rpc<{
          activeSession: DesktopSessionDetail;
          sessions: DesktopSessionListItem[];
        }>("session.delete", { sessionId });
        setSessionCache((prev) => {
          const next = { ...prev };
          delete next[sessionId];
          next[res.activeSession.sessionId] = res.activeSession;
          return next;
        });
        setActiveSessionId(res.activeSession.sessionId);
        setSessions(res.sessions);
        pushToast("会话已删除");
      } catch (err) {
        pushToast(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [client, pushToast]
  );

  const forkSession = useCallback(
    async (sessionId: string) => {
      try {
        const forked = await client.rpc<DesktopSessionDetail>("session.fork", { sessionId });
        setSessionCache((prev) => ({ ...prev, [forked.sessionId]: forked }));
        setActiveSessionId(forked.sessionId);
        setActiveView("chat");
        pushToast("已从当前会话创建分支");
      } catch (err) {
        pushToast(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [client, pushToast]
  );

  const sendMessage = useCallback(
    async (text: string, attachments?: DesktopAttachment[]) => {
      const sid = activeSessionRef.current;
      if (!sid || bootError || loading) return false;
      try {
        await client.rpc("chat.send", { sessionId: sid, text, attachments });
        return true;
      } catch (err) {
        pushToast(err instanceof Error ? err.message : String(err), "error");
        return false;
      }
    },
    [bootError, client, loading, pushToast]
  );

  const pauseRun = useCallback(async () => {
    const sid = activeSessionRef.current;
    if (!sid) return;
    try {
      await client.rpc("chat.pause", { sessionId: sid });
      pushToast("已暂停当前运行", "info");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "error");
    }
  }, [client, pushToast]);

  const cancelRun = useCallback(async () => {
    const sid = activeSessionRef.current;
    if (!sid) return;
    try {
      await client.rpc("chat.cancel", { sessionId: sid });
      pushToast("已发送中止信号", "warn");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "error");
    }
  }, [client, pushToast]);

  const regenerateLast = useCallback(async () => {
    const sid = activeSessionRef.current;
    if (!sid) return;
    try {
      await client.rpc("chat.regenerate", { sessionId: sid });
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "error");
    }
  }, [client, pushToast]);

  const rewindSession = useCallback(
    async (turns = 1) => {
      const sid = activeSessionRef.current;
      if (!sid) return;
      try {
        const res = await client.rpc<{ session: DesktopSessionDetail }>("session.rewind", {
          sessionId: sid,
          turns,
        });
        setSessionCache((prev) => ({ ...prev, [res.session.sessionId]: res.session }));
        pushToast(`已回退 ${turns} 轮对话`);
      } catch (err) {
        pushToast(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [client, pushToast]
  );

  const compactSession = useCallback(async () => {
    const sid = activeSessionRef.current;
    if (!sid) return;
    try {
      const res = await client.rpc<{
        compacted: boolean;
        beforeCount: number;
        afterCount: number;
        reason?: string;
        session: DesktopSessionDetail;
      }>("session.compact", { sessionId: sid });
      setSessionCache((prev) => ({ ...prev, [res.session.sessionId]: res.session }));
      pushToast(
        res.compacted
          ? `上下文压缩完成（${res.beforeCount} → ${res.afterCount}）`
          : res.reason || "当前上下文无需压缩"
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "error");
    }
  }, [client, pushToast]);

  const resolveApproval = useCallback(
    async (requestId: string, decision: DesktopApprovalDecision) => {
      try {
        await client.rpc("approval.resolve", { requestId, decision });
        if (decision === "allow_session") {
          pushToast("已批准，本会话内该类工具不再询问", "info");
        } else {
          pushToast(decision === "allow" ? "已批准工具执行" : "已拒绝工具执行", decision === "allow" ? "info" : "warn");
        }
      } catch (err) {
        pushToast(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [client, pushToast]
  );

  const applyRecovery = useCallback(
    async (action: "retry" | "next" | "edit" | "cancel") => {
      const sid = activeSessionRef.current;
      if (!sid) return;
      try {
        const res = await client.rpc<{ state: DesktopSessionDetail["recoveryState"]; prompt?: string }>(
          "chat.recoveryAction",
          { sessionId: sid, action }
        );
        setSessionCache((prev) => {
          const target = prev[sid];
          if (!target) return prev;
          return { ...prev, [sid]: { ...target, recoveryState: res.state } };
        });
        if (action === "edit" && res.prompt) {
          setComposerDraft(res.prompt);
        }
        pushToast(`已应用恢复动作：${action}`);
      } catch (err) {
        pushToast(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [client, pushToast]
  );

  const setAgentMode = useCallback(
    async (mode: DesktopAgentMode) => {
      const sid = activeSessionRef.current;
      if (!sid) return;
      try {
        const updated = await client.rpc<DesktopSessionDetail>("agent.setMode", { sessionId: sid, mode });
        setSessionCache((prev) => ({ ...prev, [updated.sessionId]: updated }));
        const freshSettings = await client.rpc<DesktopSettingsSnapshot>("settings.get");
        setSettings(freshSettings);
      } catch (err) {
        pushToast(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [client, pushToast]
  );

  const setPermissionMode = useCallback(
    async (permissionMode: DesktopPermissionMode) => {
      const sid = activeSessionRef.current;
      if (!sid) return;
      try {
        const updated = await client.rpc<DesktopSessionDetail>("agent.setPermissionMode", {
          sessionId: sid,
          permissionMode,
        });
        setSessionCache((prev) => ({ ...prev, [updated.sessionId]: updated }));
        const freshSettings = await client.rpc<DesktopSettingsSnapshot>("settings.get");
        setSettings(freshSettings);
      } catch (err) {
        pushToast(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [client, pushToast]
  );

  const setModel = useCallback(
    async (patch: { provider?: string; endpoint?: string; model: string }) => {
      const sid = activeSessionRef.current;
      if (!sid) return;
      try {
        const res = await client.rpc<{
          session: DesktopSessionDetail;
          settings: DesktopSettingsSnapshot;
        }>("agent.setModel", { sessionId: sid, ...patch });
        setSessionCache((prev) => ({ ...prev, [res.session.sessionId]: res.session }));
        setSettings(res.settings);
        pushToast(`已切换模型：${patch.model}`);
      } catch (err) {
        pushToast(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [client, pushToast]
  );

  const pickWorkspaceDirectory = useCallback(async () => {
    const picked = await client.pickDirectory();
    if (!picked) return;
    try {
      const res = await client.rpc<{
        workspaceDir: string;
        gitBranch: string | null;
        activeSession: DesktopSessionDetail;
        sessions: DesktopSessionListItem[];
      }>("workspace.set", { workspaceDir: picked });
      setWorkspaceDir(res.workspaceDir);
      setGitBranch(res.gitBranch);
      setSessionCache((prev) => ({ ...prev, [res.activeSession.sessionId]: res.activeSession }));
      setActiveSessionId(res.activeSession.sessionId);
      setSessions(res.sessions);
      void refreshGitDiff();
      pushToast(`已切换工作区：${res.workspaceDir}`);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "error");
    }
  }, [client, pushToast, refreshGitDiff]);

  const openFileInWorkspace = useCallback((relativePath: string) => {
    setFocusFilePath(relativePath);
    setActiveView("files");
  }, []);

  const dismissInterruptedNotice = useCallback(() => {
    const sid = activeSessionRef.current;
    if (!sid) return;
    setSessionCache((prev) => {
      const target = prev[sid];
      if (!target || !target.interruptedRunNotice) return prev;
      return { ...prev, [sid]: { ...target, interruptedRunNotice: null } };
    });
  }, []);

    const refreshGovernanceStatus = useCallback(async () => {
    try {
      const res = await client.rpc<GovernancePostureState>("governance.status");
      if (res && typeof res.killSwitchActive === "boolean") {
        setGovernancePosture({
          killSwitchActive: res.killSwitchActive,
          sandboxKind: res.sandboxKind || "soft-path",
          a2aProtocolVersion: res.a2aProtocolVersion || "1.0.0",
        });
      }
    } catch {
      // keep existing posture when host is unavailable
    }
  }, [client]);

  useEffect(() => {
    if (activeView === "approvals") {
      void refreshGovernanceStatus();
    }
  }, [activeView, refreshGovernanceStatus]);

  const toggleKillSwitch = useCallback(
    async (nextActive: boolean) => {
      try {
        const res = await client.rpc<GovernancePostureState & { canceledRuns?: number }>(
          "governance.setKillSwitch",
          { active: nextActive },
        );
        if (res && typeof res.killSwitchActive === "boolean") {
          setGovernancePosture({
            killSwitchActive: res.killSwitchActive,
            sandboxKind: res.sandboxKind || "soft-path",
            a2aProtocolVersion: res.a2aProtocolVersion || "1.0.0",
          });
        }
        pushToast(
          nextActive
            ? `已激活后端急停${res?.canceledRuns ? `并中止 ${res.canceledRuns} 个运行中任务` : ""}`
            : "已解除后端急停，恢复受控工具执行",
          nextActive ? "warn" : "info",
        );
      } catch (err) {
        pushToast(err instanceof Error ? err.message : "切换急停状态失败", "error");
      }
    },
    [client, pushToast],
  );

  // Global keyboard shortcuts (Ctrl+K palette, Ctrl+N new thread, Ctrl+B thread switcher, Ctrl+I inspector)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) {
        if (e.key === "Escape" && paletteOpen) {
          setPaletteOpen(false);
        }
        return;
      }
      const k = e.key.toLowerCase();
      if (k === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if (k === "n" && !e.shiftKey) {
        e.preventDefault();
        void createSession();
      } else if (k === "n" && e.shiftKey) {
        e.preventDefault();
        void client.newWindow();
      } else if (k === "b" && e.shiftKey) {
        e.preventDefault();
        toggleBrowserInSidebar();
      } else if (k === "b") {
        e.preventDefault();
        toggleSidebar();
      } else if (k === "i") {
        e.preventDefault();
        toggleInspector();
      } else if (k === ",") {
        e.preventDefault();
        setActiveView("settings");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [client, createSession, paletteOpen, toggleBrowserInSidebar, toggleInspector, toggleSidebar]);

  return {
    loading,
    bootError,
    version,
    workspaceDir,
    gitBranch,
    sessions,
    activeSession,
    activeSessionId,
    pendingApprovals,
    settings,
    setSettings,
    gitDiff,
    activeMissionsCount,
    missionSnapshot,
    computerUseState,
    setComputerUseState: useCallback(
      (next: DesktopComputerUseStatusLive | null) => {
        setComputerUseState((prev) => (next ? mergeComputerUseState(prev, next) : null));
      },
      [],
    ),
    cuaPipMinimized,
    setCuaPipMinimized,
    cuaPipDismissed,
    setCuaPipDismissed,
    activeView,
    setActiveView,
    inspectorTab,
    setInspectorTab,
    activeDocumentPath,
    recentDocuments,
    autoOpenDocuments,
    setAutoOpenDocuments,
    openDocumentInSidebar,
    closeDocumentInSidebar,
    pendingBrowserNavigation,
    browserCommand,
    replyBrowserCommand,
    mentionFiles,
    documentReloadVersion,
    openBrowserInSidebar,
    toggleBrowserInSidebar,
    appendToComposerDraft,
    threadSwitcherOpen,
    setThreadSwitcherOpen,
    closeThreadSwitcher,
    sidebarOpen: threadSwitcherOpen,
    toggleSidebar,
    governancePosture,
    toggleKillSwitch,
    refreshGovernanceStatus,
    inspectorOpen,
    toggleInspector,
    inspectorFullscreen,
    setInspectorFullscreen,
    toggleInspectorFullscreen,
    inspectorWidth,
    updateInspectorWidth,
    theme,
    resolvedTheme,
    setTheme,
    fontScale,
    setFontScale,
    density,
    setDensity,
    composerDraft,
    setComposerDraft,
    dismissInterruptedNotice,
    paletteOpen,
    setPaletteOpen,
    focusFilePath,
    setFocusFilePath,
    toasts,
    pushToast,
    bootstrap,
    refreshGitDiff,
    createSession,
    selectSession,
    deleteSession,
    forkSession,
    sendMessage,
    pauseRun,
    cancelRun,
    regenerateLast,
    rewindSession,
    compactSession,
    resolveApproval,
    applyRecovery,
    setAgentMode,
    setPermissionMode,
    setModel,
    pickWorkspaceDirectory,
    openFileInWorkspace,
  };
}
