import { minimap } from './minimap.js';
import { apiFetch, copyToClipboard, el, escapeAttr, formatCompactSessionTime, getNodeColor, state, toast } from './state.js';
import { resolveAgentVisual } from './visuals.js';

let hooks = {
  openNodeStudio: () => {},
  openEffortPopover: () => {},
};

export function initInspector(callbacks) {
  hooks = { ...hooks, ...callbacks };
}

export function syncDrawerBackdrop() {
  if (!el.drawerBackdrop) return;
  const isMobile = typeof window !== 'undefined' && window.innerWidth <= 960;
  const leftOpen = !el.workspace.classList.contains('left-collapsed');
  const rightOpen = !el.workspace.classList.contains('right-collapsed');
  el.drawerBackdrop.classList.toggle('hidden', !(isMobile && (leftOpen || rightOpen)));
}

export function restoreLayout() {
  const isMobile = typeof window !== 'undefined' && window.innerWidth <= 960;
  const savedLeft = localStorage.getItem('bs.leftCollapsed');
  const leftCollapsed = savedLeft === null ? isMobile : savedLeft === '1';
  const rightOpen = isMobile ? false : localStorage.getItem('bs.rightOpen') === '1';
  el.workspace.classList.toggle('left-collapsed', leftCollapsed);
  el.workspace.classList.toggle('right-collapsed', !rightOpen);
  el.btnToggleLeft.classList.toggle('active', !leftCollapsed);
  el.btnToggleRight.classList.toggle('active', rightOpen);
  syncDrawerBackdrop();
}

export function setInspectorOpen(open) {
  if (open && typeof window !== 'undefined' && window.innerWidth <= 960) {
    el.workspace.classList.add('left-collapsed');
    el.btnToggleLeft?.classList.remove('active');
  }
  el.workspace.classList.toggle('right-collapsed', !open);
  el.btnToggleRight.classList.toggle('active', open);
  localStorage.setItem('bs.rightOpen', open ? '1' : '0');
  syncDrawerBackdrop();
}

