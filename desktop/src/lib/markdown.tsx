import React, { useState } from "react";

interface MarkdownRendererProps {
  content: string;
  /** 聊天内 http(s) 链接：默认在侧边栏网页打开，Ctrl/Cmd 点击才走系统浏览器。 */
  onOpenExternal?: (url: string, options?: { external?: boolean }) => void;
  onOpenFile?: (relativePath: string) => void;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span>{lang || "text"}</span>
        <button type="button" className="text-btn" onClick={handleCopy}>
          {copied ? "已复制" : "复制代码"}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderInline(
  text: string,
  onOpenExternal?: (url: string, options?: { external?: boolean }) => void,
  onOpenFile?: (relativePath: string) => void,
  keyPrefix = "in"
): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  // Matches: `code`, [label](href), **bold**, ~~strike~~, *italic*, $inline math$
  const tokenRe = /(`[^`]+`|\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*\s][^*]*\*|\$(?!\s)[^$\n]+?(?<!\s)\$)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let seq = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(text.slice(lastIdx, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${seq++}`;

    if (token.startsWith("`") && token.endsWith("`")) {
      const inner = token.slice(1, -1);
      const looksLikeSubdirPath =
        /^(?:[a-zA-Z]:\\|[a-zA-Z0-9._-]+(?:[/\\][a-zA-Z0-9._\s-]+)+)\.[a-zA-Z0-9]{1,10}$/.test(inner);
      const looksLikeRootDoc =
        /^[a-zA-Z0-9._-]+\.(?:md|markdown|pdf|docx|pptx|xlsx|csv|tsv|json|txt|html|htm|png|jpg|jpeg|webp|svg|gif|ts|tsx|js|jsx|py|rs|go|css|yml|yaml|toml|sql)$/i.test(
          inner
        );
      const looksLikePath = Boolean(onOpenFile) && (looksLikeSubdirPath || looksLikeRootDoc);
      if (looksLikePath && onOpenFile) {
        nodes.push(
          <button
            key={key}
            type="button"
            className="md-file-chip"
            title={`在侧边栏打开 ${inner}`}
            onClick={() => onOpenFile(inner)}
          >
            {inner}
          </button>
        );
      } else {
        nodes.push(
          <code key={key} className="md-inline-code">
            {inner}
          </code>
        );
      }
    } else if (token.startsWith("[")) {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (linkMatch) {
        const [, label, href] = linkMatch;
        if (/^https?:\/\//i.test(href)) {
          nodes.push(
            <a
              key={key}
              href={href}
              className="md-link"
              onClick={(e) => {
                e.preventDefault();
                onOpenExternal?.(href, { external: e.metaKey || e.ctrlKey });
              }}
            >
              {label}
            </a>
          );
        } else if (onOpenFile && !href.startsWith("javascript:")) {
          const clean = href.replace(/^file:\/\/\/?/i, "");
          nodes.push(
            <button
              key={key}
              type="button"
              className="md-file-chip"
              onClick={() => onOpenFile(clean)}
            >
              {label}
            </button>
          );
        } else {
          nodes.push(<span key={key}>{label}</span>);
        }
      }
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      nodes.push(<del key={key}>{token.slice(2, -2)}</del>);
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
    } else if (token.startsWith("$") && token.endsWith("$") && token.length > 2) {
      nodes.push(
        <code key={key} className="md-math-inline" title="数学表达式">
          {token.slice(1, -1)}
        </code>
      );
    } else {
      nodes.push(token);
    }
    lastIdx = match.index + token.length;
  }

  if (lastIdx < text.length) {
    nodes.push(text.slice(lastIdx));
  }
  return nodes;
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

