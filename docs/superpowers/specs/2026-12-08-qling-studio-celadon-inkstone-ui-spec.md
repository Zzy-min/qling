# Qling Studio 「青瓷 · 墨玉」(Celadon & Inkstone) Desktop UI Spec

## Goal
Replace generic warm-terracotta (`#d97757`) tokens in `desktop/` with Qling's signature **「青瓷 · 墨玉」(Celadon & Inkstone)** dark theme (`#0c0f12` / `#2dd4bf`) and **「宣纸」(Porcelain)** light theme (`#f6f8f7` / `#0d9488`), and adopt the four interaction patterns prototyped in `qling_studio_agent_ui.html`:
1. **Qling Studio TitleBar**: `轻 Qling Studio` brand glyph + `⌘K` Command Palette keycap.
2. **Plan-Mode Read-Only Banner**: Visible banner above the chat stream when `session.mode === "plan"` with one-click `切回 Agent 执行` action.
3. **Quiet Tool-Chain Rail**: Vertical hairline rail (`border-left: 2px solid var(--border-default)`) with Celadon tool badges (`var(--accent-ink)`), keeping `ToolCallStack` grouping intact.
4. **High-Trust Inline Approval Strip**: Amber header + monospace `$ <command>` preview + collapsible JSON details (collapsed by default) + high-contrast CTA buttons preserving `btn-high-risk-confirm` vs `btn-primary`.
5. **Ergonomic Segmented Composer**: Tactile 4-mode segmented control (`Agent / Plan / Auto / Turbo`), Celadon Cost/Cache HUD, and responsive toolbar wrapping on narrow viewports.
