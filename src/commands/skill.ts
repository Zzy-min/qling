import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SlashCommand } from "./types.js";
import { runSkill, getSkillDirs } from "../tools/skill.js";
import { listSkills, searchSkills } from "../skills/registry.js";
import { curateSkillCatalog } from "../skills/skill-catalog.js";
import { approveAndPromoteSkillDraft, listSkillDrafts } from "../skills/draft-approval.js";
import { validateAaifSkillMarkdown } from "../skills/aaif-validator.js";
import { packMcpbBundle, verifyMcpbBundle } from "../skills/mcpb-bundle.js";
import { getRuntimeRootsFromEnv } from "../runtime-paths.js";
import { openOptionPickerOrFallback } from "../tui/option-picker-helpers.js";
import { formatSkillSummaryLines, summarizeSkillOutput } from "../tui/skill-summary.js";

export const skillCommand: SlashCommand = {
  name: "/skill",
  aliases: ["/技能"],
  description: "技能切换器：选择可执行/可读的本地 skill",
  usage: "/skill [list|search <query>|drafts|approve <name>|validate <path>|pack-mcpb <dir> <out>|verify-mcpb <file>|name [--full]|archived]",
  execute: async (args, context) => {
    const [subcommand, ...rest] = args;
    const normalized = String(subcommand ?? "").trim().toLowerCase();

    const writeSkillResult = (name: string, output: string, full = false): void => {
      if (full) {
        for (const line of String(output ?? "").split("\n")) context.writeLine(line);
        return;
      }
      const summary = summarizeSkillOutput(output, name);
      context.writeLine(`✦  Skill: ${summary.name}  ·  技能摘要`);
      if (summary.description) context.writeLine(`  ${summary.description}`);
      context.writeLine(`  ${summary.lineCount} 行 · 已注入模型上下文`);
      if (summary.headings.length > 0) {
        context.writeLine(`  章节: ${summary.headings.slice(0, 4).join(" / ")}`);
      }
      if (summary.warnings.length > 0) {
        context.writeLine(`  安全警告: ${summary.warnings.length} 条`);
      }
      context.writeLine(`  完整正文: /skill ${name} --full`);
    };

    const loadCatalog = async (query?: string) => {
      let dirs: string[] = [];
      try {
        dirs = getSkillDirs();
      } catch {
        dirs = [];
      }
      const raw = query
        ? await searchSkills(query, dirs)
        : await listSkills(dirs);
      return curateSkillCatalog(raw);
    };

    const openSkillPicker = async (query?: string): Promise<boolean> => {
      const { usable, archived } = await loadCatalog(query);
      if (usable.length === 0) {
        context.writeLine(query ? `(无可用匹配: ${query})` : "(无可用技能)");
        if (archived.length > 0) {
          context.writeLine(
            `已归档/占位 ${archived.length} 个 · /skill archived 可查看`
          );
        }
        return false;
      }
      // Grok 对齐：filterable 切换器内可键入（含空格）检索 skill
      // 打开前清空输入区，避免残留 `/skill` 干扰过滤
      if (typeof context.setInputDraft === "function") {
        context.setInputDraft(query ? String(query) : "");
      }
      return openOptionPickerOrFallback(
        context,
        {
          title: query ? `技能 · ${query}` : "技能切换 · Skills",
          footerHint: `键入检索(可空格) · ↑/↓ · Enter 加载 · Esc · 可用 ${usable.length} · 归档 ${archived.length}`,
          filterable: true,
          items: usable.slice(0, 80).map((s) => ({
            id: s.name,
            label: s.name,
            description: (s.description || "").slice(0, 60),
          })),
          onPick: async (item) => {
            if (!item.id) return;
            const result = await runSkill({ name: item.id });
            if (result.is_error) {
              context.writeError(result.output);
              return;
            }
            writeSkillResult(item.id, result.output);
          },
        },
        () => {
          for (const s of usable.slice(0, 40)) {
            context.writeLine(
              `- ${s.name}${s.description ? `  ${s.description.slice(0, 50)}` : ""}`
            );
          }
          if (archived.length > 0) {
            context.writeLine(`(另有 ${archived.length} 个已归档/占位 · /skill archived)`);
          }
        }
      );
    };

    if (
      normalized === "" ||
      normalized === "list" ||
      normalized === "ls" ||
      normalized === "pick"
    ) {
      await openSkillPicker();
      return;
    }

    if (normalized === "archived" || normalized === "archive" || normalized === "归档") {
      const { archived } = await loadCatalog();
      if (archived.length === 0) {
        context.writeLine("(无归档项)");
        return;
      }
      // 归档列表也用切换器，仅展示说明（Enter 不加载执行）
      openOptionPickerOrFallback(
        context,
        {
          title: "已归档 / 不可执行 Skills",
          footerHint: "↑/↓ 浏览 · Enter 关闭说明 · Esc 取消 · 不执行",
          items: archived.slice(0, 80).map((s) => ({
            id: s.name,
            label: s.name,
            description: `${(s.description || "占位/模板/重复").slice(0, 40)} · archived`,
          })),
          onPick: (item) => {
            context.writeLine(
              `📦 ${item.label} 已归档（模板/占位/他端），轻灵不加载执行。`
            );
          },
        },
        () => {
          for (const s of archived.slice(0, 40)) {
            context.writeLine(`- ${s.name}  (archived)`);
          }
        }
      );
      return;
    }

    if (normalized === "search") {
      const q = rest.join(" ").trim();
      if (!q) {
        context.writeError("用法: /skill search <query>");
        return;
      }
      await openSkillPicker(q);
      return;
    }

    if (normalized === "drafts") {
      const roots = getRuntimeRootsFromEnv();
      const draftsDir = `${roots.fileStateDir}/skill-drafts`;
      const drafts = await listSkillDrafts(draftsDir);
      if (drafts.length === 0) {
        context.writeLine("(暂无待审核技能草案)");
        return;
      }
      for (const d of drafts) {
        context.writeLine(`- ${d.name}  sha256=${d.sha256.slice(0, 12)}  (${d.draftPath})`);
      }
      return;
    }

    if (normalized === "approve") {
      const target = rest.join(" ").trim();
      if (!target) {
        context.writeError("用法: /skill approve <name>");
        return;
      }
      const roots = getRuntimeRootsFromEnv();
      const draftsDir = `${roots.fileStateDir}/skill-drafts`;
      const drafts = await listSkillDrafts(draftsDir);
      const match = drafts.find((d) => d.name === target);
      if (!match) {
        context.writeError(`未找到技能草案: ${target}`);
        return;
      }
      const promoted = await approveAndPromoteSkillDraft({
        draftPath: match.draftPath,
        activeSkillsDir: `${roots.fileStateDir}/skills`,
        ledgerPath: `${roots.fileStateDir}/skill-trust-ledger.json`,
      });
      context.writeLine(
        `✅ 已批准并签入技能 ${promoted.skillName} (sha256=${promoted.sha256.slice(0, 12)})`
      );
      return;
    }

    if (normalized === "validate") {
      const targetPath = rest.join(" ").trim();
      if (!targetPath) {
        context.writeError("用法: /skill validate <SKILL.md路径>");
        return;
      }
      const raw = await fs.readFile(path.resolve(targetPath), "utf8");
      const result = validateAaifSkillMarkdown(raw);
      if (result.valid) {
        context.writeLine(
          `✅ AAIF SKILL.md 校验通过: ${result.frontmatter.name} (~${result.startupTokenEstimate} tokens)`
        );
      } else {
        context.writeError(`❌ AAIF SKILL.md 校验失败: ${result.errors.join("; ")}`);
      }
      for (const w of result.warnings) context.writeLine(`⚠️ ${w}`);
      return;
    }

    if (normalized === "pack-mcpb") {
      const [srcDir, outFile] = rest;
      if (!srcDir || !outFile) {
        context.writeError("用法: /skill pack-mcpb <skillDir> <out.mcpb>");
        return;
      }
      const resolvedDir = path.resolve(srcDir);
      const entries = await fs.readdir(resolvedDir);
      const files: Array<{ name: string; data: Buffer }> = [];
      for (const entry of entries) {
        const full = path.join(resolvedDir, entry);
        const st = await fs.stat(full);
        if (st.isFile()) files.push({ name: entry, data: await fs.readFile(full) });
      }
      const bundle = packMcpbBundle({
        files,
        signingSecret: process.env.QLING_MCPB_SIGNING_SECRET || undefined,
      });
      await fs.writeFile(path.resolve(outFile), bundle);
      context.writeLine(`✅ 已生成 ESRP 兼容 .mcpb (${files.length} 文件, ${bundle.length} 字节): ${outFile}`);
      return;
    }

    if (normalized === "verify-mcpb") {
      const targetFile = rest.join(" ").trim();
      if (!targetFile) {
        context.writeError("用法: /skill verify-mcpb <file.mcpb>");
        return;
      }
      const bytes = await fs.readFile(path.resolve(targetFile));
      const res = verifyMcpbBundle(bytes, {
        signingSecret: process.env.QLING_MCPB_SIGNING_SECRET || undefined,
      });
      if (res.valid) {
        context.writeLine(`✅ .mcpb 校验通过 (alg=${res.alg}, EOCD=${res.eocdCommentLength}B, files=${res.entries.length})`);
      } else {
        context.writeError(`❌ .mcpb 校验失败: ${res.error ?? "invalid bundle"}`);
      }
      return;
    }

    const full = args.some((arg) => arg === "--full" || arg === "-f");
    const skillName = args
      .filter((arg) => arg !== "--full" && arg !== "-f")
      .join(" ")
      .trim();
    const result = await runSkill({ name: skillName });
    if (result.is_error) {
      context.writeError(result.output);
      return;
    }
    writeSkillResult(skillName, result.output, full);
  },
};
