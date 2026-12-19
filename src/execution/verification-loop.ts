// ============================================================
// 写操作验证闭环（从 AgentLoop 抽出）
// StagedVerifier 驱动恢复；无 stage 时仅 advisory
// ============================================================

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { Message } from "../types.js";
import type { VerificationAgent } from "../pipeline/verification.js";
import { StagedVerifier } from "./staged-verifier.js";
import {
  formatVerificationStagesSummary,
  resolveVerificationStages,
} from "./verification-stages.js";
import { classifyFailure } from "./failure-classifier.js";
import type { RecoveryController } from "./recovery-controller.js";
import type { ExecutionEventBus } from "./event-bus.js";
import type { ProgressSnapshot, RecoveryState } from "./types.js";
import {
  buildVerificationFailureUserMessage,
  formatRecoveryInstruction,
  formatRecoveryPause,
} from "./recovery-messages.js";
import type { PreparedToolCall } from "../agent/tool-orchestrator.js";
import type { ToolExecutionObservation } from "../agent/run-efficiency.js";
import type { ProjectProfile } from "../runtime/project-profile.js";
import { resolveScopedVerificationCommand } from "../runtime/project-profile.js";
import { isWorkspaceTrusted } from "../guard/workspace-trust.js";
import { buildSafeEnv } from "../tools/bash.js";
import { runManagedCommand } from "./managed-command.js";
import { resolveProjectProfileIdentity } from "../runtime/project-profile.js";

const DOCUMENT_DELIVERABLE_EXT = new Set([
  ".md",
  ".markdown",
  ".docx",
  ".txt",
  ".pdf",
  ".html",
  ".htm",
  ".ppt",
  ".pptx",
  ".xlsx",
  ".xls",
  ".csv",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".svg",
]);

/** 说明性文档不是项目测试的对象。家目录里的 npm test 不能拿来卡一份 Markdown。 */
export function isDocumentDeliverablePath(filePath: string): boolean {
  const base = filePath.replace(/\\/g, "/").split("/").pop() ?? filePath;
  return DOCUMENT_DELIVERABLE_EXT.has(path.extname(base).toLowerCase());
}

/**
 * 任务交付产物、临时脚本目录（artifacts/、tmp/、qling_tmp/、.qling-tmp/、.tmp*）
 * 不属于仓库源码/测试改造范围，未显式配置 verificationCommand 时不应触发整库级 project test（如 npm test）。
 */
export function isNonProjectDeliverablePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  if (
    normalized.startsWith("artifacts/") ||
    normalized.startsWith("tmp/") ||
    normalized.startsWith("_scratch/") ||
    normalized.startsWith("scratch/") ||
    normalized.startsWith("qling_tmp/") ||
    normalized.startsWith(".qling-tmp/") ||
    /^\.tmp[^/]*\//.test(normalized)
  ) {
    return true;
  }
  return isDocumentDeliverablePath(normalized);
}

const NODE_VERIFICATION_EXTS = new Set([
  ".ts", ".tsx", ".mts", ".cts",
  ".js", ".jsx", ".mjs", ".cjs",
  ".json", ".css", ".scss", ".html", ".vue", ".svelte",
]);
const PYTHON_VERIFICATION_EXTS = new Set([".py", ".pyi", ".toml", ".cfg", ".ini", ".txt"]);
const RUST_VERIFICATION_EXTS = new Set([".rs"]);
const GO_VERIFICATION_EXTS = new Set([".go"]);
const JAVA_VERIFICATION_EXTS = new Set([".java", ".kt", ".gradle", ".kts"]);

export function isVerificationCandidateRelevant(
  candidateId: string,
  changedPaths: readonly string[],
): boolean {
  const concrete = changedPaths
    .map((p) => String(p ?? "").replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase())
    .filter((p) => p && !p.startsWith("<"));
  if (concrete.length === 0) return true;

  const hasExtOrName = (exts: Set<string>, names: string[] = []): boolean =>
    concrete.some((p) => {
      const base = p.split("/").pop() ?? p;
      return names.includes(base) || exts.has(path.posix.extname(base));
    });

  if (candidateId.startsWith("project:node:")) {
    return hasExtOrName(NODE_VERIFICATION_EXTS);
  }
  if (candidateId.startsWith("project:python:")) {
    return hasExtOrName(PYTHON_VERIFICATION_EXTS);
  }
  if (candidateId.startsWith("project:rust:")) {
    return hasExtOrName(RUST_VERIFICATION_EXTS, ["cargo.toml"]);
  }
  if (candidateId.startsWith("project:go:")) {
    return hasExtOrName(GO_VERIFICATION_EXTS, ["go.mod"]);
  }
  if (candidateId.startsWith("project:java:")) {
    return hasExtOrName(JAVA_VERIFICATION_EXTS, ["pom.xml"]);
  }
  return true;
}

