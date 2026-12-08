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
