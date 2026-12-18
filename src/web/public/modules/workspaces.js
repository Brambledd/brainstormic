import { apiFetch, el, escapeAttr, state, toast } from './state.js';

let hooks = {
  renderSessionList: () => {},
  openNewSessionForWorkspace: () => {},
  closeMobileSessions: () => {},
  updatePrimaryButton: () => {},
};

const loadingWorkspaceSessions = new Set();

export function initWorkspaces(callbacks) {
  hooks = { ...hooks, ...callbacks };
}

export function getRememberedMembersForWorkspace(workspaceId, allAgents) {
  const validIds = new Set((allAgents || []).map((a) => a.id));
  const wsKey = workspaceId || 'ws-startup';
  try {
    const rawMap = localStorage.getItem('bs.lastRoomMembersByWs');
    if (rawMap) {
      const parsed = JSON.parse(rawMap);
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed[wsKey])) {
        return parsed[wsKey].filter((id) => validIds.has(id));
      }
    }
    if (wsKey === 'ws-startup' || wsKey === state.workspaceId) {
      const legacy = localStorage.getItem('bs.lastRoomMembers');
      if (legacy) {
        const parsedLegacy = JSON.parse(legacy);
        if (Array.isArray(parsedLegacy)) {
          return parsedLegacy.filter((id) => validIds.has(id));
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  return (allAgents || []).filter((a) => a.enabled).map((a) => a.id);
}

export function saveRememberedMembersForWorkspace(workspaceId, memberIds) {
  const wsKey = workspaceId || 'ws-startup';
  try {
    const raw = localStorage.getItem('bs.lastRoomMembersByWs');
    const parsed = raw ? JSON.parse(raw) : {};
    const map = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    map[wsKey] = [...memberIds];
    localStorage.setItem('bs.lastRoomMembersByWs', JSON.stringify(map));
    if (wsKey === 'ws-startup') {
      localStorage.setItem('bs.lastRoomMembers', JSON.stringify(memberIds));
    }
  } catch {
    // ignore
  }
}

export async function ensureWorkspaceSessionsLoaded(workspaceId, force = false) {
  if (!workspaceId) return;
  if (!force && state.sessionsByWorkspace.has(workspaceId)) return;
  if (loadingWorkspaceSessions.has(workspaceId)) return;
  loadingWorkspaceSessions.add(workspaceId);
  try {
    const data = await apiFetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions`);
    state.sessionsByWorkspace.set(workspaceId, {
      revision: data.revision || 1,
      sessions: data.sessions || [],
    });
    hooks.renderSessionList();
  } catch {
    // non-fatal background expand failure
  } finally {
    loadingWorkspaceSessions.delete(workspaceId);
  }
}

export async function selectWorkspace(workspaceId, sessionId = null) {
  if (!workspaceId) return;
  try {
    await apiFetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/select`, {
      method: 'POST',
      body: JSON.stringify(sessionId ? { sessionId } : {}),
    });
    hooks.closeMobileSessions();
  } catch (err) {
    toast(err.message, 'error');
  }
}

export async function toggleWorkspaceCollapsed(workspaceId, nextCollapsed) {
  const ws = (state.workspaces || []).find((w) => w.id === workspaceId);
  if (ws) ws.collapsed = nextCollapsed;
  hooks.renderSessionList();
  if (!nextCollapsed && !state.sessionsByWorkspace.has(workspaceId)) {
    void ensureWorkspaceSessionsLoaded(workspaceId);
  }
  try {
    await apiFetch(`/api/workspaces/${encodeURIComponent(workspaceId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ collapsed: nextCollapsed }),
    });
  } catch (err) {
    if (ws) ws.collapsed = !nextCollapsed;
    hooks.renderSessionList();
    toast(err.message, 'error');
  }
}

function closeWsDialog() {
  if (el.wsDialog?.open) el.wsDialog.close();
}

// Only used when the server has no desktop picker (e.g. a headless Linux host).
function askForPath() {
  el.wsDialogTitle.textContent = '添加工作区';
  el.wsDialogContext.textContent = '系统文件夹窗口不可用，请粘贴本机文件夹路径。';
  el.wsDialogBody.innerHTML = `
    <form id="ws-path-form">
      <label class="ws-path-input">
        <svg class="icon" aria-hidden="true"><use href="#i-folder"/></svg>
        <input id="ws-path-input" aria-label="文件夹路径" required placeholder="文件夹绝对路径" autocomplete="off" />
      </label>
      <p role="alert" class="ws-path-error"></p>
    </form>`;
  el.wsDialogFoot.innerHTML = `
    <button type="button" id="btn-ws-cancel" class="top-btn">取消</button>
    <button form="ws-path-form" type="submit" id="btn-ws-confirm" class="btn-primary-act">添加工作区</button>`;
  const form = el.wsDialogBody.querySelector('form');
  const input = form.querySelector('input');
  const submit = el.wsDialogFoot.querySelector('#btn-ws-confirm');
  let result = null;
  const closed = new Promise((resolve) => {
    el.wsDialog.addEventListener('close', () => resolve(result), { once: true });
  });
  el.wsDialogFoot.querySelector('#btn-ws-cancel').onclick = closeWsDialog;
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (submit.disabled || !input.value.trim()) return;
    input.readOnly = submit.disabled = true;
    try {
      const preview = await apiFetch('/api/workspaces/preview', {
        method: 'POST', body: JSON.stringify({ path: input.value.trim(), includeGitDetails: false }),
      });
      if (!form.isConnected || !el.wsDialog.open) return;
      result = preview;
      closeWsDialog();
    } catch (err) {
      form.querySelector('[role=alert]').textContent = err.message;
      input.readOnly = submit.disabled = false;
      input.focus();
    }
  };
  el.wsDialog.showModal();
  input.focus();
  return closed;
}

let picking = false;

export async function chooseWorkspace(trigger, stillOpen = () => true) {
  if (picking || !state.workspacesEnabled) return null;
  const { epoch, workspaceId, sessionId } = state;
  const current = () => stillOpen() && epoch === state.epoch &&
    workspaceId === state.workspaceId && sessionId === state.sessionId;
  picking = true;
  trigger.disabled = true;
  trigger.setAttribute('aria-busy', 'true');
  try {
    let preview;
    try {
      preview = await apiFetch('/api/workspaces/pick-folder', { method: 'POST', body: '{}' });
    } catch (err) {
      if (!current()) return null;
      if (err.data?.code !== 'PICKER_UNAVAILABLE' && err.status !== 404) throw err;
      preview = await askForPath();
    }
    if (!preview || preview.cancelled || !current()) return null;
    if (preview.duplicateWorkspaceId) return preview.duplicateWorkspaceId;
    if (!preview.previewToken) throw new Error('请重启 Web 服务以启用文件夹选择。');
    const requestId = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const reg = await apiFetch('/api/workspaces', {
      method: 'POST', body: JSON.stringify({ previewToken: preview.previewToken, requestId }),
    });
    if (Array.isArray(reg.workspaces) && reg.registryRevision >= state.registryRevision) {
      state.workspaces = reg.workspaces;
      state.registryRevision = reg.registryRevision;
      hooks.renderSessionList();
    }
    if (!current()) return null;
    if (reg.created) toast(`已添加「${reg.workspace.displayPath || reg.workspace.name}」· 默认只读`);
    return reg.workspace.id;
  } catch (err) {
    if (current()) toast(err.message || '无法添加工作区', 'error');
    return null;
  } finally {
    picking = false;
    trigger.disabled = false;
    trigger.removeAttribute('aria-busy');
    if (current()) trigger.focus({ preventScroll: true });
  }
}

export function openRemoveWorkspaceDialog(ws) {
  if (!ws || ws.isStartup || !el.wsDialog) return;
  el.wsDialogTitle.textContent = `从列表移除「${ws.name}」`;
  el.wsDialogContext.textContent = ws.rootPath || ws.displayPath || '';
  el.wsDialogBody.innerHTML = `
    <div class="ws-remove-note">
      <p>仅解除本服务与该工作区的关联，<strong>完整保留磁盘上的全部文件、Git 仓库、配置与历史讨论记录</strong>。</p>
      <p class="ws-remove-sub">以后随时可以通过「添加工作区」重新挂载并读回历史讨论。</p>
    </div>
  `;
  el.wsDialogFoot.innerHTML = `
    <button type="button" id="btn-ws-cancel" class="top-btn">取消</button>
    <button type="button" id="btn-ws-remove-confirm" class="top-btn top-btn-danger">从列表移除</button>
  `;

  el.wsDialogFoot.querySelector('#btn-ws-cancel').addEventListener('click', closeWsDialog);
  const confirmBtn = el.wsDialogFoot.querySelector('#btn-ws-remove-confirm');
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    try {
      const res = await apiFetch(`/api/workspaces/${encodeURIComponent(ws.id)}`, {
        method: 'DELETE',
        body: JSON.stringify({ registryRevision: state.registryRevision }),
      });
      if (Array.isArray(res.workspaces)) {
        state.workspaces = res.workspaces;
        state.registryRevision = res.registryRevision || state.registryRevision;
      }
      state.sessionsByWorkspace.delete(ws.id);
      closeWsDialog();
      toast(`已将「${ws.name}」从列表移除（磁盘文件已保留）`);
      hooks.renderSessionList();
    } catch (err) {
      confirmBtn.disabled = false;
      toast(err.message, 'error');
    }
  });

  el.wsDialog.showModal();
}

export function renderWorkspaceRecoveryBanner() {
  if (!el.wsRecoveryBanner) return;
  const removed = state.removedWorkspace;
  const unavailable = !removed && state.workspaceAvailability && state.workspaceAvailability !== 'ready';
  const worktreeUnavailable =
    !removed && !unavailable && state.executionRootId && state.executionRootId !== 'primary' && state.executionAvailable === false;

  if (!removed && !unavailable && !worktreeUnavailable) {
    el.wsRecoveryBanner.classList.add('hidden');
    el.wsRecoveryBanner.innerHTML = '';
    return;
  }

  el.wsRecoveryBanner.classList.remove('hidden');
  if (worktreeUnavailable) {
    const wt = state.worktree;
    const isRemoved = wt?.state === 'removed';
    const branchLabel = wt?.branch ? `分支 ${escapeAttr(wt.branch)}` : escapeAttr(state.executionRootId);
    el.wsRecoveryBanner.innerHTML = `
      <div class="ws-recovery-text">
        <strong>${isRemoved ? '该讨论室绑定的独立工作树已清理' : '独立工作树不可用 · 已冻结写入与执行'}（${branchLabel}）</strong>
        <span>${escapeAttr(state.executionUnavailableReason || '聊天记录与历史差异快照已保留为只读；主工作区未受影响。')}</span>
      </div>
      <div class="ws-recovery-actions">
        ${!isRemoved ? '<button type="button" class="top-btn" id="btn-wt-recheck">重新检测</button>' : ''}
        <button type="button" class="btn-primary-act" id="btn-wt-open-primary">回到主目录讨论</button>
      </div>
    `;
    el.wsRecoveryBanner
      .querySelector('#btn-wt-recheck')
      ?.addEventListener('click', () => void selectWorkspace(state.workspaceId, state.sessionId || null));
    el.wsRecoveryBanner
      .querySelector('#btn-wt-open-primary')
      ?.addEventListener('click', async () => {
        try {
          await apiFetch('/api/sessions/new', {
            method: 'POST',
            body: JSON.stringify({ targetWorkspaceId: state.workspaceId, directoryMode: 'primary' }),
          });
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    return;
  }
  if (removed) {
    el.wsRecoveryBanner.innerHTML = `
      <div class="ws-recovery-text">
        <strong>工作区「${escapeAttr(removed.name)}」已从列表移除</strong>
        <span>磁盘文件与讨论记录已保留；当前窗口已停止写入以免误发到其他项目。</span>
      </div>
      <div class="ws-recovery-actions">
        <button type="button" class="btn-primary-act" id="btn-ws-return-startup">返回启动项目</button>
      </div>
    `;
    el.wsRecoveryBanner
      .querySelector('#btn-ws-return-startup')
      ?.addEventListener('click', () => void selectWorkspace('ws-startup'));
    return;
  }

  const currentWs = (state.workspaces || []).find((w) => w.id === state.workspaceId);
  const canRemove = Boolean(currentWs && !currentWs.isStartup);
  el.wsRecoveryBanner.innerHTML = `
    <div class="ws-recovery-text">
      <strong>工作区目录异常（${state.workspaceAvailability === 'identity-changed' ? '目录身份已变化' : '目录不可访问'}）</strong>
      <span>${escapeAttr(state.workspaceAvailabilityReason || '请确认目录是否存在或重新挂载。')}</span>
    </div>
    <div class="ws-recovery-actions">
      <button type="button" class="top-btn" id="btn-ws-recheck">重新检测</button>
      ${canRemove ? '<button type="button" class="top-btn top-btn-danger" id="btn-ws-remove-broken">从列表移除</button>' : ''}
      ${!state.isStartupWorkspace ? '<button type="button" class="btn-primary-act" id="btn-ws-return-startup">返回启动项目</button>' : ''}
    </div>
  `;
  el.wsRecoveryBanner
    .querySelector('#btn-ws-recheck')
    ?.addEventListener('click', () => void selectWorkspace(state.workspaceId, state.sessionId || null));
  el.wsRecoveryBanner
    .querySelector('#btn-ws-remove-broken')
    ?.addEventListener('click', () => currentWs && openRemoveWorkspaceDialog(currentWs));
  el.wsRecoveryBanner
    .querySelector('#btn-ws-return-startup')
    ?.addEventListener('click', () => void selectWorkspace('ws-startup'));
}

export function renderWorkspaceGroupedList({ renderSessionCard }) {
  const filter = state.sessionFilter.trim().toLowerCase();
  el.sessionList.innerHTML = '';

  const workspaces = state.workspaces || [];
  if (workspaces.length === 0) {
    el.sessionList.innerHTML = '<div class="session-empty">暂无工作区</div>';
    return;
  }

  for (const ws of workspaces) {
    const isCurrentWs = !state.removedWorkspace && ws.id === state.workspaceId;
    const isCollapsed = Boolean(ws.collapsed) && !filter;
    const cached = state.sessionsByWorkspace.get(ws.id);
    const rawSessions = isCurrentWs ? (state.sessions || []) : (cached?.sessions || []);
    const list = [];
    const seen = new Set();
    for (const s of rawSessions) {
      seen.add(s.id);
      if (isCurrentWs && s.id === state.sessionId) {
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
    if (isCurrentWs && state.sessionId && !seen.has(state.sessionId)) {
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
            s.id.toLowerCase().includes(filter) ||
            ws.name.toLowerCase().includes(filter),
        )
      : list;

    if (filter && filtered.length === 0 && !ws.name.toLowerCase().includes(filter)) {
      continue;
    }

    const group = document.createElement('section');
    group.className = `ws-group ${isCurrentWs ? 'is-current' : ''} ${ws.availability !== 'ready' ? 'is-broken' : ''}`;
    group.dataset.workspaceId = ws.id;

    const badges = [];
    if (ws.availability !== 'ready') {
      badges.push('<span class="ws-activity-badge broken">失联</span>');
    } else if (ws.runningCount > 0) {
      badges.push(`<span class="ws-activity-badge running">运行中 ${ws.runningCount}</span>`);
    } else if (ws.waitingCount > 0) {
      badges.push(`<span class="ws-activity-badge waiting">等待 ${ws.waitingCount}</span>`);
    } else if (ws.lastOutcome === 'failed') {
      badges.push('<span class="ws-activity-badge failed">失败</span>');
    }

    const head = document.createElement('div');
    head.className = 'ws-group-head';
    const fullTip = ws.rootPath ? `${ws.name}\n${ws.rootPath}${ws.isStartup ? '\n（启动项目）' : ''}` : ws.displayPath;
    head.innerHTML = `
      <button type="button" class="ws-collapse-btn" aria-expanded="${String(!isCollapsed)}" title="${isCollapsed ? '展开工作区' : '收起工作区'}">
        <svg class="icon" aria-hidden="true"><use href="#i-down"/></svg>
      </button>
      <button type="button" class="ws-name-btn" title="${escapeAttr(fullTip)}">
        <span class="ws-name-text">${escapeAttr(ws.displayPath || ws.name)}</span>
        ${ws.isStartup ? '<span class="ws-startup-tag">启动</span>' : ''}
      </button>
      <div class="ws-group-meta">
        ${badges.join('')}
        <button type="button" class="ws-act-btn" data-ws-act="new" title="在此工作区新建讨论室" aria-label="在 ${escapeAttr(ws.name)} 新建讨论室">
          <svg class="icon" aria-hidden="true"><use href="#i-plus"/></svg>
        </button>
        ${
          !ws.isStartup
            ? `<button type="button" class="ws-act-btn danger" data-ws-act="remove" title="从列表移除（保留磁盘文件）" aria-label="从列表移除 ${escapeAttr(ws.name)}"><svg class="icon" aria-hidden="true"><use href="#i-close"/></svg></button>`
            : ''
        }
      </div>
    `;

    head.querySelector('.ws-collapse-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      void toggleWorkspaceCollapsed(ws.id, !ws.collapsed);
    });
    head.querySelector('.ws-name-btn').addEventListener('click', () => {
      if (isCurrentWs) {
        hooks.closeMobileSessions();
        return;
      }
      void selectWorkspace(ws.id);
    });
    head.querySelector('[data-ws-act="new"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      hooks.openNewSessionForWorkspace(ws.id);
    });
    head.querySelector('[data-ws-act="remove"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      openRemoveWorkspaceDialog(ws);
    });

    group.appendChild(head);

    if (!isCollapsed) {
      if (!isCurrentWs && !cached && !loadingWorkspaceSessions.has(ws.id)) {
        void ensureWorkspaceSessionsLoaded(ws.id);
      }
      const body = document.createElement('div');
      body.className = 'ws-group-body';
      if (!isCurrentWs && !cached) {
        body.innerHTML = '<div class="ws-group-empty">正在读取讨论记录…</div>';
      } else if (filtered.length === 0) {
        body.innerHTML = '<div class="ws-group-empty">暂无讨论 · 点击右侧 ＋ 新建</div>';
      } else {
        for (const s of filtered) {
          body.appendChild(
            renderSessionCard(s, {
              workspaceId: ws.id,
              isCurrentWorkspace: isCurrentWs,
              isActive: isCurrentWs && s.id === state.sessionId,
            }),
          );
        }
      }
      group.appendChild(body);
    }

    el.sessionList.appendChild(group);
  }
}

function openWorkspaceList() {
  if (!state.workspacesEnabled || picking) return;
  el.wsDialogTitle.textContent = '工作区';
  el.wsDialogContext.textContent = '选择要打开的项目文件夹';
  el.wsDialogBody.replaceChildren();
  for (const ws of state.workspaces) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'ws-choice';
    row.dataset.workspaceId = ws.id;
    const current = ws.id === state.workspaceId;
    if (current) row.setAttribute('aria-current', 'true');
    const label = ws.displayPath || ws.name;
    const path = ws.rootPath && ws.rootPath !== label ? ws.rootPath : '';
    row.innerHTML = `
      <svg class="icon" aria-hidden="true"><use href="#i-folder"/></svg>
      <span>${escapeAttr(label)}${path ? '<small>' + escapeAttr(path) + '</small>' : ''}</span>
      ${current ? '<span class="ws-choice-current">当前</span>' : ''}`;
    row.onclick = () => {
      closeWsDialog();
      if (ws.id !== state.workspaceId) void selectWorkspace(ws.id);
    };
    el.wsDialogBody.append(row);
  }
  el.wsDialogFoot.innerHTML = `
    <button type="button" class="btn-primary-act" id="btn-add-workspace">
      <svg class="icon" aria-hidden="true"><use href="#i-plus"/></svg>添加工作区
    </button>`;
  el.wsDialogFoot.querySelector('#btn-add-workspace').onclick = async () => {
    closeWsDialog();
    const id = await chooseWorkspace(el.btnWorkspaces);
    if (id) await selectWorkspace(id);
  };
  el.wsDialog.showModal();
  el.wsDialogBody.querySelector('[aria-current]')?.focus();
}

export function bindWorkspaceEvents() {
  el.btnWorkspaces.addEventListener('click', openWorkspaceList);
  el.btnWsDialogClose?.addEventListener('click', closeWsDialog);
  el.wsDialog?.addEventListener('click', (e) => {
    if (e.target === el.wsDialog) closeWsDialog();
  });
}
