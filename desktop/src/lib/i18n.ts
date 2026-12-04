export type DesktopLocale = "zh" | "en";

export const DESKTOP_MESSAGES = {
  zh: {
    worktrees: "Worktree 并发",
    newWorktree: "新建 Worktree",
    openThreadInWorktree: "在此 Worktree 新建线程",
    removeWorktree: "安全移除",
    stageHunk: "暂存 Hunk",
    revertHunk: "回滚 Hunk",
    onboardingTitle: "欢迎使用 Qling Desktop",
    onboardingNext: "下一步",
    onboardingBack: "上一步",
    onboardingDone: "开始使用",
    languageLabel: "界面语言",
  },
  en: {
    worktrees: "Worktrees",
    newWorktree: "New Worktree",
    openThreadInWorktree: "New thread in worktree",
    removeWorktree: "Remove safely",
    stageHunk: "Stage Hunk",
    revertHunk: "Revert Hunk",
    onboardingTitle: "Welcome to Qling Desktop",
    onboardingNext: "Next",
    onboardingBack: "Back",
    onboardingDone: "Get Started",
    languageLabel: "Language",
  },
} as const;

export type DesktopMessageKey = keyof typeof DESKTOP_MESSAGES.zh;

export function t(locale: DesktopLocale, key: DesktopMessageKey): string {
  return DESKTOP_MESSAGES[locale]?.[key] ?? DESKTOP_MESSAGES.zh[key];
}
