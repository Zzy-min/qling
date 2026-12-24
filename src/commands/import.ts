// ============================================================
// Phase E2: /import 与 `qling import --from claude-code|codex <file>` 命令
// ============================================================

import { SlashCommand } from "./types.js";
import { getRuntimeRootsFromEnv } from "../runtime-paths.js";
import {
  importExternalSession,
  type ExternalSessionSource,
} from "../session/session-importer.js";

function parseImportArgs(args: string[]): {
  source: ExternalSessionSource | null;
  filePath: string;
  targetModel?: string;
  name?: string;
} {
  let source: ExternalSessionSource | null = null;
  let filePath = "";
  let targetModel: string | undefined;
  let name: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--from" && args[i + 1]) {
      const rawSource = args[++i].trim().toLowerCase();
      if (rawSource === "claude-code" || rawSource === "codex") {
        source = rawSource;
      }
    } else if (arg === "--model" && args[i + 1]) {
      targetModel = args[++i];
    } else if (arg === "--name" && args[i + 1]) {
      name = args[++i];
    } else if (!arg.startsWith("-") && !filePath) {
      filePath = arg;
    }
  }
  return { source, filePath, targetModel, name };
}

export async function runImportCli(
  args: string[],
  options: { stateDir?: string; workspaceDir?: string } = {},
): Promise<number> {
  const parsed = parseImportArgs(args);
  if (!parsed.source || !parsed.filePath) {
    console.error("Usage: qling import --from <claude-code|codex> <transcript-file> [--model deepseek-v4.1-flash] [--name <session>]");
    return 1;
  }
  const roots = getRuntimeRootsFromEnv();
  const result = await importExternalSession({
    source: parsed.source,
    filePath: parsed.filePath,
    stateDir: options.stateDir ?? roots.fileStateDir,
    workspaceDir: options.workspaceDir ?? process.cwd(),
    targetModel: parsed.targetModel,
    name: parsed.name,
  });
  console.log(JSON.stringify(result, null, 2));
  return 0;
}

export const importCommand: SlashCommand = {
  name: "/import",
  aliases: ["/导入"],
  description: "从 Claude Code 或 Codex 导入断点会话并切换高性价比模型续跑",
  usage: "/import --from <claude-code|codex> <file> [--model <model>]",
  execute: async (args, context) => {
    const parsed = parseImportArgs(args);
    if (!parsed.source || !parsed.filePath) {
      context.writeLine("用法: /import --from <claude-code|codex> <会话文件路径> [--model deepseek-v4.1-flash]");
      return;
    }
    try {
      const roots = getRuntimeRootsFromEnv();
      const res = await importExternalSession({
        source: parsed.source,
        filePath: parsed.filePath,
        stateDir: roots.fileStateDir,
        workspaceDir: process.cwd(),
        targetModel: parsed.targetModel,
        name: parsed.name,
      });
      const r = res.report;
      context.writeLine(
        `✅ 已从 ${res.source} 导入 ${r.importedMessages} 条消息（${r.toolCalls} 次工具调用、${r.toolResults} 条工具结果）→ 会话 ${res.name} (目标模型 ${res.targetModel})`,
      );
      if (r.skippedRecords > 0) {
        context.writeLine(
          `   ⚠️ 已跳过 ${r.skippedRecords} 条记录（其中损坏 JSON ${r.corruptedRecords} 条）。`,
        );
      }
      context.writeLine(`   恢复级别: ${r.recoveryLevel}（仅恢复对话历史，原任务执行状态与审批授权未继承）`);
      context.writeLine(`   恢复命令: ${res.resumeCommand}`);
    } catch (err) {
      context.writeError(`导入失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  },
};
