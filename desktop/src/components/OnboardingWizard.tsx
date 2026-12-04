import React, { useState } from "react";
import { t, type DesktopLocale } from "../lib/i18n";

interface OnboardingWizardProps {
  open: boolean;
  locale: DesktopLocale;
  provider: string;
  model: string;
  workspaceDir: string;
  onChangeLocale: (locale: DesktopLocale) => void;
  onPickWorkspace: () => void;
  onComplete: () => void;
}

export const OnboardingWizard: React.FC<OnboardingWizardProps> = ({
  open,
  locale,
  provider,
  model,
  workspaceDir,
  onChangeLocale,
  onPickWorkspace,
  onComplete,
}) => {
  const [step, setStep] = useState(0);
  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t(locale, "onboardingTitle")}
      data-testid="onboarding-wizard"
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.55)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1200,
      }}
    >
      <div className="section-card" style={{ width: 460, maxWidth: "92vw", padding: 20, gap: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <h3 style={{ margin: 0, fontSize: 16 }}>{t(locale, "onboardingTitle")}</h3>
          <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>{step + 1} / 3</span>
        </div>

        {step === 0 ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ fontSize: 13 }}>{t(locale, "languageLabel")}</div>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                className={`btn ${locale === "zh" ? "btn-primary" : ""}`}
                onClick={() => onChangeLocale("zh")}
              >
                中文
              </button>
              <button
                type="button"
                className={`btn ${locale === "en" ? "btn-primary" : ""}`}
                onClick={() => onChangeLocale("en")}
              >
                English
              </button>
            </div>
          </div>
        ) : step === 1 ? (
          <div style={{ fontSize: 13, lineHeight: 1.6 }}>
            <div>
              {locale === "zh" ? "当前模型配置：" : "Active Model:"} <strong>{provider}</strong> ·{" "}
              <code>{model}</code>
            </div>
            <div style={{ color: "var(--text-secondary)", fontSize: 12 }}>
              {locale === "zh"
                ? "可在底部 Composer 或设置中心随时切换提供商与模型。"
                : "Switch providers or models anytime in the bottom Composer or Settings."}
            </div>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8, fontSize: 13 }}>
            <div>
              {locale === "zh" ? "当前工作区：" : "Workspace:"} <code>{workspaceDir || "(none)"}</code>
            </div>
            <button type="button" className="btn" onClick={onPickWorkspace}>
              {locale === "zh" ? "选择工作区目录" : "Choose Workspace"}
            </button>
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "space-between", marginTop: 8 }}>
          <button
            type="button"
            className="btn"
            disabled={step === 0}
            onClick={() => setStep((s) => Math.max(0, s - 1))}
          >
            {t(locale, "onboardingBack")}
          </button>
          {step < 2 ? (
            <button type="button" className="btn btn-primary" onClick={() => setStep((s) => s + 1)}>
              {t(locale, "onboardingNext")}
            </button>
          ) : (
            <button type="button" className="btn btn-primary" onClick={onComplete}>
              {t(locale, "onboardingDone")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
