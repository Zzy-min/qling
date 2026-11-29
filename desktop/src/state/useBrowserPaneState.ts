// ============================================================
// Qling Desktop — Sidebar Browser State Hook
// Manages tabs, search engine, bookmarks, and browsing history.
// ============================================================

import { useCallback, useMemo, useState } from "react";
import {
  DEFAULT_SEARCH_ENGINE,
  extractHostname,
  isSafeBrowserUrl,
  resolveOmniInput,
  type SearchEngineId,
} from "../lib/browser-utils";

export const MAX_BROWSER_TABS = 8;
export const MAX_BROWSER_HISTORY = 24;
export const MAX_BROWSER_BOOKMARKS = 24;

export interface BrowserTab {
  id: string;
  url: string;
  title: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error: string | null;
}

export interface BrowserBookmark {
  id: string;
  title: string;
  url: string;
  createdAt: number;
}

export interface BrowserHistoryItem {
  url: string;
  title: string;
  visitedAt: number;
}

const STORAGE_ENGINE_KEY = "qling.browser.engine";
const STORAGE_BOOKMARKS_KEY = "qling.browser.bookmarks";
const STORAGE_HISTORY_KEY = "qling.browser.history";

const DEFAULT_BOOKMARKS: BrowserBookmark[] = [
  { id: "bm-github", title: "GitHub", url: "https://github.com/", createdAt: 1 },
  { id: "bm-mdn", title: "MDN Docs", url: "https://developer.mozilla.org/", createdAt: 2 },
  { id: "bm-so", title: "Stack Overflow", url: "https://stackoverflow.com/", createdAt: 3 },
  { id: "bm-arxiv", title: "arXiv", url: "https://arxiv.org/", createdAt: 4 },
];

let tabCounter = 1;

function createTab(initialUrl = "", title = "新标签页"): BrowserTab {
  return {
    id: `btab-${Date.now()}-${tabCounter++}`,
    url: initialUrl,
    title: initialUrl ? extractHostname(initialUrl) || title : title,
    isLoading: Boolean(initialUrl),
    canGoBack: false,
    canGoForward: false,
    error: null,
  };
}

function readStored<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeStored(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore storage quota errors
  }
}

