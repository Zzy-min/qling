import { useCallback, useState } from "react";
import type { DesktopLocale } from "../lib/i18n";

const LOCALE_KEY = "qling.desktop.locale";
const ONBOARDING_DONE_KEY = "qling.desktop.onboardingDone";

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
  };
}
