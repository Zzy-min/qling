// ============================================================
// Phase 3.3+ — browser_act：语义快照(ref) + 跨步会话 + 多标签 + 失败自诊断
// 启用：QLING_BROWSER_ACT=1
// 会话：session 参数（默认 default）；open/close/status
// ============================================================

import { createHash, randomUUID } from "node:crypto";
import type { ToolDefinition, ToolProgressMeta, ToolResult } from "../types.js";
import { appendGuardAudit, checkUrlFetchPolicy } from "../guard.js";
import { guardConfigFromEnv } from "../config.js";
import { getRuntimeRootsFromEnv } from "../runtime-paths.js";
import { ContentAddressedArtifactStore } from "../harness/artifact-store.js";
import { toolError, toolSuccess } from "./error-utils.js";
import {
  getBrowserSessionPool,
  normalizeSessionId,
  type BrowserSessionHandle,
  type BrowserSnapshotRef,
} from "./browser-act-session.js";

export type BrowserActAction =
  | "open"
  | "close"
  | "status"
  | "goto"
  | "snapshot"
  | "click"
  | "type"
  | "select"
  | "hover"
  | "scroll"
  | "wait_for"
  | "extract"
  | "press"
  | "back"
  | "forward"
  | "reload"
  | "screenshot"
  | "tabs"
  | "new_tab"
  | "switch_tab"
  | "close_tab"
  | "resize"
  | "console";

const ALLOWED_ACTIONS: BrowserActAction[] = [
  "open",
  "close",
  "status",
  "goto",
  "snapshot",
  "click",
  "type",
  "select",
  "hover",
  "scroll",
  "wait_for",
  "extract",
  "press",
  "back",
  "forward",
  "reload",
  "screenshot",
  "tabs",
  "new_tab",
  "switch_tab",
  "close_tab",
  "resize",
  "console",
];

const DISABLED_VALUES = new Set(["0", "false", "off", "no"]);

/** 侧边栏 <webview> 后端能原生承接的动作；其余动作继续走 Playwright。 */
export const SIDEBAR_BROWSER_ACTIONS = new Set<string>([
  "open",
  "status",
  "close",
  "goto",
  "snapshot",
  "click",
  "type",
  "select",
  "hover",
  "scroll",
  "wait_for",
  "extract",
  "press",
  "back",
  "forward",
  "reload",
  "screenshot",
  "tabs",
  "new_tab",
  "switch_tab",
  "close_tab",
]);

/** 桥不可用（无渲染进程/超时/过载）：调用方降级回 Playwright。 */
export class SidebarBridgeUnavailableError extends Error {
  readonly code = "BROWSER_BRIDGE_UNAVAILABLE";
  constructor(message: string) {
    super(message);
    this.name = "SidebarBridgeUnavailableError";
  }
}

/** 页面侧执行失败（元素不存在等）：不降级，直接把原因回给模型。 */
export class SidebarCommandError extends Error {
  readonly code = "BROWSER_SIDEBAR_FAILED";
  constructor(message: string) {
    super(message);
    this.name = "SidebarCommandError";
  }
}

export interface SidebarBrowserDriver {
  readonly kind: "sidebar";
  isAvailable(): boolean;
  run(
    action: string,
    params: Record<string, unknown>,
    options?: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal }
  ): Promise<Record<string, unknown>>;
}

let sidebarDriver: SidebarBrowserDriver | null = null;

/** Desktop 宿主启动时注入侧边栏驱动；CLI/无界面场景保持 null 即纯 Playwright。 */
export function setSidebarBrowserDriver(driver: SidebarBrowserDriver | null): void {
  sidebarDriver = driver;
}

export function getSidebarBrowserDriver(): SidebarBrowserDriver | null {
  return sidebarDriver;
}


const VIEWPORT_PRESETS: Record<string, { width: number; height: number }> = {
  desktop: { width: 1280, height: 800 },
  mobile: { width: 390, height: 844 },
  tablet: { width: 768, height: 1024 },
};

export function isBrowserActEnabled(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env
): boolean {
  const raw = String(env.QLING_BROWSER_ACT ?? "").trim().toLowerCase();
  if (!raw) return true;
  return !DISABLED_VALUES.has(raw);
}

export const browserActTool: ToolDefinition = {
  name: "browser_act",
  description:
    "Interactive browser with cross-step sessions, semantic accessibility snapshot + ref targeting (open/goto -> snapshot -> click/type/select by ref -> verify), multi-tab, viewport resize, console diagnostics, and artifact screenshots. Enabled by default (opt-out via QLING_BROWSER_ACT=0). Do not switch to opencli unless the user asked for opencli.",
  longDescription: `交互式浏览器（Playwright）+ **语义快照 (ref 寻址)** + **跨步会话** + **多标签页** + **失败自诊断**。默认启用。

**禁用**: 设置 \`QLING_BROWSER_ACT=0\` 可关闭。

**推荐闭环（Playwright MCP / browser-use / grok-build 规范）**:
1. \`goto\` 打开页面 -> \`snapshot\` 获取带 \`[ref=e1]\` 编号的交互元素树、视口滚动位置与控制台错误摘要
2. 优先用 \`ref\`（如 \`ref="e5"\`）执行 \`click\` / \`type\` / \`select\` / \`hover\` / \`press\`（也兼容 \`selector\` CSS 选择器）
3. 每次交互后重新 \`snapshot\` 或 \`extract\` / \`console\` 验证行为与状态，不要仅凭单张截图宣称完成

**支持动作**:
- 会话：\`open\` / \`close\` / \`status\`
- 导航：\`goto\` / \`back\` / \`forward\` / \`reload\`
- 观察：\`snapshot\` / \`extract\` / \`screenshot\`（本地内容寻址 artifact，不塞 base64）/ \`console\`
- 交互：\`click\` / \`type\` / \`select\` / \`hover\` / \`scroll\` / \`press\` / \`wait_for\`
- 标签与视口：\`tabs\` / \`new_tab\` / \`switch_tab\` / \`close_tab\` / \`resize\`（desktop/mobile/tablet 或 width+height）

**双引擎（桌面端）**: 桌面宿主在线时，页面动作优先驱动用户可见的侧边栏网页（共享登录态、可人机接管），桥不可用或 \`backend="playwright"\` 时无感降级为无头 Playwright。快照/动作脚本两引擎同源，ref 语义一致。

**安全**: 网络 Guard（含子资源与重定向）；Plan Mode 禁止；空闲默认 10min 回收（QLING_BROWSER_ACT_IDLE_TTL_MS）`,
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ALLOWED_ACTIONS,
        description:
          "open | close | status | goto | snapshot | click | type | select | hover | scroll | wait_for | extract | press | back | forward | reload | screenshot | tabs | new_tab | switch_tab | close_tab | resize | console",
      },
      session: {
        type: "string",
        description: "Session id (default: default). Keeps page across tool calls.",
      },
      url: { type: "string", description: "URL for open/goto/new_tab (http/https)" },
      ref: {
        type: "string",
        description: "Semantic element ref from the latest snapshot (e.g. 'e5'). Preferred over raw CSS selector.",
      },
      snapshot_id: {
        type: "string",
        description: "Optional snapshot_id from action=snapshot to guard against acting on stale DOM state.",
      },
      selector: { type: "string", description: "CSS selector (fallback when ref is not used)" },
      text: { type: "string", description: "Text for type, or option label for select" },
      value: { type: "string", description: "Option value for select" },
      key: { type: "string", description: "Key for press, e.g. Enter, Escape, Tab" },
      direction: {
        type: "string",
        enum: ["up", "down", "top", "bottom"],
        description: "Scroll direction for action=scroll (default: down)",
      },
      amount: { type: "number", description: "Scroll pixels for action=scroll (default: 600)" },
      max_elements: {
        type: "number",
        description: "Max interactive elements for action=snapshot (default: 120, max: 300)",
      },
      tab_index: { type: "number", description: "0-based tab index for switch_tab / close_tab" },
      viewport: {
        type: "string",
        enum: ["desktop", "mobile", "tablet"],
        description: "Preset viewport for action=resize",
      },
      width: { type: "number", description: "Explicit viewport width for action=resize" },
      height: { type: "number", description: "Explicit viewport height for action=resize" },
      full_page: { type: "boolean", description: "Full-page screenshot for action=screenshot" },
      clear_console: { type: "boolean", description: "Clear captured console errors after reading (action=console)" },
      backend: {
        type: "string",
        enum: ["auto", "sidebar", "playwright"],
        description:
          "Execution backend. auto (default) drives the visible sidebar webview when the desktop bridge is connected and falls back to Playwright; sidebar forces the visible page; playwright forces headless.",
      },
      timeout_ms: { type: "number", description: "Step timeout ms (default 15000)" },
    },
    required: ["action"],
  },
  scenes: ["web"],
  priority: 5,
  readOnly: false,
  destructive: false,
  concurrencySafe: false,
  effortHint: "high",
};

