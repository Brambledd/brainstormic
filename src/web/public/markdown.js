/**
 * Lightweight Markdown renderer tailored for
 * multi-agent technical brainstorming (headings, fenced code blocks with copy,
 * inline code, lists, blockquotes, tables, bold/italic, @mention highlights).
 */
import { renderToString } from './vendor/katex/katex.min.js';

function escapeHtml(raw) {
  return String(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Plain prose needs a stronger signal than an explicit Markdown destination.
const fileName = /\.(?:[cm]?[jt]sx?|vue|svelte|html?|css|scss|less|jsonl?|json5|ya?ml|toml|xml|sql|graphql|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|bat|ps1|mdx?|markdown|txt|log|diff|patch|csv|tsv|pdf|docx?|xlsx?|pptx?|zip|tar|gz|7z|png|jpe?g|gif|webp|bmp|svg|avif|ico|mp[34]|wav|webm|lock|ini|conf)$/i;
const locationSuffix = /(?:#L(\d+)(?:C\d+)?(?:-L?(\d+))?|:(\d+)(?::\d+)?)$/i;

function fileButton(raw, label, { explicit = false, interactive = false } = {}) {
  const suffix = locationSuffix.exec(raw);
  const path = suffix ? raw.slice(0, suffix.index) : raw;
  if (!path || /^(?:[\\/]{2}|#)|[\x00-\x1f<>"|?*]/.test(path) ||
      (/^[a-z][\w+.-]*:/i.test(path) && !/^(?:file:\/\/\/|[a-z]:[\\/])/i.test(path))) return null;
  if (!explicit && (/^(?:\.\w+|node\.js)$/i.test(path) && path !== '.gitignore' ||
      /^(?:node|pnpm|npm|yarn|git|python3?|cat|cd|type|bash|sh|Get-Content)\s/i.test(path) ||
      /^(?:~|\$\w+)[\\/]/.test(path))) return null;
  if (!explicit && !fileName.test(path) && !/^(?:Dockerfile|Makefile|LICENSE|\.gitignore)$/i.test(path) &&
      !/[\\/][^\\/]+\.[a-z0-9]{1,12}$/i.test(path)) return null;
  const line = suffix?.[1] || suffix?.[3] || '';
  const end = suffix?.[2] || line;
  const safe = escapeHtml(path);
  if (interactive) {
    return `<button type="button" class="file-ref" data-file-ref="${safe}" data-interactive="true" title="在沙箱中预览 ${safe}" aria-haspopup="dialog" aria-controls="html-preview">${escapeHtml(label)}</button>`;
  }
  return `<button type="button" class="file-ref" data-file-ref="${safe}" data-line="${line}" data-end="${end}" title="在侧边栏打开 ${escapeHtml(raw)}" aria-controls="panel-files">${escapeHtml(label || raw)}</button>`;
}

function visualizationButton(payload) {
  let path;
  try { path = JSON.parse(payload)?.path; } catch { return null; }
  if (typeof path !== 'string' || !/\.html?$/i.test(path)) return null;
  const name = path.split(/[\\/]/).pop();
  return fileButton(path, `交互预览 · ${name}`, { explicit: true, interactive: true });
}

const delimiters = { '\\(': '\\)', '\\[': '\\]', '$$': '$$', '$': '$' };

function typeset(raw, open) {
  const tex = raw.slice(open.length, -open.length).trim();
  if (!tex || tex.length > 4096) return escapeHtml(raw);
  try {
    return renderToString(tex, {
      displayMode: open === '\\[' || open === '$$',
      throwOnError: true, trust: false, maxExpand: 500, maxSize: 10, strict: 'ignore',
    });
  } catch {
    return escapeHtml(raw);
  }
}

// Scan before splitting paragraphs and tables. Keep code, escaped delimiters,
// link destinations and preview metadata opaque to the math parser.
function extractMath(src, cache, markupBudget = Infinity) {
  const formulas = [];
  if (!/[$\\]/.test(src)) return { text: src, formulas };
  const token = /`+|!?\[[^[\]\n]*\]\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)|\uE200visualize\uE202[^\uE201\n]*\uE201|\\[\\$]|\$\$?|\\\(|\\\[/g;
  let cursor = 0;
  let text = '';
  let match;
  while ((match = token.exec(src))) {
    const open = match[0];
    if (open[0] === '`') {
      const end = src.indexOf(open, token.lastIndex);
      if (end < 0) break;
      token.lastIndex = end + open.length;
      continue;
    }
    const close = delimiters[open];
    if (!close) continue;
    const start = token.lastIndex;
    const inline = open === '$' || open === '\\(';
    if (open === '$' && /\s/.test(src[start])) continue;
    let end = start;
    for (; end < src.length; end++) {
      if (src.startsWith(close, end)) break;
      if (src[end] === '`' || (inline && src[end] === '\n') || src.startsWith(open, end)) break;
      if (src[end] === '\\' && src[end + 1] !== '\n') end++;
    }
    if (!src.startsWith(close, end)) continue;
    // Avoid pairing prices ($5 and $10), shell variables ($HOME/bin:$PATH)
    // or consuming the opener of a following display equation.
    if (open === '$' && (/\s/.test(src[end - 1]) || /[\w$]/.test(src[end + 1] ?? ''))) continue;
    token.lastIndex = end + close.length;
    const raw = src.slice(match.index, token.lastIndex);
    const html = cache?.get(raw) ?? typeset(raw, open);
    markupBudget -= html.length;
    if (markupBudget < 0) throw new RangeError('Excessive formula markup');
    if (cache && cache.size < 64) cache.set(raw, html);
    text += src.slice(cursor, match.index) + '\0MATH' + formulas.length + '\0';
    formulas.push(html);
    cursor = token.lastIndex;
  }
  return { text: text + src.slice(cursor), formulas };
}

// Live cards otherwise show plain text. Only insert markup for complete math.
export function renderLiveText(source, cache) {
  const { text, formulas } = extractMath(source.replace(/\0/g, ''), cache);
  return escapeHtml(text).replace(/\0MATH(\d+)\0/g, (_, i) => formulas[i]);
}

function documentLink(path, label, image) {
  const target = escapeHtml(path);
  const caption = escapeHtml(label || path);
  // Reading a document must not fetch resources or follow local paths.
  if (image) return `<span class="md-image-alt" title="${target}">图片 · ${caption}</span>`;
  if (/^https?:\/\/[^\s\x00-\x1f<>"\\]+$/i.test(path)) {
    return `<a href="${target}" target="_blank" rel="noopener noreferrer">${caption}</a>`;
  }
  return `<span title="${target}">${caption}</span>`;
}

function splitTableRow(row) {
  let trimmed = row.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !/(?:^|[^\\])(?:\\\\)*\\\|$/.test(trimmed)) {
    trimmed = trimmed.slice(0, -1);
  }
  const cells = [];
  let cur = '';
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (ch === '`') {
      let ticks = 1;
      while (trimmed[i + ticks] === '`') ticks += 1;
      const open = '`'.repeat(ticks);
      const end = trimmed.indexOf(open, i + ticks);
      if (end >= 0) {
        cur += trimmed.slice(i, end + ticks);
        i = end + ticks;
        continue;
      }
      cur += open;
      i += ticks;
      continue;
    }
    if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i += 2;
      continue;
    }
    if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    cur += ch;
    i += 1;
  }
  cells.push(cur.trim());
  return cells;
}

