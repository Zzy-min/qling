import React, { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopAttachment } from "@protocol";
import { Composer } from "./Composer";

afterEach(cleanup);

it("keeps the draft and attachment when the host refuses the send, then clears both on retry", async () => {
  const attachment: DesktopAttachment = { path: "notes.txt", name: "notes.txt", kind: "file", size: 12 };
  const send = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  function WorkbenchComposer() {
    const [draft, setDraft] = useState("测试任务");
    return (
      <Composer
        draft={draft}
        onDraftChange={setDraft}
        isRunning={false}
        model="deepseek-chat"
        provider="deepseek"
        mode="agent"
        presets={[]}
        sessionTokens={0}
        contextWindow={null}
        onSend={send}
        onCancel={async () => {}}
        onPickFiles={async () => [attachment]}
        onChangeMode={async () => {}}
        onChangeModel={async () => {}}
        onCompact={async () => {}}
      />
    );
  }

  render(<WorkbenchComposer />);
  fireEvent.click(screen.getByTestId("attach-file-btn"));
  await screen.findByText(attachment.name);

  const button = screen.getByRole("button", { name: "发送任务" });
  const input = screen.getByRole("textbox");
  fireEvent.click(button);
  await waitFor(() => expect(button).toBeEnabled());
  expect(send).toHaveBeenNthCalledWith(1, "测试任务", [attachment]);
  expect(input).toHaveValue("测试任务");
  expect(screen.getByText(attachment.name)).toBeInTheDocument();

  fireEvent.click(button);
  await waitFor(() => expect(input).toHaveValue(""));
  expect(send).toHaveBeenNthCalledWith(2, "测试任务", [attachment]);
  expect(screen.queryByText(attachment.name)).toBeNull();
});

it("switches execution modes via the 4-mode segmented control", () => {
  const onChangeMode = vi.fn(async () => {});
  render(
    <Composer
      draft=""
      onDraftChange={() => {}}
      isRunning={false}
      model="deepseek-chat"
      provider="deepseek"
      mode="agent"
      presets={[]}
      sessionTokens={0}
      contextWindow={null}
      onSend={async () => true}
      onCancel={async () => {}}
      onPickFiles={async () => []}
      onChangeMode={onChangeMode}
      onChangeModel={async () => {}}
      onCompact={async () => {}}
    />
  );

  expect(screen.getByTestId("mode-btn-agent")).toHaveAttribute("aria-checked", "true");
  fireEvent.click(screen.getByTestId("mode-btn-plan"));
  expect(onChangeMode).toHaveBeenCalledWith("plan");
});

it("applies mode-plan and mode-turbo classes on composer-box", () => {
  const { container, rerender } = render(
    <Composer
      draft=""
      onDraftChange={() => {}}
      isRunning={false}
      model="deepseek-chat"
      provider="deepseek"
      mode="plan"
      presets={[]}
      sessionTokens={0}
      contextWindow={null}
      onSend={async () => true}
      onCancel={async () => {}}
      onPickFiles={async () => []}
      onChangeMode={async () => {}}
      onChangeModel={async () => {}}
      onCompact={async () => {}}
    />
  );

  expect(container.querySelector(".composer-box.mode-plan")).toBeTruthy();

  rerender(
    <Composer
      draft=""
      onDraftChange={() => {}}
      isRunning={false}
      model="deepseek-chat"
      provider="deepseek"
      mode="turbo"
      presets={[]}
      sessionTokens={0}
      contextWindow={null}
      onSend={async () => true}
      onCancel={async () => {}}
      onPickFiles={async () => []}
      onChangeMode={async () => {}}
      onChangeModel={async () => {}}
      onCompact={async () => {}}
    />
  );

  expect(container.querySelector(".composer-box.mode-turbo")).toBeTruthy();
  expect(screen.getByTestId("mode-btn-turbo").className).toContain("active");
});

it("groups ready vs unconfigured models and invokes onPause when running", () => {
  const onPause = vi.fn(async () => {});
  const { container } = render(
    <Composer
      draft=""
      onDraftChange={() => {}}
      isRunning
      model="deepseek-chat"
      provider="deepseek"
      mode="agent"
      presets={[
        {
          id: "unconfigured",
          displayName: "OpenAI",
          provider: "openai",
          endpoint: "https://api.openai.com/v1",
          model: "gpt-4.1",
          requiresApiKey: true,
          models: ["gpt-4.1"],
          available: false,
        },
        {
          id: "ready",
          displayName: "DeepSeek",
          provider: "deepseek",
          endpoint: "https://api.deepseek.com",
          model: "deepseek-chat",
          requiresApiKey: true,
          models: ["deepseek-chat"],
          available: true,
        },
      ]}
      sessionTokens={0}
      contextWindow={null}
      onSend={async () => true}
      onPause={onPause}
      onCancel={async () => {}}
      onPickFiles={async () => []}
      onChangeMode={async () => {}}
      onChangeModel={async () => {}}
      onCompact={async () => {}}
    />
  );

  const groups = Array.from(container.querySelectorAll("#model-select optgroup, [data-testid='model-select'] optgroup"));
  expect(groups).toHaveLength(2);
  expect(groups[0]?.getAttribute("label")).toContain("可用模型");
  expect(groups[0]?.textContent).toContain("● DeepSeek");
  expect(groups[1]?.getAttribute("label")).toContain("未配置");

  fireEvent.click(screen.getByTestId("chat-pause-btn"));
  expect(onPause).toHaveBeenCalledTimes(1);
});

it("filters model dropdown by visibleModels while always retaining active model", () => {
  const { container } = render(
    <Composer
      draft=""
      onDraftChange={() => {}}
      isRunning={false}
      model="deepseek-chat"
      provider="deepseek"
      mode="agent"
      presets={[
        {
          id: "deepseek",
          displayName: "DeepSeek",
          provider: "deepseek",
          endpoint: "https://api.deepseek.com",
          model: "deepseek-chat",
          requiresApiKey: true,
          models: ["deepseek-chat", "deepseek-reasoner"],
          available: true,
        },
        {
          id: "openai",
          displayName: "OpenAI",
          provider: "openai",
          endpoint: "https://api.openai.com/v1",
          model: "gpt-4.1",
          requiresApiKey: true,
          models: ["gpt-4.1", "o3"],
          available: false,
        },
      ]}
      visibleModels={["openai::o3"]}
      sessionTokens={0}
      contextWindow={null}
      onSend={async () => true}
      onCancel={async () => {}}
      onPickFiles={async () => []}
      onChangeMode={async () => {}}
      onChangeModel={async () => {}}
      onCompact={async () => {}}
    />
  );

  const opts = Array.from(container.querySelectorAll("[data-testid='model-select'] option")).map(
    (o) => o.textContent
  );
  expect(opts.some((t) => t?.includes("deepseek-chat"))).toBe(true);
  expect(opts.some((t) => t?.includes("o3"))).toBe(true);
  expect(opts.some((t) => t?.includes("gpt-4.1"))).toBe(false);
  expect(opts.some((t) => t?.includes("deepseek-reasoner"))).toBe(false);
});
