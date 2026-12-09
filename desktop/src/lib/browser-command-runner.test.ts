import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  runBrowserCommand,
  type BrowserCommandHost,
  type CommandWebview,
} from "./browser-command-runner";
import { snapshotScript, pageActionScript } from "@browser-page";

// jsdom 不做布局：给可交互元素一个非零几何盒，并补齐 scroll API
beforeEach(() => {
  Element.prototype.getBoundingClientRect = function () {
    return { x: 0, y: 0, top: 0, left: 0, width: 120, height: 24, right: 120, bottom: 24, toJSON: () => ({}) } as DOMRect;
  };
  Element.prototype.scrollIntoView = vi.fn();
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
  window.scrollBy = vi.fn() as unknown as typeof window.scrollBy;
});

/** 用一个真实 DOM 文档模拟 webview：executeJavaScript 直接在 jsdom 里求值。 */
function makeWebview(overrides: Partial<CommandWebview> = {}): CommandWebview {
  const element = {
    src: "https://example.com/",
    getURL: () => "https://example.com/",
    getTitle: () => "Example Domain",
    getWebContentsId: () => 42,
    executeJavaScript: async <T,>(code: string) =>
      new Function(`return (${code});`)() as T,
    addEventListener: () => {},
    removeEventListener: () => {},
    ...overrides,
  };
  return element as unknown as CommandWebview;
}

function makeHost(webview: CommandWebview | null): BrowserCommandHost & {
  activity: Array<{ state: string; label?: string }>;
  navCalls: string[];
} {
  const activity: Array<{ state: string; label?: string }> = [];
  const navCalls: string[] = [];
  return {
    activity,
    navCalls,
    getActiveWebview: () => webview,
    navigateActive: (raw) => {
      navCalls.push(raw);
      return raw;
    },
    openTab: (url) => {
      navCalls.push(`new:${url}`);
      return "tab-2";
    },
    selectTabByIndex: () => true,
    closeTabByIndex: () => true,
    listTabs: () => [{ url: "https://example.com/", title: "Example Domain" }],
    activeIndex: () => 0,
    setAgentActivity: (state, label) => activity.push({ state, label }),
  };
}

