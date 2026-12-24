import { openLineageMap } from './lineage-map.js';
import { scrollController } from './scroll-controller.js';
import { matchMentionTrigger } from '../mention-trigger.js';
import { crossRoomQuote, openMail, mailTargets } from './room-mail.js';
import {
  apiFetch,
  COMMAND_ITEMS,
  copyToClipboard,
  EFFORT_LABELS,
  effortOptions,
  renderCodexSpeed,
  el,
  escapeAttr,
  formatTokenCount,
  getNodeColor,
  getRoomAgents,
  isAgentInRoom,
  PERM_META,
  resetAgentNativeContext,
  scopeKey,
  state,
  toast,
} from './state.js';
import { minimap } from './minimap.js';
import { bindImages, draftImages, setImages } from './images.js';
import { resolveAgentVisual } from './visuals.js';

let hooks = {
  openNodeStudio: () => {},
  openRolePresets: () => {},
  openGitPanel: () => {},
  openInspectorTab: () => {},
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
  if (el.msgInput.value) el.msgInput.style.height = `${el.msgInput.scrollHeight}px`;
}

export function renderComposerQuote() {
  hooks.renderContextRibbon();
  if (!el.composerQuote) return;
  const q = state.activeQuote;
  if (!q || state.composerMode !== 'free') {
    el.composerQuote.classList.add('hidden');
    return;
  }
  const seqStr = q.seq != null ? ` #${String(q.seq).padStart(3, '0')}` : '';
  el.composerQuoteTitle.textContent = `↩ 引用 ${q.senderName || ''}${seqStr}`.trim();
  if (q.kind === 'abstraction') el.composerQuoteTitle.textContent = '工作流提炼 · ' + q.sources.length + ' 条回答（按预算分配）';
  else if (q.kind === 'note') el.composerQuoteTitle.textContent = '递给 ' + q.senderName;
  else if (q.kind) el.composerQuoteTitle.textContent += q.kind === 'full' ? ' · 完整消息（超预算时截断）' :
    q.kind === 'receipt' ? ' · 跨室回执' : ' · 用户摘录';
  const actions = document.getElementById('quote-actions');
  actions.replaceChildren();
  function action(label, run) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.onclick = run;
    actions.append(button);
  }
  if (q.origin) action('定位原文', () => visitRoom(q.origin, () => locateMessage(q.origin.messageId)));
  else if (q.messageId && q.kind !== 'receipt') action('定位原文', () => locateMessage(q.messageId));
  if (q.expectedAgentId) {
    el.composerQuoteTitle.textContent += q.expectedTurnId ? ' · 本轮纸条' : ' · 定向';
    action('转为普通追问', () => {
      if (q.kind === 'note') { clearComposerQuote(); updatePrimaryButton(); return; }
      delete q.expectedAgentId;
      delete q.expectedTurnId;
      renderComposerQuote();
      updatePrimaryButton();
    });
    for (const [label, intent] of Object.entries({
      找漏洞: '请找出这段观点的漏洞和反例。', 给替代方案: '请给出替代方案并说明取舍。',
      验证可行性: '请评估可行性并列出验证步骤。', 补充: '请补充遗漏的关键点。',
    })) action(label, () => {
      el.msgInput.value += (/\s$/.test(el.msgInput.value) ? '' : ' ') + intent;
      resizeComposerInput();
      updatePrimaryButton();
      el.msgInput.focus();
    });
  }
  el.composerQuoteTitle.style.color = q.color || 'var(--accent-ink)';
  el.composerQuoteBody.textContent = `「${q.excerpt}」`;
  el.composerQuote.style.setProperty('--quote-color', q.color || 'var(--accent-ink)');
  el.composerQuote.classList.remove('hidden');
}

export function setComposerQuote(quote) {
  if (quote && (state.activeQuote || state.composerMode !== 'free')) {
    const effects = [
      state.composerMode !== 'free' && '切回普通消息',
      state.activeQuote && '替换已有引用',
    ].filter(Boolean);
    if (!window.confirm('引用这段内容将' + effects.join('并') + '，继续吗？')) return false;
    setComposerMode('free', false);
  }
  state.activeQuote = quote || null;
  renderComposerQuote();
  return true;
}

export function clearComposerQuote() {
  state.activeQuote = null;
  renderComposerQuote();
}

function composerDraft() {
  return {
    images: draftImages,
    text: el.msgInput.value, quote: state.activeQuote, mode: state.composerMode,
    options: [...state.voteOptions], pendingOption: el.voteOptionInput.value,
    rounds: el.rtRounds.value, strict: el.rtStrict.checked,
    synth: el.rtSynth.value, verifier: el.rtVerifier.value,
  };
}

export function saveSessionDraft(key) {
  if (key) state.draftsBySession.set(key, composerDraft());
}

export function appendDraft(text) {
  const field = el.msgInput;
  field.value += (field.value ? '\n\n' : '') + text;
  field.dispatchEvent(new Event('input', { bubbles: true }));
  field.focus();
  field.setSelectionRange(field.value.length, field.value.length);
}

export function locateMessage(id) {
  const message = state.messages.find(m => m.id === id);
  if (message) scrollController.revealMessage?.(message.seq);
  const card = el.timeline.querySelector('[data-msg-id="' + CSS.escape(id) + '"]');
  if (!card) return toast('原消息已失效，请重新选择');
  card.showFullReplies?.();
  card.classList.add('density-open', 'search-active');
  setTimeout(() => card.classList.remove('search-active'), 2000);
  card.scrollIntoView({ block: 'center' });
}

// The state sync can arrive before the HTTP response. Only the next navigation
// may consume the action, after the destination has restored its own draft.
let pendingVisit;
export async function visitRoom({ workspaceId, sessionId }, onRestore) {
  if (pendingVisit) return toast('正在切换讨论室，请稍候。');
  const visit = { key: scopeKey(workspaceId, sessionId), epoch: state.epoch + 1, onRestore };
  pendingVisit = visit;
  visit.timer = setTimeout(() => {
    if (pendingVisit !== visit) return;
    pendingVisit = null;
    toast('切换讨论室超时，请重试。', 'error');
  }, 15000);
  try {
    await apiFetch('/api/sessions/' + encodeURIComponent(sessionId) + '/load', {
      method: 'POST', body: JSON.stringify({ workspaceId }),
    });
  } catch (err) {
    clearTimeout(visit.timer);
    if (pendingVisit !== visit) return;
    pendingVisit = null;
    toast(err.message, 'error');
  }
}

export function quoteInRoom(quote, workspaceId, sessionId) {
  const workspace = workspaceId === state.workspaceId ? '' : (state.workspaceDisplayPath || state.workspaceName) + ' · ';
  const draft = crossRoomQuote(quote, state.sessionId, workspace + state.sessionTitle);
  return visitRoom({ workspaceId, sessionId }, () => {
    if (state.strictBlind) return toast('严格盲发期间暂停跨室引用。');
    if (!state.executionAvailable || state.workspaceAvailability !== 'ready') return toast('目标讨论室已不可用。');
    if (setComposerQuote(draft)) setComposerMode('free');
  });
}

