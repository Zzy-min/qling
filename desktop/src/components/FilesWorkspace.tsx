import React, { useCallback, useEffect, useState } from "react";
import type {
  DesktopArtifactSummary,
  DesktopFileReadResult,
  DesktopGitDiffPayload,
  DesktopWorkspaceEntry,
} from "@protocol";
import type { DesktopBridgeClient } from "../lib/desktop-client";
import { parseUnifiedDiff } from "../lib/diff";
import { basenameOf, formatBytes, formatRelativeTime } from "../lib/format";
import {
  DocumentPreviewCanvas,
  type DesktopDocumentPreview,
  type DesktopPdfPageRenderResult,
} from "./DocumentPreviewCanvas";
import { IconChevronDown, IconChevronRight, IconExternal, IconFile, IconFolder, IconRefresh } from "./Icons";

/** Formats the inline editor may rewrite: never binary/PDF/Office, and never a truncated preview. */
const EDITABLE_FORMATS = new Set(["code", "text", "markdown", "json", "csv"]);

interface FilesWorkspaceProps {
  client: DesktopBridgeClient;
  workspaceDir: string;
  initialFilePath: string | null;
  gitDiff: DesktopGitDiffPayload | null;
  onRefreshGitDiff: () => Promise<void>;
  onOpenInSidebar?: (relativePath: string) => void;
  onToast: (text: string, level?: "info" | "warn" | "error") => void;
}

function adaptLegacyFileRead(res: DesktopFileReadResult): DesktopDocumentPreview {
  const fileName = basenameOf(res.relativePath);
  const dotIdx = fileName.lastIndexOf(".");
  const extension = dotIdx >= 0 ? fileName.slice(dotIdx).toLowerCase() : "";
  const format =
    res.kind === "image"
      ? "image"
      : res.kind === "markdown"
        ? "markdown"
        : res.kind === "binary"
          ? "binary"
          : extension === ".json"
            ? "json"
            : extension === ".csv" || extension === ".tsv"
              ? "csv"
              : res.language !== "text"
                ? "code"
                : "text";
  return {
    relativePath: res.relativePath,
    fullPath: res.fullPath,
    fileName,
    extension,
    format,
    language: res.language,
    size: res.size,
    truncated: res.truncated,
    content: res.content,
    dataUrl: res.dataUrl,
    previewDegradedReason: res.kind === "binary" ? res.content : undefined,
  };
}