describe("browser command runner", () => {
  it("returns isomorphic snapshot refs from the real page script", async () => {
    document.body.innerHTML = `
      <h1>Docs</h1>
      <a href="/next" aria-label="Next page">Next</a>
      <input placeholder="Search" value="" />
      <button id="save">Save</button>
      <button style="display:none">Hidden</button>
    `;

    const host = makeHost(makeWebview());
    const outcome = await runBrowserCommand("snapshot", { max_elements: 20 }, host, {
      capturePage: async () => ({ path: "/tmp/shot.png", bytes: 10 }),
    });

    expect(outcome.ok).toBe(true);
    const elements = (outcome.result?.elements ?? []) as Array<{ ref: string; role: string; name: string }>;
    expect(elements.length).toBeGreaterThanOrEqual(3);
    expect(elements[0]).toMatchObject({ ref: "e1" });
    expect(elements.map((el) => el.role)).toContain("link");
    expect(elements.map((el) => el.name)).not.toContain("Hidden");
    // 页面里确实打上了 ref 属性，供后续 click/type 定位
    expect(document.querySelector('[data-qling-ref="e1"]')).not.toBeNull();
    expect(host.activity.some((entry) => entry.state === "acting")).toBe(true);
  });

  it("clicks by data-qling-ref selector and reports page metadata", async () => {
    document.body.innerHTML = `<button id="go">Go</button>`;
    let clicked = 0;
    (document.getElementById("go") as HTMLButtonElement).addEventListener("click", () => {
      clicked += 1;
    });
    const snapshot = new Function(`return (${snapshotScript(10)});`)() as { elements: unknown[] };
    expect(snapshot.elements.length).toBe(1);

    const host = makeHost(makeWebview());
    const outcome = await runBrowserCommand(
      "click",
      { selector: '[data-qling-ref="e1"]' },
      host,
      { capturePage: async () => ({ path: "", bytes: 0 }), loadTimeoutMs: 50 }
    );

    expect(outcome.ok).toBe(true);
    expect(clicked).toBe(1);
    expect(outcome.result?.url).toBe("https://example.com/");
  });

  it("types text into the targeted field through the shared page action script", async () => {
    document.body.innerHTML = `<input id="title" placeholder="Title" />`;
    new Function(`return (${snapshotScript(10)});`)();

    const host = makeHost(makeWebview());
    const outcome = await runBrowserCommand(
      "type",
      { selector: '[data-qling-ref="e1"]', text: "Qling" },
      host,
      { capturePage: async () => ({ path: "", bytes: 0 }), loadTimeoutMs: 50 }
    );

    expect(outcome.ok).toBe(true);
    expect((document.getElementById("title") as HTMLInputElement).value).toBe("Qling");
  });

  it("reports page failures instead of pretending success", async () => {
    document.body.innerHTML = ``;
    const host = makeHost(makeWebview());
    const outcome = await runBrowserCommand(
      "click",
      { selector: "#does-not-exist" },
      host,
      { capturePage: async () => ({ path: "", bytes: 0 }), loadTimeoutMs: 50 }
    );

    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/element not found/);
  });

  it("navigates, then reports tabs and status from the pane state", async () => {
    const webview = makeWebview({
      addEventListener: ((event: string, handler: () => void) => {
        if (event === "did-stop-loading") setTimeout(handler, 0);
      }) as CommandWebview["addEventListener"],
      removeEventListener: (() => {}) as CommandWebview["removeEventListener"],
    });
    const host = makeHost(webview);
    const goto = await runBrowserCommand("goto", { url: "https://example.com/docs" }, host, {
      capturePage: async () => ({ path: "", bytes: 0 }),
      loadTimeoutMs: 100,
    });
    expect(goto.ok).toBe(true);
    expect(host.navCalls).toEqual(["https://example.com/docs"]);

    const tabs = await runBrowserCommand("tabs", {}, host, {
      capturePage: async () => ({ path: "", bytes: 0 }),
    });
    expect(tabs.ok).toBe(true);
    expect((tabs.result?.tabs as unknown[]).length).toBe(1);
    expect(tabs.result?.activeIndex).toBe(0);
  });

  it("captures screenshots through the main-process channel without base64", async () => {
    const capturePage = vi.fn(async () => ({ path: "/tmp/qling-shot.png", bytes: 1234 }));
    const host = makeHost(makeWebview());
    const outcome = await runBrowserCommand("screenshot", {}, host, { capturePage });

    expect(outcome.ok).toBe(true);
    expect(capturePage).toHaveBeenCalledWith(42);
    expect(outcome.result?.tempPath).toBe("/tmp/qling-shot.png");
    expect(JSON.stringify(outcome.result)).not.toMatch(/base64/);
  });

  it("scroll and extract share the page script semantics", async () => {
    document.body.innerHTML = `<div id="doc">Hello Qling</div>`;
    const host = makeHost(makeWebview());

    const extract = await runBrowserCommand("extract", { selector: "#doc" }, host, {
      capturePage: async () => ({ path: "", bytes: 0 }),
      loadTimeoutMs: 50,
    });
    expect(extract.ok).toBe(true);
    expect(String(extract.result?.text)).toContain("Hello Qling");

    const scroll = await runBrowserCommand("scroll", { direction: "bottom", amount: 100 }, host, {
      capturePage: async () => ({ path: "", bytes: 0 }),
      loadTimeoutMs: 50,
    });
    expect(scroll.ok).toBe(true);
    // 页面动作脚本可独立执行（与 Playwright evaluate 同源）
    expect(typeof pageActionScript("scroll", { direction: "down" })).toBe("string");
  });
});
