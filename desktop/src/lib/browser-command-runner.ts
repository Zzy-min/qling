// ============================================================
// Qling Desktop — 侧边栏浏览器命令执行器（Renderer 端）
// 接收 host 下发的 browser.command，在用户可见的 <webview> 里执行，
// 并把结构化结果回执给 host。快照/动作脚本与 Playwright 后端同源（@browser-page）。
// ============================================================

import type { DesktopBrowserCommandAction } from "@protocol";
import {
  pageActionScript,
  snapshotScript,
  type BrowserPageAction,
  type BrowserPageActionParams,
  type SidebarSnapshotResult,
} from "@browser-page";

export interface CommandWebview extends HTMLElement {
  src: string;
  getURL: () => string;
  getTitle: () => string;
  canGoBack?: () => boolean;
  canGoForward?: () => boolean;
  goBack?: () => void;
  goForward?: () => void;
  reload?: () => void;
  getWebContentsId?: () => number;
  executeJavaScript: <T = unknown>(code: string, userGesture?: boolean) => Promise<T>;
}

export interface BrowserCommandHost {
  /** 当前活动标签的 webview；未挂载时返回 null。 */
  getActiveWebview(): CommandWebview | null;
  /** 在活动标签内导航，返回最终 URL（无效输入返回 null）。 */
  navigateActive(rawInput: string): string | null;
  /** 打开新标签并使其成为活动标签。 */
  openTab(url: string): string;
  selectTabByIndex(index: number): boolean;
  closeTabByIndex(index: number): boolean;
  listTabs(): Array<{ url: string; title: string }>;
  activeIndex(): number;
  /** Agent 操作可视化状态（驱动顶栏提示条）。 */
  setAgentActivity(state: "idle" | "acting" | "takeover", label?: string): void;
}

export interface BrowserCommandDeps {
  capturePage: (webContentsId: number) => Promise<{ path: string; bytes: number }>;
  onFocusTab?: () => void;
  loadTimeoutMs?: number;
  /** 等待 <webview> 挂载的上限；超时即宣告不可用，让 host 立即回退 Playwright。 */
  readyTimeoutMs?: number;
}

export interface BrowserCommandOutcome {
  ok: boolean;
  error?: string;
  result?: Record<string, unknown>;
}

const DEFAULT_LOAD_TIMEOUT_MS = 15_000;
const DEFAULT_READY_TIMEOUT_MS = 3_000;
const POLL_INTERVAL_MS = 60;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pageFailure(error: unknown): BrowserCommandOutcome {
  return { ok: false, error: error instanceof Error ? error.message : String(error) };
}

async function waitForWebview(
  host: BrowserCommandHost,
  timeoutMs: number
): Promise<CommandWebview | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const webview = host.getActiveWebview();
    if (webview) return webview;
    await sleep(POLL_INTERVAL_MS);
  }
  return null;
}

/** 等待 webview 完成加载（did-stop-loading），超时后按当前 URL 返回。 */
async function waitForLoad(webview: CommandWebview, timeoutMs: number): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      webview.removeEventListener("did-stop-loading", finish);
      webview.removeEventListener("did-fail-load", finish);
      resolve();
    };
    webview.addEventListener("did-stop-loading", finish);
    webview.addEventListener("did-fail-load", finish);
    setTimeout(finish, timeoutMs);
  });
}

function pageMeta(webview: CommandWebview): Record<string, unknown> {
  let url = "";
  let title = "";
  try {
    url = String(webview.getURL?.() ?? webview.src ?? "");
  } catch {
    url = String(webview.src ?? "");
  }
  try {
    title = String(webview.getTitle?.() ?? "");
  } catch {
    title = "";
  }
  return { url, title };
}

async function executePageAction(
  webview: CommandWebview,
  action: BrowserPageAction,
  params: BrowserPageActionParams
): Promise<BrowserCommandOutcome> {
  const raw = await webview.executeJavaScript<Record<string, unknown>>(pageActionScript(action, params));
  if (!raw || raw.ok !== true) {
    return { ok: false, error: String(raw?.error ?? "页面动作执行失败") };
  }
  return { ok: true, result: raw };
}

