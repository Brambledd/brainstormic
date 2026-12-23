import { el, getRoomAgents, scopeKey, state, toast } from './state.js';
import { appendPinnedBrief, prepareDirectedQuote, quoteInRoom, setComposerMode, setComposerQuote } from './composer.js';
import { availableRooms, mailTargets, openMail } from './room-mail.js';
import { editEntry, quickSaveMemory } from './memory.js';

const picker = document.getElementById('pass-picker');
const filter = picker.querySelector('input');
const list = picker.querySelector('.pass-list');
let drag;
let picking;
let suppressed;

function roomDestinations(quote) {
  if (state.strictBlind || state.removedWorkspace || !state.executionAvailable || state.workspaceAvailability !== 'ready') return [];
  const rooms = [];
  function add(workspaceId, targets, prefix = '') {
    for (const room of targets) {
      const key = 'room:' + scopeKey(workspaceId, room.id);
      const label = (quote ? '引用到 · ' : '跨室 · ') + prefix + room.label;
      rooms.push({ key, room, workspaceId, label });
    }
  }
  add(state.workspaceId, mailTargets());
  if (quote && state.workspacesEnabled) {
    for (const ws of state.workspaces) {
      if (ws.id === state.workspaceId || ws.availability !== 'ready') continue;
      const sessions = state.sessionsByWorkspace.get(ws.id)?.sessions;
      if (sessions) add(ws.id, availableRooms(sessions), (ws.displayPath || ws.name) + ' · ');
    }
  }
  return rooms;
}

function canSaveAsMemory(source) {
  const msg = source?.msg;
  if (!msg || state.strictBlind || state.removedWorkspace || !state.executionAvailable || state.workspaceAvailability !== 'ready') {
    return false;
  }
  if (!['user', 'agent'].includes(msg.role)) return false;
  if (msg.meta?.status || msg.meta?.quote?.origin || msg.meta?.compactionOutput || msg.phase === 'roundtable:aside') {
    return false;
  }
  return Boolean((source.selected || msg.content || '').trim());
}

function canPinToBrief(source) {
  if (state.strictBlind || state.removedWorkspace || !state.executionAvailable || state.workspaceAvailability !== 'ready') {
    return false;
  }
  return Boolean((source?.selected || source?.msg?.content || '').trim());
}

function bucketDestinations(source) {
  const buckets = [];
  if (canPinToBrief(source)) {
    buckets.push({ key: 'bucket:brief', label: '钉入背景', bucket: 'brief' });
  }
  if (canSaveAsMemory(source)) {
    buckets.push({ key: 'bucket:memory', label: '收进记忆', bucket: 'memory' });
  }
  return buckets;
}

function destinations(source) {
  const rooms = roomDestinations(source.quote);
  const buckets = bucketDestinations(source);
  if (!source.quote || source.msg.role === 'user') return rooms.concat(buckets);
  const items = [{ label: '引用到输入框', key: 'quote' }];
  const memory = document.getElementById('memory-textarea');
  if (memory.getClientRects().length && !memory.disabled && !memory.readOnly) {
    items.push({ label: '插入项目记忆草稿', key: 'memory', memory });
  }
  if (state.strictBlind) return items.filter(i => i.memory);
  for (const agent of getRoomAgents()) {
    const turn = state.activeTurns.get(agent.id);
    if (turn && !turn.turnId) continue;
    items.push({ label: (turn ? '本轮递纸条 · ' : '定向追问 · ') + agent.name + ' · @' + agent.id,
      key: 'agent:' + agent.id, agent, turnId: turn?.turnId });
  }
  return items.concat(rooms, buckets);
}

function deliver(source, item) {
  if (!source.valid() || !item) return;
  const current = destinations(source).find(i => i.key === item.key);
  if (!current || current.turnId !== item.turnId) return toast('接收对象已变化，请重新选择');
  const { msg, selected, quote } = source;
  if (item.bucket === 'brief') {
    void appendPinnedBrief(selected || msg.content);
    return;
  }
  if (item.bucket === 'memory') {
    void quickSaveMemory(msg, selected);
    return;
  }
  if (item.room) {
    if (quote && !item.mail) return quoteInRoom(quote, item.workspaceId, item.room.id);
    return openMail({ to: item.room.id, original: msg, text: selected || msg.content });
  }
  if (item.memory) {
    const field = item.memory;
    const content = (selected || msg.content).replace(/^/gm, '> ');
    field.setRangeText('\n> ' + msg.senderName + ' #' + msg.seq + '\n' + content + '\n',
      field.selectionEnd, field.selectionEnd, 'end');
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.focus();
  } else if (item.agent) prepareDirectedQuote(quote, item.agent, item.turnId);
  else if (setComposerQuote(quote)) setComposerMode('free');
}

