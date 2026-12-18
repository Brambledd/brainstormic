import { apiFetch, el, scopeKey, state } from './state.js';

const dialog = document.getElementById('room-mail');
const field = key => document.getElementById('mail-' + key);
const endpoint = '/api/room-messages';
const post = body => apiFetch(endpoint, { method: 'POST', body: JSON.stringify(body) });
const status = { delivered: '已投递', queued: '等待目标室空闲', running: '回答中', answered: '已回答',
  branch: '分支结论', failed: '回答未完成，请核对目标室记录', canceled: '已取消' };
let owner, original, branchReturn, requestId, revision, onSent, generation = 0, memberRequest = 0, loading = 0;
let memberHint = '', memberError = '';
const drafts = new Map();

function errorMessage(err) {
  return [404, 405].includes(err.status)
    ? '当前服务尚未加载跨室消息，请重启 Web 服务并刷新。' : err.message;
}

function error(err) {
  field('feedback').textContent = errorMessage(err);
}

function label(s) {
  return (s.displayTitle || '新讨论室') + ' · ' + s.id.slice(-6) + (s.worktreeBranch ? ' · ' + s.worktreeBranch : '');
}

export function availableRooms(sessions, excludeId) {
  return sessions.filter(s => s.id !== excludeId && s.worktreeAvailable !== false)
    .map(s => ({ id: s.id, label: label(s) + (['running', 'waiting'].includes(s.activity) ? ' · 忙碌' : '') }));
}

export function mailTargets() {
  return availableRooms(state.sessions, state.sessionId);
}

export function crossRoomQuote({ messageId, senderName, ...preview }, sessionId, title) {
  return {
    ...preview,
    origin: { workspaceId: state.workspaceId, sessionId, messageId },
    senderName: '跨室 · ' + title.replace(/[\r\n]+/g, ' ').slice(0, 100) + ' · ' + senderName,
  };
}

let receiptKey, receiptOwner, receipts = new Map();
let quoteAnswer;
export function bindReceiptQuote(handler) { quoteAnswer = handler; }

export function renderReceipts(card) {
  const previous = card.querySelector(':scope > .mail-receipts');
  const items = receiptOwner === scopeKey() && receipts.get(card.dataset.msgId);
  if (!items) return previous?.remove();
  const group = document.createElement('details');
  group.className = 'mail-receipts';
  group.open = Boolean(previous?.open);
  const first = items[0];
  const rooms = new Set(items.map(item => item.to));
  block(group, 'summary', items.length === 1 ? '↩ ' + first.toTitle + ' · ' + status[first.status] :
    '↩ 关联 ' + rooms.size + ' 个讨论室 · ' + items.length + ' 条记录 · ' +
    items.filter(item => item.status === 'answered').length + ' 条回答');
  for (const item of items) {
    block(group, 'small', [item.toTitle, item.to.slice(-6), item.agentName, status[item.status]].filter(Boolean).join(' · '));
    if (item.answer) {
      block(group, 'p', item.answer);
      block(group, 'button', '引用到本室草稿').onclick = () => {
        if (card.isConnected && receiptOwner === scopeKey()) quoteAnswer?.({
          messageId: item.id, kind: 'receipt', senderName: item.toTitle + ' · ' + item.agentName, excerpt: item.answer.slice(0, 120),
        });
      };
    }
  }
  if (previous) previous.replaceWith(group);
  else card.append(group);
}

async function syncReceipts(current) {
  const owner = scopeKey();
  const key = JSON.stringify([owner, current?.hasMail, current?.mailRevision]);
  if (key === receiptKey) return;
  receiptKey = key;
  if (owner !== receiptOwner) receipts.clear();
  receiptOwner = owner;
  try {
    const data = current?.hasMail ? await apiFetch(endpoint + '?receipts=1') : { items: [] };
    if (receiptKey !== key || scopeKey() !== owner) return;
    receipts = new Map();
    for (const row of data.items) {
      const item = row.branchAnchor && row.to === state.sessionId ? {
        id: row.id, from: row.to, to: row.from, toTitle: row.fromTitle, status: 'branch',
        messageId: row.branchAnchor, answer: row.answer, agentName: '来源 #' + row.branchSeq,
      } : row;
      const id = item.messageId || item.sourceId;
      if (item.from !== state.sessionId || !id) continue;
      if (!receipts.has(id)) receipts.set(id, []);
      receipts.get(id).push(item);
    }
    document.querySelectorAll('.msg-card[data-msg-id]').forEach(renderReceipts);
  } catch { if (receiptKey === key) receiptKey = null; }
}

