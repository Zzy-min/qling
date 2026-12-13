const observations = new Set([
  "read", "read_anchored", "list_dir", "glob", "grep", "search", "code_symbols",
  "repo_map", "repo_query", "impact_analysis", "memory_search", "tool_search",
  "search_tool", "bg_list", "bg_wait", "url_fetch", "computer_use",
  "web_search", "web_fetch", "deepseek_search", "deepseek_fetch",
]);

// HTTP methods and desktop actions still require their argument-specific checks.
export function isPlanObservation(name: string, declaredReadOnly = false): boolean {
  return observations.has(name) || (name.startsWith("mcp__") && declaredReadOnly === true);
}
