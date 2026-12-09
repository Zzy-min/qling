// ============================================================
// Qling Desktop — SidebarBrowserBridge
// Host ↔ Renderer 双向控制桥：把 browser_act 的页面动作下发给侧边栏 <webview>，
// 让 Agent 直接驱动用户眼前那个已登录的可视浏览器；渲染进程缺失/超时即拒绝，
// 由 browser_act 自动降级回 Playwright。
// ============================================================

import type {
  DesktopBrowserCommandAction,
  DesktopBrowserCommandResult,
  DesktopPushEvent,
} from "./protocol.js";
import {
  SidebarBridgeUnavailableError,
  SidebarCommandError,
  type SidebarBrowserDriver,
} from "../tools/browser-act.js";

const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const MIN_COMMAND_TIMEOUT_MS = 5_000;
const MAX_COMMAND_TIMEOUT_MS = 120_000;
const MAX_PENDING_COMMANDS = 8;

export { SidebarBridgeUnavailableError, SidebarCommandError };
export type { SidebarBrowserDriver };

export interface SidebarBrowserRunOptions {
  sessionId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface PendingCommand {
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  signal?: AbortSignal;
}

function clampTimeout(raw: unknown): number {
  const value = Number(raw ?? DEFAULT_COMMAND_TIMEOUT_MS);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_COMMAND_TIMEOUT_MS;
  return Math.min(MAX_COMMAND_TIMEOUT_MS, Math.max(MIN_COMMAND_TIMEOUT_MS, Math.floor(value)));
}

export interface SidebarBrowserBridgeOptions {
  push: (event: DesktopPushEvent) => void;
  timeoutMs?: number;
}

export class SidebarBrowserBridge implements SidebarBrowserDriver {
  readonly kind = "sidebar" as const;
  private readonly pending = new Map<string, PendingCommand>();
  private attached = false;
  private sequence = 0;

  constructor(private readonly options: SidebarBrowserBridgeOptions) {}

  /** 渲染进程已就绪（bootstrap 完成）——可以下发动作。 */
  attach(): void {
    this.attached = true;
  }

  /** 渲染进程断开/窗口关闭：立即失败所有挂起动作，让工具回退 Playwright。 */
  detach(reason = "渲染进程已断开"): void {
    this.attached = false;
    this.rejectAll(new SidebarBridgeUnavailableError(reason));
  }

  isAvailable(): boolean {
    return this.attached && this.pending.size < MAX_PENDING_COMMANDS;
  }

  pendingCount(): number {
    return this.pending.size;
  }

  async run(
    action: string,
    params: Record<string, unknown>,
    options: SidebarBrowserRunOptions = {}
  ): Promise<Record<string, unknown>> {
    if (!this.attached) {
      throw new SidebarBridgeUnavailableError("侧边栏网页桥未连接");
    }
    if (this.pending.size >= MAX_PENDING_COMMANDS) {
      throw new SidebarBridgeUnavailableError("侧边栏网页桥繁忙，挂起命令过多");
    }
    if (options.signal?.aborted) {
      throw new SidebarBridgeUnavailableError("侧边栏命令已取消");
    }

    const requestId = `br-${Date.now().toString(36)}-${++this.sequence}`;
    const timeoutMs = clampTimeout(options.timeoutMs ?? this.options.timeoutMs);
    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(requestId);
        this.pending.delete(requestId);
        // Settling by timeout must also unhook the caller's abort listener, otherwise every timed-out
        // command leaves one closure attached to a long-lived signal (I-BB1).
        if (entry?.onAbort && entry.signal) entry.signal.removeEventListener("abort", entry.onAbort);
        reject(new SidebarBridgeUnavailableError(`侧边栏网页响应超时（${timeoutMs}ms）`));
      }, timeoutMs);
      const unrefable = timer as unknown as { unref?: () => void };
      if (typeof unrefable.unref === "function") unrefable.unref();

      const onAbort = options.signal
        ? () => {
            const entry = this.pending.get(requestId);
            if (!entry) return;
            this.pending.delete(requestId);
            clearTimeout(entry.timer);
            reject(new SidebarBridgeUnavailableError("侧边栏命令已取消"));
          }
        : undefined;
      if (onAbort && options.signal) options.signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(requestId, { resolve, reject, timer, onAbort, signal: options.signal });
    });

    this.options.push({
      type: "browser.command",
      requestId,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      action: action as DesktopBrowserCommandAction,
      params,
      timeoutMs,
      timestamp: Date.now(),
    });

    return promise;
  }

  /** Renderer → Host 回执。未知 requestId（已超时/已取消）直接忽略。 */
  handleResult(result: DesktopBrowserCommandResult): { delivered: boolean } {
    const requestId = String(result?.requestId ?? "");
    const entry = this.pending.get(requestId);
    if (!entry) return { delivered: false };
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    if (entry.onAbort && entry.signal) entry.signal.removeEventListener("abort", entry.onAbort);

    if (result.cancelled) {
      entry.reject(new SidebarBridgeUnavailableError(result.error || "渲染进程放弃了该动作"));
      return { delivered: true };
    }
    if (!result.ok) {
      entry.reject(new SidebarCommandError(result.error || "侧边栏网页执行失败"));
      return { delivered: true };
    }
    const payload = result.result && typeof result.result === "object" ? result.result : {};
    entry.resolve(payload);
    return { delivered: true };
  }

  private rejectAll(error: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      if (entry.onAbort && entry.signal) entry.signal.removeEventListener("abort", entry.onAbort);
      entry.reject(error);
    }
    this.pending.clear();
  }
}
