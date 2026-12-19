// ============================================================
// browser_act 跨步会话：进程内 Playwright page 保活 + 多标签页 + 诊断缓冲 + 语义快照
// ============================================================

import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import {
  startGuardedBrowserProxy,
  type BrowserProxyHandle,
} from "../guard/browser-proxy.js";

export interface BrowserConsoleEntry {
  type: "console_error" | "pageerror" | "http_error";
  text: string;
  ts: number;
}

export interface BrowserSnapshotRef {
  ref: string;
  role: string;
  name: string;
  tag: string;
  value?: string;
  disabled?: boolean;
  checked?: boolean;
}

export interface BrowserSnapshotState {
  id: string;
  url: string;
  createdAt: number;
  refs: Map<string, BrowserSnapshotRef>;
}

export interface BrowserSessionHandle {
  id: string;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  pages: Page[];
  activePageIndex: number;
  lastUrl: string;
  createdAt: number;
  lastUsedAt: number;
  requestGuardInstalled: boolean;
  proxy: BrowserProxyHandle | null;
  consoleErrors: BrowserConsoleEntry[];
  snapshot: BrowserSnapshotState | null;
}

export type BrowserRequestGuard = (url: string) => Promise<boolean>;

export interface BrowserSessionPoolOptions {
  /** 最大并发会话数 */
  maxSessions?: number;
  /** 空闲超时 ms，超过则自动关闭 */
  idleTtlMs?: number;
  /** 注入的 launch 工厂（测试用）；自定义 factory 需自行保证出站边界。 */
  launchBrowser?: (proxyUrl?: string) => Promise<Browser>;
  /** 注入的代理工厂（测试用）；显式提供时即使自定义 launch 也会启用。 */
  proxyFactory?: (() => Promise<BrowserProxyHandle>) | null;
}

const DEFAULT_MAX = 3;
const DEFAULT_IDLE_TTL_MS = 10 * 60 * 1000;
const MAX_DIAGNOSTIC_ENTRIES = 30;

function resolveMaxSessions(env = process.env): number {
  const n = Number(env.QLING_BROWSER_ACT_MAX_SESSIONS ?? DEFAULT_MAX);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_MAX;
  return Math.min(8, Math.floor(n));
}

function resolveIdleTtlMs(env = process.env): number {
  const n = Number(env.QLING_BROWSER_ACT_IDLE_TTL_MS ?? DEFAULT_IDLE_TTL_MS);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_IDLE_TTL_MS;
  return Math.floor(n);
}

function pushDiagnostic(
  handle: BrowserSessionHandle,
  entry: BrowserConsoleEntry
): void {
  handle.consoleErrors.push(entry);
  if (handle.consoleErrors.length > MAX_DIAGNOSTIC_ENTRIES) {
    handle.consoleErrors.splice(0, handle.consoleErrors.length - MAX_DIAGNOSTIC_ENTRIES);
  }
}

export class BrowserSessionPool {
  private sessions = new Map<string, BrowserSessionHandle>();
  private maxSessions: number;
  private idleTtlMs: number;
  private launchBrowser: (proxyUrl?: string) => Promise<Browser>;
  private proxyFactory: (() => Promise<BrowserProxyHandle>) | null;

  constructor(options: BrowserSessionPoolOptions = {}) {
    this.maxSessions = options.maxSessions ?? resolveMaxSessions();
    this.idleTtlMs = options.idleTtlMs ?? resolveIdleTtlMs();
    this.launchBrowser = options.launchBrowser ?? (async (proxyUrl) => {
      if (!proxyUrl) throw new Error("BROWSER_PROXY_REQUIRED");
      return chromium.launch({
        headless: true,
        proxy: { server: proxyUrl, bypass: "<-loopback>" },
      });
    });
    this.proxyFactory = options.proxyFactory !== undefined
      ? options.proxyFactory
      : options.launchBrowser
        ? null
        : () => startGuardedBrowserProxy("browser_act");
  }

  list(): Array<{ id: string; lastUrl: string; ageMs: number; idleMs: number; tabs: number }> {
    const now = Date.now();
    return Array.from(this.sessions.values()).map((s) => ({
      id: s.id,
      lastUrl: s.lastUrl,
      ageMs: now - s.createdAt,
      idleMs: now - s.lastUsedAt,
      tabs: s.pages.length,
    }));
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }

  get(id: string): BrowserSessionHandle | undefined {
    return this.sessions.get(id);
  }

  /** 关闭并移除空闲超时会话 */
  async sweepIdle(now = Date.now()): Promise<string[]> {
    if (this.idleTtlMs <= 0) return [];
    const closed: string[] = [];
    for (const [id, s] of this.sessions) {
      if (now - s.lastUsedAt >= this.idleTtlMs) {
        await this.close(id);
        closed.push(id);
      }
    }
    return closed;
  }

  private attachPageListeners(handle: BrowserSessionHandle, page: Page): void {
    const maybeEmitter = page as unknown as {
      on?: (event: string, listener: (...args: any[]) => void) => void;
    };
    if (typeof maybeEmitter?.on !== "function") return;

    maybeEmitter.on("console", (msg: { type?: () => string; text?: () => string }) => {
      try {
        const level = typeof msg.type === "function" ? msg.type() : "";
        if (level === "error") {
          const text = typeof msg.text === "function" ? msg.text() : String(msg);
          pushDiagnostic(handle, {
            type: "console_error",
            text: text.slice(0, 400),
            ts: Date.now(),
          });
        }
      } catch {
        // ignore listener errors
      }
    });

    maybeEmitter.on("pageerror", (err: unknown) => {
      const text = err instanceof Error ? err.message : String(err);
      pushDiagnostic(handle, {
        type: "pageerror",
        text: text.slice(0, 400),
        ts: Date.now(),
      });
    });

    maybeEmitter.on("response", (res: { status?: () => number; url?: () => string }) => {
      try {
        const status = typeof res.status === "function" ? res.status() : 200;
        if (status >= 400) {
          const url = typeof res.url === "function" ? res.url() : "";
          pushDiagnostic(handle, {
            type: "http_error",
            text: `HTTP ${status} ${url}`.slice(0, 400),
            ts: Date.now(),
          });
        }
      } catch {
        // ignore listener errors
      }
    });

    maybeEmitter.on("close", () => {
      const idx = handle.pages.indexOf(page);
      if (idx !== -1) {
        handle.pages.splice(idx, 1);
        if (handle.pages.length > 0) {
          handle.activePageIndex = Math.min(handle.activePageIndex, handle.pages.length - 1);
          handle.page = handle.pages[handle.activePageIndex]!;
        }
      }
    });
  }

  async open(id: string, requestGuard?: BrowserRequestGuard): Promise<BrowserSessionHandle> {
    await this.sweepIdle();
    const existing = this.sessions.get(id);
    if (existing) {
      if (requestGuard && !existing.requestGuardInstalled) {
        await this.installRequestGuard(existing.context, requestGuard);
        existing.requestGuardInstalled = true;
      }
      existing.lastUsedAt = Date.now();
      return existing;
    }

    if (this.sessions.size >= this.maxSessions) {
      // 驱逐最久未用
      let oldestId: string | null = null;
      let oldest = Infinity;
      for (const [sid, s] of this.sessions) {
        if (s.lastUsedAt < oldest) {
          oldest = s.lastUsedAt;
          oldestId = sid;
        }
      }
      if (oldestId) await this.close(oldestId);
    }

    let browser: Browser | null = null;
    let proxy: BrowserProxyHandle | null = null;
    try {
      proxy = this.proxyFactory ? await this.proxyFactory() : null;
      browser = await this.launchBrowser(proxy?.proxyUrl);
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        serviceWorkers: "block",
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      });
      if (requestGuard) {
        await this.installRequestGuard(context, requestGuard);
      }
      const wsContext = context as unknown as {
        routeWebSocket?: (pattern: string, handler: (socket: { close: () => unknown }) => unknown) => Promise<void>;
      };
      if (typeof wsContext.routeWebSocket === "function") {
        await wsContext.routeWebSocket("**/*", (socket) => socket.close());
      }
      const page = await context.newPage();
      const now = Date.now();
      const handle: BrowserSessionHandle = {
        id,
        browser,
        context,
        page,
        pages: [page],
        activePageIndex: 0,
        lastUrl: "",
        createdAt: now,
        lastUsedAt: now,
        requestGuardInstalled: Boolean(requestGuard),
        proxy,
        consoleErrors: [],
        snapshot: null,
      };
      this.attachPageListeners(handle, page);