export function useBrowserPaneState() {
  const [tabs, setTabs] = useState<BrowserTab[]>(() => [createTab()]);
  const [activeTabId, setActiveTabId] = useState<string>(() => "");
  const [searchEngine, setSearchEngineState] = useState<SearchEngineId>(() => {
    const stored = readStored<string>(STORAGE_ENGINE_KEY, DEFAULT_SEARCH_ENGINE);
    return stored === "google" || stored === "baidu" || stored === "duckduckgo" || stored === "bing"
      ? stored
      : DEFAULT_SEARCH_ENGINE;
  });
  const [bookmarks, setBookmarks] = useState<BrowserBookmark[]>(() =>
    readStored<BrowserBookmark[]>(STORAGE_BOOKMARKS_KEY, DEFAULT_BOOKMARKS)
  );
  const [history, setHistory] = useState<BrowserHistoryItem[]>(() =>
    readStored<BrowserHistoryItem[]>(STORAGE_HISTORY_KEY, [])
  );

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[0],
    [tabs, activeTabId]
  );
  const resolvedActiveTabId = activeTab.id;

  const setSearchEngine = useCallback((engine: SearchEngineId) => {
    setSearchEngineState(engine);
    writeStored(STORAGE_ENGINE_KEY, engine);
  }, []);

  const recordHistory = useCallback((url: string, title?: string) => {
    if (!isSafeBrowserUrl(url)) return;
    const cleanTitle = (title ?? "").trim() || extractHostname(url) || url;
    setHistory((prev) => {
      const filtered = prev.filter((item) => item.url !== url);
      const next: BrowserHistoryItem[] = [
        { url, title: cleanTitle, visitedAt: Date.now() },
        ...filtered,
      ].slice(0, MAX_BROWSER_HISTORY);
      writeStored(STORAGE_HISTORY_KEY, next);
      return next;
    });
  }, []);

  const openNewTab = useCallback(
    (initialInput?: string) => {
      let targetUrl = "";
      if (initialInput && initialInput.trim()) {
        const resolved = resolveOmniInput(initialInput, searchEngine);
        if (resolved) targetUrl = resolved.url;
      }
      const nextTab = createTab(targetUrl);
      setTabs((prev) => {
        const list = prev.length >= MAX_BROWSER_TABS ? [...prev.slice(1), nextTab] : [...prev, nextTab];
        return list;
      });
      setActiveTabId(nextTab.id);
      if (targetUrl) recordHistory(targetUrl);
      return nextTab.id;
    },
    [recordHistory, searchEngine]
  );

  const closeTab = useCallback(
    (tabId: string) => {
      setTabs((prev) => {
        const idx = prev.findIndex((t) => t.id === tabId);
        if (idx < 0) return prev;
        if (prev.length === 1) {
          const fresh = createTab();
          setActiveTabId(fresh.id);
          return [fresh];
        }
        const next = prev.filter((t) => t.id !== tabId);
        if (resolvedActiveTabId === tabId) {
          const fallback = next[Math.max(0, idx - 1)] ?? next[0];
          setActiveTabId(fallback.id);
        }
        return next;
      });
    },
    [resolvedActiveTabId]
  );

  const selectTab = useCallback((tabId: string) => {
    setActiveTabId(tabId);
  }, []);

  const navigateTab = useCallback(
    (tabId: string, rawInput: string) => {
      const resolved = resolveOmniInput(rawInput, searchEngine);
      if (!resolved) return null;
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                url: resolved.url,
                title: resolved.kind === "search" ? `${resolved.query} - 搜索` : extractHostname(resolved.url) || resolved.url,
                isLoading: true,
                error: null,
              }
            : t
        )
      );
      recordHistory(resolved.url, resolved.kind === "search" ? `${resolved.query} - 搜索` : undefined);
      return resolved.url;
    },
    [recordHistory, searchEngine]
  );

  const navigateActiveTab = useCallback(
    (rawInput: string) => navigateTab(resolvedActiveTabId, rawInput),
    [navigateTab, resolvedActiveTabId]
  );

  const goHomeActiveTab = useCallback(() => {
    setTabs((prev) =>
      prev.map((t) =>
        t.id === resolvedActiveTabId
          ? { ...t, url: "", title: "新标签页", isLoading: false, error: null }
          : t
      )
    );
  }, [resolvedActiveTabId]);

  const updateTabMeta = useCallback(
    (tabId: string, patch: Partial<Omit<BrowserTab, "id">>) => {
      setTabs((prev) =>
        prev.map((t) => {
          if (t.id !== tabId) return t;
          const next = { ...t, ...patch };
          return next;
        })
      );
      if (patch.url && isSafeBrowserUrl(patch.url)) {
        recordHistory(patch.url, patch.title);
      }
    },
    [recordHistory]
  );

  const isBookmarked = useCallback(
    (url: string) => Boolean(url && bookmarks.some((b) => b.url === url)),
    [bookmarks]
  );

  const toggleBookmark = useCallback((url: string, title?: string) => {
    if (!isSafeBrowserUrl(url)) return false;
    let added = false;
    setBookmarks((prev) => {
      const exists = prev.some((b) => b.url === url);
      const next = exists
        ? prev.filter((b) => b.url !== url)
        : [
            {
              id: `bm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              title: (title ?? "").trim() || extractHostname(url) || url,
              url,
              createdAt: Date.now(),
            },
            ...prev,
          ].slice(0, MAX_BROWSER_BOOKMARKS);
      added = !exists;
      writeStored(STORAGE_BOOKMARKS_KEY, next);
      return next;
    });
    return added;
  }, []);

  const removeBookmark = useCallback((bookmarkId: string) => {
    setBookmarks((prev) => {
      const next = prev.filter((b) => b.id !== bookmarkId);
      writeStored(STORAGE_BOOKMARKS_KEY, next);
      return next;
    });
  }, []);

  const clearHistory = useCallback(() => {
    setHistory([]);
    writeStored(STORAGE_HISTORY_KEY, []);
  }, []);

  return {
    tabs,
    activeTab,
    activeTabId: resolvedActiveTabId,
    searchEngine,
    setSearchEngine,
    bookmarks,
    history,
    openNewTab,
    closeTab,
    selectTab,
    navigateTab,
    navigateActiveTab,
    goHomeActiveTab,
    updateTabMeta,
    isBookmarked,
    toggleBookmark,
    removeBookmark,
    clearHistory,
  };
}
