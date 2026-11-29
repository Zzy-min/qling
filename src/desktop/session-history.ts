import type { SavedSessionSnapshot } from "../session/session-registry.js";
import { isInternalUserNoise } from "../session/session-title.js";

const LEGACY_SUBAGENT_HEADER = /^【子代理角色: (?:explore|review|implement) \/ [^\n]+】\r?\n/;
const LEGACY_TEST_WORKSPACE = /(?:^|\/)(?:qling-auth-verify|qling-verify-\d{8}-[0-9a-f]{7,40})$/i;
const LEGACY_TEMP_TEST_WORKSPACE = /(?:^|\/)temp\/qling-test-[a-z0-9]+$/i;
const LEGACY_TEST_TOOL_CALLS = new Map([
  ["run a bash command", { id: "tc-bash-1", name: "bash" }],
  ["read a file with PII", { id: "tc-read-1", name: "read" }],
  ["read package.json and summarize", { id: "tc-read-1", name: "read" }],
  ["run a command that requires approval", { id: "tc-headless-bash", name: "bash" }],
]);

export function isDesktopMainSession(snapshot: SavedSessionSnapshot): boolean {
  if (snapshot.kind === "subagent" || snapshot.kind === "test") return false;

  const workspace = (snapshot.workspaceDir ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (LEGACY_TEST_WORKSPACE.test(workspace) || LEGACY_TEMP_TEST_WORKSPACE.test(workspace)) {
    return false;
  }

  let firstPrompt: string | undefined;
  for (const message of snapshot.messages) {
    if (message?.role !== "user" || message.synthetic_reason || message.synthetic_key) continue;
    if (typeof message.content !== "string") return true;
    const prompt = message.content.trim();
    if (isInternalUserNoise(prompt)) continue;
    if (firstPrompt !== undefined) return true;
    if (LEGACY_SUBAGENT_HEADER.test(prompt) && /^\[子任务\]\s*$/m.test(prompt)) return false;
    if (prompt !== "run smoke" && !LEGACY_TEST_TOOL_CALLS.has(prompt)) return true;
    firstPrompt = prompt;
  }
  // This single-turn prompt comes from the legacy AgentLoop smoke fixture.
  if (firstPrompt === "run smoke") return false;
  const fixture = firstPrompt === undefined ? undefined : LEGACY_TEST_TOOL_CALLS.get(firstPrompt);
  return !fixture || !snapshot.messages.some((message) =>
    message?.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.some((call) =>
      call?.id === fixture.id && call.function?.name === fixture.name
    )
  );
}
