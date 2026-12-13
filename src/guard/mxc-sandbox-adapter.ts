// ============================================================
// 轻灵 - OS 沙箱 MXC 后端适配契约（core-services 层）
// 探测 Windows AppContainer / MXC CLI 运行时，生成进程级/会话级隔离启动参数，
// 剔除宿主机敏感凭证环境变量并注入本地 ZeroCredentialEgressProxy 代理变量。
// ============================================================

import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  SoftPathSandboxDriver,
  type SandboxCapabilities,
  type SandboxDriver,
  type SandboxPathCheck,
} from "./sandbox-types.js";

export type MxcBackendMode = "mxc-process" | "mxc-session" | "docker-microvm";
export type ContainerCliBackend = "wxc-exec" | "mxc" | "docker" | "bwrap" | "seatbelt";

export interface MxcRuntimeDetection {
  available: boolean;
  binaryPath?: string;
  backend?: ContainerCliBackend;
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
      const base = path.basename(override).toLowerCase();
      return {
        available: true,
        binaryPath: override,
        backend: base.includes("wxc-exec") ? "wxc-exec" : "mxc",
      };
    }
    return { available: false, reason: `QLING_MXC_BIN not found: ${override}` };
  }

  const candidates: Array<{ exe: string; backend: ContainerCliBackend }> =
    platform === "win32"
      ? [
          { exe: "wxc-exec.exe", backend: "wxc-exec" },
          { exe: "mxc.exe", backend: "mxc" },
        ]
      : [
          { exe: "wxc-exec", backend: "wxc-exec" },
          { exe: "mxc", backend: "mxc" },
        ];
  const pathEnv = env.PATH ?? env.Path ?? "";
  const entries = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of entries) {
    for (const c of candidates) {
      const candidate = path.join(dir, c.exe);
      if (existsSync(candidate)) {
        return { available: true, binaryPath: candidate, backend: c.backend };
      }
    }
  }

  return { available: false, reason: `${candidates.map((c) => c.exe).join("/")} not found on PATH` };
}

const DOCKER_DAEMON_PROBE_TTL_MS = 30_000;
const dockerDaemonProbeCache = new Map<string, { ok: boolean; checkedAt: number }>();
const pendingProbes = new Map<string, Promise<boolean>>();
const probeArgs = ["info", "--format", "{{.ServerVersion}}"];

function probeKey(binaryPath: string, env: NodeJS.ProcessEnv) {
  return JSON.stringify([binaryPath, env.DOCKER_HOST, env.DOCKER_CONTEXT, env.DOCKER_CONFIG, env.DOCKER_TLS_VERIFY, env.DOCKER_CERT_PATH]);
}

export function clearDockerDaemonProbeCache(): void {
  dockerDaemonProbeCache.clear();
  pendingProbes.clear();
}

function isDockerDaemonReachable(binaryPath: string, env: NodeJS.ProcessEnv): boolean {
  if (env.QLING_DOCKER_DAEMON_PROBE === "skip") return true;
  const cacheKey = probeKey(binaryPath, env);
  const now = Date.now();
  const cached = dockerDaemonProbeCache.get(cacheKey);
  if (cached && now - cached.checkedAt < DOCKER_DAEMON_PROBE_TTL_MS) {
    return cached.ok;
  }
  try {
    execFileSync(binaryPath, probeArgs, {
      env,
      timeout: 1500,
      stdio: "ignore",
      windowsHide: true,
    });
    dockerDaemonProbeCache.set(cacheKey, { ok: true, checkedAt: now });
    return true;
  } catch {
    dockerDaemonProbeCache.set(cacheKey, { ok: false, checkedAt: now });
    return false;
  }
}

