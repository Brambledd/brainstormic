import { matchMentionTrigger } from '../mention-trigger.js';
import {
  apiFetch,
  COMMAND_ITEMS,
  EFFORT_LABELS,
  el,
  escapeAttr,
  getNodeColor,
  PERM_META,
  state,
  toast,
} from './state.js';
import { minimap } from './minimap.js';
import { resolveAgentVisual } from './visuals.js';

let hooks = {
  openNodeStudio: () => {},
  renderContextRibbon: () => {},
  setTokenPopoverOpen: () => {},
  closeNodeStudio: () => {},
  toggleTimelineSearch: () => {},
};

let submitVersion = 0;
let retryDraft;
let routePreview;

export function initComposer(callbacks) {
  hooks = { ...hooks, ...callbacks };
}

export function resizeComposerInput() {
  if (!el.msgInput) return;
  el.msgInput.style.height = 'auto';
  el.msgInput.style.height = `${Math.min(el.msgInput.scrollHeight, 190)}px`;
}

export function renderComposerQuote() {
  if (!el.composerQuote) return;
  const q = state.activeQuote;
  if (!q) {
    el.composerQuote.classList.add('hidden');
    return;
  }
  const seqStr = q.seq != null ? ` #${String(q.seq).padStart(3, '0')}` : '';
  el.composerQuoteTitle.textContent = `↩ 引用 ${q.senderName || ''}${seqStr}`.trim();
  el.composerQuoteTitle.style.color = q.color || 'var(--accent-amber)';
  el.composerQuoteBody.textContent = `「${q.excerpt}」`;
  el.composerQuote.style.setProperty('--quote-color', q.color || 'var(--accent-amber)');
  el.composerQuote.classList.remove('hidden');
}

export function setComposerQuote(quote) {
  state.activeQuote = quote || null;
  renderComposerQuote();
}

export function clearComposerQuote() {
  state.activeQuote = null;
  renderComposerQuote();
}

export function saveSessionDraft(sessionId) {
  if (!sessionId || !el.msgInput) return;
  const text = el.msgInput.value;
  const quote = state.activeQuote ? { ...state.activeQuote } : null;
  if (!text && !quote) {
    state.draftsBySession.delete(sessionId);
  } else {
    state.draftsBySession.set(sessionId, { text, quote });
  }
}

export function restoreSessionDraft(sessionId) {
  if (!el.msgInput) return;
  const saved = sessionId ? state.draftsBySession.get(sessionId) : null;
  el.msgInput.value = saved?.text || '';
  state.activeQuote = saved?.quote ? { ...saved.quote } : null;
  renderComposerQuote();
  resizeComposerInput();
  updatePrimaryButton();
}

export function insertIntoComposer(handle, { focus = true } = {}) {
  if (!el.msgInput) return;
  const cleanHandle = String(handle || '').trim();
  const cur = el.msgInput.value;
  if (cleanHandle) {
    const trimmedStart = cur.trimStart();
    if (!trimmedStart) {
      el.msgInput.value = `${cleanHandle} `;
    } else if (trimmedStart.toLowerCase().startsWith(cleanHandle.toLowerCase())) {
      // Already prefixed with the exact handle; keep existing text intact
      el.msgInput.value = cur;
    } else {
      el.msgInput.value = `${cleanHandle} ${trimmedStart}`;
    }
  }
  resizeComposerInput();
  if (focus) {
    el.msgInput.focus();
    const len = el.msgInput.value.length;
    el.msgInput.setSelectionRange(len, len);
  }
  updatePrimaryButton();
  hooks.renderContextRibbon();
}

export function closeAllPopovers() {
  state.activePopover = null;
  state.mentionRange = null;
  el.mentionPopover.classList.add('hidden');
  el.commandPopover.classList.add('hidden');
  el.permPopover.classList.add('hidden');
  el.presetPopover.classList.add('hidden');
  el.effortPopover?.classList.add('hidden');
  el.briefPopover.classList.add('hidden');
}

