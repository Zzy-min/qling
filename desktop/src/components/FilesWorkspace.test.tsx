import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopBridgeClient } from "../lib/desktop-client";
import type { DesktopDocumentPreview } from "./DocumentPreviewCanvas";
import { FilesWorkspace } from "./FilesWorkspace";

function makePreview(overrides: Partial<DesktopDocumentPreview> = {}): DesktopDocumentPreview {
  return {
    relativePath: "src/index.ts",
    fullPath: "C:/ws/src/index.ts",
    fileName: "index.ts",
    extension: ".ts",
    format: "code",
    language: "typescript",
    size: 18,
    truncated: false,
    content: "export const a = 1;\n",
    ...overrides,
  };
}

function createClient(preview: DesktopDocumentPreview) {
  const rpc = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
    if (method === "workspace.tree") {
      return {
        workspaceDir: "C:/ws",
        entries: [{ name: "index.ts", relativePath: "src/index.ts", kind: "file", size: 18, sensitive: false }],
      };
    }
    if (method === "workspace.artifacts") return { artifacts: [] };
    if (method === "document.preview") return preview;
    if (method === "workspace.writeFile") {
      return { relativePath: preview.relativePath, fullPath: preview.fullPath, size: 20 };
    }
    throw new Error(`Unexpected RPC: ${method}`);
  });
  const client = {
    rpc,
    revealInFolder: vi.fn().mockResolvedValue({ ok: true }),
    saveFile: vi.fn().mockResolvedValue({ saved: true, filePath: "C:/ws/out.txt" }),
    openExternal: vi.fn().mockResolvedValue({ ok: true }),
  } as unknown as DesktopBridgeClient;
  return { client, rpc };
}

afterEach(() => cleanup());

describe("FilesWorkspace inline editing", () => {
  it("saves edited content through workspace.writeFile and refreshes the tree", async () => {
    const preview = makePreview();
    const { client, rpc } = createClient(preview);
    const onToast = vi.fn();
    const onRefreshGitDiff = vi.fn().mockResolvedValue(undefined);
    render(
      <FilesWorkspace
        client={client}
        workspaceDir="C:/ws"
        initialFilePath="src/index.ts"
        gitDiff={null}
        onRefreshGitDiff={onRefreshGitDiff}
        onToast={onToast}
      />
    );

    const openBtn = await screen.findByTestId("files-editor-open");
    fireEvent.click(openBtn);

    const textarea = (await screen.findByTestId("files-editor")) as HTMLTextAreaElement;
    expect(textarea.value).toBe("export const a = 1;\n");
    fireEvent.change(textarea, { target: { value: "export const a = 2;\n" } });
    fireEvent.click(screen.getByTestId("files-editor-save"));

    await waitFor(() => expect(rpc).toHaveBeenCalledWith("workspace.writeFile", {
      relativePath: "src/index.ts",
      content: "export const a = 2;\n",
    }));
    await waitFor(() => expect(onRefreshGitDiff).toHaveBeenCalled());
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining("已保存"));
    await waitFor(() => expect(screen.queryByTestId("files-editor")).toBeNull());
  });

  it("cancels an edit without writing", async () => {
    const { client, rpc } = createClient(makePreview());
    const onToast = vi.fn();
    render(
      <FilesWorkspace
        client={client}
        workspaceDir="C:/ws"
        initialFilePath="src/index.ts"
        gitDiff={null}
        onRefreshGitDiff={vi.fn().mockResolvedValue(undefined)}
        onToast={onToast}
      />
    );

    fireEvent.click(await screen.findByTestId("files-editor-open"));
    fireEvent.change(await screen.findByTestId("files-editor"), { target: { value: "dirty" } });
    fireEvent.click(screen.getByTestId("files-editor-cancel"));

    await waitFor(() => expect(screen.queryByTestId("files-editor")).toBeNull());
    expect(rpc).not.toHaveBeenCalledWith("workspace.writeFile", expect.anything());
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining("已放弃"), "warn");
  });

  it("offers no editor for binary previews", async () => {
    const preview = makePreview({ format: "binary", content: "二进制文件", truncated: true });
    const { client } = createClient(preview);
    render(
      <FilesWorkspace
        client={client}
        workspaceDir="C:/ws"
        initialFilePath="src/index.ts"
        gitDiff={null}
        onRefreshGitDiff={vi.fn().mockResolvedValue(undefined)}
        onToast={vi.fn()}
      />
    );

    await screen.findByText("src/index.ts");
    expect(screen.queryByTestId("files-editor-open")).toBeNull();
  });
});
