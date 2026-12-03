# Qling Native Multimodal GUI Engine & Persistent `gui-worker` Spec

Date: 2026-12-03

## Context & Root Causes

Forensic audit of the `grok47-osworld-10-grokvision` run (`1/10` passed) identified five architectural bottlenecks:
1. **Silent step drops**: `benchmarks/osworld/qling_osworld_agent.py` passed `--resume <sid>` to `qling run`, which `src/cli/startup-contract.ts` rejects with `CLI_INVALID_MODE_COMBINATION` (exit 2), causing 12 of 15 steps per task to fall back to `WAIT`.
2. **Indirect vision relay loss**: `Message.content` was text-only, forcing `qling` to call `vision_analyze` in a separate turn and guess pixel coordinates from a textual summary.
3. **Per-step CLI cold start**: Spawning a new Node process with full coding-agent prompts and 30+ coding tool schemas every step added ~5s+ startup latency and ~8k unnecessary tokens per step.
4. **Occluded/truncated SoM boxes**: `step_NNN_som.png` spent its 60-element budget on chrome/toolbar/sidebar headers, starving main-content and modal-dialog controls.
5. **Missing `libatomic1` in WSL2 Ubuntu**: Caused OSWorld Playwright `_chrome_open_tabs_setup` (`chrome/06fe7178`) to crash at setup step 3.

## Design

### 1. Native Multimodal Messages (`src/types.ts`, `src/providers/multimodal.ts`)
- Add `MessageImageAttachment` (`{ url: string; detail?: "low" | "high" | "auto"; mimeType?: string }`) and optional `Message.images?: MessageImageAttachment[]`.
- Add optional `AgentConfig.rawSystemPrompt?: boolean` and `AgentConfig.maxRecentImages?: number`.
- `src/providers/multimodal.ts` (foundation layer) provides:
  - `loadImageAsDataUrl(filePath, { maxBytes })` with PNG/JPEG/WEBP/GIF magic-byte validation.
  - `pruneHistoricalMessageImages(messages, maxRecentImages = 2)` to retain images only on the most recent `N` image-bearing messages and annotate older ones with `[earlier screenshot omitted]`.
  - Wire serializers for OpenAI Chat Completions (`toOpenAiMessageContent`), Anthropic Messages (`toAnthropicUserBlocks`), and OpenAI Responses (`toResponsesUserContent`).

### 2. Persistent `qling gui-worker` & `--image` (`src/cli/gui-worker.ts`, `src/cli/startup-contract.ts`, `src/index.ts`)
- `qling gui-worker` runs a stdio NDJSON server over a single warm `AgentLoop` (`rawSystemPrompt: true`, `tools: []`, `maxIterations: 1`, `maxModelTurns: 1`, `enforceResultEvaluation: false`).
- Protocol:
  - Startup emits `{"type":"ready","version":1,"provider":...,"model":...}`.
  - Requests: `reset` (`systemPrompt`, `maxRecentImages`), `step` (`text`, `images`), `shutdown`.
- `qling run` accepts repeatable `--image <path>` / `--image=<path>` flags.
- `src/computer-use/controller.ts` & `src/agent/loop-tool-batch.ts` attach `structuredData.screenshotDataUrl` on desktop `capture` results and inject a synthetic user image message for native visual grounding.

### 3. OSWorld & WAA Agent Upgrades (`benchmarks/osworld/qling_osworld_agent.py`, `benchmarks/waa/mm_agents/qling/agent.py`)
- Persistent `_QlingGuiWorkerClient` with clean `close()` shutdown.
- Interactive-first AT-SPI extraction (120 elements, main-content/dialog preservation, deduplication).
- Clean 1920x1080 JPEG coordinate ruler grid (`save_grounded_screenshot`).
- Pixel-diff visual feedback (`compute_screen_diff_ratio`) with `SCREEN_UNCHANGED` guard.
- Deterministic SoM action macros (`click_mark`, `double_click_mark`, `right_click_mark`, `hover_mark`) + coordinate clamping.
- Remove invalid `--resume` on `qling run` in WAA wrapper.
