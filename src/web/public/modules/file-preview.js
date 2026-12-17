import { apiFetch, el, state } from './state.js';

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
    byId('file-list').prepend(item);
    byId('files-empty').hidden = true;
  }
}

function clearReader() {
  fileOrigin = null;
  pending?.abort();
  byId('file-render').hidden = true;
  byId('file-render').onclick = null;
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
  const lines = text.split(/\r?\n/);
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
  content.scrollTop = Math.max(0, mark.offsetTop - content.clientHeight / 3);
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

async function preview(ref) {
  const { fileRef, line, end } = ref;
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
  try {
    const blob = await readFile(ref, signal);
    if (signal.aborted) return;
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
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: blob.size > limit });
    } catch { /* non-UTF-8 files are download only */ }
    if (!text || text.includes('\0')) {
      status.textContent += ' · 此格式请下载查看';
      return;
    }
    if (/\.html?$/i.test(path)) {
      const render = byId('file-render');
      render.hidden = false;
      render.onclick = () => openHtmlPreview(ref, blob);
    }
    if (blob.size > limit) status.textContent += ' · 仅显示前 512 KiB';
    showText(text, Number(line), Number(end));
  } catch (error) {
    if (signal.aborted) return;
    status.textContent = previewError(error);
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
