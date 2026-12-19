// ============================================================
// 轻灵 - browser_fetch 工具 (v0.5 M3)
// 基于 Playwright 的文档抓取工具，支持 JS 渲染与分页摘要
// ============================================================

import { ToolResult } from "../types.js";
import type * as PlaywrightModule from "playwright";
import { appendGuardAudit, checkUrlFetchPolicy } from "../guard.js";
import { guardConfigFromEnv } from "../config.js";
import {
  startGuardedBrowserProxy,
  type BrowserProxyHandle,
} from "../guard/browser-proxy.js";
import { toolError } from "./error-utils.js";

export { browserFetchTool } from "./manifest.js";

export async function runBrowserFetch(args: {
  url: string;
  wait_for?: string;
}): Promise<ToolResult> {
  const rawUrl = String(args.url ?? "").trim();
  if (!rawUrl) {
    return toolError("BROWSER_FETCH_MISSING_URL", "url is required");
  }

  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    return toolError("BROWSER_FETCH_INVALID_URL", `invalid url: ${rawUrl}`);
  }

  // Phase 1.5: 与 url_fetch 共用网络 Guard（prefix / 私网 / network mode）
  const guard = guardConfigFromEnv();
  const decision = await checkUrlFetchPolicy(target, guard);
  if (!decision.allowed) {
    await appendGuardAudit(guard, {
      tool: "browser_fetch",
      action: "deny",
      category: decision.category,
      target: target.toString(),
      reason: decision.reason,
    });
    return toolError(
      "BROWSER_FETCH_GUARD_BLOCKED",
      decision.reason ?? "guard denied browser_fetch",
      { category: "network" }
    );
  }

  // `playwright` costs ~300ms to load and is only needed when a page is really rendered, so it is
  // imported on first use instead of on every CLI/host startup.
  const { chromium } = (await import("playwright")) as typeof PlaywrightModule;
  let proxy: BrowserProxyHandle | null = null;
  let browser: PlaywrightModule.Browser | null = null;

  try {
    proxy = await startGuardedBrowserProxy("browser_fetch");
    browser = await chromium.launch({
      headless: true,
      proxy: { server: proxy.proxyUrl, bypass: "<-loopback>" },
    });
    const context = await browser.newContext({
      serviceWorkers: "block",
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    });
    const page = await context.newPage();

    // Child targets have independent CDP sessions. This read-only extractor does
    // not need them; disable them instead of leaving an unguarded redirect path.
    await context.addInitScript(() => {
      for (const name of ["Worker", "SharedWorker"]) {
        Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false });
      }
      Object.defineProperty(window, "open", { value: () => null, writable: false, configurable: false });
    });
    context.on("page", (child) => { if (child !== page) void child.close().catch(() => undefined); });
    // Full URL policy is checked at every request/redirect. The proxy independently
    // pins the actual connection IP, closing the DNS check/connect TOCTOU gap.
    const protocol = await context.newCDPSession(page);
    await protocol.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    protocol.on("Fetch.requestPaused", (event) => {
      void (async () => {
        const allowedMethod = ["GET", "HEAD"].includes(event.request.method);
        const decision = allowedMethod ? await checkUrlFetchPolicy(new URL(event.request.url), guard) : { allowed: false };
        await protocol.send(decision.allowed ? "Fetch.continueRequest" : "Fetch.failRequest", {
          requestId: event.requestId,
          ...(!decision.allowed ? { errorReason: "BlockedByClient" } : {}),
        });
      })().catch(() => protocol.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" }).catch(() => undefined));
    });
    await context.route("**/*", async (route) => {
      try {
        const request = route.request();
        if (request.isNavigationRequest() && request.frame() !== page.mainFrame()) { await route.abort("blockedbyclient"); return; }
        if (!["GET", "HEAD"].includes(request.method())) { await route.abort("blockedbyclient"); return; }
        const decision = await checkUrlFetchPolicy(new URL(request.url()), guard);
        if (decision.allowed) await route.continue();
        else await route.abort("blockedbyclient");
      } catch { await route.abort("blockedbyclient").catch(() => undefined); }
    });
    await page.routeWebSocket("**/*", (socket) => socket.close());
    console.error(`🌐 正在打开浏览器访问: ${rawUrl}...`);
    await page.goto(rawUrl, { waitUntil: "domcontentloaded", timeout: 30000 });

    if (args.wait_for) {
      await page.waitForSelector(args.wait_for, { timeout: 10000 });
    } else {
      // 默认等待 2 秒确保某些动态脚本执行
      await page.waitForTimeout(2000);
    }

    // 提取核心文本
    const title = await page.title();
    const content = await page.evaluate(() => {
      // 移除干扰元素
      const junk = document.querySelectorAll("nav, footer, script, style, ads, .ads, #ads");
      junk.forEach(el => el.remove());
      return document.body.innerText;
    });

    const cleanedContent = content
      .replace(/\n\s*\n/g, "\n\n")
      .trim()
      .slice(0, 15000); // 截断以防超出 context

    await appendGuardAudit(guard, {
      tool: "browser_fetch",
      action: "allow",
      category: "network",
      target: rawUrl,
    });

    return {
      tool_call_id: "",
      output: `📄 【网页抓取结果】: ${title}\nURL: ${rawUrl}\n\n${cleanedContent}`,
      meta: { title, url: rawUrl }
    };
  } catch (err: any) {
    return {
      tool_call_id: "",
      output: `Error: Failed to fetch page via browser: ${err.message}`,
      is_error: true,
      error: { code: "BROWSER_FETCH_FAILED", message: err.message, category: "network" }
    };
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    if (proxy) await proxy.stop().catch(() => undefined);
  }
}
