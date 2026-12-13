// ============================================================
// Qling Desktop — 侧边栏浏览器与 Playwright 共用的页面内脚本
// 同一份函数源码既用于 Playwright evaluate，也用于 webview.executeJavaScript，
// 保证「同构语义快照」与动作语义不会在两个引擎之间漂移。
// 约束：本文件导出的页面函数必须自包含（不得引用模块作用域），
// 因为它们会被序列化成字符串注入页面执行。
// ============================================================

export interface SidebarSnapshotElement {
  ref: string;
  role: string;
  name: string;
  tag: string;
  value?: string;
  disabled?: boolean;
  checked?: boolean;
}

export interface SidebarSnapshotResult {
  url: string;
  title: string;
  scrollY: number;
  scrollHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  elements: SidebarSnapshotElement[];
}

/** 扫描可见交互节点并打上 data-qling-ref 标记，返回与 Playwright 版同构的快照。 */
export function collectInteractiveElements(limit: number): SidebarSnapshotResult {
  const doc = (globalThis as any).document;
  const win = (globalThis as any).window;
  const previous = doc.querySelectorAll("[data-qling-ref]");
  const selected: any[] = [];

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
  const results: SidebarSnapshotElement[] = [];
  const cap = Number(limit) > 0 ? Math.floor(Number(limit)) : 120;

  let counter = 0;
  for (const el of nodes) {
    if (seen.has(el)) continue;
    seen.add(el);
    if (counter >= cap) break;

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
    selected.push(el);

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
    const name = (ariaLabel || inner || placeholder || el.getAttribute("name") || el.id || "").slice(0, 120);

    const item: SidebarSnapshotElement = { ref, role, name, tag };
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

  const snapshot = {
    url: String(win.location?.href || ""),
    title: String(doc.title || ""),
    scrollY: Math.round(win.scrollY || 0),
    scrollHeight: Math.round(doc.documentElement?.scrollHeight || doc.body?.scrollHeight || 0),
    viewportWidth: Math.round(win.innerWidth || 0),
    viewportHeight: Math.round(win.innerHeight || 0),
    elements: results,
  };
  previous.forEach((el: any) => el.removeAttribute("data-qling-ref"));
  selected.forEach((el, i) => el.setAttribute("data-qling-ref", results[i].ref));
  return snapshot;
}

export type BrowserPageAction =
  | "click"
  | "type"
  | "select"
  | "hover"
  | "press"
  | "scroll"
  | "extract";

export interface BrowserPageActionParams {
  selector?: string;
  text?: string;
  value?: string;
  label?: string;
  key?: string;
  direction?: string;
  amount?: number;
  /** 点击/输入前的可视化定位（青瓷高亮 + 平滑滚动到视口中央）。 */
  highlight?: boolean;
  highlightMs?: number;
}

export interface BrowserPageActionResult {
  ok: boolean;
  error?: string;
  url?: string;
  title?: string;
  scrollY?: number;
  scrollHeight?: number;
  text?: string;
  selected?: string[];
}

/** 页面内执行单个动作；与 Playwright 分支保持同样的动作语义。 */
export function performPageAction(
  action: BrowserPageAction,
  params: BrowserPageActionParams
): BrowserPageActionResult {
  const doc = (globalThis as any).document;
  const win = (globalThis as any).window;

  const describe = (result: BrowserPageActionResult): BrowserPageActionResult => ({
    ...result,
    url: String(win.location?.href || ""),
    title: String(doc.title || ""),
    scrollY: Math.round(win.scrollY || 0),
    scrollHeight: Math.round(doc.documentElement?.scrollHeight || doc.body?.scrollHeight || 0),
  });

  const resolve = (selector: string | undefined): any => {
    if (!selector) return null;
    try {
      return doc.querySelector(selector);
    } catch {
      return null;
    }
  };

  const highlight = (el: any): void => {
    if (!el || params.highlight === false) return;
    const ms = Number(params.highlightMs) > 0 ? Number(params.highlightMs) : 280;
    const previousOutline = el.style.outline;
    const previousOffset = el.style.outlineOffset;
    el.style.outline = "2px solid #0f766e";
    el.style.outlineOffset = "2px";
    win.setTimeout(() => {
      el.style.outline = previousOutline;
      el.style.outlineOffset = previousOffset;
    }, ms);
  };

  try {
    if (action === "click") {
      const el = resolve(params.selector);
      if (!el) return describe({ ok: false, error: `element not found: ${params.selector ?? ""}` });
      if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center", behavior: "smooth" });
      highlight(el);
      if (typeof el.click === "function") {
        el.click();
      } else {
        el.dispatchEvent(new (win.MouseEvent || win.Event)("click", { bubbles: true, cancelable: true }));
      }
      return describe({ ok: true });
    }

    if (action === "type") {
      const el = resolve(params.selector);
      if (!el) return describe({ ok: false, error: `element not found: ${params.selector ?? ""}` });
      if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center", behavior: "smooth" });
      highlight(el);
      if (typeof el.focus === "function") el.focus();
      const text = String(params.text ?? "");
      if ("value" in el) {
        el.value = text;
        el.dispatchEvent(new win.Event("input", { bubbles: true }));
        el.dispatchEvent(new win.Event("change", { bubbles: true }));
      } else if (el.isContentEditable) {
        el.textContent = text;
        el.dispatchEvent(new win.Event("input", { bubbles: true }));
      } else {
        return describe({ ok: false, error: "target is not an editable element" });
      }
      return describe({ ok: true });
    }

    if (action === "select") {
      const el = resolve(params.selector);
      if (!el || String(el.tagName || "").toLowerCase() !== "select") {
        return describe({ ok: false, error: `select element not found: ${params.selector ?? ""}` });
      }
      highlight(el);
      const wantValue = params.value !== undefined ? String(params.value) : undefined;
      const wantLabel = params.label !== undefined ? String(params.label) : undefined;
      const options = Array.from(el.options || []) as any[];
      const match = options.find((opt: any) =>
        wantValue !== undefined ? String(opt.value) === wantValue : String(opt.text ?? "").trim() === wantLabel
      );
      if (!match) {
        return describe({
          ok: false,
          error: `option not found (${wantValue !== undefined ? `value=${wantValue}` : `label=${wantLabel}`})`,
        });
      }
      el.value = match.value;
      el.dispatchEvent(new win.Event("input", { bubbles: true }));
      el.dispatchEvent(new win.Event("change", { bubbles: true }));
      return describe({ ok: true, selected: [String(match.value)] });
    }

    if (action === "hover") {
      const el = resolve(params.selector);
      if (!el) return describe({ ok: false, error: `element not found: ${params.selector ?? ""}` });
      if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center", behavior: "smooth" });
      highlight(el);
      el.dispatchEvent(new win.MouseEvent("mouseover", { bubbles: true, cancelable: true, view: win }));
      el.dispatchEvent(new win.MouseEvent("mouseenter", { bubbles: true, cancelable: true, view: win }));
      el.dispatchEvent(new win.MouseEvent("mousemove", { bubbles: true, cancelable: true, view: win }));
      return describe({ ok: true });
    }

    if (action === "press") {
      const el = params.selector ? resolve(params.selector) : doc.activeElement || doc.body;
      if (!el) return describe({ ok: false, error: "no focusable target for press" });
      if (params.selector && typeof el.focus === "function") el.focus();
      const key = String(params.key ?? "");
      const init = { key, bubbles: true, cancelable: true, view: win };
      el.dispatchEvent(new win.KeyboardEvent("keydown", init));
      el.dispatchEvent(new win.KeyboardEvent("keyup", init));
      return describe({ ok: true });
    }

    if (action === "scroll") {
      const dir = String(params.direction ?? "down");
      const px = Number(params.amount) > 0 ? Number(params.amount) : 600;
      if (dir === "top") win.scrollTo(0, 0);
      else if (dir === "bottom")
        win.scrollTo(0, doc.documentElement?.scrollHeight || doc.body?.scrollHeight || 0);
      else if (dir === "up") win.scrollBy(0, -px);
      else win.scrollBy(0, px);
      return describe({ ok: true });
    }

    if (action === "extract") {
      const el = params.selector ? resolve(params.selector) : doc.body;
      if (!el) return describe({ ok: false, error: `element not found: ${params.selector ?? ""}` });
      return describe({ ok: true, text: String(el.innerText ?? el.textContent ?? "") });
    }

    return describe({ ok: false, error: `unsupported page action: ${action}` });
  } catch (err) {
    return describe({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

/** 把自包含的页面函数序列化成可在 webview 中执行的表达式。 */
export function pageScript(fn: (...args: any[]) => unknown, args: readonly unknown[] = []): string {
  return `(${fn.toString()})(${args.map((arg) => JSON.stringify(arg ?? null)).join(",")})`;
}

export function snapshotScript(maxElements: number): string {
  return pageScript(collectInteractiveElements, [maxElements]);
}

export function pageActionScript(action: BrowserPageAction, params: BrowserPageActionParams): string {
  return pageScript(performPageAction, [action, params]);
}

/** 用户可见的中断提示：Agent 正在该网页上操作。 */
export const SIDEBAR_AGENT_STATUS_LABEL = "Agent 正在操作此页面";