function parseTimeout(raw: unknown): number {
  const n = Number(raw ?? 15_000);
  if (!Number.isFinite(n) || n <= 0) return 15_000;
  return Math.min(120_000, Math.floor(n));
}

function parseMaxElements(raw: unknown): number {
  const n = Number(raw ?? 120);
  if (!Number.isFinite(n) || n < 1) return 120;
  return Math.min(300, Math.floor(n));
}

async function guardUrl(rawUrl: string): Promise<ToolResult | null> {
  const guard = guardConfigFromEnv();
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    return toolError("BROWSER_ACT_INVALID_URL", `invalid url: ${rawUrl}`);
  }
  const decision = await checkUrlFetchPolicy(target, guard);
  if (!decision.allowed) {
    await appendGuardAudit(guard, {
      tool: "browser_act",
      action: "deny",
      category: decision.category,
      target: target.toString(),
      reason: decision.reason,
    });
    return toolError(
      "BROWSER_ACT_GUARD_BLOCKED",
      decision.reason ?? "guard denied browser_act",
      { category: "network" }
    );
  }
  return null;
}

async function allowBrowserRequest(rawUrl: string): Promise<boolean> {
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    return false;
  }
  if (["about:", "data:", "blob:"].includes(target.protocol)) return true;

  const guard = guardConfigFromEnv();
  const decision = await checkUrlFetchPolicy(target, guard);
  if (decision.allowed) return true;
  await appendGuardAudit(guard, {
    tool: "browser_act",
    action: "deny",
    category: decision.category,
    target: target.toString(),
    reason: decision.reason,
  });
  return false;
}

function resolveTargetSelector(
  handle: BrowserSessionHandle,
  args: { ref?: string; snapshot_id?: string; selector?: string }
): { selector: string; label: string } | { error: ToolResult } {
  const ref = String(args.ref ?? "").trim();
  const selector = String(args.selector ?? "").trim();

  if (ref) {
    const snap = handle.snapshot;
    if (!snap) {
      return {
        error: toolError(
          "BROWSER_ACT_STALE_REF",
          `No active snapshot for ref "${ref}". Call browser_act action=snapshot first.`
        ),
      };
    }
    const requestedSnapId = String(args.snapshot_id ?? "").trim();
    if (requestedSnapId && requestedSnapId !== snap.id) {
      return {
        error: toolError(
          "BROWSER_ACT_STALE_REF",
          `snapshot_id "${requestedSnapId}" is stale (current: "${snap.id}"). Call browser_act action=snapshot to refresh.`
        ),
      };
    }
    const entry = snap.refs.get(ref);
    if (!entry) {
      return {
        error: toolError(
          "BROWSER_ACT_STALE_REF",
          `Ref "${ref}" not found in current snapshot (${snap.id}). Call browser_act action=snapshot to refresh.`
        ),
      };
    }
    return {
      selector: `[data-qling-ref="${ref}"]`,
      label: `ref=${ref} (${entry.role} "${entry.name}")`,
    };
  }

  if (selector) {
    return { selector, label: `selector=${selector}` };
  }

  return {
    error: toolError(
      "BROWSER_ACT_MISSING_SELECTOR",
      "ref (from action=snapshot) or selector is required"
    ),
  };
}

async function saveScreenshotArtifact(
  handle: BrowserSessionHandle,
  fullPage = false
): Promise<{ path: string; sha256: string; bytes: number } | null> {
  const pageWithScreenshot = handle.page as unknown as {
    screenshot?: (opts: { type: "png"; fullPage: boolean }) => Promise<Buffer>;
  };
  if (typeof pageWithScreenshot?.screenshot !== "function") return null;
  const bytes = await pageWithScreenshot.screenshot({ type: "png", fullPage });
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return null;
  const store = new ContentAddressedArtifactStore(getRuntimeRootsFromEnv().fileStateDir);
  const meta = await store.put(bytes, "image/png");
  return { path: meta.path, sha256: meta.hash, bytes: meta.bytes };
}