export async function runBrowserCommand(
  action: DesktopBrowserCommandAction,
  params: Record<string, unknown>,
  host: BrowserCommandHost,
  deps: BrowserCommandDeps
): Promise<BrowserCommandOutcome> {
  const timeoutMs = deps.loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS;
  const readyTimeoutMs = deps.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const num = (value: unknown): number | undefined => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const str = (value: unknown): string => String(value ?? "");

  try {
    deps.onFocusTab?.();
    if (action === "status" || action === "tabs") {
      const tabs = host.listTabs();
      return {
        ok: true,
        result: { tabs, activeIndex: host.activeIndex() },
      };
    }

    if (action === "close") {
      host.setAgentActivity("idle");
      return { ok: true, result: {} };
    }

    if (action === "goto" || action === "open") {
      const url = str(params.url).trim();
      host.setAgentActivity("acting", "打开页面");
      const webview = await waitForWebview(host, readyTimeoutMs);
      if (!webview) return { ok: false, error: "侧边栏网页尚未就绪" };
      if (url) {
        const resolved = host.navigateActive(url);
        if (!resolved) return { ok: false, error: `无法导航到 ${url}` };
        await waitForLoad(webview, timeoutMs);
      }
      host.setAgentActivity("acting", "观察页面");
      return { ok: true, result: { ...pageMeta(webview), backend: "sidebar" } };
    }

    if (action === "new_tab") {
      const url = str(params.url).trim();
      host.openTab(url);
      const webview = await waitForWebview(host, readyTimeoutMs);
      if (!webview) return { ok: false, error: "新标签页尚未就绪" };
      if (url) await waitForLoad(webview, timeoutMs);
      return { ok: true, result: { ...pageMeta(webview), activeIndex: host.activeIndex() } };
    }

    if (action === "switch_tab") {
      const index = num(params.tab_index);
      if (index === undefined || !host.selectTabByIndex(index)) {
        return { ok: false, error: `tab_index ${params.tab_index} 超出范围` };
      }
      const webview = await waitForWebview(host, readyTimeoutMs);
      return {
        ok: true,
        result: { ...(webview ? pageMeta(webview) : {}), activeIndex: host.activeIndex() },
      };
    }

    if (action === "close_tab") {
      const index = num(params.tab_index);
      const target = index ?? host.activeIndex();
      if (!host.closeTabByIndex(target)) {
        return { ok: false, error: "无法关闭该标签页（索引无效或已是最后一个）" };
      }
      return { ok: true, result: { activeIndex: host.activeIndex(), tabs: host.listTabs() } };
    }

    const webview = await waitForWebview(host, readyTimeoutMs);
    if (!webview) return { ok: false, error: "侧边栏网页尚未就绪" };

    if (action === "back" || action === "forward" || action === "reload") {
      host.setAgentActivity("acting", "导航中");
      if (action === "back") webview.goBack?.();
      else if (action === "forward") webview.goForward?.();
      else webview.reload?.();
      await waitForLoad(webview, timeoutMs);
      return { ok: true, result: pageMeta(webview) };
    }

    if (action === "snapshot") {
      host.setAgentActivity("acting", "采集语义快照");
      const raw = await webview.executeJavaScript<SidebarSnapshotResult>(
        snapshotScript(Number(params.max_elements) > 0 ? Number(params.max_elements) : 120)
      );
      if (!raw || !Array.isArray(raw.elements)) {
        return { ok: false, error: "语义快照为空（页面可能尚未加载完成）" };
      }
      return {
        ok: true,
        result: {
          snapshotId: `sb-${Date.now().toString(36)}`,
          url: raw.url,
          title: raw.title,
          scrollY: raw.scrollY,
          scrollHeight: raw.scrollHeight,
          viewportWidth: raw.viewportWidth,
          viewportHeight: raw.viewportHeight,
          elements: raw.elements,
          activeIndex: host.activeIndex(),
          tabs: host.listTabs(),
        },
      };
    }

    if (action === "screenshot") {
      host.setAgentActivity("acting", "抓取画面");
      const webContentsId = Number(webview.getWebContentsId?.() ?? 0);
      if (!Number.isSafeInteger(webContentsId) || webContentsId <= 0) {
        return { ok: false, error: "无法获取 webview 的 webContents id" };
      }
      const shot = await deps.capturePage(webContentsId);
      if (!shot?.path) return { ok: false, error: "截图失败" };
      return { ok: true, result: { ...pageMeta(webview), tempPath: shot.path, bytes: shot.bytes } };
    }

    if (action === "scroll") {
      host.setAgentActivity("acting", "滚动页面");
      return await executePageAction(webview, "scroll", {
        direction: str(params.direction) || "down",
        amount: num(params.amount) ?? 600,
      });
    }

    if (action === "extract") {
      host.setAgentActivity("acting", "提取正文");
      return await executePageAction(webview, "extract", {
        ...(params.selector ? { selector: str(params.selector) } : {}),
      });
    }

    if (action === "wait_for") {
      const selector = str(params.selector).trim();
      if (!selector) return { ok: false, error: "wait_for 需要 ref 或 selector" };
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = await webview
          .executeJavaScript<boolean>(
            `Boolean((() => { try { return document.querySelector(${JSON.stringify(selector)}); } catch { return null; } })())`
          )
          .catch(() => false);
        if (found) return { ok: true, result: pageMeta(webview) };
        await sleep(120);
      }
      return { ok: false, error: `等待元素超时：${selector}` };
    }

    if (["click", "hover", "type", "select", "press"].includes(action)) {
      host.setAgentActivity("acting", action === "type" ? "输入文本" : "操作页面");
      const pageAction = action as BrowserPageAction;
      const pageParams: BrowserPageActionParams = {
        ...(params.selector ? { selector: str(params.selector) } : {}),
        ...(params.text !== undefined ? { text: str(params.text) } : {}),
        ...(params.value !== undefined ? { value: str(params.value) } : {}),
        ...(params.label !== undefined ? { label: str(params.label) } : {}),
        ...(params.key !== undefined ? { key: str(params.key) } : {}),
        highlight: true,
        highlightMs: 280,
      };
      const outcome = await executePageAction(webview, pageAction, pageParams);
      if (!outcome.ok) return outcome;
      return { ok: true, result: { ...(outcome.result ?? {}), ...pageMeta(webview) } };
    }

    return { ok: false, error: `侧边栏不支持的动作：${action}` };
  } catch (err) {
    return pageFailure(err);
  }
}