export function syncMail() {
  const current = state.sessions.find(s => s.id === state.sessionId);
  void syncReceipts(current);
  const unread = current?.mailUnread || 0;
  field('history').textContent = '收发记录' + (unread ? ' · ' + unread + ' 未读' : '');
  if (!dialog.open) return;
  if (owner !== scopeKey()) { dialog.close(); return; }
  if (!field('list').hidden && current && current.mailRevision !== revision) void refreshList();
}

function block(parent, tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  parent.append(node);
  return node;
}

async function refreshList() {
  const ticket = ++loading;
  try {
    const data = await apiFetch(endpoint);
    if (!dialog.open || ticket !== loading || owner !== scopeKey()) return;
    revision = data.revision;
    const list = field('list');
    list.replaceChildren();
    if (!data.items.length) block(list, 'p', '暂无跨室消息。点击「写消息」通知其他讨论室或请求一次回答。');
    const unread = data.items.filter(l => l.unread).map(l => l.id);
    if (unread.length) block(list, 'button', '全部标为已读').onclick = () => act({ action: 'read', ids: unread });
    for (const item of data.items) {
      const incoming = item.to === state.sessionId;
      const peer = incoming ? item.from : item.to;
      const card = block(list, 'article', '');
      if (item.unread) card.classList.add('unread');
      block(card, 'strong', (incoming ? '来自 ' + item.fromTitle : '发往 ' + item.toTitle) + ' · ' + peer.slice(-6));
      block(card, 'small', [new Date(item.created).toLocaleString(), item.branchAnchor && '分支结论 #' + item.branchSeq, item.author && (item.attribution === 'excerpt' ? '摘录自 ' :
        item.attribution === 'edited' ? '用户整理 · 来源 ' : '转发自 ') + item.author,
        item.agentName && '向 ' + item.agentName + ' 提问', status[item.status]].filter(Boolean).join(' · '));
      block(card, 'p', item.content);
      if (item.answer) {
        block(card, 'strong', item.agentName + ' 的回答');
        block(card, 'p', item.answer);
      }
      if (!incoming && item.status === 'queued') {
        block(card, 'button', '取消排队').onclick = () => act({ action: 'cancel', id: item.id });
      } else if (incoming && !item.agentId) {
        if (item.messageId && !state.strictBlind) {
          block(card, 'button', '引用到本室草稿').onclick = () => {
            if (owner !== scopeKey() || !dialog.open || !card.isConnected || state.strictBlind) return;
            const quote = crossRoomQuote({
              kind: 'full', messageId: item.messageId, senderName: item.author, excerpt: item.content.slice(0, 120),
            }, item.from, item.fromTitle);
            if (quoteAnswer?.(quote)) {
              dialog.close();
              el.msgInput.focus();
            }
          };
        }
        block(card, 'button', '回复来源室').onclick = () => {
          if (field('text').value && !confirm('已有跨室草稿，放弃后回复？')) return;
          compose({ to: peer });
          tab(true);
        };
      }
    }
  } catch (err) { if (ticket === loading) error(err); }
}

async function act(body) {
  const token = generation;
  if (owner !== scopeKey()) return;
  try {
    await post(body);
    if (token === generation) await refreshList();
  } catch (err) { if (token === generation) error(err); }
}

function tab(write) {
  field('list').hidden = write;
  field('compose').hidden = !write;
  field('write').setAttribute('aria-pressed', String(write));
  field('history').setAttribute('aria-pressed', String(!write));
  if (!write) void refreshList();
}

function validate() {
  const ask = field('mode').value === 'ask';
  const text = field('text').value.trim();
  const forwarded = original && original.content.trim() === text;
  const agent = field('agent');
  let reason = '';
  if (!field('to').value) {
    reason = field('to').options.length > 1 ? '请先选择目标讨论室。' : '请先在同一工作区保存另一个讨论室。';
  } else if (ask && !agent.value) {
    reason = memberError || memberHint;
  } else if (!text) reason = '请填写正文。';
  else if (text.length > 12000) reason = '正文超过 12000 字，请缩短。';
  field('reason').textContent = reason;
  field('retry').hidden = !memberError;
  field('send').disabled = Boolean(reason);
  field('send').textContent = branchReturn ? '确认回传结论' : ask ? '发送并请求回答' : '发送通知';
  field('hint').textContent = (original ? (forwarded ? '原文转发 · ' : original.content.includes(text) ? '摘录自 ' :
      '用户整理 · 来源 ') + original.senderName + '。' : '') +
    (branchReturn ? '仅把上方正文贴到原讨论室分叉点，不调用模型，不合并文件。' : ask
      ? '只发送正文，成员只读作答一次，回答回到收发记录。目标室忙时排队。'
      : '仅送达目标室的收发记录，不打断任务。正文中的 @ 不会唤醒成员。');
}

