# Qling Studio 「青瓷 · 墨玉」 Desktop UI Plan

1. **Design Tokens**: Update `desktop/src/styles/tokens.css` (Celadon & Inkstone dark + Porcelain light + `--accent-on`) and `desktop/src/styles/document-viewer.css` (replace hardcoded terracotta rgba with `var(--accent-soft)`).
2. **Components & Styles**:
   - `desktop/src/components/TitleBar.tsx`
   - `desktop/src/components/ApprovalCard.tsx`
   - `desktop/src/components/ChatWorkbench.tsx`
   - `desktop/src/components/Composer.tsx`
   - `desktop/src/styles/app.css`
3. **Tests & Verification**:
   - Expand `desktop/src/components/Composer.test.tsx` and `desktop/src/components/Frontend11.test.tsx`.
   - Run `npm run desktop:test` and `npm run desktop:build`.
   - Visually inspect dark/light/narrow viewports via temporary preview server + `browser` subagent.
4. **Commit & Push** to `origin/main`.
