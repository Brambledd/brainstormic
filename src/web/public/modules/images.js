import { prepareImageFile } from '../image-file.js';
import { el, scopeKey, state, toast, viewParams } from './state.js';

const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENTS = 6;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;

let preview;
function showImage(src, label) {
  preview?.close();
  const dialog = document.createElement('dialog');
  preview = dialog;
  dialog.className = 'image-viewer';
  dialog.setAttribute('aria-label', label);
  const img = new Image();
  img.alt = label;
  img.src = src;
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = '×';
  close.setAttribute('aria-label', '关闭图片');
  dialog.append(img, close);
  dialog.onclick = () => dialog.close();
  dialog.onclose = () => {
    dialog.remove();
    if (preview === dialog) preview = null;
  };
  document.body.append(dialog);
  dialog.showModal();
}

function formatFileSize(size) {
  if (!Number.isFinite(size) || size < 1024) return `${Math.max(0, Math.round(size || 0))} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(2)} MB`;
}

function fileExtLabel(name) {
  const clean = String(name || '');
  const dot = clean.lastIndexOf('.');
  if (dot <= 0 || dot === clean.length - 1) return 'FILE';
  return clean.slice(dot + 1, dot + 6).toUpperCase();
}

function thumbnail(src, label) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'image-thumbnail';
  button.title = '放大查看 ' + label;
  const img = new Image();
  img.alt = label;
  img.loading = 'lazy';
  img.onerror = () => {
    button.disabled = true;
    button.textContent = '图片不可用';
  };
  img.src = src;
  button.append(img);
  button.onclick = () => showImage(src, label);
  return button;
}

export function renderMessageImages(card, message) {
  if (message.role !== 'user' && message.phase !== 'verify:report') return;
  const anchor = card.querySelector('.md-body, .verify-summary, .verification-proof');
  if (!anchor) return;
  const params = viewParams();
  let insertAfter = anchor;

  if (Array.isArray(message.images) && message.images.length) {
    const strip = document.createElement('div');
    strip.className = 'image-strip';
    message.images.slice(0, MAX_IMAGES).forEach((_, i) => {
      strip.append(thumbnail('/api/images/' + encodeURIComponent(message.id) + '/' + i + '?' + params, '附图 ' + (i + 1)));
    });
    insertAfter.after(strip);
    insertAfter = strip;
  }

  if (Array.isArray(message.attachments) && message.attachments.length) {
    const strip = document.createElement('div');
    strip.className = 'file-attach-strip';
    message.attachments.slice(0, MAX_ATTACHMENTS).forEach((file, i) => {
      const link = document.createElement('a');
      link.className = 'file-attach-chip';
      link.href = '/api/attachments/' + encodeURIComponent(message.id) + '/' + i + '?' + params;
      link.download = file.name || 'attachment';
      link.title = `下载 ${file.name} (${formatFileSize(file.size)})`;

      const badge = document.createElement('span');
      badge.className = 'file-ext-badge';
      badge.textContent = fileExtLabel(file.name);

      const meta = document.createElement('span');
      meta.className = 'file-chip-meta';
      const nameEl = document.createElement('span');
      nameEl.className = 'file-chip-name';
      nameEl.textContent = file.name || '未命名文件';
      const sizeEl = document.createElement('span');
      sizeEl.className = 'file-chip-size';
      sizeEl.textContent = formatFileSize(file.size);
      meta.append(nameEl, sizeEl);

      link.append(badge, meta);
      strip.append(link);
    });
    insertAfter.after(strip);
  }
}

export let draftImages = [];
let nextId = 0;
let changed;

export function setImages(items = []) {
  preview?.close();
  draftImages = items;
  renderDraft();
}

function updateAttachButtonBadge() {
  const btn = document.getElementById('attach-image');
  const badge = document.getElementById('attach-count');
  if (!btn || !badge) return;
  const count = draftImages.length;
  btn.classList.toggle('has-files', count > 0);
  badge.classList.toggle('hidden', count === 0);
  badge.textContent = count > 0 ? String(count) : '';
}

