import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  extractHostname,
  formatPageReferenceForChat,
  isSafeBrowserUrl,
  SEARCH_ENGINES,
  type SearchEngineId,
} from "../lib/browser-utils";
import { type BrowserTab, useBrowserPaneState } from "../state/useBrowserPaneState";
import type { DesktopBrowserCommandAction } from "@protocol";
import {
  runBrowserCommand,
  type BrowserCommandHost,
  type CommandWebview,
} from "../lib/browser-command-runner";
import { IconExternal, IconPlus, IconRefresh, IconSearch, IconStop } from "./Icons";
import "../styles/browser-pane.css";

export interface BrowserPendingNavigation {
  id: number;
  target: string;
  newTab?: boolean;
}

export interface BrowserAgentCommand {
  requestId: string;
  action: DesktopBrowserCommandAction;
  params: Record<string, unknown>;
}

export interface BrowserCommandReply {
  ok: boolean;
  error?: string;
  result?: Record<string, unknown>;
  cancelled?: boolean;
}

export interface BrowserPaneProps {
  /** Agent 通过 host 桥下发的浏览器动作（browser.command 推送）。 */
  command?: BrowserAgentCommand | null;
  /** 回执给 host：browser.commandResult RPC。 */
  onCommandResult?: (requestId: string, reply: BrowserCommandReply) => void;
  /** 主进程 capturePage（screenshot 动作使用，写临时 PNG 不传 base64）。 */
  onCapturePage?: (webContentsId: number) => Promise<{ path: string; bytes: number }>;
  /** Optional external navigation trigger (e.g. from popup handler, chat link, or command palette). */
  pendingNavigation?: BrowserPendingNavigation | null;
  /** Appends formatted Markdown page/selection reference into the active Chat composer. */
  onSendToChat?: (markdownSnippet: string) => void;
  /** Opens the given http(s) URL in the user's system browser. */
  onOpenExternal: (url: string) => void;
  /** Optional toast feedback callback. */
  onToast?: (text: string, level?: "info" | "warn" | "error") => void;
  /** Override Electron runtime detection (defaults to Electron userAgent check). */
  isElectronRuntime?: boolean;
}

interface ElectronWebViewElement extends HTMLElement {
  src: string;
  canGoBack: () => boolean;
  canGoForward: () => boolean;
  goBack: () => void;
  goForward: () => void;
  reload: () => void;
  stop: () => void;
  getURL: () => string;
  getTitle: () => string;
  loadURL?: (url: string) => Promise<void>;
  executeJavaScript: <T = unknown>(code: string, userGesture?: boolean) => Promise<T>;
}

const MiniSvg: React.FC<{ size?: number; children: React.ReactNode }> = ({ size = 13, children }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.9"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {children}
  </svg>
);

const IconBack = () => (
  <MiniSvg>
    <polyline points="15 18 9 12 15 6" />
  </MiniSvg>
);

const IconForward = () => (
  <MiniSvg>
    <polyline points="9 18 15 12 9 6" />
  </MiniSvg>
);

const IconHome = () => (
  <MiniSvg>
    <path d="M3 10.5L12 3l9 7.5" />
    <path d="M5 9.5V20h14V9.5" />
  </MiniSvg>
);

const IconStar: React.FC<{ filled?: boolean }> = ({ filled }) => (
  <MiniSvg>
    <polygon
      points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"
      fill={filled ? "currentColor" : "none"}
    />
  </MiniSvg>
);

const IconClose = () => (
  <MiniSvg size={11}>
    <line x1="18" y1="6" x2="6" y2="18" />
    <line x1="6" y1="6" x2="18" y2="18" />
  </MiniSvg>
);

const IconQuoteChat = () => (
  <MiniSvg size={12}>
    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    <line x1="9" y1="10" x2="15" y2="10" />
  </MiniSvg>
);

function detectElectronRuntime(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Electron/i.test(navigator.userAgent);
}

