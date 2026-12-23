import React, { useEffect, useRef, useState } from "react";
import type {
  DesktopAgentMode,
  DesktopAttachment,
  DesktopProviderPresetSummary,
} from "@protocol";
import { formatTokens } from "../lib/format";
import { t, type DesktopLocale } from "../lib/i18n";
import { IconArrowUp, IconPaperclip, IconStop } from "./Icons";

interface ComposerProps {
  draft: string;
  onDraftChange: React.Dispatch<React.SetStateAction<string>>;
  isRunning: boolean;
  model: string;
  provider: string;
  mode: DesktopAgentMode;
  presets: DesktopProviderPresetSummary[];
  visibleModels?: string[] | null;
  sessionTokens: number;
  contextWindow: number | null;
  costUsd?: number;
  cacheHitRate?: number;
  onSend: (text: string, attachments?: DesktopAttachment[]) => Promise<boolean>;
  onPause?: () => Promise<void>;
  onCancel: () => Promise<void>;
  locale?: DesktopLocale;
  /** 剪贴板贴图：把 data URL 交给主进程落盘并登记为附件。 */
  onPasteImage?: (dataUrl: string) => Promise<DesktopAttachment | null>;
  /** @ 浮层候选（当前网页 / 当前文档 / 工作区文件）。 */
  mentionCandidates?: Array<{ id: string; label: string; insert: string; hint?: string }>;
  /** / 命令表：输入 / 时提示并可一键插入。 */
  slashCommands?: Array<{ id: string; label: string; hint?: string }>;
  onPickFiles: () => Promise<DesktopAttachment[]>;
  onDropFiles?: (files: File[]) => Promise<DesktopAttachment[]>;
  onChangeMode: (mode: DesktopAgentMode) => Promise<void>;
  onChangeModel: (patch: { provider?: string; endpoint?: string; model: string }) => Promise<void>;
  onCompact: () => Promise<void>;
}

