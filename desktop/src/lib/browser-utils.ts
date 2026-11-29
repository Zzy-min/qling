// ============================================================
// Qling Desktop — Sidebar Browser URL, Omni-Bar & Chat Bridge Utils
// Pure functions with zero Electron/DOM dependencies for 100% testability.
// ============================================================

export type SearchEngineId = "bing" | "google" | "baidu" | "duckduckgo";

export interface SearchEngineOption {
  id: SearchEngineId;
  label: string;
  shortLabel: string;
  buildUrl: (query: string) => string;
}

export const DEFAULT_SEARCH_ENGINE: SearchEngineId = "bing";

export const SEARCH_ENGINES: readonly SearchEngineOption[] = [
  {
    id: "bing",
    label: "Bing",
    shortLabel: "Bing",
    buildUrl: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}`,
  },
  {
    id: "google",
    label: "Google",
    shortLabel: "Google",
    buildUrl: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}`,
  },
  {
    id: "baidu",
    label: "百度",
    shortLabel: "百度",
    buildUrl: (q) => `https://www.baidu.com/s?wd=${encodeURIComponent(q)}`,
  },
  {
    id: "duckduckgo",
    label: "DuckDuckGo",
    shortLabel: "DDG",
    buildUrl: (q) => `https://duckduckgo.com/?q=${encodeURIComponent(q)}`,
  },
] as const;

export function getSearchEngine(id: string | undefined | null): SearchEngineOption {
  return SEARCH_ENGINES.find((e) => e.id === id) ?? SEARCH_ENGINES[0];
}

/**
 * Validates that a URL uses an allowed web scheme (http/https, and optionally about:blank).
 * Rejects javascript:, file:, data:, vbscript:, chrome:, etc.
 */
export function isSafeBrowserUrl(raw: string, options?: { allowAboutBlank?: boolean }): boolean {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return false;
  if (options?.allowAboutBlank && trimmed.toLowerCase() === "about:blank") {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export interface OmniResolution {
  url: string;
  kind: "url" | "search";
  query?: string;
}

const LOCALHOST_PATTERN = /^(localhost|127\.0\.0\.1)(:\d{1,5})?(\/.*)?$/i;
const DOMAIN_PATTERN = /^([a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}(:\d{1,5})?(\/.*)?$/;
const EXPLICIT_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * Classifies Omni-bar input as either a direct URL navigation or a web search query.
 * Any unsafe scheme (javascript:, file:, data:, etc.) is safely routed as a search query
 * rather than navigated to directly.
 */
export function resolveOmniInput(
  rawInput: string,
  engineId: SearchEngineId = DEFAULT_SEARCH_ENGINE
): OmniResolution | null {
  const trimmed = String(rawInput ?? "").trim();
  if (!trimmed) return null;

  const engine = getSearchEngine(engineId);
  const hasWhitespace = /\s/.test(trimmed);

  // 1. Explicit http:// or https:// URL
  if (!hasWhitespace && /^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return { url: parsed.href, kind: "url" };
      }
    } catch {
      // fall through to search
    }
  }

  // 2. Localhost / loopback address (e.g. localhost:3000 or 127.0.0.1:8080/api)
  if (!hasWhitespace && LOCALHOST_PATTERN.test(trimmed)) {
    try {
      const parsed = new URL(`http://${trimmed}`);
      return { url: parsed.href, kind: "url" };
    } catch {
      // fall through to search
    }
  }

  // 3. Block other explicit schemes (javascript:, file:, data:, chrome:, etc.) -> search instead
  if (EXPLICIT_SCHEME_PATTERN.test(trimmed)) {
    return {
      url: engine.buildUrl(trimmed),
      kind: "search",
      query: trimmed,
    };
  }

  // 4. Bare domain without spaces (e.g. github.com/openai/codex, docs.python.org)
  if (!hasWhitespace && DOMAIN_PATTERN.test(trimmed)) {
    try {
      const parsed = new URL(`https://${trimmed}`);
      return { url: parsed.href, kind: "url" };
    } catch {
      // fall through to search
    }
  }

  // 5. Default: search query via selected search engine
  return {
    url: engine.buildUrl(trimmed),
    kind: "search",
    query: trimmed,
  };
}

/**
 * Extracts a clean display hostname from an http(s) URL (strips leading "www.").
 */
export function extractHostname(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

/**
 * Formats an active browser page (+ optional user text selection) into a clean
 * Markdown reference block ready to append to the Qling chat composer.
 */
export function formatPageReferenceForChat(params: {
  title?: string;
  url: string;
  selection?: string;
}): string {
  const safeUrl = isSafeBrowserUrl(params.url) ? params.url.trim() : "";
  if (!safeUrl) return "";

  const fallbackTitle = extractHostname(safeUrl) || safeUrl;
  const rawTitle = (params.title ?? "").trim() || fallbackTitle;
  const safeTitle = rawTitle.replace(/[\[\]]/g, (ch) => (ch === "[" ? "(" : ")"));

  const cleanedSelection = (params.selection ?? "")
    .replace(/\r\n/g, "\n")
    .trim()
    .slice(0, 1500);

  if (cleanedSelection) {
    const quotedSelection = cleanedSelection
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
    return `> 参考网页：[${safeTitle}](${safeUrl})\n> 摘录：\n${quotedSelection}\n`;
  }

  return `参考网页：[${safeTitle}](${safeUrl})`;
}