function renderInline(text, files, formulas, filePreview) {
  // Keep generated markup out of the emphasis and mention passes.
  const parts = [];
  const hold = html => `\u0000CODE${parts.push(html) - 1}\u0000`;
  let out = text.replace(/\0MATH(\d+)\0/g, (_, i) => hold(formulas[i]));
  out = out.replace(/!?\[([^[\]\n]*)\]\(([^()\n]*(?:\([^()\n]*\)[^()\n]*)*)\)|`([^`\n]+)`|\uE200visualize\uE202([^\uE201\n]*)\uE201/g,
    (match, label, target, code, visualization) => {
      if (visualization !== undefined) {
        const button = files && visualizationButton(visualization);
        return hold(button || escapeHtml(match));
      }
      if (code !== undefined) {
        const content = files && fileButton(code, code);
        return hold(`<code class="inline-code">${content || escapeHtml(code)}</code>`);
      }
      if (!files && !filePreview) return match;
      const path = target.trim().replace(/^<(.+)>$/, '$1');
      if (filePreview) return hold(documentLink(path, label, match.startsWith('!')));
      return hold(fileButton(path, label.replace(/^`(.+)`$/, '$1'), { explicit: true }) || escapeHtml(match));
    });
  // Allow strict attribute-free <br> / <br/> / <br /> line breaks (common in GFM tables)
  // while keeping code spans untouched and all other HTML escaped.
  out = out.replace(/<br\s*\/?>/gi, '\u0000BR\u0000');
  if (files) {
    out = out.replace(/(^|[\s\x00(（【「，。、：；"'*])([^\s\x00`<>"'()（）【】「」，。、：；！？*]+)/gu,
      (match, prefix, word) => {
        const raw = word.replace(/[.,;!?]+$/, '');
        const link = fileButton(raw, raw);
        return link ? prefix + hold(link) + word.slice(raw.length) : match;
      });
  }
  out = escapeHtml(out);

  // Bold, italic & strikethrough
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
  out = out.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');

  // Restore safe <br /> before mention highlighting so `line1<br>@handle` works.
  out = out.replace(/\u0000BR\u0000/g, '<br />');

  if (!filePreview) {
    // Highlight @handles in messages only.
    out = out.replace(/(^|[\s(>])(@[^\s,.:;!?()[\]{}<>，。！？、：；（）【】《》「」『』〈〉]+)/gu, '$1<span class="md-mention">$2</span>');
  }

  // Restore inline code
  out = out.replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => parts[Number(i)] ?? '');
  return out;
}