export const Composer: React.FC<ComposerProps> = ({
  draft,
  onDraftChange,
  isRunning,
  model,
  provider,
  mode,
  presets,
  visibleModels,
  sessionTokens,
  contextWindow,
  costUsd,
  cacheHitRate,
  onSend,
  onPause,
  onCancel,
  locale = "zh",
  onPasteImage,
  mentionCandidates = [],
  slashCommands = [],
  onPickFiles,
  onDropFiles,
  onChangeMode,
  onChangeModel,
  onCompact,
}) => {
  const [attachments, setAttachments] = useState<DesktopAttachment[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState("");
  const modelPickerRef = useRef<HTMLDivElement>(null);
  const modelSearchRef = useRef<HTMLInputElement>(null);
  const [history, setHistory] = useState<string[]>([]);
  const [historyCursor, setHistoryCursor] = useState<number | null>(null);
  const [popover, setPopover] = useState<null | "mention" | "slash">(null);
  const [popoverQuery, setPopoverQuery] = useState("");
  const [popoverIndex, setPopoverIndex] = useState(0);
  const [pasteError, setPasteError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(220, Math.max(48, el.scrollHeight))}px`;
  }, [draft]);

  const popoverItems: Array<{ id: string; label: string; hint?: string; insert?: string }> =
    popover === "mention"
      ? mentionCandidates
          .filter((item) => !popoverQuery || item.label.toLowerCase().includes(popoverQuery.toLowerCase()))
          .slice(0, 8)
      : popover === "slash"
        ? slashCommands
            .filter((item) => !popoverQuery || item.label.toLowerCase().includes(popoverQuery.toLowerCase()))
            .slice(0, 8)
            .map((item) => ({ ...item, insert: item.label }))
        : [];

  const syncPopover = (value: string) => {
    const match = /(^|\s)([@/])([^\s@/]*)$/.exec(value);
    if (!match) {
      setPopover(null);
      return;
    }
    const token = match[2];
    const pool = token === "@" ? mentionCandidates : slashCommands;
    if (pool.length === 0) {
      setPopover(null);
      return;
    }
    setPopover(token === "@" ? "mention" : "slash");
    setPopoverQuery(match[3] ?? "");
    setPopoverIndex(0);
  };

  const applyPopoverItem = (item: { insert?: string; label?: string }) => {
    const insert = item.insert ?? item.label ?? "";
    if (!insert) return;
    const next = draft.replace(/(^|\s)([@/])([^\s@/]*)$/, (_all, head: string) => `${head}${insert}`);
    const trimmed = next.endsWith(" ") ? next : `${next} `;
    onDraftChange(trimmed);
    setPopover(null);
    setPopoverIndex(0);
    setPopoverQuery("");
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (!onPasteImage) return;
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageItem = items.find((item) => item.kind === "file" && item.type.startsWith("image/"));
    if (!imageItem) return;
    const file = imageItem.getAsFile();
    if (!file) return;
    e.preventDefault();
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result ?? "");
      if (!dataUrl.startsWith("data:image/")) return;
      void onPasteImage(dataUrl)
        .then((attachment) => {
          if (!attachment) return;
          setAttachments((prev) => [...prev, attachment].slice(0, 8));
          setPasteError(null);
        })
        .catch((err) => setPasteError(err instanceof Error ? err.message : String(err)));
    };
    reader.readAsDataURL(file);
  };

  // 单行草稿才启用 ↑/↓ 历史召回，避免与多行编辑冲突（用 fromCharCode 规避转义）
  const isSingleLineDraft = () => draft.indexOf(String.fromCharCode(10)) === -1;

  const recallHistory = (direction: -1 | 1) => {
    if (history.length === 0) return;
    const current = historyCursor;
    const next =
      direction === -1
        ? current === null
          ? history.length - 1
          : Math.max(0, current - 1)
        : current === null
          ? null
          : current + 1 >= history.length
            ? null
            : current + 1;
    setHistoryCursor(next);
    onDraftChange(next === null ? "" : history[next] ?? "");
  };

  const handleSubmit = async () => {
    if (isRunning || isSubmitting) return;
    const text = draft.trim();
    if (!text && attachments.length === 0) return;
    setIsSubmitting(true);
    try {
      if (await onSend(text, attachments.length > 0 ? attachments : undefined)) {
        if (text) setHistory((prev) => [...prev.filter((item) => item !== text), text].slice(-50));
        setHistoryCursor(null);
        setPopover(null);
        onDraftChange((current) => current === draft ? "" : current);
        setAttachments((current) => current.filter((item) => !attachments.includes(item)));
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleAttach = async () => {
    const picked = await onPickFiles();
    if (picked.length > 0) {
      setAttachments((prev) => [...prev, ...picked].slice(0, 8));
    }
  };

  const pct =
    contextWindow && contextWindow > 0
      ? Math.min(100, Math.round((sessionTokens / contextWindow) * 100))
      : 0;
  const meterTone = pct >= 95 ? "err" : pct >= 85 ? "warn" : "normal";

  useEffect(() => {
    if (!modelPickerOpen) return;
    setModelSearch("");
    const timer = window.setTimeout(() => modelSearchRef.current?.focus(), 0);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setModelPickerOpen(false);
    };
    const onDown = (ev: MouseEvent) => {
      const t = ev.target as Node | null;
      if (!t || modelPickerRef.current?.contains(t)) return;
      setModelPickerOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [modelPickerOpen]);

  const sortedPresets = [...presets].sort((a, b) => Number(Boolean(b.available)) - Number(Boolean(a.available)));
  const modelOptions = sortedPresets.flatMap((p) => {
    const entryMap = new Map((p.modelEntries ?? []).map((e) => [e.id, e]));
    return p.models.map((m) => {
      const meta = entryMap.get(m);
      return {
        key: `${p.id}::${m}`,
        presetId: p.id,
        presetName: p.displayName,
        provider: p.provider,
        endpoint: p.endpoint,
        model: m,
        available: Boolean(p.available),
        contextWindow: meta?.contextWindow ?? p.contextWindow,
        vision: Boolean(meta?.vision),
        reasoning: Boolean(meta?.reasoning),
        tier: meta?.tier ?? "balanced",
      };
    });
  });
  const visibleSet = Array.isArray(visibleModels) ? new Set(visibleModels) : null;
  const filteredModelOptions = visibleSet
    ? modelOptions.filter((o) => visibleSet.has(o.key) || (o.provider === provider && o.model === model))
    : modelOptions;
  const modelQuery = modelSearch.trim().toLowerCase();
  const searchedModelOptions = modelQuery
    ? filteredModelOptions.filter((o) =>
        `${o.model} ${o.presetName} ${o.provider} ${o.tier} ${o.reasoning ? "推理 reasoning" : ""} ${o.vision ? "视觉 vision" : ""}`
          .toLowerCase()
          .includes(modelQuery),
      )
    : filteredModelOptions;
  const activeOption = modelOptions.find((o) => o.provider === provider && o.model === model);
  const groupedModelOptions = Array.from(
    searchedModelOptions.reduce((map, opt) => {
      const bucket = map.get(opt.presetId) ?? {
        presetId: opt.presetId,
        displayName: opt.presetName,
        available: opt.available,
        items: [] as typeof searchedModelOptions,
      };
      bucket.items.push(opt);
      map.set(opt.presetId, bucket);
      return map;
    }, new Map<string, { presetId: string; displayName: string; available: boolean; items: typeof searchedModelOptions }>())
      .values(),
  );
  const formatCtxBadge = (tokens?: number) => {
    if (!tokens || tokens <= 0) return null;
    return tokens >= 1_000_000 ? `${Math.round(tokens / 100_000) / 10}M` : `${Math.round(tokens / 1000)}k`;
  };
  const tierLabel = (tier: "fast" | "balanced" | "reasoning") =>
    tier === "reasoning" ? "推理" : tier === "fast" ? "快" : "均衡";

  return (
    <div className="composer-dock">
      <div
        className={`composer-box mode-${mode} ${isDragOver ? "drag-over" : ""}`}
        data-mode={mode}
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragOver(true);
        }}
        onDragLeave={() => setIsDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragOver(false);
          const dropped = Array.from(e.dataTransfer?.files ?? []);
          if (dropped.length === 0) return;
          if (onDropFiles) {
            void onDropFiles(dropped).then((resolved) => {
              if (resolved.length > 0) {
                setAttachments((prev) => [...prev, ...resolved].slice(0, 8));
              }
            });
          } else {
            void handleAttach();
          }
        }}
      >
        {attachments.length > 0 ? (
          <div className="composer-attachments">
            {attachments.map((att, idx) => (
              <span key={`${att.path}-${idx}`} className="attachment-chip">
                {att.previewDataUrl ? (
                  <img src={att.previewDataUrl} alt={att.name} className="attachment-thumb" />
                ) : null}
                <span>{att.name}</span>
                <button
                  type="button"
                  aria-label={`移除附件 ${att.name}`}
                  onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        ) : null}

        {popover && popoverItems.length > 0 ? (
          <div className="composer-popover" data-testid={`composer-popover-${popover}`} role="listbox">
            <div className="composer-popover-head">
              {popover === "mention" ? "@ 引用当前上下文" : "/ 命令"}
            </div>
            {popoverItems.map((item, index) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={index === popoverIndex}
                className={`composer-popover-item ${index === popoverIndex ? "active" : ""}`}
                data-testid={`composer-popover-item-${item.id}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  applyPopoverItem(item);
                }}
              >
                <span className="composer-popover-label">{item.label}</span>
                {item.hint ? <span className="composer-popover-hint">{item.hint}</span> : null}
              </button>
            ))}
          </div>
        ) : null}

        {pasteError ? (
          <div className="composer-paste-error" data-testid="composer-paste-error">
            {pasteError}
          </div>
        ) : null}

        <textarea
          ref={textareaRef}
          className="composer-textarea"
          data-testid="chat-composer-input"
          placeholder={t(locale, "composerPlaceholder")}
          value={draft}
          onPaste={handlePaste}
          onChange={(e) => {
            onDraftChange(e.target.value);
            syncPopover(e.target.value);
            setHistoryCursor(null);
            setPasteError(null);
          }}
          onKeyDown={(e) => {
            if (popover && popoverItems.length > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setPopoverIndex((cur) => (cur + 1) % popoverItems.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setPopoverIndex((cur) => (cur - 1 + popoverItems.length) % popoverItems.length);
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                applyPopoverItem(popoverItems[popoverIndex] ?? popoverItems[0]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setPopover(null);
                return;
              }
            }
            if (e.key === "ArrowUp" && isSingleLineDraft() && history.length > 0) {
              e.preventDefault();
              recallHistory(-1);
              return;
            }
            if (e.key === "ArrowDown" && isSingleLineDraft() && historyCursor !== null) {
              e.preventDefault();
              recallHistory(1);
              return;
            }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void handleSubmit();
            }
          }}
        />

        <div className="composer-toolbar">
          <div className="composer-tools-left">
            <button
              type="button"
              className="composer-pill-btn"
              title="附加本地文件或图片"
              data-testid="attach-file-btn"
              onClick={() => void handleAttach()}
            >
              <IconPaperclip size={13} />
              <span>{t(locale, "attach")}</span>
            </button>

            <div
              className="mode-seg"
              role="radiogroup"
              aria-label="选择执行模式"
              data-testid="mode-seg"
            >
              {(
                [
                  { id: "agent", label: "Agent", title: "Agent（敏感操作询问）" },
                  { id: "plan", label: "Plan", title: "Plan（只读规划模式）" },
                  { id: "auto", label: "Auto", title: "Auto（自动批准工具）" },
                  { id: "turbo", label: "Turbo", title: "Turbo（全部放行）" },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={mode === item.id}
                  title={item.title}
                  data-testid={`mode-btn-${item.id}`}
                  className={`mode-btn ${mode === item.id ? "active" : ""}`}
                  onClick={() => void onChangeMode(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div ref={modelPickerRef} className="model-picker-anchor">
              <button
                type="button"
                className={`model-picker-trigger ${modelPickerOpen ? "open" : ""}`}
                data-testid="model-selector-trigger"
                aria-haspopup="listbox"
                aria-expanded={modelPickerOpen}
                aria-label="选择模型"
                onClick={() => setModelPickerOpen((v) => !v)}
              >
                <span className={`model-ready-dot ${activeOption ? (activeOption.available ? "ok" : "off") : "ok"}`} />
                <span className="model-trigger-name">{activeOption ? activeOption.model : model}</span>
                {activeOption?.tier ? (
                  <span className={`model-tier-chip tier-${activeOption.tier}`}>{tierLabel(activeOption.tier)}</span>
                ) : null}
                <span className="model-trigger-caret" aria-hidden="true">▾</span>
              </button>

              {modelPickerOpen ? (
                <div
                  className="model-picker-popover"
                  role="dialog"
                  aria-label="模型选择器"
                  data-testid="model-selector-popover"
                >
                  <input
                    ref={modelSearchRef}
                    type="search"
                    className="model-picker-search"
                    placeholder="搜索模型、提供商或能力 (推理/视觉)…"
                    data-testid="model-selector-search"
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                  />
                  <div className="model-picker-list" role="listbox">
                    {groupedModelOptions.length === 0 ? (
                      <div className="model-picker-empty">未找到匹配模型</div>
                    ) : (
                      groupedModelOptions.map((group) => (
                        <div key={group.presetId} className="model-picker-group">
                          <div className="model-picker-group-head">
                            <span className={`model-ready-dot ${group.available ? "ok" : "off"}`} />
                            <span>{group.displayName}</span>
                            {!group.available ? <span className="model-cap-chip">未配凭证</span> : null}
                          </div>
                          {group.items.map((opt) => {
                            const isCurrent = opt.provider === provider && opt.model === model;
                            const ctxBadge = formatCtxBadge(opt.contextWindow);
                            return (
                              <button
                                key={opt.key}
                                type="button"
                                role="option"
                                aria-selected={isCurrent}
                                disabled={!opt.available && !isCurrent}
                                data-testid={`model-option-${opt.key}`}
                                className={`model-picker-row ${isCurrent ? "active" : ""}`}
                                onClick={() => {
                                  if (!opt.available && !isCurrent) return;
                                  setModelPickerOpen(false);
                                  void onChangeModel({
                                    provider: opt.provider,
                                    endpoint: opt.endpoint,
                                    model: opt.model,
                                  });
                                }}
                              >
                                <span className="model-row-id">{isCurrent ? "✓ " : ""}{opt.model}</span>
                                <span className="model-row-badges">
                                  {ctxBadge ? <span className="model-cap-chip">{ctxBadge}</span> : null}
                                  {opt.vision ? <span className="model-cap-chip">视觉</span> : null}
                                  <span className={`model-tier-chip tier-${opt.tier}`}>{tierLabel(opt.tier)}</span>
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              ) : null}
            </div>
          </div>

          <div className="composer-tools-right">
            {costUsd !== undefined || cacheHitRate !== undefined ? (
              <span className="composer-cost-hud" data-testid="composer-cost-hud">
                {costUsd !== undefined ? `$${costUsd.toFixed(4)}` : ""}
                {costUsd !== undefined && cacheHitRate !== undefined ? " · " : ""}
                {cacheHitRate !== undefined ? `Cache ${Math.round(cacheHitRate * 100)}%` : ""}
              </span>
            ) : null}
            <button
              type="button"
              className={`token-meter tone-${meterTone}`}
              title={
                pct >= 85
                  ? `上下文窗口占用较高 (${pct}%)，点击立即执行 /compact 压缩`
                  : "点击手动执行上下文压缩 (/compact)"
              }
              onClick={() => void onCompact()}
            >
              <span>{formatTokens(sessionTokens)}</span>
              {contextWindow ? (
                <>
                  <span className="token-bar">
                    <span className={`token-bar-fill tone-${meterTone}`} style={{ width: `${pct}%` }} />
                  </span>
                  <span>{pct}%</span>
                </>
              ) : null}
            </button>

            {isRunning ? (
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                {onPause ? (
                  <button
                    type="button"
                    className="composer-pill-btn"
                    data-testid="chat-pause-btn"
                    onClick={() => void onPause()}
                  >
                    <span>{t(locale, "pause")}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn-stop"
                  data-testid="chat-stop-btn"
                  onClick={() => void onCancel()}
                >
                  <IconStop size={12} />
                  <span>{t(locale, "stop")}</span>
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="btn-send"
                title="发送任务 (Enter)"
                aria-label="发送任务"
                data-testid="chat-send-btn"
                disabled={isSubmitting || (!draft.trim() && attachments.length === 0)}
                onClick={() => void handleSubmit()}
              >
                <IconArrowUp size={15} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
