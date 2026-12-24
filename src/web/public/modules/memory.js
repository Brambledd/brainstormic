import { apiFetch, scopeKey, state, toast } from './state.js';

const panel = document.getElementById('panel-memory');
const list = document.getElementById('memory-items');
const search = document.getElementById('memory-search');
const dialog = document.getElementById('memory-dialog');
const form = document.getElementById('memory-form');
const endpoint = '/api/memory/entries';
const kinds = { decision: '决策', constraint: '约束', lesson: '经验', dead_end: '死胡同' };
const statuses = { active: '已确认', candidate: '待确认', superseded: '已替代', retired: '已停用' };
let ticket = 0, offset = 0, owner, timer;
const identity = () => JSON.stringify([scopeKey(), state.executionRootId, state.epoch]);

function element(parent, tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  parent.append(node);
  return node;
}
function button(parent, text, fn) {
  const b = element(parent, 'button', text);
  b.type = 'button';
  b.className = 'mini-link';
  b.onclick = fn;
}

async function mutate(action, item, data = {}, requestId = crypto.randomUUID?.() ?? String(Date.now()) + Math.random().toString(16).slice(2)) {
  const res = await apiFetch(endpoint, { method: 'POST', body: JSON.stringify({
    action, id: item?.id, revision: item?.revision, requestId, ...data,
    workspaceId: state.workspaceId, sessionId: state.sessionId, root: state.executionRootId,
  }) });
  refreshMemories(true);
  return res;
}

export async function quickSaveMemory(message, selected) {
  if (state.strictBlind) return toast('严格盲发期间暂停记忆管理', 'error');
  const initial = identity();
  const raw = String(selected || message?.content || '').trim();
  if (!raw) return;
  const content = raw.length > 1200 ? raw.slice(0, 1199) + '…' : raw;
  try {
    const res = await mutate('create', undefined, {
      type: 'decision',
      content,
      reason: '',
      topics: [],
      files: [],
      pinned: false,
      messageId: message?.id,
    });
    if (identity() !== initial) return;
    const saved = res?.entry;
    const actions = [];
    if (saved) {
      actions.push({
        label: '编辑',
        onClick: () => { if (identity() === initial) editEntry('edit', saved); },
      });
      actions.push({
        label: '撤回',
        onClick: async () => {
          if (identity() !== initial) return;
          try {
            await mutate('retire', saved);
            toast('已撤回刚存入的记忆');
          } catch (err) {
            toast(err.message, 'error');
          }
        },
      });
    }
    toast('已收进项目记忆（决策）', 'info', { actions });
  } catch (err) {
    if (identity() === initial) toast(err.message, 'error');
  }
}

export function rememberDeadEnd(content, reason, files, ref) {
  editEntry('create', { type: 'dead_end', content, reason, topics: [], files: files.slice(0, 12),
    deadEndRef: { sessionId: state.sessionId, ...ref } });
}

export function editEntry(action, item, message, selected) {
  if (state.strictBlind || dialog.open) return;
  const initial = identity();
  const fields = form.elements;
  const error = form.querySelector('[role=alert]');
  const submit = form.querySelector('[type=submit]');
  document.getElementById('memory-heading').textContent =
    { create: '新增记忆', replace: '替代原记忆', edit: '编辑记忆', confirm: '确认候选' }[action];
  document.getElementById('memory-context').textContent =
    (state.executionRootId === 'primary' ? '当前项目主目录' : '仅当前独立工作树') +
    (action === 'replace' ? ' · 保存后原条目失效' : ' · 保存后可供其他讨论室召回');
  fields.kind.value = item?.type || 'decision';
  fields.content.value = selected || message?.content || item?.content || '';
  fields.reason.value = item?.reason || '';
  fields.topics.value = item?.topics.join('，') || '';
  fields.files.value = item?.files.join('\n') || '';
  fields.pinned.checked = !!item?.pinned;
  fields.invalidationCondition.value = item?.invalidationCondition || '';
  fields.kind.onchange = () => {
    fields.pinned.parentElement.hidden = fields.kind.value !== 'constraint';
    fields.invalidationCondition.parentElement.hidden = fields.kind.value !== 'dead_end';
    if (fields.kind.value === 'dead_end') document.getElementById('memory-more').open = true;
  };
  fields.kind.onchange();
  const more = document.getElementById('memory-more');
  if (more) {
    more.open = Boolean(item?.type === 'dead_end' || item?.reason || item?.topics?.length || item?.files?.length);
  }
  error.textContent = '';
  submit.disabled = false;
  let requestId;
  form.oninput = () => { requestId = undefined; };
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled || identity() !== initial) return;
    submit.disabled = true;
    requestId ??= crypto.randomUUID?.() ?? String(Date.now());
    try {
      await mutate(action, item, {
        ...(fields.kind.value === 'dead_end' ? {
          invalidationCondition: fields.invalidationCondition.value, deadEndRef: item?.deadEndRef,
        } : {}),
        type: fields.kind.value, content: fields.content.value, reason: fields.reason.value,
        topics: fields.topics.value.split(/[,，]/), files: fields.files.value.split('\n'),
        pinned: fields.pinned.checked && fields.kind.value === 'constraint', messageId: message?.id,
      }, requestId);
      if (identity() === initial) { dialog.close(); toast('记忆已保存');
        if (item?.deadEndRef?.branchSessionId && fields.kind.value === 'dead_end')
          document.dispatchEvent(new CustomEvent('branch-dead-end', { detail: item.deadEndRef.branchSessionId })); }
    } catch (err) {
      if (identity() === initial) { error.textContent = err.message; submit.disabled = false; }
    }
  };
  dialog.showModal();
  fields.content.focus();
}
form.querySelector('[type=button]').onclick = () => dialog.close();
document.getElementById('memory-add').onclick = () => editEntry('create');
search.oninput = () => { offset = 0; refreshMemories(); };

