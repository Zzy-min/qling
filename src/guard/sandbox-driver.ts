// ============================================================
// 轻灵 - v2.0 可插拔 OS 沙箱接口骨架（core-services 层）
// 当前默认实现为 SoftPathSandboxDriver；预留 mxc-process / mxc-session / docker-microvm 契约。
// ============================================================

import path from "node:path";
import {
  SoftPathSandboxDriver,
  type SandboxCapabilities,
  type SandboxDriver,
  type SandboxDriverKind,
  type SandboxPathCheck,
} from "./sandbox-types.js";
import {
  detectMxcRuntime,
  detectOsContainerRuntime,
  detectOsContainerRuntimeAsync,
  MxcSandboxDriver,
} from "./mxc-sandbox-adapter.js";

export {
  SoftPathSandboxDriver,
  type SandboxCapabilities,
  type SandboxDriver,
  type SandboxDriverKind,
  type SandboxPathCheck,
};

export async function resolveSandboxDriverAsync(
  requestedKind?: SandboxDriverKind | "auto", env: NodeJS.ProcessEnv = process.env,
) {
  const kind = requestedKind ?? env.QLING_SANDBOX_DRIVER ?? "auto";
  if (kind !== "auto" && kind !== "docker-microvm") return resolveSandboxDriver(requestedKind, env);
  const detected = await detectOsContainerRuntimeAsync(env);
  return chooseDriver(requestedKind, env, () => detected);
}

export function resolveSandboxDriver(
  requestedKind?: SandboxDriverKind | "auto",
  env: NodeJS.ProcessEnv = process.env
){
  return chooseDriver(requestedKind, env, detectOsContainerRuntime);
}

function chooseDriver(
  requestedKind: SandboxDriverKind | "auto" | undefined,
  env: NodeJS.ProcessEnv,
  detect: typeof detectOsContainerRuntime,
): {
  driver: SandboxDriver;
  requestedKind: SandboxDriverKind;
  fallbackApplied: boolean;
} {
  const raw = (requestedKind ?? env.QLING_SANDBOX_DRIVER ?? "auto") as SandboxDriverKind | "auto";
  const normalized: SandboxDriverKind | "auto" =
    raw === "auto" || raw === "mxc-process" || raw === "mxc-session" || raw === "docker-microvm"
      ? raw
      : "soft-path";

  if (normalized === "auto") {
    const mxc = detectMxcRuntime(env);
    if (mxc.available) {
      return {
        driver: new MxcSandboxDriver("mxc-process", mxc),
        requestedKind: "mxc-process",
        fallbackApplied: false,
      };
    }
    const container = detect(env);
    if (container.available) {
      return {
        driver: new MxcSandboxDriver("docker-microvm", container),
        requestedKind: "docker-microvm",
        fallbackApplied: false,
      };
    }
    return {
      driver: new SoftPathSandboxDriver(),
      requestedKind: "soft-path",
      fallbackApplied: false,
    };
  }

  if (normalized === "soft-path") {
    return {
      driver: new SoftPathSandboxDriver(),
      requestedKind: "soft-path",
      fallbackApplied: false,
    };
  }

  if (normalized === "mxc-process" || normalized === "mxc-session") {
    const detection = detectMxcRuntime(env);
    if (detection.available) {
      return {
        driver: new MxcSandboxDriver(normalized, detection),
        requestedKind: normalized,
        fallbackApplied: false,
      };
    }
  }

  if (normalized === "docker-microvm") {
    const detection = detect(env);
    if (detection.available) {
      return {
        driver: new MxcSandboxDriver(normalized, detection),
        requestedKind: normalized,
        fallbackApplied: false,
      };
    }
  }

  // Falls back cleanly to SoftPathSandboxDriver when OS isolation runtime is unavailable.
  return {
    driver: new SoftPathSandboxDriver(),
    requestedKind: normalized,
    fallbackApplied: true,
  };
}
