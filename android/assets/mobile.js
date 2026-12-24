import { renderLiveText, renderMarkdown } from './markdown.js';

const $ = (id) => document.getElementById(id);

const ui = {
  btnDrawer: $('btn-drawer'),
  btnTitle: $('btn-title'),
  btnNewTop: $('btn-new-top'),
  roomTitle: $('room-title'),
  roomSub: $('room-sub'),
  banner: $('banner'),
  scroll: $('timeline-scroll'),
  btnLoadMore: $('btn-load-more'),
  emptyState: $('empty-state'),
  history: $('history'),
  live: $('live'),
  btnJumpBottom: $('btn-jump-bottom'),
  readonlyBar: $('readonly-bar'),
  composerBox: $('composer-box'),
  mentionBar: $('mention-bar'),
  editor: $('editor'),
  btnSend: $('btn-send'),
  drawerBackdrop: $('drawer-backdrop'),
  drawer: $('drawer'),
  drawerWsName: $('drawer-ws-name'),
  drawerWsMeta: $('drawer-ws-meta'),
  btnDrawerClose: $('btn-drawer-close'),
  drawerWsSection: $('drawer-ws-section'),
  drawerWsList: $('drawer-ws-list'),
  btnDrawerNew: $('btn-drawer-new'),
  drawerSessionList: $('drawer-session-list'),
  btnDrawerLeave: $('btn-drawer-leave'),
  toast: $('toast'),
};

let port = null;
let rpcSeq = 0;
const pendingRpcs = new Map();
const liveCaches = new Map();
const liveCards = new Map(); // turnId -> { card, toolEl, bodyEl, lastText, lastTool }
const drafts = new Map();
const pendingSendIds = new Map(); // `${sessionId}:${text}` -> uuid
const sessionsCache = new Map(); // workspaceId -> { workspaceName, sessions, sig }
const roomCache = new Map(); // `${workspaceId}:${sessionId}` -> snapshot
let drawerPrefetched = false;
let drawerReqSeq = 0;

const app = {
  workspaceId: '',
  workspaceName: '',
  sessionId: '',
  epoch: 0,
  title: '讨论室',
  control: false,
  permissionEscalated: false,
  mode: 'read-only',
  scopeMode: 'current',
  workspaceCount: 1,
  members: [],
  messages: [],
  messageSeqs: new Set(),
  oldestSeq: 0,
  latestSeq: 0,
  hasMore: false,
  activeTurns: [],
  lastLiveJson: '',
  workspaces: [],
  drawerWorkspaceId: '',
  sessions: [],
  polling: false,
  loadingOlder: false,
  sending: false,
  paused: false,
  pollTimer: null,
  failures: 0,
  composing: false,
  toastTimer: null,
};

