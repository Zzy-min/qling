import { SlashCommand } from "./types.js";

export const refineCommand: SlashCommand = {
  name: "/refine",
  aliases: ["/总结技能", "/skill-review"],
  description: "基于当前会话立即触发一次技能自我总结与沉淀",
  usage: "/refine [可选关注点]",
  category: "skill",
  argumentHint: "[focus]",
  execute: async (args, context) => {
    const loop = context.agentLoop as {
      runSkillReviewNow?: (focus?: string) => Promise<{
        actions: string[];
        aborted: boolean;
        iterations: number;
        finalText: string;
      }>;
    } | null;

    if (!loop || typeof loop.runSkillReviewNow !== "function") {
      context.writeError("当前运行时不支持技能自我总结（缺少 runSkillReviewNow）。");
      return;
    }

    const focus = args.join(" ").trim() || undefined;
    context.writeLine(focus ? `正在总结技能（关注点: ${focus}）...` : "正在总结当前会话可复用的技能...");
    try {
      const outcome = await loop.runSkillReviewNow(focus);
      if (outcome.aborted) {
        context.writeLine("技能总结已取消。");
        return;
      }
      if (outcome.actions.length > 0) {
        context.writeLine(`✦ 技能已更新: ${outcome.actions.join(" · ")}`);
        return;
      }
      context.writeLine(outcome.finalText?.trim() || "本轮无需沉淀新技能（Nothing to save）。");
    } catch (err) {
      context.writeError(`技能总结失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  },
};
