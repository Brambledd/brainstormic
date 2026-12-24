import { renderMarkdown } from '../markdown.js';
import { apiFetch, clipUtf16Safe, copyToClipboard, el, state, toast } from './state.js';
import { csvOrder, decodePreviewText, parseCsv } from './csv.js';

const byId = id => document.getElementById(id);
const entries = new Map();
let pending;
let previewRequest;
let objectUrl;
let selected;
let fileOrigin;

export function takeFileOrigin() {
  const origin = fileOrigin;
  fileOrigin = null;
  if (origin?.isConnected && !byId('panel-files').hidden && !byId('file-reader').hidden) return origin;
}

function displayPath(reference) {
  let path = reference.replace(/^file:\/\//i, '').replace(/\\/g, '/').replace(/^\/([a-z]:\/)/i, '$1');
  try { path = decodeURIComponent(path); } catch { /* the server reports invalid paths */ }
  const root = state.cwd.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
  const prefix = path.slice(0, root.length);
  if (prefix === root || (/^[a-z]:/i.test(root) && prefix.toLowerCase() === root.toLowerCase())) {
    path = path.slice(root.length);
  }
  return path.replace(/^\.\//, '');
}

export function registerFileReferences(card, messageId) {
  for (const link of card.querySelectorAll('[data-file-ref]')) {
    link.dataset.messageId = messageId;
    const path = displayPath(link.dataset.fileRef);
    if (entries.has(path)) continue;
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'file-entry';
    Object.assign(item.dataset, link.dataset);
    const name = document.createElement('strong');
    const dir = document.createElement('span');
    const slash = path.lastIndexOf('/');
    name.textContent = path.slice(slash + 1) || path;
    dir.textContent = path.slice(0, slash + 1) || '工作区根目录';
    item.append(name, dir);
    entries.set(path, item);
    byId('files-summary').textContent = entries.size + ' 个';
    const tabCount = byId('tab-files-count');
    if (tabCount) {
      tabCount.textContent = String(entries.size);
      tabCount.classList.toggle('hidden', entries.size === 0);
    }
    byId('file-list').prepend(item);
    byId('files-empty').hidden = true;
  }
}

function clearReader() {
  fileOrigin = null;
  pending?.abort();
  byId('file-render').hidden = true;
  byId('file-render').onclick = null;
  const revealBtn = byId('file-reveal');
  if (revealBtn) {
    revealBtn.hidden = true;
    revealBtn.disabled = false;
    revealBtn.onclick = null;
  }
  byId('file-view-tools').hidden = true;
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = null;
  byId('file-download').hidden = true;
  byId('file-download').removeAttribute('href');
  byId('file-content').replaceChildren();
  byId('file-path').textContent = '';
  byId('file-status').textContent = '';
  byId('file-reader').hidden = true;
  byId('reply-files').hidden = false;
}

export function resetFilePreview() {
  byId('html-preview').close();
  clearHtmlPreview();
  clearReader();
  entries.clear();
  byId('files-summary').textContent = '0 个';
  const tabCount = byId('tab-files-count');
  if (tabCount) {
    tabCount.textContent = '';
    tabCount.classList.add('hidden');
  }
  selected = null;
  byId('file-list').replaceChildren();
  byId('files-empty').hidden = false;
}

function showText(text, line, end) {
  const pre = document.createElement('pre');
  const status = byId('file-status');
  byId('file-content').append(pre);
  if (!line) {
    pre.textContent = text;
    return;
  }
  const lines = text.split(/\r\n?|\n/);
  if (line > lines.length) {
    status.textContent += ' · 指定行超出预览范围';
    pre.textContent = text;
    return;
  }
  end = Math.min(Math.max(line, end), lines.length);
  status.textContent += line === end ? ` · 第 ${line} 行` : ` · 第 ${line}–${end} 行`;
  const mark = document.createElement('mark');
  mark.textContent = lines.slice(line - 1, end).join('\n') || ' ';
  pre.append(lines.slice(0, line - 1).join('\n') + (line > 1 ? '\n' : ''), mark,
    end < lines.length ? '\n' + lines.slice(end).join('\n') : '');
  const content = byId('file-content');
  const reveal = () => {
    if (mark.isConnected) content.scrollTop = Math.max(0, mark.offsetTop - content.clientHeight / 3);
  };
  // Line wrapping changes until the inspector has reached its final width.
  const resizing = el.workspace.getAnimations().find(a => a.transitionProperty === 'grid-template-columns');
  if (resizing) resizing.finished.then(reveal, reveal);
  else reveal();
}

function showFileViews(text, { line, end, signal }, formatted, { csv = false, paginated = false, note = '' } = {}) {
  const content = byId('file-content');
  const status = byId('file-status');
  const details = status.textContent;
  const previewButton = byId('file-formatted');
  const sourceButton = byId('file-source');
  previewButton.textContent = csv ? '表格' : '预览';
  sourceButton.textContent = csv ? '原文' : '源码';
  let view;
  const positions = {};
  function switchView(mode) {
    if (mode === view) return;
    if (view) positions[view] = [content.scrollLeft, content.scrollTop];
    view = mode;
    const preview = mode === 'preview';
    previewButton.setAttribute('aria-pressed', preview);
    sourceButton.setAttribute('aria-pressed', !preview);
    byId('csv-pages').hidden = !preview || !paginated;
    byId('csv-range').hidden = !preview || !csv;
    status.textContent = details;
    content.scrollTo(0, 0);
    content.replaceChildren();
    if (preview) {
      status.textContent += note;
      content.append(formatted);
    } else {
      showText(text, line, end);
    }
    if (positions[mode]) content.scrollTo(...positions[mode]);
  }
  byId('file-view-tools').hidden = false;
  previewButton.addEventListener('click', () => switchView('preview'), { signal });
  sourceButton.addEventListener('click', () => switchView('source'), { signal });
  switchView(line ? 'source' : 'preview');
}

function showMarkdown(text, options) {
  const article = document.createElement('article');
  article.className = 'md-body file-markdown';
  article.setAttribute('aria-labelledby', 'file-path');
  try {
    // A document cannot grant access to other workspace files or interactive previews.
    article.innerHTML = renderMarkdown(text, { filePreview: true });
  } catch (error) {
    byId('file-status').textContent += error instanceof RangeError
      ? ' · 文档排版过于复杂，已显示源码' : ' · Markdown 无法渲染，已显示源码';
    showText(text, options.line, options.end);
    return;
  }
  article.addEventListener('click', event => {
    const button = event.target.closest('[data-copy-code]');
    if (!button) return;
    const code = button.closest('.code-block').querySelector('pre');
    void copyToClipboard(code.textContent, '代码已复制');
  });
  showFileViews(text, options, article);
}

function fillCsvCell(cell, value) {
  if (value.length <= 320 && value.split(/\r\n?|\n/, 7).length <= 6) {
    cell.textContent = value;
    return;
  }
  // A single multiline cell should not push the rest of the sheet out of reach.
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = clipUtf16Safe(value.trim(), 80).replace(/\s+/g, ' ') + '…';
  summary.title = '展开或收起单元格全文';
  const full = document.createElement('div');
  full.tabIndex = 0;
  full.textContent = value;
  details.append(summary, full);
  cell.append(details);
}

function showCsv(text, options) {
  const { tsv, truncated, line, end, signal } = options;
  const status = byId('file-status');
  const { header, rows, width, limits, error } = parseCsv(text, { tsv, truncated });
  if (error) {
    status.textContent += ' · ' + error;
    showText(text, line, end);
    return;
  }

  const content = byId('file-content');
  const range = byId('csv-range');
  const prev = byId('csv-prev');
  const next = byId('csv-next');
  const table = document.createElement('table');
  table.className = 'csv-grid';
  table.setAttribute('aria-labelledby', 'file-path');
  const headings = table.createTHead().insertRow();
  const body = table.createTBody();
  // Keep wide sheets within a bounded number of live cells, even on mobile.
  const pageSize = Math.min(100, Math.floor(4000 / width));
  let offset = 0;
  let column = -1;
  let direction = 0;
  let order = csvOrder(rows, column, direction);

  function showPage(start) {
    offset = start;
    const stop = Math.min(start + pageSize, rows.length);
    const count = rows.length > pageSize ? `${start + 1}–${stop} / ${rows.length}` : rows.length;
    range.textContent = `${count} 行 · ${width} 列`;
    prev.disabled = !start;
    next.disabled = stop === rows.length;
    body.replaceChildren();
    for (let i = start; i < stop; i++) {
      const index = order[i];
      const tr = body.insertRow();
      const number = document.createElement('th');
      number.scope = 'row';
      number.textContent = index + 1;
      tr.append(number);
      for (let col = 0; col < width; col++) {
        fillCsvCell(tr.insertCell(), rows[index][col] ?? '');
      }
    }
    content.scrollTop = 0;
  }

  const corner = document.createElement('th');
  corner.textContent = '#';
  corner.title = '原始数据序号';
  headings.append(corner);
  for (let col = 0; col < width; col++) {
    const th = document.createElement('th');
    th.scope = 'col';
    const button = document.createElement('button');
    button.type = 'button';
    const label = document.createElement('span');
    label.textContent = header[col]?.trim() || `列 ${col + 1}`;
    button.title = label.textContent + ' · 点击依次升序、降序、恢复原序';
    button.append(label);
    button.addEventListener('click', () => {
      headings.querySelector('[aria-sort]')?.removeAttribute('aria-sort');
      direction = column !== col || !direction ? 1 : direction === 1 ? -1 : 0;
      column = col;
      if (direction) th.setAttribute('aria-sort', direction === 1 ? 'ascending' : 'descending');
      order = csvOrder(rows, column, direction);
      showPage(0);
    });
    th.append(button);
    headings.append(th);
  }

  prev.addEventListener('click', () => showPage(offset - pageSize), { signal });
  next.addEventListener('click', () => showPage(offset + pageSize), { signal });
  showPage(0);
  let note = truncated ? ' 内的完整记录' : '';
  if (limits.length) note += ' · 表格仅显示' + limits.join('、');
  showFileViews(text, options, table, { csv: true, paginated: rows.length > pageSize, note });
}

function readFile({ messageId, fileRef }, signal) {
  return apiFetch('/api/files/preview', {
    method: 'POST', signal, body: JSON.stringify({ messageId, reference: fileRef }),
  });
}

function previewError(error) {
  return error.status === 405
    ? '当前服务尚未支持文件预览，请在任务结束后重启 Web 服务。' : error.message;
}

function clearHtmlPreview() {
  previewRequest?.abort();
  byId('html-preview-body').replaceChildren();
  byId('html-preview-path').textContent = '';
}

async function openHtmlPreview(ref, blob) {
  clearHtmlPreview();
  previewRequest = new AbortController();
  const { signal } = previewRequest;
  const path = displayPath(ref.fileRef);
  const body = byId('html-preview-body');
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  status.textContent = '正在读取…';
  body.append(status);
  byId('html-preview-path').textContent = path;
  byId('html-preview').showModal();
  try {
    const file = blob ?? await readFile(ref, signal);
    const html = await file.text();
    if (signal.aborted) return;
    if (!html.trim() || html.includes('\0')) {
      status.textContent = '无法预览空文件或二进制文件。';
      return;
    }
    // An opaque origin keeps inline prototype scripts separate from the room.
    // Install the policy before any markup from the workspace is parsed.
    const frame = document.createElement('iframe');
    frame.title = path;
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'">
      <meta name="referrer" content="no-referrer">
      <script>
        window.addEventListener('keydown', event => {
          if (event.key === 'Escape' && !event.isComposing && !event.defaultPrevented) {
            parent.postMessage('close-html-preview', '*');
          }
        });
      </script>${html}`;
    // Keyboard events inside the sandbox do not bubble to the native dialog.
    window.addEventListener('message', event => {
      if (event.source === frame.contentWindow && event.data === 'close-html-preview') {
        byId('html-preview').close();
      }
    }, { signal });
    body.replaceChildren(frame);
  } catch (error) {
    if (!signal.aborted) status.textContent = previewError(error);
  }
}

function bindRevealButton(snapshotRef) {
  const revealBtn = byId('file-reveal');
  if (!revealBtn || !state.workspacesEnabled) return;
  revealBtn.hidden = false;
  revealBtn.disabled = false;
  revealBtn.onclick = async () => {
    revealBtn.disabled = true;
    try {
      await apiFetch('/api/files/reveal', {
        method: 'POST',
        body: JSON.stringify({ messageId: snapshotRef.messageId, reference: snapshotRef.fileRef }),
      });
      toast('已在系统文件管理器中打开');
    } catch (err) {
      toast(
        err.status === 405
          ? '当前服务尚未支持在目录中打开，请重启 Web 服务后重试。'
          : (err.message || '无法在目录中打开'),
        'error',
      );
    } finally {
      if (revealBtn.isConnected) revealBtn.disabled = false;
    }
  };
}

async function preview(ref) {
  const snapshotRef = {
    messageId: ref.messageId,
    fileRef: ref.fileRef,
    line: ref.line,
    end: ref.end,
  };
  const { fileRef, line, end } = snapshotRef;
  clearReader();
  pending = new AbortController();
  const { signal } = pending;
  const path = displayPath(fileRef);
  selected = entries.get(path);
  byId('reply-files').hidden = true;
  byId('file-reader').hidden = false;
  byId('file-path').textContent = path;
  const status = byId('file-status');
  status.textContent = '正在读取…';
  const content = byId('file-content');
  content.scrollTop = 0;
  content.scrollLeft = 0;
  try {
    const blob = await readFile(snapshotRef, signal);
    if (signal.aborted) return;
    bindRevealButton(snapshotRef);
    const download = byId('file-download');
    objectUrl = URL.createObjectURL(blob);
    download.href = objectUrl;
    download.download = path.split('/').pop();
    download.hidden = false;
    status.textContent = blob.size
      ? `${blob.size.toLocaleString()} 字节 · ${state.worktree ? `工作树 ${state.worktree.branch}` : '当前工作区'}`
      : '空文件';
    if (!blob.size) return;
    if (/\.(png|jpe?g|webp|gif|bmp|ico|avif)$/i.test(path)) {
      const img = document.createElement('img');
      img.alt = path;
      img.onerror = () => {
        if (!signal.aborted) status.textContent = '图片无法解码，可以下载查看。';
      };
      img.src = objectUrl;
      content.append(img);
      return;
    }
    const limit = 512 * 1024;
    const bytes = await blob.slice(0, limit).arrayBuffer();
    if (signal.aborted) return;
    const csv = /\.[ct]sv$/i.test(path);
    const truncated = blob.size > limit;
    const decoded = decodePreviewText(bytes, { csv, truncated });
    if (!decoded) {
      status.textContent += ' · 此格式请下载查看';
      return;
    }
    const { text, encoding } = decoded;
    if (csv) status.textContent += ' · ' + encoding;
    if (truncated) status.textContent += ' · 仅显示前 512 KiB';
    const options = { line: Number(line), end: Number(end), signal };
    if (/\.(?:mdx?|markdown)$/i.test(path)) {
      showMarkdown(text, options);
      return;
    }
    if (csv) {
      showCsv(text, { ...options, tsv: /\.tsv$/i.test(path), truncated });
      return;
    }
    if (/\.html?$/i.test(path)) {
      const render = byId('file-render');
      render.hidden = false;
      render.onclick = () => openHtmlPreview(ref, blob);
    }
    showText(text, Number(line), Number(end));
  } catch (error) {
    if (signal.aborted) return;
    status.textContent = previewError(error);
    if (error.status === 413) {
      // File exists locally but exceeds 8 MiB preview limit: still let user open its folder directly.
      bindRevealButton(snapshotRef);
    }
    if (error.status === 404) {
      const matches = [...entries].filter(([other]) => other.endsWith('/' + path));
      if (matches.length) status.textContent += ' 本次讨论还提到以下同名文件。';
      for (const [, item] of matches) content.append(item.cloneNode(true));
    }
  }
}

export function bindFilePreview(openPanel) {
  const dialog = byId('html-preview');
  byId('html-preview-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    if (!dialog.open) clearHtmlPreview();
  });
  dialog.addEventListener('keydown', event => {
    if (event.key === 'Escape') event.stopPropagation();
  });
  el.timeline.addEventListener('click', event => {
    const link = event.target.closest('[data-file-ref]');
    if (!link || !state.sessionId) return;
    if (link.dataset.interactive) {
      void openHtmlPreview(link.dataset);
      return;
    }
    openPanel();
    void preview(link.dataset);
    fileOrigin = link;
    byId('file-back').focus({ preventScroll: true });
  });
  byId('panel-files').addEventListener('click', event => {
    const item = event.target.closest('[data-file-ref]');
    if (!item) return;
    void preview(item.dataset);
    byId('file-back').focus();
  });
  byId('file-back').addEventListener('click', () => {
    clearReader();
    selected?.focus();
  });
}
