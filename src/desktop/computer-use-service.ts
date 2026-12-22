// ============================================================
// Qling Desktop — Real Computer Use Observation & Control Service
// Bridges DesktopSessionSupervisor JSON-RPC to the local CuaMcpDriver
// (cua-driver.exe) with validated PNG snapshots, frame deduplication,
// throttled streaming, live agent background telemetry ingestion,
// and Runtime-confirmed human takeover.
// ============================================================

import { createHash } from "node:crypto";
import type { ComputerUseDriver, DriverResult } from "../computer-use/controller.js";
import { CuaMcpDriver, resolveDefaultCuaDriverPath } from "../computer-use/driver.js";
import {
  registerComputerUseTelemetrySink,
  type ComputerUseActionTelemetry,
  type ComputerUseActiveExecution,
  type ComputerUseFrameTelemetry,
  type ComputerUseTelemetrySink,
} from "../computer-use/telemetry.js";
import type {
  DesktopComputerUseFrame,
  DesktopComputerUseStatus,
  DesktopComputerUseWindow,
  DesktopPushEvent,
} from "./protocol.js";

const MIN_STREAM_INTERVAL_MS = 800;
const MAX_STREAM_INTERVAL_MS = 5000;
const DEFAULT_STREAM_INTERVAL_MS = 1200;
const MAX_PNG_BYTES = 6 * 1024 * 1024;
const MAX_RECENT_ACTIONS = 30;
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export type DesktopComputerUseStatusWithLive = DesktopComputerUseStatus & {
  activeExecution?: ComputerUseActiveExecution;
};

export function resolveLocalDriverPath(env: NodeJS.ProcessEnv = process.env): string | null {
  return resolveDefaultCuaDriverPath(env);
}

function parseDriverPayload(result: DriverResult): Record<string, unknown> {
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent;
  }
  const text = result.content?.filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n") ?? "";
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** 驱动对一次请求返回了错误结果：与传输层异常不同，可以换一条新连接重试。 */
export class DriverRejectionError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "DriverRejectionError";
  }
}

/** 保留驱动返回的真实原因（消息或错误码），避免只报「驱动拒绝」而无从定位。 */
function describeDriverRejection(result: DriverResult): string {
  const payload = parseDriverPayload(result);
  const message = typeof payload.message === "string" ? payload.message.trim() : "";
  const code = typeof payload.code === "string" ? payload.code.trim() : "";
  const text = (result.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => String(part.text ?? "").trim())
    .filter(Boolean)
    .join(" ");
  const detail = message || text;
  if (detail && code) return `${detail}（${code}）`;
  return detail || code;
}

function decodeValidatedPng(b64: string): Buffer | null {
  if (!b64 || b64.length > 10 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
    return null;
  }
  const bytes = Buffer.from(b64, "base64");
  if (bytes.length > MAX_PNG_BYTES || bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_MAGIC)) {
    return null;
  }
  return bytes;
}

function normalizeWindowEntry(raw: unknown): DesktopComputerUseWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const pid = Number(r.pid);
  const windowId = Number(r.window_id ?? r.windowId ?? r.id);
  if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(windowId)) return null;
  const title = String(r.title ?? r.name ?? `Window #${windowId}`).trim() || `Window #${windowId}`;
  const appName = typeof r.app_name === "string"
    ? r.app_name
    : typeof r.process_name === "string"
      ? r.process_name
      : undefined;
  const width = Number(r.width ?? (r.bounds as Record<string, unknown> | undefined)?.width);
  const height = Number(r.height ?? (r.bounds as Record<string, unknown> | undefined)?.height);
  return {
    pid,
    windowId,
    title: title.slice(0, 160),
    ...(appName ? { appName: appName.slice(0, 80) } : {}),
    ...(Number.isFinite(width) && width > 0 ? { width: Math.round(width) } : {}),
    ...(Number.isFinite(height) && height > 0 ? { height: Math.round(height) } : {}),
  };
}

