import { minimap } from './minimap.js';
import { bindFilePreview, takeFileOrigin } from './file-preview.js';
import { apiFetch, confirmImpact, viewParams, copyToClipboard, el, escapeAttr, formatCompactSessionTime, getNodeColor, getRoomAgents, state, toast } from './state.js';
import { resolveAgentVisual } from './visuals.js';
import {
  bindWorkspaceEvents,
  chooseWorkspace,
  getRememberedMembersForWorkspace,
  initWorkspaces,
  renderWorkspaceGroupedList,
  saveRememberedMembersForWorkspace,
  selectWorkspace,
} from './workspaces.js';
import { previewWorktree } from './worktrees.js';

let hooks = {
  openNodeStudio: () => {},
  openEffortPopover: () => {},
  insertIntoComposer: () => {},
  onRightModeChange: () => {},
};

export function initInspector(callbacks) {
  hooks = { ...hooks, ...callbacks };
}

export function syncDrawerBackdrop() {
  if (!el.drawerBackdrop) return;
  const isMobile = typeof window !== 'undefined' && window.innerWidth <= 960;
  const leftOpen = !el.workspace.classList.contains('left-collapsed');
  const rightOpen = state.rightPanelMode !== 'closed';
  el.btnToggleRight?.setAttribute('aria-expanded', String(state.rightPanelMode === 'inspector'));
  el.btnToggleGit?.setAttribute('aria-expanded', String(state.rightPanelMode === 'git'));
  el.drawerBackdrop.classList.toggle('hidden', !(isMobile && (leftOpen || rightOpen)));
}

export function setRightPanelMode(mode, { persistDesktop = true } = {}) {
  const prev = state.rightPanelMode;
  const next = mode === 'inspector' || mode === 'git' ? mode : 'closed';
  if (next === 'inspector') {
    state.lastInspectorOpen = true;
  } else if (next === 'closed' && prev === 'inspector') {
    state.lastInspectorOpen = false;
  }

  const origin = prev === 'inspector' && next !== prev ? takeFileOrigin() : null;
  state.rightPanelMode = next;
  el.workspace.dataset.rightMode = next;
  if (next !== 'closed' && typeof window !== 'undefined' && window.innerWidth <= 960) {
    el.workspace.classList.add('left-collapsed');
    el.btnToggleLeft?.classList.remove('active');
  }
  el.workspace.classList.toggle('right-collapsed', next === 'closed');
  el.btnToggleRight?.classList.toggle('active', next === 'inspector');
  el.btnToggleGit?.classList.toggle('active', next === 'git');
  if (el.gitRail) el.gitRail.hidden = next !== 'git';

  if (persistDesktop && typeof window !== 'undefined' && window.innerWidth > 960 && next !== 'git') {
    localStorage.setItem('bs.rightOpen', next === 'inspector' ? '1' : '0');
  }
  syncDrawerBackdrop();
  if (prev !== next) {
    hooks.onRightModeChange(next, prev);
    if (next === 'closed' && origin) origin.focus({ preventScroll: true });
  }
}

function closeMobileSessions() {
  if (window.innerWidth > 960) return;
  el.workspace.classList.add('left-collapsed');
  el.btnToggleLeft.classList.remove('active');
  syncDrawerBackdrop();
}

export function restoreLayout() {
  const isMobile = typeof window !== 'undefined' && window.innerWidth <= 960;
  const savedLeft = localStorage.getItem('bs.leftCollapsed');
  const leftCollapsed = isMobile || savedLeft === '1';
  const savedRightOpen = localStorage.getItem('bs.rightOpen') === '1';
  state.lastInspectorOpen = isMobile ? false : savedRightOpen;
  el.workspace.classList.toggle('left-collapsed', leftCollapsed);
  el.btnToggleLeft.classList.toggle('active', !leftCollapsed);
  const nextMode =
    !isMobile && state.rightPanelMode === 'git'
      ? 'git'
      : isMobile
        ? 'closed'
        : savedRightOpen
          ? 'inspector'
          : 'closed';
  setRightPanelMode(nextMode, { persistDesktop: false });
}

export function setInspectorOpen(open) {
  setRightPanelMode(open ? 'inspector' : 'closed');
}

const activityLabels = {
  running: '运行中', waiting: '等待写入', completed: '已完成', failed: '失败', canceled: '已中止',
};