function makeUuid() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const hex = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-8${hex().slice(1)}-${hex()}${hex()}${hex()}`;
}

function showToast(msg) {
  if (!msg) return;
  ui.toast.textContent = msg;
  ui.toast.hidden = false;
  clearTimeout(app.toastTimer);
  app.toastTimer = setTimeout(() => { ui.toast.hidden = true; }, 2400);
}

function showBanner(msg, isError = false) {
  if (!msg) {
    ui.banner.hidden = true;
    ui.banner.textContent = '';
    ui.banner.classList.remove('error');
    return;
  }
  ui.banner.textContent = msg;
  ui.banner.classList.toggle('error', isError);
  ui.banner.hidden = false;
}

function rpc(action, payload = {}) {
  return new Promise((resolve, reject) => {
    if (!port) return reject(new Error('原生通信桥尚未就绪'));
    const id = 'r' + (++rpcSeq);
    pendingRpcs.set(id, { resolve, reject });
    port.postMessage(JSON.stringify({ id, action, payload }));
  });
}

function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function permLabel(mode) {
  if (mode === 'full') return '全自动';
  if (mode === 'edit') return '改文件';
  return '只读';
}

function isNearBottom() {
  const el = ui.scroll;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 90;
}

function scrollToBottom() {
  ui.scroll.scrollTop = ui.scroll.scrollHeight;
  ui.btnJumpBottom.hidden = true;
}

function autoResizeEditor() {
  ui.editor.style.height = 'auto';
  ui.editor.style.height = Math.min(120, Math.max(42, ui.editor.scrollHeight)) + 'px';
  ui.btnSend.disabled = app.sending || !app.control || !ui.editor.value.trim();
}

function createMessageElement(msg, isLive = false) {
  const card = document.createElement('article');
  const role = isLive ? 'agent' : (msg.role || 'agent');
  card.className = `msg-card role-${role}${isLive ? ' is-live' : ''}`;
  if (!isLive && msg.seq) card.dataset.seq = String(msg.seq);

  if (role === 'system') {
    const body = document.createElement('div');
    body.className = 'md-body';
    body.innerHTML = renderMarkdown(msg.text || '');
    card.append(body);
    return card;
  }

  const head = document.createElement('div');
  head.className = 'msg-head';

  const avatar = document.createElement('span');
  avatar.className = 'msg-avatar';
  const sender = msg.sender || (role === 'user' ? '你' : '智能体');
  avatar.textContent = sender.trim().slice(0, 1).toUpperCase() || '?';

  const name = document.createElement('span');
  name.className = 'msg-sender';
  name.textContent = sender;

  head.append(avatar, name);

  if (isLive) {
    const tool = document.createElement('span');
    tool.className = 'msg-tool';
    tool.textContent = msg.tool || '回复中…';
    head.append(tool);
    if (app.control) {
      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.className = 'mini-btn danger';
      stopBtn.textContent = '停止';
      stopBtn.onclick = () => void handleStopTurn(msg.id, sender);
      head.append(stopBtn);
    }
  } else {
    const meta = document.createElement('span');
    meta.className = 'msg-meta';
    meta.textContent = formatTime(msg.ts);
    head.append(meta);

    if (msg.text) {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'mini-btn';
      copyBtn.textContent = '复制';
      copyBtn.onclick = () => void rpc('copyText', { text: msg.text });
      head.append(copyBtn);
    }
  }

  const body = document.createElement('div');
  body.className = 'md-body';
  if (isLive) {
    const key = msg.id || sender;
    let cache = liveCaches.get(key);
    if (!cache) {
      cache = { source: '', blocks: [], html: '' };
      liveCaches.set(key, cache);
    }
    body.innerHTML = renderLiveText(msg.text || '', cache) || '<p>正在思考…</p>';
  } else {
    body.innerHTML = renderMarkdown(msg.text || '');
  }

  card.append(head, body);
  return card;
}

function updateHeaderAndComposer() {
  ui.roomTitle.textContent = app.title || '新讨论室';
  const modeText = permLabel(app.mode);
  const accessText = app.control ? '可操作' : '仅查看';
  ui.roomSub.textContent = `${app.workspaceName || '工作区'} · ${accessText} · ${modeText}`;
  ui.btnNewTop.hidden = !app.control;
  ui.btnDrawerNew.hidden = !app.control;

  if (app.control) {
    ui.readonlyBar.hidden = true;
    ui.composerBox.hidden = false;
    renderMentionBar();
    autoResizeEditor();
  } else {
    ui.composerBox.hidden = true;
    ui.readonlyBar.hidden = false;
    ui.readonlyBar.classList.toggle('warn', app.permissionEscalated);
    ui.readonlyBar.textContent = app.permissionEscalated
      ? '当前工作区权限已高于扫码时授权档位，已暂停手机操作，请回电脑重新扫码。'
      : '当前为仅查看模式（可在电脑重新生成二维码开启远程操作）';
  }
}

function renderMentionBar() {
  const list = app.members;
  if (!list.length) {
    ui.mentionBar.hidden = true;
    ui.mentionBar.replaceChildren();
    return;
  }
  const sig = list.map((m) => `${m.id}:${m.handle}`).join('|');
  if (ui.mentionBar.dataset.sig === sig) {
    ui.mentionBar.hidden = false;
    return;
  }
  ui.mentionBar.dataset.sig = sig;
  ui.mentionBar.replaceChildren();
  for (const m of list) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mention-pill';
    btn.textContent = m.handle || `@${m.id}`;
    btn.title = m.role ? `${m.name} · ${m.role}` : m.name;
    btn.onclick = () => insertMention(m.handle || `@${m.id}`);
    ui.mentionBar.append(btn);
  }
  ui.mentionBar.hidden = false;
}

function insertMention(handle) {
  const ed = ui.editor;
  const start = ed.selectionStart ?? ed.value.length;
  const end = ed.selectionEnd ?? ed.value.length;
  const before = ed.value.slice(0, start);
  const after = ed.value.slice(end);
  const needSpaceBefore = before.length > 0 && !/\s$/.test(before);
  const insertion = (needSpaceBefore ? ' ' : '') + handle + ' ';
  ed.value = before + insertion + after;
  const pos = before.length + insertion.length;
  ed.focus();
  ed.setSelectionRange(pos, pos);
  saveDraft();
  autoResizeEditor();
}

function renderActiveTurns(active) {
  const list = Array.isArray(active) ? active : [];
  const snap = JSON.stringify(list);
  if (snap === app.lastLiveJson) return false;
  app.lastLiveJson = snap;
  app.activeTurns = list;

  const activeIds = new Set(list.map((t) => t.id));
  for (const [key, entry] of [...liveCards.entries()]) {
    if (!activeIds.has(key)) {
      entry.card.remove();
      liveCards.delete(key);
      liveCaches.delete(key);
    }
  }

  for (const turn of list) {
    const key = turn.id || turn.sender;
    const toolLabel = turn.tool || '回复中…';
    const existing = liveCards.get(key);
    if (existing) {
      if (existing.lastTool !== toolLabel) {
        existing.toolEl.textContent = toolLabel;
        existing.lastTool = toolLabel;
      }
      if (existing.lastText !== (turn.text || '')) {
        let cache = liveCaches.get(key);
        if (!cache) {
          cache = { source: '', blocks: [], html: '' };
          liveCaches.set(key, cache);
        }
        existing.bodyEl.innerHTML = renderLiveText(turn.text || '', cache) || '<p>正在思考…</p>';
        existing.lastText = turn.text || '';
      }
    } else {
      const card = createMessageElement(turn, true);
      const toolEl = card.querySelector('.msg-tool');
      const bodyEl = card.querySelector('.md-body');
      liveCards.set(key, {
        card,
        toolEl,
        bodyEl,
        lastText: turn.text || '',
        lastTool: toolLabel,
      });
      ui.live.append(card);
    }
  }
  return true;
}

function resetTimelineForRoom() {
  app.messages = [];
  app.messageSeqs.clear();
  app.oldestSeq = 0;
  app.latestSeq = 0;
  app.hasMore = false;
  app.lastLiveJson = '';
  liveCaches.clear();
  liveCards.clear();
  ui.history.replaceChildren();
  ui.live.replaceChildren();
  ui.btnLoadMore.hidden = true;
  ui.emptyState.hidden = true;
}

function saveDraft() {
  if (app.sessionId) drafts.set(app.sessionId, ui.editor.value);
}

function restoreDraft(sessionId) {
  ui.editor.value = drafts.get(sessionId) || '';
  autoResizeEditor();
}

function applyRoomResponse(data, isInitialLoad) {
  const switchedServerSide =
    (app.sessionId && data.sessionId && data.sessionId !== app.sessionId) ||
    (app.workspaceId && data.workspaceId && data.workspaceId !== app.workspaceId);

  if (switchedServerSide) {
    saveDraft();
    resetTimelineForRoom();
    restoreDraft(data.sessionId);
  }

  app.workspaceId = data.workspaceId || app.workspaceId;
  app.workspaceName = data.workspaceName || app.workspaceName;
  app.sessionId = data.sessionId || app.sessionId;
  app.epoch = Number(data.epoch || app.epoch || 0);
  app.title = data.title || '新讨论室';
  app.control = Boolean(data.control);
  app.permissionEscalated = Boolean(data.permissionEscalated);
  app.mode = data.mode || 'read-only';
  app.scopeMode = data.scopeMode || 'current';
  app.workspaceCount = Number(data.workspaceCount || 1);
  app.members = Array.isArray(data.memberDetails) ? data.memberDetails : [];

  updateHeaderAndComposer();

  const shouldFollow = isInitialLoad || switchedServerSide || isNearBottom();
  const incoming = Array.isArray(data.messages) ? data.messages : [];
  let added = 0;
  for (const msg of incoming) {
    if (app.messageSeqs.has(msg.seq)) continue;
    app.messageSeqs.add(msg.seq);
    app.messages.push(msg);
    ui.history.append(createMessageElement(msg, false));
    if (!app.oldestSeq || msg.seq < app.oldestSeq) app.oldestSeq = msg.seq;
    if (msg.seq > app.latestSeq) app.latestSeq = msg.seq;
    added += 1;
  }

  if (isInitialLoad || switchedServerSide) {
    app.hasMore = Boolean(data.hasMore);
  }
  ui.btnLoadMore.hidden = !app.hasMore;

  const liveChanged = renderActiveTurns(data.active);
  ui.emptyState.hidden = app.messages.length > 0 || app.activeTurns.length > 0;

  if (shouldFollow && (isInitialLoad || switchedServerSide || added > 0 || liveChanged)) {
    requestAnimationFrame(scrollToBottom);
  } else if (!shouldFollow && added > 0) {
    ui.btnJumpBottom.hidden = false;
  }

  saveRoomCache();
  if (!drawerPrefetched && app.workspaceId) {
    drawerPrefetched = true;
    void prefetchDrawerData();
  }
}

function saveRoomCache() {
  if (!app.workspaceId || !app.sessionId) return;
  const key = `${app.workspaceId}:${app.sessionId}`;
  roomCache.set(key, {
    workspaceId: app.workspaceId,
    workspaceName: app.workspaceName,
    sessionId: app.sessionId,
    title: app.title,
    control: app.control,
    permissionEscalated: app.permissionEscalated,
    mode: app.mode,
    members: app.members,
    messages: app.messages.slice(-120),
    oldestSeq: app.oldestSeq,
    latestSeq: app.latestSeq,
    hasMore: app.hasMore,
  });
  if (roomCache.size > 8) {
    roomCache.delete(roomCache.keys().next().value);
  }
}

function restoreRoomFromCache(workspaceId, sessionId) {
  const cached = roomCache.get(`${workspaceId}:${sessionId}`);
  if (!cached || !cached.messages.length) return false;
  app.title = cached.title || app.title;
  app.workspaceName = cached.workspaceName || app.workspaceName;
  app.messages = [...cached.messages];
  app.messageSeqs.clear();
  const frag = document.createDocumentFragment();
  for (const msg of app.messages) {
    app.messageSeqs.add(msg.seq);
    frag.append(createMessageElement(msg, false));
  }
  app.oldestSeq = cached.oldestSeq;
  app.latestSeq = cached.latestSeq;
  app.hasMore = cached.hasMore;
  ui.history.replaceChildren(frag);
  ui.btnLoadMore.hidden = !app.hasMore;
  ui.emptyState.hidden = true;
  requestAnimationFrame(scrollToBottom);
  return true;
}

async function prefetchDrawerData() {
  const wsId = app.workspaceId;
  if (!wsId || !port) return;
  const jobs = [fetchAndCacheSessions(wsId)];
  if (app.workspaceCount > 1) {
    jobs.push(
      rpc('getWorkspaces')
        .then((wsRes) => {
          if (Array.isArray(wsRes.workspaces)) app.workspaces = wsRes.workspaces;
        })
        .catch(() => {}),
    );
  }
  await Promise.allSettled(jobs);
}

function schedulePoll() {
  clearTimeout(app.pollTimer);
  if (app.paused || !port) return;
  let delay = app.activeTurns.length > 0 ? 1000 : 2400;
  if (app.failures === 1) delay = 700;
  else if (app.failures === 2) delay = 1500;
  else if (app.failures >= 3) delay = 3000;
  app.pollTimer = setTimeout(() => void pollRoom(false), delay);
}

async function pollRoom(forceInitial = false) {
  if (app.polling || app.paused || !port) return;
  app.polling = true;
  clearTimeout(app.pollTimer);
  const isInitial = forceInitial || app.latestSeq === 0;
  try {
    const data = await rpc('getRoom', {
      after: isInitial ? 0 : app.latestSeq,
      limit: 40,
      workspaceId: app.workspaceId,
      sessionId: app.sessionId,
    });
    app.failures = 0;
    showBanner('');
    applyRoomResponse(data, isInitial);
  } catch (err) {
    app.failures += 1;
    if (err.code === 'expired') return;
    if (app.failures === 1 && !isInitial) {
      // Absorb a single transient cellular/DERP jitter silently and retry quickly.
    } else if (app.failures === 2 || isInitial) {
      showBanner('网络波动，正在重连电脑…', false);
    } else {
      showBanner(err.message || '与电脑的连接已中断，正在重试…', true);
    }
  } finally {
    app.polling = false;
    schedulePoll();
  }
}

async function loadOlderMessages() {
  if (app.loadingOlder || !app.hasMore || !app.oldestSeq) return;
  app.loadingOlder = true;
  ui.btnLoadMore.disabled = true;
  ui.btnLoadMore.textContent = '加载中…';
  const prevHeight = ui.scroll.scrollHeight;
  const prevTop = ui.scroll.scrollTop;
  try {
    const data = await rpc('getRoom', {
      before: app.oldestSeq,
      limit: 40,
      workspaceId: app.workspaceId,
      sessionId: app.sessionId,
    });
    const older = Array.isArray(data.messages) ? data.messages : [];
    const frag = document.createDocumentFragment();
    let prepended = 0;
    for (const msg of older) {
      if (app.messageSeqs.has(msg.seq)) continue;
      app.messageSeqs.add(msg.seq);
      frag.append(createMessageElement(msg, false));
      if (!app.oldestSeq || msg.seq < app.oldestSeq) app.oldestSeq = msg.seq;
      prepended += 1;
    }
    if (prepended > 0) {
      app.messages = [...older.filter((m) => m.seq < (app.messages[0]?.seq ?? Infinity)), ...app.messages];
      ui.history.prepend(frag);
      const delta = ui.scroll.scrollHeight - prevHeight;
      ui.scroll.scrollTop = prevTop + delta;
    }
    app.hasMore = Boolean(data.hasMore);
    ui.btnLoadMore.hidden = !app.hasMore;
  } catch (err) {
    showToast(err.message || '加载更早消息失败');
  } finally {
    app.loadingOlder = false;
    ui.btnLoadMore.disabled = false;
    ui.btnLoadMore.textContent = '加载更早消息';
  }
}

async function handleSend() {
  const text = ui.editor.value.trim();
  if (!text || !app.control || app.sending || !app.sessionId) return;
  const key = `${app.sessionId}:${text}`;
  let reqId = pendingSendIds.get(key);
  if (!reqId) {
    reqId = makeUuid();
    pendingSendIds.set(key, reqId);
  }
  app.sending = true;
  autoResizeEditor();
  try {
    await rpc('sendMessage', {
      text,
      id: reqId,
      workspaceId: app.workspaceId,
      sessionId: app.sessionId,
      epoch: app.epoch,
    });
    pendingSendIds.delete(key);
    if (ui.editor.value.trim() === text) {
      ui.editor.value = '';
      saveDraft();
    }
    void pollRoom(false);
  } catch (err) {
    showToast(err.message || '发送失败，请重试');
    if (err.code === 'rejected') void pollRoom(false);
  } finally {
    app.sending = false;
    autoResizeEditor();
  }
}

async function handleStopTurn(turnId, sender) {
  if (!turnId || !app.control) return;
  if (!globalThis.confirm(`停止 ${sender} 的当前回复？`)) return;
  try {
    await rpc('stopTurn', {
      turn: turnId,
      workspaceId: app.workspaceId,
      sessionId: app.sessionId,
      epoch: app.epoch,
    });
    showToast('已发送停止请求');
    void pollRoom(false);
  } catch (err) {
    showToast(err.message || '未能停止任务');
  }
}

function showDrawerEmpty(message) {
  ui.drawerSessionList.dataset.ws = '';
  ui.drawerSessionList.dataset.sig = '';
  ui.drawerSessionList.dataset.active = '';
  const wrap = document.createElement('div');
  wrap.className = 'empty-state';
  const p = document.createElement('p');
  p.className = 'empty-sub';
  p.textContent = message;
  wrap.append(p);
  ui.drawerSessionList.replaceChildren(wrap);
}

function sessionListSignature(sessions) {
  return sessions.map((s) => `${s.id}|${s.title}|${s.messageCount}|${s.updatedAt}|${s.activity}|${s.preview}`).join('\n');
}

function renderSessionList(workspaceId, sessions, workspaceName) {
  ui.drawerWsName.textContent = workspaceName || app.workspaceName || '工作区';
  if (!sessions.length) {
    showDrawerEmpty('该工作区暂无讨论室');
    return;
  }
  const sig = sessionListSignature(sessions);
  const activeKey = workspaceId === app.workspaceId ? app.sessionId : '';
  if (
    ui.drawerSessionList.dataset.ws === workspaceId &&
    ui.drawerSessionList.dataset.sig === sig &&
    ui.drawerSessionList.dataset.active === activeKey
  ) {
    return;
  }
  ui.drawerSessionList.dataset.ws = workspaceId;
  ui.drawerSessionList.dataset.sig = sig;
  ui.drawerSessionList.dataset.active = activeKey;

  const frag = document.createDocumentFragment();
  for (const s of sessions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const isCurrent = workspaceId === app.workspaceId && s.id === app.sessionId;
    btn.className = 'session-item' + (isCurrent ? ' active' : '');

    const top = document.createElement('div');
    top.className = 'session-item-top';
    const title = document.createElement('span');
    title.className = 'session-item-title';
    title.textContent = s.title || '新讨论室';
    top.append(title);

    if (s.activity === 'running') {
      const badge = document.createElement('span');
      badge.className = 'session-item-badge';
      badge.textContent = '进行中';
      top.append(badge);
    }

    btn.append(top);
    if (s.preview) {
      const prev = document.createElement('span');
      prev.className = 'session-item-preview';
      prev.textContent = s.preview;
      btn.append(prev);
    }
    const meta = document.createElement('span');
    meta.className = 'session-item-meta';
    meta.textContent = `${s.messageCount || 0} 条消息` + (s.updatedAt ? ` · ${formatTime(s.updatedAt)}` : '');
    btn.append(meta);

    btn.onclick = () => void handleSwitchSession(workspaceId, s.id);
    frag.append(btn);
  }
  ui.drawerSessionList.replaceChildren(frag);
}

async function fetchAndCacheSessions(workspaceId) {
  const data = await rpc('listSessions', { workspaceId });
  const sessions = Array.isArray(data.sessions) ? data.sessions : [];
  const workspaceName = data.workspaceName || app.workspaceName || '工作区';
  const entry = { workspaceName, sessions };
  sessionsCache.set(workspaceId, entry);
  return entry;
}

async function openDrawer() {
  ui.drawerBackdrop.hidden = false;
  ui.drawer.hidden = false;
  const targetWs = app.workspaceId;
  app.drawerWorkspaceId = targetWs;
  ui.drawerWsName.textContent = app.workspaceName || '工作区';
  ui.drawerWsMeta.textContent = `${app.control ? '可操作' : '仅查看'} · ${permLabel(app.mode)}`;
  renderDrawerWorkspaces();

  const cached = sessionsCache.get(targetWs);
  if (cached) {
    // Show cached sessions immediately (0ms), then silently revalidate in background.
    app.sessions = cached.sessions;
    renderSessionList(targetWs, cached.sessions, cached.workspaceName);
  } else {
    showDrawerEmpty('正在加载讨论室…');
  }

  const reqSeq = ++drawerReqSeq;
  const tasks = [loadDrawerSessions(targetWs, { silent: Boolean(cached), reqSeq })];
  if (app.workspaceCount > 1) {
    tasks.push(
      rpc('getWorkspaces')
        .then((wsRes) => {
          if (reqSeq !== drawerReqSeq || ui.drawer.hidden) return;
          app.workspaces = Array.isArray(wsRes.workspaces) ? wsRes.workspaces : [];
          renderDrawerWorkspaces();
        })
        .catch(() => {}),
    );
  }
  await Promise.allSettled(tasks);
}

function closeDrawer() {
  ui.drawerBackdrop.hidden = true;
  ui.drawer.hidden = true;
}

function renderDrawerWorkspaces() {
  if (app.workspaces.length <= 1) {
    ui.drawerWsSection.hidden = true;
    ui.drawerWsList.replaceChildren();
    return;
  }
  ui.drawerWsSection.hidden = false;
  ui.drawerWsList.replaceChildren();
  for (const ws of app.workspaces) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'ws-chip' + (ws.id === app.drawerWorkspaceId ? ' active' : '');
    chip.textContent = ws.name;
    chip.onclick = () => {
      app.drawerWorkspaceId = ws.id;
      renderDrawerWorkspaces();
      const cached = sessionsCache.get(ws.id);
      if (cached) renderSessionList(ws.id, cached.sessions, cached.workspaceName);
      void loadDrawerSessions(ws.id, { silent: Boolean(cached), reqSeq: ++drawerReqSeq });
    };
    ui.drawerWsList.append(chip);
  }
}

async function loadDrawerSessions(workspaceId, { silent = false, reqSeq = ++drawerReqSeq } = {}) {
  if (!silent) showDrawerEmpty('正在加载讨论室…');
  try {
    const { workspaceName, sessions } = await fetchAndCacheSessions(workspaceId);
    if (reqSeq !== drawerReqSeq || ui.drawer.hidden || app.drawerWorkspaceId !== workspaceId) return;
    app.sessions = sessions;
    renderSessionList(workspaceId, sessions, workspaceName);
  } catch (err) {
    if (!silent && reqSeq === drawerReqSeq && !ui.drawer.hidden) {
      showDrawerEmpty(err.message || '加载失败');
    }
  }
}

async function handleSwitchSession(workspaceId, sessionId) {
  closeDrawer();
  if (workspaceId === app.workspaceId && sessionId === app.sessionId) return;
  saveDraft();
  saveRoomCache();
  try {
    const res = await rpc('switchSession', { workspaceId, sessionId });
    app.workspaceId = res.workspaceId;
    app.workspaceName = res.workspaceName || app.workspaceName;
    app.sessionId = res.sessionId;
    app.epoch = Number(res.epoch || 0);
    app.title = res.title || '新讨论室';
    resetTimelineForRoom();
    restoreDraft(app.sessionId);
    const hadCache = restoreRoomFromCache(app.workspaceId, app.sessionId);
    updateHeaderAndComposer();
    void pollRoom(!hadCache);
  } catch (err) {
    showToast(err.message || '切换会话失败');
  }
}

async function handleCreateSession(targetWorkspaceId) {
  if (!app.control) return;
  closeDrawer();
  saveDraft();
  saveRoomCache();
  ui.btnNewTop.disabled = true;
  ui.btnDrawerNew.disabled = true;
  try {
    const res = await rpc('createSession', {
      workspaceId: targetWorkspaceId || app.workspaceId,
      requestId: makeUuid(),
    });
    app.workspaceId = res.workspaceId;
    app.workspaceName = res.workspaceName || app.workspaceName;
    app.sessionId = res.sessionId;
    app.epoch = Number(res.epoch || 0);
    app.title = res.title || '新讨论室';
    const cached = sessionsCache.get(app.workspaceId);
    if (cached) {
      cached.sessions = [
        { id: app.sessionId, title: app.title, updatedAt: Date.now(), messageCount: 0, preview: '', activity: 'idle' },
        ...cached.sessions.filter((s) => s.id !== app.sessionId),
      ];
    }
    resetTimelineForRoom();
    restoreDraft(app.sessionId);
    updateHeaderAndComposer();
    showToast('已创建新讨论室');
    void pollRoom(true);
  } catch (err) {
    showToast(err.message || '新建讨论室失败');
  } finally {
    ui.btnNewTop.disabled = false;
    ui.btnDrawerNew.disabled = false;
  }
}

// Code-block copy delegation inside rendered Markdown
ui.scroll.addEventListener('click', (event) => {
  const btn = event.target.closest('[data-copy-code]');
  if (!btn) return;
  const pre = btn.closest('.code-block')?.querySelector('pre');
  if (pre) void rpc('copyText', { text: pre.textContent || '' });
});

ui.scroll.addEventListener('scroll', () => {
  if (isNearBottom()) ui.btnJumpBottom.hidden = true;
});

ui.btnJumpBottom.onclick = scrollToBottom;
ui.btnLoadMore.onclick = () => void loadOlderMessages();
ui.btnDrawer.onclick = () => void openDrawer();
ui.btnTitle.onclick = () => void openDrawer();
ui.btnDrawerClose.onclick = closeDrawer;
ui.drawerBackdrop.onclick = closeDrawer;
ui.btnNewTop.onclick = () => void handleCreateSession(app.workspaceId);
ui.btnDrawerNew.onclick = () => void handleCreateSession(app.drawerWorkspaceId || app.workspaceId);
ui.btnDrawerLeave.onclick = () => {
  closeDrawer();
  void rpc('leave', {});
};

ui.editor.addEventListener('compositionstart', () => { app.composing = true; });
ui.editor.addEventListener('compositionend', () => { app.composing = false; });
ui.editor.addEventListener('input', () => {
  saveDraft();
  autoResizeEditor();
});
ui.editor.addEventListener('keydown', (event) => {
  // Never fire send during IME composition; support Ctrl/Cmd+Enter for hardware keyboards
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing && !app.composing) {
    event.preventDefault();
    void handleSend();
  }
});
ui.btnSend.onclick = () => void handleSend();

// Receive native WebMessagePort channel from RoomScreen.java
window.addEventListener('message', (event) => {
  if (event.data !== 'init' || !event.ports || !event.ports[0]) return;
  port = event.ports[0];
  port.onmessage = (msgEv) => {
    let msg;
    try { msg = JSON.parse(msgEv.data); } catch { return; }
    if (msg.event === 'lifecycle') {
      app.paused = msg.detail === 'paused';
      if (app.paused) clearTimeout(app.pollTimer);
      else void pollRoom(app.latestSeq === 0);
      return;
    }
    const waiter = pendingRpcs.get(msg.id);
    if (!waiter) return;
    pendingRpcs.delete(msg.id);
    if (msg.ok) waiter.resolve(msg.data);
    else {
      const err = new Error(msg.error || '请求失败');
      err.code = msg.code || 'error';
      waiter.reject(err);
    }
  };
  void pollRoom(true);
});
