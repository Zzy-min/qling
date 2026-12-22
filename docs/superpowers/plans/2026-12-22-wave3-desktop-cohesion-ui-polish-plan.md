# Wave 3 Plan: Desktop Studio Cohesion, P10 Preview Performance & Product-Grade Polish

Date: 2026-12-22
Spec: `docs/superpowers/specs/2026-12-22-wave3-desktop-cohesion-ui-polish-spec.md`

## Steps

1. Optimize `DocumentPreviewCanvas.tsx` (P10: truncated/lazy JSON guard, shared memoized `displayLines`, XLSX 200-row pagination + memoized filter).
2. Fix CSS tokens & visual bugs in `app.css`, `browser-pane.css`, and `codex-inspector.css` (Flaw 1).
3. Forward `mission.create` / `mission.action` to `qlingd` in `session-supervisor.ts` and surface offline toast in `MissionCenter.tsx` (Flaw 2).
4. Fix `SettingsCenter` navigation trap, deduplicate `GovernancePanel` cards, add `embedded` prop to `ApprovalsView.tsx`, and refresh `governance.status` on approvals view open (Flaw 3).
5. Sync `activeSessionId` via background `session.load` in `useDesktopWorkbench.ts`, debounce `FilesWorkspace` search & add `openSeqRef` guard (Flaw 4).
6. Fix `ChatWorkbench` streaming auto-scroll, memoize candidates in `App.tsx`, and harden `SettingsCenter` form/testConnection/async handlers (Flaw 5).
7. Add `desktop/src/components/Wave3Cohesion.test.tsx` covering P10, SettingsCenter, FilesWorkspace race guard, and `mergeComputerUseState`.
8. Build, verify `dep-layers.mjs --strict --strict-cycles`, run `npm run desktop:test` + targeted backend tests, commit & push Wave 3, and inspect Vibe audit reports.
