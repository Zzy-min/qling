import { ToolDefinition, ToolResult } from "../types.js";
import { manageSkill, SkillManageAction } from "../skills/skill-manager.js";
import { getSkillDirs } from "./skill.js";
import { toolError, toolSuccess } from "./error-utils.js";

export const skillManageTool: ToolDefinition = {
  name: "skill_manage",
  description:
    "Create, patch, edit, or add support files (references/, templates/, scripts/) to reusable procedural skills in ~/.qling/skills/.",
  longDescription: `创建或更新可复用的程序性技能（SKILL.md 与配套文件）。

**操作类型**:
- action="create": 新建 class-level 技能（name + content，自动补充 YAML frontmatter）
- action="patch": 局部替换已有技能的 SKILL.md（需先读取，传入 old_string / new_string）
- action="edit": 整文件覆写已有技能的 SKILL.md（需先读取，传入 content）
- action="write_file": 在技能目录下写入 references/<topic>.md、templates/<name> 或 scripts/<name>

**护栏**:
- 写入前自动进行安全扫描
- 在后台自我总结阶段修改已有技能前，必须先通过 skill(name=...) 或 read(...) 读取目标文件`,
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["create", "patch", "edit", "write_file"],
        description: "Operation to perform: create | patch | edit | write_file",
      },
      name: {
        type: "string",
        description: "Class-level skill name (kebab-case, e.g. 'ts-vitest-debugging').",
      },
      content: {
        type: "string",
        description: "Full Markdown content (for create, edit, write_file).",
      },
      description: {
        type: "string",
        description: "Optional short description used when auto-generating frontmatter on create.",
      },
      old_string: {
        type: "string",
        description: "Exact substring to replace (for patch).",
      },
      new_string: {
        type: "string",
        description: "Replacement substring (for patch).",
      },
      replace_all: {
        type: "boolean",
        description: "Replace all occurrences of old_string (for patch).",
      },
      file_path: {
        type: "string",
        description: "Relative support file path starting with references/, templates/, or scripts/ (for write_file).",
      },
    },
    required: ["action", "name"],
  },
  examples: [
    'skill_manage action="create" name="vitest-mocking" content="---\nname: vitest-mocking\ndescription: ...\n---\n..."',
    'skill_manage action="patch" name="vitest-mocking" old_string="..." new_string="..."',
    'skill_manage action="write_file" name="vitest-mocking" file_path="references/esm-mocks.md" content="..."',
  ],
  seeAlso: ["skill", "read"],
  scenes: ["knowledge", "planning"],
  priority: 5,
  readOnly: false,
  destructive: false,
  concurrencySafe: false,
  effortHint: "medium",
};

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