const REPO_SOURCE_PATH_RE =
  /^(?:src|lib|app|packages|tests?|desktop\/src|server|client|cmd|internal|pkg|crates)\//i;
const REPO_MANIFEST_FILES = new Set([
  "package.json",
  "tsconfig.json",
  "pyproject.toml",
  "cargo.toml",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
]);

export function isRepoSourceOrManifestPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  if (!normalized || normalized.startsWith("<")) return false;
  if (REPO_SOURCE_PATH_RE.test(normalized)) return true;
  const base = normalized.split("/").pop() ?? normalized;
  return REPO_MANIFEST_FILES.has(base);
}

export function requiresProjectVerificationForPaths(input: {
  verificationCommand: string | null;
  projectProfile?: ProjectProfile;
  requireWorkspaceMutation?: boolean;
  changedPaths: readonly string[];
  taskDomain?: string;
}): boolean {
  if (input.verificationCommand || input.requireWorkspaceMutation) return true;
  const envStatus = input.projectProfile?.environmentStatus;
  if (envStatus === "degraded" || envStatus === "unsupported") return true;
  const hasSyntheticSentinel = input.changedPaths.some((p) => p.startsWith("<"));
  const concrete = input.changedPaths.filter((p) => p && !p.startsWith("<"));
  if (hasSyntheticSentinel || concrete.length === 0) {
    if (input.taskDomain === "document_artifact" || input.taskDomain === "gui_automation") {
      return false;
    }
    return true;
  }
  if (input.taskDomain === "document_artifact" || input.taskDomain === "gui_automation") {
    const repoPaths = concrete.filter((p) => isRepoSourceOrManifestPath(p));
    if (repoPaths.length === 0) return false;
    if (!input.projectProfile || input.projectProfile.testCommands.length === 0) return true;
    return input.projectProfile.testCommands.some((cmd) =>
      isVerificationCandidateRelevant(cmd.id, repoPaths)
    );
  }
  const projectPaths = concrete.filter((p) => !isNonProjectDeliverablePath(p));
  if (projectPaths.length === 0) return false;
  if (!input.projectProfile) return true;
  if (input.projectProfile.testCommands.length === 0) return true;
  return input.projectProfile.testCommands.some((cmd) =>
    isVerificationCandidateRelevant(cmd.id, projectPaths)
  );
}

export function resolveAutoVerifyTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.QLING_VERIFY_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw > 0) {
    return Math.max(10_000, Math.min(600_000, Math.floor(raw)));
  }
  return 120_000;
}

export type ShellResult = {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  terminationConfirmed?: boolean;
};

export function runShellCommand(cmd: string, cwd: string, runtime: "native" | "wsl" = "native", signal?: AbortSignal): Promise<ShellResult> {
  return runManagedCommand({ command: cmd, cwd, runtime, signal, env: buildSafeEnv([], {}), timeoutMs: 600_000 });
}

export async function getWorkspaceDiffHash(
  runCommand: (cmd: string) => Promise<ShellResult>
): Promise<string> {
  const result = await runCommand("git diff --no-ext-diff --binary");
  const content = result.code === 0 ? result.stdout : "git-unavailable";
  return createHash("sha256").update(content).digest("hex").slice(0, 20);
}

export async function getWorkspaceChangedFiles(
  runCommand: (cmd: string) => Promise<ShellResult>
): Promise<string[]> {
  const result = await runCommand("git status --porcelain");
  if (result.code !== 0 || !result.stdout.trim()) return [];
  const names = new Set<string>();
  for (const line of result.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const body = trimmed.slice(2).trim();
    const pathPart = body.includes(" -> ") ? body.split(" -> ").pop()! : body;
    const base = path.basename(pathPart.replace(/^"+|"+$/g, ""));
    if (base) names.add(base);
    if (names.size >= 20) break;
  }
  return [...names].sort();
}

export async function buildVerificationProgress(
  failingTests: string[],
  runCommand: (cmd: string) => Promise<ShellResult>
): Promise<ProgressSnapshot> {
  const [diffHash, changedFiles] = await Promise.all([
    getWorkspaceDiffHash(runCommand),
    getWorkspaceChangedFiles(runCommand),
  ]);
  return {
    diffHash,
    failingTests: [...failingTests],
    changedFiles,
    changed: changedFiles.length > 0,
  };
}

export async function persistVerificationCommand(
  workspaceDir: string,
  verificationCommand: string | null
): Promise<void> {
  const filePath = path.join(workspaceDir, ".qling-verify.json");
  try {
    if (verificationCommand) {
      await fs.writeFile(
        filePath,
        JSON.stringify({ verificationCommand }, null, 2),
        "utf-8"
      );
    } else if (existsSync(filePath)) {
      await fs.unlink(filePath);
    }
  } catch (err) {
    console.error(
      "[verification] Failed to persist verification command: " + (err as Error).message
    );
  }
}

