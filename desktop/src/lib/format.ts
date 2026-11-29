import type { DesktopTimelineStatus } from "@protocol";

export interface StatusPresentation {
  label: string;
  tone: "idle" | "info" | "warn" | "ok" | "err";
  pulsing: boolean;
  symbol: string;
}

export function statusMeta(status: DesktopTimelineStatus | "idle" | string): StatusPresentation {
  switch (status) {
    case "queued":
      return { label: "等待执行", tone: "info", pulsing: true, symbol: "◷" };
    case "planning":
      return { label: "正在规划", tone: "info", pulsing: true, symbol: "◈" };
    case "running":
      return { label: "正在执行", tone: "info", pulsing: true, symbol: "●" };
    case "verifying":
      return { label: "正在验证", tone: "info", pulsing: true, symbol: "◎" };
    case "awaiting_approval":
    case "blocked":
      return { label: "等待授权", tone: "warn", pulsing: true, symbol: "▲" };
    case "paused":
      return { label: "已暂停", tone: "warn", pulsing: false, symbol: "❚❚" };
    case "retrying":
    case "recovering":
      return { label: "恢复重试", tone: "warn", pulsing: true, symbol: "↻" };
    case "failed":
    case "exhausted":
      return { label: "执行失败", tone: "err", pulsing: false, symbol: "✕" };
    case "succeeded":
      return { label: "已完成", tone: "ok", pulsing: false, symbol: "✓" };
    case "interrupted":
      return { label: "已中断", tone: "warn", pulsing: false, symbol: "!" };
    case "canceled":
      return { label: "已取消", tone: "idle", pulsing: false, symbol: "⊘" };
    default:
      return { label: "空闲", tone: "idle", pulsing: false, symbol: "○" };
  }
}

const TIMELINE_TITLE_MAP: Record<string, string> = {
  attempt_started: "开始尝试执行",
  attempt_completed: "执行尝试完成",
  attempt_failed: "执行尝试失败",
  attempt_succeeded: "执行尝试成功",
  run_started: "开始执行任务",
  run_completed: "任务执行结束",
  result_evaluated: "结果已评估",
  verification_started: "开始验证产物",
  verification_passed: "验证通过",
  verification_failed: "验证未通过",
  recovery_paused: "已暂停等待恢复",
  tool_started: "开始调用工具",
  tool_completed: "工具调用完成",
  approval_requested: "请求人工授权",
  approval_resolved: "授权已处理",
};

const STAGE_PREFIX_MAP: Record<string, string> = {
  finish: "结束",
  plan: "规划",
  act: "执行",
  observe: "观察",
  verify: "验证",
  recover: "恢复",
};

export function humanizeTimelineTitle(title: string): string {
  const trimmed = String(title || "").trim();
  if (!trimmed) return "执行事件";
  if (TIMELINE_TITLE_MAP[trimmed]) return TIMELINE_TITLE_MAP[trimmed];
  const parts = trimmed.split(/\s*·\s*/);
  if (parts.length === 2) {
    const left = STAGE_PREFIX_MAP[parts[0]] ?? TIMELINE_TITLE_MAP[parts[0]] ?? parts[0];
    const right = TIMELINE_TITLE_MAP[parts[1]] ?? parts[1];
    return `${left} · ${right}`;
  }
  return trimmed;
}

const ACTIVE_SESSION_STATUSES = new Set([
  "queued",
  "planning",
  "running",
  "awaiting_approval",
  "retrying",
]);

/**
 * When the authoritative session status is not actively running (e.g. paused/interrupted/failed/idle),
 * historical timeline nodes that were left in `running`/`queued`/`planning` must not blink as active.
 */
export function resolveEffectiveTimelineStatus(
  nodeStatus: DesktopTimelineStatus | string,
  sessionRunStatus: DesktopTimelineStatus | "idle" | string
): DesktopTimelineStatus | "interrupted" | string {
  if (
    !ACTIVE_SESSION_STATUSES.has(sessionRunStatus) &&
    (nodeStatus === "running" || nodeStatus === "queued" || nodeStatus === "planning")
  ) {
    return "interrupted";
  }
  return nodeStatus;
}

export function formatRelativeTime(isoOrMs: string | number | undefined): string {
  if (!isoOrMs) return "";
  const ts = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ts)) return "";
  const deltaSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (deltaSec < 45) return "刚刚";
  if (deltaSec < 3600) return `${Math.floor(deltaSec / 60)} 分钟前`;
  if (deltaSec < 86400) return `${Math.floor(deltaSec / 3600)} 小时前`;
  if (deltaSec < 86400 * 7) return `${Math.floor(deltaSec / 86400)} 天前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatCompactRelativeTime(isoOrMs: string | number | undefined): string {
  if (!isoOrMs) return "";
  const ts = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ts)) return "";
  const deltaSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (deltaSec < 60) return "刚刚";
  if (deltaSec < 3600) return `${Math.floor(deltaSec / 60)}m`;
  if (deltaSec < 86400) return `${Math.floor(deltaSec / 3600)}h`;
  if (deltaSec < 86400 * 7) return `${Math.floor(deltaSec / 86400)}d`;
  if (deltaSec < 86400 * 30) return `${Math.floor(deltaSec / (86400 * 7))}w`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatDuration(ms: number | undefined): string {
  if (!ms || ms <= 0) return "";
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m ${rem}s`;
}

export function formatTokens(n: number | undefined): string {
  const val = Number(n ?? 0);
  if (!Number.isFinite(val) || val <= 0) return "0";
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`;
  if (val >= 1000) return `${(val / 1000).toFixed(1)}k`;
  return String(val);
}

export function formatBytes(bytes: number | undefined): string {
  const val = Number(bytes ?? 0);
  if (val < 1024) return `${val} B`;
  if (val < 1024 * 1024) return `${(val / 1024).toFixed(1)} KB`;
  return `${(val / 1024 / 1024).toFixed(2)} MB`;
}

export function basenameOf(p: string): string {
  const clean = p.replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}
