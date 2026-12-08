import { useCallback, useState } from "react";
import type { DesktopLocale } from "../lib/i18n";

const LOCALE_KEY = "qling.desktop.locale";
const ONBOARDING_DONE_KEY = "qling.desktop.onboardingDone";
const VISIBLE_MODELS_KEY = "qling.desktop.visibleModels";

function readVisibleModels(): string[] | null {
  try {
    const raw = localStorage.getItem(VISIBLE_MODELS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : null;
  } catch {
    return null;
  }
}

function readString(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}

export function useWorkbenchPreferences() {
  const [locale, setLocaleState] = useState<DesktopLocale>(() =>
    readString(LOCALE_KEY, "zh") === "en" ? "en" : "zh",
  );
  const [onboardingDone, setOnboardingDoneState] = useState<boolean>(() =>
    readString(ONBOARDING_DONE_KEY, "1") === "1",
  );
  const [visibleModels, setVisibleModelsState] = useState<string[] | null>(() => readVisibleModels());

  const setVisibleModels = useCallback((next: string[] | null) => {
    setVisibleModelsState(next);
    try {
      if (next === null) {
        localStorage.removeItem(VISIBLE_MODELS_KEY);
      } else {
        localStorage.setItem(VISIBLE_MODELS_KEY, JSON.stringify(next));
      }
    } catch {
      // ignore storage errors
    }
  }, []);

  const setLocale = useCallback((next: DesktopLocale) => {
    setLocaleState(next);
    try {
      localStorage.setItem(LOCALE_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

  const completeOnboarding = useCallback(() => {
    setOnboardingDoneState(true);
    try {
      localStorage.setItem(ONBOARDING_DONE_KEY, "1");
    } catch {
      // ignore storage errors
    }
  }, []);

  const reopenOnboarding = useCallback(() => {
    setOnboardingDoneState(false);
    try {
      localStorage.setItem(ONBOARDING_DONE_KEY, "0");
    } catch {
      // ignore storage errors
    }
  }, []);

  return {
    locale,
    setLocale,
    onboardingDone,
    completeOnboarding,
    reopenOnboarding,
    visibleModels,
    setVisibleModels,
  };
}
