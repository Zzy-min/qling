import React, { useCallback, useEffect, useState } from "react";
import "../styles/document-viewer.css";
import type { DesktopBridgeClient } from "../lib/desktop-client";
import { basenameOf, formatBytes } from "../lib/format";
import {
  DocumentPreviewCanvas,
  formatBadgeLabel,
  type DesktopDocumentPreview,
  type DesktopPdfPageRenderResult,
} from "./DocumentPreviewCanvas";
import { IconCopy, IconExternal, IconFile, IconFolder, IconRefresh } from "./Icons";

export interface RecentDocumentItem {
  path: string;
  title: string;
  openedAt: number;
  reason?: "generated" | "edited" | "opened" | "user";
}

export interface DocumentViewerPaneProps {
  client: DesktopBridgeClient;
  activeDocumentPath: string | null;
  recentDocuments: RecentDocumentItem[];
  autoOpenDocuments?: boolean;
  onSelectDocument: (path: string) => void;
  onCloseDocument?: () => void;
  onOpenInFilesWorkspace?: (relativePath: string) => void;
  onToggleAutoOpen?: (enabled: boolean) => void;
  onOpenExternalUrl?: (url: string) => void;
  onToast?: (text: string, level?: "info" | "warn" | "error") => void;
  /** Host 侧检测到 Agent 写改了当前文档时递增，用于静默热刷新。 */
  externalReloadVersion?: number;
  /** 把当前选区或文档路径引用到对话输入框。 */
  onSendToChat?: (markdownSnippet: string) => void;
}

type OpenPathClient = DesktopBridgeClient & {
  openPath?: (filePath: string) => Promise<{ ok: boolean; error?: string }>;
};

