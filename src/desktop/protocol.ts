// ============================================================
// Qling Desktop — Typed JSON-RPC 2.0 & Push Event Protocol
// Single source of truth between Node Desktop Host, Electron Main, and React Renderer.
// ============================================================

import type { ExecutionEvent, RecoveryState } from "../execution/types.js";
import type { Mission, MissionEvent } from "../mission/types.js";

export type DesktopTimelineStatus =
  | "queued"
  | "planning"
  | "running"
  | "awaiting_approval"
  | "paused"
  | "retrying"
  | "failed"
  | "succeeded"
  | "canceled";

export type DesktopAgentMode = "agent" | "plan" | "auto" | "turbo";
export type DesktopPermissionMode = "allow" | "deny" | "ask";

export interface DesktopAttachment {
  path: string;
  name: string;
  kind: "file" | "image";
  size?: number;
  previewDataUrl?: string;
}

export interface DesktopMessagePartToolCall {
  id: string;
  toolName: string;
  args: Record<string, unknown>;
  summary: string;
  status: "running" | "awaiting_approval" | "succeeded" | "failed";
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  output?: string;
  isError?: boolean;
  errorCategory?: string;
}

export interface DesktopChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  progressText?: string;
  toolCalls?: DesktopMessagePartToolCall[];
  attachments?: DesktopAttachment[];
  timestamp: number;
  status?: "streaming" | "complete" | "error" | "canceled";
  errorMessage?: string;
  turnIndex?: number;
}

export interface DesktopTimelineNode {
  id: string;
  sessionId: string;
  runId: string;
  title: string;
  status: DesktopTimelineStatus;
  kind: "run" | "plan" | "tool" | "approval" | "retry" | "verdict" | "error" | "notice";
  toolName?: string;
  toolCallId?: string;
  inputSummary?: string;
  outputSummary?: string;
  errorReason?: string;
  stage?: string;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  rawEvent?: ExecutionEvent | Record<string, unknown>;
}

export interface DesktopApprovalItem {
  requestId: string;
  sessionId: string;
  runId: string | null;
  toolName: string;
  arguments: Record<string, unknown>;
  argSummary: string;
  reason: string;
  riskLevel: "high" | "medium" | "low";
  timestamp: number;
  status: "pending" | "allowed" | "denied";
  resolvedAt?: number;
}

/**
 * Decision the desktop UI can send for an approval card. `allow_session` approves once and also
 * auto-approves later requests for the same tool in the same session.
 */
export type DesktopApprovalDecision = "allow" | "deny" | "allow_session";

export interface DesktopSessionListItem {
  sessionId: string;
  name: string;
  title: string;
  workspaceDir: string | null;
  createdAt: string;
  updatedAt: string;
  turnCount: number;
  messageCount: number;
  sessionTokens: number;
  compactionCount: number;
  runStatus: DesktopTimelineStatus | "idle";
  hasPendingApproval: boolean;
  hasInterruptedRun?: boolean;
}

export interface DesktopSessionDetail {
  sessionId: string;
  name: string;
  title: string;
  workspaceDir: string;
  mode: DesktopAgentMode;
  permissionMode: DesktopPermissionMode;
  model: string;
  provider: string;
  endpoint: string;
  contextWindow: number | null;
  sessionTokens: number;
  promptTokens: number;
  completionTokens: number;
  turnCount: number;
  compactionCount: number;
  runStatus: DesktopTimelineStatus | "idle";
  activeRunId: string | null;
  recoveryState: RecoveryState | null;
  messages: DesktopChatMessage[];
  timeline: DesktopTimelineNode[];
  pendingApprovals: DesktopApprovalItem[];
  interruptedRunNotice: string | null;
  toolCount: number;
  costUsd?: number;
  cacheHitRate?: number;
}

export interface DesktopWorkspaceEntry {
  name: string;
  relativePath: string;
  kind: "dir" | "file";
  size?: number;
  modifiedAt?: string;
  sensitive?: boolean;
  children?: DesktopWorkspaceEntry[];
}

export interface DesktopGitFileChange {
  relativePath: string;
  status: "modified" | "added" | "deleted" | "renamed" | "untracked";
  staged: boolean;
  additions: number;
  deletions: number;
}