function summarizeActionLabel(action: ComputerUseActionTelemetry): string {
  const stepTag = action.batchIndex && action.batchTotal ? ` [${action.batchIndex}/${action.batchTotal}]` : "";
  if (action.action === "drag" && action.x !== undefined && action.y !== undefined && action.toX !== undefined && action.toY !== undefined) {
    return `后台拖拽 (${action.x},${action.y} → ${action.toX},${action.toY})${stepTag}`;
  }
  if (["click", "double_click", "right_click", "middle_click"].includes(action.action)) {
    const verb = action.action === "double_click" ? "双击" : action.action === "right_click" ? "右键" : "点击";
    if (action.elementLabel) return `后台${verb}「${action.elementLabel.slice(0, 24)}」${stepTag}`;
    if (action.x !== undefined && action.y !== undefined) return `后台${verb} (${action.x}, ${action.y})${stepTag}`;
    return `后台${verb}${stepTag}`;
  }
  if (action.action === "type" || action.action === "set_value") {
    return `后台输入${action.textPreview ? `「${action.textPreview}」` : ""}${stepTag}`;
  }
  if (action.action === "key") {
    return `后台按键 ${action.keys ?? ""}${stepTag}`;
  }
  if (action.action === "scroll") {
    return `后台滚动${stepTag}`;
  }
  if (action.action === "restore_window") {
    return `后台无焦点恢复窗口 #${action.windowId ?? ""}`;
  }
  if (action.action === "wait") {
    return `等待界面稳定${stepTag}`;
  }
  return `后台执行 ${action.action}${stepTag}`;
}

export interface DesktopComputerUseServiceOptions {
  driver?: ComputerUseDriver;
  driverPath?: string | null;
  onPushEvent: (event: DesktopPushEvent) => void;
  onTakeoverCancelActiveRun?: (sessionId?: string) => boolean;
  subscribeAgentTelemetry?: boolean;
}

export class DesktopComputerUseService {
  private readonly driver: ComputerUseDriver | null;
  private readonly driverPath: string | null;
  private readonly onPushEvent: (event: DesktopPushEvent) => void;
  private readonly onTakeoverCancelActiveRun?: (sessionId?: string) => boolean;

  private state: DesktopComputerUseStatusWithLive;
  private streamTimer: ReturnType<typeof setInterval> | null = null;
  private captureInFlight = false;
  private closed = false;
  private unsubscribeTelemetry: (() => void) | null = null;

  constructor(options: DesktopComputerUseServiceOptions) {
    this.onPushEvent = options.onPushEvent;
    this.onTakeoverCancelActiveRun = options.onTakeoverCancelActiveRun;
    this.driverPath = options.driverPath !== undefined ? options.driverPath : resolveLocalDriverPath();
    this.driver =
      options.driver ??
      (this.driverPath ? new CuaMcpDriver({ command: this.driverPath }) : null);

    this.state = {
      driverAvailable: Boolean(this.driver),
      driverPath: this.driverPath,
      mode: "idle",
      streaming: false,
      intervalMs: DEFAULT_STREAM_INTERVAL_MS,
      target: null,
      latestFrame: null,
      lastAction: null,
      lastError: this.driver
        ? null
        : "未检测到本地 Computer Use 驱动（请设置 QLING_COMPUTER_USE_DRIVER_PATH 指向本机 cua-driver.exe）",
      inputStoppedConfirmed: false,
      updatedAt: Date.now(),
      activeExecution: {
        active: false,
        deliveryMode: "background",
        currentAction: null,
        recentActions: [],
        updatedAt: Date.now(),
      },
    };

    if (options.subscribeAgentTelemetry) {
      this.attachAgentTelemetry();
    }
  }

  createTelemetrySink(sessionId?: string, getRunId?: () => string | undefined): ComputerUseTelemetrySink {
    return {
      onFrameCaptured: (frame) =>
        this.ingestAgentFrame({
          ...frame,
          sessionId: frame.sessionId ?? sessionId,
          runId: frame.runId ?? getRunId?.(),
        }),
      onActionEvent: (action) =>
        this.ingestAgentAction({
          ...action,
          sessionId: action.sessionId ?? sessionId,
          runId: action.runId ?? getRunId?.(),
        }),
    };
  }

  attachAgentTelemetry(): void {
    if (this.unsubscribeTelemetry || this.closed) return;
    this.unsubscribeTelemetry = registerComputerUseTelemetrySink(this.createTelemetrySink());
  }

  getStatus(options?: { includeFrameData?: boolean }): DesktopComputerUseStatusWithLive {
    const includeFrameData = options?.includeFrameData !== false;
    return {
      ...this.state,
      target: this.state.target ? { ...this.state.target } : null,
      latestFrame: this.state.latestFrame
        ? includeFrameData
          ? { ...this.state.latestFrame }
          : { ...this.state.latestFrame, dataUrl: "" }
        : null,
      activeExecution: this.state.activeExecution
        ? {
            ...this.state.activeExecution,
            currentAction: this.state.activeExecution.currentAction
              ? { ...this.state.activeExecution.currentAction }
              : null,
            recentActions: this.state.activeExecution.recentActions.map((a) => ({ ...a })),
          }
        : undefined,
    };
  }

