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
  resolveModelCapabilities,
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

export function buildProviderPresetsSummary(activeContext?: {
  provider?: string;
  hasActiveKey?: boolean;
}): DesktopProviderPresetSummary[] {
  const summaries = listProviderPresets().map((preset) => {
    const known = knownModelsForProvider(preset.provider);
    const models = Array.from(new Set([preset.model, ...known]));
    const modelEntries = models.map((id) => ({
      id,
      ...resolveModelCapabilities(preset.provider, id),
    }));
    const envKeyName = providerApiKeyEnv(preset.provider);
    const envHasKey = Boolean(envKeyName && isUsableApiKey(process.env[envKeyName]));
    const isActiveConfigured = Boolean(
      activeContext?.provider &&
        activeContext.provider === preset.provider &&
        activeContext.hasActiveKey
    );
    const available = !preset.requiresApiKey || envHasKey || isActiveConfigured;
    return {
      id: preset.id,
      displayName: preset.displayName,
      provider: preset.provider,
      endpoint: preset.endpoint,
      model: preset.model,
      requiresApiKey: preset.requiresApiKey,
      contextWindow: preset.contextWindow,
      models,
      modelEntries,
      tags: preset.tags,
      available,
    };
  });
  return summaries.sort((a, b) => {
    const aActive = a.provider === activeContext?.provider ? 1 : 0;
    const bActive = b.provider === activeContext?.provider ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    const aAvail = a.available ? 1 : 0;
    const bAvail = b.available ? 1 : 0;
    return bAvail - aAvail;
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
    presets: buildProviderPresetsSummary({ provider: input.provider, hasActiveKey: usableKey || !requiresApiKey }),
    roles: {
      ...(process.env.QLING_LLM_PLANNER_MODEL?.trim() ? { planner: process.env.QLING_LLM_PLANNER_MODEL.trim() } : {}),
      ...(process.env.QLING_LLM_FAST_MODEL?.trim() ? { fast: process.env.QLING_LLM_FAST_MODEL.trim() } : {}),
      ...(process.env.QLING_LLM_FALLBACK_MODEL?.trim() ? { fallback: process.env.QLING_LLM_FALLBACK_MODEL.trim() } : {}),
    },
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

/** Records which provider the stored generic API key belongs to. */
const API_KEY_OWNER_KEY = "QLING_LLM_API_KEY_PROVIDER";

/** Reads a single key out of an existing .env body without disturbing the rest of the file. */
function readEnvValue(body: string, key: string): string | null {
  const match = new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`, "m").exec(body);
  if (!match) return null;
  const raw = match[1].trim();
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(raw) as string;
    } catch {
      return raw.slice(1, -1);
    }
  }
  return raw;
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
  const removals = new Set<string>();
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
    updates.set(API_KEY_OWNER_KEY, patch.provider.trim());
  } else {
    // Blank key + changed provider: the stored generic key belonged to the previous provider, so it
    // must not be inherited by the new one (which would send it to a different endpoint on restart).
    const previousProvider = readEnvValue(existing, API_KEY_OWNER_KEY) ?? readEnvValue(existing, "QLING_LLM_PROVIDER");
    const nextProvider = patch.provider.trim();
    if (previousProvider && previousProvider !== nextProvider) {
      for (const key of [
        "QLING_LLM_API_KEY",
        "QLING_LLM_API_KEY_ENDPOINT",
        providerApiKeyEnv(previousProvider),
        providerApiKeyEnv(nextProvider),
      ]) {
        if (key) removals.add(key);
      }
      removals.add(API_KEY_OWNER_KEY);
    }
  }

  const lines = existing ? existing.split(/\r?\n/) : [];
  const written = new Set<string>();
  const nextLines: string[] = [];
  for (const line of lines) {
    const match = /^\s*([A-Z0-9_]+)\s*=/.exec(line);
    const key = match?.[1];
    if (key && removals.has(key)) continue;
    if (key && updates.has(key)) {
      written.add(key);
      nextLines.push(`${key}=${escapeEnvValue(updates.get(key)!)}`);
      continue;
    }
    nextLines.push(line);
  }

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
  for (const key of removals) {
    delete process.env[key];
  }
  for (const [key, value] of updates.entries()) {
    process.env[key] = value;
  }
}

export async function persistModelRolesEnvFile(
  envFilePath: string,
  roles: { planner?: string; fast?: string; fallback?: string }
): Promise<void> {
  await mkdir(path.dirname(envFilePath), { recursive: true });
  let existing = "";
  try {
    existing = await readFile(envFilePath, "utf8");
  } catch {
    existing = "";
  }
  const entries: Array<[string, string | undefined]> = [
    ["QLING_LLM_PLANNER_MODEL", roles.planner?.trim() || undefined],
    ["QLING_LLM_FAST_MODEL", roles.fast?.trim() || undefined],
    ["QLING_LLM_FALLBACK_MODEL", roles.fallback?.trim() || undefined],
  ];
  const updates = new Map<string, string>();
  const removals = new Set<string>();
  for (const [key, val] of entries) {
    if (val) updates.set(key, val);
    else removals.add(key);
  }
  const nextLines: string[] = [];
  const written = new Set<string>();
  for (const line of existing.split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=/.exec(line);
    const key = match?.[1];
    if (key && removals.has(key)) continue;
    if (key && updates.has(key)) {
      if (written.has(key)) continue;
      written.add(key);
      nextLines.push(`${key}=${escapeEnvValue(updates.get(key)!)}`);
      continue;
    }
    nextLines.push(line);
  }
  for (const [key, value] of updates.entries()) {
    if (!written.has(key)) nextLines.push(`${key}=${escapeEnvValue(value)}`);
  }
  const finalBody = nextLines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
  const tmpPath = `${envFilePath}.${process.pid}.tmp`;
  await writeFile(tmpPath, finalBody, { encoding: "utf8", mode: 0o600 });
  await rename(tmpPath, envFilePath);

  for (const key of removals) delete process.env[key];
  for (const [key, value] of updates.entries()) process.env[key] = value;
}

/**
 * Persist an interactive provider/model selection to `.env` without wiping
 * provider-scoped API keys (e.g. `DEEPSEEK_API_KEY`, `MISTRAL_API_KEY`).
 * When switching providers, only the stale generic `QLING_LLM_API_KEY` and its
 * owner tag are cleared so credentials cannot leak to a different endpoint.
 */
export async function persistActiveModelSelectionEnvFile(
  envFilePath: string,
  selection: {
    provider: string;
    model: string;
    endpoint: string;
  }
): Promise<void> {
  await mkdir(path.dirname(envFilePath), { recursive: true });
  let existing = "";
  try {
    existing = await readFile(envFilePath, "utf8");
  } catch {
    existing = "";
  }

  const nextProvider = selection.provider.trim();
  const previousProvider =
    readEnvValue(existing, API_KEY_OWNER_KEY) ?? readEnvValue(existing, "QLING_LLM_PROVIDER");
  const updates = new Map<string, string>([
    ["QLING_LLM_PROVIDER", nextProvider],
    ["QLING_LLM_MODEL", selection.model.trim()],
    ["QLING_LLM_ENDPOINT", selection.endpoint.trim()],
  ]);
  const removals = new Set<string>();
  if (previousProvider && previousProvider !== nextProvider) {
    removals.add("QLING_LLM_API_KEY");
    removals.add("QLING_LLM_API_KEY_ENDPOINT");
    removals.add(API_KEY_OWNER_KEY);
  }

  const lines = existing ? existing.split(/\r?\n/) : [];
  const written = new Set<string>();
  const nextLines: string[] = [];
  for (const line of lines) {
    const match = /^\s*([A-Z0-9_]+)\s*=/.exec(line);
    const key = match?.[1];
    if (key && removals.has(key)) continue;
    if (key && updates.has(key)) {
      if (written.has(key)) continue;
      written.add(key);
      nextLines.push(`${key}=${escapeEnvValue(updates.get(key)!)}`);
      continue;
    }
    nextLines.push(line);
  }
  for (const [key, value] of updates.entries()) {
    if (!written.has(key)) {
      nextLines.push(`${key}=${escapeEnvValue(value)}`);
    }
  }

  const finalBody = nextLines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
  const tmpPath = `${envFilePath}.${process.pid}.tmp`;
  await writeFile(tmpPath, finalBody, { encoding: "utf8", mode: 0o600 });
  await rename(tmpPath, envFilePath);

  for (const key of removals) delete process.env[key];
  for (const [key, value] of updates.entries()) process.env[key] = value;
}
