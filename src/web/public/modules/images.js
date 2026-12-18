import { prepareImageFile } from '../image-file.js';
import { el, scopeKey, state, toast, viewParams } from './state.js';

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
  if (message.role !== 'user' || !Array.isArray(message.images) || !message.images.length) return;
  const strip = document.createElement('div');
  strip.className = 'image-strip';
  const params = viewParams();
  message.images.slice(0, 4).forEach((_, i) => {
    strip.append(thumbnail('/api/images/' + encodeURIComponent(message.id) + '/' + i + '?' + params, '附图 ' + (i + 1)));
  });
  card.querySelector('.md-body').after(strip);
}

export let draftImages = [];
let nextId = 0;
let changed;

export function setImages(items = []) {
  preview?.close();
  draftImages = items;
  renderDraft();
}

function renderDraft() {
  const strip = document.getElementById('draft-images');
  strip.replaceChildren();
  for (const item of draftImages) {
    const tile = document.createElement('div');
    if (item.src) tile.append(thumbnail(item.src, item.name));
    else {
      tile.textContent = item.error ? '读取失败' : '读取中';
      tile.title = item.error || item.name;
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
  changed?.();
}

async function loadImage(file, item) {
  try {
    const image = await prepareImageFile(file);
    if (!image) {
      item.error = '文件不完整或格式不支持，请选择 PNG、JPEG 或 WebP 图片。';
      return;
    }
    const src = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = reader.onabort = reject;
      reader.onload = () => resolve(reader.result);
      reader.readAsDataURL(image);
    });
    const img = new Image();
    img.src = src;
    await img.decode();
    item.src = src;
  } catch {
    item.error = '无法读取或解码图片，请移除后重新选择。';
  } finally {
    // A late decode may belong to another room or a removed thumbnail.
    if (draftImages.includes(item)) {
      if (item.error) toast(item.name + '：' + item.error, 'error');
      renderDraft();
    }
  }
}

function addFiles(files) {
  if (!files.length) return;
  if (state.composerMode !== 'free') return toast('请切回普通消息后添加图片。');
  if (draftImages.length + files.length > 4) return toast('一条消息最多添加 4 张图片。', 'error');
  if (files.some(file => file.size > 5 * 1024 * 1024) ||
      [...draftImages, ...files].reduce((n, file) => n + file.size, 0) > 8 * 1024 * 1024) {
    return toast('每张图片最大 5 MB，合计最大 8 MB。', 'error');
  }
  for (const file of files) {
    const item = { id: ++nextId, name: file.name, size: file.size };
    draftImages.push(item);
    void loadImage(file, item);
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
    else toast('讨论室已切换，未添加图片。');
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