  private emitStatus(): void {
    this.state.updatedAt = Date.now();
    this.onPushEvent({ type: "computerUse.status", state: this.getStatus({ includeFrameData: false }) });
  }

  private static isValidPngHeader(bytes: Buffer): boolean {
    return (
      bytes.length >= 24 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }

  ingestAgentFrame(telemetry: ComputerUseFrameTelemetry): void {
    if (this.closed) return;
    const hasValidBytes = Boolean(
      telemetry.pngBytes && DesktopComputerUseService.isValidPngHeader(telemetry.pngBytes),
    );
    const unchanged =
      this.state.latestFrame?.frameHash === telemetry.frameHash &&
      this.state.latestFrame?.windowId === telemetry.windowId;

    // Fast path: skip base64 decoding entirely for duplicate frames
    if (unchanged && this.state.latestFrame) {
      if (!hasValidBytes && !telemetry.pngBase64.startsWith("iVBORw0KGgo")) return;
      const width = telemetry.width > 0 ? telemetry.width : this.state.latestFrame.width;
      const height = telemetry.height > 0 ? telemetry.height : this.state.latestFrame.height;
      const target: DesktopComputerUseWindow = {
        pid: telemetry.pid,
        windowId: telemetry.windowId,
        title: telemetry.windowTitle || `Window #${telemetry.windowId}`,
        width,
        height,
      };
      this.state.target = target;
      this.state.lastError = null;
      this.state.inputStoppedConfirmed = false;
      if (this.state.mode !== "takeover") {
        this.state.mode = "streaming";
      }
      const prevExec = this.state.activeExecution;
      this.state.activeExecution = {
        active: true,
        sessionId: telemetry.sessionId ?? prevExec?.sessionId,
        runId: telemetry.runId ?? prevExec?.runId,
        deliveryMode: "background",
        currentAction: prevExec?.currentAction ?? null,
        recentActions: prevExec?.recentActions ?? [],
        startedAt: prevExec?.startedAt ?? telemetry.capturedAt,
        updatedAt: telemetry.capturedAt,
      };
      this.state.latestFrame = {
        ...this.state.latestFrame,
        capturedAt: telemetry.capturedAt,
      };
      this.state.updatedAt = Date.now();
      return;
    }

    const bytes = hasValidBytes ? telemetry.pngBytes! : decodeValidatedPng(telemetry.pngBase64);
    if (!bytes) return;

    const width = telemetry.width > 0 ? telemetry.width : bytes.readUInt32BE(16);
    const height = telemetry.height > 0 ? telemetry.height : bytes.readUInt32BE(20);
    const target: DesktopComputerUseWindow = {
      pid: telemetry.pid,
      windowId: telemetry.windowId,
      title: telemetry.windowTitle || `Window #${telemetry.windowId}`,
      width,
      height,
    };

    this.state.target = target;
    this.state.lastError = null;
    this.state.inputStoppedConfirmed = false;
    if (this.state.mode !== "takeover") {
      this.state.mode = "streaming";
    }

    const prevExec = this.state.activeExecution;
    this.state.activeExecution = {
      active: true,
      sessionId: telemetry.sessionId ?? prevExec?.sessionId,
      runId: telemetry.runId ?? prevExec?.runId,
      deliveryMode: "background",
      currentAction: prevExec?.currentAction ?? null,
      recentActions: prevExec?.recentActions ?? [],
      startedAt: prevExec?.startedAt ?? telemetry.capturedAt,
      updatedAt: telemetry.capturedAt,
    };

    const cleanB64 =
      !/\s/.test(telemetry.pngBase64) && telemetry.pngBase64.length % 4 === 0
        ? telemetry.pngBase64
        : bytes.toString("base64");

    const frame: DesktopComputerUseFrame = {
      snapshotId: telemetry.snapshotId,
      pid: telemetry.pid,
      windowId: telemetry.windowId,
      windowTitle: target.title,
      width,
      height,
      capturedAt: telemetry.capturedAt,
      frameHash: telemetry.frameHash,
      dataUrl: `data:image/png;base64,${cleanB64}`,
      elementCount: telemetry.elementCount,
      ...(telemetry.degraded ? { degraded: true } : {}),
    };

    this.state.latestFrame = frame;
    this.state.updatedAt = Date.now();
    this.onPushEvent({
      type: "computerUse.frame",
      frame,
      state: this.getStatus({ includeFrameData: false }),
    });
  }

  ingestAgentAction(action: ComputerUseActionTelemetry): void {
    if (this.closed) return;
    const prevExec = this.state.activeExecution ?? {
      active: true,
      deliveryMode: "background" as const,
      currentAction: null,
      recentActions: [],
      updatedAt: action.timestamp,
    };

    const nextRecent = prevExec.recentActions.slice();
    const existingIdx = nextRecent.findIndex((item) => item.id === action.id);
    if (existingIdx >= 0) {
      nextRecent[existingIdx] = { ...nextRecent[existingIdx], ...action };
    } else {
      nextRecent.push({ ...action });
    }
    const trimmedRecent =
      nextRecent.length > MAX_RECENT_ACTIONS
        ? nextRecent.slice(nextRecent.length - MAX_RECENT_ACTIONS)
        : nextRecent;

    this.state.activeExecution = {
      active: true,
      sessionId: action.sessionId ?? prevExec.sessionId,
      runId: action.runId ?? prevExec.runId,
      deliveryMode: "background",
      currentAction: { ...action },
      recentActions: trimmedRecent,
      startedAt: prevExec.startedAt ?? action.timestamp,
      updatedAt: action.timestamp,
    };

    if (action.pid && action.windowId && (!this.state.target || this.state.target.windowId !== action.windowId)) {
      this.state.target = {
        pid: action.pid,
        windowId: action.windowId,
        title: action.windowTitle || this.state.target?.title || `Window #${action.windowId}`,
        width: this.state.latestFrame?.width,
        height: this.state.latestFrame?.height,
      };
    }

    this.state.lastAction = summarizeActionLabel(action);
    this.state.inputStoppedConfirmed = false;
    if (this.state.mode !== "takeover") {
      this.state.mode = "streaming";
    }
    this.state.updatedAt = Date.now();

    const statusSnapshot = this.getStatus({ includeFrameData: false });
    // Emit dedicated computerUse.action push event (protocol.ts adds union member in Wave 2B)
    this.onPushEvent({
      type: "computerUse.action",
      action,
      state: statusSnapshot,
    } as unknown as DesktopPushEvent);
  }

  markRunFinished(sessionId?: string, runId?: string): void {
    if (this.closed) return;
    const exec = this.state.activeExecution;
    if (!exec || !exec.active) return;
    if (sessionId && exec.sessionId && exec.sessionId !== sessionId) return;
    if (runId && exec.runId && exec.runId !== runId) return;

    this.state.activeExecution = {
      ...exec,
      active: false,
      updatedAt: Date.now(),
    };
    if (!this.state.streaming && this.state.mode === "streaming") {
      this.state.mode = this.state.latestFrame ? "observing" : "idle";
    }
    this.emitStatus();
  }

  private ensureDriver(): ComputerUseDriver {
    if (this.closed) {
      throw new Error("Computer Use 服务已关闭");
    }
    if (!this.driver) {
      throw new Error("未配置本地 Computer Use 驱动（QLING_COMPUTER_USE_DRIVER_PATH 未就绪）");
    }
    return this.driver;
  }

  private async readDriverWindowList(driver: ComputerUseDriver): Promise<Record<string, unknown>> {
    await driver.connect();
    const result = await driver.call("list_windows", {});
    const data = parseDriverPayload(result);
    if (result.isError || data.ok === false) {
      throw new DriverRejectionError(describeDriverRejection(result));
    }
    return data;
  }

  async listWindows(): Promise<{ windows: DesktopComputerUseWindow[]; state: DesktopComputerUseStatusWithLive }> {
    const driver = this.ensureDriver();
    try {
      let data: Record<string, unknown> | null = null;
      let rejection = "";
      // 驱动拒绝多半来自已经失效的 MCP 会话：重建连接重试一次，仍然失败才向上报错。
      for (let attempt = 0; attempt < 2 && !data; attempt += 1) {
        if (attempt > 0) await driver.close().catch(() => {});
        try {
          data = await this.readDriverWindowList(driver);
        } catch (err) {
          if (!(err instanceof DriverRejectionError)) throw err;
          rejection = err.message || rejection;
        }
      }
      if (!data) {
        throw new Error(`驱动拒绝了 list_windows 请求：${rejection || "驱动未返回原因"}`);
      }
      const rawList = Array.isArray(data.windows) ? data.windows : [];
      const windows = rawList
        .map(normalizeWindowEntry)
        .filter((w): w is DesktopComputerUseWindow => Boolean(w))
        .slice(0, 80);
      this.state.lastAction = `枚举桌面窗口 (${windows.length} 个)`;
      this.state.lastError = null;
      if (this.state.mode === "error") {
        this.state.mode = this.state.streaming ? "streaming" : this.state.latestFrame ? "observing" : "idle";
      }
      this.emitStatus();
      return { windows, state: this.getStatus() };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.state.mode = "error";
      this.state.lastError = msg;
      this.emitStatus();
      throw err;
    }
  }

  async captureWindow(params: {
    pid: number;
    windowId: number;
    windowTitle?: string;
    appName?: string;
    fromStream?: boolean;
  }): Promise<{ frame: DesktopComputerUseFrame; state: DesktopComputerUseStatusWithLive; unchanged?: boolean }> {
    const driver = this.ensureDriver();
    const pid = Number(params.pid);
    const windowId = Number(params.windowId);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(windowId)) {
      throw new Error("无效的目标窗口 pid 或 windowId");
    }

    if (this.captureInFlight) {
      if (this.state.latestFrame) {
        return { frame: this.state.latestFrame, state: this.getStatus(), unchanged: true };
      }
      throw new Error("上一帧抓拍正在进行中，请稍候");
    }

    this.captureInFlight = true;
    try {
      await driver.connect();
      const result = await driver.call("get_window_state", {
        pid,
        window_id: windowId,
        max_elements: 120,
      });
      const data = parseDriverPayload(result);
      if (result.isError || data.ok === false) {
        const reason = typeof data.message === "string" ? data.message : "窗口画面抓拍失败";
        throw new Error(reason);
      }

      const encoded =
        result.content?.find((part) => part.type === "image")?.data ??
        (typeof data.screenshot_png_b64 === "string" ? data.screenshot_png_b64 : "");
      const bytes = decodeValidatedPng(encoded);
      if (!bytes) {
        throw new Error("驱动未返回有效的 PNG 截图数据");
      }

      const frameHash = createHash("sha256").update(bytes).digest("hex");
      const width = Number(data.width) > 0 ? Math.round(Number(data.width)) : bytes.readUInt32BE(16);
      const height = Number(data.height) > 0 ? Math.round(Number(data.height)) : bytes.readUInt32BE(20);
      const elementCount = Array.isArray(data.elements) ? data.elements.length : 0;
      const snapshotId =
        typeof data.snapshot_id === "string" && data.snapshot_id
          ? data.snapshot_id
          : `snap_${Date.now()}_${frameHash.slice(0, 8)}`;

      const target: DesktopComputerUseWindow = {
        pid,
        windowId,
        title: params.windowTitle || String(data.title ?? `Window #${windowId}`),
        ...(params.appName ? { appName: params.appName } : {}),
        width,
        height,
      };
      this.state.target = target;
      this.state.lastError = null;
      this.state.inputStoppedConfirmed = false;
      if (!params.fromStream) {
        this.state.mode = this.state.streaming ? "streaming" : "observing";
        this.state.lastAction = `抓拍窗口画面 (${width}×${height})`;
      }

      const unchanged =
        Boolean(params.fromStream) &&
        this.state.latestFrame?.frameHash === frameHash &&
        this.state.latestFrame?.windowId === windowId;

      if (unchanged && this.state.latestFrame) {
        this.state.latestFrame = {
          ...this.state.latestFrame,
          capturedAt: Date.now(),
        };
        this.state.updatedAt = Date.now();
        return { frame: this.state.latestFrame, state: this.getStatus(), unchanged: true };
      }

      const cleanEncoded =
        !/\s/.test(encoded) && encoded.length % 4 === 0 ? encoded : bytes.toString("base64");
      const frame: DesktopComputerUseFrame = {
        snapshotId,
        pid,
        windowId,
        windowTitle: target.title,
        width,
        height,
        capturedAt: Date.now(),
        frameHash,
        dataUrl: `data:image/png;base64,${cleanEncoded}`,
        elementCount,
        ...(data.degraded === true ? { degraded: true } : {}),
      };

      this.state.latestFrame = frame;
      this.state.updatedAt = Date.now();
      this.onPushEvent({
        type: "computerUse.frame",
        frame,
        state: this.getStatus({ includeFrameData: false }),
      });
      return { frame, state: this.getStatus(), unchanged: false };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.state.lastError = msg;
      if (!this.state.streaming) {
        this.state.mode = "error";
      }
      this.emitStatus();
      throw err;
    } finally {
      this.captureInFlight = false;
    }
  }