export interface DesktopGitDiffPayload {
  isGitRepo: boolean;
  branch: string | null;
  files: DesktopGitFileChange[];
  diffByPath: Record<string, string>;
}

export interface DesktopWorktreeItem {
  name: string;
  branch: string;
  path: string;
  head: string;
  isMain?: boolean;
}

export interface DesktopFileReadResult {
  relativePath: string;
  fullPath: string;
  kind: "text" | "markdown" | "image" | "binary";
  language: string;
  size: number;
  truncated: boolean;
  content?: string;
  dataUrl?: string;
}

export type DesktopMemoryScope = "workspace" | "global";

/** One persisted memory entry, as the desktop settings editor sees it. */
export interface DesktopMemoryEntrySummary {
  id: string;
  content: string;
  source: string;
  importance: number;
  scope: DesktopMemoryScope;
  createdAt: number;
}

export interface DesktopMemoryListResult {
  workspaceMemoryDir: string;
  globalMemoryDir: string;
  entries: DesktopMemoryEntrySummary[];
}

export interface DesktopFileWriteResult {
  relativePath: string;
  fullPath: string;
  size: number;
}

export type DesktopDocumentFormat =
  | "markdown"
  | "code"
  | "text"
  | "json"
  | "csv"
  | "image"
  | "pdf"
  | "docx"
  | "pptx"
  | "xlsx"
  | "binary";

export interface DesktopDocumentHeading {
  id: string;
  level: number;
  text: string;
  line?: number;
  page?: number | null;
}

export interface DesktopDocumentBlock {
  id: string;
  type: "heading" | "paragraph" | "table" | "figure" | "page_break";
  text: string;
  level?: number;
  page?: number | null;
  sectionPath?: string[];
  rows?: string[][];
}

export interface DesktopSlidePreview {
  slideNumber: number;
  title: string;
  blocks: DesktopDocumentBlock[];
  imageCount: number;
  tableCount: number;
}

export interface DesktopSheetPreview {
  name: string;
  rows: string[][];
  totalRows: number;
  totalCols: number;
  truncated: boolean;
}

export interface DesktopDocumentPreview {
  relativePath: string;
  fullPath: string;
  fileName: string;
  extension: string;
  format: DesktopDocumentFormat;
  language: string;
  size: number;
  modifiedAt?: string;
  truncated: boolean;
  content?: string;
  dataUrl?: string;
  pageCount?: number | null;
  headings?: DesktopDocumentHeading[];
  blocks?: DesktopDocumentBlock[];
  slides?: DesktopSlidePreview[];
  sheets?: DesktopSheetPreview[];
  warnings?: string[];
  previewDegradedReason?: string;
}

export interface DesktopPdfPageRenderResult {
  page: number;
  pageCount: number;
  width: number;
  height: number;
  scale: number;
  dataUrl: string;
}

export interface DesktopArtifactSummary {
  id: string;
  title: string;
  relativePath: string;
  fullPath: string;
  category: "doc" | "artifact" | "report" | "image";
  size: number;
  updatedAt: string;
}

export interface DesktopModelEntry {
  id: string;
  contextWindow: number;
  maxOutputTokens?: number;
  tools: boolean;
  vision: boolean;
  reasoning: boolean;
  tier: "fast" | "balanced" | "reasoning";
}

export interface DesktopModelRoles {
  planner?: string;
  fast?: string;
  fallback?: string;
}

export interface DesktopProviderPresetSummary {
  id: string;
  displayName: string;
  provider: string;
  endpoint: string;
  model: string;
  requiresApiKey: boolean;
  contextWindow?: number;
  models: string[];
  modelEntries?: DesktopModelEntry[];
  tags?: string[];
  /** True when the provider requires no API key or has a usable credential configured in env */
  available?: boolean;
}

export interface DesktopSettingsSnapshot {
  provider: string;
  model: string;
  endpoint: string;
  hasApiKey: boolean;
  apiKeyMasked: string | null;
  requiresApiKey: boolean;
  contextWindow: number | null;
  permissionMode: DesktopPermissionMode;
  presets: DesktopProviderPresetSummary[];
  roles?: DesktopModelRoles;
  storagePaths: {
    workspaceDir: string;
    stateDir: string;
    envFile: string;
    sessionsDir: string;
    missionsDir: string;
  };
}

