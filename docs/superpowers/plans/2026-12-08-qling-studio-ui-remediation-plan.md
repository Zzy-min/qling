# Qling Studio UI Audit Remediation Plan

- **Spec**: `docs/superpowers/specs/2026-12-08-qling-studio-ui-remediation-spec.md`
- **Date**: 2026-12-08

## Phases

1. **Phase 1 — CSS Display Anomaly Hotfixes (A1–A5, A8, A9 default)**:
   - `desktop/src/styles/app.css`
   - `desktop/src/styles/browser-pane.css`
   - `desktop/src/styles/computer-use-live.css`
   - `desktop/src/styles/document-viewer.css`
   - `desktop/src/styles/tokens.css`
2. **Phase 2 — Tool Rail, Mode Coupling, Cross-Platform TitleBar & Brand Unification (A6, A7 title/brand)**:
   - `desktop/src/styles/app.css`
   - `desktop/src/components/Composer.tsx`
   - `desktop/src/components/TitleBar.tsx`
   - `desktop/index.html`, `desktop/quick-ask.html`, `desktop/src/quick-ask-main.tsx`, `desktop/electron/main.cjs`, `desktop/src/lib/i18n.ts`
3. **Phase 3 — Worktree Formal UI, Sidebar/Inspector Celadon Polish & Bundled Fonts**:
   - `desktop/src/components/Sidebar.tsx`, `desktop/src/styles/codex-sidebar.css`
   - `desktop/src/components/InspectorPane.tsx`, `desktop/src/styles/codex-inspector.css`
   - `npm install @fontsource/inter @fontsource/jetbrains-mono` + imports in `desktop/src/main.tsx` and `desktop/src/quick-ask-main.tsx`
4. **Verification**:
   - Update `Composer.test.tsx` & `Frontend11.test.tsx`
   - Run `npm run desktop:test`, `npm run desktop:build`, `node scripts/dep-layers.mjs --strict --strict-cycles`
   - Capture & visually inspect Electron `--smoke` screenshots (dark 1280, light 1280, narrow 960)
   - Commit & push to `origin/main`
