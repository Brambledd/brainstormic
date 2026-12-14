/**
 * Lightweight, zero-dependency, XSS-safe Markdown renderer tailored for
 * multi-agent technical brainstorming (headings, fenced code blocks with copy,
 * inline code, lists, blockquotes, tables, bold/italic, @mention highlights).
 */

function escapeHtml(raw) {
  return String(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderInline(text) {
  let out = escapeHtml(text);

  // Extract inline code first so formatting inside backticks isn't touched
  const inlineCodes = [];
  out = out.replace(/`([^`\n]+)`/g, (_m, code) => {
    const idx = inlineCodes.length;
    inlineCodes.push(`<code class="inline-code">${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Bold & italic
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');

  // Highlight @handles (ASCII & Unicode such as @全体 or @氖基米)
  out = out.replace(/(^|[\s(>])(@[^\s,.:;!?()[\]{}<>，。！？、：；（）【】《》「」『』〈〉]+)/gu, '$1<span class="md-mention">$2</span>');

  // Restore inline code
  out = out.replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => inlineCodes[Number(i)] ?? '');
  return out;
}

export function renderMarkdown(markdown) {
  if (!markdown) return '';
  const src = String(markdown).replace(/\r\n/g, '\n');

  // 1. Pull out fenced code blocks
  const codeBlocks = [];
  const withPlaceholders = src.replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = codeBlocks.length;
    const label = (lang || 'CODE').toUpperCase();
    const safeCode = escapeHtml(code.replace(/\n$/, ''));
    codeBlocks.push(
      `<div class="code-block"><div class="code-head"><span>${escapeHtml(label)}</span><button class="code-copy" type="button" data-copy-code="${idx}">COPY</button></div><pre data-code-idx="${idx}"><code>${safeCode}</code></pre></div>`,
    );
    return `\n\u0000BLOCK${idx}\u0000\n`;
  });

  const lines = withPlaceholders.split('\n');
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Code block placeholder
    const blockMatch = /^\u0000BLOCK(\d+)\u0000$/.exec(trimmed);
    if (blockMatch) {
      html.push(codeBlocks[Number(blockMatch[1])] ?? '');
      i += 1;
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      html.push(`<h${level}>${renderInline(headingMatch[2])}</h${level}>`);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      html.push('<hr style="border:none;border-top:1px solid var(--border-dim);margin:10px 0" />');
      i += 1;
      continue;
    }

    // Markdown table
    if (trimmed.includes('|') && i + 1 < lines.length && /^\|?[\s:-]+\|[\s|:-]+$/.test((lines[i + 1] ?? '').trim())) {
      const parseRow = (r) =>
        r
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());
      const headers = parseRow(trimmed);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && (lines[i] ?? '').trim().includes('|')) {
        bodyRows.push(parseRow(lines[i] ?? ''));
        i += 1;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInline(h)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${bodyRows
        .map((row) => `<tr>${row.map((c) => `<td>${renderInline(c)}</td>`).join('')}</tr>`)
        .join('')}</tbody>`;
      html.push(`<div class="md-table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines = [];
      while (i < lines.length && (lines[i] ?? '').trim().startsWith('>')) {
        quoteLines.push((lines[i] ?? '').trim().replace(/^>\s?/, ''));
        i += 1;
      }
      html.push(`<blockquote>${quoteLines.map((l) => renderInline(l)).join('<br />')}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*+]\s+/.test((lines[i] ?? '').trim())) {
        items.push(`<li>${renderInline((lines[i] ?? '').trim().replace(/^[-*+]\s+/, ''))}</li>`);
        i += 1;
      }
      html.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+[.)]\s+/.test((lines[i] ?? '').trim())) {
        items.push(`<li>${renderInline((lines[i] ?? '').trim().replace(/^\d+[.)]\s+/, ''))}</li>`);
        i += 1;
      }
      html.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // Paragraph (coalesce consecutive plain lines; ensure at least 1 line is consumed)
    const paraLines = [];
    while (i < lines.length) {
      const cur = (lines[i] ?? '').trim();
      if (!cur) break;
      const isBlockBoundary =
        paraLines.length > 0 &&
        /^(?:#{1,4}\s+\S|[-*+]\s+|\d+[.)]\s+|>|(?:-{3,}|\*{3,})$|\u0000BLOCK\d+\u0000$)/.test(cur);
      if (isBlockBoundary) break;
      paraLines.push(renderInline(lines[i] ?? ''));
      i += 1;
    }
    if (paraLines.length > 0) {
      html.push(`<p>${paraLines.join('<br />')}</p>`);
    } else {
      // Defensive fallback guarantee so `i` strictly advances on any unforeseen edge case
      i += 1;
    }
  }

  return html.join('\n');
}