interface WebViewHostProps {
  tab: BrowserTab;
  isActive: boolean;
  onRegisterRef: (tabId: string, el: ElectronWebViewElement | null) => void;
  onUpdateMeta: (tabId: string, patch: Partial<Omit<BrowserTab, "id">>) => void;
}

const ElectronWebViewHost: React.FC<WebViewHostProps> = React.memo(
  ({ tab, isActive, onRegisterRef, onUpdateMeta }) => {
    const elRef = useRef<ElectronWebViewElement | null>(null);
    const initialSrcRef = useRef<string>(tab.url);
    const lastRequestedUrl = useRef<string>(tab.url);
    const domReadyRef = useRef<boolean>(false);

    useEffect(() => {
      const wv = elRef.current;
      onRegisterRef(tab.id, wv);
      return () => {
        domReadyRef.current = false;
        onRegisterRef(tab.id, null);
      };
    }, [tab.id, onRegisterRef]);

    useEffect(() => {
      const wv = elRef.current;
      if (!wv || !tab.url || !isSafeBrowserUrl(tab.url)) return;
      if (lastRequestedUrl.current !== tab.url) {
        lastRequestedUrl.current = tab.url;
        if (domReadyRef.current && typeof wv.loadURL === "function") {
          void wv.loadURL(tab.url).catch(() => {});
        } else if (wv.src !== tab.url) {
          wv.src = tab.url;
        }
      }
    }, [tab.url]);

    useEffect(() => {
      const wv = elRef.current;
      if (!wv) return;

      const syncNavCapabilities = () => {
        try {
          return {
            canGoBack: typeof wv.canGoBack === "function" ? wv.canGoBack() : false,
            canGoForward: typeof wv.canGoForward === "function" ? wv.canGoForward() : false,
          };
        } catch {
          return { canGoBack: false, canGoForward: false };
        }
      };

      const onDomReady = () => {
        domReadyRef.current = true;
      };

      const onStartLoading = () => {
        onUpdateMeta(tab.id, { isLoading: true, error: null });
      };

      const onStopLoading = () => {
        onUpdateMeta(tab.id, { isLoading: false, ...syncNavCapabilities() });
      };

      const onFinishLoad = () => {
        onUpdateMeta(tab.id, { isLoading: false, ...syncNavCapabilities() });
      };

      const onRenderGone = () => {
        domReadyRef.current = false;
        onUpdateMeta(tab.id, {
          isLoading: false,
          error: "网页渲染进程已退出，请点击重试",
        });
      };

      const onNavigate = (ev: Event) => {
        const navUrl = String((ev as unknown as { url?: string }).url ?? "");
        if (!isSafeBrowserUrl(navUrl)) return;
        lastRequestedUrl.current = navUrl;
        onUpdateMeta(tab.id, {
          url: navUrl,
          error: null,
          ...syncNavCapabilities(),
        });
      };

      const onTitleUpdated = (ev: Event) => {
        const nextTitle = String((ev as unknown as { title?: string }).title ?? "").trim();
        if (nextTitle) {
          onUpdateMeta(tab.id, { title: nextTitle });
        }
      };

      const onFailLoad = (ev: Event) => {
        const detail = ev as unknown as { errorCode?: number; errorDescription?: string; isMainFrame?: boolean };
        if (detail.isMainFrame === false) return;
        // -3 is ERR_ABORTED (normal when user navigates away mid-load)
        if (detail.errorCode === -3) return;
        onUpdateMeta(tab.id, {
          isLoading: false,
          error: detail.errorDescription || `页面加载失败 (${detail.errorCode ?? "ERR"})`,
          ...syncNavCapabilities(),
        });
      };

      wv.addEventListener("dom-ready", onDomReady);
      wv.addEventListener("did-start-loading", onStartLoading);
      wv.addEventListener("did-stop-loading", onStopLoading);
      wv.addEventListener("did-finish-load", onFinishLoad);
      wv.addEventListener("did-navigate", onNavigate);
      wv.addEventListener("did-navigate-in-page", onNavigate);
      wv.addEventListener("page-title-updated", onTitleUpdated);
      wv.addEventListener("did-fail-load", onFailLoad);
      wv.addEventListener("render-process-gone", onRenderGone);

      return () => {
        wv.removeEventListener("dom-ready", onDomReady);
        wv.removeEventListener("did-start-loading", onStartLoading);
        wv.removeEventListener("did-stop-loading", onStopLoading);
        wv.removeEventListener("did-finish-load", onFinishLoad);
        wv.removeEventListener("did-navigate", onNavigate);
        wv.removeEventListener("did-navigate-in-page", onNavigate);
        wv.removeEventListener("page-title-updated", onTitleUpdated);
        wv.removeEventListener("did-fail-load", onFailLoad);
        wv.removeEventListener("render-process-gone", onRenderGone);
      };
    }, [tab.id, onUpdateMeta]);

    return React.createElement("webview", {
      ref: (node: ElectronWebViewElement | null) => {
        elRef.current = node;
      },
      src: initialSrcRef.current,
      partition: "persist:qling-browser",
      webpreferences: "contextIsolation=yes,nodeIntegration=no,sandbox=yes,webSecurity=yes",
      className: "browser-webview-host",
      "data-testid": `browser-webview-${tab.id}`,
      style: { display: isActive ? "flex" : "none" },
    });
  }
);

