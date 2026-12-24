# Wave 10.1 — Credibility & Truthfulness Fixes (Plan)

1. Update `README.md`, `README.en.md`, and `scripts/validate-packaging.mjs` to enforce honest source (`2.0.0`) vs published (`1.5.0`) version alignment and check `desktop/package.json`.
2. Update `src/session/session-importer.ts` and `src/commands/import.ts` to add structured `SessionImportReport`, separate `tool_result` / `function_call_output` into `role: "tool"`, preserve `tool_use` / `function_call` as `assistant.tool_calls`, track corrupted/skipped/unsupported records, and forbid approval inheritance while preserving existing APIs.
3. Update `src/eval/benchmark-scoreboard.ts`, `src/eval/swebench-runner.ts`, and `src/eval/public-benchmarks.ts` to split verification coverage / verified pass rate / confirmed resolve rate, keep missing cost/cache as `null` while preserving genuine `0`, and label fixture adapter runs explicitly.
4. Add `tests/unit/wave10-credibility.test.mjs` covering normal, corrupted, and boundary cases for all three tasks.
5. Run `npm run build`, targeted unit tests, `npm run validate:packaging`, `npm run entry:check`, `npm run eval:public-benchmarks`, `node scripts/dep-layers.mjs --strict --strict-cycles`, and `npm run ci:check`.
6. Report findings, modified files, compatibility impact, verification results, unresolved items, and next-step recommendations without pushing or publishing.