// Restore only after the new room's agents and verifiers have been rendered.
export function restoreSessionDraft(key) {
  const saved = state.draftsBySession.get(key);
  state.draftsBySession.delete(key);
  el.msgInput.value = saved?.text ?? '';
  state.activeQuote = saved?.quote ?? null;
  state.voteOptions = [...(saved?.options ?? ['方案 A', '方案 B'])];
  el.voteOptionInput.value = saved?.pendingOption ?? '';
  el.rtRounds.value = saved?.rounds ?? '1';
  el.rtStrict.checked = saved?.strict ?? false;
  for (const [select, id] of [[el.rtSynth, saved?.synth], [el.rtVerifier, saved?.verifier]]) {
    if (id && [...select.options].some(o => o.value === id)) select.value = id;
  }
  setImages(saved?.images);
  setComposerMode(saved?.mode ?? 'free', false);
  resizeComposerInput();
  const visit = pendingVisit;
  if (visit) {
    pendingVisit = null;
    clearTimeout(visit.timer);
    if (visit.key === key && visit.epoch === state.epoch) visit.onRestore();
  }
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

export function closeAllPopovers(restoreFocus = false) {
  const prev = state.activePopover;
  state.activePopover = null;
  state.mentionRange = null;
  el.mentionPopover.classList.add('hidden');
  el.commandPopover.classList.add('hidden');
  el.membersPopover?.classList.add('hidden');
  el.btnOpenStudio?.setAttribute('aria-expanded', 'false');
  el.permPopover.classList.add('hidden');
  el.verifyPopover?.classList.add('hidden');
  el.effortPopover?.classList.add('hidden');
  el.healthPopover?.classList.add('hidden');
  el.briefPopover.classList.add('hidden');
  if (restoreFocus && prev === 'catalog') el.btnCmdTrigger.focus({ preventScroll: true });
  if (restoreFocus && prev === 'brief') el.btnBriefTrigger.focus({ preventScroll: true });
  if (restoreFocus && prev === 'members') {
    el.btnOpenStudio?.focus();
  }
  if (restoreFocus && prev === 'effort') {
    const id = el.effortPopover.dataset.agentId;
    el.nodePills.querySelector(`[data-agent-id="${CSS.escape(id)}"] .pill-effort`)?.focus({ preventScroll: true });
  }
  if (restoreFocus && prev === 'health') {
    const id = el.healthPopover.dataset.agentId;
    el.nodePills.querySelector(`[data-agent-id="${CSS.escape(id)}"] .pill-issue`)?.focus({ preventScroll: true });
  }
}

export async function updateRoomMembers(memberIds) {
  if (!state.sessionId) return null;
  const res = await apiFetch(`/api/sessions/${encodeURIComponent(state.sessionId)}/members`, {
    method: 'PUT',
    body: JSON.stringify({ memberIds }),
  });
  if (Array.isArray(res?.memberIds)) {
    state.roomMemberIds = [...res.memberIds];
    state.hasExplicitMembers = true;
  }
  return res;
}

export function renderMembersPopover() {
  if (!el.membersPopover) return;
  const allAgents = state.config?.agents || [];
  const roomAgents = getRoomAgents();
  const roomIds = new Set(roomAgents.map((a) => a.id));
  const protocolLocked = Boolean(state.activeProtocol);

  el.membersPopover.innerHTML = `
    <div class="picker-head">
      <span class="picker-title">编辑本讨论室智能体</span>
      <span>${roomAgents.length}/${allAgents.length}</span>
    </div>
    <div class="picker-list" id="members-popover-list"></div>
    ${
      protocolLocked
        ? '<div class="picker-note">圆桌或投票协议进行中，暂不可增减成员</div>'
        : ''
    }
    <div class="picker-foot">
      <button type="button" class="mini-link" id="btn-members-manage">管理 / 新建智能体…</button>
      <div class="picker-foot-actions">
        <button type="button" class="mini-link" id="btn-members-close">完成</button>
      </div>
    </div>
  `;

  const listEl = el.membersPopover.querySelector('#members-popover-list');
  if (allAgents.length === 0) {
    listEl.innerHTML = '<div class="picker-empty">暂无可用智能体，请先在下方新建或连接</div>';
  } else {
    for (const agent of allAgents) {
      const visual = resolveAgentVisual(agent.id);
      const checked = roomIds.has(agent.id);
      const agentBusy = state.activeTurns.has(agent.id);
      const locked = protocolLocked || (checked && agentBusy);
      const nativeInfo = state.nativeSessions?.[agent.id];
      const nativeBound = Boolean(nativeInfo?.bound);
      const nativeHeavy = (nativeInfo?.cumulativeTokens || 0) >= 500_000;
      const nativeTip = nativeInfo?.cumulativeTokens
        ? `（当前线程累计 ${formatTokenCount(nativeInfo.cumulativeTokens)}）`
        : '';

      const row = document.createElement('div');
      row.className = `picker-row ${locked ? 'disabled' : ''}`;
      row.innerHTML = `
        <label class="picker-row-main" style="cursor:${locked ? 'not-allowed' : 'pointer'}">
          <input type="checkbox" value="${escapeAttr(agent.id)}" ${checked ? 'checked' : ''} ${locked ? 'disabled' : ''} />
          <span class="led ${agentBusy ? 'led-amber led-pulse' : 'led-green'}" style="background:${agentBusy ? '' : visual.color};flex:none"></span>
          <span class="picker-row-name">${escapeAttr(visual.name)}</span>
          <span class="picker-row-meta">${escapeAttr(agent.model || agent.adapter)}</span>
        </label>
        ${agentBusy ? '<span class="picker-row-tag">思考中</span>' : ''}
        ${
          nativeBound && !agentBusy
            ? `<button type="button" class="picker-row-config picker-row-reset ${nativeHeavy ? 'is-heavy' : ''}" title="重置 ${escapeAttr(visual.name)} 原生上下文${escapeAttr(nativeTip)}，下轮轻装开启新线程" aria-label="重置 ${escapeAttr(visual.name)} 原生上下文"><svg class="icon" aria-hidden="true"><use href="#i-refresh"/></svg></button>`
            : ''
        }
        <button type="button" class="picker-row-config" data-act="config" title="配置 ${escapeAttr(visual.name)}" aria-label="配置 ${escapeAttr(visual.name)}">
          <svg class="icon" aria-hidden="true"><use href="#i-pen"/></svg>
        </button>
      `;

      const cb = row.querySelector('input[type="checkbox"]');
      cb.addEventListener('change', async () => {
        const nextChecked = cb.checked;
        const currentIds = new Set(getRoomAgents().map((a) => a.id));
        if (nextChecked) currentIds.add(agent.id);
        else currentIds.delete(agent.id);
        const ordered = allAgents.map((a) => a.id).filter((id) => currentIds.has(id));
        cb.disabled = true;
        try {
          await updateRoomMembers(ordered);
          if (state.activePopover === 'members') renderMembersPopover();
        } catch (err) {
          cb.checked = !nextChecked;
          cb.disabled = locked;
          toast(err.message, 'error');
        }
      });

      row.querySelector('.picker-row-reset')?.addEventListener('click', async (e) => {
        e.stopPropagation();
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          await resetAgentNativeContext(agent.id, visual.name);
          if (state.activePopover === 'members') renderMembersPopover();
        } catch (err) {
          btn.disabled = false;
          toast(err.message, 'error');
        }
      });

      row.querySelector('[data-act="config"]').addEventListener('click', (e) => {
        e.stopPropagation();
        closeAllPopovers(false);
        void hooks.openNodeStudio(agent.id);
      });
      listEl.appendChild(row);
    }
  }

  el.membersPopover.querySelector('#btn-members-manage')?.addEventListener('click', () => {
    closeAllPopovers(false);
    void hooks.openNodeStudio(null);
  });
  el.membersPopover.querySelector('#btn-members-close')?.addEventListener('click', () => {
    closeAllPopovers(true);
  });
}

export function openMembersPopover() {
  closeAllPopovers(false);
  state.activePopover = 'members';
  renderMembersPopover();
  el.membersPopover?.classList.remove('hidden');
  el.btnOpenStudio?.setAttribute('aria-expanded', 'true');
}

