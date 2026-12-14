"use strict";

const path = require("node:path");

const EXECUTABLE_OPEN_DENYLIST = new Set([
  // Windows executables & script hosts
  ".exe", ".bat", ".cmd", ".com", ".msi", ".msp", ".mst", ".msc", ".ps1", ".psm1", ".psd1",
  ".vbs", ".vbe", ".js", ".jse", ".mjs", ".cjs", ".wsf", ".wsh", ".scr", ".pif", ".lnk",
  ".url", ".scf", ".appref-ms", ".reg", ".hta", ".cpl", ".dll", ".sys", ".inf", ".ins", ".isp",
  ".gadget", ".chm",
  // POSIX / macOS / Linux / cross-platform scripts & binaries
  ".sh", ".bash", ".zsh", ".ksh", ".csh", ".fish", ".command", ".tool", ".app", ".action",
  ".workflow", ".scpt", ".applescript", ".osascript", ".pkg", ".dmg", ".mpkg", ".py", ".pyw",
  ".rb", ".pl", ".php", ".jar", ".war", ".class", ".desktop", ".appimage", ".run", ".bin",
  ".elf", ".so", ".dylib", ".ts", ".mts", ".cts", ".iso", ".img", ".vhd", ".vhdx",
]);

const SENSITIVE_BASENAMES = new Set([
  ".env",
  ".env.local",
  ".env.development",
  ".env.production",
  ".env.test",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "credentials.json",
  "service-account.json",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  "daemon.token",
  "kill-switch.json",
]);

const SENSITIVE_SUFFIXES = [".pem", ".key", ".p12", ".pfx", ".kdbx"];

const SENSITIVE_PATH_FRAGMENTS = [
  "/.ssh/",
  "/.gnupg/",
  "/.aws/",
  "/.kube/",
  "/.git/config",
  "/.git/hooks/",
  "/.git/credentials",
  "/.qling/",
  "/etc/passwd",
  "/etc/shadow",
  "/etc/sudoers",
  "c:/windows/system32/",
];

function isExecutableOpenTarget(realPath, statMode = 0, platform = process.platform) {
  const ext = path.extname(String(realPath ?? "")).toLowerCase();
  if (EXECUTABLE_OPEN_DENYLIST.has(ext)) {
    return {
      blocked: true,
      reason: `出于安全考虑，禁止直接打开可执行或脚本文件 (${ext})。`,
    };
  }
  if (platform !== "win32" && typeof statMode === "number" && (statMode & 0o111) !== 0) {
    return {
      blocked: true,
      reason: "出于安全考虑，禁止直接打开具有可执行权限的文件。",
    };
  }
  return { blocked: false };
}

function isSensitiveAttachmentPath(realPath) {
  const resolved = path.resolve(String(realPath ?? ""));
  const norm = resolved.replace(/\\/g, "/").toLowerCase();
  const base = path.posix.basename(norm).replace(/[. ]+$/, "");
  if (SENSITIVE_BASENAMES.has(base) || base.startsWith(".env.")) {
    return true;
  }
  if (SENSITIVE_SUFFIXES.some((suffix) => base.endsWith(suffix))) {
    return true;
  }
  if (norm.endsWith("/.git/hooks")) {
    return true;
  }
  return SENSITIVE_PATH_FRAGMENTS.some((fragment) => norm.includes(fragment));
}

function normalizeRootForCompare(target, platform = process.platform) {
  const resolved = path.resolve(String(target ?? ""));
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isPathWithinAuthorizedRoots(realPath, roots, platform = process.platform) {
  const candidate = normalizeRootForCompare(realPath, platform);
  for (const rawRoot of roots) {
    if (!rawRoot) continue;
    const root = normalizeRootForCompare(rawRoot, platform);
    if (candidate === root) return true;
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    if (candidate.startsWith(prefix)) return true;
  }
  return false;
}

module.exports = {
  EXECUTABLE_OPEN_DENYLIST,
  isExecutableOpenTarget,
  isSensitiveAttachmentPath,
  isPathWithinAuthorizedRoots,
};
