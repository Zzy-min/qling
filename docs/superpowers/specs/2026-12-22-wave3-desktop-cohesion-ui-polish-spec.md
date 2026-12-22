# Wave 3 Spec: Desktop Studio Cohesion, P10 Preview Performance & Product-Grade Polish

Date: 2026-12-22
Baseline: `8acd757` (after Wave 1 & Wave 2)

## Goal

Fix all identified Desktop Studio frontend–backend cohesion defects, P10 `DocumentPreviewCanvas` bottlenecks, broken CSS variables, and the visual defects visible in the latest user screenshots (overflowing audit log rows, vertically-stacked MCP buttons, unstyled GovernancePanel, nested Approvals layout) while keeping 100% of existing features.

## Scope

1. **P10 (`desktop/src/components/DocumentPreviewCanvas.tsx`)**:
   - Guard `jsonInfo` against `doc.truncated` and `!jsonPretty`.
   - Share memoized `displayRaw` / `displayLines` between search and line-numbered rendering.
   - Paginate XLSX tables at 200 rows with `useMemo` filtering and load-more controls.
2. **Flaw 1 (Broken CSS tokens & visual bugs)**:
   - Fix `.composer-popover` (`--border-default`, `--bg-elevated`), `browser-pane.css` (`--status-warn`, `--bg-surface`), `codex-inspector.css` (`--bg-hover`).
   - Rename dead `.msg-row` `content-visibility: auto` selector to `.msg-group`.
   - Style `.governance-panel`, `.governance-header`, `.governance-meta`, `.badge-ok`/`.badge-danger`.
   - Fix `.audit-item-main` / `.timeline-item-title` / `.timeline-item-head` overflow truncation so long `computer_use` audit lines never clip off-card.
   - Fix MCP server list row layout (`min-width: 0; flex: 1; overflow-wrap: anywhere` for command text; `flex-shrink: 0; white-space: nowrap` for action buttons).
3. **Flaw 2 (Zombie queued missions)**:
   - Forward `mission.create` and `mission.action` from `src/desktop/session-supervisor.ts` to `qlingd` when running; fall back gracefully to local `MissionManager` with `daemonDispatched: false` and show a clear offline toast in `MissionCenter.tsx`.
4. **Flaw 3 (`SettingsCenter` trap & duplicate Approvals)**:
   - Pass explicit `initialSection="models"` for `"settings"` view in `App.tsx`, sync `section` cleanly in `SettingsCenter.tsx`.
   - Remove duplicate pending-approval `cards` from `GovernancePanel` in `approvalsSlot`, add `embedded` mode to `ApprovalsView.tsx`, and refresh `governance.status` when opening approvals.
5. **Flaw 4 (`activeSessionId` desync & `FilesWorkspace` race/storm)**:
   - Sync `session.load` in background on `sessionCache` hit inside `useDesktopWorkbench.ts`.
   - Decouple `loadArtifacts` from search changes, debounce `loadTree` search (200ms), and add `openSeqRef` stale-response guard in `FilesWorkspace.tsx`.
6. **Flaw 5 (`ChatWorkbench` auto-scroll & `SettingsCenter` form safety)**:
   - Keep streaming auto-scroll pinned when `stickToBottomRef.current === true` (remove brittle `< 180` drop).
   - Memoize `mentionCandidates` & `slashCommands` in `App.tsx`.
   - Pass `provider` in `settings.testConnection`, add dirty-form guard for `settings` refreshes, match preset highlight by `provider` + `endpoint`, wrap async MCP/skill `onClick` handlers in `try/catch` + `onToast`.

## Invariants

- All Desktop Vitest tests, backend unit tests, `desktop:build`, and `dep-layers.mjs --strict --strict-cycles` pass with 0 errors.
