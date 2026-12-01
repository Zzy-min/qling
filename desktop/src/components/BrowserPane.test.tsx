import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