function renderPicker() {
  list.replaceChildren();
  const source = picking;
  const items = destinations(source).filter(i => !i.bucket);
  if (source.quote) {
    for (const item of items.filter(i => i.room && i.workspaceId === state.workspaceId)) {
      items.push({ ...item, mail: true, label: '信箱转发 · ' + item.room.label });
    }
  }
  for (const item of items) {
    if (!item.label.toLowerCase().includes(filter.value.trim().toLowerCase())) continue;
    const button = document.createElement('button');
    button.textContent = item.label;
    button.onclick = () => {
      picker.close();
      deliver(source, item);
    };
    list.append(button);
  }
  const q = filter.value.trim();
  if (canPinToBrief(source) && '钉入当前讨论背景'.includes(q)) {
    const pin = document.createElement('button');
    pin.textContent = '钉入当前讨论背景';
    pin.onclick = () => {
      picker.close();
      if (source.valid()) void appendPinnedBrief(source.selected || source.msg.content);
    };
    list.append(pin);
  }
  if (canSaveAsMemory(source) && '收进项目记忆收藏为记忆'.includes(q)) {
    const quick = document.createElement('button');
    quick.textContent = '收进项目记忆（直接保存）';
    quick.onclick = () => {
      picker.close();
      if (source.valid()) void quickSaveMemory(source.msg, source.selected);
    };
    list.append(quick);
    const detailed = document.createElement('button');
    detailed.textContent = '收藏为记忆（编辑详情…）';
    detailed.onclick = () => {
      picker.close();
      if (source.valid()) editEntry('create', undefined, source.msg, source.selected);
    };
    list.append(detailed);
  }
  if (!list.children.length) list.textContent = '没有可用的接收对象';
}
filter.oninput = renderPicker;
picker.querySelector('header button').onclick = () => picker.close();
picker.onclose = () => { picking = null; };

function finish() {
  if (!drag) return;
  const { handle, pointer, ghost, rail, buckets } = drag;
  drag = null;
  if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
  ghost?.remove();
  rail?.remove();
  buckets?.remove();
  document.querySelectorAll('.pass-ready,.pass-over').forEach(n => n.classList.remove('pass-ready', 'pass-over'));
  document.body.classList.remove('passing');
}

export function cancelPass() {
  finish();
  if (picker.open) picker.close();
  const conflict = document.getElementById('pass-conflict');
  if (conflict.open) conflict.close('cancel');
}

const selector = '.node-pill[data-agent-id],[data-pass-agent],[data-pass-room],[data-pass-bucket],#msg-input,#memory-textarea';
function match(node) {
  if (!node) return;
  const key = node.dataset.passBucket ? 'bucket:' + node.dataset.passBucket :
    node.dataset.passRoom ? 'room:' + scopeKey(node.dataset.passWorkspace, node.dataset.passRoom) :
    node.id === 'msg-input' ? 'quote' : node.id === 'memory-textarea' ? 'memory' :
    'agent:' + (node.dataset.passAgent || node.dataset.agentId);
  const item = drag.items.get(key);
  if (node.dataset.passAgent && node.dataset.passTurn !== item?.turnId) return;
  return item;
}

