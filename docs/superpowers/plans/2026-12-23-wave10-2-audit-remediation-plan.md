# Wave 10.2 — Audit Remediation (Plan)

1. Fix P0 security in `src/tools/vision-analyze.ts`.
2. Fix P0 regressions in `desktop/electron/main.cjs`, `desktop/src/App.tsx`, `desktop/src/styles/app.css`, `src/commands/model.ts`, and `src/context-compactor.ts`.
3. Wire Wave 9 role envs, harden handoff ordering & capability inference, clean env/config keys, make WAL truncation atomic, and drop dead `memory_cards_fts` writes.
4. Add behavior-level regression tests in `tests/unit/wave10-audit-remediation.test.mjs` and `desktop/src/components/PillWorkbench.test.tsx`.
5. Run `npm run desktop:build`, `npm run desktop:test`, and full `npm run ci:check` to confirm 100% green.