async function captureSemanticSnapshot(
  handle: BrowserSessionHandle,
  maxElements: number
): Promise<{
  snapshotId: string;
  url: string;
  title: string;
  scrollY: number;
  scrollHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  elements: BrowserSnapshotRef[];
}> {
  const snapshotId = randomUUID().slice(0, 12);
  const raw = await handle.page.evaluate((limit: number) => {
    const doc = (globalThis as any).document;
    const win = (globalThis as any).window;
    // Clear old refs
    doc.querySelectorAll("[data-qling-ref]").forEach((el: any) => {
      el.removeAttribute("data-qling-ref");
    });

    const query = [
      "a[href]",
      "button",
      "input",
      "textarea",
      "select",
      "summary",
      "h1",
      "h2",
      "h3",
      "[role='button']",
      "[role='link']",
      "[role='textbox']",
      "[role='checkbox']",
      "[role='radio']",
      "[role='tab']",
      "[role='menuitem']",
      "[role='combobox']",
      "[role='option']",
      "[role='switch']",
      "[contenteditable='true']",
    ].join(",");

    const nodes = Array.from(doc.querySelectorAll(query)) as any[];
    const seen = new Set<any>();
    const results: Array<{
      ref: string;
      role: string;
      name: string;
      tag: string;
      value?: string;
      disabled?: boolean;
      checked?: boolean;
    }> = [];

    let counter = 0;
    for (const el of nodes) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (counter >= limit) break;

      const style = win.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) continue;

      const tag = String(el.tagName || "").toLowerCase();
      const inputType = tag === "input" ? String(el.getAttribute("type") || "text").toLowerCase() : "";
      if (tag === "input" && inputType === "hidden") continue;

      counter++;
      const ref = `e${counter}`;
      el.setAttribute("data-qling-ref", ref);

      const explicitRole = el.getAttribute("role");
      const role =
        explicitRole ||
        (tag === "a"
          ? "link"
          : tag === "button"
            ? "button"
            : tag === "textarea"
              ? "textbox"
              : tag === "select"
                ? "combobox"
                : tag === "input"
                  ? inputType === "checkbox"
                    ? "checkbox"
                    : inputType === "radio"
                      ? "radio"
                      : inputType === "submit" || inputType === "button"
                        ? "button"
                        : "textbox"
                  : /^h[1-3]$/.test(tag)
                    ? "heading"
                    : tag);

      const ariaLabel = el.getAttribute("aria-label") || "";
      const placeholder = el.getAttribute("placeholder") || "";
      const inner = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
      const name = (ariaLabel || inner || placeholder || el.getAttribute("name") || el.id || "")
        .slice(0, 120);

      const item: {
        ref: string;
        role: string;
        name: string;
        tag: string;
        value?: string;
        disabled?: boolean;
        checked?: boolean;
      } = { ref, role, name, tag };

      if (tag === "input" || tag === "textarea" || tag === "select") {
        const val = typeof el.value === "string" ? el.value : "";
        if (inputType === "password") {
          if (val.length > 0) item.value = "***";
        } else if (val.length > 0) {
          item.value = val.slice(0, 120);
        }
      }
      if (el.disabled === true || el.getAttribute("aria-disabled") === "true") {
        item.disabled = true;
      }
      if (typeof el.checked === "boolean" && (inputType === "checkbox" || inputType === "radio")) {
        item.checked = el.checked;
      }

      results.push(item);
    }

    return {
      url: String(win.location?.href || ""),
      title: String(doc.title || ""),
      scrollY: Math.round(win.scrollY || 0),
      scrollHeight: Math.round(doc.documentElement?.scrollHeight || doc.body?.scrollHeight || 0),
      viewportWidth: Math.round(win.innerWidth || 0),
      viewportHeight: Math.round(win.innerHeight || 0),
      elements: results,
    };
  }, maxElements);

  const refs = new Map<string, BrowserSnapshotRef>();
  for (const el of raw.elements) {
    refs.set(el.ref, el);
  }
  handle.snapshot = {
    id: snapshotId,
    url: raw.url,
    createdAt: Date.now(),
    refs,
  };
  return {
    snapshotId,
    ...raw,
  };
}

function formatSnapshotOutput(
  sessionId: string,
  snap: Awaited<ReturnType<typeof captureSemanticSnapshot>>,
  handle: BrowserSessionHandle
): string {
  const header = [
    `snapshot ok`,
    `session: ${sessionId}`,
    `snapshot_id: ${snap.snapshotId}`,
    `title: ${snap.title}`,
    `url: ${snap.url}`,
    `viewport: ${snap.viewportWidth}x${snap.viewportHeight} scroll=${snap.scrollY}/${snap.scrollHeight} tabs=${handle.pages.length} active_tab=${handle.activePageIndex} console_errors=${handle.consoleErrors.length}`,
  ];
  const elementLines = snap.elements.map((e) => {
    const attrs: string[] = [];
    if (e.value !== undefined) attrs.push(`value=${JSON.stringify(e.value)}`);
    if (e.checked !== undefined) attrs.push(`checked=${e.checked}`);
    if (e.disabled) attrs.push("disabled");
    const attrStr = attrs.length > 0 ? ` (${attrs.join(", ")})` : "";
    const labelStr = e.name ? ` ${JSON.stringify(e.name)}` : "";
    return `- [ref=${e.ref}] ${e.role}${labelStr}${attrStr}`;
  });
  const body =
    elementLines.length > 0
      ? `elements (${elementLines.length}):\n${elementLines.join("\n")}`
      : "elements (0): (no visible interactive elements found; try action=extract or action=screenshot)";
  return `${header.join("\n")}\n\n${body}`;
}

const lastBrowserStateFingerprints = new Map<string, string>();

/** 侧边栏快照的 ref 表（与 Playwright 会话的 handle.snapshot 语义一致，按 session 隔离）。 */
const sidebarSnapshots = new Map<string, { id: string; url: string; refs: Map<string, BrowserSnapshotRef> }>();

function clearSidebarSnapshot(sessionId: string): void {
  sidebarSnapshots.delete(sessionId);
}

function resolveSidebarSelector(
  sessionId: string,
  args: { ref?: string; snapshot_id?: string; selector?: string }
): { selector: string; label: string } | { error: ToolResult } {
  const ref = String(args.ref ?? "").trim();
  const selector = String(args.selector ?? "").trim();
  if (ref) {
    const snap = sidebarSnapshots.get(sessionId);
    if (!snap) {
      return {
        error: toolError(
          "BROWSER_ACT_STALE_REF",
          `No active snapshot for ref "${ref}". Call browser_act action=snapshot first.`
        ),
      };
    }
    const requestedSnapId = String(args.snapshot_id ?? "").trim();
    if (requestedSnapId && requestedSnapId !== snap.id) {
      return {
        error: toolError(
          "BROWSER_ACT_STALE_REF",
          `snapshot_id "${requestedSnapId}" is stale (current: "${snap.id}"). Call browser_act action=snapshot to refresh.`
        ),
      };
    }
    const entry = snap.refs.get(ref);
    if (!entry) {
      return {
        error: toolError(
          "BROWSER_ACT_STALE_REF",
          `Ref "${ref}" not found in current snapshot (${snap.id}). Call browser_act action=snapshot to refresh.`
        ),
      };
    }
    return { selector: `[data-qling-ref="${ref}"]`, label: `ref=${ref} (${entry.role} "${entry.name}")` };
  }
  if (selector) return { selector, label: `selector=${selector}` };
  return {
    error: toolError("BROWSER_ACT_MISSING_SELECTOR", "ref (from action=snapshot) or selector is required"),
  };
}

const SIDEBAR_NAV_ACTIONS = new Set<string>(["goto", "back", "forward", "reload", "new_tab", "switch_tab"]);

function sidebarStatusLines(result: Record<string, unknown>): string {
  const tabs = Array.isArray(result.tabs) ? (result.tabs as Array<Record<string, unknown>>) : [];
  const activeIndex = Number(result.activeIndex ?? 0);
  if (tabs.length === 0) return "browser_act sidebar: (no tabs)";
  const lines = tabs.map((tab, index) => {
    const marker = index === activeIndex ? "*" : " ";
    const url = String(tab.url ?? "(blank)");
    const title = String(tab.title ?? "").trim();
    return `${marker} [${index}] ${url}${title ? ` — ${title}` : ""}`;
  });
  return `browser_act sidebar (${tabs.length} tabs):\n${lines.join("\n")}`;
}