export const DocumentViewerPane: React.FC<DocumentViewerPaneProps> = ({
  client,
  activeDocumentPath,
  recentDocuments,
  autoOpenDocuments = true,
  onSelectDocument,
  onCloseDocument,
  onOpenInFilesWorkspace,
  onToggleAutoOpen,
  onOpenExternalUrl,
  onToast,
  externalReloadVersion = 0,
  onSendToChat,
}) => {
  const [doc, setDoc] = useState<DesktopDocumentPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [syncedNotice, setSyncedNotice] = useState(false);

  const loadDocument = useCallback(
    async (targetPath: string) => {
      setLoading(true);
      setError(null);
      try {
        const result = await client.rpc<DesktopDocumentPreview>("document.preview", { path: targetPath });
        setDoc(result);
      } catch (err) {
        setDoc(null);
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [client]
  );

  useEffect(() => {
    if (!activeDocumentPath) {
      setDoc(null);
      setError(null);
      setLoading(false);
      return;
    }
    void loadDocument(activeDocumentPath);
  }, [activeDocumentPath, loadDocument, reloadTick, externalReloadVersion]);

  // Agent 写改当前文档后短暂提示「已同步最新改动」
  useEffect(() => {
    if (externalReloadVersion <= 0) return;
    setSyncedNotice(true);
    const timer = setTimeout(() => setSyncedNotice(false), 2500);
    return () => clearTimeout(timer);
  }, [externalReloadVersion]);

  const handleCiteToChat = useCallback(() => {
    if (!activeDocumentPath || !onSendToChat) return;
    const newline = String.fromCharCode(10);
    const selection =
      typeof window !== "undefined" ? String(window.getSelection()?.toString() ?? "").trim() : "";
    const clipped = selection.slice(0, 1200);
    const quoted = clipped
      .split(newline)
      .map((line) => `> ${line}`)
      .join(newline);
    const snippet = clipped
      ? [`参考文档 ${activeDocumentPath}：`, "", quoted].join(newline)
      : `参考文档：${activeDocumentPath}`;
    onSendToChat(snippet);
    onToast?.(clipped ? "已引用文档选中内容到对话输入框" : "已引用文档路径到对话输入框");
  }, [activeDocumentPath, onSendToChat, onToast]);

  const handleRenderPdfPage = useCallback(
    (targetPath: string, page: number, scale: number) =>
      client.rpc<DesktopPdfPageRenderResult>("document.renderPdfPage", {
        path: targetPath,
        page,
        scale,
      }),
    [client]
  );

  const handleCopyPath = useCallback(() => {
    const value = doc?.fullPath || activeDocumentPath;
    if (!value) return;
    void navigator.clipboard?.writeText(value).catch(() => {});
    setCopiedPath(true);
    onToast?.(`已复制路径：${doc?.relativePath || value}`);
    setTimeout(() => setCopiedPath(false), 1500);
  }, [activeDocumentPath, doc, onToast]);

  const handleRevealInExplorer = useCallback(
    (fullPath: string) => {
      void client.revealInFolder(fullPath).catch((err) => {
        onToast?.(err instanceof Error ? err.message : String(err), "error");
      });
    },
    [client, onToast]
  );

  const handleOpenExternally = useCallback(
    async (fullPath: string) => {
      const extClient = client as OpenPathClient;
      if (typeof extClient.openPath === "function") {
        try {
          const res = await extClient.openPath(fullPath);
          if (!res.ok) {
            onToast?.(res.error || "无法使用外部应用打开该文件", "warn");
          }
          return;
        } catch (err) {
          onToast?.(err instanceof Error ? err.message : String(err), "error");
          return;
        }
      }
      // Fallback to revealing in Explorer if openPath bridge isn't wired yet
      await client.revealInFolder(fullPath);
    },
    [client, onToast]
  );

  if (!activeDocumentPath) {
    return (
      <div className="doc-viewer-pane doc-viewer-empty" data-testid="doc-viewer-empty">
        <div className="doc-empty-hero">
          <div className="doc-fallback-icon">
            <IconFile size={22} />
          </div>
          <div className="doc-empty-title">侧边栏文档预览</div>
          <p className="doc-empty-desc">
            点击对话中的文件路径、工具产物胶囊，或在文件工作区点击“在侧边栏打开”，即可在不离开对话的情况下直接阅读 Markdown、代码、表格、图片、PDF、DOCX 与 PPTX。
          </p>
        </div>

        {recentDocuments.length > 0 ? (
          <div className="doc-recent-list">
            <div className="field-label">最近打开的文档</div>
            {recentDocuments.slice(0, 6).map((item) => (
              <button
                key={item.path}
                type="button"
                className="doc-recent-item"
                onClick={() => onSelectDocument(item.path)}
              >
                <IconFile size={13} />
                <span className="doc-recent-name">{item.title || basenameOf(item.path)}</span>
                <span className="doc-recent-path">{item.path}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
    );
  }

  const displayName = doc?.fileName || basenameOf(activeDocumentPath);
  const badgeText = doc ? formatBadgeLabel(doc.format, doc.extension) : "DOC";

  return (
    <div className="doc-viewer-pane" data-testid="doc-viewer-pane">
      <header className="doc-viewer-header">
        <div className="doc-viewer-title-row">
          <span className={`doc-format-badge fmt-${doc?.format ?? "text"}`} data-testid="doc-format-badge">
            {badgeText}
          </span>
          <div className="doc-viewer-title-meta" title={doc?.fullPath || activeDocumentPath}>
            <div className="doc-viewer-filename" data-testid="doc-viewer-filename">
              {displayName}
            </div>
            <div className="doc-viewer-subpath">
              {doc?.relativePath || activeDocumentPath}
              {doc ? ` · ${formatBytes(doc.size)}` : ""}
              {doc?.truncated ? " · 已截断" : ""}
            </div>
          </div>

          {onCloseDocument ? (
            <button
              type="button"
              className="mini-action-btn"
              title="关闭文档"
              aria-label="关闭文档"
              data-testid="doc-close-btn"
              onClick={onCloseDocument}
            >
              ×
            </button>
          ) : null}
        </div>

        <div className="doc-viewer-actions-row">
          {syncedNotice ? (
            <span className="doc-synced-notice" data-testid="doc-synced-notice">
              已同步最新改动
            </span>
          ) : null}

          <div className="doc-viewer-action-group">
            <button
              type="button"
              className="doc-icon-btn"
              title="复制路径"
              data-testid="doc-copy-path-btn"
              onClick={handleCopyPath}
            >
              <IconCopy size={12} />
              <span>{copiedPath ? "已复制" : "复制路径"}</span>
            </button>

            {doc ? (
              <>
                <button
                  type="button"
                  className="doc-icon-btn"
                  title="在资源管理器中定位"
                  data-testid="doc-reveal-btn"
                  onClick={() => handleRevealInExplorer(doc.fullPath)}
                >
                  <IconFolder size={12} />
                  <span>定位</span>
                </button>
                <button
                  type="button"
                  className="doc-icon-btn"
                  title="使用系统默认应用打开"
                  data-testid="doc-open-external-btn"
                  onClick={() => void handleOpenExternally(doc.fullPath)}
                >
                  <IconExternal size={12} />
                  <span>外部打开</span>
                </button>
              </>
            ) : null}

            {onSendToChat ? (
              <button
                type="button"
                className="doc-icon-btn"
                title="引用选区或文档路径到对话输入框"
                data-testid="doc-cite-to-chat"
                onClick={handleCiteToChat}
              >
                <IconCopy size={12} />
                <span>引用到对话</span>
              </button>
            ) : null}

            <button
              type="button"
              className="doc-icon-btn"
              title="重新加载文档"
              aria-label="重新加载文档"
              onClick={() => setReloadTick((n) => n + 1)}
            >
              <IconRefresh size={12} />
            </button>
          </div>

          <div className="doc-viewer-action-group">
            {recentDocuments.length > 1 ? (
              <select
                className="doc-recent-select"
                aria-label="切换最近文档"
                data-testid="doc-recent-select"
                value={activeDocumentPath}
                onChange={(e) => onSelectDocument(e.target.value)}
              >
                {recentDocuments.map((item) => (
                  <option key={item.path} value={item.path}>
                    {item.title || basenameOf(item.path)}
                  </option>
                ))}
              </select>
            ) : null}

            {onOpenInFilesWorkspace && doc ? (
              <button
                type="button"
                className="doc-icon-btn"
                title="在文件工作区全屏查看"
                onClick={() => onOpenInFilesWorkspace(doc.relativePath)}
              >
                全屏
              </button>
            ) : null}

            {onToggleAutoOpen ? (
              <button
                type="button"
                className={`doc-icon-btn ${autoOpenDocuments ? "active" : ""}`}
                title={autoOpenDocuments ? "Agent 生成文档时自动展开（点击关闭）" : "已关闭自动展开（点击开启）"}
                aria-pressed={autoOpenDocuments}
                onClick={() => onToggleAutoOpen(!autoOpenDocuments)}
              >
                自动展开
              </button>
            ) : null}
          </div>
        </div>
      </header>

      <div className="doc-viewer-content">
        {loading ? (
          <div className="doc-loading-state" data-testid="doc-loading-state">
            正在加载文档预览…
          </div>
        ) : error ? (
          <div className="notice-banner err" data-testid="doc-error-banner" style={{ margin: 12 }}>
            <strong>无法加载文档</strong>
            <span>{error}</span>
            <div className="notice-actions">
              <button type="button" className="btn" onClick={() => setReloadTick((n) => n + 1)}>
                重试
              </button>
            </div>
          </div>
        ) : doc ? (
          <DocumentPreviewCanvas
            doc={doc}
            compact
            onOpenExternalUrl={onOpenExternalUrl}
            onOpenRelatedFile={onSelectDocument}
            onRevealInFolder={handleRevealInExplorer}
            onOpenExternally={(fullPath) => void handleOpenExternally(fullPath)}
            onRenderPdfPage={handleRenderPdfPage}
          />
        ) : null}
      </div>
    </div>
  );
};
