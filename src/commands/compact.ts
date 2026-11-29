import { SlashCommand } from "./types.js";
import { parseCompactArgs } from "../session/compact-args.js";

export const compactCommand: SlashCommand = {
  name: "/compact",
  aliases: ["/压缩"],
  description: "手动压缩上下文；可指定保留条数与主题焦点",
  usage: "/compact [n|--keep n] [主题...|--theme 主题]",
  execute: async (args, context) => {
    if (typeof (context.agentLoop as any).compactSessionNow !== "function") {
      context.writeError("❌ 当前 AgentLoop 不支持手动上下文压缩。");
      return;
    }

    const opts = parseCompactArgs(args);
    const result = await (context.agentLoop as any).compactSessionNow({
      // 未显式 --keep 时交给 AgentLoop 按 token 预算决定保留窗口
      recentKeep: opts.explicitKeep ? opts.recentKeep : undefined,
      theme: opts.theme,
    });
    if (typeof (context.agentLoop as any).checkpointSession === "function") {
      await (context.agentLoop as any).checkpointSession();
    }
    context.writeLine("");
    context.writeLine("🗜️ 【上下文压缩】");
    context.writeLine("-----------------------------------------");
    context.writeLine(`压缩前消息数 : ${result.beforeCount}`);
    context.writeLine(`压缩后消息数 : ${result.afterCount}`);
    if (typeof result.beforeTokens === "number" && typeof result.afterTokens === "number") {
      context.writeLine(`本地 token 估计: ${result.beforeTokens} → ${result.afterTokens}`);
    }
    context.writeLine(`保留最近条数 : ${result.recentKeep ?? opts.recentKeep}`);
    context.writeLine(`主题焦点     : ${result.theme || opts.theme || "(无)"}`);
    context.writeLine(`发生压缩     : ${result.changed ? "是" : "否"}`);
    if (result.failureReason) {
      context.writeLine(`失败原因     : ${result.failureReason}`);
    }
    context.writeLine("说明         : 旧消息摘要 + 确定性事实台账注入；近期消息（含 tool chain）尽量原样保留。");
    context.writeLine("自动压缩     : 默认开启（超阈值每轮前触发）；QLING_AUTO_COMPACT=0 可关");
    context.writeLine("-----------------------------------------");
    context.writeLine("");
  },
};
