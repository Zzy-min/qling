// ============================================================
// Qling Desktop — Secure Provider & Env Settings Helper
// API keys are write-only from Renderer and NEVER returned in plaintext.
// ============================================================

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import * as path from "node:path";
import {
  apiKeyRequiredForEndpoint,
  getProviderPreset,
  knownModelsForProvider,
  listProviderPresets,
  lookupModelWindow,
} from "../providers/presets.js";
import { isUsableApiKey, providerApiKeyEnv } from "../providers/resolve-llm.js";
import type {
  DesktopPermissionMode,
  DesktopProviderPresetSummary,
  DesktopSettingsSnapshot,
} from "./protocol.js";

export function maskSecret(raw: string | undefined): string | null {
  const value = String(raw ?? "").trim();
  if (!isUsableApiKey(value)) return null;
  if (value.length <= 8) return "••••••••";
  return `${value.slice(0, 4)}••••${value.slice(-4)}`;
}

export function buildProviderPresetsSummary(): DesktopProviderPresetSummary[] {
  return listProviderPresets().map((preset) => {
    const known = knownModelsForProvider(preset.provider);
    const models = Array.from(new Set([preset.model, ...known]));
    return {
      id: preset.id,
      displayName: preset.displayName,
      provider: preset.provider,
      endpoint: preset.endpoint,
      model: preset.model,
      requiresApiKey: preset.requiresApiKey,
      contextWindow: preset.contextWindow,
      models,
      tags: preset.tags,
    };
  });
}

export function buildSanitizedSettingsSnapshot(input: {
  provider: string;
  model: string;
  endpoint: string;
  apiKey: string;
  permissionMode: DesktopPermissionMode;
  workspaceDir: string;
  stateDir: string;
  envFile: string;
}): DesktopSettingsSnapshot {
  const requiresApiKey = apiKeyRequiredForEndpoint(input.endpoint, input.provider);
  const usableKey = isUsableApiKey(input.apiKey);
  const win = lookupModelWindow(input.model);
  return {
    provider: input.provider,
    model: input.model,
    endpoint: input.endpoint,
    hasApiKey: usableKey || !requiresApiKey,
    apiKeyMasked: maskSecret(input.apiKey),
    requiresApiKey,
    contextWindow: win?.contextWindow ?? getProviderPreset(input.provider)?.contextWindow ?? null,
    permissionMode: input.permissionMode,
    presets: buildProviderPresetsSummary(),
    storagePaths: {
      workspaceDir: input.workspaceDir,
      stateDir: input.stateDir,
      envFile: input.envFile,
      sessionsDir: path.join(input.stateDir, "sessions"),
      missionsDir: path.join(input.stateDir, "missions"),
    },
  };
}

function escapeEnvValue(value: string): string {
  const clean = value.replace(/[\r\n]/g, "").trim();
  if (/[\s#"'`]/.test(clean)) {
    return JSON.stringify(clean);
  }
  return clean;
}

export async function persistProviderEnvFile(
  envFilePath: string,
  patch: {
    provider: string;
    model: string;
    endpoint: string;
    apiKey?: string;
  }
): Promise<void> {
  await mkdir(path.dirname(envFilePath), { recursive: true });
  let existing = "";
  try {
    existing = await readFile(envFilePath, "utf8");
  } catch {
    existing = "";
  }

  const updates = new Map<string, string>();
  updates.set("QLING_LLM_PROVIDER", patch.provider.trim());
  updates.set("QLING_LLM_MODEL", patch.model.trim());
  updates.set("QLING_LLM_ENDPOINT", patch.endpoint.trim());

  const trimmedKey = patch.apiKey?.trim();
  if (trimmedKey) {
    updates.set("QLING_LLM_API_KEY", trimmedKey);
    const providerEnv = providerApiKeyEnv(patch.provider);
    if (providerEnv) {
      updates.set(providerEnv, trimmedKey);
    }
  }

  const lines = existing ? existing.split(/\r?\n/) : [];
  const written = new Set<string>();
  const nextLines = lines.map((line) => {
    const match = /^\s*([A-Z0-9_]+)\s*=/.exec(line);
    if (match && updates.has(match[1])) {
      written.add(match[1]);
      return `${match[1]}=${escapeEnvValue(updates.get(match[1])!)}`;
    }
    return line;
  });

  for (const [key, value] of updates.entries()) {
    if (!written.has(key)) {
      nextLines.push(`${key}=${escapeEnvValue(value)}`);
    }
  }

  const finalBody = nextLines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
  const tmpPath = `${envFilePath}.${process.pid}.tmp`;
  await writeFile(tmpPath, finalBody, { encoding: "utf8", mode: 0o600 });
  await rename(tmpPath, envFilePath);

  // Sync current process.env for immediate consistency
  for (const [key, value] of updates.entries()) {
    process.env[key] = value;
  }
}
