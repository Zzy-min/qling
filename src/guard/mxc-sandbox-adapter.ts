// ============================================================
// 轻灵 - OS 沙箱 MXC 后端适配契约（core-services 层）
// 探测 Windows AppContainer / MXC CLI 运行时，生成进程级/会话级隔离启动参数，
// 剔除宿主机敏感凭证环境变量并注入本地 ZeroCredentialEgressProxy 代理变量。
// ============================================================

import { existsSync } from "node:fs";
import path from "node:path";
import {
  SoftPathSandboxDriver,
  type SandboxCapabilities,
  type SandboxDriver,
  type SandboxPathCheck,
} from "./sandbox-driver.js";

export type MxcBackendMode = "mxc-process" | "mxc-session";

export interface MxcRuntimeDetection {
  available: boolean;
  binaryPath?: string;
  reason?: string;
}

export interface MxcLaunchSpec {
  binaryPath: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  strippedEnvKeys: string[];
}

export const SENSITIVE_ENV_KEY_PATTERN = /(?:_API_KEY|_SECRET|_TOKEN|_PASSWORD|_CREDENTIAL)$/i;

const EXPLICIT_SENSITIVE_KEYS = new Set([
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "FEISHU_APP_SECRET",
]);

export function detectMxcRuntime(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): MxcRuntimeDetection {
  const override = env.QLING_MXC_BIN?.trim();
  if (override) {
    if (existsSync(override)) {
      return { available: true, binaryPath: override };
    }
    return { available: false, reason: `QLING_MXC_BIN not found: ${override}` };
  }

  const exeName = platform === "win32" ? "mxc.exe" : "mxc";
  const pathEnv = env.PATH ?? env.Path ?? "";
  const entries = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of entries) {
    const candidate = path.join(dir, exeName);
    if (existsSync(candidate)) {
      return { available: true, binaryPath: candidate };
    }
  }

  return { available: false, reason: `${exeName} not found on PATH` };
}

export function buildMxcLaunchSpec(options: {
  mode: MxcBackendMode;
  workspaceDir: string;
  command: string;
  args?: string[];
  binaryPath?: string;
  egressProxyUrl?: string;
  env?: NodeJS.ProcessEnv;
  allowlistEnvKeys?: string[];
}): MxcLaunchSpec {
  const resolvedWorkspace = path.resolve(options.workspaceDir);
  const allowlist = new Set((options.allowlistEnvKeys ?? []).map((k) => k.toUpperCase()));
  const sourceEnv = options.env ?? process.env;
  const cleanEnv: Record<string, string> = {};
  const strippedEnvKeys: string[] = [];

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    const isSensitive =
      !allowlist.has(upper) &&
      (EXPLICIT_SENSITIVE_KEYS.has(upper) || SENSITIVE_ENV_KEY_PATTERN.test(upper));
    if (isSensitive) {
      strippedEnvKeys.push(key);
      continue;
    }
    cleanEnv[key] = value;
  }

  cleanEnv.QLING_SANDBOX_MODE = options.mode;
  if (options.egressProxyUrl) {
    cleanEnv.HTTP_PROXY = options.egressProxyUrl;
    cleanEnv.HTTPS_PROXY = options.egressProxyUrl;
    cleanEnv.NO_PROXY = "127.0.0.1,localhost";
  }

  const mxcModeFlag = options.mode === "mxc-session" ? "session" : "process";
  const binaryPath = options.binaryPath ?? "mxc";
  const args = [
    "run",
    "--mode",
    mxcModeFlag,
    "--workspace",
    resolvedWorkspace,
    "--",
    options.command,
    ...(options.args ?? []),
  ];

  return {
    binaryPath,
    args,
    cwd: resolvedWorkspace,
    env: cleanEnv,
    strippedEnvKeys: strippedEnvKeys.sort(),
  };
}

export class MxcSandboxDriver implements SandboxDriver {
  readonly kind: MxcBackendMode;
  private readonly pathFallback = new SoftPathSandboxDriver();

  constructor(
    mode: MxcBackendMode,
    private readonly detection: MxcRuntimeDetection
  ) {
    this.kind = mode;
  }

  capabilities(): SandboxCapabilities {
    return {
      kind: this.kind,
      osIsolated: true,
      networkProxySupported: true,
      sessionIsolated: this.kind === "mxc-session",
      available: this.detection.available,
      note: this.detection.binaryPath
        ? `MXC OS isolation via ${this.detection.binaryPath}`
        : this.detection.reason,
    };
  }

  checkWritePath(
    targetPath: string,
    workspaceDir: string,
    options?: { allowSensitive?: boolean }
  ): SandboxPathCheck {
    return this.pathFallback.checkWritePath(targetPath, workspaceDir, options);
  }

  buildLaunchSpec(options: {
    workspaceDir: string;
    command: string;
    args?: string[];
    egressProxyUrl?: string;
    env?: NodeJS.ProcessEnv;
    allowlistEnvKeys?: string[];
  }): MxcLaunchSpec {
    return buildMxcLaunchSpec({
      mode: this.kind,
      binaryPath: this.detection.binaryPath,
      ...options,
    });
  }
}