async function probeDocker(binaryPath: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (env.QLING_DOCKER_DAEMON_PROBE === "skip") return true;
  const key = probeKey(binaryPath, env);
  const cached = dockerDaemonProbeCache.get(key);
  if (cached && Date.now() - cached.checkedAt < DOCKER_DAEMON_PROBE_TTL_MS) return cached.ok;
  const inflight = pendingProbes.get(key);
  if (inflight) return inflight;
  const probe = new Promise<boolean>(done => {
    execFile(binaryPath, probeArgs, { env, timeout: 1500, windowsHide: true }, error => done(!error));
  }).catch(() => false);
  pendingProbes.set(key, probe);
  const ok = await probe;
  if (pendingProbes.get(key) === probe) {
    pendingProbes.delete(key);
    dockerDaemonProbeCache.set(key, { ok, checkedAt: Date.now() });
  }
  return ok;
}

export async function detectOsContainerRuntimeAsync(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<MxcRuntimeDetection> {
  const probes = new Map<string, boolean>();
  // Preserve candidate order, including fallback after an unavailable Docker binary.
  for (;;) {
    let pending: string | undefined;
    const found = findRuntime(env, platform, binary => {
      if (probes.has(binary)) return probes.get(binary)!;
      pending = binary;
      return true;
    });
    if (!pending) return found;
    if (await probeDocker(pending, env)) return found;
    probes.set(pending, false);
  }
}

export function detectOsContainerRuntime(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): MxcRuntimeDetection {
  return findRuntime(env, platform, binary => isDockerDaemonReachable(binary, env));
}

function findRuntime(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, reachable: (binary: string) => boolean): MxcRuntimeDetection {
  const mxc = detectMxcRuntime(env, platform);
  if (mxc.available) return mxc;

  const candidates: Array<{ exe: string; backend: ContainerCliBackend }> =
    platform === "win32"
      ? [{ exe: "docker.exe", backend: "docker" }]
      : platform === "darwin"
        ? [
            { exe: "sandbox-exec", backend: "seatbelt" },
            { exe: "docker", backend: "docker" },
          ]
        : [
            { exe: "bwrap", backend: "bwrap" },
            { exe: "docker", backend: "docker" },
          ];

  const pathEnv = env.PATH ?? env.Path ?? "";
  const entries = pathEnv.split(path.delimiter).filter(Boolean);
  let unreachableDockerReason: string | undefined;
  for (const dir of entries) {
    for (const c of candidates) {
      const candidate = path.join(dir, c.exe);
      if (existsSync(candidate)) {
        if (c.backend === "docker" && !reachable(candidate)) {
          unreachableDockerReason ??= `docker binary found at ${candidate}, but daemon is not reachable`;
          continue;
        }
        return { available: true, binaryPath: candidate, backend: c.backend };
      }
    }
  }
  return {
    available: false,
    reason: unreachableDockerReason ?? "No OS container runtime (wxc-exec/mxc/docker/bwrap/seatbelt) found",
  };
}

export function buildMxcLaunchSpec(options: {
  mode: MxcBackendMode;
  workspaceDir: string;
  command: string;
  args?: string[];
  binaryPath?: string;
  backend?: ContainerCliBackend;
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
  const backend = options.backend ?? "mxc";
  const binaryPath = options.binaryPath ?? backend;
  let args: string[];
  if (backend === "docker") {
    args = [
      "run",
      "--rm",
      "--network=host",
      "-v",
      `${resolvedWorkspace}:/workspace`,
      "-w",
      "/workspace",
      "node:22-alpine",
      options.command,
      ...(options.args ?? []),
    ];
  } else if (backend === "bwrap") {
    args = [
      "--bind",
      resolvedWorkspace,
      resolvedWorkspace,
      "--chdir",
      resolvedWorkspace,
      "--unshare-pid",
      options.command,
      ...(options.args ?? []),
    ];
  } else if (backend === "seatbelt") {
    args = [
      "-p",
      `(version 1) (allow default) (deny file-write* (subpath "/")) (allow file-write* (subpath "${resolvedWorkspace}"))`,
      options.command,
      ...(options.args ?? []),
    ];
  } else {
    args = [
      "run",
      "--mode",
      mxcModeFlag,
      "--workspace",
      resolvedWorkspace,
      "--",
      options.command,
      ...(options.args ?? []),
    ];
  }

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