export async function loadVerificationCommand(
  workspaceDir: string,
  options: { isTrusted?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<string | null> {
  const trusted = options.isTrusted ?? isWorkspaceTrusted(workspaceDir, { env: options.env });
  if (!trusted) {
    console.error("[verification] Untrusted workspace: project .qling-verify.json was not loaded");
    return null;
  }
  const filePath = path.join(workspaceDir, ".qling-verify.json");
  if (!existsSync(filePath)) return null;
  try {
    const content = await fs.readFile(filePath, "utf-8");
    const data = JSON.parse(content) as { verificationCommand?: string | null };
    return data.verificationCommand ?? null;
  } catch (err) {
    console.error(
      "[verification] Failed to load verification command: " + (err as Error).message
    );
    return null;
  }
}

export async function runAdvisoryVerification(options: {
  messages: Message[];
  verifier: VerificationAgent;
  emit: (event: string, ...args: unknown[]) => void;
}): Promise<void> {
  const toolMsgs = options.messages.filter((m) => m.role === "tool");
  if (toolMsgs.length === 0) return;

  try {
    const lastResult = JSON.parse(toolMsgs[toolMsgs.length - 1].content!);
    if (lastResult?.is_error === true) {
      const details = String(lastResult.error?.message ?? lastResult.output ?? "tool execution failed");
      console.error("❌ 旁路验证(非恢复驱动): FAIL");
      console.error("   详情: " + details);
      options.emit("verification", "FAIL", details);
      return;
    }
    const vr = await options.verifier.verify(
      "文件操作/Bash执行",
      "操作成功完成",
      lastResult.output
    );
    const icon = vr.verdict === "PASS" ? "✅" : vr.verdict === "FAIL" ? "❌" : "⚠️";
    console.error(icon + " 旁路验证(非恢复驱动): " + vr.verdict);
    if (vr.verdict !== "PASS") {
      console.error("   详情: " + vr.details);
      console.error("   提示: 设置 /verify set 或 QLING_VERIFY_* 以启用命令级恢复验证");
    }
    options.emit("verification", vr.verdict, vr.details ?? vr.verdict);
  } catch {
    // ignore advisory failures
  }
}

export type WriteVerificationOutcome =
  | { kind: "noop" }
  | { kind: "pass"; summary: string; commandEvidence?: Array<{ command: string; exitCode: number; output: string }>; verificationBaseFingerprint: string; workspaceFingerprint: string }
  | { kind: "advisory" }
  | { kind: "deliverable"; verifiedPaths?: string[] }
  | { kind: "audit"; text: string }
  | {
      kind: "recover";
      userMessage: string;
      strategy: string;
      strategyAttempts: number;
      failureMessage: string;
      /** 已执行过的验证命令及其退出码（失败也保留，供结果判定使用）。 */
      commandEvidence?: Array<{ command: string; exitCode: number; output: string }>;
    }
  | { kind: "pause"; text: string };

export interface WriteVerificationDeps {
  signal?: AbortSignal;
  verificationCommand: string | null;
  runCommand: (cmd: string, runtime?: "native" | "wsl") => Promise<ShellResult>;
  projectProfile?: ProjectProfile;
  workspaceDir?: string;
  /** Host/test override; when omitted, auto-discovered commands require the trust store. */
  workspaceTrusted?: boolean;
  observations?: ToolExecutionObservation[];
  recoveryController: RecoveryController;
  executionEventBus: ExecutionEventBus;
  emit: (event: string, ...args: unknown[]) => void;
  getRecoveryState: () => RecoveryState | null;
  verifier: VerificationAgent;
  messages: Message[];
  runId: string;
}

function verificationEnvironmentBlocker(
  stdout: string,
  stderr: string,
  changedPaths: readonly string[],
): string | null {
  const output = `${stdout}\n${stderr}`;
  const removedCollectionsImport = output.match(
    /ImportError:\s*cannot import name ['"](?:Mapping|MutableMapping|MutableSequence|Sequence|Set|Callable|Iterable)['"] from ['"]collections['"][^\r\n]*/i,
  );
  const tracebackPaths = [
    ...[...output.matchAll(/File\s+["']([^"']+\.py)["']/gi)].map((match) => match[1]),
    ...output.split(/\r?\n/).flatMap((line) => {
      const compact = line.match(/^\s*(?:E\s+)?(.+?\.py):\d+(?::|\s)/i)?.[1];
      return compact ? [compact.trim()] : [];
    }),
  ].map((value) => value.replace(/\\/g, "/").toLowerCase());
  const normalizedChanges = changedPaths
    .filter((value) => value && !value.startsWith("<"))
    .map((value) => value.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase());
  const failureTouchesMutation = tracebackPaths.some((tracebackPath) => normalizedChanges.some(
    (changedPath) => tracebackPath === changedPath || tracebackPath.endsWith(`/${changedPath}`),
  ));
  if (removedCollectionsImport && tracebackPaths.length > 0 && !failureTouchesMutation) {
    return `当前 Python 运行时与项目依赖不兼容：${removedCollectionsImport[0]}`;
  }
  return null;
}

/**
 * After write/patch/bash tools: staged verification or advisory.
 * Mutates nothing except via recovery controller / event bus / emit callbacks.
 * Caller applies recover/pause side effects on messages and attempt status.
 */
export async function runWriteToolVerification(
  preparedCalls: PreparedToolCall[],
  deps: WriteVerificationDeps
): Promise<WriteVerificationOutcome> {
  const mutationObservations = deps.observations?.filter((item) => Boolean(item.mutation)) ?? [];
  const hasWrites = deps.observations
    ? mutationObservations.length > 0
    : preparedCalls.some((t) => t.call.name === "write" || t.call.name === "patch" || t.call.name === "bash");
  if (!hasWrites) return { kind: "noop" };

  const changedPaths = mutationObservations.flatMap((item) => item.changedPaths ?? []);
  const environmentDegraded =
    deps.projectProfile?.environmentStatus === "degraded" ||
    deps.projectProfile?.environmentStatus === "unsupported";
  if (
    !deps.verificationCommand &&
    !environmentDegraded &&
    changedPaths.length > 0 &&
    changedPaths.every((item) => isNonProjectDeliverablePath(item))
  ) {
    if (deps.workspaceDir) {
      const deliverableFailures: string[] = [];
      const verifiedPaths: string[] = [];
      const concretePaths = changedPaths.filter((item) => item && !item.startsWith("<"));
      for (const relativePath of concretePaths) {
        const absPath = path.isAbsolute(relativePath)
          ? relativePath
          : path.resolve(deps.workspaceDir, relativePath);
        if (!existsSync(absPath)) continue;
        const check = await verifyDeliverableArtifact(absPath);
        if (!check.ok) {
          deliverableFailures.push(`${relativePath}: ${check.issues.join("; ")}`);
        } else {
          verifiedPaths.push(relativePath);
        }
      }
      if (deliverableFailures.length > 0) {
        const summary = deliverableFailures.join(" | ");
        deps.emit("verification", "FAIL", `产物完整性校验未通过: ${summary}`);
        const failure = classifyFailure(new Error(`deliverable verification failed: ${summary}`), {
          tool: "verify",
          verificationCommand: "deliverable_artifact_check",
        });
        const progress: ProgressSnapshot = {
          changed: false,
          changedFiles: concretePaths,
          failingTests: deliverableFailures,
        };
        const decision = deps.recoveryController.recordFailure(failure, progress);
        const state = deps.recoveryController.getRecoveryState();
        const strategy = decision.recommendedStrategy ?? "repair_deliverable_artifact";
        deps.executionEventBus.emit({
          runId: state.runId,
          sessionId: state.sessionId,
          type: "verification_failed",
          status: decision.action === "pause" ? "paused" : "recovering",
          stage: "deliverable",
          tool: "verify",
          category: decision.category,
          fingerprint: failure.fingerprint,
          progress: {
            ...progress,
            attemptedStrategies: state.attemptedStrategies,
            currentStrategy: state.currentStrategy,
          },
          recoveryAction: strategy,
        });
        if (decision.action === "pause") {
          deps.executionEventBus.completeAttempt(deps.runId, "failed");
          deps.emit("recovery_paused", state, decision);
          return {
            kind: "pause",
            text: formatRecoveryPause({
              reason: summary,
              next: decision.reason,
              state,
              verificationStagesSummary: "deliverable_artifact_check",
            }),
          };
        }
        return {
          kind: "recover",
          userMessage: `交付产物确定性校验失败，请修复以下问题后重新保存：\n${deliverableFailures.map((f) => `- ${f}`).join("\n")}`,
          strategy: state.strategyAttempts <= 1 ? "repair_deliverable_artifact" : strategy,
          strategyAttempts: state.strategyAttempts,
          failureMessage: summary,
        };
      }
      if (verifiedPaths.length > 0) {
        deps.emit("verification", "PASS", `产物确定性校验通过 (${verifiedPaths.join(", ")})`);
      }
      return { kind: "deliverable", verifiedPaths };
    }
    return { kind: "deliverable" };
  }

  let stages = resolveVerificationStages({
    configuredCommand: deps.verificationCommand,
  });
  let projectRuntime: "native" | "wsl" | undefined;
  let projectCommand: Awaited<ReturnType<typeof resolveScopedVerificationCommand>>;
  const projectCommandsTrusted = deps.workspaceTrusted ??
    (deps.workspaceDir ? isWorkspaceTrusted(deps.workspaceDir) : false);
  if (stages.length === 0 && deps.projectProfile && deps.workspaceDir && projectCommandsTrusted) {
    const candidates = deps.projectProfile.testCommands
      .filter((item) => item.stage === "syntax" || item.stage === "targeted");
    for (const candidate of candidates) {
      if (/echo\s+["']?No tests configured/i.test(candidate.command) || /exit\s+0/i.test(candidate.command)) continue;
      if (!isVerificationCandidateRelevant(candidate.id, changedPaths)) continue;
      const scoped = await resolveScopedVerificationCommand({
        profile: deps.projectProfile,
        workspaceDir: deps.workspaceDir,
        commandId: candidate.id,
        changedPaths,
        requireNarrowScope: true,
      });
      if (!scoped) continue;
      stages = [{ name: scoped.stage === "syntax" ? "syntax_type" : "affected_tests", command: scoped.command }];
      projectCommand = scoped;
      projectRuntime = deps.projectProfile.runtime;
      break;
    }
  }
  if (stages.length === 0) {
    if (deps.projectProfile?.environmentStatus === "degraded" && deps.projectProfile.blockers.length > 0) {
      return {
        kind: "audit",
        text: [
          "验证环境未就绪；不要重复执行不可用 verifier，也不要直接宣告完成。",
          ...deps.projectProfile.blockers.map((blocker) => `- ${blocker}`),
          "先进行一次受限的 post-mutation audit，并逐条建立证据清单：",
          "1. 将用户或 issue 的每项要求映射到具体修改；不得只验证最先发现的症状。",
          "2. 从修改点追踪下游消费与调用路径，检查大小写、归一化、解析、转换和序列化等后续语义。",
          "3. 至少检查一个正向样例、一个反例或负向输入，以及未修改路径的兼容性。",
          "重新读取 diff 与相关实现；发现遗漏就直接修正。完成审计后仍无确定性 verifier 时，任务会保留补丁并暂停等待外部 grader。",
        ].join("\n"),
      };
    }
    await runAdvisoryVerification({
      messages: deps.messages,
      verifier: deps.verifier,
      emit: deps.emit,
    });
    return { kind: "advisory" };
  }

  const beforeIdentity = deps.workspaceDir ? await resolveProjectProfileIdentity(deps.workspaceDir) : null;
  const commandEvidence: Array<{ command: string; exitCode: number; output: string }> = [];
  const stagedVerifier = new StagedVerifier({ execute: async (command) => {
    const result = projectCommand?.executable
      ? await runManagedCommand({ executable: projectCommand.executable, args: projectCommand.args, command, cwd: deps.workspaceDir!, runtime: projectRuntime, signal: deps.signal, env: buildSafeEnv([], {}), timeoutMs: resolveAutoVerifyTimeoutMs() })
      : await deps.runCommand(command, projectRuntime);
    const settled = result.timedOut || result.terminationConfirmed === false
      ? { ...result, code: 1, stderr: `${result.stderr}\nverification process tree outcome is unknown` }
      : result;
    commandEvidence.push({ command, exitCode: settled.code, output: `${settled.stdout}\n${settled.stderr}` });
    return settled;
  } });
  const verification = await stagedVerifier.run(stages, deps.signal);
  const afterIdentity = deps.workspaceDir ? await resolveProjectProfileIdentity(deps.workspaceDir) : null;
  const workspaceStable = Boolean(
    beforeIdentity
      && afterIdentity
      && beforeIdentity.revision === afterIdentity.revision
      && beforeIdentity.dirtyFingerprint === afterIdentity.dirtyFingerprint
  );
  if (beforeIdentity && afterIdentity && !workspaceStable) {
    return {
      kind: "recover",
      userMessage: "验证命令修改了工作区，验证结果已作废。请检查新增副作用后重新验证。",
      strategy: "workspace_changed_during_verification",
      strategyAttempts: 1,
      failureMessage: "verification changed workspace",
    };
  }
  if (verification.ok) {
    const summary = formatVerificationStagesSummary(stages);
    deps.emit("verification", "PASS", `验证通过: ${summary}`);
    return { kind: "pass", summary, commandEvidence, verificationBaseFingerprint: `${beforeIdentity!.revision}:${beforeIdentity!.dirtyFingerprint}`, workspaceFingerprint: `${afterIdentity!.revision}:${afterIdentity!.dirtyFingerprint}` };
  }


  const environmentBlocker = verificationEnvironmentBlocker(
    verification.stdout,
    verification.stderr,
    mutationObservations.flatMap((item) => item.changedPaths ?? []),
  );
  if (environmentBlocker) {
    deps.emit("verification", "BLOCKED", environmentBlocker);
    return {
      kind: "pause",
      text: [
        "验证环境未就绪；修改已保留为可恢复状态，未将运行时不兼容误判为实现失败。",
        `- ${environmentBlocker}`,
        "请使用项目支持的 Python 运行时或外部确定性 grader 复验该补丁。",
      ].join("\n"),
    };
  }

  const failedCommand =
    stages.find((stage) => stage.name === verification.failedStage)?.command ??
    stages.map((stage) => stage.command).join(" && ");
  const failure = classifyFailure(new Error(`verification command failed: ${failedCommand}`), {
    tool: "verify",
    verificationCommand: failedCommand,
  });
  const progress = await buildVerificationProgress(verification.failingTests, deps.runCommand);
  const decision = deps.recoveryController.recordFailure(failure, progress);
  const state = deps.recoveryController.getRecoveryState();
  const progressWithStrategy: ProgressSnapshot = {
    ...progress,
    attemptedStrategies: state.attemptedStrategies,
    currentStrategy: state.currentStrategy,
  };

  deps.executionEventBus.emit({
    runId: state.runId,
    sessionId: state.sessionId,
    type: "verification_failed",
    status: decision.action === "pause" ? "paused" : "recovering",
    stage: verification.failedStage,
    tool: "verify",
    category: decision.category,
    fingerprint: failure.fingerprint,
    progress: progressWithStrategy,
    recoveryAction: decision.recommendedStrategy ?? decision.action,
  });

  if (decision.action === "pause") {
    deps.executionEventBus.completeAttempt(deps.runId, "failed");
    deps.emit("recovery_paused", state, decision);
    return {
      kind: "pause",
      text: formatRecoveryPause({
        reason: verification.stderr || verification.stdout,
        next: decision.reason,
        state,
        verificationStagesSummary: formatVerificationStagesSummary(stages),
      }),
    };
  }

  const strategy = decision.recommendedStrategy ?? "targeted_verification_repair";
  const instruction = formatRecoveryInstruction(failure, strategy);
  const userMessage = buildVerificationFailureUserMessage({
    failedStage: verification.failedStage,
    failedCommand,
    failingTests: verification.failingTests,
    changedFiles: progress.changedFiles ?? [],
    fingerprint: failure.fingerprint,
    attemptedStrategies: state.attemptedStrategies,
    strategy,
    stdout: verification.stdout.slice(-2_000),
    stderr: verification.stderr.slice(-2_000),
    instructionBody: instruction.split("\n").slice(1).join("\n"),
  });

  return {
    kind: "recover",
    userMessage,
    strategy,
    strategyAttempts: state.strategyAttempts,
    failureMessage: failure.message,
    // 失败也要带命令证据：结果判定需要知道"这条命令最后一次是 ✘"，
    // 否则模型只要换一条能跑通的命令，就能把这条失败掩盖成"已验证"。
    commandEvidence,
  };
}

export function stagesSummary(verificationCommand: string | null): string {
  return formatVerificationStagesSummary(
    resolveVerificationStages({ configuredCommand: verificationCommand })
  );
}

export interface DeliverableVerifyOptions {
  minBytes?: number;
  requiredJsonKeys?: string[];
  requiredHeadings?: string[];
  requiredKeywords?: string[];
}

export interface DeliverableVerificationResult {
  ok: boolean;
  kind: "json" | "markdown" | "html" | "csv" | "text" | "ooxml" | "pdf" | "image" | "binary";
  bytes: number;
  issues: string[];
  details?: {
    slideCount?: number;
    sheetCount?: number;
    entryCount?: number;
  };
}

/**
 * Pure-Node ZIP entry name extractor (reads ZIP Central Directory `PK\x01\x02`
 * via EOCD `PK\x05\x06`, falling back to local file headers `PK\x03\x04`).
 * Used for deterministic OOXML (.pptx/.docx/.xlsx) structural verification
 * with zero external dependencies.
 */
function extractZipEntryNames(buf: Buffer): string[] | null {
  if (buf.length < 22) return null;
  // Must start with ZIP local file header magic PK\x03\x04 (or empty archive PK\x05\x06)
  if (!(buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05))) {
    return null;
  }
  // Locate End of Central Directory (EOCD) signature 0x06054b50 within last 65KB
  const minPos = Math.max(0, buf.length - 65_557);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocdPos = i;
      break;
    }
  }
  const names: string[] = [];
  if (eocdPos >= 0) {
    const cdSize = buf.readUInt32LE(eocdPos + 12);
    const cdOffset = buf.readUInt32LE(eocdPos + 16);
    if (cdOffset + cdSize <= buf.length) {
      let pos = cdOffset;
      const end = cdOffset + cdSize;
      while (pos + 46 <= end) {
        if (
          buf[pos] !== 0x50 ||
          buf[pos + 1] !== 0x4b ||
          buf[pos + 2] !== 0x01 ||
          buf[pos + 3] !== 0x02
        ) {
          break;
        }
        const nameLen = buf.readUInt16LE(pos + 28);
        const extraLen = buf.readUInt16LE(pos + 30);
        const commentLen = buf.readUInt16LE(pos + 32);
        const nameStart = pos + 46;
        const nameEnd = nameStart + nameLen;
        if (nameEnd > end) break;
        names.push(buf.subarray(nameStart, nameEnd).toString("utf8"));
        pos = nameEnd + extraLen + commentLen;
      }
      if (names.length > 0) return names;
    }
  }
  // Fallback: scan local file headers PK\x03\x04
  let pos = 0;
  while (pos + 30 <= buf.length) {
    if (buf[pos] === 0x50 && buf[pos + 1] === 0x4b && buf[pos + 2] === 0x03 && buf[pos + 3] === 0x04) {
      const compSize = buf.readUInt32LE(pos + 18);
      const nameLen = buf.readUInt16LE(pos + 26);
      const extraLen = buf.readUInt16LE(pos + 28);
      const nameStart = pos + 30;
      const nameEnd = nameStart + nameLen;
      if (nameEnd > buf.length) break;
      names.push(buf.subarray(nameStart, nameEnd).toString("utf8"));
      const next = nameEnd + extraLen + compSize;
      if (next <= pos) break;
      pos = next;
    } else {
      break;
    }
  }
  return names.length > 0 ? names : null;
}

/**
 * Core 5.0 / Result Judgment v3: Deterministic structural verification for non-code deliverable artifacts
 * (OOXML PPTX/DOCX/XLSX, PDF, PNG/JPG/WebP/SVG images, JSON, Markdown, HTML, CSV, plain text & binary outputs).
 */
export async function verifyDeliverableArtifact(
  filePath: string,
  options: DeliverableVerifyOptions = {}
): Promise<DeliverableVerificationResult> {
  const ext = path.extname(filePath).toLowerCase();
  const kind: DeliverableVerificationResult["kind"] =
    ext === ".json"
      ? "json"
      : ext === ".md" || ext === ".markdown"
        ? "markdown"
        : ext === ".html" || ext === ".htm"
          ? "html"
          : ext === ".csv"
            ? "csv"
            : ext === ".pptx" || ext === ".docx" || ext === ".xlsx"
              ? "ooxml"
              : ext === ".pdf"
                ? "pdf"
                : ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".webp" || ext === ".svg"
                  ? "image"
                  : ext === ".txt" || ext === ".yaml" || ext === ".yml" || ext === ".py" || ext === ".js" || ext === ".mjs" || ext === ".ts" || ext === ".sh" || ext === ".ps1"
                    ? "text"
                    : "binary";

  const minBytes = Math.max(1, options.minBytes ?? 1);
  if (!existsSync(filePath)) {
    return { ok: false, kind, bytes: 0, issues: [`deliverable not found: ${filePath}`] };
  }

  const stat = await fs.stat(filePath);
  const issues: string[] = [];
  if (!stat.isFile()) {
    return { ok: false, kind, bytes: 0, issues: [`deliverable is not a regular file: ${filePath}`] };
  }
  if (stat.size < minBytes) {
    issues.push(`deliverable size (${stat.size} bytes) is below minimum (${minBytes} bytes)`);
  }

  if (kind === "ooxml") {
    const buf = await fs.readFile(filePath);
    const entries = extractZipEntryNames(buf);
    if (!entries) {
      issues.push(`invalid ${ext.toUpperCase()} archive: missing ZIP/OOXML structure`);
      return { ok: false, kind, bytes: stat.size, issues };
    }
    const lowerEntries = new Set(entries.map((e) => e.toLowerCase()));
    if (!lowerEntries.has("[content_types].xml")) {
      issues.push(`invalid ${ext.toUpperCase()} archive: missing [Content_Types].xml`);
    }
    const details: DeliverableVerificationResult["details"] = { entryCount: entries.length };
    if (ext === ".pptx") {
      if (!lowerEntries.has("ppt/presentation.xml")) {
        issues.push("invalid PPTX: missing ppt/presentation.xml");
      }
      const slideCount = entries.filter((e) => /^ppt\/slides\/slide\d+\.xml$/i.test(e)).length;
      details.slideCount = slideCount;
      if (slideCount === 0) {
        issues.push("invalid PPTX: contains 0 slides (no ppt/slides/slide*.xml)");
      }
    } else if (ext === ".docx") {
      if (!lowerEntries.has("word/document.xml")) {
        issues.push("invalid DOCX: missing word/document.xml");
      }
    } else if (ext === ".xlsx") {
      if (!lowerEntries.has("xl/workbook.xml")) {
        issues.push("invalid XLSX: missing xl/workbook.xml");
      }
      const sheetCount = entries.filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e)).length;
      details.sheetCount = sheetCount;
      if (sheetCount === 0) {
        issues.push("invalid XLSX: contains 0 worksheets");
      }
    }
    return { ok: issues.length === 0, kind, bytes: stat.size, issues, details };
  }

  if (kind === "pdf") {
    const buf = await fs.readFile(filePath);
    const header = buf.subarray(0, Math.min(16, buf.length)).toString("latin1");
    if (!header.startsWith("%PDF-")) {
      issues.push("invalid PDF: missing %PDF- header signature");
    }
    const tail = buf.subarray(Math.max(0, buf.length - 1024)).toString("latin1");
    if (!tail.includes("%%EOF")) {
      issues.push("invalid PDF: missing %%EOF trailer (file may be truncated)");
    }
    return { ok: issues.length === 0, kind, bytes: stat.size, issues };
  }

  if (kind === "image") {
    if (ext === ".svg") {
      const content = await fs.readFile(filePath, "utf-8");
      if (!/<svg\b/i.test(content)) {
        issues.push("invalid SVG: missing <svg> root element");
      }
      return { ok: issues.length === 0, kind, bytes: stat.size, issues };
    }
    const buf = await fs.readFile(filePath);
    if (ext === ".png") {
      const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
      const valid = buf.length >= 8 && pngSig.every((b, idx) => buf[idx] === b);
      if (!valid) issues.push("invalid PNG: header signature mismatch");
    } else if (ext === ".jpg" || ext === ".jpeg") {
      const valid = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
      if (!valid) issues.push("invalid JPEG: missing SOI magic bytes");
    } else if (ext === ".webp") {
      const valid =
        buf.length >= 12 &&
        buf.subarray(0, 4).toString("ascii") === "RIFF" &&
        buf.subarray(8, 12).toString("ascii") === "WEBP";
      if (!valid) issues.push("invalid WebP: missing RIFF/WEBP header");
    }
    return { ok: issues.length === 0, kind, bytes: stat.size, issues };
  }

  if (kind === "binary") {
    return { ok: issues.length === 0, kind, bytes: stat.size, issues };
  }

  const content = await fs.readFile(filePath, "utf-8");
  if (!content.trim()) {
    issues.push("deliverable content is empty or whitespace-only");
  }

  if (kind === "json") {
    try {
      const parsed = JSON.parse(content) as unknown;
      if (options.requiredJsonKeys && options.requiredJsonKeys.length > 0) {
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          issues.push("JSON deliverable must be an object to satisfy requiredJsonKeys");
        } else {
          const record = parsed as Record<string, unknown>;
          for (const key of options.requiredJsonKeys) {
            if (!(key in record)) {
              issues.push(`missing required JSON key: ${key}`);
            }
          }
        }
      }
    } catch (err) {
      issues.push(`invalid JSON syntax: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (kind === "markdown" && options.requiredHeadings && options.requiredHeadings.length > 0) {
    const headings = content
      .split(/\r?\n/)
      .map((line) => line.match(/^#{1,6}\s+(.+?)\s*$/)?.[1]?.trim())
      .filter((h): h is string => Boolean(h));
    for (const expected of options.requiredHeadings) {
      const matched = headings.some((h) => h.toLowerCase().includes(expected.toLowerCase()));
      if (!matched) {
        issues.push(`missing required markdown heading: ${expected}`);
      }
    }
  }

  if (kind === "html") {
    if (!/<(?:!doctype\s+html|html|head|body|main|section|article|div|h1|p|table)\b/i.test(content)) {
      issues.push("HTML deliverable is missing basic structural HTML tags");
    }
  }

  if (kind === "csv") {
    const nonEmptyLines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (nonEmptyLines.length === 0) {
      issues.push("CSV deliverable has no rows");
    } else if (!nonEmptyLines[0]!.includes(",") && !nonEmptyLines[0]!.includes("\t") && nonEmptyLines.length === 1) {
      issues.push("CSV deliverable appears to lack delimited columns or data rows");
    }
  }

  if (options.requiredKeywords && options.requiredKeywords.length > 0) {
    const lower = content.toLowerCase();
    for (const keyword of options.requiredKeywords) {
      if (!lower.includes(keyword.toLowerCase())) {
        issues.push(`missing required keyword: ${keyword}`);
      }
    }
  }

  return { ok: issues.length === 0, kind, bytes: stat.size, issues };
}
