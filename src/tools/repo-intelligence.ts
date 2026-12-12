import type { ToolResult } from "../types.js";
import { RepoIndexService } from "../repo-index/service.js";
import { getRuntimeRootsFromEnv } from "../runtime-paths.js";
import { toolError, toolSuccess } from "./error-utils.js";

const services = new Map<string, RepoIndexService>();

function service(): RepoIndexService {
  const roots = getRuntimeRootsFromEnv();
  const workspaceDir = roots.workspaceDir ?? process.cwd();
  const key = `${workspaceDir}\0${roots.fileStateDir}`;
  const existing = services.get(key);
  if (existing) return existing;
  const created = new RepoIndexService({ workspaceDir, stateDir: roots.fileStateDir });
  services.set(key, created);
  if (services.size > 16) services.delete(services.keys().next().value as string);
  return created;
}

export { repoMapTool } from "./manifest.js";

export { repoQueryTool } from "./manifest.js";

export { impactAnalysisTool } from "./manifest.js";

export async function runRepoMap(args: { mentioned?: unknown; token_budget?: number }): Promise<ToolResult> {
  try {
    const mentioned = Array.isArray(args.mentioned) ? args.mentioned.map(String) : [];
    const result = await service().renderMap({ mentioned, tokenBudget: args.token_budget });
    return toolSuccess(`[repo-map revision=${result.snapshot.revision} tokens~${result.estimatedTokens} truncated=${result.truncated}]\n${result.text}`);
  } catch (error) { return toolError("REPO_INDEX_FAILED", error instanceof Error ? error.message : String(error)); }
}

export async function runRepoQuery(args: { query?: string; limit?: number }): Promise<ToolResult> {
  const query = String(args.query ?? "").trim();
  if (!query) return toolError("REPO_QUERY_INVALID", "query is required");
  try {
    const result = await service().query({ query, limit: args.limit });
    return toolSuccess([
      ...result.symbols.map((symbol) => `${symbol.file}:${symbol.line} ${symbol.kind} ${symbol.signature}`),
      ...result.files.map((file) => `${file.path} rank=${file.rank.toFixed(5)}`),
    ].join("\n") || "(no repository index matches)");
  } catch (error) { return toolError("REPO_QUERY_FAILED", error instanceof Error ? error.message : String(error)); }
}

export async function runImpactAnalysis(args: { symbol?: string; file?: string; limit?: number }): Promise<ToolResult> {
  if (!args.symbol && !args.file) return toolError("IMPACT_INPUT_REQUIRED", "symbol or file is required");
  try {
    const result = await service().impact(args);
    return toolSuccess(`affected files:\n${result.files.map((file) => `- ${file}`).join("\n")}\n\nedges:\n${result.edges.map((edge) => `- ${edge.kind}: ${edge.from} -> ${edge.to}`).join("\n")}`);
  } catch (error) { return toolError("IMPACT_ANALYSIS_FAILED", error instanceof Error ? error.message : String(error)); }
}