function renderDraft() {
  const strip = document.getElementById('draft-images');
  strip.replaceChildren();
  for (const item of draftImages) {
    const tile = document.createElement('div');
    const isImage = item.kind === 'image';
    if (isImage) {
      tile.className = 'draft-image-tile';
      if (item.src) tile.append(thumbnail(item.src, item.name));
      else {
        tile.textContent = item.error ? '读取失败' : '读取中';
        tile.title = item.error || item.name;
      }
    } else {
      tile.className = 'draft-file-chip' + (item.error ? ' is-error' : '');
      tile.title = item.error ? `${item.name}：${item.error}` : `${item.name} (${formatFileSize(item.size)})`;
      const badge = document.createElement('span');
      badge.className = 'file-ext-badge';
      badge.textContent = fileExtLabel(item.name);
      const meta = document.createElement('span');
      meta.className = 'file-chip-meta';
      const nameEl = document.createElement('span');
      nameEl.className = 'file-chip-name';
      nameEl.textContent = item.name;
      const sizeEl = document.createElement('span');
      sizeEl.className = 'file-chip-size';
      sizeEl.textContent = item.error ? '读取失败' : item.ready ? formatFileSize(item.size) : '读取中...';
      meta.append(nameEl, sizeEl);
      tile.append(badge, meta);
    }

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = '移除 ' + item.name;
    remove.setAttribute('aria-label', remove.title);
    remove.onclick = () => {
      draftImages = draftImages.filter(image => image !== item);
      renderDraft();
      el.msgInput.focus();
    };
    tile.append(remove);
    strip.append(tile);
  }
  updateAttachButtonBadge();
  changed?.();
}

function readAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reader.onabort = reject;
    reader.onload = () => resolve(String(reader.result || ''));
    reader.readAsDataURL(blob);
  });
}

async function loadAttachment(file, item) {
  try {
    // Check if it is a valid raster image (PNG/JPEG/WebP) within multimodal image bounds.
    const existingImages = draftImages.filter(d => d !== item && d.kind === 'image');
    const existingImgBytes = existingImages.reduce((n, d) => n + d.size, 0);
    const canBeImage =
      file.size <= MAX_IMAGE_BYTES &&
      existingImages.length < MAX_IMAGES &&
      existingImgBytes + file.size <= MAX_IMAGE_TOTAL_BYTES;

    const prepared = canBeImage ? await prepareImageFile(file) : null;
    if (prepared) {
      const src = await readAsDataUrl(prepared);
      const img = new Image();
      img.src = src;
      await img.decode();
      item.kind = 'image';
      item.mime = prepared.type;
      item.src = src;
      item.ready = true;
      return;
    }

    // Otherwise treat as a universal file attachment
    const dataUrl = await readAsDataUrl(file);
    item.kind = 'file';
    item.mime = file.type || 'application/octet-stream';
    item.data = dataUrl;
    item.ready = true;
  } catch {
    item.error = '无法读取文件，请移除后重试。';
  } finally {
    // A late read may belong to another room or a removed item.
    if (draftImages.includes(item)) {
      if (item.error) toast(item.name + '：' + item.error, 'error');
      renderDraft();
    }
  }
}

function addFiles(files) {
  if (!files.length) return;
  if (state.composerMode !== 'free') return toast('请切回普通消息后添加附件。');
  if (draftImages.length + files.length > MAX_ATTACHMENTS) {
    return toast(`一条消息最多添加 ${MAX_ATTACHMENTS} 个文件或图片。`, 'error');
  }
  if (files.some(file => file.size > MAX_ATTACHMENT_BYTES) ||
      [...draftImages, ...files].reduce((n, file) => n + file.size, 0) > MAX_TOTAL_BYTES) {
    return toast('单个文件最大 10 MB，单条消息合计最大 20 MB。', 'error');
  }
  for (const file of files) {
    const initialKind = /^image\/(png|jpeg|webp)$/i.test(file.type) ? 'image' : 'file';
    const item = {
      id: ++nextId,
      kind: initialKind,
      name: file.name || '未命名文件',
      size: file.size,
      mime: file.type || 'application/octet-stream',
      ready: false,
    };
    draftImages.push(item);
    void loadAttachment(file, item);
  }
  renderDraft();
  el.msgInput.focus();
}

export function bindImages(onChange) {
  changed = onChange;
  const picker = document.getElementById('image-picker');
  let owner;
  document.getElementById('attach-image').onclick = () => {
    owner = scopeKey();
    picker.click();
  };
  picker.oncancel = () => { owner = undefined; };
  picker.onchange = () => {
    if (owner === undefined || scopeKey() === owner) addFiles([...picker.files]);
    else toast('讨论室已切换，未添加附件。');
    owner = undefined;
    picker.value = '';
  };
  el.msgInput.addEventListener('paste', e => {
    if (!e.clipboardData?.files.length) return;
    e.preventDefault();
    addFiles([...e.clipboardData.files]);
  });
  const shell = document.getElementById('composer-shell');
  shell.addEventListener('dragover', e => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    shell.classList.add('image-drop');
  });
  shell.addEventListener('dragleave', e => {
    if (!shell.contains(e.relatedTarget)) shell.classList.remove('image-drop');
  });
  shell.addEventListener('drop', e => {
    shell.classList.remove('image-drop');
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    addFiles([...e.dataTransfer.files]);
  });
}
