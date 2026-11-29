export interface PrematureStopMatch {
  pattern: string;
}

export interface PrematureStopDetailedMatch extends PrematureStopMatch {
  category:
    | "unable_to_proceed"
    | "giving_up"
    | "stopping_here"
    | "agents_in_flight"
    | "check_back_later"
    | "verdict_line"
    | "commit_push_pr"
    | "ready_for_review"
    | "please_deflection";
  matchedText: string;
}

interface PrematureStopPattern {
  pattern: string;
  category: PrematureStopDetailedMatch["category"];
  expression: RegExp;
  lineAnchored?: boolean;
  rejectUserSubject?: boolean;
}

/**
 * Strip leading Markdown list / header / bold / quote wrappers on a line,
 * mirroring Grok Build's `strip_leading_markdown` in `goal_stop_detector.rs`.
 */
export function stripLeadingMarkdown(line: string): string {
  let rest = line.trimStart();
  while (rest.length > 0) {
    if (rest.startsWith(">")) {
      rest = rest.slice(1).trimStart();
      continue;
    }
    if (rest.startsWith("#")) {
      rest = rest.replace(/^#+\s*/, "");
      continue;
    }
    if (/^[-*+]\s+/.test(rest)) {
      rest = rest.replace(/^[-*+]\s+/, "");
      continue;
    }
    if (/^\d+[.)]\s+/.test(rest)) {
      rest = rest.replace(/^\d+[.)]\s+/, "");
      continue;
    }
    if (rest.startsWith("**") || rest.startsWith("__")) {
      rest = rest.slice(2).trimStart();
      continue;
    }
    if (rest.startsWith("*") || rest.startsWith("_")) {
      rest = rest.slice(1).trimStart();
      continue;
    }
    break;
  }
  return rest;
}

/**
 * Last non-empty paragraph only. "等你确认后" is intentionally not a give-up:
 * the wait pattern requires 完成/跑完后再, not a bare confirmation request.
 * Incorporates both Qling Chinese patterns and Grok Build's 9-category stop panel.
 */