export function renderSessionList() {
  const filter = state.sessionFilter.trim().toLowerCase();
  const list = [];
  const seen = new Set();

  for (const s of state.sessions || []) {
    seen.add(s.id);
    if (s.id === state.sessionId) {
      list.push({ ...s, displayTitle: state.sessionTitle || s.displayTitle || '新讨论室' });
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
    });
  }

  const filtered = filter
    ? list.filter(
        (s) =>
          (s.displayTitle || '').toLowerCase().includes(filter) ||
          (s.preview || '').toLowerCase().includes(filter) ||
          s.id.toLowerCase().includes(filter),
      )
    : list;

  el.sessionList.innerHTML = '';
  if (filtered.length === 0) {
    el.sessionList.innerHTML = '<div class="session-empty">没有匹配的会话记录</div>';
    return;
  }

  for (const s of filtered) {
    const isActive = s.id === state.sessionId;
    const isRenaming = state.renamingSessionId === s.id;
    const item = document.createElement('div');
    item.className = `session-item ${isActive ? 'active' : ''}`;

    const dotsHtml = (s.participants || [])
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
      el.sessionList.appendChild(item);
      requestAnimationFrame(() => {
        input.focus();
        input.select();
      });
      continue;
    }

    item.innerHTML = `
      <div class="session-item-top">
        <div class="session-item-title"></div>
        <div class="session-item-actions">
          <button type="button" class="sess-act-btn" data-act="copy-id" title="复制 Session ID">⧉</button>
          <button type="button" class="sess-act-btn" data-act="rename" title="重命名">✎</button>
          <button type="button" class="sess-act-btn danger" data-act="delete" title="删除">×</button>
        </div>
      </div>
      <div class="session-item-preview"></div>
      <div class="session-item-meta">
        <span class="session-dots">${dotsHtml}</span>
        <span>${s.messageCount || 0}条 · ${formatCompactSessionTime(s.updatedAt)}</span>
      </div>
    `;
    item.title = `Session ID: ${s.id}`;
    item.querySelector('.session-item-title').textContent = s.displayTitle || '新讨论室';
    item.querySelector('.session-item-preview').textContent = s.preview || '尚无对话内容';

    item.addEventListener('click', async (e) => {
      const actBtn = e.target.closest('[data-act]');
      if (actBtn) {
        e.stopPropagation();
        const act = actBtn.getAttribute('data-act');
        if (act === 'copy-id') {
          void copyToClipboard(s.id, `已复制 Session ID：${s.id}`);
        } else if (act === 'rename') {
          state.renamingSessionId = s.id;
          renderSessionList();
        } else if (act === 'delete') {
          try {
            await apiFetch(`/api/sessions/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
          } catch (err) {
            toast(err.message, 'error');
          }
        }
        return;
      }
      if (s.id === state.sessionId) return;
      try {
        await apiFetch(`/api/sessions/${encodeURIComponent(s.id)}/load`, { method: 'POST' });
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    el.sessionList.appendChild(item);
  }
}

export function renderNodesAndInspector() {
  if (!state.config) return;
  const agents = state.config.agents || [];
  el.nodePills.innerHTML = '';
  el.rtSynth.innerHTML = '';
  if (el.inspAgentRoles) el.inspAgentRoles.innerHTML = '';

  for (const agent of agents) {
    const visual = resolveAgentVisual(agent.id);
    const color = visual.color;
    const activeTurn = state.activeTurns.get(agent.id);
    const doctor = state.doctorById.get(agent.id);

    const ledClass = !agent.enabled
      ? 'led-off'
      : activeTurn
        ? 'led-amber led-pulse'
        : doctor && !doctor.ok
          ? 'led-red'
          : 'led-green';

    const pill = document.createElement('div');
    pill.className = `node-pill ${agent.enabled ? '' : 'muted'} ${activeTurn ? 'running' : ''}`;
    pill.dataset.agentId = agent.id;
    pill.style.setProperty('--node-color', color);
    const docTag = doctor ? (doctor.ok ? `(${doctor.version || 'ready'})` : '(离线)') : '';
    const effort = agent.reasoningEffort || 'auto';
    const effOptions = state.effortOptionsByAdapter?.[agent.adapter] || ['auto'];
    const showEffortBadge = effOptions.length > 1;
    const shiftHint = visual.colorAutoShifted ? `\n[色彩避让] 与「${visual.conflictWithName}」配置同色，已自动区分显示` : '';
    pill.title = `${agent.name} ${docTag} ${agent.model ? `[${agent.model}] ` : ''}— 左键启停 · 右键编辑助手\n${agent.role}${shiftHint}${doctor?.detail ? `\n${doctor.detail}` : ''}`;

    const avatarSpan = agent.avatar ? `<span class="pill-avatar">${escapeAttr(agent.avatar)}</span>` : '';
    const effortHtml = showEffortBadge
      ? `<button type="button" class="pill-effort ${effort === 'auto' ? 'is-auto' : ''}" title="点击随时调整思考强度">${escapeAttr(effort)}</button>`
      : '';
    pill.innerHTML = `<span class="led ${ledClass}"></span>${avatarSpan}<span>${escapeAttr(agent.name)}</span>${effortHtml}`;

    pill.addEventListener('click', async (e) => {
      if (e.target.closest('.pill-effort')) {
        e.stopPropagation();
        hooks.openEffortPopover(agent);
        return;
      }
      try {
        await apiFetch(`/api/agents/${encodeURIComponent(agent.id)}/toggle`, { method: 'POST' });
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    pill.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      void hooks.openNodeStudio(agent.id);
    });
    el.nodePills.appendChild(pill);

    if (agent.enabled) {
      const opt = document.createElement('option');
      opt.value = agent.id;
      opt.textContent = `综合: ${agent.name}`;
      el.rtSynth.appendChild(opt);
    }

    if (el.inspAgentRoles) {
      const row = document.createElement('div');
      row.className = 'insp-role-row';
      row.dataset.agentId = agent.id;
      row.style.setProperty('--node-color', color);
      row.title = '点击编辑此节点的 CLI / API 接入配置';
      const codexCaps = doctor?.codexCapabilities;
      const showTrustGuide = codexCaps?.hookStatus === 'untrusted' && codexCaps?.projectTrustState !== 'untrusted';
      const trustHintHtml = showTrustGuide
        ? `<div class="insp-trust-hint"><span>🔓 目录未信任：已自动回退收尾接力</span><button type="button" class="insp-trust-btn" title="复制一次性授权命令到剪贴板">复制授权命令</button></div>`
        : '';
      row.innerHTML = `<strong>${escapeAttr(agent.name)}</strong><span>${escapeAttr(agent.role)}</span>${trustHintHtml}`;
      row.querySelector('.insp-trust-btn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        const cmd = `codex exec --trust --skip-git-repo-check "ok"`;
        void copyToClipboard(cmd, '已复制授权命令，请在当前工作区终端运行一次后点「CLI 自检」刷新');
      });
      row.addEventListener('click', () => void hooks.openNodeStudio(agent.id));
      el.inspAgentRoles.appendChild(row);
    }
  }
}

export function renderDecisionLedger() {
  if (!el.inspLedger) return;
  const ledger = state.decisionLedger;
  el.btnPinLedger?.classList.toggle('hidden', !ledger);
  el.btnClearLedger?.classList.toggle('hidden', !ledger);

  if (!ledger) {
    el.inspLedger.innerHTML =
      '<div class="log-empty">执行 /roundtable 或 /summarize 后自动沉淀共识、分歧与推翻条件。</div>';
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

export async function runDoctorCheck(silent = false) {
  try {
    const data = await apiFetch('/api/doctor');
    for (const r of data.reports || []) {
      state.doctorById.set(r.agent.id, r.health);
    }
    renderNodesAndInspector();
    if (!silent) {
      const okCount = (data.reports || []).filter((r) => r.health.ok).length;
      toast(`CLI 自检完成：${okCount}/${data.reports.length} 个本地节点可用`);
    }
  } catch (err) {
    if (!silent) toast(`自检失败：${err.message}`, 'error');
  }
}

export function bindInspectorEvents() {
  el.btnToggleLeft?.addEventListener('click', () => {
    const willOpen = el.workspace.classList.contains('left-collapsed');
    if (willOpen && typeof window !== 'undefined' && window.innerWidth <= 960) {
      el.workspace.classList.add('right-collapsed');
      el.btnToggleRight?.classList.remove('active');
    }
    const collapsed = el.workspace.classList.toggle('left-collapsed');
    el.btnToggleLeft.classList.toggle('active', !collapsed);
    localStorage.setItem('bs.leftCollapsed', collapsed ? '1' : '0');
    syncDrawerBackdrop();
  });

  el.drawerBackdrop?.addEventListener('click', () => {
    el.workspace.classList.add('left-collapsed', 'right-collapsed');
    el.btnToggleLeft?.classList.remove('active');
    el.btnToggleRight?.classList.remove('active');
    syncDrawerBackdrop();
  });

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
    const currentlyClosed = el.workspace.classList.contains('right-collapsed');
    setInspectorOpen(currentlyClosed);
  });
  el.btnCloseInspector?.addEventListener('click', () => setInspectorOpen(false));

  el.btnNewSession.addEventListener('click', async () => {
    try {
      await apiFetch('/api/sessions/new', { method: 'POST' });
      toast('已开启新讨论室');
    } catch (err) {
      toast(err.message, 'error');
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
      localStorage.setItem('bs.leftCollapsed', '0');
    }
    state.renamingSessionId = state.sessionId;
    renderSessionList();
  });

  el.cfgPreset?.addEventListener('change', async () => {
    try {
      await apiFetch('/api/config', {
        method: 'PATCH',
        body: JSON.stringify({ presetId: el.cfgPreset.value }),
      });
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  el.cfgFallback.addEventListener('change', async () => {
    try {
      await apiFetch('/api/config', {
        method: 'PATCH',
        body: JSON.stringify({ fallbackTarget: el.cfgFallback.value }),
      });
    } catch (err) {
      toast(err.message, 'error');
    }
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
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  el.btnDoctor.addEventListener('click', () => void runDoctorCheck(false));
  el.btnExport.addEventListener('click', () => {
    window.location.href = '/api/export';
  });
  el.btnClearLog.addEventListener('click', () => {
    el.telemetryLog.innerHTML = '<div class="log-empty">等待传球与阶段事件...</div>';
  });

  el.btnPinLedger?.addEventListener('click', async () => {
    try {
      await apiFetch('/api/ledger/pin', { method: 'POST', body: JSON.stringify({}) });
      toast('已将结构化决策账本钉入讨论背景');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  el.btnClearLedger?.addEventListener('click', async () => {
    try {
      await apiFetch('/api/ledger', { method: 'DELETE' });
      toast('已清空当前决策账本');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}