interface MarkdownPrefix extends MarkdownRendererProps {
  blocks: React.ReactNode[];
  line: number;
}

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = React.memo(
  ({ content, onOpenExternal, onOpenFile }) => {
    const cache = React.useRef<MarkdownPrefix | null>(null);
    const prior = cache.current;
    const prefix = prior && prior.onOpenFile === onOpenFile && prior.onOpenExternal === onOpenExternal
      && content.startsWith(prior.content) ? prior : null;
    const offset = prefix?.line ?? 0;
    let tail = prefix?.content.length ?? 0;
    // A CR already counted as a newline may gain its LF in the next chunk.
    if (prefix?.content.endsWith("\r") && content[tail] === "\n") tail++;
    const lines = content.slice(tail).split(/\r\n?|\n/);
    const blocks = prefix?.blocks.slice() ?? [];
    let boundary = 0;
    let stableCount = blocks.length;
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      // Fenced code block
      const fence = /^```([a-zA-Z0-9._+-]*)\s*$/.exec(line.trim());
      if (fence) {
        const start = offset + i;
        const lang = fence[1] || "";
        const codeLines: string[] = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith("```")) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        blocks.push(<CodeBlock key={`code-${start}`} lang={lang} code={codeLines.join("\n")} />);
        continue;
      }

      // Block math ($$...$$)
      if (line.trim().startsWith("$$")) {
        const startIdx = offset + i;
        const mathLines: string[] = [];
        const single = /^\$\$(.+)\$\$$/.exec(line.trim());
        if (single) {
          mathLines.push(single[1].trim());
          i++;
        } else {
          i++;
          while (i < lines.length && !lines[i].trim().startsWith("$$")) {
            mathLines.push(lines[i]);
            i++;
          }
          if (i < lines.length) i++;
        }
        blocks.push(
          <div key={`math-${startIdx}`} className="md-math-block" role="math">
            <code>{mathLines.join("\n")}</code>
          </div>
        );
        continue;
      }

      // Blank line
      if (!line.trim()) {
        i++;
        // Only commit a complete blank line consumed outside a fence/table/math block.
        if (i < lines.length) {
          boundary = i;
          stableCount = blocks.length;
        }
        continue;
      }

      // Headings
      const heading = /^(#{1,4})\s+(.+)$/.exec(line);
      if (heading) {
        const level = heading[1].length;
        const inner = renderInline(heading[2], onOpenExternal, onOpenFile, `h-${offset + i}`);
        if (level === 1) blocks.push(<h1 key={`h-${offset + i}`}>{inner}</h1>);
        else if (level === 2) blocks.push(<h2 key={`h-${offset + i}`}>{inner}</h2>);
        else if (level === 3) blocks.push(<h3 key={`h-${offset + i}`}>{inner}</h3>);
        else blocks.push(<h4 key={`h-${offset + i}`}>{inner}</h4>);
        i++;
        continue;
      }

      // Horizontal rule
      if (/^(\s*[-*_]\s*){3,}$/.test(line)) {
        blocks.push(<hr key={`hr-${offset + i}`} style={{ border: "none", borderTop: "1px solid var(--border-subtle)", margin: "12px 0" }} />);
        i++;
        continue;
      }

      // GFM Table
      if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        const headerCells = splitTableRow(line);
        const bodyRows: string[][] = [];
        const startIdx = offset + i;
        i += 2;
        while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
          bodyRows.push(splitTableRow(lines[i]));
          i++;
        }
        blocks.push(
          <div key={`tbl-${startIdx}`} className="md-table-wrap">
            <table className="md-table">
              <thead>
                <tr>
                  {headerCells.map((cell, ci) => (
                    <th key={ci}>{renderInline(cell, onOpenExternal, onOpenFile, `th-${startIdx}-${ci}`)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {bodyRows.map((row, ri) => (
                  <tr key={ri}>
                    {headerCells.map((_, ci) => (
                      <td key={ci}>
                        {renderInline(row[ci] ?? "", onOpenExternal, onOpenFile, `td-${startIdx}-${ri}-${ci}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
        continue;
      }

      // Blockquote
      if (line.trimStart().startsWith(">")) {
        const quoteLines: string[] = [];
        const startIdx = offset + i;
        while (i < lines.length && lines[i].trimStart().startsWith(">")) {
          quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
          i++;
        }
        blocks.push(
          <blockquote key={`bq-${startIdx}`}>
            {renderInline(quoteLines.join(" "), onOpenExternal, onOpenFile, `bq-${startIdx}`)}
          </blockquote>
        );
        continue;
      }

      // Unordered list
      if (/^\s*[-*+]\s+/.test(line)) {
        const items: string[] = [];
        const startIdx = offset + i;
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
          i++;
        }
        blocks.push(
          <ul key={`ul-${startIdx}`}>
            {items.map((item, idx) => (
              <li key={idx}>{renderInline(item, onOpenExternal, onOpenFile, `uli-${startIdx}-${idx}`)}</li>
            ))}
          </ul>
        );
        continue;
      }

      // Ordered list
      if (/^\s*\d+\.\s+/.test(line)) {
        const items: string[] = [];
        const startIdx = offset + i;
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
          i++;
        }
        blocks.push(
          <ol key={`ol-${startIdx}`}>
            {items.map((item, idx) => (
              <li key={idx}>{renderInline(item, onOpenExternal, onOpenFile, `oli-${startIdx}-${idx}`)}</li>
            ))}
          </ol>
        );
        continue;
      }

      // Paragraph
      const paraLines: string[] = [];
      const startIdx = offset + i;
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^```/.test(lines[i].trim()) &&
        !/^#{1,4}\s+/.test(lines[i]) &&
        !/^\s*[-*+]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i]) &&
        !lines[i].trimStart().startsWith(">") &&
        !(lines[i].includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
      ) {
        paraLines.push(lines[i]);
        i++;
      }
      // Partial headings and unsupported fence info must still advance the parser.
      if (!paraLines.length) paraLines.push(lines[i++]);
      blocks.push(
        <p key={`p-${startIdx}`}>
          {renderInline(paraLines.join("\n"), onOpenExternal, onOpenFile, `p-${startIdx}`)}
        </p>
      );
    }

    React.useLayoutEffect(() => {
      let end = tail;
      for (let line = 0; line < boundary; line++) {
        end += lines[line].length;
        end += content.startsWith("\r\n", end) ? 2 : 1;
      }
      cache.current = boundary ? {
        content: content.slice(0, end),
        blocks: blocks.slice(0, stableCount), line: offset + boundary, onOpenExternal, onOpenFile,
      } : prefix;
    }, [content, onOpenExternal, onOpenFile]);
    return content ? <div className="md-content">{blocks}</div> : null;
  }
);
