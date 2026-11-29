import { describe, expect, it } from "vitest";
import {
  extractHostname,
  formatPageReferenceForChat,
  isSafeBrowserUrl,
  resolveOmniInput,
} from "./browser-utils";

describe("browser-utils", () => {
  it("validates only http/https URLs (and optional about:blank)", () => {
    expect(isSafeBrowserUrl("https://github.com/openai/codex")).toBe(true);
    expect(isSafeBrowserUrl("http://localhost:5179/")).toBe(true);
    expect(isSafeBrowserUrl("about:blank")).toBe(false);
    expect(isSafeBrowserUrl("about:blank", { allowAboutBlank: true })).toBe(true);
    expect(isSafeBrowserUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeBrowserUrl("file:///C:/Windows/System32")).toBe(false);
    expect(isSafeBrowserUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isSafeBrowserUrl("")).toBe(false);
  });

  it("classifies direct URLs, localhost, bare domains, and search queries", () => {
    expect(resolveOmniInput("https://docs.python.org/3/")).toEqual({
      url: "https://docs.python.org/3/",
      kind: "url",
    });

    expect(resolveOmniInput("localhost:3000/api")).toEqual({
      url: "http://localhost:3000/api",
      kind: "url",
    });

    expect(resolveOmniInput("github.com/openai/codex")).toEqual({
      url: "https://github.com/openai/codex",
      kind: "url",
    });

    expect(resolveOmniInput("Electron webview security", "bing")).toEqual({
      url: "https://www.bing.com/search?q=Electron%20webview%20security",
      kind: "search",
      query: "Electron webview security",
    });

    expect(resolveOmniInput("大模型 agent 架构", "baidu")).toEqual({
      url: "https://www.baidu.com/s?wd=%E5%A4%A7%E6%A8%A1%E5%9E%8B%20agent%20%E6%9E%B6%E6%9E%84",
      kind: "search",
      query: "大模型 agent 架构",
    });

    expect(resolveOmniInput("react hooks", "google")).toEqual({
      url: "https://www.google.com/search?q=react%20hooks",
      kind: "search",
      query: "react hooks",
    });

    expect(resolveOmniInput("privacy search", "duckduckgo")).toEqual({
      url: "https://duckduckgo.com/?q=privacy%20search",
      kind: "search",
      query: "privacy search",
    });
  });

  it("routes unsafe explicit schemes to search instead of direct navigation", () => {
    const res = resolveOmniInput("javascript:alert(1)", "bing");
    expect(res?.kind).toBe("search");
    expect(res?.url.startsWith("https://www.bing.com/search?q=")).toBe(true);

    const fileRes = resolveOmniInput("file:///C:/Users/test.txt", "google");
    expect(fileRes?.kind).toBe("search");
    expect(fileRes?.url.startsWith("https://www.google.com/search?q=")).toBe(true);
  });

  it("extracts clean hostnames and formats chat references", () => {
    expect(extractHostname("https://www.github.com/foo/bar")).toBe("github.com");
    expect(extractHostname("not-a-url")).toBe("");

    expect(
      formatPageReferenceForChat({
        title: "Electron [Security] Guide",
        url: "https://www.electronjs.org/docs/latest/tutorial/security",
      })
    ).toBe("参考网页：[Electron (Security) Guide](https://www.electronjs.org/docs/latest/tutorial/security)");

    expect(
      formatPageReferenceForChat({
        title: "MDN Docs",
        url: "https://developer.mozilla.org/",
        selection: "Line 1\nLine 2",
      })
    ).toBe("> 参考网页：[MDN Docs](https://developer.mozilla.org/)\n> 摘录：\n> Line 1\n> Line 2\n");

    expect(formatPageReferenceForChat({ title: "Bad", url: "javascript:void(0)" })).toBe("");
  });
});
