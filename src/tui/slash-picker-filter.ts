// ============================================================
// 轻灵 - TUI 斜杠命令分组与模糊过滤（从 streaming-tui.ts 抽出）
// presentation 层
// ============================================================

import type { OptionPickerItem } from "./overlay-panel.js";

/**
 * 按目录分组并插入不可选中的 section 标题行。
 * 搜索时由 filterSlashItems 丢弃 section，只保留命中的命令。
 */
export function groupSlashItems(items: OptionPickerItem[]): OptionPickerItem[] {
  const order = ["常用", "上下文", "Git", "记忆", "连接器", "高级"];
  const groups = new Map<string, OptionPickerItem[]>();
  for (const item of items) {
    const key = item.tag || "其他";
    const bucket = groups.get(key);
    if (bucket) bucket.push(item);
    else groups.set(key, [item]);
  }
  const keys = [
    ...order.filter((key) => groups.has(key)),
    ...Array.from(groups.keys()).filter((key) => !order.includes(key)),
  ];
  return keys.flatMap((label) => [
    {
      id: "",
      label,
      section: true,
      disabled: true,
      collapsible: true,
      sectionCount: groups.get(label)?.length ?? 0,
    } as OptionPickerItem,
    ...(groups.get(label) ?? []),
  ]);
}

/** 收起的分组只保留标题，不渲染组内命令。 */
export function applySlashCollapse(
  items: OptionPickerItem[],
  collapsed: Set<string>
): OptionPickerItem[] {
  const out: OptionPickerItem[] = [];
  let skip = false;
  for (const item of items) {
    if (item.section) {
      skip = collapsed.has(item.label);
      out.push({ ...item, collapsed: skip });
    } else if (!skip) {
      out.push(item);
    }
  }
  return out;
}

/** 对标 Grok FuzzyMatcher：字符按顺序出现即可命中（如 thm → /theme）。 */
export function isSubsequence(text: string, needle: string): boolean {
  if (needle.length < 3) return false;
  let cursor = 0;
  for (const ch of needle) {
    const at = text.indexOf(ch, cursor);
    if (at < 0) return false;
    cursor = at + 1;
  }
  return true;
}

/**
 * Nucleo 风格细节分：连续匹配长度、起始位置、词边界。
 * 只作为同一档位内的排序权重（0–100），不改变精确/前缀/包含的层级。
 */
export function fuzzyDetailScore(text: string, needle: string): number {
  if (!needle) return 0;
  const index = text.indexOf(needle);
  if (index >= 0) {
    const boundary =
      index === 0 || /[\/_\-\s.]/.test(text[index - 1] ?? "") ? 18 : 0;
    const continuous = Math.min(30, needle.length * 6);
    return Math.max(
      0,
      50 + continuous + boundary - Math.min(20, index * 2)
    );
  }
  if (needle.length < 3) return 0;
  const points: number[] = [];
  let cursor = 0;
  for (const ch of needle) {
    const at = text.indexOf(ch, cursor);
    if (at < 0) return 0;
    points.push(at);
    cursor = at + 1;
  }
  let maxRun = 1;
  let run = 1;
  for (let i = 1; i < points.length; i++) {
    if (points[i] === points[i - 1]! + 1) run += 1;
    else run = 1;
    maxRun = Math.max(maxRun, run);
  }
  const first = points[0] ?? 0;
  const last = points[points.length - 1] ?? first;
  const gaps = Math.max(0, last - first + 1 - points.length);
  const boundary =
    first === 0 || /[\/_\-\s.]/.test(text[first - 1] ?? "") ? 15 : 0;
  return Math.max(0, 35 + maxRun * 5 + boundary - first * 2 - gaps * 4);
}

export function filterSlashItems(
  all: OptionPickerItem[],
  prefix: string
): OptionPickerItem[] {
  const raw = prefix.trim();
  const p = raw.toLowerCase();
  if (!p || p === "/") {
    return [...all];
  }

  const isSlashCmd = raw.startsWith("/");
  const cmdHead = isSlashCmd
    ? raw.split(/\s+/)[0]!.toLowerCase()
    : p;
  const rest = cmdHead.replace(/^\//, "").trim();
  const freeTokens = isSlashCmd
    ? []
    : p.split(/\s+/).filter(Boolean);

  const scored: Array<{ item: OptionPickerItem; score: number }> = [];
  for (const it of all) {
    if (it.section) continue;
    const id = it.id.toLowerCase();
    const label = it.label.toLowerCase();
    const desc = (it.description || "").toLowerCase();
    const hint = (it.hint || "").toLowerCase();
    const tag = (it.tag || "").toLowerCase();
    const aliases = (it.aliases ?? []).map((alias) => alias.toLowerCase());
    const hay = `${id} ${label} ${desc} ${hint} ${tag} ${aliases.join(" ")}`;
    const aliasExact = aliases.some(
      (alias) => alias === cmdHead || alias === `/${rest}` || alias === rest
    );
    const aliasPrefix = aliases.some(
      (alias) => alias.startsWith(cmdHead) || alias.startsWith(`/${rest}`)
    );
    const aliasContains = aliases.some(
      (alias) => alias.includes(cmdHead) || alias.includes(rest)
    );
    let score = -1;
    if (aliasExact || id === cmdHead || id === `/${rest}` || label === rest || label === cmdHead) {
      score = 100;
    } else if (aliasPrefix || id.startsWith(cmdHead) || id.startsWith(`/${rest}`)) {
      score = 90 - Math.min(20, id.length - Math.min(id.length, cmdHead.length));
    } else if (aliasContains || id.includes(cmdHead) || label.startsWith(rest)) score = 70;
    else if (label.includes(rest) || desc.includes(rest) || hint.includes(rest) || tag.includes(rest)) score = 40;
    else if (
      isSlashCmd &&
      rest.length >= 3 &&
      (aliases.some((alias) => isSubsequence(alias.replace(/^\/+/, ""), rest)) ||
        isSubsequence(id.replace(/^\/+/, ""), rest) ||
        isSubsequence(label.replace(/^\/+/, ""), rest))
    ) {
      score = 30;
    } else if (
      freeTokens.length > 1 &&
      freeTokens.every((t) => hay.includes(t))
    ) {
      score = 55;
    } else if (
      freeTokens.length === 1 &&
      (id.includes(freeTokens[0]!) ||
        label.includes(freeTokens[0]!) ||
        desc.includes(freeTokens[0]!))
    ) {
      score = 45;
    }
    if (score >= 0) {
      const detail = Math.max(
        fuzzyDetailScore(id.replace(/^\/+/, ""), rest),
        fuzzyDetailScore(label.replace(/^\/+/, ""), rest),
        ...aliases.map((alias) =>
          fuzzyDetailScore(alias.replace(/^\/+/, ""), rest)
        )
      );
      scored.push({ item: it, score: score + detail / 10 });
    }
  }
  scored.sort(
    (a, b) =>
      b.score - a.score || a.item.id.localeCompare(b.item.id)
  );
  return scored.map((s) => s.item);
}
