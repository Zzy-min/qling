// ============================================================
// Qling Desktop — Renderer Event & RPC Adapter
// Decouples React UI completely from Electron IPC internals.
// ============================================================

import type { DesktopAttachment, DesktopEventFrame } from "@protocol";

export interface DesktopMeta {
  appVersion: string;
  electronVersion: string;
  chromeVersion: string;
  platform: string;
  arch: string;
  isWindows11Overlay: boolean;
}

export interface DesktopBridgeClient {
  rpc<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  onEvent(listener: (event: DesktopEventFrame) => void): () => void;
  onComposeText(listener: (payload: { text: string; autoSend?: boolean }) => void): () => void;
  onBrowserOpenTab?(listener: (payload: { url: string }) => void): () => void;
  /** Agent 驱动侧边栏网页时的可视截图（主进程 capturePage → 临时 PNG 路径）。 */
  captureBrowserPage?(webContentsId: number): Promise<{ path: string; bytes: number }>;
  pickDirectory(): Promise<string | null>;
  pickFiles(): Promise<DesktopAttachment[]>;
  resolveDroppedFiles?(files: File[]): Promise<DesktopAttachment[]>;
  /** 剪贴板贴图：落盘临时 PNG 并登记为可发送附件。 */
  saveClipboardImage?(dataUrl: string): Promise<DesktopAttachment>;
  saveFile(defaultName: string, content: string): Promise<{ saved: boolean; filePath?: string }>;
  revealInFolder(filePath: string): Promise<{ ok: boolean }>;
  openPath?(filePath: string): Promise<{ ok: boolean; error?: string }>;
  openExternal(url: string): Promise<{ ok: boolean }>;
  setThemeOverlay(theme: "dark" | "light"): Promise<{ ok: boolean; theme: "dark" | "light" }>;
  newWindow(): Promise<{ ok: boolean }>;
  openQuickAsk(): Promise<{ ok: boolean }>;
  sendQuickAskPrompt(text: string): Promise<{ ok: boolean }>;
  closeQuickAsk(): Promise<{ ok: boolean }>;
  getDesktopMeta(): Promise<DesktopMeta>;
}

declare global {
  interface Window {
    qlingDesktop?: DesktopBridgeClient;
  }
}

export function getDesktopClient(): DesktopBridgeClient {
  if (typeof window !== "undefined" && window.qlingDesktop) {
    return window.qlingDesktop;
  }
  throw new Error(
    "Qling Desktop 原生 IPC 桥接未就绪。请通过 Qling Desktop 桌面端（npm run desktop 或 qling desktop）启动。"
  );
}