/** 通过 SidebarBrowserBridge 在用户可见的侧边栏网页里执行动作。 */
async function runSidebarBrowserAction(
  driver: SidebarBrowserDriver,
  action: string,
  args: Parameters<typeof runBrowserAct>[0],
  sessionId: string,
  timeout: number
): Promise<ToolResult> {
  const baseParams: Record<string, unknown> = { url: String(args.url ?? "").trim() || undefined };
  let target: { selector: string; label: string } | null = null;
  if (["click", "type", "select", "hover", "wait_for", "extract", "press"].includes(action)) {
    if (String(args.ref ?? "").trim() || String(args.selector ?? "").trim()) {
      const resolved = resolveSidebarSelector(sessionId, args);
      if ("error" in resolved) return resolved.error;
      target = resolved;
    } else if (action !== "press") {
      const resolved = resolveSidebarSelector(sessionId, args);
      if ("error" in resolved) return resolved.error;
      target = resolved;
    }
  }

  const params: Record<string, unknown> = { ...baseParams };
  if (target) params.selector = target.selector;
  if (args.text !== undefined) params.text = String(args.text);
  if (args.value !== undefined) params.value = String(args.value);
  if (args.key !== undefined) params.key = String(args.key);
  if (args.direction !== undefined) params.direction = String(args.direction);
  if (args.amount !== undefined) params.amount = Number(args.amount);
  if (args.max_elements !== undefined) params.max_elements = Number(args.max_elements);
  if (args.full_page !== undefined) params.full_page = Boolean(args.full_page);
  if (args.tab_index !== undefined) params.tab_index = Number(args.tab_index);

  const result = await driver.run(action, params, { sessionId, timeoutMs: timeout });
  if (SIDEBAR_NAV_ACTIONS.has(action)) clearSidebarSnapshot(sessionId);

  const tabCount = Array.isArray(result.tabs) ? (result.tabs as unknown[]).length : 1;
  const activeIndex = Number(result.activeIndex ?? 0);

  switch (action) {
    case "status":
      return toolSuccessWithProgress(sidebarStatusLines(result), {
        domain: "research",
        actionKind: "observe",
        entityKey: "browser:status:sidebar",
      });
    case "close":
      clearSidebarSnapshot(sessionId);
      return toolSuccess("session closed (侧边栏网页保留在右侧面板，可继续人工操作)");
    case "open":
    case "goto": {
      const url = String(result.url ?? params.url ?? "");
      const title = String(result.title ?? "");
      return toolSuccessWithProgress(
        `${action === "open" ? "session open" : "goto ok"}\nsession: ${sessionId}\nbackend: sidebar\nurl: ${url}\ntitle: ${title}\nnext: call action=snapshot to inspect interactive refs`,
        recordBrowserStateProgress(sessionId, `browser:${hashBrowserState(["page", url, title])}`, {
          actionKind: "mutate",
          entityKey: url || sessionId,
        })
      );
    }
    case "snapshot": {
      const raw = result as unknown as {
        snapshotId?: string;
        url?: string;
        title?: string;
        scrollY?: number;
        scrollHeight?: number;
        viewportWidth?: number;
        viewportHeight?: number;
        elements?: BrowserSnapshotRef[];
      };
      const snapshotId = String(raw.snapshotId ?? randomUUID().slice(0, 12));
      const elements = Array.isArray(raw.elements) ? raw.elements : [];
      const refs = new Map<string, BrowserSnapshotRef>();
      for (const el of elements) {
        if (el && typeof el.ref === "string") refs.set(el.ref, el);
      }
      sidebarSnapshots.set(sessionId, { id: snapshotId, url: String(raw.url ?? ""), refs });
      const snap = {
        snapshotId,
        url: String(raw.url ?? ""),
        title: String(raw.title ?? ""),
        scrollY: Number(raw.scrollY ?? 0),
        scrollHeight: Number(raw.scrollHeight ?? 0),
        viewportWidth: Number(raw.viewportWidth ?? 0),
        viewportHeight: Number(raw.viewportHeight ?? 0),
        elements,
      };
      const pseudoHandle = {
        pages: new Array(tabCount).fill(null),
        activePageIndex: activeIndex,
        consoleErrors: [],
      } as unknown as BrowserSessionHandle;
      return toolSuccessWithProgress(formatSnapshotOutput(sessionId, snap, pseudoHandle), {
        domain: "research",
        actionKind: "observe",
        stateFingerprint: `browser:${hashBrowserState(["snap", snap.url, snap.title, snap.scrollY, JSON.stringify(snap.elements)])}`,
        stateChanged: true,
        entityKey: snap.url || sessionId,
      });
    }
    case "click":
    case "type":
    case "select":
    case "hover":
    case "press": {
      const url = String(result.url ?? "");
      const detail =
        action === "type"
          ? `\nchars: ${String(args.text ?? "").length}`
          : action === "select"
            ? `\nselected: ${JSON.stringify(result.selected ?? [])}`
            : action === "press"
              ? `\nkey: ${String(args.key ?? "")}`
              : "";
      return toolSuccessWithProgress(
        `${action} ok\nsession: ${sessionId}\nbackend: sidebar\ntarget: ${target?.label ?? "(page)"}${detail}\nurl: ${url}`,
        recordBrowserStateProgress(sessionId, `browser:${hashBrowserState([action, url, target?.label ?? "", String(args.text ?? "")])}`, {
          actionKind: "mutate",
          entityKey: `${action}:${target?.label ?? sessionId}`,
        })
      );
    }
    case "scroll": {
      return toolSuccessWithProgress(
        `scroll ok\nsession: ${sessionId}\nbackend: sidebar\ndirection: ${String(args.direction ?? "down")}\nscroll: ${Number(result.scrollY ?? 0)}/${Number(result.scrollHeight ?? 0)}`,
        recordBrowserStateProgress(
          sessionId,
          `browser:${hashBrowserState(["scroll", result.url as string, Number(result.scrollY ?? 0)])}`,
          { actionKind: "mutate", entityKey: `scroll:${String(args.direction ?? "down")}` }
        )
      );
    }
    case "extract": {
      const text = String(result.text ?? "").replace(/\n\s*\n/g, "\n\n").trim().slice(0, 12_000);
      return toolSuccessWithProgress(
        `extract ok\nsession: ${sessionId}\nbackend: sidebar\ntitle: ${String(result.title ?? "")}\nurl: ${String(result.url ?? "")}\n\n${text}`,
        recordBrowserStateProgress(
          `${sessionId}:extract`,
          `browser:${hashBrowserState(["extract", String(result.url ?? ""), text])}`,
          { actionKind: "observe", entityKey: String(result.url ?? sessionId) }
        )
      );
    }
    case "back":
    case "forward":
    case "reload": {
      const url = String(result.url ?? "");
      return toolSuccessWithProgress(
        `${action} ok\nsession: ${sessionId}\nbackend: sidebar\nurl: ${url}\ntitle: ${String(result.title ?? "")}`,
        recordBrowserStateProgress(sessionId, `browser:${hashBrowserState(["page", url])}`, {
          actionKind: "mutate",
          entityKey: url || action,
        })
      );
    }
    case "screenshot": {
      const tempPath = String(result.tempPath ?? "");
      if (!tempPath) {
        return toolError("BROWSER_ACT_SCREENSHOT_UNAVAILABLE", "侧边栏截图失败：未返回截图文件");
      }
      const { readFile, rm } = await import("node:fs/promises");
      try {
        const bytes = await readFile(tempPath);
        const store = new ContentAddressedArtifactStore(getRuntimeRootsFromEnv().fileStateDir);
        const meta = await store.put(bytes, "image/png");
        return toolSuccessWithProgress(
          `screenshot ok\nsession: ${sessionId}\nbackend: sidebar\nurl: ${String(result.url ?? "")}\npath: ${meta.path}\nsha256: ${meta.hash}\nbytes: ${meta.bytes}`,
          recordBrowserStateProgress(`${sessionId}:shot`, `browser:shot:${meta.hash}`, {
            actionKind: "observe",
            entityKey: String(result.url ?? sessionId),
          })
        );
      } finally {
        await rm(tempPath, { force: true }).catch(() => undefined);
      }
    }
    case "tabs":
      return toolSuccessWithProgress(sidebarStatusLines(result), {
        domain: "research",
        actionKind: "observe",
        entityKey: `tabs:${sessionId}`,
      });
    case "new_tab":
      return toolSuccessWithProgress(
        `new_tab ok\nsession: ${sessionId}\nbackend: sidebar\ntab_index: ${activeIndex}\nurl: ${String(result.url ?? params.url ?? "(blank)")}`,
        recordBrowserStateProgress(sessionId, `browser:${hashBrowserState(["tab", activeIndex, tabCount])}`, {
          actionKind: "mutate",
          entityKey: `tab:${activeIndex}`,
        })
      );
    case "switch_tab":
      return toolSuccessWithProgress(
        `switch_tab ok\nsession: ${sessionId}\nbackend: sidebar\ntab_index: ${activeIndex}\nurl: ${String(result.url ?? "")}`,
        recordBrowserStateProgress(sessionId, `browser:${hashBrowserState(["tab", activeIndex, String(result.url ?? "")])}`, {
          actionKind: "mutate",
          entityKey: `tab:${activeIndex}`,
        })
      );
    case "close_tab":
      return toolSuccessWithProgress(
        `close_tab ok\nsession: ${sessionId}\nbackend: sidebar\nactive_tab: ${activeIndex}\ntabs_remaining: ${tabCount}`,
        recordBrowserStateProgress(sessionId, `browser:${hashBrowserState(["tab", activeIndex, tabCount])}`, {
          actionKind: "mutate",
          entityKey: `close_tab:${sessionId}`,
        })
      );
    case "wait_for":
      return toolSuccessWithProgress(
        `wait_for ok\nsession: ${sessionId}\nbackend: sidebar\ntarget: ${target?.label ?? "(page)"}`,
        {
          domain: "research",
          actionKind: "observe",
          entityKey: `wait_for:${target?.label ?? sessionId}`,
        }
      );
    default:
      return toolError("BROWSER_ACT_INVALID_ACTION", `unsupported sidebar action: ${action}`);
  }
}


