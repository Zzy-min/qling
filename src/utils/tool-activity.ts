// Legacy agents wrap tool output in JSON. Live call metadata takes precedence.
export function parseToolResultPayload(name: string, output: string, callId?: string, elapsed?: number) {
  const base = { toolName: name, text: output, command: "", durationMs: elapsed ?? 0 };
  if (!output.trimStart().startsWith("{")) return base;
  try {
    const data = JSON.parse(output);
    if (!("output" in data)) return base;
    return {
      toolName: !callId && typeof data.tool === "string" ? data.tool : name,
      text: typeof data.output === "string" ? data.output : JSON.stringify(data.output) ?? output,
      command: typeof data.command === "string" ? data.command : "",
      durationMs: elapsed ?? (Number.isFinite(data.duration) ? Number(data.duration) : 0),
    };
  } catch {
    return base;
  }
}
