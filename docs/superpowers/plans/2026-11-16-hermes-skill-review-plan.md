# Hermes-Style Self-Summarizing Skill Review Implementation Plan

## Steps

1. **Domain Layer — Skill Manager & Guards (`src/skills/skill-manager.ts`)**
   - Implement `runWithSkillReviewContext(fn)` and `markSkillReadInReview(filePath)` using `AsyncLocalStorage<Set<string>>`.
   - Implement `manageSkill(args, options)`:
     - Validate skill name (`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`, no path traversal).
     - Resolve target root (`~/.qling/skills` for new skills; existing user/workspace skill path for `patch`/`edit`/`write_file`, or copy-on-write to `~/.qling/skills` if patching a bundled skill).
     - Enforce read-before-write when inside a `SkillReviewContext` for `patch`, `edit`, and overwriting existing files in `write_file`.
     - Validate `write_file` subpaths strictly start with `references/`, `templates/`, or `scripts/`.
     - Run `scanSkillContent()` before writing; block if `!scan.ok`.
     - Perform atomic write (temp file + rename) and call `clearSkillCache()`.

2. **Tool Integration (`src/tools/skill.ts`, `src/tools/skill-manage.ts`, `src/tools/index.ts`)**
   - In `src/tools/skill.ts`, call `markSkillReadInReview(filePath)` when `runSkill` successfully reads a skill file.
   - Create `src/tools/skill-manage.ts` exporting `skillManageTool` and `runSkillManage`.
   - Register `skillManageTool` and `skill_manage` handler in `src/tools/index.ts` (both `allTools` / `toolDefinitions` and `toolHandlers`).

3. **Background Skill Review Engine (`src/agent/skill-review.ts`)**
   - Port Hermes's `_LESSON_LAYER_BLOCK`, `_DO_NOT_CAPTURE_BLOCK`, and `_SKILL_REVIEW_PROMPT` adapted for Qling (`skill` + `skill_manage`).
   - Implement `digestMessagesForReview(messages, tail = 24)` preserving role alternation and never starting `keep` on a `tool` message.
   - Implement `executeWhitelistedReviewTool(name, args, handlers)` allowing only `skill`, `skill_manage`, `read_file`, `glob`, `grep`.
   - Implement `runBackgroundSkillReview(params)`:
     - Runs inside `runWithSkillReviewContext`.
     - Bounded loop (`maxIterations = 6`), respects `AbortSignal`.
     - Calls `llmClient.chatCompletions(...)` with `stream: false`, `tools: whitelistedTools`.
     - Collects summary of created/updated skills and returns `{ actions: string[], aborted: boolean }`.

4. **AgentLoop Integration (`src/agent-loop.ts`, `src/agent/main-loop.ts`)**
   - Track `itersSinceSkill` in `AgentLoop` (increment per tool-calling iteration, reset when `skill_manage` is executed).
   - At the start of `runDetailed()` and in `close()` / `cancelActiveRun()`, abort any active background skill review controller.
   - At the end of `runDetailed()` when `outcome.status === "succeeded"`, if enabled and `itersSinceSkill >= skillReviewInterval`, reset `itersSinceSkill = 0` and launch background `runBackgroundSkillReview` (fire-and-forget with error catch, emitting `"skill_review"` event if actions occurred).
   - Expose `runSkillReviewNow(focus?: string)` for `/refine`.

5. **Slash Command (`/refine` in `src/commands/refine.ts` & `src/commands/index.ts`)**
   - Add `/refine` (alias `/总结技能`) accepting optional focus text and invoking `context.runSkillReview?.(focus)` or `agent.runSkillReviewNow(focus)` if wired, with clean status output.

6. **Unit Tests & Verification**
   - Add `tests/unit/skill-manage.test.mjs` and `tests/unit/skill-review.test.mjs`.
   - Run `npm run build`, targeted unit tests, and `npm run dep:layers -- --strict`.