function getMentionCandidates(query) {
  const q = (query || '').toLowerCase();
  const agents = state.config?.agents || [];
  const items = [
    {
      id: '__all__',
      handle: '@all',
      name: 'All Enabled',
      desc: '同时唤醒当前所有启用节点并行脑暴',
      color: '#f59e0b',
      enabled: true,
    },
    ...agents.map((a) => ({
      id: a.id,
      handle: a.aliases?.[0] || `@${a.id}`,
      name: a.name,
      avatar: a.avatar || '',
      desc: a.role,
      color: getNodeColor(a.id),
      enabled: a.enabled,
      aliases: a.aliases || [],
    })),
  ];
  if (!q) return items;
  return items.filter(
    (it) =>
      it.handle.toLowerCase().includes(q) ||
      it.name.toLowerCase().includes(q) ||
      it.id.toLowerCase().includes(q) ||
      (it.aliases || []).some((al) => al.toLowerCase().includes(q)),
  );
}

function renderMentionPopover(query) {
  const items = getMentionCandidates(query);
  const fullItems = [
    ...items,
    {
      id: '__connect__',
      handle: '+ 接入新节点',
      name: query ? `接入「${query}」` : 'CLI / HTTP API',
      desc: '打开节点接入工作台，添加本地 CLI 或 OpenAI / DeepSeek / Anthropic API',
      color: '#f59e0b',
      enabled: true,
    },
  ];

  state.activePopover = 'mention';
  state.popoverIndex = Math.max(0, Math.min(state.popoverIndex, fullItems.length - 1));

  el.mentionPopover.innerHTML = `<div class="pop-head">选择节点 · ↑↓ 导航 · ENTER 插入（静音节点将自动启用）</div>`;
  fullItems.forEach((item, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `pop-item ${idx === state.popoverIndex ? 'selected' : ''}`;
    btn.innerHTML = `
      <div class="pop-item-main">
        <div class="pop-item-title">
          <span class="led ${item.id === '__connect__' ? 'led-amber' : item.enabled ? 'led-green' : 'led-off'}"></span>
          ${item.avatar ? `<span>${escapeAttr(item.avatar)}</span>` : ''}
          <span style="color:${item.color}">${escapeAttr(item.handle)}</span>
          <span style="color:var(--text-secondary);font-weight:400">${escapeAttr(item.name)}</span>
        </div>
        <div class="pop-item-sub">${escapeAttr(item.desc)}</div>
      </div>
      <span class="pop-item-tag">${item.id === '__connect__' ? 'STUDIO' : item.enabled ? 'ONLINE' : '唤醒'}</span>
    `;
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      void applyMentionChoice(item);
    });
    el.mentionPopover.appendChild(btn);
  });

  el.mentionPopover.classList.remove('hidden');
  el.commandPopover.classList.add('hidden');
  el.permPopover.classList.add('hidden');
  el.presetPopover.classList.add('hidden');
  el.effortPopover?.classList.add('hidden');
  el.briefPopover.classList.add('hidden');
}