function hashBrowserState(parts: readonly (string | number | boolean | undefined)[]): string {
  return createHash("sha256").update(parts.map((p) => String(p ?? "")).join("\0")).digest("hex");
}

function recordBrowserStateProgress(
  stateKey: string,
  fingerprint: string,
  extra: Omit<ToolProgressMeta, "domain" | "stateFingerprint" | "stateChanged">
): ToolProgressMeta {
  const prev = lastBrowserStateFingerprints.get(stateKey);
  const stateChanged = prev !== fingerprint;
  lastBrowserStateFingerprints.set(stateKey, fingerprint);
  return {
    domain: "research",
    stateFingerprint: fingerprint,
    stateChanged,
    ...extra,
  };
}

function toolSuccessWithProgress(output: string, progress: ToolProgressMeta): ToolResult {
  return {
    ...toolSuccess(output),
    meta: { progress },
  };
}

export async function runBrowserAct(args: {
  action?: string;
  session?: string;
  url?: string;
  ref?: string;
  snapshot_id?: string;
  selector?: string;
  text?: string;
  value?: string;
  key?: string;
  direction?: string;
  amount?: number;
  max_elements?: number;
  tab_index?: number;
  viewport?: string;
  width?: number;
  height?: number;
  full_page?: boolean;
  clear_console?: boolean;
  backend?: string;
  timeout_ms?: number;
}): Promise<ToolResult> {
  if (!isBrowserActEnabled()) {
    return toolError(
      "BROWSER_ACT_DISABLED",
      "browser_act 已通过 QLING_BROWSER_ACT 关闭。移除或设为 1 即可恢复；网页搜索用 deepseek_search，只读页面用 deepseek_fetch、url_fetch 或 browser_fetch。见 docs/web-routing.md",
      { category: "permission" }
    );
  }

  const action = String(args.action ?? "").trim().toLowerCase() as BrowserActAction;
  if (!ALLOWED_ACTIONS.includes(action)) {
    return toolError(
      "BROWSER_ACT_INVALID_ACTION",
      `action must be one of: ${ALLOWED_ACTIONS.join(", ")}`
    );
  }

  const sessionId = normalizeSessionId(args.session);
  const timeout = parseTimeout(args.timeout_ms);
  const pool = getBrowserSessionPool();
  const guard = guardConfigFromEnv();
  const requestGuard = (url: string) => allowBrowserRequest(url);
  let openedForAction = false;
  let activeHandle: BrowserSessionHandle | undefined;

  try {
    // 双引擎路由：桌面宿主在线时优先驱动用户可见的侧边栏 <webview>，
    // 桥不可用（无渲染进程/超时）则无感降级回 Playwright。
    const backend = String(args.backend ?? "auto").trim().toLowerCase();
    const sidebarActionable = SIDEBAR_BROWSER_ACTIONS.has(action) && backend !== "playwright";
    const driver = sidebarDriver;
    if (sidebarActionable && driver && driver.isAvailable()) {
      const sidebarUrl = String(args.url ?? "").trim();
      if (sidebarUrl) {
        const blocked = await guardUrl(sidebarUrl);
        if (blocked) return blocked;
        await appendGuardAudit(guard, {
          tool: "browser_act",
          action: "allow",
          category: "network",
          target: sidebarUrl,
        });
      }
      try {
        return await runSidebarBrowserAction(driver, action, args, sessionId, timeout);
      } catch (err) {
        if (!(err instanceof SidebarBridgeUnavailableError)) {
          const message = err instanceof Error ? err.message : String(err);
          return toolError("BROWSER_ACT_FAILED", `browser_act(${action}) failed on sidebar backend: ${message}`, {
            category: "runtime",
          });
        }
        // 桥失效：继续走 Playwright，输出里说明已降级
        clearSidebarSnapshot(sessionId);
      }
    }

    if (action === "status") {
      await pool.sweepIdle();
      const list = pool.list();
      const statusFp = `browser:${hashBrowserState(["status", ...list.map((s) => `${s.id}:${s.lastUrl}:${s.tabs}`)])}`;
      const statusProgress = recordBrowserStateProgress("__status__", statusFp, {
        actionKind: "observe",
        entityKey: "browser:status",
      });
      if (list.length === 0) {
        return toolSuccessWithProgress("browser_act sessions: (none)", statusProgress);
      }
      const lines = list.map(
        (s) =>
          `- ${s.id}: url=${s.lastUrl || "(blank)"} tabs=${s.tabs} idle=${Math.round(s.idleMs / 1000)}s age=${Math.round(s.ageMs / 1000)}s`
      );
      return toolSuccessWithProgress(
        `browser_act sessions (${list.length}):\n${lines.join("\n")}`,
        statusProgress
      );
    }

    if (action === "close") {
      const ok = await pool.close(sessionId);
      for (const key of [sessionId, `${sessionId}:extract`, `${sessionId}:shot`, `${sessionId}:console`]) {
        lastBrowserStateFingerprints.delete(key);
      }
      return toolSuccessWithProgress(
        ok ? `session closed: ${sessionId}` : `session not found: ${sessionId}`,
        {
          domain: "research",
          actionKind: "mutate",
          stateChanged: ok,
          entityKey: `browser:close:${sessionId}`,
        }
      );
    }

    // open / goto / 交互动作需要会话
    if (action === "open") {
      if (args.url) {
        const blocked = await guardUrl(String(args.url).trim());
        if (blocked) return blocked;
      }
      const existed = pool.has(sessionId);
      const handle = await pool.open(sessionId, requestGuard);
      activeHandle = handle;
      openedForAction = !existed;
      if (args.url) {
        const rawUrl = String(args.url).trim();
        await handle.page.goto(rawUrl, { waitUntil: "domcontentloaded", timeout });
        handle.snapshot = null;
        pool.touch(sessionId, rawUrl);
        const title = await handle.page.title();
        return toolSuccessWithProgress(
          `session open: ${sessionId}\ngoto: ${rawUrl}\ntitle: ${title}`,
          recordBrowserStateProgress(
            sessionId,
            `browser:${hashBrowserState(["page", rawUrl, title])}`,
            { actionKind: "mutate", entityKey: rawUrl }
          )
        );
      }
      return toolSuccessWithProgress(
        `session open: ${sessionId}\nurl: (blank — use action=goto next)`,
        recordBrowserStateProgress(
          sessionId,
          `browser:${hashBrowserState(["open", sessionId, "blank"])}`,
          { actionKind: "mutate", entityKey: `browser:open:${sessionId}` }
        )
      );
    }

    // 需要 page 的动作
    if (action === "goto" && !String(args.url ?? "").trim()) {
      return toolError("BROWSER_ACT_MISSING_URL", "url is required for goto");
    }

    const navigationUrl = String(args.url ?? "").trim();
    if (navigationUrl) {
      const blocked = await guardUrl(navigationUrl);
      if (blocked) return blocked;
    }

    let handle = pool.get(sessionId);
    if (!handle) {
      if (action === "goto" || args.url) {
        // 自动 open
        handle = await pool.open(sessionId, requestGuard);
        openedForAction = true;
      } else {
        return toolError(
          "BROWSER_ACT_NO_SESSION",
          `无会话 "${sessionId}"。请先 browser_act action=open 或 action=goto url=...（session 默认 default）`
        );
      }
    } else {
      handle = await pool.open(sessionId, requestGuard);
    }
    activeHandle = handle;

    if (action === "goto") {
      const rawUrl = navigationUrl;
      await handle.page.goto(rawUrl, { waitUntil: "domcontentloaded", timeout });
      handle.snapshot = null;
      pool.touch(sessionId, rawUrl);
      const title = await handle.page.title();
      await appendGuardAudit(guard, {
        tool: "browser_act",
        action: "allow",
        category: "network",
        target: rawUrl,
      });
      return toolSuccessWithProgress(
        `goto ok\nsession: ${sessionId}\nurl: ${rawUrl}\ntitle: ${title}\nnext: call action=snapshot to inspect interactive refs`,
        recordBrowserStateProgress(
          sessionId,
          `browser:${hashBrowserState(["page", rawUrl, title])}`,
          { actionKind: "mutate", entityKey: rawUrl }
        )
      );
    }

    // 可选：交互动作若带 url 则先导航
    if (
      args.url &&
      ["snapshot", "click", "type", "select", "hover", "scroll", "wait_for", "extract", "press", "screenshot"].includes(
        action
      )
    ) {
      const rawUrl = navigationUrl;
      await handle.page.goto(rawUrl, { waitUntil: "domcontentloaded", timeout });
      handle.snapshot = null;
      pool.touch(sessionId, rawUrl);
    }

    let output = "";
    let progress: ToolProgressMeta | undefined;
    switch (action) {
      case "snapshot": {
        const snap = await captureSemanticSnapshot(handle, parseMaxElements(args.max_elements));
        pool.touch(sessionId, snap.url);
        output = formatSnapshotOutput(sessionId, snap, handle);
        progress = recordBrowserStateProgress(
          sessionId,
          `browser:${hashBrowserState(["snap", snap.url, snap.title, snap.scrollY, JSON.stringify(snap.elements)])}`,
          { actionKind: "observe", entityKey: snap.url || sessionId }
        );
        break;
      }
      case "click": {
        const resolved = resolveTargetSelector(handle, args);
        if ("error" in resolved) return resolved.error;
        const prevUrl = handle.lastUrl;
        await handle.page.click(resolved.selector, { timeout });
        handle.snapshot = null;
        const url = typeof handle.page.url === "function" ? handle.page.url() : handle.lastUrl;
        pool.touch(sessionId, url);
        output = `click ok\nsession: ${sessionId}\ntarget: ${resolved.label}\nurl: ${url}`;
        progress = url && url !== prevUrl
          ? recordBrowserStateProgress(
              sessionId,
              `browser:${hashBrowserState(["page", url])}`,
              { actionKind: "mutate", entityKey: `click:${resolved.label}` }
            )
          : {
              domain: "research",
              actionKind: "mutate",
              entityKey: `click:${resolved.label}`,
            };
        break;
      }
      case "type": {
        const resolved = resolveTargetSelector(handle, args);
        if ("error" in resolved) return resolved.error;
        const text = String(args.text ?? "");
        await handle.page.fill(resolved.selector, text, { timeout });
        handle.snapshot = null;
        pool.touch(sessionId);
        output = `type ok\nsession: ${sessionId}\ntarget: ${resolved.label}\nchars: ${text.length}`;
        progress = {
          domain: "research",
          actionKind: "mutate",
          entityKey: `type:${resolved.label}`,
        };
        break;
      }
      case "select": {
        const resolved = resolveTargetSelector(handle, args);
        if ("error" in resolved) return resolved.error;
        const optValue = args.value !== undefined ? String(args.value) : undefined;
        const optLabel = args.text !== undefined ? String(args.text) : undefined;
        if (optValue === undefined && optLabel === undefined) {
          return toolError("BROWSER_ACT_MISSING_VALUE", "value or text (option label) is required for select");
        }
        const option = optValue !== undefined ? { value: optValue } : { label: optLabel! };
        const selected = await handle.page.selectOption(resolved.selector, option, { timeout });
        handle.snapshot = null;
        pool.touch(sessionId);
        output = `select ok\nsession: ${sessionId}\ntarget: ${resolved.label}\nselected: ${JSON.stringify(selected)}`;
        progress = {
          domain: "research",
          actionKind: "mutate",
          entityKey: `select:${resolved.label}`,
        };
        break;
      }
      case "hover": {
        const resolved = resolveTargetSelector(handle, args);
        if ("error" in resolved) return resolved.error;
        await handle.page.hover(resolved.selector, { timeout });
        pool.touch(sessionId);
        output = `hover ok\nsession: ${sessionId}\ntarget: ${resolved.label}`;
        progress = {
          domain: "research",
          actionKind: "mutate",
          entityKey: `hover:${resolved.label}`,
        };
        break;
      }
      case "scroll": {
        const direction = String(args.direction ?? "down").trim().toLowerCase();
        if (!["up", "down", "top", "bottom"].includes(direction)) {
          return toolError("BROWSER_ACT_INVALID_DIRECTION", "direction must be up | down | top | bottom");
        }
        const rawAmount = Number(args.amount ?? 600);
        const amount = Number.isFinite(rawAmount) && rawAmount > 0 ? Math.min(10_000, Math.floor(rawAmount)) : 600;
        const pos = await handle.page.evaluate(
          ({ dir, px }: { dir: string; px: number }) => {
            const win = (globalThis as any).window;
            const doc = (globalThis as any).document;
            if (dir === "top") win.scrollTo(0, 0);
            else if (dir === "bottom") win.scrollTo(0, doc.documentElement?.scrollHeight || doc.body?.scrollHeight || 0);
            else if (dir === "up") win.scrollBy(0, -px);
            else win.scrollBy(0, px);
            return {
              scrollY: Math.round(win.scrollY || 0),
              scrollHeight: Math.round(doc.documentElement?.scrollHeight || doc.body?.scrollHeight || 0),
            };
          },
          { dir: direction, px: amount }
        );
        handle.snapshot = null;
        pool.touch(sessionId);
        output = `scroll ok\nsession: ${sessionId}\ndirection: ${direction}\nscroll: ${pos.scrollY}/${pos.scrollHeight}`;
        progress = recordBrowserStateProgress(
          sessionId,
          `browser:${hashBrowserState(["scroll", handle.lastUrl, pos.scrollY, pos.scrollHeight])}`,
          { actionKind: "mutate", entityKey: `scroll:${direction}` }
        );
        break;
      }
      case "wait_for": {
        const resolved = resolveTargetSelector(handle, args);
        if ("error" in resolved) return resolved.error;
        await handle.page.waitForSelector(resolved.selector, { timeout });
        pool.touch(sessionId);
        output = `wait_for ok\nsession: ${sessionId}\ntarget: ${resolved.label}`;
        progress = {
          domain: "research",
          actionKind: "observe",
          entityKey: `wait_for:${resolved.label}`,
        };
        break;
      }
      case "extract": {
        let text: string;
        if (String(args.ref ?? "").trim() || String(args.selector ?? "").trim()) {
          const resolved = resolveTargetSelector(handle, args);
          if ("error" in resolved) return resolved.error;
          text = await handle.page.locator(resolved.selector).innerText({ timeout });
        } else {
          text = await handle.page.evaluate(() => (globalThis as any).document.body?.innerText ?? "");
        }
        const cleaned = text.replace(/\n\s*\n/g, "\n\n").trim().slice(0, 12_000);
        const title = await handle.page.title();
        const url = handle.page.url();
        pool.touch(sessionId, url);
        output = `extract ok\nsession: ${sessionId}\ntitle: ${title}\nurl: ${url}\n\n${cleaned}`;
        progress = recordBrowserStateProgress(
          `${sessionId}:extract`,
          `browser:${hashBrowserState(["extract", url, cleaned])}`,
          { actionKind: "observe", entityKey: url || sessionId }
        );
        break;
      }
      case "press": {
        const key = String(args.key ?? "").trim();
        if (!key) {
          return toolError("BROWSER_ACT_MISSING_KEY", "key is required for press");
        }
        if (String(args.ref ?? "").trim() || String(args.selector ?? "").trim()) {
          const resolved = resolveTargetSelector(handle, args);
          if ("error" in resolved) return resolved.error;
          await handle.page.focus(resolved.selector, { timeout });
        }
        await handle.page.keyboard.press(key);
        handle.snapshot = null;
        pool.touch(sessionId);
        output = `press ok\nsession: ${sessionId}\nkey: ${key}`;
        progress = {
          domain: "research",
          actionKind: "mutate",
          entityKey: `press:${key}`,
        };
        break;
      }
      case "back": {
        await handle.page.goBack({ waitUntil: "domcontentloaded", timeout });
        handle.snapshot = null;
        const url = handle.page.url();
        const title = await handle.page.title();
        pool.touch(sessionId, url);
        output = `back ok\nsession: ${sessionId}\nurl: ${url}\ntitle: ${title}`;
        progress = recordBrowserStateProgress(
          sessionId,
          `browser:${hashBrowserState(["page", url, title])}`,
          { actionKind: "mutate", entityKey: url || "back" }
        );
        break;
      }
      case "forward": {
        await handle.page.goForward({ waitUntil: "domcontentloaded", timeout });
        handle.snapshot = null;
        const url = handle.page.url();
        const title = await handle.page.title();
        pool.touch(sessionId, url);
        output = `forward ok\nsession: ${sessionId}\nurl: ${url}\ntitle: ${title}`;
        progress = recordBrowserStateProgress(
          sessionId,
          `browser:${hashBrowserState(["page", url, title])}`,
          { actionKind: "mutate", entityKey: url || "forward" }
        );
        break;
      }
      case "reload": {
        await handle.page.reload({ waitUntil: "domcontentloaded", timeout });
        handle.snapshot = null;
        const url = handle.page.url();
        const title = await handle.page.title();
        pool.touch(sessionId, url);
        output = `reload ok\nsession: ${sessionId}\nurl: ${url}\ntitle: ${title}`;
        progress = recordBrowserStateProgress(
          sessionId,
          `browser:${hashBrowserState(["page", url, title])}`,
          { actionKind: "mutate", entityKey: url || "reload" }
        );
        break;
      }
      case "screenshot": {
        const artifact = await saveScreenshotArtifact(handle, Boolean(args.full_page));
        if (!artifact) {
          return toolError("BROWSER_ACT_SCREENSHOT_UNAVAILABLE", "page.screenshot is unavailable on this session");
        }
        const url = typeof handle.page.url === "function" ? handle.page.url() : handle.lastUrl;
        pool.touch(sessionId, url);
        output = `screenshot ok\nsession: ${sessionId}\nurl: ${url}\npath: ${artifact.path}\nsha256: ${artifact.sha256}\nbytes: ${artifact.bytes}`;
        progress = recordBrowserStateProgress(
          `${sessionId}:shot`,
          `browser:shot:${artifact.sha256}`,
          { actionKind: "observe", entityKey: url || sessionId }
        );
        break;
      }
      case "tabs": {
        const lines: string[] = [];
        for (let i = 0; i < handle.pages.length; i++) {
          const p = handle.pages[i]!;
          const url = typeof p.url === "function" ? p.url() : "(unknown)";
          const title = typeof p.title === "function" ? await p.title().catch(() => "") : "";
          const marker = i === handle.activePageIndex ? "*" : " ";
          lines.push(`${marker} [${i}] ${url}${title ? ` — ${title}` : ""}`);
        }
        pool.touch(sessionId);
        output = `tabs (${handle.pages.length}):\n${lines.join("\n")}`;
        progress = {
          domain: "research",
          actionKind: "observe",
          stateFingerprint: `browser:${hashBrowserState(["tabs", handle.activePageIndex, lines.join("\n")])}`,
          entityKey: `tabs:${sessionId}`,
        };
        break;
      }
      case "new_tab": {
        const idx = await pool.newTab(handle);
        if (navigationUrl) {
          await handle.page.goto(navigationUrl, { waitUntil: "domcontentloaded", timeout });
          pool.touch(sessionId, navigationUrl);
        }
        output = `new_tab ok\nsession: ${sessionId}\ntab_index: ${idx}\nurl: ${navigationUrl || "(blank)"}`;
        progress = recordBrowserStateProgress(
          sessionId,
          `browser:${hashBrowserState(["tab", idx, handle.pages.length, navigationUrl])}`,
          { actionKind: "mutate", entityKey: navigationUrl || `tab:${idx}` }
        );
        break;
      }
      case "switch_tab": {
        const idx = Number(args.tab_index);
        if (!pool.switchTab(handle, idx)) {
          return toolError(
            "BROWSER_ACT_INVALID_TAB",
            `tab_index ${args.tab_index} out of range (0..${Math.max(0, handle.pages.length - 1)})`
          );
        }
        const url = typeof handle.page.url === "function" ? handle.page.url() : "";
        output = `switch_tab ok\nsession: ${sessionId}\ntab_index: ${idx}\nurl: ${url}`;
        progress = recordBrowserStateProgress(
          sessionId,
          `browser:${hashBrowserState(["tab", idx, handle.pages.length, url])}`,
          { actionKind: "mutate", entityKey: url || `tab:${idx}` }
        );
        break;
      }
      case "close_tab": {
        const idx = args.tab_index !== undefined ? Number(args.tab_index) : undefined;
        const ok = await pool.closeTab(handle, idx);
        if (!ok) {
          return toolError(
            "BROWSER_ACT_CLOSE_TAB_FAILED",
            "cannot close tab (invalid index or last remaining tab — use action=close to close session)"
          );
        }
        output = `close_tab ok\nsession: ${sessionId}\nactive_tab: ${handle.activePageIndex}\ntabs_remaining: ${handle.pages.length}`;
        progress = recordBrowserStateProgress(
          sessionId,
          `browser:${hashBrowserState(["tab", handle.activePageIndex, handle.pages.length])}`,
          { actionKind: "mutate", entityKey: `close_tab:${sessionId}` }
        );
        break;
      }
      case "resize": {
        const presetKey = String(args.viewport ?? "").trim().toLowerCase();
        const preset = presetKey ? VIEWPORT_PRESETS[presetKey] : undefined;
        const width = preset?.width ?? Number(args.width);
        const height = preset?.height ?? Number(args.height);
        if (!Number.isFinite(width) || !Number.isFinite(height) || width < 200 || height < 200 || width > 4096 || height > 4096) {
          return toolError(
            "BROWSER_ACT_INVALID_VIEWPORT",
            "provide viewport preset (desktop|mobile|tablet) or valid width & height (200..4096)"
          );
        }
        await handle.page.setViewportSize({ width: Math.floor(width), height: Math.floor(height) });
        handle.snapshot = null;
        pool.touch(sessionId);
        output = `resize ok\nsession: ${sessionId}\nviewport: ${Math.floor(width)}x${Math.floor(height)}`;
        progress = recordBrowserStateProgress(
          sessionId,
          `browser:${hashBrowserState(["resize", Math.floor(width), Math.floor(height)])}`,
          { actionKind: "mutate", entityKey: `resize:${Math.floor(width)}x${Math.floor(height)}` }
        );
        break;
      }
      case "console": {
        const errors = handle.consoleErrors.slice();
        if (args.clear_console) {
          handle.consoleErrors.length = 0;
        }
        pool.touch(sessionId);
        if (errors.length === 0) {
          output = `console ok\nsession: ${sessionId}\nerrors: (none)`;
        } else {
          const lines = errors.map((e) => `- [${e.type}] ${e.text}`);
          output = `console ok\nsession: ${sessionId}\nerrors (${errors.length}):\n${lines.join("\n")}`;
        }
        progress = recordBrowserStateProgress(
          `${sessionId}:console`,
          `browser:${hashBrowserState(["console", errors.map((e) => `${e.type}:${e.text}`).join("\n")])}`,
          { actionKind: "observe", entityKey: `console:${sessionId}` }
        );
        break;
      }
      default:
        return toolError("BROWSER_ACT_INVALID_ACTION", `unsupported action: ${action}`);
    }

    await appendGuardAudit(guard, {
      tool: "browser_act",
      action: "allow",
      category: "network",
      target: handle.lastUrl || sessionId,
    });
    return progress ? toolSuccessWithProgress(output, progress) : toolSuccess(output);
  } catch (err) {
    if (openedForAction) {
      await pool.close(sessionId).catch(() => undefined);
    }
    const baseMsg = err instanceof Error ? err.message : String(err);
    // grok-build pattern: preserve diagnostic context (URL, recent console errors, failure screenshot) on failed browser actions
    const diagParts: string[] = [`browser_act(${action}) failed: ${baseMsg}`];
    if (!openedForAction && activeHandle) {
      try {
        const curUrl = typeof activeHandle.page.url === "function" ? activeHandle.page.url() : "";
        if (curUrl) diagParts.push(`url: ${curUrl}`);
        const recent = activeHandle.consoleErrors.slice(-3);
        if (recent.length > 0) {
          diagParts.push(`recent_errors: ${recent.map((e) => `[${e.type}] ${e.text}`).join(" | ")}`);
        }
        const failShot = await saveScreenshotArtifact(activeHandle, false).catch(() => null);
        if (failShot) {
          diagParts.push(`failure_screenshot: ${failShot.path}`);
        }
      } catch {
        // never fail error reporting
      }
    }
    return toolError("BROWSER_ACT_FAILED", diagParts.join("\n"));
  }
}
