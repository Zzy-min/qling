import { randomUUID, createHash } from "node:crypto";
import { execFile } from "node:child_process";
import type { ToolProgressMeta, ToolResult } from "../types.js";
import { ContentAddressedArtifactStore } from "../harness/artifact-store.js";
import {
  computerActionSchema,
  isBlockedComputerKey,
  normalizeComputerKeys,
  OBSERVATION_ACTIONS,
  type ComputerAction,
  type ComputerBatchStep,
} from "./schema.js";
import {
  emitComputerUseActionTelemetry,
  emitComputerUseFrameTelemetry,
  parseOwnerIdentity,
  type ComputerUseBbox,
  type ComputerUseTelemetrySink,
} from "./telemetry.js";
import {
  computeAxTreeDiff,
  formatCompactAxDiff,
  projectCompactAxTree,
  type AxElementSummary,
} from "./ax-projection.js";
import { MAX_BATCH_ACT_STEPS, type BatchActStep } from "./batch-act.js";
import { KillSwitchController } from "../guard/kill-switch.js";
import { getRuntimeRootsFromEnv } from "../runtime-paths.js";
export {
  createAuditEvidenceBundle,
  validateOoxmlIntegrity,
  verifyAuditEvidenceBundle,
  type AuditEvidenceManifest,
  type OoxmlValidationResult,
} from "./audit-bundle.js";

export interface DriverResult {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
}
export interface ComputerUseDriver {
  readonly generation?: number;
  connect(): Promise<void>;
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<DriverResult>;
  close(): Promise<void>;
}
interface Snapshot {
  id: string;
  pid: number;
  window: string | number;
  windowTitle?: string;
  nativeId?: string;
  driverGeneration?: number;
  frameHash?: string;
  windowGeometry?: string;
  layoutLeaseHash?: string;
  elements: Set<number>;
  elementBboxes: Map<number, ComputerUseBbox>;
  elementLabels: Map<number, string>;
  width?: number;
  height?: number;
}
class Refusal extends Error {
  constructor(readonly code: string, readonly driverMessage?: string) { super(code); }
}

function reply(
  action: string,
  ok: boolean,
  verdict: string,
  extra: Record<string, unknown> = {},
  inputDispatchAttempted = false,
  progress?: ToolProgressMeta,
): ToolResult {
  return {
    tool_call_id: "",
    is_error: !ok,
    output: JSON.stringify({ ok, action, verdict, ...extra }),
    meta: {
      computerUse: { inputDispatchAttempted },
      ...(progress ? { progress } : {}),
    },
    ...(!ok ? { error: { code: String(extra.code ?? "COMPUTER_USE_ERROR"), message: verdict, retriable: false } } : {}),
  };
}

function payload(result: DriverResult): Record<string, unknown> {
  if (result.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
  const text = result.content?.filter(p => p.type === "text").map(p => p.text ?? "").join("\n") ?? "";
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function extractDriverMessage(result: DriverResult, data: Record<string, unknown>): string | undefined {
  const raw =
    typeof data.message === "string"
      ? data.message
      : typeof data.error === "string"
        ? data.error
        : result.content?.filter(p => p.type === "text").map(p => p.text ?? "").join(" ").trim();
  if (!raw) return undefined;
  return raw.slice(0, 500);
}

function normalizeBbox(raw: unknown): ComputerUseBbox | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const x = Number(r.x ?? r.left);
  const y = Number(r.y ?? r.top);
  const width = Number(r.width ?? r.w ?? (typeof r.right === "number" && typeof r.left === "number" ? r.right - r.left : NaN));
  const height = Number(r.height ?? r.h ?? (typeof r.bottom === "number" && typeof r.top === "number" ? r.bottom - r.top : NaN));
  if ([x, y, width, height].every(n => Number.isFinite(n) && n >= 0 && n <= 100_000)) {
    return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
  }
  return undefined;
}

function decodeValidatedPng(b64: string): Buffer | null {
  if (b64.length > 12 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return null;
  const bytes = Buffer.from(b64, "base64");
  if (bytes.length > 8 * 1024 * 1024 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return null;
  }
  return bytes;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) return Promise.reject(new Refusal("COMPUTER_USE_CANCELED"));
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Refusal("COMPUTER_USE_CANCELED")); return; }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Refusal("COMPUTER_USE_CANCELED"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function sanitizeTextPreview(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  const trimmed = raw.replace(/\s+/g, " ").trim();
  if (!trimmed) return undefined;
  if (/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|ghp_[A-Za-z0-9]{10,})\b/.test(trimmed)) {
    return "[REDACTED]";
  }
  return trimmed.length > 36 ? `${trimmed.slice(0, 36)}…` : trimmed;
}

