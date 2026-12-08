import React from 'react';
import { resolveApiAssetUrl } from '../api/roomClient';

interface ChatMessageBodyProps {
  text: string;
  mentionNames?: string[];
  onClickMention?: (name: string) => void;
}

function isTableRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.includes('|') && trimmed.replace(/\|/g, '').trim().length > 0;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = trimmed
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function splitTableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

/**
 * Clean, XSS-safe Markdown + GFM Table + @mention chip renderer for readable agent conversations.
 * Handles headings, GFM tables, blockquotes, bullet/numbered lists, fenced code blocks,
 * **bold**, *italic*, `inline code`, and @Name mentions.
 */
function decodeFileUriTitle(href: string): string {
  try {
    return decodeURIComponent(href.replace(/^file:\/\/\/?/i, ''));
  } catch {
    return href;
  }
}

function renderInline(
  line: string,
  mentionSet: Set<string>,
  onClickMention?: (name: string) => void
): React.ReactNode[] {
  const tokens = line.split(
    /(!\[[^\]]*\]\([^)\s]+\)|\[Attached image file:\s*[^\]]+\]|\[[^\]]+\]\([^)\s]+\)|\*\*[^*]+\*\*|\*[^*\n]+\*|`[^`]+`|@[A-Za-z][A-Za-z0-9_-]{1,24})/g
  );
  return tokens.map((tok, i) => {
    if (!tok) return null;
    if (tok.startsWith('![') && tok.includes('](') && tok.endsWith(')')) {
      const m = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(tok);
      if (m) {
        const [, alt, rawHref] = m;
        if (/^(?:\/api\/uploads\/|https?:\/\/)/i.test(rawHref)) {
          const src = resolveApiAssetUrl(rawHref);
          return (
            <a
              key={i}
              className="chat-img-link"
              href={src}
              target="_blank"
              rel="noreferrer"
              title={alt || 'Open image'}
            >
              <img
                className="chat-attached-img"
                src={src}
                alt={alt || 'Attached image'}
                loading="lazy"
              />
            </a>
          );
        }
      }
    }
    if (/^\[Attached image file:\s*[^\]]+\]$/i.test(tok)) {
      const m = /^\[Attached image file:\s*([^\]]+)\]$/i.exec(tok);
      const fullPath = (m?.[1] || '').trim();
      const base = fullPath.split(/[\\/]/).pop() || fullPath || 'image';
      return (
        <span key={i} className="chat-file-chip" title={fullPath}>
          {base}
        </span>
      );
    }
    if (tok.startsWith('[') && tok.includes('](') && tok.endsWith(')')) {
      const m = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(tok);
      if (m) {
        const [, label, href] = m;
        if (/^https?:\/\//i.test(href)) {
          return (
            <a key={i} className="chat-md-link" href={href} target="_blank" rel="noreferrer">
              {label}
            </a>
          );
        }
        if (/^file:\/\//i.test(href)) {
          return (
            <span key={i} className="chat-file-chip" title={decodeFileUriTitle(href)}>
              {label}
            </span>
          );
        }
        return (
          <span key={i} className="chat-file-chip" title={href}>
            {label}
          </span>
        );
      }
    }
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
      return <strong key={i}>{tok.slice(2, -2)}</strong>;
    }
    if (tok.startsWith('*') && tok.endsWith('*') && !tok.startsWith('**') && tok.length > 2) {
      return <em key={i}>{tok.slice(1, -1)}</em>;
    }
    if (tok.startsWith('`') && tok.endsWith('`') && tok.length > 2) {
      return (
        <code key={i} className="chat-inline-code">
          {tok.slice(1, -1)}
        </code>
      );
    }
    if (tok.startsWith('@')) {
      const bare = tok.slice(1);
      const isKnown = bare.toLowerCase() === 'gm' || mentionSet.has(bare.toLowerCase());
      if (isKnown) {
        return (
          <button
            key={i}
            type="button"
            className="mention-chip"
            onClick={() => onClickMention?.(bare)}
          >
            {tok}
          </button>
        );
      }
    }
    return <React.Fragment key={i}>{tok}</React.Fragment>;
  });
}

export const ChatMessageBody: React.FC<ChatMessageBodyProps> = ({
  text,
  mentionNames = [],
  onClickMention,
}) => {
  const mentionSet = new Set(mentionNames.map((n) => n.toLowerCase()));
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: React.ReactNode[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    if (line.trim().startsWith('```')) {
      const lang = line.trim().slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1; // skip closing fence
      blocks.push(
        <pre key={`code-${i}`} className="chat-code-block" data-lang={lang || undefined}>
          <code>{codeLines.join('\n')}</code>
        </pre>
      );
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      blocks.push(<hr key={`hr-${i}`} className="chat-hr" />);
      i += 1;
      continue;
    }

    // GFM Markdown Table (header row + separator row + body rows)
    if (i + 1 < lines.length && isTableRow(line) && isTableSeparator(lines[i + 1])) {
      const start = i;
      const headers = splitTableCells(line);
      i += 2; // skip header + separator
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && isTableRow(lines[i])) {
        rows.push(splitTableCells(lines[i]));
        i += 1;
      }
      blocks.push(
        <div key={`tbl-${start}`} className="chat-table-wrap scroller">
          <table className="chat-table">
            <thead>
              <tr>
                {headers.map((h, ci) => (
                  <th key={ci}>{renderInline(h, mentionSet, onClickMention)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {headers.map((_, ci) => (
                    <td key={ci}>{renderInline(row[ci] || '', mentionSet, onClickMention)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Headings (# .. ####)
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = Math.min(3, headingMatch[1].length);
      blocks.push(
        <div key={`h-${i}`} className={`chat-heading h-${level}`}>
          {renderInline(headingMatch[2], mentionSet, onClickMention)}
        </div>
      );
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      const start = i;
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      blocks.push(
        <blockquote key={`bq-${start}`} className="chat-quote">
          {quoteLines.map((ql, idx) => (
            <React.Fragment key={idx}>
              {idx > 0 && <br />}
              {renderInline(ql, mentionSet, onClickMention)}
            </React.Fragment>
          ))}
        </blockquote>
      );
      continue;
    }

    // Bullet list
    if (/^\s*[-*•]\s+/.test(line)) {
      const items: React.ReactNode[] = [];
      const start = i;
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        const content = lines[i].replace(/^\s*[-*•]\s+/, '');
        items.push(<li key={i}>{renderInline(content, mentionSet, onClickMention)}</li>);
        i += 1;
      }
      blocks.push(
        <ul key={`ul-${start}`} className="chat-list">
          {items}
        </ul>
      );
      continue;
    }

    // Numbered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: React.ReactNode[] = [];
      const start = i;
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        const content = lines[i].replace(/^\s*\d+[.)]\s+/, '');
        items.push(<li key={i}>{renderInline(content, mentionSet, onClickMention)}</li>);
        i += 1;
      }
      blocks.push(
        <ol key={`ol-${start}`} className="chat-list ordered">
          {items}
        </ol>
      );
      continue;
    }

    // Normal paragraph (group consecutive plain lines)
    const paraLines: string[] = [];
    const start = i;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].trim().startsWith('```') &&
      !/^\s*([-*_])\1{2,}\s*$/.test(lines[i]) &&
      !(i + 1 < lines.length && isTableRow(lines[i]) && isTableSeparator(lines[i + 1])) &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push(
      <p key={`p-${start}`} className="chat-para">
        {paraLines.map((pl, idx) => (
          <React.Fragment key={idx}>
            {idx > 0 && <br />}
            {renderInline(pl, mentionSet, onClickMention)}
          </React.Fragment>
        ))}
      </p>
    );
  }

  return <div className="chat-markdown">{blocks}</div>;
};