export function openEffortPopover(agent) {
  closeAllPopovers();
  state.activePopover = 'effort';
  const options = state.effortOptionsByAdapter?.[agent.adapter] || ['auto'];
  const cur = agent.reasoningEffort || 'auto';
  el.effortPopover.innerHTML = `<div class="pop-head">${agent.avatar ? `${escapeAttr(agent.avatar)} ` : ''}${escapeAttr(agent.name)} · 随时调节思考强度</div>`;

  for (const eff of options) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `pop-item ${eff === cur ? 'selected' : ''}`;
    btn.innerHTML = `
      <div class="pop-item-main">
        <div class="pop-item-title">${escapeAttr(EFFORT_LABELS[eff] || eff.toUpperCase())}</div>
      </div>
      <span class="pop-item-tag">${eff === cur ? '当前' : ''}</span>
    `;
    btn.addEventListener('click', async () => {
      closeAllPopovers();
      if (eff === cur) return;
      try {
        await apiFetch(`/api/agents/${encodeURIComponent(agent.id)}/effort`, {
          method: 'PATCH',
          body: JSON.stringify({ reasoningEffort: eff }),
        });
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    el.effortPopover.appendChild(btn);
  }
  el.effortPopover.classList.remove('hidden');
}

async function applyMentionChoice(item) {
  if (item.id === '__connect__') {
    if (state.mentionRange) {
      const val = el.msgInput.value;
      el.msgInput.value = val.slice(0, state.mentionRange.start) + val.slice(state.mentionRange.end);
    }
    closeAllPopovers();
    void hooks.openNodeStudio(null);
    return;
  }

  if (item.id !== '__all__' && !item.enabled) {
    try {
      await apiFetch(`/api/agents/${encodeURIComponent(item.id)}/toggle`, { method: 'POST' });
      toast(`已自动唤醒 ${item.name}`);
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  const val = el.msgInput.value;
  if (state.mentionRange) {
    const before = val.slice(0, state.mentionRange.start);
    const after = val.slice(state.mentionRange.end);
    el.msgInput.value = `${before}${item.handle} ${after}`;
    const caret = before.length + item.handle.length + 1;
    el.msgInput.setSelectionRange(caret, caret);
  } else {
    const spacer = val.length === 0 || val.endsWith(' ') || val.endsWith('\n') ? '' : ' ';
    el.msgInput.value = `${val}${spacer}${item.handle} `;
  }
  closeAllPopovers();
  resizeComposerInput();
  el.msgInput.focus();
  updatePrimaryButton();
}

function getCommandCandidates(query) {
  const q = (query || '').toLowerCase();
  if (!q) return COMMAND_ITEMS;
  return COMMAND_ITEMS.filter(
    (c) => c.cmd.toLowerCase().includes(q) || c.title.toLowerCase().includes(q) || c.desc.toLowerCase().includes(q),
  );
}

function renderCommandPopover(query = '') {
  const items = getCommandCandidates(query);
  if (items.length === 0) {
    closeAllPopovers();
    return;
  }
  state.activePopover = 'command';
  state.popoverIndex = Math.max(0, Math.min(state.popoverIndex, items.length - 1));

  el.commandPopover.innerHTML = `<div class="pop-head">能力与协议 · ↑↓ 选择 · ENTER 激活</div>`;
  items.forEach((item, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `pop-item ${idx === state.popoverIndex ? 'selected' : ''}`;
    btn.innerHTML = `
      <div class="pop-item-main">
        <div class="pop-item-title">
          <span style="color:var(--accent-amber)">${escapeAttr(item.cmd)}</span>
          <span>${escapeAttr(item.title)}</span>
        </div>
        <div class="pop-item-sub">${escapeAttr(item.desc)}</div>
      </div>
      <span class="pop-item-tag">${item.tag}</span>
    `;
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      void applyCommandChoice(item);
    });
    el.commandPopover.appendChild(btn);
  });

  el.commandPopover.classList.remove('hidden');
  el.mentionPopover.classList.add('hidden');
  el.permPopover.classList.add('hidden');
  el.presetPopover.classList.add('hidden');
  el.effortPopover?.classList.add('hidden');
  el.briefPopover.classList.add('hidden');
}

async function applyCommandChoice(item) {
  if (el.msgInput.value.trimStart().startsWith('/')) {
    const idx = el.msgInput.value.indexOf('/');
    const space = el.msgInput.value.indexOf(' ', idx);
    el.msgInput.value = space === -1 ? '' : el.msgInput.value.slice(space + 1);
  }
  closeAllPopovers();

  switch (item.id) {
    case 'rt':
      setComposerMode('roundtable');
      break;
    case 'vote':
      setComposerMode('vote');
      break;
    case 'sum':
      try {
        await apiFetch('/api/summarize', { method: 'POST', body: JSON.stringify({}) });
      } catch (err) {
        toast(err.message, 'error');
      }
      break;
    case 'nodes':
      void hooks.openNodeStudio(null);
      break;
    case 'brief':
      openBriefPopover();
      break;
    case 'preset':
      openPresetPopover();
      break;
    case 'perm':
      openPermPopover();
      break;
  }
}

function openPermPopover() {
  closeAllPopovers();
  state.activePopover = 'perm';
  const cur = state.config?.permissionMode || 'read-only';
  el.permPopover.innerHTML = `<div class="pop-head">切换执行权限（下轮即刻生效）</div>`;
  for (const [mode, meta] of Object.entries(PERM_META)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `pop-item ${mode === cur ? 'selected' : ''}`;
    btn.innerHTML = `
      <div class="pop-item-main">
        <div class="pop-item-title">${meta.label} <span style="color:var(--text-muted);font-weight:400">${meta.title}</span></div>
        <div class="pop-item-sub">${meta.desc}</div>
      </div>
      <span class="pop-item-tag">${mode === cur ? '当前' : ''}</span>
    `;
    btn.addEventListener('click', async () => {
      closeAllPopovers();
      if (mode === cur) return;
      try {
        await apiFetch('/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ permissionMode: mode }),
        });
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    el.permPopover.appendChild(btn);
  }
  el.permPopover.classList.remove('hidden');
}

function openPresetPopover() {
  closeAllPopovers();
  state.activePopover = 'preset';
  el.presetPopover.innerHTML = `<div class="pop-head">切换小队角色视角预设</div>`;
  for (const p of state.presets || []) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pop-item';
    btn.innerHTML = `
      <div class="pop-item-main">
        <div class="pop-item-title">${escapeAttr(p.name)}</div>
        <div class="pop-item-sub">${escapeAttr(p.description)}</div>
      </div>
    `;
    btn.addEventListener('click', async () => {
      closeAllPopovers();
      try {
        await apiFetch('/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ presetId: p.id }),
        });
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    el.presetPopover.appendChild(btn);
  }
  el.presetPopover.classList.remove('hidden');
}

function openBriefPopover() {
  closeAllPopovers();
  state.activePopover = 'brief';
  el.briefInput.value = state.pinnedBrief || '';
  el.briefPopover.classList.remove('hidden');
  requestAnimationFrame(() => el.briefInput.focus());
}

export function setComposerMode(mode) {
  state.composerMode = mode;
  el.morphRt.classList.toggle('hidden', mode !== 'roundtable');
  el.morphVote.classList.toggle('hidden', mode !== 'vote');

  if (mode === 'roundtable') {
    el.msgInput.placeholder = '输入圆桌脑暴议题，回车启动「并行盲发 → 交叉质询 → 扇入综合」...';
  } else if (mode === 'vote') {
    renderVoteChips();
    el.msgInput.placeholder = '输入待投票表决的问题，回车后各模型将并行论证并计票...';
  } else {
    el.msgInput.placeholder = '输入议题；打 @ 呼出队友，打 / 呼出圆桌与投票（行首 @队友 将自动接力传球）';
  }
  updatePrimaryButton();
  el.msgInput.focus();
}

function renderVoteChips() {
  el.voteChips.innerHTML = '';
  state.voteOptions.forEach((opt, idx) => {
    const chip = document.createElement('span');
    chip.className = 'vote-chip';
    chip.innerHTML = `<span>${escapeAttr(opt)}</span><button type="button" title="移除">×</button>`;
    chip.querySelector('button').addEventListener('click', () => {
      state.voteOptions.splice(idx, 1);
      renderVoteChips();
    });
    el.voteChips.appendChild(chip);
  });
}

const TOKEN_BOUNDARY_RE = /[\s,.:;!?()[\]{}<>，。！？、：；（）【】《》「」『』〈〉]/u;
const HANDLE_CONTINUATION_RE = /[a-z0-9_.-]/i;
const ALL_MENTION_RE =
  /(?:^|[\s,.:;!?()[\]{}<>，。！？、：；（）【】《》「」『』〈〉])@(?:all|全体)(?=$|[\s,.:;!?()[\]{}<>，。！？、：；（）【】《》「」『』〈〉]|[^a-z0-9_.-])/iu;

function stripFencedCodeBlocks(text) {
  return String(text || '').replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g, '$1');
}

function endsOnBoundary(segment, patternLength) {
  const nextChar = segment[patternLength];
  if (!nextChar) return true;
  if (nextChar === '/' || nextChar === '\\') return false;
  return TOKEN_BOUNDARY_RE.test(nextChar) || !HANDLE_CONTINUATION_RE.test(nextChar);
}

function resolveDraftTargets(text) {
  const agents = (state.config?.agents || []).filter((a) => a.enabled);
  if (agents.length === 0) return [];
  const cleaned = stripFencedCodeBlocks(text);
  if (ALL_MENTION_RE.test(cleaned)) {
    return agents;
  }

  // Build handle table sorted longest-first, mirroring src/core/mention.ts
  const handles = [];
  const seenPat = new Set();
  for (const a of agents) {
    const rawPatterns = [...(a.aliases || []), `@${a.id}`];
    for (const raw of rawPatterns) {
      const normalized = String(raw || '').trim().toLowerCase();
      if (!normalized) continue;
      const pattern = normalized.startsWith('@') ? normalized : `@${normalized}`;
      if (pattern === '@all' || pattern === '@全体' || seenPat.has(pattern)) continue;
      seenPat.add(pattern);
      handles.push({ agent: a, pattern });
    }
  }
  handles.sort((a, b) => b.pattern.length - a.pattern.length);

  const lower = cleaned.toLowerCase();
  const matched = [];
  const seenAgent = new Set();

  for (let i = 0; i < lower.length; i += 1) {
    if (lower[i] !== '@') continue;
    if (i > 0 && HANDLE_CONTINUATION_RE.test(lower[i - 1] || '')) continue;
    const segment = lower.slice(i);
    const hit = handles.find(
      (candidate) => segment.startsWith(candidate.pattern) && endsOnBoundary(segment, candidate.pattern.length),
    );
    if (!hit) continue;
    if (!seenAgent.has(hit.agent.id)) {
      seenAgent.add(hit.agent.id);
      matched.push(hit.agent);
    }
    i += hit.pattern.length - 1;
  }

  if (matched.length > 0) return matched;
  // Mirror fallbackTarget policy
  const policy = state.config?.fallbackTarget || 'last-responder';
  if (policy === 'all') return agents;
  if (policy === 'last-responder') {
    for (let i = (state.messages || []).length - 1; i >= 0; i -= 1) {
      const m = state.messages[i];
      if (m?.role === 'agent' && m.meta?.status !== 'failed' && m.meta?.status !== 'canceled') {
        const found = agents.find((a) => a.id === m.senderId);
        if (found) return [found];
      }
    }
  }
  return agents[0] ? [agents[0]] : [];
}

export function updatePrimaryButton() {
  const busy = state.isBusy || state.activeTurns.size > 0;
  const text = el.msgInput.value.trim();
  const hasText = text.length > 0;

  const chip = document.getElementById('draft-target');
  const targets = resolveDraftTargets(text);
  const names = targets.map(a => a.name).join('、');
  const routing = targets.map(a => state.activeTurns.has(a.id) ? '纸条' : '启动').join('、');
  chip.hidden = state.composerMode !== 'free' || !names;
  chip.textContent = '发给 ' + names;
  chip.title = names + ' · ' + routing + '（点击写入点名）';
  if (text && !chip.hidden && routePreview?.session === state.sessionId &&
      routePreview.text === text && routePreview.routing !== routing) toast('目标状态已变化，当前将' + routing);
  routePreview = { text, routing, session: state.sessionId };
  document.getElementById('stop-all').classList.toggle('hidden', !busy || hasText);
  el.btnPrimaryAction.disabled = !hasText;
  el.btnPrimaryAction.classList.remove('mode-abort', 'mode-steer', 'mode-concurrent', 'mode-inbox');
  const isRoundtable = state.activeProtocol === 'roundtable';
  const isVote = state.activeProtocol === 'vote';
  const allTargetsRunningAside =
    targets.length > 0 && targets.every((a) => state.activeTurns.get(a.id)?.isAside);
  const canForceSteer = busy && hasText && !isVote && (!isRoundtable || allTargetsRunningAside);
  if (el.btnForceSteer) {
    el.btnForceSteer.classList.toggle('hidden', !canForceSteer);
  }

  if (busy) {
    if (hasText) {
      if (isVote) {
        el.btnPrimaryAction.disabled = true;
        el.btnPrimaryAction.textContent = '投票中请等待…';
        el.btnPrimaryAction.title = '投票协议进行中（防锚定独占），请等待完成或点击中止';
        return;
      }
      const busyTargets = targets.filter((a) => state.activeTurns.has(a.id));
      const idleTargets = targets.filter((a) => !state.activeTurns.has(a.id));

      if (idleTargets.length > 0 && busyTargets.length === 0) {
        const name = resolveAgentVisual(idleTargets[0].id).name;
        const label = idleTargets.length === 1 ? name : `${idleTargets.length} 个空闲节点`;
        el.btnPrimaryAction.classList.add('mode-concurrent');
        el.btnPrimaryAction.textContent = isRoundtable ? `⚡ 旁路问 ${label} ↵` : `⚡ 并发问 ${label} ↵`;
        el.btnPrimaryAction.title = isRoundtable
          ? '圆桌旁路并发：可查看运行中圆桌队友实时进度并代你递纸条，不污染圆桌纪要'
          : '不打断正在工作的节点，立即并发唤醒目标并自动共享实时进度';
      } else if (busyTargets.length > 0 && idleTargets.length === 0) {
        const name = resolveAgentVisual(busyTargets[0].id).name;
        const label = busyTargets.length === 1 ? name : `${busyTargets.length} 个节点`;
        el.btnPrimaryAction.classList.add('mode-inbox');
        el.btnPrimaryAction.textContent = isRoundtable ? `📨 给 ${label} 递纸条 ↵` : `📨 递纸条给 ${label} ↵`;
        el.btnPrimaryAction.title = isRoundtable
          ? '不打断当前圆桌进度，通过步间信箱实时投递（收尾未读自动带入下一阶段）'
          : '不打断当前进度，通过步间信箱实时投递给正在工作的节点';
      } else if (busyTargets.length > 0 && idleTargets.length > 0) {
        el.btnPrimaryAction.classList.add('mode-inbox');
        el.btnPrimaryAction.textContent = isRoundtable ? '📨 递纸条 + 旁路问 ↵' : '📨 递纸条 + 并发 ↵';
        el.btnPrimaryAction.title = '忙碌节点走步间信箱，空闲节点立即并发启动';
      } else {
        el.btnPrimaryAction.classList.add('mode-concurrent');
        el.btnPrimaryAction.textContent = '⚡ 并发发送 ↵';
        el.btnPrimaryAction.title = '按目标状态自动并发启动或投递步间信箱';
      }
    } else {
      el.btnPrimaryAction.textContent = '↵ 发送';
      el.btnPrimaryAction.title = '输入消息后发送';
    }
    return;
  }

  if (state.composerMode === 'roundtable') {
    el.btnPrimaryAction.textContent = '启动圆桌 ↵';
  } else if (state.composerMode === 'vote') {
    el.btnPrimaryAction.textContent = '发起投票 ↵';
  } else {
    el.btnPrimaryAction.textContent = '↵ 发送';
  }
  el.btnPrimaryAction.title = 'Enter 发送，Shift+Enter 换行';
}

async function submitComposer(forceMode) {
  const busy = state.isBusy || state.activeTurns.size > 0;
  const text = el.msgInput.value.trim();

  if (!text) return;
  const sentSessionId = state.sessionId;
  const sentToken = ++submitVersion;

  if (busy && state.composerMode !== 'free') return toast('请等当前任务结束后再启动圆桌或投票');
  if (!busy && state.composerMode === 'roundtable') {
    el.msgInput.value = '';
    el.msgInput.style.height = 'auto';
    const rounds = Number(el.rtRounds.value) || 1;
    const synth = el.rtSynth.value || undefined;
    const strict = Boolean(el.rtStrict?.checked);
    setComposerMode('free');
    try {
      await apiFetch('/api/roundtable', {
        method: 'POST',
        body: JSON.stringify({ topic: text, crossRounds: rounds, synthesizerId: synth, strict }),
      });
    } catch (err) {
      if (state.sessionId === sentSessionId && !el.msgInput.value.trim()) {
        el.msgInput.value = text;
        setComposerMode('roundtable');
        resizeComposerInput();
        updatePrimaryButton();
      } else if (state.sessionId !== sentSessionId && !state.draftsBySession.has(sentSessionId)) {
        state.draftsBySession.set(sentSessionId, { text, quote: null });
      }
      toast(err.message, 'error');
    }
    return;
  }

  if (!busy && state.composerMode === 'vote') {
    if (state.voteOptions.length < 2) {
      toast('投票至少需要 2 个选项', 'error');
      return;
    }
    el.msgInput.value = '';
    el.msgInput.style.height = 'auto';
    const opts = [...state.voteOptions];
    setComposerMode('free');
    try {
      await apiFetch('/api/vote', {
        method: 'POST',
        body: JSON.stringify({ question: text, options: opts }),
      });
    } catch (err) {
      if (state.sessionId === sentSessionId && !el.msgInput.value.trim()) {
        el.msgInput.value = text;
        setComposerMode('vote');
        resizeComposerInput();
        updatePrimaryButton();
      } else if (state.sessionId !== sentSessionId && !state.draftsBySession.has(sentSessionId)) {
        state.draftsBySession.set(sentSessionId, { text, quote: null });
      }
      toast(err.message, 'error');
    }
    return;
  }

  const sentQuote = state.activeQuote ? { ...state.activeQuote } : null;
  el.msgInput.value = '';
  el.msgInput.style.height = 'auto';
  clearComposerQuote();
  updatePrimaryButton();
  hooks.renderContextRibbon();
  const mode = forceMode === 'steer' ? 'steer' : 'auto';
  const signature = JSON.stringify([sentSessionId, text, mode, sentQuote]);
  const clientRequestId = retryDraft?.signature === signature ? retryDraft.clientRequestId : (crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-'));
  retryDraft = undefined;
  try {
    await apiFetch('/api/message', {
      method: 'POST',
      body: JSON.stringify({
        text,
        sessionId: sentSessionId,
        clientRequestId,
        mode,
        ...(sentQuote
          ? {
              quote: {
                seq: sentQuote.seq,
                senderId: sentQuote.senderId,
                senderName: sentQuote.senderName,
                excerpt: sentQuote.excerpt,
              },
            }
          : {}),
      }),
    });
  } catch (err) {
    if (state.sessionId === sentSessionId) {
      if (!el.msgInput.value.trim() && submitVersion === sentToken) {
        retryDraft = { signature, clientRequestId };
        el.msgInput.value = text;
        if (sentQuote && !state.activeQuote) setComposerQuote(sentQuote);
        resizeComposerInput();
        updatePrimaryButton();
      } else {
        toast(`发送失败（已保留你新编辑的草稿）：${err.message}`, 'error');
        return;
      }
    } else if (!state.draftsBySession.has(sentSessionId)) {
      state.draftsBySession.set(sentSessionId, { text, quote: sentQuote });
    }
    toast(err.message, 'error');
  }
}

function detectTriggers() {
  const val = el.msgInput.value;
  const caret = el.msgInput.selectionStart ?? val.length;
  const prefix = val.slice(0, caret);

  const slashMatch = /^\s*\/([a-z0-9_-]*)$/i.exec(prefix);
  if (slashMatch && state.composerMode === 'free') {
    state.mentionRange = null;
    state.popoverIndex = 0;
    renderCommandPopover(slashMatch[1] || '');
    return;
  }

  const mentionTrigger = matchMentionTrigger(prefix);
  if (mentionTrigger) {
    state.mentionRange = { start: mentionTrigger.start, end: caret, query: mentionTrigger.query };
    state.popoverIndex = 0;
    renderMentionPopover(mentionTrigger.query);
    return;
  }

  if (state.activePopover === 'mention' || state.activePopover === 'command') {
    closeAllPopovers();
  }
}

export function bindComposerEvents() {
  document.getElementById('draft-target').addEventListener('click', () => {
    const targets = resolveDraftTargets(el.msgInput.value.trim());
    for (const a of targets.reverse()) {
      const handle = a.aliases?.[0] || '@' + a.id;
      if (!el.msgInput.value.includes(handle)) insertIntoComposer(handle);
    }
  });
  document.getElementById('stop-all').addEventListener('click', async () => {
    try {
      await apiFetch('/api/stop', { method: 'POST', body: '{}' });
    } catch (err) { toast(err.message, 'error'); }
  });
  el.btnClearQuote?.addEventListener('click', clearComposerQuote);

  el.msgInput.addEventListener('input', () => {
    resizeComposerInput();
    updatePrimaryButton();
    hooks.renderContextRibbon();
    detectTriggers();
  });

  el.msgInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && e.repeat && !e.shiftKey) { e.preventDefault(); return; }
    if (state.activePopover === 'mention' || state.activePopover === 'command') {
      const items =
        state.activePopover === 'mention'
          ? [
              ...getMentionCandidates(state.mentionRange?.query || ''),
              {
                id: '__connect__',
                handle: '+ 接入新节点',
                name: 'CLI / HTTP API',
                desc: '',
                color: '#f59e0b',
                enabled: true,
              },
            ]
          : getCommandCandidates((/^\s*\/([a-z0-9_-]*)/i.exec(el.msgInput.value) || [])[1] || '');

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        state.popoverIndex = (state.popoverIndex + 1) % Math.max(1, items.length);
        if (state.activePopover === 'mention') renderMentionPopover(state.mentionRange?.query || '');
        else renderCommandPopover((/^\s*\/([a-z0-9_-]*)/i.exec(el.msgInput.value) || [])[1] || '');
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        state.popoverIndex = (state.popoverIndex - 1 + items.length) % Math.max(1, items.length);
        if (state.activePopover === 'mention') renderMentionPopover(state.mentionRange?.query || '');
        else renderCommandPopover((/^\s*\/([a-z0-9_-]*)/i.exec(el.msgInput.value) || [])[1] || '');
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        const chosen = items[state.popoverIndex];
        if (chosen) {
          e.preventDefault();
          if (state.activePopover === 'mention') void applyMentionChoice(chosen);
          else void applyCommandChoice(chosen);
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeAllPopovers();
        return;
      }
    }

    if (e.key === 'Escape' && state.composerMode !== 'free') {
      e.preventDefault();
      setComposerMode('free');
      return;
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (el.msgInput.value.trim()) void submitComposer();
    }
  });

  el.btnPrimaryAction.addEventListener('click', () => void submitComposer('auto'));
  el.btnForceSteer?.addEventListener('click', () => void submitComposer('steer'));

  el.voteOptionInput?.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && e.repeat && !e.shiftKey) { e.preventDefault(); return; }
    if (e.key === 'Enter') {
      e.preventDefault();
      const val = el.voteOptionInput.value.trim();
      if (!val) return;
      if (!state.voteOptions.includes(val)) {
        state.voteOptions.push(val);
        renderVoteChips();
      }
      el.voteOptionInput.value = '';
    }
  });

  document.querySelectorAll('[data-reset-mode]').forEach((btn) => {
    btn.addEventListener('click', () => setComposerMode('free'));
  });
  document.querySelectorAll('[data-close-popovers]').forEach((btn) => {
    btn.addEventListener('click', closeAllPopovers);
  });

  el.btnCmdTrigger.addEventListener('click', (e) => {
    e.stopPropagation();
    if (state.activePopover === 'command') closeAllPopovers();
    else {
      state.popoverIndex = 0;
      renderCommandPopover('');
    }
  });

  el.btnPermTrigger.addEventListener('click', (e) => {
    e.stopPropagation();
    if (state.activePopover === 'perm') closeAllPopovers();
    else openPermPopover();
  });

  el.btnBriefTrigger.addEventListener('click', (e) => {
    e.stopPropagation();
    if (state.activePopover === 'brief') closeAllPopovers();
    else openBriefPopover();
  });

  el.briefStrip.addEventListener('click', (e) => {
    e.stopPropagation();
    openBriefPopover();
  });

  el.btnSaveBrief.addEventListener('click', async () => {
    const val = el.briefInput.value;
    closeAllPopovers();
    try {
      await apiFetch('/api/config', {
        method: 'PATCH',
        body: JSON.stringify({ pinnedBrief: val }),
      });
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  el.btnClearBrief.addEventListener('click', async () => {
    el.briefInput.value = '';
    closeAllPopovers();
    try {
      await apiFetch('/api/config', {
        method: 'PATCH',
        body: JSON.stringify({ pinnedBrief: '' }),
      });
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  el.btnTokenBreakdown?.addEventListener('click', (e) => {
    e.stopPropagation();
    hooks.setTokenPopoverOpen(!state.tokenPopoverOpen);
  });

  document.addEventListener('click', (e) => {
    if (state.tokenPopoverOpen && !e.target.closest('.token-popover-anchor')) {
      hooks.setTokenPopoverOpen(false);
    }
    if (!state.activePopover) return;
    if (!el.composerShell.contains(e.target)) {
      closeAllPopovers();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && e.repeat && !e.shiftKey) { e.preventDefault(); return; }
    if (e.key === 'Escape') {
      if (state.tokenPopoverOpen) {
        hooks.setTokenPopoverOpen(false);
        return;
      }
      if (state.studioOpen) {
        hooks.closeNodeStudio();
        return;
      }
      if (state.activePopover) {
        closeAllPopovers();
        return;
      }
      if (state.searchOpen) {
        hooks.toggleTimelineSearch(false);
      }
    }
  });

  // Highlight agent messages on Minimap when hovering node pills
  el.nodePills?.addEventListener('mouseover', (e) => {
    const pill = e.target.closest('.node-pill[data-agent-id]');
    minimap.setHighlightedAgent(pill ? pill.dataset.agentId : null);
  });
  el.nodePills?.addEventListener('mouseleave', () => {
    minimap.setHighlightedAgent(null);
  });
}