export interface DesktopMcpServerItem {
  name: string;
  command: string;
  args: string[];
  transport: "stdio" | "http";
  url?: string;
  enabled: boolean;
  preset?: string;
  addedAt?: string;
}

/** Result of connecting to one MCP server from the settings page. */
export interface DesktopMcpProbeTool {
  name: string;
  description: string;
}

export interface DesktopMcpProbeResult {
  name: string;
  status: "connected" | "failed" | "disabled";
  latencyMs: number;
  toolCount: number;
  tools: DesktopMcpProbeTool[];
  error?: string;
}

export interface DesktopSkillItem {
  name: string;
  description: string;
  tags: string[];
  triggers: string[];
  path: string;
}

export interface DesktopMissionDetailPayload {
  mission: Mission;
  events: MissionEvent[];
}

export type DesktopMissionSummary = Pick<Mission, "id" | "name" | "sessionId" | "status" | "updatedAt">;

export interface DesktopComputerUseWindow {
  pid: number;
  windowId: number;
  title: string;
  appName?: string;
  width?: number;
  height?: number;
}

export interface DesktopComputerUseFrame {
  snapshotId: string;
  pid: number;
  windowId: number;
  windowTitle: string;
  width: number;
  height: number;
  capturedAt: number;
  frameHash: string;
  dataUrl: string;
  elementCount: number;
  degraded?: boolean;
}

export type DesktopComputerUseMode =
  | "idle"
  | "observing"
  | "streaming"
  | "paused"
  | "takeover"
  | "error";

export interface DesktopComputerUseBbox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopComputerUseActionEvent {
  id: string;
  sessionId?: string;
  runId?: string;
  action: string;
  phase: "start" | "end";
  status: "running" | "succeeded" | "failed";
  deliveryMode: "background";
  pid?: number;
  windowId?: number;
  windowTitle?: string;
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  elementIndex?: number;
  elementLabel?: string;
  elementBbox?: DesktopComputerUseBbox;
  keys?: string;
  textPreview?: string;
  batchIndex?: number;
  batchTotal?: number;
  verdict?: string;
  errorCode?: string;
  durationMs?: number;
  timestamp: number;
}

export interface DesktopComputerUseActiveExecution {
  active: boolean;
  sessionId?: string;
  runId?: string;
  deliveryMode: "background";
  currentAction: DesktopComputerUseActionEvent | null;
  recentActions: DesktopComputerUseActionEvent[];
  startedAt?: number;
  updatedAt: number;
}

export interface DesktopComputerUseStatus {
  driverAvailable: boolean;
  driverPath: string | null;
  mode: DesktopComputerUseMode;
  streaming: boolean;
  intervalMs: number;
  target: DesktopComputerUseWindow | null;
  latestFrame: DesktopComputerUseFrame | null;
  lastAction: string | null;
  lastError: string | null;
  inputStoppedConfirmed: boolean;
  updatedAt: number;
  activeExecution?: DesktopComputerUseActiveExecution;
}

export interface DesktopBootstrapPayload {
  cursor?: DesktopEventCursor;
  version: string;
  platform: string;
  nodeVersion: string;
  workspaceDir: string;
  gitBranch: string | null;
  activeSession: DesktopSessionDetail;
  sessions: DesktopSessionListItem[];
  pendingApprovals: DesktopApprovalItem[];
  settings: DesktopSettingsSnapshot;
  missionsCount: number;
  activeMissionsCount: number;
  missions?: DesktopMissionSummary[];
}

export interface DesktopEventCursor {
  schemaVersion: 1;
  hostId: string;
  sequence: number;
}

/** Host frames have a cursor. Electron connection notices are outside that stream. */
export type DesktopEventFrame = DesktopPushEvent & { cursor?: DesktopEventCursor };