function getMentionCandidates(query) {
  const q = (query || '').toLowerCase();
  const agents = getRoomAgents();
  const items = [
    ...(agents.length > 0 && !/^\s*\/(recall|handoff)\s/i.test(el.msgInput.value)
      ? [
          {
            id: '__all__',
            handle: '@all',
            name: '全体成员',
            desc: '同时唤醒当前讨论室所有成员并行脑暴',
            color: '#755e44',
            enabled: true,
          },
        ]
      : []),
    ...agents.map((a) => ({
      id: a.id,
      handle: a.aliases?.[0] || `@${a.id}`,
      name: a.name,
      desc: a.role || a.model || a.adapter || '',
      color: getNodeColor(a.id),
      enabled: true,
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
  const hasGlobal = (state.config?.agents || []).length > 0;
  const fullItems = [
    ...items,
    {
      id: '__edit_members__',
      handle: hasGlobal ? '✎ 编辑智能体' : '+ 添加智能体',
      name: hasGlobal ? '调整本室成员' : '本地 CLI',
      desc: hasGlobal ? '从全局智能体库添加或移出本讨论室' : '选择本机已安装的命令行工具',
      color: '#755e44',
      enabled: true,
    },
  ];

  state.activePopover = 'mention';
  state.popoverIndex = Math.max(0, Math.min(state.popoverIndex, fullItems.length - 1));

  el.mentionPopover.innerHTML = `<div class="pop-head">选择本室成员 · ↑↓ 切换，回车插入</div>`;
  fullItems.forEach((item, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `pop-item ${idx === state.popoverIndex ? 'selected' : ''}`;
    btn.innerHTML = `
      <div class="pop-item-main">
        <div class="pop-item-title">
          <span class="led ${item.id === '__edit_members__' ? 'led-amber' : 'led-green'}"></span>
          <span style="color:${item.color}">${escapeAttr(item.handle)}</span>
          <span style="color:var(--text-secondary);font-weight:400">${escapeAttr(item.name)}</span>
        </div>
        <div class="pop-item-sub">${escapeAttr(item.desc)}</div>
      </div>
      <span class="pop-item-tag">${item.id === '__edit_members__' ? '编排' : '在室'}</span>
    `;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      void applyMentionChoice(item);
    });
    el.mentionPopover.appendChild(btn);
  });

  el.mentionPopover.scrollTop = 0;
  el.mentionPopover.classList.remove('hidden');
  el.commandPopover.classList.add('hidden');
  el.membersPopover?.classList.add('hidden');
  el.permPopover.classList.add('hidden');
  el.verifyPopover?.classList.add('hidden');
  el.effortPopover?.classList.add('hidden');
  el.briefPopover.classList.add('hidden');
}

export function openEffortPopover(agent) {
  closeAllPopovers();
  state.activePopover = 'effort';
  const options = effortOptions(agent.adapter, agent.model);
  const cur = agent.reasoningEffort || 'auto';
  el.effortPopover.dataset.agentId = agent.id;
  el.effortPopover.innerHTML = `<div class="pop-head">${escapeAttr(agent.name)} · 下轮生效</div>`;
  if (agent.adapter === 'codex') {
    const speed = document.createElement('div');
    speed.id = 'effort-codex-speed';
    renderCodexSpeed(speed, agent.model, agent.codexServiceTier, tier =>
      apiFetch(`/api/agents/${encodeURIComponent(agent.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ codexServiceTier: tier }),
      }));
    el.effortPopover.appendChild(speed);
  }
  el.effortPopover.insertAdjacentHTML('beforeend', '<div class="pop-head">思考强度</div>');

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
  el.effortPopover.scrollTop = 0;
  el.effortPopover.querySelector('button:enabled')?.focus({ preventScroll: true });
}

export function openHealthPopover(agent, issue, callbacks = {}) {
  if (!el.healthPopover || !issue) return;
  closeAllPopovers();
  state.activePopover = 'health';
  el.healthPopover.dataset.agentId = agent.id;
  el.healthPopover.innerHTML = '';

  const head = document.createElement('div');
  head.className = 'pop-head';
  head.textContent = `${agent.name} · ${issue.severity === 'error' ? 'CLI 连接异常' : '步间能力待完善'}`;
  el.healthPopover.appendChild(head);

  const msg = document.createElement('div');
  msg.className = 'health-pop-msg';
  msg.textContent = issue.message;
  el.healthPopover.appendChild(msg);

  const actions = document.createElement('div');
  actions.className = 'health-pop-actions';

  const addBtn = (label, primary, handler) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = primary ? 'top-btn top-btn-accent' : 'top-btn';
    btn.textContent = label;
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await handler();
      } finally {
        btn.disabled = false;
      }
    });
    actions.appendChild(btn);
  };

  if (issue.kind === 'cli-error') {
    addBtn('配置路径 / 浏览 CLI', true, () => {
      closeAllPopovers();
      void hooks.openNodeStudio(agent.id);
    });
    addBtn('重新检测', false, async () => {
      closeAllPopovers();
      await callbacks.onRunDoctor?.();
    });
  } else if (issue.kind === 'hook-install') {
    addBtn('一键配置 Hook', true, async () => {
      await callbacks.onInstallHook?.();
      closeAllPopovers();
    });
    addBtn('打开智能体配置', false, () => {
      closeAllPopovers();
      void hooks.openNodeStudio(agent.id);
    });
  } else if (issue.kind === 'codex-trust') {
    addBtn('复制授权命令', true, async () => {
      await copyToClipboard(
        'codex exec --trust --skip-git-repo-check "ok"',
        '已复制授权命令，请在当前工作区终端运行一次后点「重新检测」',
      );
    });
    addBtn('重新检测', false, async () => {
      closeAllPopovers();
      await callbacks.onRunDoctor?.();
    });
  } else if (issue.kind === 'agy-enable') {
    addBtn('复制启用命令', true, async () => {
      await copyToClipboard(
        'agy plugin enable brainstormic-inbox',
        '已复制启用命令，请在终端运行后点「重新检测」',
      );
    });
    addBtn('重新检测', false, async () => {
      closeAllPopovers();
      await callbacks.onRunDoctor?.();
    });
  }

  el.healthPopover.appendChild(actions);
  el.healthPopover.classList.remove('hidden');
  el.healthPopover.querySelector('button:enabled')?.focus({ preventScroll: true });
}

async function applyMentionChoice(item) {
  if (item.id === '__edit_members__' || item.id === '__connect__') {
    if (state.mentionRange && !state.mentionRange.query) {
      const val = el.msgInput.value;
      el.msgInput.value = val.slice(0, state.mentionRange.start) + val.slice(state.mentionRange.end);
    }
    closeAllPopovers();
    if ((state.config?.agents || []).length > 0) openMembersPopover();
    else void hooks.openNodeStudio(null);
    return;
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

const commandSearch = document.getElementById('command-search');
const commandResults = document.getElementById('command-results');

function getCommandCandidates(query) {
  const q = query.trim().replace(/^\//, '').toLowerCase();
  if (!q) return COMMAND_ITEMS;
  const exact = COMMAND_ITEMS.find(item => item.cmd === '/' + q);
  if (exact) return [exact];
  const matches = COMMAND_ITEMS.filter(item =>
    item.cmd.includes(q) || item.title.toLowerCase().includes(q) || item.group.includes(q));
  return matches.length ? matches : COMMAND_ITEMS.filter(item => item.desc.toLowerCase().includes(q));
}

function renderCommandPopover(query = '', mode = 'command') {
  const rooms = mode === 'rooms';
  const searching = mode === 'catalog';
  const items = rooms
    ? mailTargets().filter(s => s.label.toLowerCase().includes(query.toLowerCase()))
        .map(s => ({ to: s.id, cmd: '#', title: s.label, desc: '打开跨室消息，确认后发送' }))
    : getCommandCandidates(query);
  if (!items.length && !searching) {
    closeAllPopovers();
    return;
  }
  if (state.activePopover !== mode) closeAllPopovers();
  state.activePopover = mode;
  state.popoverIndex = 0;
  commandSearch.hidden = !searching;
  commandResults.replaceChildren();
  if (!items.length) commandResults.textContent = '没有匹配的能力';
  let group;
  items.forEach((item, idx) => {
    const label = rooms ? '同工作区讨论室' : item.group;
    if (group !== label) {
      group = label;
      const heading = document.createElement('div');
      heading.className = 'pop-head';
      heading.textContent = group;
      commandResults.appendChild(heading);
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pop-item' + (idx === 0 ? ' selected' : '');
    btn.innerHTML = `
      <div class="pop-item-main">
        <div class="pop-item-title">${escapeAttr(item.title)}</div>
        <div class="pop-item-sub">${escapeAttr(item.desc)}</div>
      </div>
      <span class="pop-item-tag">${escapeAttr(item.cmd)}</span>
    `;
    btn.addEventListener('click', () => void applyCommandChoice(item, searching));
    commandResults.appendChild(btn);
  });
  el.commandPopover.classList.remove('hidden');
  commandResults.scrollTop = 0;
}

// Activate the same button that was displayed, even if room state changed meanwhile.
function navigateChoices(e, list) {
  const buttons = list.querySelectorAll('.pop-item');
  if (!buttons.length) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    buttons[state.popoverIndex]?.classList.remove('selected');
    const step = e.key === 'ArrowDown' ? 1 : -1;
    state.popoverIndex = (state.popoverIndex + step + buttons.length) % buttons.length;
    const selected = buttons[state.popoverIndex];
    selected.classList.add('selected');
    selected.scrollIntoView({ block: 'nearest' });
  } else if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
    const chosen = buttons[state.popoverIndex];
    const editMembers = list === el.mentionPopover && state.popoverIndex === buttons.length - 1;
    if (e.key === 'Tab' && (list !== el.mentionPopover || editMembers)) {
      closeAllPopovers();
      return;
    }
    e.preventDefault();
    if (editMembers && buttons.length === 1) {
      closeAllPopovers();
      toast('未找到匹配的智能体，已保留输入');
      return;
    }
    const bounds = list.getBoundingClientRect();
    const rect = chosen.getBoundingClientRect();
    if (rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1) {
      chosen.scrollIntoView({ block: 'nearest' });
      return;
    }
    chosen.click();
  }
}

async function compactHistory() {
  try {
    await apiFetch('/api/compact', { method: 'POST', body: '{}' });
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function applyCommandChoice(item, searching) {
  if (item.to || item.id === 'mail') {
    closeAllPopovers();
    const query = el.msgInput.value;
    openMail({ write: true, to: item.to, onSent() {
      if (searching || el.msgInput.value !== query) return;
      el.msgInput.value = '';
      resizeComposerInput();
      updatePrimaryButton();
    } });
    return;
  }
  if (!searching) {
    el.msgInput.value = '';
    resizeComposerInput();
    updatePrimaryButton();
  }
  closeAllPopovers();

  switch (item.id) {
    case 'map':
      openLineageMap();
      break;
    case 'workflow':
      updatePrimaryButton();
      hooks.openWorkflow();
      break;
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
    case 'handoff':
    case 'recall': {
      const draft = el.msgInput.value.trimStart();
      const prefix = item.cmd + ' @';
      el.msgInput.value = prefix + (draft.startsWith('@') ? draft.slice(1) : draft ? ' ' + draft : '');
      el.msgInput.focus();
      const caret = draft.startsWith('@') ? el.msgInput.value.length : prefix.length;
      el.msgInput.setSelectionRange(caret, caret);
      el.msgInput.dispatchEvent(new Event('input', { bubbles: true }));
      break;
    }
    case 'compact':
      return compactHistory();
    case 'verify':
      openVerifyPopover();
      break;
    case 'git':
      hooks.openGitPanel();
      break;
    case 'nodes':
      void hooks.openNodeStudio(null);
      break;
    case 'brief':
      openBriefPopover();
      break;
    case 'preset':
      hooks.openRolePresets();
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
      <span class="pop-item-tag">${mode === cur ? (state.permissionSavePending ? '临时 · 重试保存' : '当前') : ''}</span>
    `;
    btn.addEventListener('click', async () => {
      closeAllPopovers();
      if (mode === cur && !state.permissionSavePending) return;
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

function openVerifyPopover() {
  if (!el.verifyPopover) return;
  closeAllPopovers();
  state.activePopover = 'verify';
  const verifiers = state.verifiers || [];
  el.verifyPopover.innerHTML = `<div class="pop-head">选择客观验证器（仅白名单/探测命令）</div>`;
  if (verifiers.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'pop-item';
    empty.innerHTML = `<div class="pop-item-main"><div class="pop-item-title">未探测到验证命令</div><div class="pop-item-sub">可在 config.json 的 verifiers 字段自定义命令</div></div>`;
    el.verifyPopover.appendChild(empty);
  } else {
    for (const v of verifiers) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pop-item';
      btn.innerHTML = `
        <div class="pop-item-main">
          <div class="pop-item-title">${escapeAttr(v.name)}</div>
          <div class="pop-item-sub"><code>${escapeAttr(v.command)}</code></div>
        </div>
        <span class="pop-item-tag">${v.source === 'config' ? '已配置' : '自动探测'}</span>
      `;
      btn.addEventListener('click', async () => {
        closeAllPopovers();
        try {
          await apiFetch('/api/verify', {
            method: 'POST',
            body: JSON.stringify({ verifierId: v.id }),
          });
        } catch (err) {
          toast(err.message, 'error');
        }
      });
      el.verifyPopover.appendChild(btn);
    }
  }
  el.verifyPopover.classList.remove('hidden');
}

const briefDrafts = new Map();

function computeContextTrayMetrics() {
  const latest = (state.messages || []).findLast(m => m.role === 'agent' && m.meta?.diagnostics?.promptSummary);
  const compacted = latest && (latest.seq <= (state.compaction?.upToSeq || 0) ||
    state.messages.findLast(m => m.phase === 'session:compaction')?.seq > latest.seq);
  const summary = compacted ? null : latest?.meta?.diagnostics?.promptSummary;
  const sample = summary?.windowSample || null;
  const ratio = sample && sample.windowTokens > 0 ? sample.usedTokens / sample.windowTokens : 0;
  const dropped = summary?.droppedMessages || 0;
  const roomAgents = getRoomAgents();
  const boundThreads = roomAgents
    .map(agent => {
      const info = state.nativeSessions?.[agent.id];
      if (!info?.bound) return null;
      return {
        agent,
        tokens: info.cumulativeTokens || 0,
        heavy: (info.cumulativeTokens || 0) >= 500_000,
      };
    })
    .filter(Boolean);
  const hasHeavyThread = boundThreads.some(t => t.heavy);
  const needsAttention = ratio >= 0.78 || dropped >= 8 || hasHeavyThread;
  return { latest, summary, sample, ratio, dropped, boundThreads, hasHeavyThread, needsAttention };
}

export function renderContextTray() {
  const metrics = computeContextTrayMetrics();
  const labelEl = document.getElementById('brief-trigger-label');
  const dotEl = document.getElementById('brief-trigger-dot');
  if (labelEl) {
    if (metrics.ratio >= 0.78) {
      labelEl.textContent = `视野 · ${Math.round(metrics.ratio * 100)}%`;
    } else if (metrics.dropped >= 8 || metrics.hasHeavyThread) {
      labelEl.textContent = '视野 · 偏重';
    } else if (state.pinnedBrief) {
      labelEl.textContent = '视野 · 背景';
    } else {
      labelEl.textContent = '视野';
    }
  }
  if (dotEl) {
    dotEl.classList.toggle('hidden', !metrics.needsAttention);
  }
  if (state.activePopover === 'brief') {
    renderContextTraySections(metrics);
  }
}

const trayBrief = document.getElementById('tray-brief');
const trayContext = document.getElementById('tray-context');
const memoryToggle = document.getElementById('tray-memory-toggle');
const compactButton = document.getElementById('tray-compact');

function renderBriefPreview() {
  const draft = briefDrafts.get(scopeKey());
  const text = (draft ?? state.pinnedBrief ?? '').trim().replace(/\s+/g, ' ');
  const preview = text.length > 46 ? text.slice(0, 46) + '…' : text;
  document.getElementById('tray-brief-preview').textContent =
    draft !== undefined ? '未保存 · ' + (preview || '空白') : preview || '未设置';
}

function renderContextTraySections(metrics = computeContextTrayMetrics()) {
  renderBriefPreview();
  const pm = state.projectMemory;
  const enabled = pm?.enabled !== false;
  const scope = state.executionRootId === 'primary' ? '主目录共享' : '仅当前工作树';
  document.getElementById('tray-memory-label').textContent = '项目记忆 · ' + scope +
    (pm?.content?.trim() ? ' · 已加载手写规范' : '');
  memoryToggle.disabled = state.strictBlind || memoryToggle.hasAttribute('aria-busy');
  memoryToggle.classList.toggle('is-on', enabled && !state.strictBlind);
  memoryToggle.setAttribute('aria-pressed', String(enabled && !state.strictBlind));
  memoryToggle.textContent = state.strictBlind ? '盲发期暂停' : enabled ? '已开启' : '已关闭';

  const label = document.getElementById('tray-context-label');
  const percent = Math.round(metrics.ratio * 100) + '%';
  const notices = [];
  if (metrics.dropped) notices.push(`上轮省略 ${metrics.dropped} 条`);
  if (metrics.ratio >= 0.78) notices.push(`窗口占用 ${percent}`);
  if (metrics.hasHeavyThread) notices.push('成员线程偏重');
  label.textContent = notices.length ? notices.join(' · ') : '上下文详情';
  label.classList.toggle('is-warn', metrics.needsAttention);
  compactButton.disabled = state.isBusy || !state.messages.length || state.strictBlind;
  const parts = [`共 ${state.messages.length} 条消息`];
  if (metrics.sample?.windowTokens > 0) {
    parts.push(`占用 ${percent}（${formatTokenCount(metrics.sample.usedTokens)} / ${formatTokenCount(metrics.sample.windowTokens)}）`);
  }
  if (state.compaction?.upToSeq) parts.push(`已压缩至 #${state.compaction.upToSeq}`);
  if (metrics.dropped) parts.push('可用 /recall 按序号补读');
  document.getElementById('tray-window-meta').textContent = parts.join(' · ');

  const thrSec = document.getElementById('tray-threads-sec');
  thrSec.replaceChildren();
  if (!metrics.boundThreads.length) return;
  const thrHead = document.createElement('div');
  thrHead.className = 'tray-sec-head';
  const thrTitle = document.createElement('span');
  thrTitle.className = 'tray-sec-title';
  thrTitle.textContent = '成员原生线程';
  thrHead.append(thrTitle);
  thrSec.append(thrHead);

  const list = document.createElement('div');
  list.className = 'tray-thread-list';
  for (const item of metrics.boundThreads) {
    const visual = resolveAgentVisual(item.agent.id);
    const row = document.createElement('div');
    row.className = 'tray-thread-row';
    const left = document.createElement('span');
    left.className = 'tray-thread-name';
    const dot = document.createElement('span');
    dot.className = 'led';
    dot.style.background = visual.color;
    const nameSpan = document.createElement('span');
    nameSpan.textContent = visual.name;
    const tokSpan = document.createElement('span');
    tokSpan.className = `tray-thread-tok ${item.heavy ? 'is-warn' : ''}`;
    tokSpan.textContent = item.tokens > 0 ? `累计 ${formatTokenCount(item.tokens)}` : '已续聊';
    left.append(dot, nameSpan, tokSpan);

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'mini-link';
    resetBtn.textContent = '重开线程';
    resetBtn.disabled = state.activeTurns.has(item.agent.id);
    resetBtn.addEventListener('click', async () => {
      resetBtn.disabled = true;
      try {
        await resetAgentNativeContext(item.agent.id, visual.name);
        renderContextTray();
      } catch (err) {
        resetBtn.disabled = false;
        toast(err.message, 'error');
      }
    });
    row.append(left, resetBtn);
    list.append(row);
  }
  thrSec.append(list);
}

export function openBriefPopover(edit = false) {
  closeAllPopovers();
  state.activePopover = 'brief';
  el.briefInput.value = briefDrafts.get(scopeKey()) ?? state.pinnedBrief ?? '';
  const metrics = computeContextTrayMetrics();
  // Reorder only on open. Live updates must not move controls or collapse an editor.
  const prioritize = metrics.needsAttention && !edit;
  trayBrief.open = edit;
  trayContext.open = prioritize;
  if (prioritize) trayBrief.before(trayContext);
  else el.briefPopover.append(trayContext);
  renderContextTraySections(metrics);
  el.briefPopover.classList.remove('hidden');
  el.briefPopover.scrollTop = 0;
  const first = prioritize ? trayContext : trayBrief;
  (edit ? el.briefInput : first.querySelector('summary')).focus({ preventScroll: true });
}

export async function appendPinnedBrief(rawText) {
  if (state.strictBlind) return toast('严格盲发期间暂不可修改讨论背景', 'error');
  const key = scopeKey();
  if (!key) return;
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return;
  const snippet = trimmed.length > 1600 ? trimmed.slice(0, 1599) + '…' : trimmed;
  const previous = state.pinnedBrief || '';
  if (previous.includes(snippet)) {
    toast('讨论背景中已包含相同内容', 'info', {
      actions: [{ label: '编辑背景', onClick: () => openBriefPopover() }],
    });
    return;
  }
  const next = previous.trim() ? previous.trim() + '\n\n' + snippet : snippet;
  try {
    await apiFetch('/api/config', {
      method: 'PATCH',
      body: JSON.stringify({ pinnedBrief: next }),
    });
    if (scopeKey() !== key) return;
    briefDrafts.delete(key);
    state.pinnedBrief = next;
    el.briefStripText.textContent = next;
    el.briefStrip.classList.toggle('hidden', !next || state.composerMode !== 'free');
    toast('已钉入本讨论室背景', 'info', {
      actions: [
        { label: '编辑', onClick: () => { if (scopeKey() === key) openBriefPopover(); } },
        {
          label: '撤销',
          onClick: async () => {
            if (scopeKey() !== key) return;
            try {
              await apiFetch('/api/config', {
                method: 'PATCH',
                body: JSON.stringify({ pinnedBrief: previous }),
              });
              if (scopeKey() !== key) return;
              state.pinnedBrief = previous;
              el.briefStripText.textContent = previous;
              el.briefStrip.classList.toggle('hidden', !previous || state.composerMode !== 'free');
              toast('已撤销刚钉入的背景');
            } catch (err) {
              toast(err.message, 'error');
            }
          },
        },
      ],
    });
  } catch (err) {
    toast(err.message, 'error');
  }
}

export function setComposerMode(mode, focus = true) {
  state.composerMode = mode;
  document.getElementById('attach-image').classList.toggle('hidden', mode !== 'free');
  document.getElementById('draft-images').classList.toggle('hidden', mode !== 'free');
  el.morphRt.classList.toggle('hidden', mode !== 'roundtable');
  el.morphVote.classList.toggle('hidden', mode !== 'vote');

  if (mode === 'roundtable') {
    el.msgInput.placeholder = '输入圆桌脑暴议题，回车启动「并行盲发 → 交叉质询 → 扇入综合」...';
  } else if (mode === 'vote') {
    renderVoteChips();
    el.msgInput.placeholder = '输入待投票表决的问题，回车后各模型将并行论证并计票...';
  } else {
    el.msgInput.placeholder = '输入想法，@ 成员，/ 能力';
  }
  updatePrimaryButton();
  renderComposerQuote();
  el.briefStrip.classList.toggle('hidden', !state.pinnedBrief || mode !== 'free');
  if (focus) el.msgInput.focus();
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
  return String(text || '').replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g, block => ' '.repeat(block.length));
}

function endsOnBoundary(segment, patternLength) {
  const nextChar = segment[patternLength];
  if (!nextChar) return true;
  if (nextChar === '/' || nextChar === '\\') return false;
  return TOKEN_BOUNDARY_RE.test(nextChar) || !HANDLE_CONTINUATION_RE.test(nextChar);
}

export function prepareDirectedQuote(quote, agent, turnId) {
  const initial = el.msgInput.value;
  const owner = scopeKey();
  const ranges = [];
  const parsed = resolveDraftTargets(initial, ranges);
  function apply(choice) {
    if (owner !== scopeKey() || initial !== el.msgInput.value) return;
    let next = initial;
    if (choice === 'replace') {
      for (const [i, length] of ranges.slice().reverse()) next = next.slice(0, i) + next.slice(i + length);
    }
    if (choice === 'replace' || (choice !== 'keep' && !parsed.targets.some(a => a.id === agent.id))) {
      next = '@' + agent.id + ' ' + next.trimStart();
    }
    if (choice === 'replace' || choice === 'direct') {
      if ((state.activeTurns.get(agent.id)?.turnId || undefined) !== turnId || !isAgentInRoom(agent.id)) {
        return toast('成员状态已变化，请重新选择');
      }
      quote.expectedAgentId = agent.id;
      quote.expectedTurnId = turnId;
    }
    if (!setComposerQuote(quote)) return;
    el.msgInput.value = next;
    resizeComposerInput();
    setComposerMode('free');
  }
  if (!ranges.length || (!parsed.absentNames.length && parsed.targets.length === 1 && parsed.targets[0].id === agent.id)) {
    return apply('direct');
  }
  const dialog = document.getElementById('pass-conflict');
  dialog.querySelector('[value=keep]').hidden = quote.kind === 'note';
  dialog.querySelector('[value=replace]').textContent = '改为仅发给 ' + agent.name;
  const both = dialog.querySelector('[value=both]');
  both.hidden = Boolean(turnId || parsed.targets.some(a => a.id === agent.id) || parsed.absentNames.length);
  both.textContent = '同时询问 ' + agent.name;
  dialog.returnValue = '';
  dialog.onclose = () => {
    if (['keep', 'replace', 'both'].includes(dialog.returnValue)) apply(dialog.returnValue);
  };
  dialog.showModal();
}

function resolveDraftTargets(text, ranges) {
  const agents = getRoomAgents();
  const allAgents = state.config?.agents || [];
  const cleaned = stripFencedCodeBlocks(text);
  const all = ALL_MENTION_RE.test(cleaned);
  if (all && !ranges) {
    return { targets: agents, absentNames: [] };
  }

  // Build handle table over all global agents so we detect mentions of agents removed from this room.
  const handles = [];
  const seenPat = new Set();
  for (const a of allAgents) {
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
  if (all) handles.push({ pattern: '@all' }, { pattern: '@全体' });
  handles.sort((a, b) => b.pattern.length - a.pattern.length);

  const lower = cleaned.toLowerCase();
  const matched = [];
  const absentNames = [];
  const seenAgent = new Set();

  for (let i = 0; i < lower.length; i += 1) {
    if (lower[i] !== '@') continue;
    if (i > 0 && HANDLE_CONTINUATION_RE.test(lower[i - 1] || '')) continue;
    const segment = lower.slice(i);
    const hit = handles.find(
      (candidate) => segment.startsWith(candidate.pattern) && endsOnBoundary(segment, candidate.pattern.length),
    );
    if (!hit) continue;
    ranges?.push([i, hit.pattern.length]);
    if (hit.agent && !seenAgent.has(hit.agent.id)) {
      seenAgent.add(hit.agent.id);
      if (isAgentInRoom(hit.agent.id)) {
        matched.push(hit.agent);
      } else {
        absentNames.push(hit.agent.name);
      }
    }
    i += hit.pattern.length - 1;
  }

  if (ranges) return { targets: all ? agents : matched, absentNames };
  if (absentNames.length > 0) return { targets: matched, absentNames };
  if (matched.length > 0) return { targets: matched, absentNames: [] };
  if (agents.length === 0) return { targets: [], absentNames: [] };
  // Mirror fallbackTarget policy
  const policy = state.config?.fallbackTarget || 'last-responder';
  if (policy === 'all') return { targets: agents, absentNames: [] };
  if (policy === 'last-responder') {
    for (let i = (state.messages || []).length - 1; i >= 0; i -= 1) {
      const m = state.messages[i];
      if (m?.role === 'agent' && !m.meta?.roomMessageId && m.meta?.status !== 'failed' && m.meta?.status !== 'canceled') {
        const found = agents.find((a) => a.id === m.senderId);
        if (found) return { targets: [found], absentNames: [] };
      }
    }
  }
  return { targets: agents[0] ? [agents[0]] : [], absentNames: [] };
}

function setDirectedAction(action, recipient) {
  const detail = document.createElement('span');
  detail.textContent = ' ' + recipient;
  el.btnPrimaryAction.replaceChildren(action, detail);
}

function directedDraftIssue(text) {
  const quote = state.activeQuote;
  if (state.composerMode !== 'free' || !quote?.expectedAgentId) return '';
  const { expectedAgentId, expectedTurnId } = quote;
  if (state.activeTurns.get(expectedAgentId)?.turnId !== expectedTurnId) {
    return expectedTurnId ? '原任务已结束' : '成员已开始新任务';
  }
  const ranges = [];
  const { targets, absentNames } = resolveDraftTargets(text, ranges);
  if (!ranges.length || absentNames.length || targets.length !== 1 || targets[0].id !== expectedAgentId) {
    return '接收人已变化';
  }
  return '';
}

export function updatePrimaryButton() {
  const busy = state.isBusy || state.activeTurns.size > 0 || state.activeProtocol === 'workflow';
  const text = el.msgInput.value.trim();
  const hasImages = state.composerMode === 'free' && draftImages.length > 0;
  const hasText = hasImages ? draftImages.every(item => item.ready && !item.error) : text.length > 0;
  const suggestion = document.getElementById('mail-suggest');
  const intent = state.composerMode === 'free' && /^(?:请)?(?:帮我)?(问一下|问问|询问|通知|告诉)\s*([^，,：:\n]{1,64})[，,：:]\s*([\s\S]+)$/.exec(text);
  const matches = intent && state.sessions.filter(s => s.id !== state.sessionId && s.worktreeAvailable !== false &&
    s.displayTitle === intent[2].trim());
  suggestion.hidden = hasImages || !matches || matches.length !== 1;
  if (!suggestion.hidden) {
    const mode = ['通知', '告诉'].includes(intent[1]) ? 'notify' : 'ask';
    suggestion.textContent = '起草跨室' + (mode === 'ask' ? '提问' : '通知') + ' → ' + matches[0].displayTitle;
    suggestion.onclick = () => openMail({ to: matches[0].id, mode, text: intent[3], onSent() {
      if (el.msgInput.value.trim() === text) {
        el.msgInput.value = '';
        resizeComposerInput();
        updatePrimaryButton();
      }
    } });
  }

  const chip = document.getElementById('draft-target');
  const { targets, absentNames } = resolveDraftTargets(text);
  const names = targets.map(a => a.name).join('、');
  const routing = targets.map(a => state.activeTurns.has(a.id) ? '纸条' : '启动').join('、');
  if (absentNames.length > 0 && state.composerMode === 'free') {
    chip.hidden = false;
    chip.classList.add('warn');
    chip.textContent = '不在本室: ' + absentNames.join('、');
    chip.title = '所提及成员不在当前讨论室，点击「编辑智能体」可将其加入';
  } else {
    chip.classList.remove('warn');
    chip.hidden = state.composerMode !== 'free' || !names;
    chip.textContent = '发给 ' + names;
    chip.title = names + ' · ' + routing + '（点击写入点名）';
  }
  const curScope = scopeKey();
  const issue = directedDraftIssue(text);
  if (!issue && text && !chip.hidden && absentNames.length === 0 && routePreview?.session === curScope &&
      routePreview.text === text && routePreview.routing !== routing) toast('目标状态已变化，当前将' + routing);
  routePreview = { text, routing, session: curScope };
  const blockedByWorkspace = Boolean(state.removedWorkspace || (state.workspaceAvailability && state.workspaceAvailability !== 'ready'));
  const workflow = state.activeProtocol === 'workflow';
  const isGoal = state.activeProtocol === 'goal';
  document.getElementById('stop-all').classList.toggle('hidden', !busy || (hasText && !workflow && !isGoal));
  el.btnPrimaryAction.disabled = !hasText || blockedByWorkspace;
  el.btnPrimaryAction.classList.remove('mode-abort', 'mode-steer', 'mode-concurrent', 'mode-inbox');
  const isRoundtable = state.activeProtocol === 'roundtable';
  const isVote = state.activeProtocol === 'vote';
  const allTargetsRunningAside =
    targets.length > 0 && targets.every((a) => state.activeTurns.get(a.id)?.isAside);
  const canForceSteer = !state.activeQuote?.expectedAgentId && busy && hasText && !isVote && !workflow && !isGoal && (!isRoundtable || allTargetsRunningAside);
  if (el.btnForceSteer) {
    el.btnForceSteer.classList.toggle('hidden', !canForceSteer);
  }

  if (issue) {
    chip.hidden = false;
    chip.classList.add('warn');
    chip.textContent = issue;
    chip.title = '请核对接收人，或在引用栏转为普通追问';
    el.btnPrimaryAction.disabled = true;
    el.btnPrimaryAction.textContent = '未发送';
    el.btnPrimaryAction.title = chip.title;
    return;
  }
  if (busy) {
    if (hasText) {
      if (workflow) {
        el.btnPrimaryAction.disabled = true;
        el.btnPrimaryAction.textContent = '工作流运行中';
        el.btnPrimaryAction.title = '请等待当前工作流完成或停止本会话';
        return;
      }
      if (isGoal) {
        el.btnPrimaryAction.disabled = blockedByWorkspace;
        el.btnPrimaryAction.classList.add('mode-inbox');
        el.btnPrimaryAction.textContent = '发送插话';
        el.btnPrimaryAction.title = '向自主团队注入监督者补充指令（实时递纸条 + 下轮必读）';
        return;
      }
      if (isVote) {
        el.btnPrimaryAction.disabled = true;
        el.btnPrimaryAction.textContent = '投票中';
        el.btnPrimaryAction.title = '投票协议进行中（防锚定独占），请等待完成或点击中止';
        return;
      }
      const busyTargets = targets.filter((a) => state.activeTurns.has(a.id));
      const idleTargets = targets.filter((a) => !state.activeTurns.has(a.id));

      if (idleTargets.length > 0 && busyTargets.length === 0) {
        const name = resolveAgentVisual(idleTargets[0].id).name;
        const label = idleTargets.length === 1 ? name : `${idleTargets.length} 个空闲节点`;
        el.btnPrimaryAction.classList.add('mode-concurrent');
        setDirectedAction(isRoundtable ? '旁路问' : '并发问', label);
        el.btnPrimaryAction.title = isRoundtable
          ? '圆桌旁路并发：可查看运行中圆桌队友实时进度并代你递纸条，不污染圆桌纪要'
          : '不打断正在工作的节点，立即并发唤醒目标并自动共享实时进度';
      } else if (busyTargets.length > 0 && idleTargets.length === 0) {
        const name = resolveAgentVisual(busyTargets[0].id).name;
        const label = busyTargets.length === 1 ? name : `${busyTargets.length} 个节点`;
        el.btnPrimaryAction.classList.add('mode-inbox');
        setDirectedAction('递纸条', '给 ' + label);
        el.btnPrimaryAction.title = isRoundtable
          ? '不打断当前圆桌进度，通过步间信箱实时投递（收尾未读自动带入下一阶段）'
          : '不打断当前进度，通过步间信箱实时投递给正在工作的节点';
      } else if (busyTargets.length > 0 && idleTargets.length > 0) {
        el.btnPrimaryAction.classList.add('mode-inbox');
        el.btnPrimaryAction.textContent = isRoundtable ? '纸条+旁路' : '纸条+并发';
        el.btnPrimaryAction.title = '忙碌节点走步间信箱，空闲节点立即并发启动';
      } else {
        el.btnPrimaryAction.classList.add('mode-concurrent');
        el.btnPrimaryAction.textContent = '并发发送';
        el.btnPrimaryAction.title = '按目标状态自动并发启动或投递步间信箱';
      }
    } else {
      el.btnPrimaryAction.textContent = '发送';
      el.btnPrimaryAction.title = '输入消息后发送';
    }
    return;
  }

  if (state.composerMode === 'roundtable') {
    el.btnPrimaryAction.textContent = '启动圆桌';
  } else if (state.composerMode === 'vote') {
    el.btnPrimaryAction.textContent = '发起投票';
  } else {
    el.btnPrimaryAction.textContent = '发送';
  }
  el.btnPrimaryAction.title = 'Enter 发送，Shift+Enter 换行';
}

async function submitComposer(forceMode) {
  const busy = state.isBusy || state.activeTurns.size > 0;
  const text = el.msgInput.value.trim();

  const staged = state.composerMode === 'free' ? draftImages : [];
  if (!text && !staged.length) return;
  if (staged.some(item => !item.ready || item.error)) return toast('请等附件读取完成，或移除读取失败的文件。');
  const images = staged.filter(item => item.kind === 'image' && item.src);
  const attachments = staged.filter(item => item.kind !== 'image' && item.data);
  if (state.activeProtocol === 'workflow') return toast('请先等待工作流完成或停止本会话');
  if (state.removedWorkspace) {
    return toast('当前工作区已从列表移除，请先返回启动项目或选择其他工作区。', 'error');
  }
  if (state.workspaceAvailability && state.workspaceAvailability !== 'ready') {
    return toast(state.workspaceAvailabilityReason || '工作区目录不可用，请先重新检测或返回启动项目。', 'error');
  }
  const issue = directedDraftIssue(text);
  if (issue) return toast(issue + '，请核对接收人或转为普通追问。');
  if (forceMode === 'steer' && state.activeQuote?.expectedAgentId) return toast('请先转为普通追问。');
  if (forceMode === 'steer' && !confirm('确认中断当前任务并按新消息重跑？')) return;
  const sentWorkspaceId = state.workspaceId;
  const sentSessionId = state.sessionId;
  const sentScope = scopeKey(sentWorkspaceId, sentSessionId);
  const sentDraft = composerDraft();
  const sentToken = ++submitVersion;

  if (busy && state.composerMode !== 'free') return toast('请等当前任务结束后再启动圆桌或投票');
  if (!busy && state.composerMode === 'roundtable') {
    el.msgInput.value = '';
    el.msgInput.style.height = 'auto';
    const rounds = Number(el.rtRounds.value) || 1;
    const synth = el.rtSynth.value || undefined;
    const strict = Boolean(el.rtStrict?.checked);
    const verifierId = el.rtVerifier?.value || undefined;
    setComposerMode('free');
    try {
      await apiFetch('/api/roundtable', {
        method: 'POST',
        body: JSON.stringify({
          topic: text,
          crossRounds: rounds,
          synthesizerId: synth,
          strict,
          ...(verifierId ? { verifierId } : {}),
        }),
      });
    } catch (err) {
      if (scopeKey() === sentScope && !el.msgInput.value.trim()) {
        el.msgInput.value = text;
        setComposerMode('roundtable');
        resizeComposerInput();
        updatePrimaryButton();
      } else if (scopeKey() !== sentScope && !state.draftsBySession.get(sentScope)?.text) {
        state.draftsBySession.set(sentScope, sentDraft);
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
      if (scopeKey() === sentScope && !el.msgInput.value.trim()) {
        el.msgInput.value = text;
        setComposerMode('vote');
        resizeComposerInput();
        updatePrimaryButton();
      } else if (scopeKey() !== sentScope && !state.draftsBySession.get(sentScope)?.text) {
        state.draftsBySession.set(sentScope, sentDraft);
      }
      toast(err.message, 'error');
    }
    return;
  }

  const sentQuote = state.activeQuote ? { ...state.activeQuote } : null;
  el.msgInput.value = '';
  el.msgInput.style.height = 'auto';
  if (staged.length) setImages();
  clearComposerQuote();
  updatePrimaryButton();
  hooks.renderContextRibbon();
  const mode = forceMode === 'steer' ? 'steer' : 'auto';
  const signature = JSON.stringify([sentWorkspaceId, sentSessionId, text, mode, sentQuote, staged.map(item => item.id)]);
  const clientRequestId = retryDraft?.signature === signature ? retryDraft.clientRequestId : (crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-'));
  retryDraft = undefined;
  try {
    const endpoint = attachments.length
      ? '/api/message/attachments'
      : images.length
        ? '/api/message/images'
        : '/api/message';
    const receipt = await apiFetch(endpoint, {
      method: 'POST',
      body: JSON.stringify({
        text,
        ...(images.length && { images: images.map(item => item.src) }),
        ...(attachments.length && {
          attachments: attachments.map(item => ({
            name: item.name,
            mime: item.mime,
            size: item.size,
            data: item.data,
          })),
        }),
        sessionId: sentSessionId,
        clientRequestId,
        mode,
        ...(sentQuote
          ? {
              expectedAgentId: sentQuote.expectedAgentId,
              expectedTurnId: sentQuote.expectedTurnId,
              quote: sentQuote.kind === 'note' ? undefined : {
                messageId: sentQuote.messageId,
                origin: sentQuote.origin,
                kind: sentQuote.kind,
                sources: sentQuote.sources,
                seq: sentQuote.seq,
                senderId: sentQuote.senderId,
                senderName: sentQuote.senderName,
                excerpt: sentQuote.excerpt,
              },
            }
          : {}),
      }),
    });
    if (receipt.quoteTruncated && sentScope === scopeKey()) toast('引文超出上下文预算，已保留首尾并标注省略');
  } catch (err) {
    if (scopeKey() === sentScope) {
      if (!el.msgInput.value.trim() && !draftImages.length && submitVersion === sentToken) {
        retryDraft = { signature, clientRequestId };
        el.msgInput.value = text;
        if (staged.length) setImages(staged);
        if (sentQuote && !state.activeQuote) setComposerQuote(sentQuote);
        resizeComposerInput();
        updatePrimaryButton();
      } else {
        toast(`发送失败（已保留你新编辑的草稿）：${err.message}`, 'error');
        return;
      }
    } else if (!state.draftsBySession.get(sentScope)?.text && !state.draftsBySession.get(sentScope)?.images?.length) {
      state.draftsBySession.set(sentScope, sentDraft);
    }
    toast(err.message, 'error');
  }
}

function detectTriggers() {
  const val = el.msgInput.value;
  const caret = el.msgInput.selectionStart ?? val.length;
  const prefix = val.slice(0, caret);

  if (state.composerMode === 'free' && /^#[^#\s]*$/.test(val) && caret === val.length) {
    renderCommandPopover(val.slice(1), 'rooms');
    return;
  }

  const slashMatch = /^\s*\/([\p{L}\p{N}_-]*)$/u.exec(val);
  if (slashMatch && caret === val.length && state.composerMode === 'free') {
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

  if (['mention', 'command', 'rooms'].includes(state.activePopover)) {
    closeAllPopovers();
  }
}

export function bindComposerEvents() {
  bindImages(updatePrimaryButton);
  // Reflow a draft when the sidebars or delivery controls change the available width.
  let inputWidth = el.msgInput.clientWidth;
  new ResizeObserver(() => {
    if (el.msgInput.clientWidth === inputWidth) return;
    inputWidth = el.msgInput.clientWidth;
    resizeComposerInput();
  }).observe(el.msgInput);

  document.getElementById('draft-target').addEventListener('click', () => {
    const { targets, absentNames } = resolveDraftTargets(el.msgInput.value.trim());
    if (absentNames.length > 0) {
      openMembersPopover();
      return;
    }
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
  el.btnClearQuote?.addEventListener('click', () => { clearComposerQuote(); updatePrimaryButton(); });

  el.msgInput.addEventListener('input', () => {
    resizeComposerInput();
    updatePrimaryButton();
    hooks.renderContextRibbon();
    detectTriggers();
  });

  el.msgInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && e.repeat && !e.shiftKey) { e.preventDefault(); return; }
    if (['mention', 'command', 'rooms'].includes(state.activePopover)) {
      navigateChoices(e, state.activePopover === 'mention' ? el.mentionPopover : commandResults);
      if (e.defaultPrevented || e.key === 'Tab') return;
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
      void submitComposer();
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

  el.btnOpenStudio?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (state.activePopover === 'members') closeAllPopovers(false);
    else openMembersPopover();
  });

  el.btnCmdTrigger.addEventListener('click', (e) => {
    e.stopPropagation();
    if (state.activePopover === 'catalog') return closeAllPopovers(true);
    commandSearch.value = '';
    renderCommandPopover('', 'catalog');
    commandSearch.focus({ preventScroll: true });
  });
  commandSearch.addEventListener('input', () => renderCommandPopover(commandSearch.value, 'catalog'));
  commandSearch.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229 || (e.key === 'Enter' && e.repeat)) return;
    if (e.key !== 'Tab') navigateChoices(e, commandResults);
  });
  el.msgInput.addEventListener('focus', () => {
    if (state.activePopover === 'catalog') closeAllPopovers();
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
    openBriefPopover(true);
  });

  trayBrief.addEventListener('toggle', () => {
    if (trayBrief.open && state.activePopover === 'brief' &&
        document.activeElement === trayBrief.querySelector('summary')) el.briefInput.focus();
  });
  el.briefInput.addEventListener('input', () => {
    briefDrafts.set(scopeKey(), el.briefInput.value);
    renderBriefPreview();
  });

  memoryToggle.addEventListener('click', async () => {
    memoryToggle.setAttribute('aria-busy', 'true');
    memoryToggle.disabled = true;
    try {
      await apiFetch('/api/memory/toggle', {
        method: 'POST',
        body: JSON.stringify({ enabled: state.projectMemory?.enabled === false }),
      });
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      memoryToggle.removeAttribute('aria-busy');
      memoryToggle.disabled = state.strictBlind;
    }
  });
  document.getElementById('tray-memory-manage').addEventListener('click', () => {
    closeAllPopovers();
    hooks.openInspectorTab('panel-memory');
  });
  compactButton.addEventListener('click', () => {
    closeAllPopovers();
    void compactHistory();
  });

  async function saveBrief(clear) {
    const key = scopeKey();
    const text = el.briefInput.value;
    if (clear && (text || state.pinnedBrief) && !window.confirm('清空本讨论室的约束及未保存草稿？')) return;
    const previous = briefDrafts.get(key);
    closeAllPopovers();
    try {
      await apiFetch('/api/config', {
        method: 'PATCH',
        body: JSON.stringify({ pinnedBrief: clear ? '' : text }),
      });
      if (briefDrafts.get(key) === previous) briefDrafts.delete(key);
    } catch (err) {
      toast(err.message, 'error');
    }
  }
  el.btnSaveBrief.addEventListener('click', () => void saveBrief(false));
  el.btnClearBrief.addEventListener('click', () => void saveBrief(true));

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
      if (el.gitDialog?.open) return;
      if (state.tokenPopoverOpen) {
        hooks.setTokenPopoverOpen(false);
        return;
      }
      if (state.studioOpen) {
        hooks.closeNodeStudio();
        return;
      }
      if (state.activePopover) {
        closeAllPopovers(true);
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
