import { apiFetch, el, scopeKey, state, toast } from './state.js';
import { appendDraft, locateMessage, visitRoom, setComposerQuote } from './composer.js';
import { crossRoomQuote } from './room-mail.js';
import { openLineageMap, currentLineage } from './lineage-map.js';

let timer, request, lastKey, composing = false;

function clearRequest() {
  clearTimeout(timer);
  request?.abort();
  lastKey = undefined;
}

export function bindSessionSearch(render) {
  const field = el.sessionSearch;
  function change() {
    if (composing) return;
    clearRequest();
    state.sessionFilter = field.value;
    render();
  }
  field.addEventListener('compositionstart', () => { composing = true; clearRequest(); });
  field.addEventListener('compositionend', () => { composing = false; change(); });
  field.addEventListener('input', change);
  field.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || composing || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    field.value = '';
    change();
  });
}

function element(tag, text, cls) {
  const item = document.createElement(tag);
  if (text) item.textContent = text;
  if (cls) item.className = cls;
  return item;
}

function highlight(target, text, words) {
  const lowered = text.toLowerCase();
  const marks = new Uint8Array(text.length);
  for (const word of words) {
    let i = lowered.indexOf(word);
    while (i >= 0) {
      marks.fill(1, i, i + word.length);
      i = lowered.indexOf(word, i + word.length);
    }
  }
  for (let start = 0; start < text.length;) {
    let end = start + 1;
    while (end < text.length && marks[end] === marks[start]) end++;
    const part = text.slice(start, end);
    target.append(marks[start] ? element('mark', part) : part);
    start = end;
  }
}

function show(result, buildCard, closeMobile) {
  const list = el.sessionList;
  list.replaceChildren();
  const words = result.query.toLowerCase().split(/\s+/);
  const heading = name => list.append(element('h3', name, 'session-results-title'));
  if (result.sessions.length) heading('讨论室');
  for (const s of result.sessions) {
    const session = state.sessions.find(item => item.id === s.id) ?? s;
    list.append(buildCard(session, { isActive: s.id === state.sessionId }));
  }
  if (result.messages.length) heading('消息正文');
  for (const hit of result.messages) {
    const same = hit.sessionId === state.sessionId;
    const row = element('div', '', 'session-result');
    const open = element('button', '', 'search-open');
    open.type = 'button';
    open.append(element('small', hit.sessionTitle + ' · #' + hit.seq + ' ' + hit.senderName));
    highlight(open, hit.snippet, words);
    function visit(action) {
      closeMobile();
      if (same) action();
      else void visitRoom({ workspaceId: state.workspaceId, sessionId: hit.sessionId }, action);
    }
    open.onclick = () => visit(() => locateMessage(hit.messageId));
    row.append(open);
    // Local user messages support excerpts only. Keep full quotes on the verified server path.
    const excerptOnly = same && hit.role === 'user';
    const quote = element('button', excerptOnly ? '引用片段' : '引用', 'search-act');
    quote.type = 'button';
    quote.title = excerptOnly ? '将命中片段引用到当前讨论室' : '将整条消息引用到当前讨论室';
    quote.onclick = () => {
      if (state.strictBlind) return toast('严格盲发期间暂停引用。');
      const ref = { seq: hit.seq, senderName: hit.senderName, excerpt: hit.snippet,
        ...(excerptOnly ? { senderId: hit.senderId } : { kind: 'full', messageId: hit.messageId }) };
      if (setComposerQuote(same ? ref : crossRoomQuote(ref, hit.sessionId, hit.sessionTitle))) closeMobile();
    };
    row.append(quote);
    if (hit.hasLineage) {
      const map = element('button', '地图', 'search-act');
      map.type = 'button';
      map.onclick = () => {
        const focus = () => openLineageMap({ focusSessionId: hit.sessionId });
        if (currentLineage().visited.has(hit.sessionId)) focus();
        else visit(focus);
      };
      row.append(map);
    }
    list.append(row);
  }
  if (result.memories.length) heading('项目记忆');
  for (const m of result.memories) {
    const entry = element('button', '', 'search-open session-result');
    entry.type = 'button';
    entry.title = '追加到当前草稿';
    highlight(entry, m.content, words);
    entry.onclick = () => { closeMobile(); appendDraft(m.content); };
    list.append(entry);
  }
  if (result.truncated) heading('仅显示部分结果，请缩小搜索范围');
  else if (!list.childElementCount) heading('当前工作区没有匹配结果');
}

export function searchSessions(buildCard, closeMobile) {
  const query = state.sessionFilter.trim().slice(0, 160);
  if (query.length < 2 || composing || state.strictBlind || !state.sessionId || state.renamingSessionId) {
    clearRequest();
    return false;
  }
  const scope = scopeKey(), epoch = state.epoch;
  const key = JSON.stringify([scope, epoch, query, state.messages.at(-1)?.id]);
  if (key === lastKey) return true;
  clearRequest();
  lastKey = key;
  const controller = request = new AbortController();
  const valid = () => !controller.signal.aborted && lastKey === key && !state.strictBlind &&
    scopeKey() === scope && state.epoch === epoch &&
    query === state.sessionFilter.trim().slice(0, 160);
  el.sessionList.replaceChildren(element('div', '正在搜索当前工作区…', 'session-results-title'));
  timer = setTimeout(async () => {
    try {
      const result = await apiFetch('/api/sessions/search?q=' + encodeURIComponent(query), { signal: controller.signal });
      if (valid()) show(result, buildCard, closeMobile);
    } catch (err) {
      if (valid()) el.sessionList.replaceChildren(element('div', err.message, 'session-results-title'));
    }
  }, 250);
  return true;
}
