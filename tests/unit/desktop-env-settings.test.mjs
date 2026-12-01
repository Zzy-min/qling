import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { persistProviderEnvFile } from "../../dist/desktop/env-settings.js";

test("switching provider with a blank key does not carry the old key over", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-env-settings-"));
  const envFile = path.join(dir, ".env");
  try {
    await persistProviderEnvFile(envFile, {
      provider: "openai",
      model: "gpt-5",
      endpoint: "https://api.openai.com/v1",
      apiKey: "sk-openai-secret-key-value",
    });
    const afterFirst = await fs.readFile(envFile, "utf8");
    assert.match(afterFirst, /QLING_LLM_API_KEY=sk-openai-secret-key-value/);

    // Same provider, blank key: the stored key still belongs here, so it must survive.
    await persistProviderEnvFile(envFile, {
      provider: "openai",
      model: "gpt-5",
      endpoint: "https://api.openai.com/v1",
    });
    assert.match(await fs.readFile(envFile, "utf8"), /QLING_LLM_API_KEY=sk-openai-secret-key-value/);

    // Different provider, blank key: the old key must not follow the user to the new provider.
    await persistProviderEnvFile(envFile, {
      provider: "deepseek",
      model: "deepseek-chat",
      endpoint: "https://api.deepseek.com/v1",
    });
    const afterSwitch = await fs.readFile(envFile, "utf8");
    assert.equal(
      afterSwitch.includes("sk-openai-secret-key-value"),
      false,
      `old key must be cleared on provider change, got:\n${afterSwitch}`
    );
    assert.match(afterSwitch, /QLING_LLM_PROVIDER=deepseek/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
