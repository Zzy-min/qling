// ============================================================
// 轻灵 - 零凭证 OS 沙箱运行时接线（core-services 层）
// 组合 KillSwitchController + ZeroCredentialEgressProxy + buildMxcLaunchSpec，
// 为受控子进程自动分配本地临时出站代理并剥离宿主机所有敏感环境变量。
// ============================================================

import { ZeroCredentialEgressProxy } from "./egress-proxy.js";
import { KillSwitchController } from "./kill-switch.js";
import {
  buildMxcLaunchSpec,
  detectOsContainerRuntimeAsync,
  type MxcBackendMode,
  type MxcLaunchSpec,
} from "./mxc-sandbox-adapter.js";

export interface PreparedSandboxLaunch {
  spec: MxcLaunchSpec;
  proxyUrl: string;
  proxy: ZeroCredentialEgressProxy;
  mxcAvailable: boolean;
  dispose: () => Promise<void>;
}

export interface PrepareSandboxLaunchOptions {
  mode?: MxcBackendMode;
  workspaceDir: string;
  command: string;
  args?: string[];
  allowedHosts: string[];
  injectHeadersByHost?: Record<string, Record<string, string>>;
  env?: NodeJS.ProcessEnv;
  allowLoopback?: boolean;
  allowlistEnvKeys?: string[];
}

export class IsolatedSandboxRuntime {
  constructor(
    private readonly options: {
      killSwitch?: KillSwitchController;
      env?: NodeJS.ProcessEnv;
    } = {}
  ) {}

  async prepareLaunch(req: PrepareSandboxLaunchOptions): Promise<PreparedSandboxLaunch> {
    if (this.options.killSwitch?.isActive()) {
      throw new Error("KILL_SWITCH_ACTIVE: sandbox launch refused");
    }

    const credentials = req.injectHeadersByHost
      ? Object.entries(req.injectHeadersByHost).map(([hostPattern, headers]) => ({
          hostPattern,
          headers,
        }))
      : undefined;

    const proxy = new ZeroCredentialEgressProxy({
      allowlistHosts: req.allowedHosts,
      credentials,
      allowLoopback: req.allowLoopback === true,
      killSwitch: this.options.killSwitch,
    });
    const { proxyUrl } = await proxy.start();

    const env = req.env ?? this.options.env ?? process.env;
    const detection = await detectOsContainerRuntimeAsync(env);
    const spec = buildMxcLaunchSpec({
      mode: req.mode ?? "mxc-process",
      workspaceDir: req.workspaceDir,
      command: req.command,
      args: req.args,
      binaryPath: detection.binaryPath,
      backend: detection.backend,
      egressProxyUrl: proxyUrl,
      env,
      allowlistEnvKeys: req.allowlistEnvKeys,
    });

    return {
      spec,
      proxyUrl,
      proxy,
      mxcAvailable: detection.available,
      dispose: async () => {
        await proxy.stop();
      },
    };
  }
}