function start() {
  const { source, items } = drag;
  const ghost = document.createElement('div');
  ghost.className = 'pass-ghost';
  document.body.append(ghost);
  document.body.classList.add('passing');
  drag.ghost = ghost;
  suppressed = drag.handle;
  drag.caption = '#' + source.msg.seq + (source.selected ? ' 摘录' : ' 整条消息');
  if (el.workspace.classList.contains('left-collapsed') && [...items.values()].some(i => i.room)) {
    const rail = document.createElement('div');
    rail.className = 'pass-rail pass-list';
    rail.textContent = source.quote ? '引用到其他讨论室' : '递至其他讨论室';
    for (const { room, workspaceId, label } of items.values()) {
      if (!room) continue;
      const entry = document.createElement('div');
      entry.dataset.passRoom = room.id;
      entry.dataset.passWorkspace = workspaceId;
      entry.textContent = label;
      rail.append(entry);
    }
    document.body.append(rail);
    drag.rail = rail;
  }
  const hasBrief = items.has('bucket:brief');
  const hasMemory = items.has('bucket:memory');
  if (hasBrief || hasMemory) {
    const buckets = document.createElement('div');
    buckets.className = 'pass-buckets';
    buckets.setAttribute('aria-label', '拖入右侧收纳桶');
    if (hasBrief) {
      const briefBucket = document.createElement('div');
      briefBucket.className = 'pass-bucket pass-bucket-brief';
      briefBucket.dataset.passBucket = 'brief';
      briefBucket.innerHTML =
        '<span class="pass-bucket-icon" aria-hidden="true"><svg class="icon"><use href="#i-pin"/></svg></span>' +
        '<span class="pass-bucket-title">背景</span>' +
        '<span class="pass-bucket-sub">拖入钉为本室背景</span>';
      buckets.append(briefBucket);
    }
    if (hasMemory) {
      const memBucket = document.createElement('div');
      memBucket.className = 'pass-bucket pass-bucket-memory';
      memBucket.dataset.passBucket = 'memory';
      memBucket.innerHTML =
        '<span class="pass-bucket-icon" aria-hidden="true"><svg class="icon"><use href="#i-doc"/></svg></span>' +
        '<span class="pass-bucket-title">记忆</span>' +
        '<span class="pass-bucket-sub">拖入直接存为记忆</span>';
      buckets.append(memBucket);
    }
    document.body.append(buckets);
    drag.buckets = buckets;
  }
  for (const node of document.querySelectorAll(selector)) {
    if (match(node)) node.classList.add('pass-ready');
  }
}

function move(e) {
  if (!drag || drag.pointer !== e.pointerId) return;
  if (!drag.source.valid()) return finish();
  const { clientX: x, clientY: y } = e;
  if (!drag.ghost) {
    if (Math.hypot(x - drag.x, y - drag.y) < 6) return;
    start();
  }
  const node = document.elementFromPoint(x, y)?.closest(selector);
  const target = match(node);
  drag.over?.classList.remove('pass-over');
  drag.lastTarget = target;
  drag.over = target ? node : null;
  drag.over?.classList.add('pass-over');
  const { ghost } = drag;
  ghost.textContent = drag.caption + ' → ' + (target?.label || '移至高亮位置');
  ghost.style.left = Math.max(4, Math.min(innerWidth - ghost.offsetWidth - 6, x + 14)) + 'px';
  ghost.style.top = (y > innerHeight - 70 ? y - ghost.offsetHeight - 12 : y + 14) + 'px';
}

export function bindPassHandle(handle, getSource) {
  handle.addEventListener('pointerdown', e => {
    if (!e.isPrimary || e.button !== 0 || drag) return;
    suppressed = null;
    const source = getSource();
    if (!source?.valid()) return;
    const items = new Map(destinations(source).map(i => [i.key, i]));
    if (!items.size) return;
    drag = { handle, source, items, pointer: e.pointerId, x: e.clientX, y: e.clientY };
    handle.setPointerCapture(e.pointerId);
  });
  handle.addEventListener('lostpointercapture', e => {
    if (drag?.pointer === e.pointerId) finish();
  });
  handle.addEventListener('click', e => {
    e.stopPropagation();
    if (e.detail && suppressed === handle) return;
    picking = getSource();
    if (!picking?.valid()) return;
    filter.value = '';
    renderPicker();
    picker.showModal();
  });
}

document.addEventListener('pointermove', move);
document.addEventListener('pointerup', e => {
  if (drag?.pointer !== e.pointerId) return;
  const { source, ghost, lastTarget } = drag;
  const target = ghost && match(document.elementFromPoint(e.clientX, e.clientY)?.closest(selector));
  finish();
  // A layout update between the final move and release must not silently change recipients.
  if (target && target === lastTarget) deliver(source, target);
}, true);
document.addEventListener('pointercancel', finish);
window.addEventListener('blur', finish);
document.addEventListener('keydown', e => {
  if (!drag || e.key !== 'Escape' || e.isComposing) return;
  suppressed = drag.handle;
  e.preventDefault();
  e.stopImmediatePropagation();
  finish();
}, true);
