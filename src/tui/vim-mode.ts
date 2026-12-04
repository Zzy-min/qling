// ============================================================
// TUI 可选 Vim 模式状态机（presentation 层，QLING_TUI_VIM=1）
// 恒满足：0 <= cursor <= value.length；Esc 恒迁回 NORMAL 模式。
// ============================================================

export type VimEditorMode = "NORMAL" | "INSERT";

export interface VimModeState {
  mode: VimEditorMode;
  value: string;
  cursor: number;
  pendingOp?: "d";
}

function clampCursor(value: string, cursor: number): number {
  if (!Number.isFinite(cursor)) return 0;
  return Math.max(0, Math.min(value.length, Math.floor(cursor)));
}

export function createVimState(value = "", cursor = 0): VimModeState {
  const text = String(value ?? "");
  return {
    mode: "NORMAL",
    value: text,
    cursor: clampCursor(text, cursor),
  };
}

export function isTuiVimEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.QLING_TUI_VIM ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on";
}

export function stepVimState(state: VimModeState, key: string): VimModeState {
  const value = state.value;
  const cursor = clampCursor(value, state.cursor);

  // Esc always returns to NORMAL mode and clears pending operators.
  if (key === "\x1b") {
    const nextCursor = state.mode === "INSERT" && cursor > 0 ? cursor - 1 : cursor;
    return { mode: "NORMAL", value, cursor: clampCursor(value, nextCursor) };
  }

  if (state.mode === "INSERT") {
    if (key === "\x7f" || key === "\x08") {
      if (cursor === 0) return { mode: "INSERT", value, cursor: 0 };
      const nextVal = value.slice(0, cursor - 1) + value.slice(cursor);
      return { mode: "INSERT", value: nextVal, cursor: clampCursor(nextVal, cursor - 1) };
    }
    if (key === "\x1b[D") {
      return { mode: "INSERT", value, cursor: clampCursor(value, cursor - 1) };
    }
    if (key === "\x1b[C") {
      return { mode: "INSERT", value, cursor: clampCursor(value, cursor + 1) };
    }
    if (key.length === 1 && key >= " " && key !== "\x7f") {
      const nextVal = value.slice(0, cursor) + key + value.slice(cursor);
      return { mode: "INSERT", value: nextVal, cursor: clampCursor(nextVal, cursor + 1) };
    }
    return { mode: "INSERT", value, cursor };
  }

  // NORMAL mode
  if (state.pendingOp === "d") {
    if (key === "d") {
      return { mode: "NORMAL", value: "", cursor: 0 };
    }
    return { mode: "NORMAL", value, cursor };
  }

  switch (key) {
    case "i":
      return { mode: "INSERT", value, cursor };
    case "a":
      return { mode: "INSERT", value, cursor: clampCursor(value, cursor + (value.length > cursor ? 1 : 0)) };
    case "I":
      return { mode: "INSERT", value, cursor: 0 };
    case "A":
      return { mode: "INSERT", value, cursor: value.length };
    case "h":
    case "\x1b[D":
      return { mode: "NORMAL", value, cursor: clampCursor(value, cursor - 1) };
    case "l":
    case "\x1b[C":
      return { mode: "NORMAL", value, cursor: clampCursor(value, cursor + 1) };
    case "0":
      return { mode: "NORMAL", value, cursor: 0 };
    case "$":
      return { mode: "NORMAL", value, cursor: value.length };
    case "w": {
      let i = cursor;
      while (i < value.length && !/\s/.test(value[i])) i++;
      while (i < value.length && /\s/.test(value[i])) i++;
      return { mode: "NORMAL", value, cursor: clampCursor(value, i) };
    }
    case "b": {
      let i = Math.max(0, cursor - 1);
      while (i > 0 && /\s/.test(value[i])) i--;
      while (i > 0 && !/\s/.test(value[i - 1])) i--;
      return { mode: "NORMAL", value, cursor: clampCursor(value, i) };
    }
    case "x": {
      if (cursor >= value.length) return { mode: "NORMAL", value, cursor };
      const nextVal = value.slice(0, cursor) + value.slice(cursor + 1);
      return { mode: "NORMAL", value: nextVal, cursor: clampCursor(nextVal, cursor) };
    }
    case "d":
      return { mode: "NORMAL", value, cursor, pendingOp: "d" };
    default:
      return { mode: "NORMAL", value, cursor };
  }
}