function render(item) {
  const card = element(list, 'article', '');
  element(card, 'small', [kinds[item.type], item.stale ? '来源失效' : statuses[item.status],
    item.pinned && '常驻', item.id.slice(0, 8), 'v' + item.revision, item.source && '#' + item.source.seq].filter(Boolean).join(' · '));
  element(card, 'p', item.content);
  if (item.replaces) element(card, 'small', '替代 ' + item.replaces.slice(0, 8));
  if (item.replacedBy) element(card, 'small', '已由 ' + item.replacedBy.slice(0, 8) + ' 替代');
  if (item.reason) element(card, 'p', item.reason);
  if (item.invalidationCondition) element(card, 'p', '失效前提 · ' + item.invalidationCondition);
  if (item.topics.length) element(card, 'small', item.topics.join(' · '));
  const actions = element(card, 'div', '');
  if (item.source) button(actions, '查看来源', async () => {
    try {
      const data = await apiFetch(endpoint + '?source=' + encodeURIComponent(item.id));
      if (card.isConnected) {
        const pre = card.querySelector('pre');
        if (pre) pre.remove();
        else element(card, 'pre', data.author + ' · ' + item.source.sessionId + '\n' + data.text);
      }
    } catch (err) { toast(err.message, 'error'); }
  });
  const candidate = item.status === 'candidate';
  if (!candidate && item.status !== 'active') return;
  if (!item.stale) button(actions, candidate ? '确认' : '编辑', () => editEntry(candidate ? 'confirm' : 'edit', item));
  if (!candidate) button(actions, '替代', () => editEntry('replace', item));
  button(actions, candidate ? '忽略' : '停用', async () => {
    if (!candidate && !confirm('停用后将停止召回，历史记录会保留。继续吗？')) return;
    try { await mutate(candidate ? 'reject' : 'retire', item); }
    catch (err) { toast(err.message, 'error'); }
  });
}

export function refreshMemories(now = false) {
  const key = identity();
  if (key !== owner || state.strictBlind) {
    owner = key;
    if (dialog.open) dialog.close();
    list.replaceChildren();
    search.value = '';
    offset = 0;
  }
  const n = ++ticket;
  clearTimeout(timer);
  if (panel.hidden || !state.sessionId || state.strictBlind) return;
  timer = setTimeout(async () => {
    try {
      const data = await apiFetch(endpoint + '?offset=' + offset + '&q=' + encodeURIComponent(search.value));
      if (n !== ticket || identity() !== key || state.strictBlind) return;
      list.replaceChildren();
      if (!data.total) element(list, 'p', search.value ? '未找到匹配的记忆' : '暂无条目，可从消息「⠿」收藏。');
      if (offset) button(list, '上一页', () => { offset -= 30; refreshMemories(true); });
      data.entries.forEach(render);
      if (offset + 30 < data.total) button(list, '下一页', () => { offset += 30; refreshMemories(true); });
    } catch (err) { if (n === ticket) list.textContent = err.message; }
  }, now ? 0 : 180);
}