async function restoreWindowsWindowNoActivate(windowId: number, signal?: AbortSignal): Promise<boolean> {
  if (process.platform !== "win32") return false;
  if (!Number.isSafeInteger(windowId) || windowId < 1) return false;
  // SW_SHOWNOACTIVATE = 4: restores/shows window without activating or stealing foreground focus/cursor
  const psScript = [
    "$sig = '[DllImport(\"user32.dll\")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);';",
    "$u32 = Add-Type -MemberDefinition $sig -Name 'QlingWin32Restore' -Namespace 'Win32' -PassThru;",
    `$ok = $u32::ShowWindowAsync([IntPtr]${windowId}, 4);`,
    "if ($ok) { Write-Output 'OK' } else { Write-Output 'NOOP' }",
  ].join(" ");
  return new Promise<boolean>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Refusal("COMPUTER_USE_CANCELED"));
      return;
    }
    const child = execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
      { timeout: 5_000, windowsHide: true },
      (err) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(!err);
      },
    );
    const onAbort = () => {
      try { child.kill(); } catch { /* ignore */ }
      reject(new Refusal("COMPUTER_USE_CANCELED"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface CapturePayloadSummary {
  snapshot_id: string;
  pid: number;
  window_id: number;
  data: Record<string, unknown>;
  progress: ToolProgressMeta;
  screenshotDataUrl?: string;
}

/** Owns one Agent's desktop state; no shared mutable target and no automatic input replay. */
export class ComputerUseController {
  private snapshot: Snapshot | null = null;
  private owner = "";
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  private duplicateHash = "";
  private duplicateStreak = 0;
  private prevUiaHash = "";
  private prevWindowListHash = "";
  private prevAxElements: AxElementSummary[] | null = null;
  /** True once the in-flight batch dispatched at least one input step; read on its failure path. */
  private batchDispatchedAny = false;
  private readonly artifacts: ContentAddressedArtifactStore;

  constructor(private readonly options: {
    enabled: boolean;
    driver: ComputerUseDriver;
    stateDir: string;
    identity?: () => string;
    telemetry?: ComputerUseTelemetrySink;
    restoreWindowImpl?: (windowId: number, signal?: AbortSignal) => Promise<boolean>;
  }) {
    this.artifacts = new ContentAddressedArtifactStore(options.stateDir);
  }

  execute(raw: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const owner = this.options.identity?.() ?? "local";
    const next = this.queue.then(() => this.executeOne(raw, owner, signal));
    this.queue = next.catch(() => undefined);
    return next;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.snapshot = null;
    this.duplicateHash = "";
    this.duplicateStreak = 0;
    this.prevUiaHash = "";
    this.prevWindowListHash = "";
    this.prevAxElements = null;
    await this.options.driver.close();
  }

  private async callObservationWithReconnect(
    toolName: "list_windows" | "get_window_state",
    driverArgs: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<{ result: DriverResult; data: Record<string, unknown> }> {
    const first = await this.options.driver.call(toolName, driverArgs, signal);
    const firstData = payload(first);
    if (!first.isError && firstData.ok !== false) {
      return { result: first, data: firstData };
    }
    if (this.closed || signal?.aborted) {
      return { result: first, data: firstData };
    }
    this.snapshot = null;
    await this.options.driver.close().catch(() => undefined);
    if (this.closed) throw new Refusal("COMPUTER_USE_CLOSED");
    if (signal?.aborted) throw new Refusal("COMPUTER_USE_CANCELED");
    await this.options.driver.connect();
    if (this.closed) throw new Refusal("COMPUTER_USE_CLOSED");
    if (signal?.aborted) throw new Refusal("COMPUTER_USE_CANCELED");
    const retry = await this.options.driver.call(toolName, driverArgs, signal);
    return { result: retry, data: payload(retry) };
  }

  private async verifyCoordinatePreflight(
    approved: Snapshot,
    signal?: AbortSignal
  ): Promise<string> {
    const layoutBefore = await this.windowLayoutState(approved.pid, Number(approved.window), signal);
    if (this.closed) throw new Refusal("COMPUTER_USE_CLOSED");
    if (signal?.aborted) throw new Refusal("COMPUTER_USE_CANCELED");
    if (!layoutBefore || layoutBefore.geometry !== approved.windowGeometry) throw new Refusal("STALE_OBSERVATION");
    if (approved.layoutLeaseHash && layoutBefore.leaseHash !== approved.layoutLeaseHash) {
      this.snapshot = null;
      throw new Refusal("GUI_FRAME_STALE", "Window layout lease changed since capture; call capture again.");
    }
    const frame = await this.options.driver.call("get_window_state", {
      pid: approved.pid, window_id: approved.window, max_elements: 1,
    }, signal);
    if (this.closed) throw new Refusal("COMPUTER_USE_CLOSED");
    if (signal?.aborted) throw new Refusal("COMPUTER_USE_CANCELED");
    const layoutAfter = await this.windowLayoutState(approved.pid, Number(approved.window), signal);
    if (this.closed) throw new Refusal("COMPUTER_USE_CLOSED");
    if (signal?.aborted) throw new Refusal("COMPUTER_USE_CANCELED");
    const data = payload(frame);
    const encoded = frame.content?.find(part => part.type === "image")?.data ?? data.screenshot_png_b64;
    const bytes = typeof encoded === "string" ? decodeValidatedPng(encoded) : undefined;
    if (
      !layoutAfter || layoutAfter.geometry !== approved.windowGeometry ||
      frame.isError || data.ok === false || data.pid !== approved.pid ||
      String(data.window_id) !== String(approved.window) ||
      approved.driverGeneration !== this.options.driver.generation ||
      typeof data.snapshot_id !== "string" || !data.snapshot_id ||
      !bytes || createHash("sha256").update(bytes).digest("hex") !== approved.frameHash
    ) {
      throw new Refusal("STALE_OBSERVATION");
    }
    if (approved.layoutLeaseHash && layoutAfter.leaseHash !== approved.layoutLeaseHash) {
      this.snapshot = null;
      throw new Refusal("GUI_FRAME_STALE", "Window layout lease changed since capture; call capture again.");
    }
    return data.snapshot_id;
  }

  private async tryAutoCapture(
    pid: number,
    windowId: number,
    args: ComputerAction,
    owner: string,
    signal?: AbortSignal
  ): Promise<Record<string, unknown> | undefined> {
    const settleMs = args.settle_ms ?? 150;
    if (settleMs > 0) {
      await abortableDelay(settleMs, signal);
    }
    if (this.closed || signal?.aborted) return undefined;
    try {
      const captured = await this.captureInternal(
        {
          action: "capture",
          pid,
          window_id: windowId,
          ...(args.max_elements !== undefined ? { max_elements: args.max_elements } : {}),
          ...(args.include_elements !== undefined ? { include_elements: args.include_elements } : {}),
          ...(args.element_filter !== undefined ? { element_filter: args.element_filter } : {}),
        },
        owner,
        signal,
      );
      return {
        snapshot_id: captured.snapshot_id,
        pid: captured.pid,
        window_id: captured.window_id,
        ...captured.data,
      };
    } catch {
      return undefined;
    }
  }

  private async executeOne(raw: Record<string, unknown>, owner: string, signal?: AbortSignal): Promise<ToolResult> {
    const action = typeof raw.action === "string" ? raw.action : "invalid";
    if (!this.options.enabled) return reply(action, false, "blocked", { code: "COMPUTER_USE_DISABLED" });
    if (this.closed) return reply(action, false, "blocked", { code: "COMPUTER_USE_CLOSED" });
    if (owner !== this.owner) {
      this.owner = owner;
      this.snapshot = null;
      this.duplicateHash = "";
      this.duplicateStreak = 0;
      this.prevUiaHash = "";
      this.prevWindowListHash = "";
    }
    const parsed = computerActionSchema.safeParse(raw);
    if (!parsed.success) return reply(action, false, "blocked", { code: "INVALID_COMPUTER_ACTION" });
    const args = parsed.data;
    const input = !OBSERVATION_ACTIONS.has(action) && action !== "restore_window";
    if (args.delivery_mode === "foreground") return reply(action, false, "blocked", { code: "FOREGROUND_DISABLED" });
    if (action === "key" && isBlockedComputerKey(normalizeComputerKeys(args.keys ?? ""))) {
      return reply(action, false, "blocked", { code: "KEY_BLOCKED" });
    }
    const ownerMeta = parseOwnerIdentity(owner);
    let dispatched = false;
    try {
      if (signal?.aborted) throw new Refusal("COMPUTER_USE_CANCELED");
      if (action === "wait") {
        // Waiting for UI changes invalidates the observation used to target input.
        this.snapshot = null;
        const waitedMs = args.duration_ms ?? 500;
        const actionId = randomUUID();
        const t0 = Date.now();
        emitComputerUseActionTelemetry(
          { id: actionId, ...ownerMeta, action: "wait", phase: "start", status: "running", deliveryMode: "background", timestamp: t0 },
          this.options.telemetry,
        );
        await abortableDelay(waitedMs, signal);
        emitComputerUseActionTelemetry(
          { id: actionId, ...ownerMeta, action: "wait", phase: "end", status: "succeeded", deliveryMode: "background", durationMs: Date.now() - t0, verdict: "observed", timestamp: Date.now() },
          this.options.telemetry,
        );
        return reply(
          "wait",
          true,
          "observed",
          { waited_ms: waitedMs, next: "capture" },
          false,
          { domain: "computer_use", actionKind: "observe", stateChanged: false, entityKey: `wait:${waitedMs}` },
        );
      }
      if (action === "restore_window") {
        return await this.restoreWindow(args, owner, signal);
      }
      if (action === "capture") this.snapshot = null;
      if (action === "batch") {
        // A batch can dispatch several input steps before it fails. Its dispatch state therefore has
        // to travel on the failure path too: a throw from executeBatch would otherwise leave the
        // caller's `dispatched` false and report `inputDispatchAttempted:false` for GUI side effects
        // that really happened, letting recovery replay a partially applied batch.
        try {
          return await this.executeBatch(args, owner, signal);
        } catch (error) {
          dispatched = this.batchDispatchedAny;
          throw error;
        } finally {
          this.batchDispatchedAny = false;
        }
      }
      const snapshotBefore = this.snapshot;
      const target = input ? this.inputArguments(args) : {};
      await this.options.driver.connect();
      if (this.closed) { await this.options.driver.close(); throw new Refusal("COMPUTER_USE_CLOSED"); }
      if (signal?.aborted) throw new Refusal("COMPUTER_USE_CANCELED");
      if (input && this.snapshot?.driverGeneration !== this.options.driver.generation) {
        this.snapshot = null;
        throw new Refusal("CAPTURE_REQUIRED");
      }
      if (action === "list_windows") {
        const { result, data } = await this.callObservationWithReconnect("list_windows", {}, signal);
        if (result.isError || data.ok === false) throw new Refusal("DRIVER_REJECTED", extractDriverMessage(result, data));
        const windows = Array.isArray(data.windows) ? data.windows.slice(0, 100) : [];
        const canonicalWindows = windows
          .map((w: any) => `${w?.pid ?? ""}:${w?.window_id ?? ""}:${String(w?.title ?? "")}:${w?.is_on_screen ?? ""}:${w?.minimized ?? ""}:${JSON.stringify(w?.bounds ?? null)}`)
          .sort()
          .join("\n");
        const windowListHash = createHash("sha256").update(canonicalWindows).digest("hex");
        const windowListChanged = windowListHash !== this.prevWindowListHash;
        this.prevWindowListHash = windowListHash;
        return reply(
          action,
          true,
          "observed",
          { data: { windows, trust: "untrusted_desktop_data" } },
          false,
          {
            domain: "computer_use",
            actionKind: "observe",
            stateFingerprint: `winlist:${windowListHash}`,
            stateChanged: windowListChanged,
            entityKey: "list_windows",
          },
        );
      }
      if (action === "capture") return await this.capture(args, owner, signal);
      if (action === "verify_value") {
        if (!args.pid || args.window_id === undefined || !args.label || args.value === undefined ||
            !Number.isSafeInteger(Number(args.window_id))) throw new Refusal("VERIFICATION_TARGET_REQUIRED");
        this.snapshot = null;
        const observed = await this.options.driver.call("get_window_state", {
          pid: args.pid, window_id: Number(args.window_id), max_elements: 200,
        }, signal);
        if (this.closed) throw new Refusal("COMPUTER_USE_CLOSED");
        if (signal?.aborted) throw new Refusal("COMPUTER_USE_CANCELED");
        const data = payload(observed);
        const matches = !observed.isError && data.ok !== false && data.pid === args.pid &&
          String(data.window_id) === String(args.window_id) && data.elements_complete === true &&
          data.degraded !== true && Array.isArray(data.elements)
          ? data.elements.filter(element => element?.label === args.label &&
              (args.role === undefined || element.role === args.role)) : [];
        const actual = matches.length === 1 ? matches[0].value : undefined;
        const verifyEntityKey = `verify_value:${args.pid}:${args.window_id}:${args.label}`;
        if (typeof actual !== "string") {
          return reply(
            action,
            false,
            "unknown",
            { code: "VERIFICATION_EVIDENCE_INSUFFICIENT", next: "capture" },
            false,
            { domain: "computer_use", actionKind: "verify", verificationVerdict: "blocked", stateChanged: false, entityKey: verifyEntityKey },
          );
        }
        return actual === args.value
          ? reply(
              action,
              true,
              "satisfied",
              {},
              false,
              { domain: "computer_use", actionKind: "verify", verificationVerdict: "pass", stateChanged: false, entityKey: verifyEntityKey },
            )
          : reply(
              action,
              false,
              "unsatisfied",
              { code: "VERIFICATION_VALUE_MISMATCH", next: "capture" },
              false,
              { domain: "computer_use", actionKind: "verify", verificationVerdict: "fail", stateChanged: false, entityKey: verifyEntityKey },
            );
      }

      const targetPid = snapshotBefore?.pid ?? Number(target.pid);
      const targetWindow = Number(snapshotBefore?.window ?? target.window_id);
      const targetTitle = snapshotBefore?.windowTitle;

      if (typeof target.x === "number" || typeof target.from_x === "number") {
        const approved = this.snapshot!;
        this.snapshot = null;
        const freshNativeId = await this.verifyCoordinatePreflight(approved, signal);
        if (action !== "drag") target.snapshot_id = freshNativeId;
      }

      const tool = action === "type"
        ? "type_text"
        : action === "key"
          ? (Array.isArray(target.keys) && target.keys.length > 1 ? "hotkey" : "press_key")
          : ["right_click", "middle_click"].includes(action)
            ? "click"
            : action;

      const elemBbox = args.element !== undefined ? snapshotBefore?.elementBboxes.get(args.element) : undefined;
      const elemLabel = args.element !== undefined ? snapshotBefore?.elementLabels.get(args.element) : undefined;
      const actionX = typeof target.x === "number"
        ? target.x
        : typeof target.from_x === "number"
          ? target.from_x
          : elemBbox
            ? Math.round(elemBbox.x + elemBbox.width / 2)
            : undefined;
      const actionY = typeof target.y === "number"
        ? target.y
        : typeof target.from_y === "number"
          ? target.from_y
          : elemBbox
            ? Math.round(elemBbox.y + elemBbox.height / 2)
            : undefined;
      const actionId = randomUUID();
      const startedAt = Date.now();
      emitComputerUseActionTelemetry(
        {
          id: actionId,
          ...ownerMeta,
          action,
          phase: "start",
          status: "running",
          deliveryMode: "background",
          pid: targetPid,
          windowId: targetWindow,
          windowTitle: targetTitle,
          ...(actionX !== undefined ? { x: actionX } : {}),
          ...(actionY !== undefined ? { y: actionY } : {}),
          ...(typeof target.to_x === "number" ? { toX: target.to_x } : {}),
          ...(typeof target.to_y === "number" ? { toY: target.to_y } : {}),
          ...(args.element !== undefined ? { elementIndex: args.element } : {}),
          ...(elemLabel ? { elementLabel: elemLabel } : {}),
          ...(elemBbox ? { elementBbox: elemBbox } : {}),
          ...(args.keys ? { keys: args.keys } : {}),
          ...(sanitizeTextPreview(args.text ?? args.value) ? { textPreview: sanitizeTextPreview(args.text ?? args.value) } : {}),
          timestamp: startedAt,
        },
        this.options.telemetry,
      );

      this.snapshot = null; // Consume before sending: ambiguous outcomes must not reuse it.
      dispatched = true;
      const result = await this.options.driver.call(tool, target, signal);
      const data = payload(result);
      const durationMs = Date.now() - startedAt;

      if ([data.verdict, data.code, data.reason_code].includes("unknown_outcome")) {
        emitComputerUseActionTelemetry(
          { id: actionId, ...ownerMeta, action, phase: "end", status: "failed", deliveryMode: "background", pid: targetPid, windowId: targetWindow, windowTitle: targetTitle, verdict: "unknown_outcome", errorCode: "DRIVER_OUTCOME_UNKNOWN", durationMs, timestamp: Date.now() },
          this.options.telemetry,
        );
        return reply(action, false, "unknown_outcome", { code: "DRIVER_OUTCOME_UNKNOWN", next: "capture" }, dispatched);
      }
      if (!result.isError && Object.keys(data).length === 0 &&
          !result.content?.some(part => part.type === "text" && part.text?.trim())) {
        emitComputerUseActionTelemetry(
          { id: actionId, ...ownerMeta, action, phase: "end", status: "failed", deliveryMode: "background", pid: targetPid, windowId: targetWindow, windowTitle: targetTitle, verdict: "unknown_outcome", errorCode: "DRIVER_ACK_MISSING", durationMs, timestamp: Date.now() },
          this.options.telemetry,
        );
        return reply(action, false, "unknown_outcome", { code: "DRIVER_ACK_MISSING", next: "capture" }, dispatched);
      }
      const unavailable = data.code === "background_unavailable" || data.reason_code === "background_unavailable" || data.verdict === "background_unavailable";
      const ok = !result.isError && data.ok !== false && !unavailable;
      const verdict = unavailable ? "background_unavailable" : !ok ? "error" : data.verdict === "confirmed" || data.verified === true ? "confirmed" : "unverifiable";

      emitComputerUseActionTelemetry(
        {
          id: actionId,
          ...ownerMeta,
          action,
          phase: "end",
          status: ok ? "succeeded" : "failed",
          deliveryMode: "background",
          pid: targetPid,
          windowId: targetWindow,
          windowTitle: targetTitle,
          ...(actionX !== undefined ? { x: actionX } : {}),
          ...(actionY !== undefined ? { y: actionY } : {}),
          ...(typeof target.to_x === "number" ? { toX: target.to_x } : {}),
          ...(typeof target.to_y === "number" ? { toY: target.to_y } : {}),
          ...(args.element !== undefined ? { elementIndex: args.element } : {}),
          ...(elemLabel ? { elementLabel: elemLabel } : {}),
          ...(elemBbox ? { elementBbox: elemBbox } : {}),
          ...(args.keys ? { keys: args.keys } : {}),
          ...(sanitizeTextPreview(args.text ?? args.value) ? { textPreview: sanitizeTextPreview(args.text ?? args.value) } : {}),
          verdict,
          ...(!ok ? { errorCode: unavailable ? "BACKGROUND_UNAVAILABLE" : String(data.code ?? "COMPUTER_USE_ERROR") } : {}),
          durationMs,
          timestamp: Date.now(),
        },
        this.options.telemetry,
      );

      // grok-build pattern: preserve sanitized error message and error screenshot artifact for model self-correction
      const extra: Record<string, unknown> = {
        next: "capture",
        ...(unavailable ? { code: "BACKGROUND_UNAVAILABLE" } : data.code === "CAPABILITY_UNSUPPORTED" ? { code: "CAPABILITY_UNSUPPORTED" } : {}),
      };
      if (!ok) {
        const msg = extractDriverMessage(result, data);
        if (msg) extra.driver_message = msg;
        const errImg = result.content?.find(p => p.type === "image")?.data;
        if (errImg) {
          const pngBytes = decodeValidatedPng(errImg);
          if (pngBytes) {
            extra.error_screenshot = await this.artifacts.put(pngBytes, "image/png");
          }
        }
      } else if (args.auto_capture === true && Number.isSafeInteger(targetPid) && Number.isSafeInteger(targetWindow) && targetWindow > 0) {
        const postCapture = await this.tryAutoCapture(targetPid, targetWindow, args, owner, signal);
        if (postCapture) {
          extra.post_capture = postCapture;
          extra.next = "use_post_capture_snapshot_id";
        }
      }

      return reply(action, ok, verdict, extra, dispatched, {
        domain: "computer_use",
        actionKind: "mutate",
        ...(ok && (verdict === "confirmed" || Boolean((extra.post_capture as Record<string, unknown> | undefined)?.screen_changed))
          ? { stateChanged: true }
          : !ok
            ? { stateChanged: false }
            : {}),
        entityKey: `${action}:${String(target.pid ?? "")}:${String(target.window_id ?? "")}`,
      });
    } catch (error) {
      if (error instanceof Refusal) {
        const hint =
          error.code === "STALE_SNAPSHOT"
            ? "Always pass the exact snapshot_id returned by your most recent computer_use capture (or post_capture) call for every input action."
            : error.code === "CAPTURE_REQUIRED"
              ? "Call computer_use(action='capture', pid, window_id) first (or use auto_capture:true on input actions) to get a fresh one-use snapshot_id."
              : error.code === "STALE_OBSERVATION" || error.code === "GUI_FRAME_STALE"
                ? "Window layout or frame changed since capture; call computer_use(action='capture') again to refresh snapshot_id and layout lease."
                : undefined;
        return reply(action, false, "blocked", {
          code: error.code,
          ...(hint ? { hint } : {}),
          ...(error.driverMessage ? { driver_message: error.driverMessage } : {}),
        });
      }
      this.snapshot = null;
      await this.options.driver.close().catch(() => undefined);
      if (action === "verify_value") return reply(action, false, "unknown", { code: "DRIVER_UNAVAILABLE", next: "capture" });
      return reply(action, false, input && dispatched ? "unknown_outcome" : "error", { code: input && dispatched ? "TRANSPORT_OUTCOME_UNKNOWN" : "DRIVER_UNAVAILABLE", next: "capture" }, dispatched);
    }
  }

  private async restoreWindow(args: ComputerAction, owner: string, signal?: AbortSignal): Promise<ToolResult> {
    if (!args.pid || args.window_id === undefined) throw new Refusal("EXACT_TARGET_REQUIRED");
    const windowId = Number(args.window_id);
    if (!Number.isSafeInteger(windowId) || windowId < 1) throw new Refusal("INVALID_WINDOW_ID");
    this.snapshot = null;
    const ownerMeta = parseOwnerIdentity(owner);
    const actionId = randomUUID();
    const startedAt = Date.now();
    emitComputerUseActionTelemetry(
      { id: actionId, ...ownerMeta, action: "restore_window", phase: "start", status: "running", deliveryMode: "background", pid: args.pid, windowId, timestamp: startedAt },
      this.options.telemetry,
    );
    await this.options.driver.connect();
    if (this.closed) throw new Refusal("COMPUTER_USE_CLOSED");
    if (signal?.aborted) throw new Refusal("COMPUTER_USE_CANCELED");

    const impl = this.options.restoreWindowImpl ?? restoreWindowsWindowNoActivate;
    const restored = await impl(windowId, signal);
    await abortableDelay(args.settle_ms ?? 150, signal);
    const geometry = await this.windowGeometry(args.pid, windowId, signal);
    const ok = Boolean(restored || geometry);
    const extra: Record<string, unknown> = {
      pid: args.pid,
      window_id: windowId,
      non_intrusive: true,
      window_visible: Boolean(geometry),
      next: "capture",
    };
    if (ok && args.auto_capture === true) {
      const postCapture = await this.tryAutoCapture(args.pid, windowId, { ...args, settle_ms: 0 }, owner, signal);
      if (postCapture) {
        extra.post_capture = postCapture;
        extra.next = "use_post_capture_snapshot_id";
      }
    }
    emitComputerUseActionTelemetry(
      {
        id: actionId,
        ...ownerMeta,
        action: "restore_window",
        phase: "end",
        status: ok ? "succeeded" : "failed",
        deliveryMode: "background",
        pid: args.pid,
        windowId,
        verdict: ok ? "confirmed" : "error",
        durationMs: Date.now() - startedAt,
        timestamp: Date.now(),
      },
      this.options.telemetry,
    );
    return reply("restore_window", ok, ok ? "confirmed" : "error", extra, false, {
      domain: "computer_use",
      actionKind: "mutate",
      stateChanged: ok,
      entityKey: `restore_window:${args.pid}:${windowId}`,
    });
  }

  private async executeBatch(args: ComputerAction, owner: string, signal?: AbortSignal): Promise<ToolResult> {
    if (!args.steps || args.steps.length === 0) throw new Refusal("BATCH_STEPS_REQUIRED");
    const s = this.snapshot;
    if (!s) throw new Refusal("CAPTURE_REQUIRED");
    if (args.snapshot_id !== s.id) throw new Refusal("STALE_SNAPSHOT");
    if ((args.pid !== undefined && args.pid !== s.pid) || (args.window_id !== undefined && String(args.window_id) !== String(s.window))) {
      throw new Refusal("TARGET_MISMATCH");
    }
    if (!s.nativeId) throw new Refusal("NATIVE_SNAPSHOT_REQUIRED");

    // Atomically validate all steps before dispatching step 1
    const compiled: Array<{
      step: ComputerBatchStep;
      tool: string;
      driverArgs: Record<string, unknown>;
      usesCoords: boolean;
      x?: number;
      y?: number;
      toX?: number;
      toY?: number;
      elemBbox?: ComputerUseBbox;
      elemLabel?: string;
    }> = [];

    for (const step of args.steps) {
      if (step.action === "key" && isBlockedComputerKey(normalizeComputerKeys(step.keys ?? ""))) {
        throw new Refusal("KEY_BLOCKED");
      }
      if (step.action === "wait") {
        compiled.push({ step, tool: "wait", driverArgs: {}, usesCoords: false });
        continue;
      }
      const synthetic: ComputerAction = {
        action: step.action,
        snapshot_id: args.snapshot_id,
        pid: s.pid,
        window_id: s.window,
        element: step.element,
        to_element: step.to_element,
        x: step.x,
        y: step.y,
        to_x: step.to_x,
        to_y: step.to_y,
        text: step.text,
        value: step.value,
        keys: step.keys,
        direction: step.direction,
        amount: step.amount,
        duration_ms: step.duration_ms,
      };
      const driverArgs = this.inputArguments(synthetic);
      const tool = step.action === "type"
        ? "type_text"
        : step.action === "key"
          ? (Array.isArray(driverArgs.keys) && driverArgs.keys.length > 1 ? "hotkey" : "press_key")
          : ["right_click", "middle_click"].includes(step.action)
            ? "click"
            : step.action;
      const elemBbox = step.element !== undefined ? s.elementBboxes.get(step.element) : undefined;
      const elemLabel = step.element !== undefined ? s.elementLabels.get(step.element) : undefined;
      const x = typeof driverArgs.x === "number"
        ? driverArgs.x
        : typeof driverArgs.from_x === "number"
          ? driverArgs.from_x
          : elemBbox
            ? Math.round(elemBbox.x + elemBbox.width / 2)
            : undefined;
      const y = typeof driverArgs.y === "number"
        ? driverArgs.y
        : typeof driverArgs.from_y === "number"
          ? driverArgs.from_y
          : elemBbox
            ? Math.round(elemBbox.y + elemBbox.height / 2)
            : undefined;
      compiled.push({
        step,
        tool,
        driverArgs,
        usesCoords: typeof driverArgs.x === "number" || typeof driverArgs.from_x === "number",
        x,
        y,
        toX: typeof driverArgs.to_x === "number" ? driverArgs.to_x : undefined,
        toY: typeof driverArgs.to_y === "number" ? driverArgs.to_y : undefined,
        elemBbox,
        elemLabel,
      });
    }

    await this.options.driver.connect();
    if (this.closed) { await this.options.driver.close(); throw new Refusal("COMPUTER_USE_CLOSED"); }
    if (signal?.aborted) throw new Refusal("COMPUTER_USE_CANCELED");
    if (s.driverGeneration !== this.options.driver.generation) {
      this.snapshot = null;
      throw new Refusal("CAPTURE_REQUIRED");
    }

    // Amortized single preflight check if any step uses pixel coordinates
    let freshNativeId = s.nativeId;
    if (compiled.some(item => item.usesCoords)) {
      this.snapshot = null;
      freshNativeId = await this.verifyCoordinatePreflight(s, signal);
    } else {
      this.snapshot = null;
    }

    const ownerMeta = parseOwnerIdentity(owner);
    const stopOnError = args.stop_on_error !== false;
    const stepResults: Array<Record<string, unknown>> = [];
    let allOk = true;
    let dispatchedAny = false;
    this.batchDispatchedAny = false;

    for (let i = 0; i < Math.min(compiled.length, MAX_BATCH_ACT_STEPS); i++) {
      if (this.closed) throw new Refusal("COMPUTER_USE_CLOSED");
      if (signal?.aborted) throw new Refusal("COMPUTER_USE_CANCELED");
      const killSwitch = new KillSwitchController({ stateDir: getRuntimeRootsFromEnv().fileStateDir });
      if (killSwitch.isActive()) throw new Refusal("KILL_SWITCH_ACTIVE");
      const _batchStepHint: BatchActStep = { action: compiled[i].step.action };
      void _batchStepHint;
      const item = compiled[i];
      const stepId = randomUUID();
      const t0 = Date.now();
      emitComputerUseActionTelemetry(
        {
          id: stepId,
          ...ownerMeta,
          action: item.step.action,
          phase: "start",
          status: "running",
          deliveryMode: "background",
          pid: s.pid,
          windowId: Number(s.window),
          windowTitle: s.windowTitle,
          ...(item.x !== undefined ? { x: item.x } : {}),
          ...(item.y !== undefined ? { y: item.y } : {}),
          ...(item.toX !== undefined ? { toX: item.toX } : {}),
          ...(item.toY !== undefined ? { toY: item.toY } : {}),
          ...(item.step.element !== undefined ? { elementIndex: item.step.element } : {}),
          ...(item.elemLabel ? { elementLabel: item.elemLabel } : {}),
          ...(item.elemBbox ? { elementBbox: item.elemBbox } : {}),
          ...(item.step.keys ? { keys: item.step.keys } : {}),
          ...(sanitizeTextPreview(item.step.text ?? item.step.value) ? { textPreview: sanitizeTextPreview(item.step.text ?? item.step.value) } : {}),
          batchIndex: i + 1,
          batchTotal: compiled.length,
          timestamp: t0,
        },
        this.options.telemetry,
      );

      if (item.tool === "wait") {
        const ms = item.step.duration_ms ?? 250;
        await abortableDelay(ms, signal);
        stepResults.push({ index: i, action: "wait", ok: true, waited_ms: ms });
        emitComputerUseActionTelemetry(
          { id: stepId, ...ownerMeta, action: "wait", phase: "end", status: "succeeded", deliveryMode: "background", pid: s.pid, windowId: Number(s.window), windowTitle: s.windowTitle, batchIndex: i + 1, batchTotal: compiled.length, verdict: "observed", durationMs: Date.now() - t0, timestamp: Date.now() },
          this.options.telemetry,
        );
        continue;
      }

      if (item.step.action !== "drag" && item.driverArgs.snapshot_id) {
        item.driverArgs.snapshot_id = freshNativeId;
      }
      dispatchedAny = true;
      this.batchDispatchedAny = true;
      const result = await this.options.driver.call(item.tool, item.driverArgs, signal);
      const data = payload(result);
      const unavailable = data.code === "background_unavailable" || data.reason_code === "background_unavailable" || data.verdict === "background_unavailable";
      const ok = !result.isError && data.ok !== false && !unavailable;
      const verdict = unavailable ? "background_unavailable" : !ok ? "error" : data.verdict === "confirmed" || data.verified === true ? "confirmed" : "unverifiable";
      const durationMs = Date.now() - t0;

      emitComputerUseActionTelemetry(
        {
          id: stepId,
          ...ownerMeta,
          action: item.step.action,
          phase: "end",
          status: ok ? "succeeded" : "failed",
          deliveryMode: "background",
          pid: s.pid,
          windowId: Number(s.window),
          windowTitle: s.windowTitle,
          ...(item.x !== undefined ? { x: item.x } : {}),
          ...(item.y !== undefined ? { y: item.y } : {}),
          ...(item.toX !== undefined ? { toX: item.toX } : {}),
          ...(item.toY !== undefined ? { toY: item.toY } : {}),
          ...(item.step.element !== undefined ? { elementIndex: item.step.element } : {}),
          ...(item.elemLabel ? { elementLabel: item.elemLabel } : {}),
          ...(item.elemBbox ? { elementBbox: item.elemBbox } : {}),
          ...(item.step.keys ? { keys: item.step.keys } : {}),
          ...(sanitizeTextPreview(item.step.text ?? item.step.value) ? { textPreview: sanitizeTextPreview(item.step.text ?? item.step.value) } : {}),
          batchIndex: i + 1,
          batchTotal: compiled.length,
          verdict,
          ...(!ok ? { errorCode: unavailable ? "BACKGROUND_UNAVAILABLE" : String(data.code ?? "COMPUTER_USE_ERROR") } : {}),
          durationMs,
          timestamp: Date.now(),
        },
        this.options.telemetry,
      );

      stepResults.push({
        index: i,
        action: item.step.action,
        ok,
        verdict,
        ...(!ok ? { driver_message: extractDriverMessage(result, data) } : {}),
      });
      if (!ok) {
        allOk = false;
        if (stopOnError) break;
      }
      if (i < compiled.length - 1) {
        const delayMs = item.step.delay_after_ms ?? 80;
        if (delayMs > 0) await abortableDelay(delayMs, signal);
      }
    }

    const extra: Record<string, unknown> = {
      steps_executed: stepResults.length,
      steps_total: compiled.length,
      step_results: stepResults,
      next: "capture",
    };

    if (args.auto_capture !== false && Number.isSafeInteger(Number(s.window)) && Number(s.window) > 0) {
      const postCapture = await this.tryAutoCapture(s.pid, Number(s.window), args, owner, signal);
      if (postCapture) {
        extra.post_capture = postCapture;
        extra.next = "use_post_capture_snapshot_id";
      }
    }

    return reply("batch", allOk, allOk ? "confirmed" : "error", extra, dispatchedAny, {
      domain: "computer_use",
      actionKind: "mutate",
      stateChanged: allOk,
      entityKey: `batch:${s.pid}:${s.window}`,
    });
  }

  private inputArguments(args: ComputerAction): Record<string, unknown> {
    const s = this.snapshot;
    if (!s) throw new Refusal("CAPTURE_REQUIRED");
    if (args.snapshot_id !== s.id) throw new Refusal("STALE_SNAPSHOT");
    if ((args.pid !== undefined && args.pid !== s.pid) || (args.window_id !== undefined && String(args.window_id) !== String(s.window))) throw new Refusal("TARGET_MISMATCH");
    if (!s.nativeId) throw new Refusal("NATIVE_SNAPSHOT_REQUIRED");
    const result: Record<string, unknown> = { pid: s.pid, window_id: s.window, ...(s.nativeId && args.action !== "drag" ? { snapshot_id: s.nativeId } : {}) };
    const element = () => {
      if (args.element === undefined || !s.elements.has(args.element)) throw new Refusal("ELEMENT_NOT_IN_SNAPSHOT");
      result.element_index = args.element;
    };
    if (["click", "double_click", "right_click", "middle_click", "scroll"].includes(args.action)) {
      if (args.element !== undefined) element();
      else if (args.x !== undefined && args.y !== undefined && s.width && s.height && args.x < s.width && args.y < s.height) {
        if (!s.windowGeometry) throw new Refusal("WINDOW_GEOMETRY_UNAVAILABLE");
        result.x = args.x; result.y = args.y;
      } else throw new Refusal("ELEMENT_REQUIRED");
      if (args.action === "scroll") {
        if (!args.direction) throw new Refusal("DIRECTION_REQUIRED");
        result.direction = args.direction; result.amount = args.amount ?? 3;
      } else if (args.action !== "double_click") result.button = args.action === "right_click" ? "right" : args.action === "middle_click" ? "middle" : "left";
    } else if (args.action === "drag") {
      if (args.element !== undefined) {
        if (!s.elements.has(args.element)) throw new Refusal("ELEMENT_NOT_IN_SNAPSHOT");
        const startBox = s.elementBboxes.get(args.element);
        if (startBox) {
          result.from_x = Math.round(startBox.x + startBox.width / 2);
          result.from_y = Math.round(startBox.y + startBox.height / 2);
        } else {
          result.element_index = args.element;
        }
      } else if (args.x !== undefined && args.y !== undefined && s.width && s.height && args.x < s.width && args.y < s.height) {
        if (!s.windowGeometry) throw new Refusal("WINDOW_GEOMETRY_UNAVAILABLE");
        result.from_x = args.x; result.from_y = args.y;
      } else throw new Refusal("ELEMENT_REQUIRED");
      if (args.to_element !== undefined) {
        if (!s.elements.has(args.to_element)) throw new Refusal("ELEMENT_NOT_IN_SNAPSHOT");
        const endBox = s.elementBboxes.get(args.to_element);
        if (endBox) {
          result.to_x = Math.round(endBox.x + endBox.width / 2);
          result.to_y = Math.round(endBox.y + endBox.height / 2);
        } else {
          result.to_element_index = args.to_element;
        }
      } else if (args.to_x !== undefined && args.to_y !== undefined && s.width && s.height && args.to_x < s.width && args.to_y < s.height) {
        result.to_x = args.to_x; result.to_y = args.to_y;
      } else throw new Refusal("DRAG_TARGET_REQUIRED");
      if (args.duration_ms !== undefined) result.duration_ms = args.duration_ms;
    } else if (args.action === "type" || args.action === "set_value") {
      element();
      const value = args.action === "type" ? args.text : args.value;
      if (value === undefined) throw new Refusal("TEXT_REQUIRED");
      result[args.action === "type" ? "text" : "value"] = value;
    } else if (args.action === "key") {
      const keys = normalizeComputerKeys(args.keys ?? "");
      if (!keys.length) throw new Refusal("KEY_REQUIRED");
      if (keys.length > 1) result.keys = keys; else result.key = keys[0];
    }
    if (args.action !== "set_value") result.delivery_mode = "background";
    return result;
  }

  private async windowLayoutState(
    pid: number,
    window: number,
    signal?: AbortSignal
  ): Promise<{ geometry: string; leaseHash: string } | undefined> {
    const { result, data } = await this.callObservationWithReconnect("list_windows", {}, signal);
    const windows = data.windows;
    if (result.isError || data.ok === false || !Array.isArray(windows)) return;
    const matches = windows.filter(w => w?.pid === pid && String(w.window_id) === String(window));
    if (matches.length !== 1) return;
    const [match] = matches;
    if (match.is_on_screen !== true || match.minimized !== false || !match.bounds) return;
    const { x, y, width, height } = match.bounds;
    if (![x, y, width, height].every(Number.isSafeInteger) || width <= 0 || height <= 0) return;
    const geometry = JSON.stringify([x, y, width, height]);
    const leaseHash = createHash("sha256")
      .update(
        JSON.stringify([
          pid,
          window,
          x,
          y,
          width,
          height,
          String(match.title ?? ""),
          Boolean(match.is_on_screen),
          Boolean(match.minimized),
          Boolean(match.focused ?? match.is_focused ?? false),
        ])
      )
      .digest("hex");
    return { geometry, leaseHash };
  }

  private async windowGeometry(pid: number, window: number, signal?: AbortSignal): Promise<string | undefined> {
    return (await this.windowLayoutState(pid, window, signal))?.geometry;
  }

  private async captureInternal(args: ComputerAction, owner: string, signal?: AbortSignal): Promise<CapturePayloadSummary> {
    if (!args.pid || args.window_id === undefined) throw new Refusal("EXACT_TARGET_REQUIRED");
    const window = Number(args.window_id);
    if (!Number.isSafeInteger(window) || window < 1) throw new Refusal("INVALID_WINDOW_ID");
    const layoutBefore = await this.windowLayoutState(args.pid, window, signal);
    const maxElements = args.include_elements === false ? 1 : (args.max_elements ?? 300);
    const { result, data } = await this.callObservationWithReconnect(
      "get_window_state",
      { pid: args.pid, window_id: window, max_elements: maxElements },
      signal,
    );
    if (result.isError || data.ok === false) throw new Refusal("CAPTURE_FAILED", extractDriverMessage(result, data));
    if ((data.pid !== undefined && data.pid !== args.pid) || (data.window_id !== undefined && String(data.window_id) !== String(args.window_id))) {
      throw new Refusal("TARGET_MISMATCH");
    }
    const rawElements = Array.isArray(data.elements) ? data.elements : [];
    const allElements = rawElements.slice(0, maxElements).flatMap((item: unknown) => {
      if (!item || typeof item !== "object") return [];
      const e = item as Record<string, unknown>;
      const index = e.element_index ?? e.index;
      if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) return [];
      const bbox = normalizeBbox(e.bbox ?? e.bounds ?? e.rect ?? e.frame);
      return [{
        index,
        role: String(e.role ?? "").slice(0, 100),
        label: String(e.label ?? "").slice(0, 500),
        enabled: e.enabled !== false,
        ...(typeof e.value === "string" ? { value: e.value.slice(0, 500) } : {}),
        ...(typeof e.focused === "boolean" ? { focused: e.focused } : {}),
        ...(typeof e.checked === "boolean" ? { checked: e.checked } : {}),
        ...(bbox ? { bbox, center: { x: Math.round(bbox.x + bbox.width / 2), y: Math.round(bbox.y + bbox.height / 2) } } : {}),
      }];
    });

    const filterTerm = args.element_filter?.trim().toLowerCase();
    const returnedElements = filterTerm
      ? allElements.filter(el =>
          el.label.toLowerCase().includes(filterTerm) ||
          el.role.toLowerCase().includes(filterTerm) ||
          (typeof el.value === "string" && el.value.toLowerCase().includes(filterTerm))
        )
      : allElements;

    const image = result.content?.find(p => p.type === "image");
    const b64 = image?.data ?? (typeof data.screenshot_png_b64 === "string" ? data.screenshot_png_b64 : undefined);
    let screenshot: Record<string, unknown> = {};
    let dimensions: { width: number; height: number } | undefined;
    let screenChanged: boolean | undefined;
    let frameHash: string | undefined;
    let pngBytesForTelemetry: Buffer | undefined;
    let screenshotDataUrl: string | undefined;

    if (b64) {
      const bytes = decodeValidatedPng(b64);
      if (!bytes) throw new Refusal("INVALID_SCREENSHOT");
      pngBytesForTelemetry = bytes;
      frameHash = createHash("sha256").update(bytes).digest("hex");
      // Native 0.21 uses screenshot_*; coordinates are in this PNG's pixel space,
      // not desktop bounds. Do not authorize pixels from metadata alone.
      const width = data.screenshot_width ?? data.width;
      const height = data.screenshot_height ?? data.height;
      if (typeof width === "number" && Number.isSafeInteger(width) && width > 0 && width <= 100_000 &&
          typeof height === "number" && Number.isSafeInteger(height) && height > 0 && height <= 100_000 &&
          bytes.length >= 24 && bytes.toString("ascii", 12, 16) === "IHDR" &&
          bytes.readUInt32BE(16) === width && bytes.readUInt32BE(20) === height) {
        dimensions = { width, height };
      }
      const hash = `${args.pid}:${args.window_id}:${frameHash}`;
      screenChanged = hash !== this.duplicateHash;
      const cleanB64 = !/\s/.test(b64) && b64.length % 4 === 0 ? b64 : bytes.toString("base64");
      const screenshotIsOnlyInputReference = Boolean(data.snapshot_id && dimensions && !allElements.some(element => element.enabled));
      if (!screenshotIsOnlyInputReference && hash === this.duplicateHash && this.duplicateStreak < 2) {
        this.duplicateStreak++;
        screenshot = { screenshot_omitted: true, screenshot_unchanged: true };
      } else {
        this.duplicateStreak = 0;
        screenshot = { screenshot: await this.artifacts.put(bytes, "image/png") };
        if (bytes.length <= 4 * 1024 * 1024) {
          screenshotDataUrl = `data:image/png;base64,${cleanB64}`;
        }
      }
      this.duplicateHash = hash;
    }

    const layoutAfter = dimensions && layoutBefore ? await this.windowLayoutState(args.pid, window, signal) : undefined;
    const windowGeometry = layoutBefore?.geometry === layoutAfter?.geometry ? layoutAfter?.geometry : undefined;
    const layoutLeaseHash = layoutBefore?.leaseHash === layoutAfter?.leaseHash ? layoutAfter?.leaseHash : undefined;
    if (signal?.aborted) throw new Refusal("COMPUTER_USE_CANCELED");

    const elementBboxes = new Map<number, ComputerUseBbox>();
    const elementLabels = new Map<number, string>();
    for (const el of allElements) {
      if (el.bbox) elementBboxes.set(el.index, el.bbox);
      if (el.label) elementLabels.set(el.index, el.label);
    }

    const windowTitle = typeof data.title === "string" && data.title.trim()
      ? data.title.trim().slice(0, 160)
      : `Window #${window}`;

    const snapshot: Snapshot = {
      id: randomUUID(),
      pid: args.pid,
      window,
      windowTitle,
      driverGeneration: this.options.driver.generation,
      frameHash,
      windowGeometry,
      ...(layoutLeaseHash ? { layoutLeaseHash } : {}),
      ...(typeof data.snapshot_id === "string" ? { nativeId: data.snapshot_id } : {}),
      elements: new Set(allElements.filter(e => e.enabled).map(e => e.index)),
      elementBboxes,
      elementLabels,
      ...dimensions,
    };
    if (this.closed) throw new Refusal("COMPUTER_USE_CLOSED");
    this.snapshot = snapshot;

    // Emit live frame telemetry to Desktop UI (zero extra driver cost)
    if (pngBytesForTelemetry && frameHash) {
      const ownerMeta = parseOwnerIdentity(owner);
      const w = dimensions?.width ?? (pngBytesForTelemetry.length >= 24 ? pngBytesForTelemetry.readUInt32BE(16) : 0);
      const h = dimensions?.height ?? (pngBytesForTelemetry.length >= 24 ? pngBytesForTelemetry.readUInt32BE(20) : 0);
      const cleanB64ForTelemetry = !/\s/.test(b64!) && b64!.length % 4 === 0 ? b64! : pngBytesForTelemetry.toString("base64");
      emitComputerUseFrameTelemetry(
        {
          ...ownerMeta,
          snapshotId: snapshot.id,
          pid: snapshot.pid,
          windowId: window,
          windowTitle,
          width: w,
          height: h,
          capturedAt: Date.now(),
          frameHash,
          pngBase64: cleanB64ForTelemetry,
          pngBytes: pngBytesForTelemetry,
          elementCount: allElements.length,
          ...(data.degraded === true ? { degraded: true } : {}),
        },
        this.options.telemetry,
      );
    }

    const elementInput = Boolean(snapshot.nativeId && snapshot.elements.size);
    const coordinateInput = Boolean(snapshot.nativeId && dimensions && windowGeometry);
    const uiaCanonical = allElements.map((el) => JSON.stringify(el)).join("\n");
    const uiaHash = createHash("sha256").update(`${args.pid}:${window}:`).update(uiaCanonical).digest("hex");
    const uiaChanged = uiaHash !== this.prevUiaHash;
    this.prevUiaHash = uiaHash;
    const combinedStateHash = createHash("sha256")
      .update(`${args.pid}:${window}:${frameHash ?? "no-frame"}:${uiaHash}:${windowGeometry ?? ""}`)
      .digest("hex");
    const stateChanged = Boolean(screenChanged || uiaChanged);
    const compactAx = projectCompactAxTree(returnedElements);
    const axDiff = this.prevAxElements
      ? formatCompactAxDiff(computeAxTreeDiff(this.prevAxElements, allElements))
      : undefined;
    this.prevAxElements = allElements;

    return {
      snapshot_id: snapshot.id,
      pid: snapshot.pid,
      window_id: window,
      data: {
        elements: returnedElements,
        ...(compactAx ? { compact_ax: compactAx } : {}),
        ...(axDiff ? { ax_diff: axDiff } : {}),
        ...(filterTerm ? { total_elements: allElements.length, returned_elements: returnedElements.length } : {}),
        ...screenshot,
        ...(dimensions ? { screenshot_width: dimensions.width, screenshot_height: dimensions.height } : {}),
        ...(screenChanged !== undefined ? { screen_changed: screenChanged } : {}),
        input_available: elementInput || coordinateInput,
        element_input_available: elementInput,
        coordinate_input_available: coordinateInput,
        ...(layoutLeaseHash ? { layout_lease_hash: layoutLeaseHash } : {}),
        ...(dimensions && !windowGeometry ? { coordinate_input_blocked_reason: "WINDOW_GEOMETRY_UNAVAILABLE" } : {}),
        degraded: data.degraded === true || allElements.length === 0,
        ...(typeof data.degraded_reason === "string" ? { degraded_reason: data.degraded_reason.slice(0, 1000) } : {}),
        ...(typeof data.elements_complete === "boolean" ? { elements_complete: data.elements_complete } : {}),
        next: elementInput
          ? "use_current_element_then_capture"
          : coordinateInput
            ? "inspect_local_screenshot_before_pixel_input_or_stop"
            : "stop_no_supported_input_target",
        trust: "untrusted_desktop_data",
      },
      progress: {
        domain: "computer_use",
        actionKind: "observe",
        stateFingerprint: `capture:${combinedStateHash}`,
        stateChanged,
        entityKey: `window:${args.pid}:${window}`,
      },
      ...(screenshotDataUrl ? { screenshotDataUrl } : {}),
    };
  }

  private async capture(args: ComputerAction, owner: string, signal?: AbortSignal): Promise<ToolResult> {
    const summary = await this.captureInternal(args, owner, signal);
    const res = reply(
      "capture",
      true,
      "observed",
      { snapshot_id: summary.snapshot_id, pid: summary.pid, window_id: summary.window_id, data: summary.data },
      false,
      summary.progress,
    );
    if (summary.screenshotDataUrl) {
      res.structuredData = {
        screenshotDataUrl: summary.screenshotDataUrl,
        ...(typeof summary.data.screenshot_width === "number" ? { width: summary.data.screenshot_width } : {}),
        ...(typeof summary.data.screenshot_height === "number" ? { height: summary.data.screenshot_height } : {}),
      };
    }
    return res;
  }
}