      const ctxEmitter = context as unknown as {
        on?: (event: string, listener: (p: Page) => void) => void;
      };
      if (typeof ctxEmitter?.on === "function") {
        ctxEmitter.on("page", (newPage: Page) => {
          if (!handle.pages.includes(newPage)) {
            handle.pages.push(newPage);
            this.attachPageListeners(handle, newPage);
          }
        });
      }

      this.sessions.set(id, handle);
      return handle;
    } catch (error) {
      if (browser) await browser.close().catch(() => undefined);
      if (proxy) await proxy.stop().catch(() => undefined);
      throw error;
    }
  }

  async newTab(handle: BrowserSessionHandle): Promise<number> {
    const page = await handle.context.newPage();
    if (!handle.pages.includes(page)) {
      handle.pages.push(page);
      this.attachPageListeners(handle, page);
    }
    handle.activePageIndex = handle.pages.indexOf(page);
    handle.page = page;
    handle.snapshot = null;
    handle.lastUsedAt = Date.now();
    return handle.activePageIndex;
  }

  switchTab(handle: BrowserSessionHandle, tabIndex: number): boolean {
    if (!Number.isInteger(tabIndex) || tabIndex < 0 || tabIndex >= handle.pages.length) {
      return false;
    }
    handle.activePageIndex = tabIndex;
    handle.page = handle.pages[tabIndex]!;
    handle.snapshot = null;
    handle.lastUsedAt = Date.now();
    const url = typeof handle.page.url === "function" ? handle.page.url() : "";
    if (url) handle.lastUrl = url;
    return true;
  }

  async closeTab(handle: BrowserSessionHandle, tabIndex?: number): Promise<boolean> {
    const idx = tabIndex ?? handle.activePageIndex;
    if (!Number.isInteger(idx) || idx < 0 || idx >= handle.pages.length) {
      return false;
    }
    if (handle.pages.length <= 1) {
      // 保留至少一个页面或由 close session 关闭
      return false;
    }
    const target = handle.pages[idx]!;
    handle.pages.splice(idx, 1);
    if (typeof target.close === "function") {
      await target.close().catch(() => undefined);
    }
    handle.activePageIndex = Math.min(idx, handle.pages.length - 1);
    handle.page = handle.pages[handle.activePageIndex]!;
    handle.snapshot = null;
    handle.lastUsedAt = Date.now();
    return true;
  }

  private async installRequestGuard(
    context: BrowserContext,
    requestGuard: BrowserRequestGuard
  ): Promise<void> {
    await context.route("**/*", async (route) => {
      let allowed = false;
      try {
        allowed = await requestGuard(route.request().url());
      } catch {
        allowed = false;
      }
      if (allowed) await route.continue();
      else await route.abort("blockedbyclient");
    });
  }

  touch(id: string, lastUrl?: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    s.lastUsedAt = Date.now();
    if (lastUrl !== undefined) s.lastUrl = lastUrl;
  }

  async close(id: string): Promise<boolean> {
    const s = this.sessions.get(id);
    if (!s) return false;
    this.sessions.delete(id);
    await s.browser.close().catch(() => undefined);
    if (s.proxy) await s.proxy.stop().catch(() => undefined);
    return true;
  }

  async closeAll(): Promise<void> {
    const ids = Array.from(this.sessions.keys());
    for (const id of ids) {
      await this.close(id);
    }
  }

  size(): number {
    return this.sessions.size;
  }
}

/** 进程内默认池（browser_act 共用） */
let defaultPool: BrowserSessionPool | null = null;

export function getBrowserSessionPool(): BrowserSessionPool {
  if (!defaultPool) defaultPool = new BrowserSessionPool();
  return defaultPool;
}

/** 测试用：替换 / 清空默认池 */
export function resetBrowserSessionPool(pool?: BrowserSessionPool | null): void {
  if (defaultPool) {
    void defaultPool.closeAll();
  }
  defaultPool = pool === undefined ? null : pool;
}

export function normalizeSessionId(raw: unknown): string {
  const s = String(raw ?? "default").trim();
  if (!s) return "default";
  // 防止路径穿越式 id
  return s.replace(/[^\w.-]+/g, "_").slice(0, 64) || "default";
}
