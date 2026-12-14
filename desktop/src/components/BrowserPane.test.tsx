import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserPane } from "./BrowserPane";

describe("BrowserPane", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders start page and performs direct search with selected engine", () => {
    const onOpenExternal = vi.fn();
    render(<BrowserPane onOpenExternal={onOpenExternal} isElectronRuntime={false} />);

    expect(screen.getByTestId("browser-start-page")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("browser-engine-pill-google"));
    const input = screen.getByTestId("browser-start-search-input");
    fireEvent.change(input, { target: { value: "qling agent architecture" } });
    fireEvent.submit(input.closest("form")!);

    expect(screen.getByTestId("browser-webview-fallback")).toBeInTheDocument();
    expect(
      screen.getByText("https://www.google.com/search?q=qling%20agent%20architecture")
    ).toBeInTheDocument();
  });

  it("navigates direct URLs via Omni-bar, bookmarks pages, and sends reference to chat", async () => {
    const onSendToChat = vi.fn();
    const onOpenExternal = vi.fn();
    const onToast = vi.fn();

    render(
      <BrowserPane
        onSendToChat={onSendToChat}
        onOpenExternal={onOpenExternal}
        onToast={onToast}
        isElectronRuntime={false}
      />
    );

    const omni = screen.getByTestId("browser-omni-input");
    fireEvent.change(omni, { target: { value: "docs.python.org/3/" } });
    fireEvent.submit(omni.closest("form")!);

    expect(screen.getByText("https://docs.python.org/3/")).toBeInTheDocument();

    // Bookmark toggle
    const bmBtn = screen.getByTestId("browser-bookmark-btn");
    fireEvent.click(bmBtn);
    expect(bmBtn.className).toContain("starred");

    // Send to chat
    fireEvent.click(screen.getByTestId("browser-send-to-chat"));
    expect(onSendToChat).toHaveBeenCalledWith(
      "参考网页：[docs.python.org](https://docs.python.org/3/)"
    );

    // Open external
    fireEvent.click(screen.getByTestId("browser-open-external-btn"));
    expect(onOpenExternal).toHaveBeenCalledWith("https://docs.python.org/3/");
  });

  it("supports multi-tab creation, switching, and pendingNavigation handoff", () => {
    const onOpenExternal = vi.fn();
    const { rerender } = render(
      <BrowserPane onOpenExternal={onOpenExternal} isElectronRuntime={false} />
    );

    expect(screen.getAllByRole("tab")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("browser-new-tab-btn"));
    expect(screen.getAllByRole("tab")).toHaveLength(2);

    rerender(
      <BrowserPane
        onOpenExternal={onOpenExternal}
        isElectronRuntime={false}
        pendingNavigation={{ id: 1, target: "https://github.com/openai/codex", newTab: true }}
      />
    );

    expect(screen.getAllByRole("tab")).toHaveLength(3);
    expect(screen.getByText("https://github.com/openai/codex")).toBeInTheDocument();
  });
});

describe("BrowserPane agent bridge", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it("shows the agent status bar and replies when a command cannot reach a webview", async () => {
    const onCommandResult = vi.fn();
    const command = { requestId: "br-test-1", action: "snapshot" as const, params: {} };

    render(
      <BrowserPane
        onOpenExternal={vi.fn()}
        isElectronRuntime={false}
        command={command}
        onCommandResult={onCommandResult}
        onCapturePage={async () => ({ path: "/tmp/shot.png", bytes: 1 })}
      />
    );

    // 非 Electron 运行时没有 webview：如实回执失败，且绝不静默成功
    await vi.waitFor(() => expect(onCommandResult).toHaveBeenCalled(), { timeout: 8000 });
    const [requestId, reply] = onCommandResult.mock.calls[0];
    expect(requestId).toBe("br-test-1");
    expect(reply.ok).toBe(false);
    expect(reply.error).toMatch(/尚未就绪/);
    expect(screen.getByTestId("browser-agent-bar")).toBeInTheDocument();
  });

  it("lets the human take over so later commands are cancelled instead of executed", async () => {
    const onCommandResult = vi.fn();
    const { rerender } = render(
      <BrowserPane
        onOpenExternal={vi.fn()}
        isElectronRuntime={false}
        command={{ requestId: "br-a", action: "tabs" as const, params: {} }}
        onCommandResult={onCommandResult}
      />
    );

    await vi.waitFor(() => expect(onCommandResult).toHaveBeenCalledTimes(1), { timeout: 8000 });
    fireEvent.click(screen.getByTestId("browser-agent-takeover"));
    expect(screen.getByTestId("browser-agent-handback")).toBeInTheDocument();

    rerender(
      <BrowserPane
        onOpenExternal={vi.fn()}
        isElectronRuntime={false}
        command={{ requestId: "br-b", action: "click" as const, params: { selector: "#x" } }}
        onCommandResult={onCommandResult}
      />
    );

    await vi.waitFor(() => expect(onCommandResult).toHaveBeenCalledTimes(2), { timeout: 8000 });
    const [, reply] = onCommandResult.mock.calls[1];
    expect(reply.cancelled).toBe(true);
    expect(reply.error).toMatch(/已接管/);

    // 交回 Agent 后状态条收起，等待下一次 Agent 动作重新点亮
    fireEvent.click(screen.getByTestId("browser-agent-handback"));
    expect(screen.queryByTestId("browser-agent-bar")).toBeNull();
  });

  it("keeps Electron webview initial src stable across did-navigate redirects", () => {
    const { container } = render(
      <BrowserPane
        onOpenExternal={vi.fn()}
        isElectronRuntime={true}
        pendingNavigation={{ id: 1, target: "https://example.com/start" }}
      />
    );
    const wv = container.querySelector("webview");
    expect(wv).toBeTruthy();
    expect(wv?.getAttribute("src")).toBe("https://example.com/start");

    act(() => {
      const ev = new Event("did-navigate") as Event & { url?: string };
      ev.url = "https://example.com/redirected";
      wv?.dispatchEvent(ev);
    });

    expect(screen.getByTestId("browser-omni-input")).toHaveValue("https://example.com/redirected");
    expect(wv?.getAttribute("src")).toBe("https://example.com/start");
  });
});
