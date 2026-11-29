# Hermes-Style Self-Summarizing Skill Review Design for Qling

## Overview

Port Hermes Agent's self-summarizing skill loop (`background_review` + `skill_manage` + read-before-write guards) into Qling (`src/tools/skill-manage.ts`, `src/agent/skill-review.ts`, `src/commands/refine.ts`, and `src/agent-loop.ts`), enabling Qling to automatically distill reusable procedural skills and pitfalls from completed conversations without polluting the main session history or blocking user interaction.

## Goals

1. **Skill Mutation Tool (`skill_manage`)**: Allow the agent (both live and in background review) to `create`, `patch`, `edit`, and `write_file` (`references/`, `templates/`, `scripts/`) skills in `~/.qling/skills/` (or trusted workspace `.qling/skills/`).
2. **Safety & Quality Guards**:
   - Reuse `scanSkillContent()` (`src/skills/security-scan.ts`) to block dangerous payloads on write.
   - Enforce **read-before-write** during autonomous background reviews via an `AsyncLocalStorage`-scoped read-mark registry so the review loop must freshly read an existing skill (`skill` or `read_file`) before patching/editing it.
   - Prevent path traversal outside the target skill directory and restrict `write_file` subpaths to `references/`, `templates/`, or `scripts/`.
   - Clear the skill registry cache (`clearSkillCache()`) immediately after any mutation.
3. **Background Skill Review (`src/agent/skill-review.ts`)**:
   - **Trigger**: Track tool-calling iterations since last skill mutation (`itersSinceSkill`). When a turn succeeds (`status === "succeeded"`, not canceled) and `itersSinceSkill >= interval` (default `10`, configurable via `QLING_SKILL_REVIEW_INTERVAL`, `0` disables), spawn an asynchronous background review.
   - **Isolation & Cache Parity**: Run on a cloned snapshot of `messages` with a detached LLM loop (`llmClient.chatCompletions`), never mutating `this.messages`, `wal`, or `memoryStore`. If the snapshot exceeds `tail` (24 messages), compact older turns into a synthetic user-role digest while preserving role alternation (never starting on a `tool` role).
   - **Dispatch-side Tool Whitelist**: Only allow `skill`, `skill_manage`, and read-only file tools (`read_file`, `glob`, `grep`) during background review; deny all other tools at dispatch time.
   - **Preemption**: Cancel any in-flight background review when a new live `runDetailed()` starts or `close()`/`cancel()` is called.
   - **Notification**: Emit `"skill_review"` events on `AgentLoop` when skills are created or updated.
4. **Manual `/refine` Slash Command (`src/commands/refine.ts`)**:
   - Allow users to explicitly trigger a skill review on the current session (`agent.runSkillReviewNow(focus)`), optionally passing a focus instruction.

## Non-Goals (Phase 1)

- Periodic idle Curator (`curator.py` auto-archiving/consolidation) is deferred to a future iteration; Phase 1 focuses on the core `skill_manage` + `background_review` + `/refine` loop.
- No changes to `memoryStore` or `MEMORY.md` routing (Qling already has its own `memory` + `memory-llm-dream` subsystem).

## Architecture & Layering Compliance

- `src/skills/skill-manager.ts` (`domain` layer): Pure filesystem/guard/validation logic for `skill_manage` and `AsyncLocalStorage` read-before-write tracking.
- `src/tools/skill-manage.ts` (`agent-runtime` layer): `skillManageTool` definition and `runSkillManage` handler; integrates with `src/tools/skill.ts` (`markSkillReadInReview` when `skill` loads a file) and `src/tools/index.ts`.
- `src/agent/skill-review.ts` (`agent-runtime` layer): Prompt blocks (`SKILL_REVIEW_PROMPT`), history digester (`digestMessagesForReview`), whitelist dispatcher, and `runBackgroundSkillReview()`.
- `src/agent-loop.ts` (`agent-runtime` layer): Tracks `itersSinceSkill`, triggers `scheduleBackgroundSkillReview()` after successful `runDetailed()`, aborts active review on new turn or `close()`, exposes `runSkillReviewNow(focus?: string)`.
- `src/commands/refine.ts` (`cli` / `presentation` layer): `/refine [focus]` slash command registered in `src/commands/index.ts`.

All imports respect `scripts/dep-layers.mjs --strict` (`cli -> agent-runtime -> domain -> core-services -> foundation`).