  async startStream(params: {
    pid: number;
    windowId: number;
    windowTitle?: string;
    appName?: string;
    intervalMs?: number;
  }): Promise<DesktopComputerUseStatusWithLive> {
    this.ensureDriver();
    this.stopTimerOnly();
    const intervalMs = Math.max(
      MIN_STREAM_INTERVAL_MS,
      Math.min(MAX_STREAM_INTERVAL_MS, Math.round(Number(params.intervalMs) || DEFAULT_STREAM_INTERVAL_MS))
    );
    this.state.intervalMs = intervalMs;
    this.state.streaming = true;
    this.state.mode = "streaming";
    this.state.inputStoppedConfirmed = false;
    this.state.lastAction = `启动实时画面流 (${intervalMs}ms 节流)`;
    this.state.lastError = null;
    this.emitStatus();

    // Capture an immediate first frame so the user gets instant real visual feedback. If it fails
    // (window vanished, driver error) no timer is installed, so the streaming flag must be reset or
    // the UI would report a live stream that is not capturing anything.
    try {
      await this.captureWindow({ ...params, fromStream: false });
    } catch (err) {
      this.state.streaming = false;
      this.state.mode = "paused";
      this.state.lastAction = "首帧采集失败，画面流未启动";
      this.emitStatus();
      throw err;
    }

    if (this.state.streaming && !this.closed) {
      this.streamTimer = setInterval(() => {
        if (!this.state.streaming || this.closed || this.captureInFlight || !this.state.target) return;
        const target = this.state.target;
        void this.captureWindow({
          pid: target.pid,
          windowId: target.windowId,
          windowTitle: target.title,
          appName: target.appName,
          fromStream: true,
        }).catch(() => {
          // Error already recorded in state & emitted via computerUse.status
        });
      }, intervalMs);
      this.streamTimer.unref?.();
    }
    return this.getStatus();
  }

