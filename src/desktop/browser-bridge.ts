// ============================================================
// Qling Desktop — SidebarBrowserBridge
// Host ↔ Renderer 双向控制桥：把 browser_act 的页面动作下发给侧边栏 <webview>，
// 仅允许安全读取在下发后失联时降级到 Playwright。
// ============================================================

import { watchDeadline } from "../utils/deadline.js";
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

const REPLAYABLE = new Set(["status", "snapshot", "extract", "tabs", "screenshot", "wait_for"]);

interface PendingCommand {
  action: string;
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  dispose: () => void;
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

  detach(reason = "渲染进程已断开"): void {
    this.attached = false;
    for (const id of this.pending.keys()) this.disconnectCommand(id, reason);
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
      throw new SidebarCommandError("侧边栏命令已取消");
    }

    const requestId = `br-${Date.now().toString(36)}-${++this.sequence}`;
    const timeoutMs = clampTimeout(options.timeoutMs ?? this.options.timeoutMs);
    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const dispose = watchDeadline({ signal: options.signal, timeoutMs, unref: true }, why => {
        if (why === "abort") this.take(requestId)?.reject(new SidebarCommandError("侧边栏命令已取消"));
        else this.disconnectCommand(requestId, `侧边栏网页响应超时（${timeoutMs}ms）`);
      });
      this.pending.set(requestId, { action, resolve, reject, dispose });
    });

    try {
      this.options.push({
        type: "browser.command",
        requestId,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        action: action as DesktopBrowserCommandAction,
        params,
        timeoutMs,
        timestamp: Date.now(),
      });
    } catch (error) {
      this.disconnectCommand(requestId, error instanceof Error ? error.message : String(error));
    }

    return promise;
  }

  /** Renderer → Host 回执。未知 requestId（已超时/已取消）直接忽略。 */
  handleResult(result: DesktopBrowserCommandResult): { delivered: boolean } {
    const requestId = String(result?.requestId ?? "");
    const entry = this.take(requestId);
    if (!entry) return { delivered: false };

    if (result.cancelled) {
      entry.reject(new SidebarCommandError(result.error || "渲染进程放弃了该动作"));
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

  private take(id: string): PendingCommand | undefined {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    entry.dispose();
    return entry;
  }

  private disconnectCommand(id: string, reason: string): void {
    const entry = this.take(id);
    if (!entry) return;
    entry.reject(REPLAYABLE.has(entry.action)
      ? new SidebarBridgeUnavailableError(reason)
      : new SidebarCommandError(`${reason}；动作结果未知，已禁止自动重放`));
  }
}