async function members(selected) {
  const ticket = ++memberRequest;
  const ask = field('mode').value === 'ask';
  const to = field('to').value;
  field('who').hidden = !ask;
  const agent = field('agent');
  memberError = '';
  memberHint = '正在加载回答成员…';
  agent.disabled = true;
  agent.replaceChildren(new Option(to ? '正在加载…' : '先选择讨论室', ''));
  validate();
  if (!ask || !to) return;
  try {
    const data = await post({ action: 'members', to });
    if (ticket !== memberRequest || owner !== scopeKey()) return;
    agent.replaceChildren(new Option(data.members.length ? '选择一位只读成员' : '没有可用只读成员', ''),
      ...data.members.map(a => new Option(a.name + ' · ' + a.id, a.id)));
    agent.disabled = !data.members.length;
    memberHint = data.members.length ? '请在「回答成员」中选择一位成员。'
      : '目标室没有可用的只读成员，请换一个讨论室或改用「仅通知」。';
    if (selected && data.members.some(a => a.id === selected)) agent.value = selected;
    validate();
  } catch (err) {
    if (ticket !== memberRequest || owner !== scopeKey()) return;
    agent.replaceChildren(new Option('成员加载失败', ''));
    memberError = err.status ? errorMessage(err) : '无法加载回答成员，请检查连接后重试。';
    validate();
  }
}

function compose(draft = {}) {
  const targets = mailTargets();
  original = draft.original;
  branchReturn = Boolean(draft.branchReturn);
  field('to').disabled = field('mode').disabled = branchReturn;
  onSent = draft.onSent;
  requestId = draft.requestId;
  field('to').replaceChildren(new Option(targets.length ? '选择同工作区的讨论室' : '暂无其他已保存的讨论室', ''),
    ...targets.map(s => new Option(s.label, s.id)));
  field('to').value = draft.to || '';
  field('mode').value = draft.mode || 'notify';
  field('text').value = draft.text ?? original?.content ?? '';
  field('feedback').textContent = '';
  void members(draft.agentId);
}

export function openMail(options = {}) {
  if (dialog.open || !scopeKey()) return;
  owner = scopeKey();
  const saved = drafts.get(owner);
  const replace = options.original || options.to;
  if (saved && replace && !confirm('已有跨室草稿，放弃并新建？')) return;
  generation++;
  field('list').replaceChildren();
  const current = state.sessions.find(s => s.id === state.sessionId);
  field('source').textContent = '当前讨论室 · ' + (current ? label(current) : state.sessionId.slice(-6));
  compose(replace ? options : saved);
  dialog.showModal();
  tab(Boolean(options.write || replace));
}

field('write').onclick = () => tab(true);
field('history').onclick = () => tab(false);
field('close').onclick = () => dialog.close();
dialog.onclose = () => {
  generation++; memberRequest++; loading++;
  const text = field('text').value;
  if (text.trim()) drafts.set(owner, { original, branchReturn, onSent, requestId, text, to: field('to').value,
    mode: field('mode').value, agentId: field('agent').value });
  else drafts.delete(owner);
  field('list').replaceChildren();
};
field('compose').oninput = field('agent').onchange = () => { requestId = null; field('feedback').textContent = ''; validate(); };
field('mode').onchange = field('to').onchange = () => members();
field('retry').onclick = () => members();
field('send').onclick = async () => {
  if (owner !== scopeKey() || dialog.inert || field('send').disabled) return;
  const token = generation;
  const content = field('text').value.trim();
  const action = field('mode').value;
  requestId ??= Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
  dialog.inert = true;
  try {
    await post({ requestId, action, content, branchReturn, to: field('to').value,
      agentId: action === 'ask' ? field('agent').value : undefined,
      sourceId: original && original.content.trim() !== content ? original.id : undefined,
      messageId: original?.content.trim() === content ? original.id : undefined });
    if (token !== generation || owner !== scopeKey()) return;
    drafts.delete(owner);
    onSent?.();
    compose();
    tab(false);
    field('list').scrollTop = 0;
  } catch (err) { if (token === generation) error(err); }
  finally { dialog.inert = false; }
};
dialog.oncancel = e => { if (dialog.inert) e.preventDefault(); };

