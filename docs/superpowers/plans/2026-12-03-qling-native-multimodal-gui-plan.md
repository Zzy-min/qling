# Qling Native Multimodal GUI & OSWorld Re-Test Plan

Date: 2026-12-03
Spec: [2026-12-03-qling-native-multimodal-gui-spec.md](file:///D:/Projects/Active/AI/qling/docs/superpowers/specs/2026-12-03-qling-native-multimodal-gui-spec.md)

## Checklist
1. [ ] Add `MessageImageAttachment`, `Message.images`, `AgentConfig.rawSystemPrompt`, `AgentConfig.maxRecentImages` in `src/types.ts`.
2. [ ] Implement `src/providers/multimodal.ts` and wire into `llm-client.ts`, `anthropic-messages.ts`, `responses.ts`.
3. [ ] Wire `rawSystemPrompt`, `maxRecentImages`, `images`, and `reset(systemPrompt)` into `provider-session-controller.ts` and `agent-loop.ts` (keep `< 800` lines).
4. [ ] Attach native screenshot data URLs in `src/computer-use/controller.ts` and `src/agent/loop-tool-batch.ts`.
5. [ ] Implement `src/cli/gui-worker.ts`, `--image` in `src/cli/startup-contract.ts` + `src/config.ts`, and wire both in `src/index.ts`.
6. [ ] Upgrade `benchmarks/osworld/qling_osworld_agent.py` and fix `--resume` in `benchmarks/waa/mm_agents/qling/agent.py`.
7. [ ] Add `tests/unit/multimodal-gui-worker.test.mjs`, build, run unit suites, check `dep-layers.mjs --strict`, and check line counts.
8. [ ] Install `libatomic1` in WSL2 Ubuntu, run live `qling gui-worker` smoke test, and run 10-task OSWorld suite (`--max-steps 25`) in `E:\qling-benchmarks\runs\grok47-osworld-10-v3`.