export const FilesWorkspace: React.FC<FilesWorkspaceProps> = ({
  client,
  workspaceDir,
  initialFilePath,
  gitDiff,
  onRefreshGitDiff,
  onOpenInSidebar,
  onToast,
}) => {
  const [subTab, setSubTab] = useState<"tree" | "diff" | "artifacts">("tree");
  const [query, setQuery] = useState("");
  const [tree, setTree] = useState<DesktopWorkspaceEntry[]>([]);
  const [artifacts, setArtifacts] = useState<DesktopArtifactSummary[]>([]);
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
  const [selectedPath, setSelectedPath] = useState<string | null>(initialFilePath);
  const [docData, setDocData] = useState<DesktopDocumentPreview | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ relativePath: string; draft: string; saved: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const loadTree = useCallback(async () => {
    try {
      const res = await client.rpc<{ entries: DesktopWorkspaceEntry[] }>("workspace.tree", {
        query: query.trim() || undefined,
      });
      setTree(res.entries);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  }, [client, onToast, query]);

  const loadArtifacts = useCallback(async () => {
    try {
      const res = await client.rpc<{ artifacts: DesktopArtifactSummary[] }>("workspace.artifacts");
      setArtifacts(res.artifacts);
    } catch {
      setArtifacts([]);
    }
  }, [client]);

  const openSeqRef = React.useRef(0);
  const treeMountRef = React.useRef(true);

  const openFile = useCallback(
    async (relativePath: string) => {
      const seq = ++openSeqRef.current;
      setSelectedPath(relativePath);
      setFileError(null);
      setEditor(null);
      try {
        const res = await client.rpc<DesktopDocumentPreview>("document.preview", { path: relativePath });
        if (seq !== openSeqRef.current) return;
        setDocData(res);
      } catch (primaryErr) {
        if (seq !== openSeqRef.current) return;
        try {
          const legacy = await client.rpc<DesktopFileReadResult>("workspace.readFile", { relativePath });
          if (seq !== openSeqRef.current) return;
          setDocData(adaptLegacyFileRead(legacy));
        } catch {
          if (seq !== openSeqRef.current) return;
          setDocData(null);
          setFileError(primaryErr instanceof Error ? primaryErr.message : String(primaryErr));
        }
      }
    },
    [client]
  );

  const handleRenderPdfPage = useCallback(
    (targetPath: string, page: number, scale: number) =>
      client.rpc<DesktopPdfPageRenderResult>("document.renderPdfPage", {
        path: targetPath,
        page,
        scale,
      }),
    [client]
  );

  useEffect(() => {
    void loadArtifacts();
  }, [loadArtifacts, workspaceDir]);

  useEffect(() => {
    if (treeMountRef.current) {
      treeMountRef.current = false;
      void loadTree();
      return;
    }
    const timer = setTimeout(() => {
      void loadTree();
    }, 200);
    return () => clearTimeout(timer);
  }, [loadTree, workspaceDir]);

  useEffect(() => {
    if (initialFilePath) {
      void openFile(initialFilePath);
    }
  }, [initialFilePath, openFile]);

  const handleExport = async () => {
    if (!docData?.content) return;
    const baseName = docData.relativePath.split("/").pop() || "export.txt";
    const res = await client.saveFile(baseName, docData.content);
    if (res.saved) {
      onToast(`成果已导出至：${res.filePath}`);
    }
  };

  const canEditDoc = Boolean(
    docData && !docData.truncated && docData.format && EDITABLE_FORMATS.has(docData.format)
  );

  const handleStartEdit = () => {
    if (!docData || typeof docData.content !== "string") return;
    setEditor({ relativePath: docData.relativePath, draft: docData.content, saved: docData.content });
  };

  const handleCancelEdit = () => {
    if (!editor) return;
    setEditor(null);
    if (editor.draft !== editor.saved) onToast("已放弃未保存的编辑", "warn");
  };

  const handleSave = async () => {
    if (!editor || saving) return;
    if (editor.draft === editor.saved) {
      setEditor(null);
      return;
    }
    setSaving(true);
    try {
      await client.rpc("workspace.writeFile", {
        relativePath: editor.relativePath,
        content: editor.draft,
      });
      setEditor(null);
      await openFile(editor.relativePath);
      await loadTree();
      await onRefreshGitDiff();
      onToast(`已保存：${editor.relativePath}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSaving(false);
    }
  };

  const renderTree = (entries: DesktopWorkspaceEntry[], depth = 0): React.ReactNode =>
    entries.map((entry) => {
      const isDir = entry.kind === "dir";
      const isCollapsed = collapsedDirs[entry.relativePath];
      return (
        <div key={entry.relativePath}>
          <button
            type="button"
            className={`tree-row ${selectedPath === entry.relativePath ? "active" : ""} ${entry.sensitive ? "sensitive" : ""}`}
            style={{ paddingLeft: 8 + depth * 14 }}
            onClick={() => {
              if (isDir) {
                setCollapsedDirs((prev) => ({ ...prev, [entry.relativePath]: !prev[entry.relativePath] }));
              } else {
                void openFile(entry.relativePath);
              }
            }}
          >
            {isDir ? (
              isCollapsed ? <IconChevronRight size={12} /> : <IconChevronDown size={12} />
            ) : (
              <span style={{ width: 12 }} />
            )}
            {isDir ? <IconFolder size={13} /> : <IconFile size={13} />}
            <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {entry.name}
            </span>
            {entry.sensitive ? <span style={{ fontSize: 10 }}>锁定</span> : null}
          </button>
          {isDir && !isCollapsed && entry.children ? renderTree(entry.children, depth + 1) : null}
        </div>
      );
    });

  const activeDiffText = selectedPath && gitDiff?.diffByPath[selectedPath] ? gitDiff.diffByPath[selectedPath] : null;

  return (
    <div className="full-view" data-testid="files-workspace">
      <div className="view-header">
        <div>
          <h1 className="view-title">文件与成果工作区</h1>
          <p className="view-subtitle">
            工作区：{workspaceDir}（严格沙箱读取，自动隔离敏感凭据文件）
          </p>
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          <button
            type="button"
            className={`btn ${subTab === "tree" ? "btn-primary" : ""}`}
            onClick={() => setSubTab("tree")}
          >
            文件树
          </button>
          <button
            type="button"
            className={`btn ${subTab === "diff" ? "btn-primary" : ""}`}
            onClick={() => {
              setSubTab("diff");
              void onRefreshGitDiff();
            }}
          >
            代码变更 ({gitDiff?.files.length ?? 0})
          </button>
          <button
            type="button"
            className={`btn ${subTab === "artifacts" ? "btn-primary" : ""}`}
            onClick={() => {
              setSubTab("artifacts");
              void loadArtifacts();
            }}
          >
            报告与产物 ({artifacts.length})
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              void loadTree();
              void onRefreshGitDiff();
              void loadArtifacts();
            }}
          >
            <IconRefresh size={13} /> 刷新
          </button>
        </div>
      </div>

      <div className="split-view">
        <div className="split-left">
          {subTab === "tree" ? (
            <>
              <input
                type="search"
                className="sidebar-search"
                placeholder="筛选工作区文件…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                style={{ marginBottom: 6 }}
              />
              {tree.length === 0 ? <div className="empty-state">目录为空</div> : renderTree(tree)}
            </>
          ) : null}

          {subTab === "diff" ? (
            (gitDiff?.files.length ?? 0) === 0 ? (
              <div className="empty-state">当前没有未提交的 Git 变更</div>
            ) : (
              gitDiff!.files.map((f) => (
                <button
                  key={f.relativePath}
                  type="button"
                  className={`tree-row ${selectedPath === f.relativePath ? "active" : ""}`}
                  onClick={() => void openFile(f.relativePath)}
                >
                  <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {f.relativePath}
                  </span>
                  <span style={{ color: "var(--status-ok)", fontFamily: "var(--font-mono)", fontSize: 11 }}>
                    +{f.additions}
                  </span>
                  <span style={{ color: "var(--status-err)", fontFamily: "var(--font-mono)", fontSize: 11 }}>
                    -{f.deletions}
                  </span>
                </button>
              ))
            )
          ) : null}

          {subTab === "artifacts" ? (
            artifacts.length === 0 ? (
              <div className="empty-state">暂未发现文档或执行产物</div>
            ) : (
              artifacts.map((art) => (
                <button
                  key={art.id}
                  type="button"
                  className={`session-row ${selectedPath === art.relativePath ? "active" : ""}`}
                  onClick={() => {
                    if (art.id.startsWith("doc:")) void openFile(art.relativePath);
                    else void client.revealInFolder(art.fullPath);
                  }}
                >
                  <span className="session-row-title">{art.title}</span>
                  <div className="session-row-meta">
                    <span>{art.category}</span>
                    <span>·</span>
                    <span>{formatBytes(art.size)}</span>
                    <span>·</span>
                    <span>{formatRelativeTime(art.updatedAt)}</span>
                  </div>
                </button>
              ))
            )
          ) : null}
        </div>

        <div className="split-right">
          {fileError ? (
            <div className="notice-banner err">
              <strong>无法预览文件</strong>
              <span>{fileError}</span>
            </div>
          ) : !docData ? (
            <div className="empty-state">从左侧选择文件即可查看代码、Markdown、PDF、Office 文档、表格、图片或 Git Diff</div>
          ) : (
            <>
              <div className="row-between" style={{ borderBottom: "1px solid var(--border-subtle)", paddingBottom: 10 }}>
                <div>
                  <strong style={{ fontFamily: "var(--font-mono)", fontSize: 13 }}>{docData.relativePath}</strong>
                  <div style={{ fontSize: 11.5, color: "var(--text-tertiary)" }}>
                    {docData.language} · {formatBytes(docData.size)}
                    {docData.truncated ? " · 已截断至 512KB" : ""}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {onOpenInSidebar ? (
                    <button
                      type="button"
                      className="btn"
                      data-testid="files-open-in-sidebar-btn"
                      onClick={() => onOpenInSidebar(docData.relativePath)}
                    >
                      在侧边栏打开
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void client.revealInFolder(docData.fullPath)}
                  >
                    <IconExternal size={12} /> 在资源管理器中定位
                  </button>
                  {docData.content ? (
                    <button type="button" className="btn btn-primary" onClick={() => void handleExport()}>
                      导出副本
                    </button>
                  ) : null}
                  {editor ? (
                    <>
                      <button
                        type="button"
                        className="btn"
                        data-testid="files-editor-cancel"
                        onClick={handleCancelEdit}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary"
                        data-testid="files-editor-save"
                        disabled={saving || editor.draft === editor.saved}
                        onClick={() => void handleSave()}
                      >
                        {saving ? "保存中…" : "保存"}
                      </button>
                    </>
                  ) : canEditDoc ? (
                    <button type="button" className="btn" data-testid="files-editor-open" onClick={handleStartEdit}>
                      编辑
                    </button>
                  ) : null}
                </div>
              </div>

              {editor ? (
                <div className="files-editor-wrap" data-testid="files-editor-wrap">
                  <div className="files-editor-hint">
                    受控编辑 · 仅改写已有文件 · Ctrl+S 保存 · Esc 取消
                    {editor.draft !== editor.saved ? " · 未保存" : ""}
                  </div>
                  <textarea
                    className="files-editor"
                    data-testid="files-editor"
                    aria-label={`编辑 ${editor.relativePath}`}
                    value={editor.draft}
                    spellCheck={false}
                    onChange={(e) => {
                      const next = e.target.value;
                      setEditor((prev) => (prev ? { ...prev, draft: next } : prev));
                    }}
                    onKeyDown={(e) => {
                      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                        e.preventDefault();
                        void handleSave();
                        return;
                      }
                      if (e.key === "Escape") {
                        e.preventDefault();
                        handleCancelEdit();
                      }
                    }}
                  />
                </div>
              ) : subTab === "diff" && activeDiffText ? (
                (() => {
                  const parsed = parseUnifiedDiff(activeDiffText);
                  const addCount = parsed.filter((l) => l.kind === "add").length;
                  const delCount = parsed.filter((l) => l.kind === "del").length;
                  return (
                    <>
                      <div className="diff-summary-bar" data-testid="diff-summary-bar">
                        <span>变更对比：{selectedPath}</span>
                        <span style={{ display: "inline-flex", gap: 8, fontFamily: "var(--font-mono)" }}>
                          <span style={{ color: "var(--status-ok)" }}>+{addCount} 新增</span>
                          <span style={{ color: "var(--status-err)" }}>-{delCount} 删除</span>
                        </span>
                      </div>
                      <div className="diff-view" data-testid="workspace-diff-view">
                        {parsed.map((line, i) => (
                          <div key={i} className={`diff-line ${line.kind}`}>
                            {line.text || " "}
                          </div>
                        ))}
                      </div>
                    </>
                  );
                })()
              ) : (
                <DocumentPreviewCanvas
                  doc={docData}
                  onOpenExternalUrl={(url) => void client.openExternal(url)}
                  onOpenRelatedFile={(rel) => void openFile(rel)}
                  onRevealInFolder={(fullPath) => void client.revealInFolder(fullPath)}
                  onOpenExternally={(fullPath) => {
                    const extClient = client as DesktopBridgeClient & {
                      openPath?: (p: string) => Promise<{ ok: boolean; error?: string }>;
                    };
                    if (typeof extClient.openPath === "function") {
                      void extClient.openPath(fullPath);
                    } else {
                      void client.revealInFolder(fullPath);
                    }
                  }}
                  onRenderPdfPage={handleRenderPdfPage}
                />
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