export function renderMarkdown(markdown, { files = false, filePreview = false } = {}) {
  if (!markdown) return '';
  const source = String(markdown).replace(/\r\n?/g, '\n').replace(/\0/g, '');
  // A short document can expand into megabytes of KaTeX before the DOM is built.
  const { text: src, formulas } = filePreview ? extractMath(source, new Map(), 2 * 1024 * 1024) : extractMath(source);
  const inline = text => renderInline(text, files && !filePreview, formulas, filePreview);
  const heading = filePreview ? /^(#{1,6})\s+(.+)$/ : /^(#{1,4})\s+(.+)$/;

  // 1. Pull out fenced code blocks
  const codeBlocks = [];
  const withPlaceholders = src.replace(/```[ \t]*([a-zA-Z0-9_+-]*)[ \t]*\n([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = codeBlocks.length;
    const label = (lang || 'CODE').toUpperCase();
    const diagram = !filePreview && (label === 'MERMAID' || label === 'MERMAI');
    const safeCode = escapeHtml(code.replace(/\n$/, ''));
    codeBlocks.push(
      `<div class="code-block"${diagram ? ' data-mermaid' : ''}><div class="code-head"><span>${escapeHtml(label)}</span><button class="code-copy" type="button" data-copy-code="${idx}">${filePreview ? '复制代码' : 'COPY'}</button></div><pre data-code-idx="${idx}"><code>${safeCode}</code></pre></div>`,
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
    const headingMatch = heading.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      html.push(`<h${level}>${inline(headingMatch[2])}</h${level}>`);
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
      const headers = splitTableRow(trimmed);
      const alignments = splitTableRow(lines[i + 1] ?? '').map((spec) => {
        if (/^:-+:$/.test(spec)) return ' style="text-align:center"';
        if (/^-+:$/.test(spec)) return ' style="text-align:right"';
        return '';
      });
      i += 2;
      const bodyRows = [];
      while (i < lines.length && (lines[i] ?? '').trim().includes('|')) {
        const cells = splitTableRow(lines[i] ?? '');
        while (cells.length < headers.length) cells.push('');
        bodyRows.push(cells);
        i += 1;
      }
      const thead = `<thead><tr>${headers.map((h, idx) => `<th${alignments[idx] ?? ''}>${inline(h)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${bodyRows
        .map((row) => `<tr>${row.map((c, idx) => `<td${alignments[idx] ?? ''}>${inline(c)}</td>`).join('')}</tr>`)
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
      html.push(`<blockquote>${quoteLines.map(inline).join('<br />')}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*+]\s+/.test((lines[i] ?? '').trim())) {
        const item = lines[i].trim().replace(/^[-*+]\s+/, '');
        const task = filePreview && /^\[([xX ])\]\s+(.*)/.exec(item);
        items.push(task
          ? `<li class="md-task"><label><input type="checkbox" disabled${task[1] === ' ' ? '' : ' checked'}> ${inline(task[2])}</label></li>`
          : `<li>${inline(item)}</li>`);
        i += 1;
      }
      html.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+[.)]\s+/.test((lines[i] ?? '').trim())) {
        items.push(`<li>${inline((lines[i] ?? '').trim().replace(/^\d+[.)]\s+/, ''))}</li>`);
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
        (heading.test(cur) || /^(?:[-*+]\s+|\d+[.)]\s+|>|(?:-{3,}|\*{3,})$|\u0000BLOCK\d+\u0000$)/.test(cur));
      if (isBlockBoundary) break;
      paraLines.push(inline(lines[i] ?? ''));
      i += 1;
    }
    if (paraLines.length > 0) {
      html.push(`<p>${paraLines.join('<br />')}</p>`);
    } else {
      // Defensive fallback guarantee so `i` strictly advances on any unforeseen edge case
      i += 1;
    }
  }

  const result = html.join('\n');
  if (filePreview) {
    // Count generated elements before inserting dense tables and lists into the reader.
    const tag = /<[a-z]/gi;
    let count = 0;
    while (tag.test(result)) {
      if (++count > 25_000) throw new RangeError('Excessive Markdown elements');
    }
  }
  return result;
}
