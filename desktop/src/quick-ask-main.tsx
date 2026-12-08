import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/inter/700.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/jetbrains-mono/600.css";
import "./styles/tokens.css";
import "./styles/app.css";
import { getDesktopClient } from "./lib/desktop-client";

const QuickAskApp: React.FC = () => {
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const submit = async () => {
    const trimmed = text.trim();
    if (!trimmed) return;
    setText("");
    await getDesktopClient().sendQuickAskPrompt(trimmed);
  };

  return (
    <div className="quick-ask-shell">
      <div className="row-between">
        <span className="brand-mark" style={{ padding: 0 }}>
          <span className="brand-dot" aria-hidden="true">轻</span>
          <span>Qling Studio · 快捷提问</span>
        </span>
        <span className="kbd-hint">Enter 发送 · Esc 关闭</span>
      </div>

      <input
        ref={inputRef}
        className="field-input"
        style={{ height: 42, fontSize: 14 }}
        placeholder="输入任务指令，直接发送到 Qling 主工作台执行…"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void submit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            void getDesktopClient().closeQuickAsk();
          }
        }}
      />

      <div className="row-between">
        <span style={{ fontSize: 11.5, color: "var(--text-tertiary)" }}>
          全局快捷键 Ctrl+Alt+Q 唤起
        </span>
        <div style={{ display: "flex", gap: 6 }}>
          <button type="button" className="btn" onClick={() => void getDesktopClient().closeQuickAsk()}>
            取消
          </button>
          <button type="button" className="btn btn-primary" disabled={!text.trim()} onClick={() => void submit()}>
            发送到工作台
          </button>
        </div>
      </div>
    </div>
  );
};

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<QuickAskApp />);
}