  private stopTimerOnly(): void {
    if (this.streamTimer) {
      clearInterval(this.streamTimer);
      this.streamTimer = null;
    }
  }

  stopStream(): DesktopComputerUseStatusWithLive {
    this.stopTimerOnly();
    this.state.streaming = false;
    if (this.state.mode === "streaming" || this.state.mode === "paused") {
      this.state.mode = this.state.latestFrame ? "observing" : "idle";
    }
    this.state.lastAction = "已停止实时画面流";
    this.emitStatus();
    return this.getStatus();
  }

  pause(): DesktopComputerUseStatusWithLive {
    this.stopTimerOnly();
    this.state.streaming = false;
    this.state.mode = "paused";
    this.state.lastAction = "已暂停画面更新";
    this.emitStatus();
    return this.getStatus();
  }

  async resume(): Promise<DesktopComputerUseStatusWithLive> {
    if (!this.state.target) {
      throw new Error("当前没有选定的目标窗口，请先选择窗口");
    }
    return this.startStream({
      pid: this.state.target.pid,
      windowId: this.state.target.windowId,
      windowTitle: this.state.target.title,
      appName: this.state.target.appName,
      intervalMs: this.state.intervalMs,
    });
  }

  takeover(sessionId?: string): DesktopComputerUseStatusWithLive {
    this.stopTimerOnly();
    this.state.streaming = false;
    this.state.mode = "takeover";
    if (this.state.activeExecution) {
      this.state.activeExecution = {
        ...this.state.activeExecution,
        active: false,
        currentAction: null,
        updatedAt: Date.now(),
      };
    }
    // Cancellation only aborts our local wait; the remote driver may still be mid-input and cannot
    // confirm it stopped. Only claim input stopped when a run was genuinely canceled — otherwise the
    // UI would tell the user it is safe to take over while clicks/keystrokes may still land.
    const canceled = this.onTakeoverCancelActiveRun?.(sessionId);
    const inputStopped = Boolean(canceled);
    this.state.inputStoppedConfirmed = inputStopped;
    this.state.lastAction = inputStopped
      ? "用户已人工接管（Runtime 已确认停止自动输入）"
      : "用户已接管。无法确认自动输入已停止，请留意驱动是否仍在操作。";
    this.state.lastError = null;
    this.emitStatus();
    return this.getStatus();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribeTelemetry?.();
    this.unsubscribeTelemetry = null;
    this.stopTimerOnly();
    this.state.streaming = false;
    await this.driver?.close().catch(() => {});
  }
}