export type DesktopPushEvent =
  | { type: "browser.cursor" }
  | { type: "host.disconnected" }
  | {
      type: "chat.run_started";
      sessionId: string;
      runId: string;
      userMessage: DesktopChatMessage;
      assistantMessageId: string;
      timestamp: number;
    }
  | {
      type: "chat.delta";
      sessionId: string;
      runId: string;
      assistantMessageId: string;
      delta: string;
      timestamp: number;
    }
  | {
      type: "chat.progress";
      sessionId: string;
      runId: string;
      assistantMessageId: string;
      content: string;
      timestamp: number;
    }
  | {
      type: "tool.start";
      sessionId: string;
      runId: string;
      assistantMessageId: string;
      toolCall: DesktopMessagePartToolCall;
      timelineNode: DesktopTimelineNode;
    }
  | {
      type: "tool.result";
      sessionId: string;
      runId: string;
      assistantMessageId: string;
      toolCallId: string;
      toolName: string;
      output: string;
      isError: boolean;
      durationMs: number;
      finishedAt: number;
      timelineNode: DesktopTimelineNode;
    }
  | {
      type: "execution.event";
      sessionId: string;
      runId: string;
      status: DesktopTimelineStatus;
      timelineNode: DesktopTimelineNode;
      rawEvent: ExecutionEvent;
    }
  | {
      type: "approval.request";
      sessionId: string;
      approval: DesktopApprovalItem;
      timelineNode: DesktopTimelineNode;
    }
  | {
      type: "approval.resolved";
      sessionId: string;
      approval: DesktopApprovalItem;
      timelineNode: DesktopTimelineNode;
    }
  | {
      type: "run.notice";
      sessionId: string;
      runId: string | null;
      level: "info" | "warn" | "error";
      title: string;
      detail: string;
      timelineNode?: DesktopTimelineNode;
      timestamp: number;
    }
  | {
      type: "run.recovery_paused";
      sessionId: string;
      runId: string | null;
      recoveryState: RecoveryState;
      timestamp: number;
    }
  | {
      type: "chat.run_finished";
      sessionId: string;
      runId: string;
      assistantMessageId: string;
      status: "succeeded" | "paused" | "exhausted" | "failed" | "canceled";
      finalText: string;
      errorMessage?: string;
      sessionTokens: number;
      promptTokens: number;
      completionTokens: number;
      turnCount: number;
      timestamp: number;
    }
  | {
      type: "session.updated";
      sessionId: string;
      sessions: DesktopSessionListItem[];
      activeSessionSummary?: Partial<DesktopSessionDetail>;
    }
  | {
      type: "workspace.changed";
      workspaceDir: string;
      gitBranch: string | null;
    }
  | {
      type: "mission.updated";
      missions: Mission[];
    }
  | {
      type: "computerUse.status";
      state: DesktopComputerUseStatus;
    }
  | {
      type: "computerUse.frame";
      frame: DesktopComputerUseFrame;
      state: DesktopComputerUseStatus;
    }
  | {
      type: "computerUse.action";
      action: DesktopComputerUseActionEvent;
      state: DesktopComputerUseStatus;
    }
  | {
      type: "document.open";
      sessionId: string;
      runId?: string;
      path: string;
      title?: string;
      reason: "generated" | "edited" | "opened" | "user";
      autoOpen?: boolean;
      timestamp: number;
    }
  | {
      type: "browser.command";
      requestId: string;
      sessionId?: string;
      action: DesktopBrowserCommandAction;
      params: Record<string, unknown>;
      timeoutMs: number;
      timestamp: number;
    };

/** Agent 通过 host → 渲染进程下发给侧边栏 <webview> 的动作。 */
export type DesktopBrowserCommandAction =
  | "open"
  | "status"
  | "close"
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
  | "close_tab";

/** Renderer → Host 的回执载荷（screenshot 走临时文件路径，不传 base64）。 */
export interface DesktopBrowserCommandResult {
  requestId: string;
  ok: boolean;
  error?: string;
  /** 结构化结果：快照元素、页面元信息、截图文件路径等。 */
  result?: Record<string, unknown>;
  /** true 表示渲染进程主动放弃（例如用户接管或面板被关闭）。 */
  cancelled?: boolean;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: "desktop.event";
  params: DesktopEventFrame;
}