export const BrowserPane: React.FC<BrowserPaneProps> = ({
  command = null,
  onCommandResult,
  onCapturePage,
  pendingNavigation,
  onSendToChat,
  onOpenExternal,
  onToast,
  isElectronRuntime,
}) => {
  const isElectron = isElectronRuntime ?? detectElectronRuntime();
  const state = useBrowserPaneState();
  const { activeTab } = state;

  const [omniValue, setOmniValue] = useState(activeTab.url);
  const [startQuery, setStartQuery] = useState("");
  const [extractingSelection, setExtractingSelection] = useState(false);

  const webviewRefs = useRef<Map<string, ElectronWebViewElement>>(new Map());
  const omniInputRef = useRef<HTMLInputElement | null>(null);
  const lastPendingNavId = useRef<number | null>(null);

  useEffect(() => {
    setOmniValue(activeTab.url);
  }, [activeTab.id, activeTab.url]);

  useEffect(() => {
    if (!pendingNavigation || pendingNavigation.id === lastPendingNavId.current) return;
    lastPendingNavId.current = pendingNavigation.id;
    const target = pendingNavigation.target.trim();
    if (!target) {
      omniInputRef.current?.focus();
      return;
    }
    if (pendingNavigation.newTab) {
      state.openNewTab(target);
    } else {
      state.navigateActiveTab(target);
    }
  }, [pendingNavigation, state]);

  const [agentActivity, setAgentActivity] = useState<"idle" | "acting" | "takeover">("idle");
  const [agentLabel, setAgentLabel] = useState("");
  const takeoverRef = useRef(false);
  const handledCommands = useRef<Set<string>>(new Set());
  const activeTabIdRef = useRef(activeTab.id);
  activeTabIdRef.current = activeTab.id;

  const handleTakeover = useCallback(() => {
    takeoverRef.current = true;
    setAgentActivity("takeover");
    setAgentLabel("已移交人工操作");
  }, []);

  const handleHandBack = useCallback(() => {
    takeoverRef.current = false;
    setAgentActivity("idle");
    setAgentLabel("");
  }, []);

  const registerWebviewRef = useCallback((tabId: string, el: ElectronWebViewElement | null) => {
    if (el) webviewRefs.current.set(tabId, el);
    else webviewRefs.current.delete(tabId);
  }, []);

  const getActiveWebview = useCallback(() => {
    return webviewRefs.current.get(activeTab.id) ?? null;
  }, [activeTab.id]);

  const paneStateRef = useRef(state);
  paneStateRef.current = state;
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!command || !onCommandResult) return;
    if (handledCommands.current.has(command.requestId)) return;
    handledCommands.current.add(command.requestId);

    const requestId = command.requestId;
    const reply = onCommandResult;
    if (idleTimerRef.current) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }

    if (takeoverRef.current) {
      reply(requestId, { ok: false, cancelled: true, error: "用户已接管此页面，Agent 操作已暂停" });
      return;
    }

    const host: BrowserCommandHost = {
      getActiveWebview: () =>
        (webviewRefs.current.get(activeTabIdRef.current) ?? null) as CommandWebview | null,
      navigateActive: (raw) => paneStateRef.current.navigateActiveTab(raw),
      openTab: (url) => paneStateRef.current.openNewTab(url),
      selectTabByIndex: (index) => {
        const tab = paneStateRef.current.tabs[index];
        if (!tab) return false;
        paneStateRef.current.selectTab(tab.id);
        return true;
      },
      closeTabByIndex: (index) => {
        const tab = paneStateRef.current.tabs[index];
        if (!tab) return false;
        paneStateRef.current.closeTab(tab.id);
        return true;
      },
      listTabs: () =>
        paneStateRef.current.tabs.map((tab) => ({ url: tab.url, title: tab.title })),
      activeIndex: () =>
        paneStateRef.current.tabs.findIndex((tab) => tab.id === activeTabIdRef.current),
      setAgentActivity: (next, label) => {
        setAgentActivity(next);
        setAgentLabel(label ?? "");
      },
    };

    setAgentActivity("acting");
    void runBrowserCommand(command.action, command.params, host, {
      capturePage: async (webContentsId) => {
        if (!onCapturePage) throw new Error("截图通道不可用（仅桌面端支持）");
        return onCapturePage(webContentsId);
      },
    })
      .then((outcome) => reply(requestId, outcome))
      .catch((err) =>
        reply(requestId, { ok: false, error: err instanceof Error ? err.message : String(err) })
      )
      .finally(() => {
        idleTimerRef.current = setTimeout(() => {
          setAgentActivity((prev) => (prev === "takeover" ? "takeover" : "idle"));
          setAgentLabel("");
        }, 2500);
      });
  }, [command, onCommandResult, onCapturePage]);

  useEffect(
    () => () => {
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
    },
    []
  );

  const handleOmniSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const url = state.navigateActiveTab(omniValue);
    if (url) {
      setOmniValue(url);
      if (!isElectron) {
        state.updateTabMeta(activeTab.id, { isLoading: false });
      }
    }
  };

  const handleStartSearch = (e: React.FormEvent) => {
    e.preventDefault();
    const url = state.navigateActiveTab(startQuery);
    if (url) {
      setStartQuery("");
      setOmniValue(url);
      if (!isElectron) {
        state.updateTabMeta(activeTab.id, { isLoading: false });
      }
    }
  };

  const handleNavigateDirect = (url: string) => {
    const resolved = state.navigateActiveTab(url);
    if (resolved) {
      setOmniValue(resolved);
      if (!isElectron) {
        state.updateTabMeta(activeTab.id, { isLoading: false });
      }
    }
  };

  const handleBack = () => {
    const wv = getActiveWebview();
    if (wv && typeof wv.goBack === "function") wv.goBack();
  };

  const handleForward = () => {
    const wv = getActiveWebview();
    if (wv && typeof wv.goForward === "function") wv.goForward();
  };

  const handleReloadOrStop = () => {
    const wv = getActiveWebview();
    if (!wv) return;
    if (activeTab.isLoading) {
      if (typeof wv.stop === "function") wv.stop();
      state.updateTabMeta(activeTab.id, { isLoading: false });
    } else if (typeof wv.reload === "function") {
      wv.reload();
    }
  };

  const handleToggleBookmark = () => {
    if (!activeTab.url) return;
    const added = state.toggleBookmark(activeTab.url, activeTab.title);
    onToast?.(added ? "已添加到浏览器书签" : "已从书签移除");
  };

  const handleSendToChat = async () => {
    if (!activeTab.url || !isSafeBrowserUrl(activeTab.url) || !onSendToChat) return;
    let selection = "";
    const wv = getActiveWebview();
    if (isElectron && wv && typeof wv.executeJavaScript === "function") {
      setExtractingSelection(true);
      try {
        const result = await Promise.race<string>([
          wv.executeJavaScript<string>(
            "(window.getSelection && window.getSelection().toString().trim().slice(0, 1500)) || ''"
          ),
          new Promise<string>((resolve) => setTimeout(() => resolve(""), 1500)),
        ]);
        if (typeof result === "string") selection = result;
      } catch {
        // ignore cross-origin or execution errors
      } finally {
        setExtractingSelection(false);
      }
    }
    const snippet = formatPageReferenceForChat({
      title: activeTab.title,
      url: activeTab.url,
      selection,
    });
    if (snippet) {
      onSendToChat(snippet);
      onToast?.(selection ? "已引用网页及选中内容到对话输入框" : "已引用当前网页到对话输入框");
    }
  };

  const activeHost = activeTab.url ? extractHostname(activeTab.url) : "";
  const bookmarked = state.isBookmarked(activeTab.url);

  return (
    <div className="browser-pane" data-testid="sidebar-browser-pane">
      {/* Compact Tab Strip */}
      <div className="browser-tabbar" role="tablist" aria-label="内置浏览器标签页">
        {state.tabs.map((tab) => {
          const isCurrent = tab.id === activeTab.id;
          return (
            <div
              key={tab.id}
              role="tab"
              aria-selected={isCurrent}
              tabIndex={0}
              className={`browser-tab ${isCurrent ? "active" : ""}`}
              data-testid={`browser-tab-${tab.id}`}
              title={tab.url ? `${tab.title}\n${tab.url}` : tab.title}
              onClick={() => state.selectTab(tab.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  state.selectTab(tab.id);
                }
              }}
            >
              {tab.isLoading ? <span className="browser-tab-dot" aria-hidden="true" /> : null}
              <span className="browser-tab-title">{tab.title || "新标签页"}</span>
              <button
                type="button"
                className="browser-tab-close"
                aria-label={`关闭标签页 ${tab.title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  state.closeTab(tab.id);
                }}
              >
                <IconClose />
              </button>
            </div>
          );
        })}
        <button
          type="button"
          className="browser-tab-new"
          title="新建标签页"
          aria-label="新建浏览器标签页"
          data-testid="browser-new-tab-btn"
          onClick={() => state.openNewTab()}
        >
          <IconPlus size={12} />
        </button>
      </div>

      {/* Navigation & Omni Toolbar */}
      <div className="browser-toolbar">
        <div className="browser-toolbar-row">
          <button
            type="button"
            className="browser-nav-btn"
            title="后退"
            aria-label="后退"
            disabled={!activeTab.canGoBack}
            onClick={handleBack}
          >
            <IconBack />
          </button>
          <button
            type="button"
            className="browser-nav-btn"
            title="前进"
            aria-label="前进"
            disabled={!activeTab.canGoForward}
            onClick={handleForward}
          >
            <IconForward />
          </button>
          <button
            type="button"
            className="browser-nav-btn"
            title={activeTab.isLoading ? "停止加载" : "刷新"}
            aria-label={activeTab.isLoading ? "停止加载" : "刷新"}
            disabled={!activeTab.url}
            onClick={handleReloadOrStop}
          >
            {activeTab.isLoading ? <IconStop size={11} /> : <IconRefresh size={12} />}
          </button>
          <button
            type="button"
            className="browser-nav-btn"
            title="搜索主页"
            aria-label="返回搜索主页"
            data-testid="browser-home-btn"
            onClick={state.goHomeActiveTab}
          >
            <IconHome />
          </button>

          <form className="browser-omni-form" onSubmit={handleOmniSubmit}>
            <select
              className="browser-engine-select"
              aria-label="选择搜索引擎"
              data-testid="browser-engine-select"
              value={state.searchEngine}
              onChange={(e) => state.setSearchEngine(e.target.value as SearchEngineId)}
            >
              {SEARCH_ENGINES.map((eng) => (
                <option key={eng.id} value={eng.id}>
                  {eng.shortLabel}
                </option>
              ))}
            </select>
            <input
              ref={omniInputRef}
              type="text"
              className="browser-omni-input"
              data-testid="browser-omni-input"
              aria-label="输入搜索词或网址"
              placeholder="搜索网页或输入网址…"
              value={omniValue}
              onChange={(e) => setOmniValue(e.target.value)}
              onFocus={(e) => e.currentTarget.select()}
            />
          </form>
        </div>

        {agentActivity !== "idle" ? (
          <div
            className={`browser-agent-bar ${agentActivity === "takeover" ? "takeover" : ""}`}
            data-testid="browser-agent-bar"
          >
            <span className="browser-agent-dot" aria-hidden="true" />
            <span className="browser-agent-text">
              {agentActivity === "takeover"
                ? "已移交人工操作 · Agent 暂停驱动此页面"
                : `Agent 正在操作此页面${agentLabel ? ` · ${agentLabel}` : ""}`}
            </span>
            {agentActivity === "takeover" ? (
              <button
                type="button"
                className="browser-agent-btn"
                data-testid="browser-agent-handback"
                onClick={handleHandBack}
              >
                交回 Agent
              </button>
            ) : (
              <button
                type="button"
                className="browser-agent-btn"
                data-testid="browser-agent-takeover"
                onClick={handleTakeover}
              >
                点击接管
              </button>
            )}
          </div>
        ) : null}

        {activeTab.url ? (
          <div className="browser-action-row">
            <span className="browser-host-badge" title={activeTab.url}>
              {activeHost || activeTab.url}
            </span>
            <div className="browser-action-group">
              <button
                type="button"
                className={`browser-nav-btn ${bookmarked ? "starred" : ""}`}
                title={bookmarked ? "取消书签" : "收藏到书签"}
                aria-label={bookmarked ? "取消书签" : "收藏到书签"}
                data-testid="browser-bookmark-btn"
                onClick={handleToggleBookmark}
              >
                <IconStar filled={bookmarked} />
              </button>
              <button
                type="button"
                className="browser-nav-btn"
                title="在系统浏览器中打开"
                aria-label="在系统浏览器中打开"
                data-testid="browser-open-external-btn"
                onClick={() => onOpenExternal(activeTab.url)}
              >
                <IconExternal size={12} />
              </button>
              {onSendToChat ? (
                <button
                  type="button"
                  className="browser-send-chat-btn"
                  data-testid="browser-send-to-chat"
                  disabled={extractingSelection}
                  title="将当前网页链接及选中文本引用到对话输入框"
                  onClick={() => void handleSendToChat()}
                >
                  <IconQuoteChat />
                  <span>{extractingSelection ? "提取中…" : "引用到对话"}</span>
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {/* Loading Progress Bar */}
      <div className="browser-progress-track" aria-hidden="true">
        {activeTab.isLoading ? <div className="browser-progress-bar" /> : null}
      </div>

      {/* Main Content Stage */}
      <div className="browser-stage">
        {activeTab.error ? (
          <div className="browser-error-banner" role="alert" data-testid="browser-error-banner">
            <span>{activeTab.error}</span>
            <div style={{ display: "flex", gap: 6 }}>
              <button type="button" className="text-btn" onClick={handleReloadOrStop}>
                重试
              </button>
              {activeTab.url ? (
                <button type="button" className="text-btn" onClick={() => onOpenExternal(activeTab.url)}>
                  外部打开
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {!activeTab.url ? (
          <div className="browser-start" data-testid="browser-start-page">
            <div className="browser-start-hero">
              <h3 className="browser-start-title">网页直接搜索</h3>
              <p className="browser-start-sub">
                在侧边栏快速检索文档与网页，随时点击「引用到对话」将页面链接或选中内容带入 Qling 对话。
              </p>

              <form className="browser-start-search" onSubmit={handleStartSearch}>
                <IconSearch size={14} />
                <input
                  type="text"
                  data-testid="browser-start-search-input"
                  aria-label="快捷网页搜索"
                  placeholder={`使用 ${SEARCH_ENGINES.find((e) => e.id === state.searchEngine)?.label ?? "Bing"} 搜索或输入网址…`}
                  value={startQuery}
                  onChange={(e) => setStartQuery(e.target.value)}
                />
                <button type="submit" className="btn btn-primary" style={{ height: 24, padding: "0 10px", fontSize: 11.5 }}>
                  搜索
                </button>
              </form>

              <div className="browser-engine-pills" role="group" aria-label="搜索引擎快捷切换">
                {SEARCH_ENGINES.map((eng) => (
                  <button
                    key={eng.id}
                    type="button"
                    className={`browser-engine-pill ${state.searchEngine === eng.id ? "active" : ""}`}
                    data-testid={`browser-engine-pill-${eng.id}`}
                    onClick={() => state.setSearchEngine(eng.id)}
                  >
                    {eng.label}
                  </button>
                ))}
              </div>
            </div>

            {state.bookmarks.length > 0 ? (
              <div className="browser-section">
                <div className="browser-section-head">
                  <span>快捷书签</span>
                  <span>{state.bookmarks.length}</span>
                </div>
                <div className="browser-bookmark-strip">
                  {state.bookmarks.map((bm) => (
                    <button
                      key={bm.id}
                      type="button"
                      className="browser-bookmark-chip"
                      title={bm.url}
                      onClick={() => handleNavigateDirect(bm.url)}
                    >
                      <span className="browser-bookmark-label">{bm.title}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {state.history.length > 0 ? (
              <div className="browser-section">
                <div className="browser-section-head">
                  <span>最近访问</span>
                  <button type="button" className="text-btn" onClick={state.clearHistory}>
                    清空
                  </button>
                </div>
                <div className="browser-history-list">
                  {state.history.slice(0, 12).map((item) => (
                    <button
                      key={item.url}
                      type="button"
                      className="browser-history-row"
                      title={item.url}
                      onClick={() => handleNavigateDirect(item.url)}
                    >
                      <span className="browser-history-title">{item.title}</span>
                      <span className="browser-history-host">{extractHostname(item.url)}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Keep mounted Electron <webview> instances alive across tab switches */}
        {isElectron
          ? state.tabs
              .filter((t) => Boolean(t.url) && isSafeBrowserUrl(t.url))
              .map((tab) => (
                <ElectronWebViewHost
                  key={tab.id}
                  tab={tab}
                  isActive={tab.id === activeTab.id && Boolean(activeTab.url)}
                  onRegisterRef={registerWebviewRef}
                  onUpdateMeta={state.updateTabMeta}
                />
              ))
          : activeTab.url ? (
              <div className="browser-fallback" data-testid="browser-webview-fallback">
                <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text-primary)" }}>
                  {activeTab.title}
                </div>
                <div className="browser-fallback-url">{activeTab.url}</div>
                <div style={{ fontSize: 11.5 }}>
                  当前处于非 Electron 预览环境；在 Qling Desktop 客户端中此处将直接渲染隔离网页视图。
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => onOpenExternal(activeTab.url)}
                >
                  <IconExternal size={12} /> 在外部浏览器打开
                </button>
              </div>
            ) : null}
      </div>
    </div>
  );
};
