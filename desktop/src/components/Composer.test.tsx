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

  fireEvent.click(screen.getByTestId("model-selector-trigger"));
  const groups = Array.from(container.querySelectorAll(".model-picker-group-head"));
  expect(groups).toHaveLength(2);
  expect(groups[0]?.textContent).toContain("DeepSeek");
  expect(groups[1]?.textContent).toContain("未配凭证");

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

  fireEvent.click(screen.getByTestId("model-selector-trigger"));
  const opts = Array.from(container.querySelectorAll(".model-picker-row")).map((o) => o.textContent);
  expect(opts.some((t) => t?.includes("deepseek-chat"))).toBe(true);
  expect(opts.some((t) => t?.includes("o3"))).toBe(true);
  expect(opts.some((t) => t?.includes("gpt-4.1"))).toBe(false);
  expect(opts.some((t) => t?.includes("deepseek-reasoner"))).toBe(false);
});

it("pastes a clipboard image straight into attachments via the main-process channel", async () => {
  const attachment: DesktopAttachment = {
    path: "C:/tmp/clipboard-1.png",
    name: "clipboard-1.png",
    kind: "image",
    size: 1024,
    previewDataUrl: "data:image/png;base64,AAAA",
  };
  const onPasteImage = vi.fn().mockResolvedValue(attachment);
  function Harness() {
    const [draft, setDraft] = useState("");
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
        onSend={async () => true}
        onCancel={async () => {}}
        onPickFiles={async () => []}
        onChangeMode={async () => {}}
        onChangeModel={async () => {}}
        onCompact={async () => {}}
        onPasteImage={onPasteImage}
      />
    );
  }

  render(<Harness />);
  const input = screen.getByTestId("chat-composer-input");
  const file = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
  fireEvent.paste(input, {
    clipboardData: {
      items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
    },
  });

  await waitFor(() => expect(onPasteImage).toHaveBeenCalledTimes(1));
  expect(String(onPasteImage.mock.calls[0][0])).toMatch(/^data:image\/png;base64,/);
  await screen.findByText("clipboard-1.png");
});

it("shows @ and / popovers and inserts the picked reference or command", async () => {
  function Harness() {
    const [draft, setDraft] = useState("");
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
        onSend={async () => true}
        onCancel={async () => {}}
        onPickFiles={async () => []}
        onChangeMode={async () => {}}
        onChangeModel={async () => {}}
        onCompact={async () => {}}
        mentionCandidates={[
          { id: "doc", label: "当前文档 · report.md", insert: "@report.md" },
          { id: "file:src/a.ts", label: "src/a.ts", insert: "@src/a.ts" },
        ]}
        slashCommands={[{ id: "plan", label: "/plan" }, { id: "compact", label: "/compact" }]}
      />
    );
  }

  render(<Harness />);
  const input = screen.getByTestId("chat-composer-input");

  fireEvent.change(input, { target: { value: "看看 @" } });
  const mention = await screen.findByTestId("composer-popover-mention");
  expect(mention).toBeInTheDocument();
  fireEvent.mouseDown(screen.getByTestId("composer-popover-item-doc"));
  await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe("看看 @report.md "));

  fireEvent.change(input, { target: { value: "/" } });
  await screen.findByTestId("composer-popover-slash");
  fireEvent.mouseDown(screen.getByTestId("composer-popover-item-compact"));
  await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe("/compact "));
});

it("recalls sent prompts with ArrowUp / ArrowDown", async () => {
  function Harness() {
    const [draft, setDraft] = useState("");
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
        onSend={async () => true}
        onCancel={async () => {}}
        onPickFiles={async () => []}
        onChangeMode={async () => {}}
        onChangeModel={async () => {}}
        onCompact={async () => {}}
      />
    );
  }

  render(<Harness />);
  const input = screen.getByTestId("chat-composer-input") as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "第一条任务" } });
  fireEvent.click(screen.getByRole("button", { name: "发送任务" }));
  await waitFor(() => expect(input.value).toBe(""));

  fireEvent.keyDown(input, { key: "ArrowUp" });
  await waitFor(() => expect(input.value).toBe("第一条任务"));
  fireEvent.keyDown(input, { key: "ArrowDown" });
  await waitFor(() => expect(input.value).toBe(""));
});

it("opens searchable ModelPickerPopover grouped by provider with capability badges and blocks unconfigured rows", async () => {
  const onChangeModel = vi.fn(async () => {});
  render(
    <Composer
      draft=""
      onDraftChange={() => {}}
      isRunning={false}
      model="deepseek-flash"
      provider="deepseek"
      mode="agent"
      presets={[
        {
          id: "deepseek",
          displayName: "DeepSeek",
          provider: "deepseek",
          endpoint: "https://api.deepseek.com",
          model: "deepseek-flash",
          requiresApiKey: true,
          available: true,
          models: ["deepseek-flash", "deepseek-r1"],
          modelEntries: [
            { id: "deepseek-flash", contextWindow: 128000, tools: true, vision: false, reasoning: true, tier: "fast" },
            { id: "deepseek-r1", contextWindow: 128000, tools: true, vision: false, reasoning: true, tier: "reasoning" },
          ],
        },
        {
          id: "anthropic",
          displayName: "Anthropic",
          provider: "anthropic",
          endpoint: "https://api.anthropic.com",
          model: "claude-sonnet-4",
          requiresApiKey: true,
          available: false,
          models: ["claude-sonnet-4"],
          modelEntries: [
            { id: "claude-sonnet-4", contextWindow: 200000, tools: true, vision: true, reasoning: true, tier: "balanced" },
          ],
        },
      ]}
      sessionTokens={0}
      contextWindow={128000}
      onSend={async () => true}
      onCancel={async () => {}}
      onPickFiles={async () => []}
      onChangeMode={async () => {}}
      onChangeModel={onChangeModel}
      onCompact={async () => {}}
    />,
  );

  fireEvent.click(screen.getByTestId("model-selector-trigger"));
  expect(screen.getByTestId("model-selector-popover")).toBeInTheDocument();
  expect(screen.getByTestId("model-option-anthropic::claude-sonnet-4")).toBeDisabled();

  fireEvent.change(screen.getByTestId("model-selector-search"), { target: { value: "r1" } });
  expect(screen.queryByTestId("model-option-anthropic::claude-sonnet-4")).toBeNull();
  fireEvent.click(screen.getByTestId("model-option-deepseek::deepseek-r1"));
  expect(onChangeModel).toHaveBeenCalledWith({
    provider: "deepseek",
    endpoint: "https://api.deepseek.com",
    model: "deepseek-r1",
  });
});
