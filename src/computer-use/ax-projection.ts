// ============================================================
// 轻灵 - HCU 紧凑 AX 树投影与结构化 Diff（agent-runtime 层）
// 降低桌面 UI 观察 Token 消耗，并提供帧间元素变化增量。
// ============================================================

import type { ComputerUseBbox } from "./telemetry.js";

export interface AxElementSummary {
  index: number;
  role: string;
  label: string;
  enabled: boolean;
  value?: string;
  focused?: boolean;
  checked?: boolean;
  bbox?: ComputerUseBbox;
  center?: { x: number; y: number };
}

export interface AxDiffChange {
  index: number;
  role: string;
  label: string;
  changes: string[];
}

export interface AxDiffResult {
  added: AxElementSummary[];
  removed: AxElementSummary[];
  changed: AxDiffChange[];
  unchangedCount: number;
}

function formatOneElement(el: AxElementSummary): string {
  const labelText = el.label ? `"${el.label.replace(/\s+/g, " ").slice(0, 64)}"` : '""';
  const coord = el.center ? ` @${el.center.x},${el.center.y}` : "";
  const flags: string[] = [];
  if (el.value !== undefined && el.value !== "") {
    flags.push(`val="${el.value.replace(/\s+/g, " ").slice(0, 40)}"`);
  }
  if (el.focused) flags.push("*focused");
  if (el.checked !== undefined) flags.push(el.checked ? "[checked]" : "[unchecked]");
  if (!el.enabled) flags.push("(disabled)");
  const suffix = flags.length > 0 ? ` ${flags.join(" ")}` : "";
  return `[#${el.index} ${el.role || "node"} ${labelText}${coord}${suffix}]`;
}

export function projectCompactAxTree(
  elements: AxElementSummary[],
  options: { maxItems?: number } = {}
): string {
  if (!Array.isArray(elements) || elements.length === 0) return "";
  const limit = Math.max(1, Math.floor(options.maxItems ?? 120));
  const sliced = elements.slice(0, limit);
  const lines = sliced.map(formatOneElement);
  if (elements.length > limit) {
    lines.push(`... (+${elements.length - limit} more elements)`);
  }
  return lines.join("\n");
}

function elementKey(el: AxElementSummary): string {
  return `${el.index}:${el.role}:${el.label}`;
}

export function computeAxTreeDiff(
  prev: AxElementSummary[],
  next: AxElementSummary[]
): AxDiffResult {
  const prevByIndex = new Map<number, AxElementSummary>();
  for (const el of prev) prevByIndex.set(el.index, el);

  const nextByIndex = new Map<number, AxElementSummary>();
  for (const el of next) nextByIndex.set(el.index, el);

  const added: AxElementSummary[] = [];
  const removed: AxElementSummary[] = [];
  const changed: AxDiffChange[] = [];
  let unchangedCount = 0;

  for (const el of next) {
    const old = prevByIndex.get(el.index);
    if (!old) {
      added.push(el);
      continue;
    }
    if (elementKey(old) === elementKey(el)) {
      const deltas: string[] = [];
      if (old.value !== el.value) deltas.push(`value:${old.value ?? ""}->${el.value ?? ""}`);
      if (old.enabled !== el.enabled) deltas.push(`enabled:${old.enabled}->${el.enabled}`);
      if (Boolean(old.focused) !== Boolean(el.focused)) {
        deltas.push(`focused:${Boolean(old.focused)}->${Boolean(el.focused)}`);
      }
      if (old.checked !== el.checked) deltas.push(`checked:${String(old.checked)}->${String(el.checked)}`);
      if (
        old.center?.x !== el.center?.x ||
        old.center?.y !== el.center?.y
      ) {
        deltas.push(
          `center:${old.center ? `${old.center.x},${old.center.y}` : "?"}->${
            el.center ? `${el.center.x},${el.center.y}` : "?"
          }`
        );
      }
      if (deltas.length > 0) {
        changed.push({ index: el.index, role: el.role, label: el.label, changes: deltas });
      } else {
        unchangedCount += 1;
      }
    } else {
      const deltas: string[] = [];
      if (old.role !== el.role) deltas.push(`role:${old.role}->${el.role}`);
      if (old.label !== el.label) deltas.push(`label:${old.label}->${el.label}`);
      if (old.value !== el.value) deltas.push(`value:${old.value ?? ""}->${el.value ?? ""}`);
      changed.push({ index: el.index, role: el.role, label: el.label, changes: deltas });
    }
  }

  for (const el of prev) {
    if (!nextByIndex.has(el.index)) {
      removed.push(el);
    }
  }

  return { added, removed, changed, unchangedCount };
}

export function formatCompactAxDiff(diff: AxDiffResult): string {
  const lines: string[] = [];
  for (const el of diff.added) lines.push(`+ ${formatOneElement(el)}`);
  for (const el of diff.removed) lines.push(`- ${formatOneElement(el)}`);
  for (const ch of diff.changed) {
    lines.push(`~ [#${ch.index} ${ch.role} "${ch.label}"] (${ch.changes.join(", ")})`);
  }
  lines.push(`(unchanged: ${diff.unchangedCount})`);
  return lines.join("\n");
}
