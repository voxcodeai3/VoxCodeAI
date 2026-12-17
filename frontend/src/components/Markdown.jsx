import { Fragment } from 'react';

/**
 * Lightweight, dependency-free markdown renderer for chat messages.
 *
 * Renders a practical subset of markdown as React elements (never uses
 * dangerouslySetInnerHTML, so it is safe against XSS):
 *   - fenced code blocks ```lang ... ```
 *   - headings # .. ######
 *   - horizontal rules --- / *** / ___
 *   - unordered (- * +) and ordered (1. / 1)) lists
 *   - blockquotes >
 *   - inline **bold**, *italic*, `code`, [link](url)
 *   - paragraphs with line breaks
 *
 * Styling follows the app's dark, cyan-accented theme.
 */

const CODE_BLOCK_CLASS =
  'my-2 rounded-lg bg-[#040a14]/60 border border-white/[0.08] p-3 overflow-x-auto';
const CODE_TEXT_CLASS = 'text-xs font-mono text-cyan-200 whitespace-pre';
const INLINE_CODE_CLASS =
  'px-1 py-0.5 rounded bg-white/10 text-cyan-300 font-mono text-[0.85em]';
const LINK_CLASS = 'text-cyan-400 underline underline-offset-2 hover:text-cyan-300';

// Inline tokenizer: **bold**, *italic*, `code`, [text](url)
const INLINE_RE =
  /(\*\*([^*]+?)\*\*)|(\*([^*\n]+?)\*)|(`([^`\n]+?)`)|(\[([^\]\n]+?)\]\(([^)\s]+)\))/g;

function renderInline(text, keyPrefix) {
  const nodes = [];
  let lastIndex = 0;
  let match;
  let i = 0;
  INLINE_RE.lastIndex = 0;
  while ((match = INLINE_RE.exec(text)) !== null) {
    if (match.index > lastIndex) nodes.push(text.slice(lastIndex, match.index));
    const key = `${keyPrefix}-${i++}`;
    if (match[1] != null) {
      nodes.push(
        <strong key={key} className="font-semibold text-white">
          {match[2]}
        </strong>,
      );
    } else if (match[3] != null) {
      nodes.push(
        <em key={key} className="italic">
          {match[4]}
        </em>,
      );
    } else if (match[5] != null) {
      nodes.push(
        <code key={key} className={INLINE_CODE_CLASS}>
          {match[6]}
        </code>,
      );
    } else if (match[7] != null) {
      nodes.push(
        <a
          key={key}
          href={match[9]}
          target="_blank"
          rel="noopener noreferrer"
          className={LINK_CLASS}
        >
          {match[8]}
        </a>,
      );
    }
    lastIndex = INLINE_RE.lastIndex;
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}

const HEADING_CLASS = {
  1: 'text-lg font-bold text-white mt-3 mb-1',
  2: 'text-base font-bold text-white mt-3 mb-1',
  3: 'text-sm font-semibold text-white mt-2 mb-1',
  4: 'text-sm font-semibold text-white/90 mt-2 mb-1',
  5: 'text-sm font-semibold text-white/80 mt-2 mb-1',
  6: 'text-sm font-semibold text-white/70 mt-2 mb-1',
};

const HR_RE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/;
const FENCE_RE = /^```(\w*)/;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const UL_RE = /^\s*[-*+]\s+/;
const OL_RE = /^\s*\d+[.)]\s+/;
const QUOTE_RE = /^>\s?/;

function isBlockStart(line) {
  return (
    FENCE_RE.test(line) ||
    HR_RE.test(line) ||
    HEADING_RE.test(line) ||
    UL_RE.test(line) ||
    OL_RE.test(line) ||
    QUOTE_RE.test(line)
  );
}

function parseBlocks(md, rootKey) {
  const lines = String(md).split('\n');
  const blocks = [];
  let i = 0;
  let key = 0;
  const nk = () => `${rootKey}-b${key++}`;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    const fence = line.match(FENCE_RE);
    if (fence) {
      const codeLines = [];
      i++;
      while (i < lines.length && !FENCE_RE.test(lines[i]) && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      i++; // skip closing fence
      blocks.push(
        <pre key={nk()} className={CODE_BLOCK_CLASS}>
          <code className={CODE_TEXT_CLASS}>{codeLines.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    // Horizontal rule
    if (HR_RE.test(line)) {
      blocks.push(<hr key={nk()} className="my-3 border-white/10" />);
      i++;
      continue;
    }

    // Heading
    const heading = line.match(HEADING_RE);
    if (heading) {
      const level = heading[1].length;
      const Tag = `h${level}`;
      blocks.push(
        <Tag key={nk()} className={HEADING_CLASS[level]}>
          {renderInline(heading[2], nk())}
        </Tag>,
      );
      i++;
      continue;
    }

    // Blockquote
    if (QUOTE_RE.test(line)) {
      const quoteLines = [];
      while (i < lines.length && QUOTE_RE.test(lines[i])) {
        quoteLines.push(lines[i].replace(QUOTE_RE, ''));
        i++;
      }
      blocks.push(
        <blockquote
          key={nk()}
          className="my-2 border-l-2 border-cyan-400/40 pl-3 text-white/60 italic"
        >
          {renderInline(quoteLines.join(' '), nk())}
        </blockquote>,
      );
      continue;
    }

    // Unordered list
    if (UL_RE.test(line)) {
      const items = [];
      while (i < lines.length && UL_RE.test(lines[i])) {
        items.push(lines[i].replace(UL_RE, ''));
        i++;
      }
      blocks.push(
        <ul key={nk()} className="my-2 list-disc pl-5 space-y-1 text-white/80">
          {items.map((it, idx) => (
            <li key={idx}>{renderInline(it, `${rootKey}-ul${idx}`)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (OL_RE.test(line)) {
      const items = [];
      while (i < lines.length && OL_RE.test(lines[i])) {
        items.push(lines[i].replace(OL_RE, ''));
        i++;
      }
      blocks.push(
        <ol key={nk()} className="my-2 list-decimal pl-5 space-y-1 text-white/80">
          {items.map((it, idx) => (
            <li key={idx}>{renderInline(it, `${rootKey}-ol${idx}`)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Blank line
    if (line.trim() === '') {
      i++;
      continue;
    }

    // Paragraph: consecutive plain lines
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !isBlockStart(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    if (paraLines.length) {
      blocks.push(
        <p key={nk()} className="my-1.5 text-sm leading-relaxed text-white/80">
          {paraLines.map((pl, idx) => (
            <Fragment key={idx}>
              {idx > 0 && <br />}
              {renderInline(pl, `${rootKey}-p${idx}`)}
            </Fragment>
          ))}
        </p>,
      );
    }
  }

  return blocks;
}

export default function Markdown({ content }) {
  if (!content || !String(content).trim()) return null;
  return <div className="space-y-1">{parseBlocks(content, 'md')}</div>;
}