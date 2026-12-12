import { ToolResult } from "../types.js";
import { manageSkill, SkillManageAction } from "../skills/skill-manager.js";
import { getSkillDirs } from "./skill.js";
import { toolError, toolSuccess } from "./error-utils.js";

export { skillManageTool } from "./manifest.js";

export async function runSkillManage(args: {
  action?: string;
  name?: string;
  content?: string;
  description?: string;
  old_string?: string;
  new_string?: string;
  replace_all?: boolean;
  file_path?: string;
}): Promise<ToolResult> {
  const action = String(args.action ?? "").trim() as SkillManageAction;
  const result = await manageSkill(
    {
      action,
      name: String(args.name ?? ""),
      content: args.content,
      description: args.description,
      old_string: args.old_string,
      new_string: args.new_string,
      replace_all: args.replace_all,
      file_path: args.file_path,
    },
    { searchDirs: getSkillDirs() },
  );

  if (!result.ok) {
    return toolError(result.code ?? "SKILL_MANAGE_FAILED", result.message);
  }
  return toolSuccess(result.message);
}
