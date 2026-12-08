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
  onPickFiles,
  onDropFiles,
  onChangeMode,
  onChangeModel,
  onCompact,
}) => {
  const [attachments, setAttachments] = useState<DesktopAttachment[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(220, Math.max(48, el.scrollHeight))}px`;
  }, [draft]);

  const handleSubmit = async () => {
    if (isRunning || isSubmitting) return;
    const text = draft.trim();
    if (!text && attachments.length === 0) return;
    setIsSubmitting(true);
    try {
      if (await onSend(text, attachments.length > 0 ? attachments : undefined)) {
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

  const sortedPresets = [...presets].sort((a, b) => Number(Boolean(b.available)) - Number(Boolean(a.available)));
  const modelOptions = sortedPresets.flatMap((p) =>
    p.models.slice(0, 5).map((m) => ({
      key: `${p.id}::${m}`,
      label: `${p.available ? "● " : ""}${p.displayName} · ${m}`,
      provider: p.provider,
      endpoint: p.endpoint,
      model: m,
      available: Boolean(p.available),
    }))
  );
  const visibleSet = visibleModels && visibleModels.length > 0 ? new Set(visibleModels) : null;
  const filteredModelOptions = visibleSet
    ? modelOptions.filter((o) => visibleSet.has(`${o.provider}::${o.model}`) || (o.provider === provider && o.model === model))
    : modelOptions;
  const availableModelOptions = filteredModelOptions.filter((o) => o.available);
  const unconfiguredModelOptions = filteredModelOptions.filter((o) => !o.available);
  const currentOptionValue =
    modelOptions.find((o) => o.provider === provider && o.model === model)?.key ?? "__current__";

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

        <textarea
          ref={textareaRef}
          className="composer-textarea"
          data-testid="chat-composer-input"
          placeholder={t(locale, "composerPlaceholder")}
          value={draft}
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={(e) => {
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

            <select
              className="composer-select"
              aria-label="选择模型"
              data-testid="model-select"
              value={currentOptionValue}
              onChange={(e) => {
                const chosen = modelOptions.find((o) => o.key === e.target.value);
                if (chosen) {
                  void onChangeModel({
                    provider: chosen.provider,
                    endpoint: chosen.endpoint,
                    model: chosen.model,
                  });
                }
              }}
            >
              {currentOptionValue === "__current__" ? (
                <option value="__current__">{provider} · {model}</option>
              ) : null}
              {availableModelOptions.length > 0 ? (
                <optgroup label={t(locale, "availableModelsGroup")}>
                  {availableModelOptions.map((opt) => (
                    <option key={opt.key} value={opt.key}>
                      {opt.label}
                    </option>
                  ))}
                </optgroup>
              ) : null}
              {unconfiguredModelOptions.length > 0 ? (
                <optgroup label={t(locale, "unconfiguredModelsGroup")}>
                  {unconfiguredModelOptions.map((opt) => (
                    <option key={opt.key} value={opt.key}>
                      {opt.label}
                    </option>
                  ))}
                </optgroup>
              ) : null}
            </select>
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