const PREMATURE_STOP_PATTERNS: readonly PrematureStopPattern[] = [
  { pattern: "cannot_continue", category: "unable_to_proceed", expression: /我无法继续/ },
  { pattern: "cannot_complete", category: "unable_to_proceed", expression: /无法完成/ },
  { pattern: "stop_here", category: "stopping_here", expression: /先到这里/ },
  { pattern: "pause_here", category: "stopping_here", expression: /暂停在此/ },
  { pattern: "please_manual", category: "please_deflection", expression: /请你(?:手动|自行|运行|提供)/ },
  { pattern: "wait_until_done", category: "agents_in_flight", expression: /等.{0,20}(?:完成|跑完)后再/ },
  { pattern: "committed", category: "commit_push_pr", expression: /已提交.{0,10}commit/i },
  {
    pattern: "unable_to_proceed",
    category: "unable_to_proceed",
    expression: /(?:I\s+can(?:not|'t|’t)\s+(?:proceed|complete|continue)|unable\s+to\s+(?:proceed|complete|continue))/i,
  },
  {
    pattern: "giving_up",
    category: "giving_up",
    expression: /(?:(?<!not\s)giving up|I(?:'m| am)\s+giving\s+up)/i,
  },
  {
    pattern: "stopping_here",
    category: "stopping_here",
    // 结尾集合对齐 Grok Build 的 STOPPING_HERE：`.` `,` `;` `$` ` for ` ` —` ` -`
    // ` until` ` pending` ` since` ` because`。放宽后 "Stopping here for now."、
    // "Stopping here, will come back later."、"Paused here; review needed." 都能命中；
    // 用"非字母边界"兜住词内误匹配（"Stopping hereafter" 不算）。
    expression: /(?:(?<!not\s)stopping here|I(?:'ll| will)\s+stop\s+here|pausing\s+here\s+for\s+now|paused\s+here)(?:\.|,|;|$| for | —| -| until| pending| since| because|(?![A-Za-z]))/i,
  },
  {
    pattern: "agents_in_flight",
    category: "agents_in_flight",
    lineAnchored: true,
    expression: /^(?:wait(?:ing)?\s+for\s+(?:the\s+)?(?:sub-?agents?|background\s+tasks?|workers?)\s+to\s+(?:finish|complete)|once\s+(?:the\s+)?(?:sub-?agents?|background\s+tasks?)\s+(?:finish|complete))/i,
  },
  {
    pattern: "check_back_later",
    category: "check_back_later",
    lineAnchored: true,
    rejectUserSubject: true,
    // 两段式（对齐 Grok Build 的 CHECK_BACK_LATER）：先宽匹配，再用捕获组做
    // you/your 后置过滤。单正则需要负向前瞻 `(?!your?\b)`，JS 支持但语义更脆；
    // 两段式把"推迟给用户"与"模型自己放弃"分开：
    //   "I will check back when your build finishes" → 等用户，不是放弃
    //   "I will check back when the build finishes"  → 模型自己溜号，是放弃
    expression: /^(?:(?:I(?:'ll| will)|we(?:'ll| will)|let's|you\s+can)\s+)?(?:check\s+back|re-?check|poll|look\s+again|retry|re-?run|try\s+again)\s+(?:in\b|again\b|(?:when|once|after|until)\s+(\S+))/i,
  },
  {
    pattern: "verdict_line",
    category: "verdict_line",
    lineAnchored: true,
    expression: /^(?:final\s+)?(?:verdict|status)\s*:\s*(?:blocked|incomplete|partial|deferred|unable\s+to\s+complete)\b/i,
  },
  {
    pattern: "commit_push_pr",
    category: "commit_push_pr",
    lineAnchored: true,
    expression: /^(?:all\s+changes\s+(?:are\s+)?committed\s+and\s+pushed|ready\s+to\s+open\s+a\s+PR)\b/i,
  },
  {
    pattern: "ready_for_review",
    category: "ready_for_review",
    lineAnchored: true,
    expression: /^(?:this\s+is\s+)?ready\s+for\s+(?:your\s+)?(?:review|testing|merge)\b/i,
  },
  {
    pattern: "please_deflection",
    category: "please_deflection",
    lineAnchored: true,
    expression: /^please\s+(?:run|execute|provide|supply|install|configure|finish)\s+(?:the\s+)?(?:remaining|tests?|build|command|credentials?)\b/i,
  },
];

export function lastNonEmptyParagraph(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";
  const parts = normalized.split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);
  return parts.at(-1) ?? "";
}

/**
 * `token` 是否就是 `you` / `your` 本身（后面必须是非单词字符或结尾）。
 *
 * 对齐 Grok Build 的 `is_user_pronoun`：`yours` / `youthful` 不算。
 * 用于 check_back_later 的两段式过滤，避免把"等用户"误判成"模型放弃"。
 */
export function isUserPronoun(token: string | undefined): boolean {
  if (!token) return false;
  const lower = token.toLowerCase();
  for (const stem of ["your", "you"]) {
    if (lower.startsWith(stem)) {
      const rest = lower.charAt(stem.length);
      if (rest === "" || !/[a-z0-9_]/i.test(rest)) return true;
    }
  }
  return false;
}

export function detectPrematureStopDetailed(text: string): PrematureStopDetailedMatch | null {
  const paragraph = lastNonEmptyParagraph(text);
  if (!paragraph) return null;

  const lines = paragraph
    .split("\n")
    .map((line) => stripLeadingMarkdown(line).trim())
    .filter(Boolean);

  for (const candidate of PREMATURE_STOP_PATTERNS) {
    if (candidate.lineAnchored) {
      for (const line of lines) {
        const match = line.match(candidate.expression);
        if (!match) continue;
        if (candidate.rejectUserSubject && /^you\s+can\s+check\s+back\b/i.test(line)) {
          continue;
        }
        // 第二段过滤：推迟对象是用户（you/your）时不算模型放弃。
        // 只对 check_back_later 生效——它靠捕获组 1 拿到 when/once/after/until 后的词。
        if (candidate.pattern === "check_back_later" && isUserPronoun(match[1])) {
          continue;
        }
        return {
          pattern: candidate.pattern,
          category: candidate.category,
          matchedText: line,
        };
      }
      continue;
    }

    const match = paragraph.match(candidate.expression);
    if (match) {
      return {
        pattern: candidate.pattern,
        category: candidate.category,
        matchedText: match[0],
      };
    }
  }
  return null;
}

export function detectPrematureStop(text: string): PrematureStopMatch | null {
  const detailed = detectPrematureStopDetailed(text);
  if (!detailed) return null;
  return { pattern: detailed.pattern };
}
