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

// Plain prose needs a stronger signal than an explicit Markdown destination.
const fileName = /\.(?:[cm]?[jt]sx?|vue|svelte|html?|css|scss|less|jsonl?|json5|ya?ml|toml|xml|sql|graphql|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|bat|ps1|mdx?|txt|log|diff|patch|csv|tsv|pdf|docx?|xlsx?|pptx?|zip|tar|gz|7z|png|jpe?g|gif|webp|bmp|svg|avif|ico|mp[34]|wav|webm|lock|ini|conf)$/i;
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

function renderInline(text, files) {
  // Keep generated markup out of the emphasis and mention passes.
  const parts = [];
  const hold = html => `\u0000CODE${parts.push(html) - 1}\u0000`;
  let out = text.replace(/\0/g, '').replace(/!?\[([^[\]\n]*)\]\(([^()\n]*(?:\([^()\n]*\)[^()\n]*)*)\)|`([^`\n]+)`|\uE200visualize\uE202([^\uE201\n]*)\uE201/g,
    (match, label, target, code, visualization) => {
      if (visualization !== undefined) {
        const button = files && visualizationButton(visualization);
        return hold(button || escapeHtml(match));
      }
      if (code !== undefined) {
        const content = files && fileButton(code, code);
        return hold(`<code class="inline-code">${content || escapeHtml(code)}</code>`);
      }
      if (!files) return match;
      const path = target.trim().replace(/^<(.+)>$/, '$1');
      return hold(fileButton(path, label.replace(/^`(.+)`$/, '$1'), { explicit: true }) || escapeHtml(match));
    });
  if (files) {
    out = out.replace(/(^|[\s(（【「，。、：；"'*])([^\s\x00`<>"'()（）【】「」，。、：；！？*]+)/gu,
      (match, prefix, word) => {
        const raw = word.replace(/[.,;!?]+$/, '');
        const link = fileButton(raw, raw);
        return link ? prefix + hold(link) + word.slice(raw.length) : match;
      });
  }
  out = escapeHtml(out);

  // Bold & italic
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');

  // Highlight @handles (ASCII & Unicode such as @全体 or @氖基米)
  out = out.replace(/(^|[\s(>])(@[^\s,.:;!?()[\]{}<>，。！？、：；（）【】《》「」『』〈〉]+)/gu, '$1<span class="md-mention">$2</span>');

  // Restore inline code
  out = out.replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => parts[Number(i)] ?? '');
  return out;
}

export function renderMarkdown(markdown, { files = false } = {}) {
  if (!markdown) return '';
  const inline = text => renderInline(text, files);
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
      const thead = `<thead><tr>${headers.map((h) => `<th>${inline(h)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${bodyRows
        .map((row) => `<tr>${row.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`)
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
        items.push(`<li>${inline((lines[i] ?? '').trim().replace(/^[-*+]\s+/, ''))}</li>`);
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
        /^(?:#{1,4}\s+\S|[-*+]\s+|\d+[.)]\s+|>|(?:-{3,}|\*{3,})$|\u0000BLOCK\d+\u0000$)/.test(cur);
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

  return html.join('\n');
}