function buildSessionCard(s, { workspaceId = state.workspaceId, isCurrentWorkspace = true, isActive = false } = {}) {
  const isRenaming = isCurrentWorkspace && state.renamingSessionId === s.id;
  const item = document.createElement('div');
  item.className = `session-item ${isActive ? 'active' : ''}`;

  const activity =
    s.activity === 'waiting' && s.waitingInfo?.blockerAgentName
      ? `等待 ${s.waitingInfo.blockerAgentName}`
      : activityLabels[s.activity];
  const dotIds = s.participants?.length ? s.participants : (s.memberIds || []);
  const dotsHtml = dotIds
    .map((pid) => `<span class="session-dot" style="background:${getNodeColor(pid)}"></span>`)
    .join('');

  if (isRenaming) {
    item.innerHTML = `
      <input type="text" class="session-rename-input" value="" placeholder="输入会话标题..." />
      <div class="session-item-meta"><span>ENTER 保存 · ESC 取消</span></div>
    `;
    const input = item.querySelector('.session-rename-input');
    input.value = s.displayTitle || '';
    const commit = async () => {
      const nextTitle = input.value.trim();
      state.renamingSessionId = null;
      if (nextTitle && nextTitle !== s.displayTitle) {
        try {
          await apiFetch(`/api/sessions/${encodeURIComponent(s.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ title: nextTitle }),
          });
        } catch (err) {
          toast(err.message, 'error');
        }
      } else {
        renderSessionList();
      }
    };
    input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        void commit();
      } else if (e.key === 'Escape') {
        state.renamingSessionId = null;
        renderSessionList();
      }
    });
    input.addEventListener('blur', () => void commit());
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
    return item;
  }

  const actionsHtml = isCurrentWorkspace
    ? `
      <button type="button" class="sess-act-btn" data-act="copy-id" title="复制 Session ID"><svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg></button>
      <button type="button" class="sess-act-btn" data-act="rename" title="重命名"><svg class="icon" aria-hidden="true"><use href="#i-pen"/></svg></button>
      <button type="button" class="sess-act-btn danger" data-act="delete" title="删除"><svg class="icon" aria-hidden="true"><use href="#i-trash"/></svg></button>
    `
    : `<button type="button" class="sess-act-btn" data-act="copy-id" title="复制 Session ID"><svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg></button>`;

  item.innerHTML = `
    <div class="session-item-top"><svg class="icon" aria-hidden="true"><use href="#i-chat"/></svg>
      <div class="session-item-title"></div>
      ${s.mailUnread ? '<span class="mail-badge">' + Number(s.mailUnread) + ' 未读</span>' : ''}
      <div class="session-item-actions">${actionsHtml}</div>
    </div>
    <div class="session-item-preview"></div>
    <div class="session-item-meta">
      ${activity ? `<span class="session-activity ${s.activity}">${activity}</span>` : `<span class="session-dots">${dotsHtml}</span>`}
      ${s.executionRootId && s.executionRootId !== 'primary' ? `<span class="session-wt-badge${s.worktreeAvailable === false ? ' removed' : ''}" title="${escapeAttr(s.worktreeBranch || s.executionRootId)}">${escapeAttr((s.worktreeBranch || s.executionRootId).replace(/^brainstormic\//, ''))}${s.worktreeAvailable === false ? '·已移除' : ''}</span>` : ''}
      <span>${s.forkedFrom ? `⑂ #${String(s.forkedFrom.seq).padStart(3, '0')} · ` : ''}${s.messageCount || 0}条 · ${formatCompactSessionTime(s.updatedAt)}</span>
    </div>
  `;
  item.tabIndex = 0;
  item.addEventListener('keydown', (event) => {
    if (event.target === item && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      item.click();
    }
  });
  item.title = `Session ID: ${s.id}`;
  item.querySelector('.session-item-title').textContent = s.displayTitle || '新讨论室';
  item.querySelector('.session-item-preview').textContent = s.messageCount ? s.preview || '' : '';

  item.addEventListener('click', async (e) => {
    const actBtn = e.target.closest('[data-act]');
    if (actBtn) {
      e.stopPropagation();
      const act = actBtn.getAttribute('data-act');
      if (act === 'copy-id') {
        void copyToClipboard(s.id, `已复制 Session ID：${s.id}`);
      } else if (act === 'rename' && isCurrentWorkspace) {
        state.renamingSessionId = s.id;
        renderSessionList();
      } else if (act === 'delete' && isCurrentWorkspace) {
        const busy = s.activity === 'running' || s.activity === 'waiting' || (isActive && state.isBusy);
        const details = [
          (s.displayTitle || '新讨论室') + ' · ' + (s.messageCount || 0) + ' 条消息',
          s.id, '将永久删除本讨论室及其聊天记录。',
        ];
        if (busy) details.push('进行中的任务也会中止。');
        if (s.hasMail) details.push('双方信箱中的关联记录会被清除，其他讨论室已生成的回答仍会保留。');
        if (!await confirmImpact('删除讨论室？', details.join('\n'), '永久删除')) return;
        try {
          await apiFetch(`/api/sessions/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
        } catch (err) {
          toast(err.message, 'error');
        }
      }
      return;
    }
    if (isCurrentWorkspace && s.id === state.sessionId) return closeMobileSessions();
    if (!isCurrentWorkspace && workspaceId) {
      await selectWorkspace(workspaceId, s.id);
      return;
    }
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(s.id)}/load`, {
        method: 'POST',
        body: JSON.stringify(workspaceId ? { workspaceId } : {}),
      });
      closeMobileSessions();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  return item;
}

export function renderSessionList() {
  el.btnAddWorkspace?.classList.toggle('hidden', !state.workspacesEnabled);

  if (state.workspacesEnabled && Array.isArray(state.workspaces) && state.workspaces.length > 0) {
    renderWorkspaceGroupedList({ renderSessionCard: buildSessionCard });
    return;
  }

  const filter = state.sessionFilter.trim().toLowerCase();
  const list = [];
  const seen = new Set();

  for (const s of state.sessions || []) {
    seen.add(s.id);
    if (s.id === state.sessionId) {
      list.push({
        ...s,
        displayTitle: state.sessionTitle || s.displayTitle || '新讨论室',
        executionRootId: state.executionRootId || s.executionRootId,
        ...(state.worktree
          ? { worktreeBranch: state.worktree.branch, worktreeAvailable: state.worktree.available }
          : {}),
      });
    } else {
      list.push(s);
    }
  }
  if (state.sessionId && !seen.has(state.sessionId)) {
    list.unshift({
      id: state.sessionId,
      displayTitle: state.sessionTitle || '新讨论室',
      preview: '尚无对话内容',
      messageCount: state.messages.length,
      participants: [],
      updatedAt: Date.now(),
      executionRootId: state.executionRootId || 'primary',
      ...(state.worktree
        ? { worktreeBranch: state.worktree.branch, worktreeAvailable: state.worktree.available }
        : {}),
    });
  }

  const filtered = filter
    ? list.filter(
        (s) =>
          (s.displayTitle || '').toLowerCase().includes(filter) ||
          (s.messageCount ? s.preview || '' : '').toLowerCase().includes(filter) ||
          s.id.toLowerCase().includes(filter),
      )
    : list;

  el.sessionList.innerHTML = '';
  if (filtered.length === 0) {
    el.sessionList.innerHTML = '<div class="session-empty">没有匹配的会话记录</div>';
    return;
  }

  for (const s of filtered) {
    el.sessionList.appendChild(
      buildSessionCard(s, {
        workspaceId: state.workspaceId,
        isCurrentWorkspace: true,
        isActive: s.id === state.sessionId,
      }),
    );
  }
}

function scrollMembers(event) {
  // Keep native trackpad, Shift+wheel and zoom gestures intact.
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.deltaX || !event.deltaY) return;
  const list = event.currentTarget;
  const end = list.scrollWidth - list.clientWidth;
  if (end <= 0 || (event.deltaY < 0 ? list.scrollLeft <= 0 : list.scrollLeft >= end)) return;
  const unit = event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? list.clientWidth
    : event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 24 : 1;
  event.preventDefault();
  list.scrollLeft += event.deltaY * unit;
}

function updateMemberEdges() {
  const list = el.nodePills;
  list.classList.toggle('more-left', list.scrollLeft > 0);
  list.classList.toggle('more-right', list.scrollLeft + list.clientWidth < list.scrollWidth - 1);
}

export function renderNodesAndInspector() {
  if (!state.config) return;
  const allAgents = state.config.agents || [];
  const agents = getRoomAgents();
  el.agentCount.textContent = String(allAgents.length);
  el.doctorResults.replaceChildren();
  if (!el.presetsPopulated && state.presets?.length) {
    for (const preset of state.presets) el.cfgPreset.add(new Option(preset.name, preset.id));
    el.presetsPopulated = true;
  }
  el.cfgFallback.value = state.config.fallbackTarget;
  if (el.cfgConcurrency) {
    el.cfgConcurrency.value = state.workspaceConcurrency || state.config.workspaceConcurrency || 'shared';
  }
  if (el.concurrencyLegacyHint) {
    const showLegacyHint =
      !state.workspaceConcurrencyExplicit &&
      (state.workspaceConcurrency || state.config.workspaceConcurrency) === 'serial';
    el.concurrencyLegacyHint.classList.toggle('hidden', !showLegacyHint);
  }
  if (!el.cfgHops.matches(':active')) {
    el.cfgHops.value = String(state.config.maxAutoHops);
    el.cfgHopsVal.textContent = el.cfgHops.value;
  }
  const memberOffset = el.nodePills.scrollLeft;
  const members = document.createDocumentFragment();
  const synth = el.rtSynth.value;
  el.rtSynth.innerHTML = '';
  if (el.inspAgentRoles) el.inspAgentRoles.innerHTML = '';

  for (const agent of agents) {
    const visual = resolveAgentVisual(agent.id);
    const color = visual.color;
    const activeTurn = state.activeTurns.get(agent.id);
    const doctor = state.doctorById.get(agent.id);

    const ledClass = activeTurn
      ? 'led-amber led-pulse'
      : doctor && !doctor.ok
        ? 'led-red'
        : 'led-green';

    const pill = document.createElement('div');
    pill.className = `node-pill ${activeTurn ? 'running' : ''}`;
    pill.dataset.agentId = agent.id;
    pill.style.setProperty('--node-color', color);
    const docTag = doctor ? (doctor.ok ? `(${doctor.version || 'ready'})` : '(离线)') : '';
    const effort = agent.reasoningEffort || 'auto';
    const effOptions = state.effortOptionsByAdapter?.[agent.adapter] || ['auto'];
    const showEffortBadge = effOptions.length > 1;
    const shiftHint = visual.colorAutoShifted ? `\n[色彩避让] 与「${visual.conflictWithName}」配置同色，已自动区分显示` : '';
    pill.title = `${agent.name} ${docTag} ${agent.model ? `[${agent.model}] ` : ''}— 单击 @ 提及 · 右键配置智能体\n${agent.role || ''}${shiftHint}${doctor?.detail ? `\n${doctor.detail}` : ''}`;

    const effortHtml = showEffortBadge
      ? `<button type="button" class="pill-effort ${effort === 'auto' ? 'is-auto' : ''}" title="调整思考强度 · ${escapeAttr(effort)}">${effort === 'auto' ? '<svg class="icon" aria-hidden="true"><use href="#i-down"/></svg>' : escapeAttr(effort)}</button>`
      : '';
    pill.innerHTML = `<button type="button" class="node-toggle"><span class="led ${ledClass}"></span><span>${escapeAttr(agent.name)}</span></button>${effortHtml}`;

    pill.addEventListener('click', (e) => {
      if (e.target.closest('.pill-effort')) {
        e.stopPropagation();
        hooks.openEffortPopover(agent);
        return;
      }
      hooks.insertIntoComposer(visual.handle, { focus: true });
    });
    pill.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      void hooks.openNodeStudio(agent.id);
    });
    members.appendChild(pill);

    const opt = document.createElement('option');
    opt.value = agent.id;
    opt.textContent = `综合: ${agent.name}`;
    el.rtSynth.appendChild(opt);

    if (el.inspAgentRoles) {
      const row = document.createElement('div');
      row.className = 'insp-role-row';
      row.dataset.agentId = agent.id;
      row.style.setProperty('--node-color', color);
      row.innerHTML = `<button type="button" class="role-edit">
        <span class="role-name"><strong>${escapeAttr(agent.name)}</strong><svg class="icon" aria-hidden="true"><use href="#i-pen"/></svg></span>
        <span class="role-description">${escapeAttr(agent.role || '未填写角色描述')}</span></button>`;
      const edit = row.querySelector('.role-edit');
      edit.title = agent.role || '编辑角色';
      edit.setAttribute('aria-label', '编辑角色 · ' + agent.name);
      edit.addEventListener('click', () => void hooks.openNodeStudio(agent.id, true));
      el.inspAgentRoles.appendChild(row);

      const check = document.createElement('div');
      check.className = 'doctor-row';
      const status = !doctor ? '未检查' : doctor.ok ? '可用' : '异常';
      const detail = doctor && !doctor.ok ? doctor.error || doctor.detail : '';
      const codexCaps = doctor?.codexCapabilities;
      const agyCaps = doctor?.agyCapabilities;
      const showTrustGuide = codexCaps?.hookStatus === 'untrusted' && codexCaps?.projectTrustState !== 'untrusted';
      const needCodexHookInstall =
        agent.adapter === 'codex' &&
        codexCaps?.cliAvailable &&
        (codexCaps.hookStatus === 'not-configured' ||
          (codexCaps.hookStatus === 'configured' && codexCaps.hasBrainstormicHook === false));
      const needAgyHookInstall =
        agent.adapter === 'agy' &&
        agyCaps?.cliAvailable &&
        (agyCaps.hookStatus === 'not-configured' ||
          (agyCaps.hookStatus === 'configured' && (!agyCaps.hasBrainstormicHook || !agyCaps.hasPreToolUse)));
      const showAgyDisabledHint = agent.adapter === 'agy' && agyCaps?.hookStatus === 'disabled';

      let hookHintHtml = '';
      if (needCodexHookInstall) {
        hookHintHtml = `<div class="insp-trust-hint"><span>${codexCaps.hookStatus === 'not-configured' ? '未配置步间 Hook · 收尾接力' : '未包含 Brainstormic 信箱脚本'}</span><button type="button" class="insp-trust-btn insp-hook-install-btn">一键配置 Hook</button></div>`;
      } else if (needAgyHookInstall) {
        hookHintHtml = `<div class="insp-trust-hint"><span>${agyCaps.hookStatus === 'not-configured' ? '未配置步间 Hook · 收尾接力' : 'AGY Hook 需更新以启用紧急拦截'}</span><button type="button" class="insp-trust-btn insp-hook-install-btn">一键配置 Hook</button></div>`;
      } else if (showAgyDisabledHint) {
        hookHintHtml = `<div class="insp-trust-hint"><span>全局插件 brainstormic-inbox 已禁用</span><button type="button" class="insp-trust-btn insp-agy-enable-btn" title="复制启用命令到剪贴板">复制启用命令</button></div>`;
      } else if (showTrustGuide) {
        hookHintHtml = `<div class="insp-trust-hint"><span>已改为回合结束后接力</span><button type="button" class="insp-trust-btn insp-codex-trust-btn" title="复制一次性授权命令到剪贴板">复制授权命令</button></div>`;
      }

      check.innerHTML = `<div><span>${escapeAttr(agent.name)}</span><span class="health ${doctor && !doctor.ok ? 'error' : ''}">${status}</span></div>
        ${detail ? `<p class="insp-help">${escapeAttr(detail)}</p>` : ''}${hookHintHtml}`;
      el.doctorResults.appendChild(check);
      check.querySelector('.insp-codex-trust-btn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        const cmd = `codex exec --trust --skip-git-repo-check "ok"`;
        void copyToClipboard(cmd, '已复制授权命令，请在当前工作区终端运行一次后点「重新检查」刷新');
      });
      check.querySelector('.insp-agy-enable-btn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        void copyToClipboard('agy plugin enable brainstormic-inbox', '已复制启用命令，请在终端运行后点「重新检查」刷新');
      });
      check.querySelector('.insp-hook-install-btn')?.addEventListener('click', async (e) => {
        e.stopPropagation();
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const data = await apiFetch('/api/hooks/install', {
            method: 'POST',
            body: JSON.stringify({ agentId: agent.id }),
          });
          if (Array.isArray(data.reports)) {
            for (const r of data.reports) {
              if (r?.agent?.id && r?.health) state.doctorById.set(r.agent.id, r.health);
            }
            renderNodesAndInspector();
          } else {
            void runDoctorCheck(true);
          }
          if (data.result?.warning) toast(data.result.warning, 'info');
          else toast(data.result?.message || '已配置步间实时插话 Hook');
        } catch (err) {
          btn.disabled = false;
          toast(err.message, 'error');
        }
      });
    }
  }
  if (synth && agents.some(a => a.id === synth)) el.rtSynth.value = synth;
  if (!agents.length) {
    el.doctorResults.textContent = allAgents.length
      ? '当前讨论室未加入成员，点击输入框「编辑智能体」勾选后可查看。'
      : '添加智能体后可检查连接。';
    el.inspAgentRoles.textContent = allAgents.length
      ? '当前讨论室未加入成员，可在输入框旁「编辑智能体」选择加入。'
      : '从左下角「智能体管理」添加智能体开始。';
  }
  el.nodePills.replaceChildren(members);
  el.nodePills.scrollLeft = memberOffset;
  updateMemberEdges();
}

export function renderDecisionLedger() {
  if (!el.inspLedger) return;
  const ledger = state.decisionLedger;
  el.btnPromoteLedger?.classList.toggle('hidden', !ledger);
  el.btnPinLedger?.classList.toggle('hidden', !ledger);
  el.btnClearLedger?.classList.toggle('hidden', !ledger);

  if (!ledger) {
    el.inspLedger.innerHTML =
      '<div class="log-empty">圆桌讨论或总结后，这里会列出共识、分歧和行动项。</div>';
    return;
  }

  const renderGroup = (title, items) => {
    if (!items || items.length === 0) return '';
    return `
      <div class="ledger-group">
        <div class="ledger-label">${escapeAttr(title)} (${items.length})</div>
        <ul class="ledger-list">${items.map((x) => `<li>${escapeAttr(x)}</li>`).join('')}</ul>
      </div>
    `;
  };

  const metaLine = [ledger.sourcePhase, ledger.topic].filter(Boolean).join(' · ');
  const fallbackHtml = ledger.rawExcerpt
    ? `<div class="ledger-group"><div class="ledger-label">${ledger.parseFallback ? '原始纪要保留' : '未归类原文保留'}</div><div class="ledger-raw">${escapeAttr(ledger.rawExcerpt)}</div></div>`
    : '';

  el.inspLedger.innerHTML = `
    ${metaLine ? `<div class="ledger-meta">${escapeAttr(metaLine)}</div>` : ''}
    ${renderGroup('核心共识', ledger.consensus)}
    ${renderGroup('保留分歧', ledger.disagreements)}
    ${renderGroup('推翻条件', ledger.falsificationConditions)}
    ${renderGroup('行动项', ledger.actionItems)}
    ${fallbackHtml}
  `;
}

const memoryDrafts = new Map();

export function renderProjectMemory() {
  if (!el.inspMemory) return;
  const pm = state.projectMemory || { content: '', enabled: true, truncated: false };
  const draft = state.sessionId && memoryDrafts.get(state.workspaceId);
  const changed = draft && (draft.baseContent !== pm.content || draft.baseUpdatedAt !== (pm.updatedAt ?? null) || pm.truncated);
  const notice = document.getElementById('memory-conflict');
  notice.hidden = !changed;
  el.btnSaveMemory.disabled = Boolean(changed || draft?.saving);
  el.btnCancelMemory.disabled = el.memoryTextarea.readOnly = Boolean(draft?.saving);
  if (el.memoryTextarea.value !== (draft?.text ?? '')) el.memoryTextarea.value = draft?.text ?? '';
  if (el.chkProjectMemory) {
    el.chkProjectMemory.checked = pm.enabled !== false;
  }
  el.btnEditMemory.classList.toggle('hidden', Boolean(!state.sessionId || draft || pm.truncated));
  el.btnPromoteLedger.disabled = Boolean(draft);
  el.btnPromoteLedger.title = draft ? '请先保存或取消记忆编辑' : '写入项目记忆，供其他会话使用';
  if (draft && !changed) {
    el.inspMemory.classList.add('hidden');
    el.memoryEditor?.classList.remove('hidden');
    return;
  }
  el.inspMemory.classList.remove('hidden');
  el.memoryEditor?.classList.toggle('hidden', !draft);
  const text = (pm.content || '').trim();
  if (!text) {
    el.inspMemory.innerHTML =
      '<div class="log-empty">还没有项目记忆。可以写入长期约定，或从讨论结论中保存。</div>';
    return;
  }
  el.inspMemory.innerHTML = `<pre class="memory-preview">${escapeAttr(text)}</pre>${
    pm.truncated ? '<div class="memory-trunc-note">仅显示部分内容。请在 .brainstormic/memory.md 中编辑完整记忆。</div>' : ''
  }`;
}

export function renderVerifiers() {
  const verifiers = state.verifiers || [];
  if (el.rtVerifier) {
    const prev = el.rtVerifier.value;
    const autoDefault = verifiers.find((v) => v.autoInRoundtable)?.id || 'none';
    el.rtVerifier.innerHTML = `<option value="none">证据锚定: 关闭</option>`;
    for (const v of verifiers) {
      const opt = document.createElement('option');
      opt.value = v.id;
      opt.textContent = `证据: ${v.name}`;
      el.rtVerifier.appendChild(opt);
    }
    const targetVal = prev && [...el.rtVerifier.options].some((o) => o.value === prev) ? prev : autoDefault;
    el.rtVerifier.value = targetVal;
  }

  if (!el.inspVerifiers) return;
  if (verifiers.length === 0) {
    el.inspVerifiers.innerHTML = '<div class="log-empty">当前项目没有可运行的验证命令。</div>';
    return;
  }
  const busy = state.isBusy || state.activeTurns.size > 0;
  el.inspVerifiers.innerHTML = '';
  for (const v of verifiers) {
    const row = document.createElement('div');
    row.className = 'verifier-row';
    row.innerHTML = `
      <div class="verifier-meta">
        <div class="verifier-name">${escapeAttr(v.name)} <span class="verifier-tag">${v.source === 'config' ? '配置' : '自动'}</span></div>
        <div class="verifier-cmd">${escapeAttr(v.command)}</div>
      </div>
      <button type="button" class="btn-util-act verifier-run-btn" ${busy ? 'disabled' : ''} title="运行命令并在会话中显示结果">运行</button>
    `;
    row.querySelector('.verifier-run-btn')?.addEventListener('click', async () => {
      try {
        await apiFetch('/api/verify', {
          method: 'POST',
          body: JSON.stringify({ verifierId: v.id }),
        });
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    el.inspVerifiers.appendChild(row);
  }
}

export async function runDoctorCheck(silent = false) {
  el.btnDoctor.disabled = true;
  el.btnDoctor.textContent = '检查中…';
  try {
    const data = await apiFetch('/api/doctor');
    for (const r of data.reports || []) {
      state.doctorById.set(r.agent.id, r.health);
    }
    renderNodesAndInspector();
    if (!silent) {
      const okCount = (data.reports || []).filter((r) => r.health.ok).length;
      toast(`检查完成，${okCount}/${data.reports.length} 个智能体可用`);
    }
  } catch (err) {
    if (!silent) toast(`自检失败：${err.message}`, 'error');
  } finally {
    el.btnDoctor.disabled = false;
    el.btnDoctor.textContent = '重新检查';
  }
}

export function openRolePresets() {
  setInspectorOpen(true);
  document.getElementById('tab-rules').click();
  el.cfgPreset.focus();
}

function bindInspectorTabs() {
  const tabs = [...document.querySelectorAll('.inspector-tabs [role="tab"]')];
  function select(tab) {
    for (const item of tabs) {
      const active = item === tab;
      item.tabIndex = active ? 0 : -1;
      item.setAttribute('aria-selected', String(active));
      document.getElementById(item.getAttribute('aria-controls')).hidden = !active;
    }
    tab.focus();
  }
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => select(tab));
    tab.addEventListener('keydown', event => {
      const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      select(tabs[(next + tabs.length) % tabs.length]);
    });
  });

  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || el.gitDialog?.open || state.studioOpen || state.activePopover ||
        state.tokenPopoverOpen || state.searchOpen || state.rightPanelMode !== 'inspector') return;
    if (document.getElementById('inspector-rail').contains(event.target) || window.innerWidth <= 960) {
      el.btnCloseInspector.click();
    }
  });
}

export function clearTelemetry() {
  el.telemetryLog.innerHTML = '<div class="log-empty">本次查看期间的接力和执行记录会显示在这里。</div>';
}

export function bindInspectorEvents() {
  bindInspectorTabs();
  bindFilePreview(() => {
    setInspectorOpen(true);
    document.getElementById('tab-files').click();
  });
  el.nodePills.addEventListener('wheel', scrollMembers, { passive: false });
  el.nodePills.addEventListener('scroll', updateMemberEdges);
  new ResizeObserver(updateMemberEdges).observe(el.nodePills);

  el.btnToggleLeft?.addEventListener('click', () => {
    const willOpen = el.workspace.classList.contains('left-collapsed');
    if (willOpen && typeof window !== 'undefined' && window.innerWidth <= 960) {
      setRightPanelMode('closed', { persistDesktop: false });
    }
    const collapsed = el.workspace.classList.toggle('left-collapsed');
    el.btnToggleLeft.classList.toggle('active', !collapsed);
    if (window.innerWidth > 960) localStorage.setItem('bs.leftCollapsed', collapsed ? '1' : '0');
    syncDrawerBackdrop();
  });

  el.drawerBackdrop?.addEventListener('click', () => {
    el.workspace.classList.add('left-collapsed');
    el.btnToggleLeft?.classList.remove('active');
    setRightPanelMode('closed', { persistDesktop: false });
  });

  window.matchMedia('(max-width: 960px)').addEventListener('change', restoreLayout);
  window.addEventListener('resize', () => {
    syncDrawerBackdrop();
    minimap.scheduleRefresh();
  });

  el.inspAgentRoles?.addEventListener('mouseover', (e) => {
    const row = e.target.closest('.insp-role-row[data-agent-id]');
    minimap.setHighlightedAgent(row ? row.dataset.agentId : null);
  });
  el.inspAgentRoles?.addEventListener('mouseleave', () => {
    minimap.setHighlightedAgent(null);
  });

  el.btnToggleRight?.addEventListener('click', () => {
    const currentlyInspector = state.rightPanelMode === 'inspector';
    setRightPanelMode(currentlyInspector ? 'closed' : 'inspector');
    if (!currentlyInspector) document.querySelector('.inspector-tabs [aria-selected="true"]').focus({ preventScroll: true });
  });
  el.btnCloseInspector.addEventListener('click', () => {
    el.btnToggleRight.focus({ preventScroll: true });
    setInspectorOpen(false);
  });

  const closeNewSessionPopover = (restoreFocus = false) => {
    if (!el.newSessionPopover) return;
    el.newSessionPopover.classList.add('hidden');
    el.btnNewSession?.setAttribute('aria-expanded', 'false');
    if (restoreFocus) el.btnNewSession?.focus();
  };

  const createSessionWithMembers = async (
    memberIds,
    targetWorkspaceId = state.workspaceId,
    directoryOpts = {},
  ) => {
    try {
      const wsId = targetWorkspaceId || state.workspaceId || 'ws-startup';
      saveRememberedMembersForWorkspace(wsId, memberIds);
      state.lastNewSessionMemberIds = [...memberIds];
      const requestId = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      await apiFetch('/api/sessions/new', {
        method: 'POST',
        body: JSON.stringify({
          memberIds,
          ...(wsId ? { targetWorkspaceId: wsId } : {}),
          ...(directoryOpts.directoryMode ? { directoryMode: directoryOpts.directoryMode } : {}),
          ...(directoryOpts.worktreePreviewToken
            ? { worktreePreviewToken: directoryOpts.worktreePreviewToken }
            : {}),
          requestId,
        }),
      });
      closeNewSessionPopover(false);
      closeMobileSessions();
      toast(directoryOpts.directoryMode === 'worktree' ? '已开启独立工作树讨论室' : '已开启新讨论室');
      requestAnimationFrame(() => el.msgInput?.focus({ preventScroll: true }));
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  const openNewSessionPopover = (preferredWorkspaceId = null) => {
    const allAgents = state.config?.agents || [];
    const availableWorkspaces = (state.workspaces || []).filter((w) => w.availability === 'ready');
    const showWsSelect = state.workspacesEnabled;
    const showDirMode = Boolean(state.worktreesEnabled);
    let targetWsId =
      (preferredWorkspaceId && availableWorkspaces.some((w) => w.id === preferredWorkspaceId) ? preferredWorkspaceId : null) ||
      (!state.removedWorkspace && availableWorkspaces.some((w) => w.id === state.workspaceId) ? state.workspaceId : null) ||
      availableWorkspaces[0]?.id ||
      state.workspaceId ||
      'ws-startup';

    if (allAgents.length === 0 && !showWsSelect && !showDirMode) {
      void createSessionWithMembers([], targetWsId);
      return;
    }
    if (!el.newSessionPopover) {
      void createSessionWithMembers(allAgents.filter((a) => a.enabled).map((a) => a.id), targetWsId);
      return;
    }

    let selected = new Set(getRememberedMembersForWorkspace(targetWsId, allAgents));
    let dirMode = 'primary';
    let wtPreview = null;
    let wtLoading = false;
    let wtError = '';

    const wsSelectHtml = showWsSelect
      ? `
        <section class="room-folders" aria-label="工作区">
          <div class="picker-head"><span class="picker-title">工作区</span></div>
          <div id="new-room-workspaces"></div>
          <button type="button" class="room-folder room-folder-add" id="btn-room-add-workspace" aria-haspopup="dialog">
            <svg class="icon" aria-hidden="true"><use href="#i-plus"/></svg>添加工作区
          </button>
        </section>
      `
      : '';
    const dirModeHtml = showDirMode
      ? `
        <section class="room-dir-section" aria-label="工作目录">
          <div class="picker-head"><span class="picker-title">工作目录</span></div>
          <div class="room-dir-mode" id="new-room-dir-mode">
            <button type="button" class="room-dir-btn" data-dir-mode="primary" aria-pressed="true">
              <span>当前目录</span><small>共用目录</small>
            </button>
            <button type="button" class="room-dir-btn" data-dir-mode="worktree" aria-pressed="false">
              <span>独立工作树</span><small>自动建分支</small>
            </button>
          </div>
          <div class="wt-preview-card hidden" id="new-room-wt-preview"></div>
        </section>
      `
      : '';

    el.newSessionPopover.innerHTML = `
      ${wsSelectHtml}
      ${dirModeHtml}
      <div class="picker-head">
        <span class="picker-title">参与讨论的智能体</span>
        ${allAgents.length > 0 ? '<button type="button" class="mini-link" id="btn-new-room-toggle-all"></button>' : ''}
      </div>
      <div class="picker-list" id="new-room-picker-list"></div>
      <div class="picker-foot">
        <button type="button" class="mini-link" id="btn-cancel-new-session">取消</button>
        <button type="button" class="picker-btn-primary" id="btn-confirm-new-session"></button>
      </div>
    `;

    const folders = el.newSessionPopover.querySelector('#new-room-workspaces');
    const addFolder = el.newSessionPopover.querySelector('#btn-room-add-workspace');
    const dirModeBox = el.newSessionPopover.querySelector('#new-room-dir-mode');
    const wtPreviewBox = el.newSessionPopover.querySelector('#new-room-wt-preview');
    const listEl = el.newSessionPopover.querySelector('#new-room-picker-list');
    const toggleAllBtn = el.newSessionPopover.querySelector('#btn-new-room-toggle-all');
    const confirmBtn = el.newSessionPopover.querySelector('#btn-confirm-new-session');
    const cancelBtn = el.newSessionPopover.querySelector('#btn-cancel-new-session');

    const renderDirMode = () => {
      if (!dirModeBox || !wtPreviewBox) return;
      const onCurrentWs = targetWsId === state.workspaceId && !state.removedWorkspace;
      const wtBtn = dirModeBox.querySelector('[data-dir-mode="worktree"]');
      if (wtBtn) {
        wtBtn.disabled = !onCurrentWs;
        wtBtn.title = onCurrentWs ? '基于当前 Git HEAD 新建隔离工作树与专属分支' : '跨工作区新建时请先进入该工作区再创建独立工作树';
      }
      if (!onCurrentWs && dirMode === 'worktree') {
        dirMode = 'primary';
        wtPreview = null;
        wtError = '';
      }
      dirModeBox.querySelectorAll('[data-dir-mode]').forEach((b) => {
        b.setAttribute('aria-pressed', String(b.dataset.dirMode === dirMode));
      });
      if (dirMode === 'primary') {
        wtPreviewBox.classList.add('hidden');
        wtPreviewBox.innerHTML = '';
        return;
      }
      wtPreviewBox.classList.remove('hidden');
      wtPreviewBox.classList.toggle('err', Boolean(wtError || (wtPreview && !wtPreview.eligible)));
      if (wtLoading) {
        wtPreviewBox.innerHTML = '正在检查 Git 仓库基准…';
      } else if (wtError) {
        wtPreviewBox.textContent = wtError;
      } else if (wtPreview && !wtPreview.eligible) {
        wtPreviewBox.textContent = wtPreview.reason || '当前目录不可创建独立工作树';
      } else if (wtPreview) {
        wtPreviewBox.innerHTML = `
          <div>基准：<code>${escapeAttr(wtPreview.baseBranch)}</code> @ ${escapeAttr(String(wtPreview.baseOid || '').slice(0, 7))}</div>
          <div>新分支：<code>${escapeAttr(wtPreview.proposedBranch)}</code></div>
          ${wtPreview.dirtyCount ? `<div class="wt-preview-warn">当前有 ${wtPreview.dirtyCount} 项未提交改动，不会带入独立工作树。</div>` : ''}
        `;
      }
    };

    const syncControls = () => {
      if (toggleAllBtn) {
        const allChecked = allAgents.length > 0 && selected.size === allAgents.length;
        toggleAllBtn.textContent = allChecked ? '清空' : '全选';
      }
      const memberLabel = selected.size > 0 ? `(${selected.size})` : '空白室';
      confirmBtn.textContent = dirMode === 'worktree' ? `创建工作树 ${memberLabel}` : (selected.size > 0 ? `创建 (${selected.size})` : '创建空白室');
      confirmBtn.disabled =
        dirMode === 'worktree' && (wtLoading || Boolean(wtError) || !wtPreview?.eligible || !wtPreview?.previewToken);
    };

    dirModeBox?.querySelectorAll('[data-dir-mode]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const nextMode = btn.dataset.dirMode;
        if (nextMode === 'worktree' && targetWsId !== state.workspaceId) return;
        dirMode = nextMode;
        if (dirMode === 'worktree' && !wtPreview && !wtLoading) {
          wtLoading = true;
          wtError = '';
          renderDirMode();
          syncControls();
          try {
            wtPreview = await previewWorktree();
          } catch (err) {
            wtError = err.message;
          } finally {
            wtLoading = false;
          }
        }
        renderDirMode();
        syncControls();
      });
    });

    if (folders) {
      const choices = new Map();
      const pickTarget = (id, keepMembers = false) => {
        choices.set(targetWsId, selected);
        targetWsId = id;
        selected = keepMembers ? new Set(selected) :
          choices.get(id) ?? new Set(getRememberedMembersForWorkspace(id, allAgents));
        for (const cb of listEl.querySelectorAll('input[type="checkbox"]')) cb.checked = selected.has(cb.value);
        for (const row of folders.children) row.setAttribute('aria-pressed', String(row.dataset.workspaceId === id));
        renderDirMode();
        syncControls();
      };
      const renderFolders = () => {
        folders.replaceChildren();
        for (const ws of state.workspaces.filter((item) => item.availability === 'ready')) {
          const row = document.createElement('button');
          row.type = 'button';
          row.className = 'room-folder';
          row.dataset.workspaceId = ws.id;
          row.title = ws.rootPath || ws.displayPath || ws.name;
          row.setAttribute('aria-pressed', String(ws.id === targetWsId));
          row.innerHTML = `<svg class="icon" aria-hidden="true"><use href="#i-folder"/></svg>
            <span></span><svg class="icon folder-tick" aria-hidden="true" viewBox="0 0 24 24"><path d="m5 12 4 4L19 6"/></svg>`;
          row.querySelector('span').textContent = ws.displayPath || ws.name;
          row.onclick = () => pickTarget(ws.id);
          folders.append(row);
        }
        requestAnimationFrame(() => folders.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' }));
      };
      renderFolders();
      addFolder.onclick = async () => {
        const open = () => folders.isConnected && !el.newSessionPopover.classList.contains('hidden');
        confirmBtn.disabled = folders.inert = listEl.inert = true;
        if (toggleAllBtn) toggleAllBtn.disabled = true;
        const id = await chooseWorkspace(addFolder, open);
        confirmBtn.disabled = folders.inert = listEl.inert = false;
        if (toggleAllBtn) toggleAllBtn.disabled = false;
        if (!id || !open()) return;
        pickTarget(id, true);
        renderFolders();
        folders.querySelector('[aria-pressed=true]')?.focus({ preventScroll: true });
      };
    }

    if (allAgents.length === 0) {
      listEl.innerHTML = '<div class="picker-empty">暂无已配置智能体，将创建空白讨论室</div>';
    } else {
      for (const agent of allAgents) {
        const visual = resolveAgentVisual(agent.id);
        const row = document.createElement('label');
        row.className = 'picker-row';
        row.innerHTML = `
          <input type="checkbox" value="${escapeAttr(agent.id)}" ${selected.has(agent.id) ? 'checked' : ''} />
          <span class="led led-green" style="background:${visual.color};flex:none"></span>
          <span class="picker-row-main">
            <span class="picker-row-name">${escapeAttr(visual.name)}</span>
            <span class="picker-row-meta">${escapeAttr(agent.model || agent.adapter)}</span>
          </span>
        `;
        const cb = row.querySelector('input');
        cb.addEventListener('change', () => {
          if (cb.checked) selected.add(agent.id);
          else selected.delete(agent.id);
          syncControls();
        });
        listEl.appendChild(row);
      }
    }

    toggleAllBtn?.addEventListener('click', () => {
      const selectAll = selected.size < allAgents.length;
      selected.clear();
      if (selectAll) {
        for (const a of allAgents) selected.add(a.id);
      }
      listEl.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
        cb.checked = selected.has(cb.value);
      });
      syncControls();
    });
    cancelBtn.addEventListener('click', () => closeNewSessionPopover(true));
    confirmBtn.addEventListener('click', () => {
      const ordered = allAgents.map((a) => a.id).filter((id) => selected.has(id));
      void createSessionWithMembers(ordered, targetWsId, {
        directoryMode: dirMode,
        worktreePreviewToken: dirMode === 'worktree' ? wtPreview?.previewToken : undefined,
      });
    });

    el.newSessionPopover.onkeydown = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeNewSessionPopover(true);
      } else if (e.key === 'Enter' && e.target?.tagName !== 'BUTTON' && !confirmBtn.disabled) {
        e.preventDefault();
        const ordered = allAgents.map((a) => a.id).filter((id) => selected.has(id));
        void createSessionWithMembers(ordered, targetWsId, {
          directoryMode: dirMode,
          worktreePreviewToken: dirMode === 'worktree' ? wtPreview?.previewToken : undefined,
        });
      }
    };

    renderDirMode();
    syncControls();
    el.newSessionPopover.classList.remove('hidden');
    el.btnNewSession?.setAttribute('aria-expanded', 'true');
    requestAnimationFrame(() => confirmBtn.focus());
  };

  initWorkspaces({
    renderSessionList,
    openNewSessionForWorkspace: (wsId) => openNewSessionPopover(wsId),
    closeMobileSessions,
  });
  bindWorkspaceEvents();

  el.btnNewSession.addEventListener('click', (e) => {
    e.stopPropagation();
    if (el.newSessionPopover && !el.newSessionPopover.classList.contains('hidden')) {
      closeNewSessionPopover(false);
    } else {
      openNewSessionPopover();
    }
  });

  document.addEventListener('click', (e) => {
    if (
      el.newSessionPopover &&
      !el.newSessionPopover.classList.contains('hidden') &&
      !el.newSessionPopover.contains(e.target) &&
      !el.wsDialog?.contains(e.target) &&
      !el.btnNewSession.contains(e.target) &&
      !e.target.closest?.('[data-ws-act="new"]')
    ) {
      closeNewSessionPopover(false);
    }
  });

  el.sessionSearch.addEventListener('input', () => {
    state.sessionFilter = el.sessionSearch.value;
    renderSessionList();
  });

  el.btnCopySessionId?.addEventListener('click', () => {
    if (!state.sessionId) return;
    void copyToClipboard(state.sessionId, `已复制 Session ID：${state.sessionId}`);
  });

  el.btnSessionTitle.addEventListener('click', () => {
    if (!state.sessionId) return;
    if (el.workspace.classList.contains('left-collapsed')) {
      el.workspace.classList.remove('left-collapsed');
      el.btnToggleLeft.classList.add('active');
      if (window.innerWidth > 960) localStorage.setItem('bs.leftCollapsed', '0');
      else setInspectorOpen(false);
    }
    state.renamingSessionId = state.sessionId;
    renderSessionList();
  });

  function resetPreset() {
    el.cfgPreset.value = '';
    if (el.presetPreview.contains(document.activeElement)) el.cfgPreset.focus();
    el.presetPreview.classList.add('hidden');
  }
  el.cfgPreset.addEventListener('change', () => {
    const preset = state.presets.find(p => p.id === el.cfgPreset.value);
    el.presetPreview.classList.toggle('hidden', !preset);
    el.presetDescription.textContent = preset?.description || '';
  });
  el.btnCancelPreset.addEventListener('click', resetPreset);
  el.btnApplyPreset.addEventListener('click', async () => {
    const presetId = el.cfgPreset.value;
    if (!presetId) return;
    el.btnApplyPreset.disabled = true;
    el.cfgPreset.disabled = el.btnCancelPreset.disabled = true;
    try {
      await apiFetch('/api/config', { method: 'PATCH', body: JSON.stringify({ presetId }) });
      resetPreset();
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      el.cfgPreset.disabled = el.btnCancelPreset.disabled = el.btnApplyPreset.disabled = false;
    }
  });

  el.cfgFallback.addEventListener('change', async () => {
    try {
      await apiFetch('/api/config', {
        method: 'PATCH',
        body: JSON.stringify({ fallbackTarget: el.cfgFallback.value }),
      });
      toast('已保存默认回复成员');
    } catch (err) {
      el.cfgFallback.value = state.config.fallbackTarget;
      toast(err.message, 'error');
    }
  });

  const applyWorkspaceConcurrency = async (nextMode) => {
    const prevMode = state.workspaceConcurrency || state.config?.workspaceConcurrency || 'serial';
    if (nextMode === 'shared' && prevMode !== nextMode &&
        !window.confirm('开启共享并行后，不同讨论室可同时写入同一目录，可能互相覆盖。重叠回合将禁用单独回滚。确定开启吗？')) {
      el.cfgConcurrency.value = prevMode;
      return;
    }
    const workspace = state.workspaceId;
    try {
      await apiFetch('/api/config', {
        method: 'PATCH',
        body: JSON.stringify({ workspaceConcurrency: nextMode }),
      });
      if (workspace !== state.workspaceId) return;
      state.workspaceConcurrency = nextMode;
      state.workspaceConcurrencyExplicit = true;
      renderNodesAndInspector();
      toast(
        nextMode === 'shared'
          ? '已开启共享并行：不同讨论室可同时写入同一目录（重叠回合将禁用单独回滚）'
          : '已切换为串行保护：同一目录同时只允许 1 个讨论室可写',
      );
    } catch (err) {
      if (workspace === state.workspaceId && el.cfgConcurrency) el.cfgConcurrency.value = prevMode;
      toast(err.message, 'error');
    }
  };

  el.cfgConcurrency?.addEventListener('change', () => {
    if (!el.cfgConcurrency) return;
    void applyWorkspaceConcurrency(el.cfgConcurrency.value);
  });

  el.btnEnableSharedRules?.addEventListener('click', () => {
    void applyWorkspaceConcurrency('shared');
  });

  el.cfgHops.addEventListener('input', () => {
    el.cfgHopsVal.textContent = el.cfgHops.value;
  });
  el.cfgHops.addEventListener('change', async () => {
    try {
      await apiFetch('/api/config', {
        method: 'PATCH',
        body: JSON.stringify({ maxAutoHops: Number(el.cfgHops.value) }),
      });
      toast('已保存接力次数');
    } catch (err) {
      el.cfgHops.value = String(state.config.maxAutoHops);
      el.cfgHopsVal.textContent = el.cfgHops.value;
      toast(err.message, 'error');
    }
  });

  el.btnDoctor.addEventListener('click', () => void runDoctorCheck(false));
  el.btnExport.addEventListener('click', () => {
    window.location.href = '/api/export?' + viewParams();
  });
  el.btnClearLog.addEventListener('click', clearTelemetry);

  el.btnPromoteLedger?.addEventListener('click', async () => {
    try {
      const res = await apiFetch('/api/memory/promote', { method: 'POST', body: '{}' });
      toast(
        res.addedCount > 0
          ? `已沉淀 ${res.addedCount} 条决策到 .brainstormic/memory.md`
          : '账本条目已在项目记忆中，无需重复写入',
      );
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  el.chkProjectMemory?.addEventListener('change', async () => {
    const nextEnabled = Boolean(el.chkProjectMemory.checked);
    const epoch = state.epoch;
    try {
      await apiFetch('/api/memory/toggle', {
        method: 'POST',
        body: JSON.stringify({ enabled: nextEnabled }),
      });
    } catch (err) {
      if (state.epoch === epoch) el.chkProjectMemory.checked = !nextEnabled;
      toast(err.message, 'error');
    }
  });

  el.btnEditMemory?.addEventListener('click', () => {
    const pm = state.projectMemory;
    memoryDrafts.set(state.workspaceId, { workspaceId: state.workspaceId, text: pm.content,
      baseContent: pm.content, baseUpdatedAt: pm.updatedAt ?? null });
    renderProjectMemory();
    el.memoryTextarea?.focus();
  });

  el.memoryTextarea.addEventListener('input', () => {
    const draft = memoryDrafts.get(state.workspaceId);
    if (draft) draft.text = el.memoryTextarea.value;
  });

  el.btnCancelMemory?.addEventListener('click', () => {
    memoryDrafts.delete(state.workspaceId);
    renderProjectMemory();
  });

  el.btnSaveMemory?.addEventListener('click', async () => {
    const id = state.workspaceId;
    const draft = memoryDrafts.get(id);
    if (!draft || draft.saving || el.btnSaveMemory.disabled) return;
    const { workspaceId, baseContent, baseUpdatedAt, text: content } = draft;
    draft.saving = true;
    renderProjectMemory();
    try {
      const { memory } = await apiFetch('/api/memory', {
        method: 'PUT',
        body: JSON.stringify({ workspaceId, baseContent, baseUpdatedAt, content }),
      });
      memoryDrafts.delete(id);
      if (state.workspaceId !== id) return;
      state.projectMemory = { ...state.projectMemory, ...memory };
      toast('已保存项目级长期记忆 (.brainstormic/memory.md)');
    } catch (err) {
      if (state.workspaceId !== id) return;
      toast(err.message, 'error');
      if (err.data?.code === 'MEMORY_CHANGED') {
        const latest = await apiFetch('/api/memory').catch(() => null);
        if (latest && state.workspaceId === id) state.projectMemory = { ...state.projectMemory, ...latest.memory };
      }
    } finally {
      draft.saving = false;
      if (state.workspaceId === id) renderProjectMemory();
    }
  });

  el.btnPinLedger?.addEventListener('click', async () => {
    try {
      await apiFetch('/api/ledger/pin', { method: 'POST', body: JSON.stringify({}) });
      toast('已将讨论结论钉入讨论背景');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  el.btnClearLedger?.addEventListener('click', async () => {
    try {
      await apiFetch('/api/ledger', { method: 'DELETE' });
      toast('已清空当前讨论结论');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}
