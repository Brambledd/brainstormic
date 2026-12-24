import { apiFetch, copyToClipboard, distro, el, escapeAttr, state, storagePrefix, toast, wslId } from './state.js';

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
    const rawMap = localStorage.getItem(storagePrefix + 'bs.lastRoomMembersByWs');
    if (rawMap) {
      const parsed = JSON.parse(rawMap);
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed[wsKey])) {
        return parsed[wsKey].filter((id) => validIds.has(id));
      }
    }
    if (wsKey === 'ws-startup' || wsKey === state.workspaceId) {
      const legacy = localStorage.getItem(storagePrefix + 'bs.lastRoomMembers');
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
    const raw = localStorage.getItem(storagePrefix + 'bs.lastRoomMembersByWs');
    const parsed = raw ? JSON.parse(raw) : {};
    const map = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    map[wsKey] = [...memberIds];
    localStorage.setItem(storagePrefix + 'bs.lastRoomMembersByWs', JSON.stringify(map));
    if (wsKey === 'ws-startup') {
      localStorage.setItem(storagePrefix + 'bs.lastRoomMembers', JSON.stringify(memberIds));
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
  el.wsDialogContext.textContent = distro
    ? '请输入发行版内的 Linux 绝对路径，例如 /home/me/project。'
    : '系统文件夹窗口不可用，请粘贴本机文件夹路径。';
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

function wslAction(action, body = {}) {
  return apiFetch('/api/wsl/' + action, { method: 'POST', body: JSON.stringify(body) });
}

// Keep the Windows room mounted, including its unsent message and attachments.
function openLinuxRoom({ id, name }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'ws-linux';
  dialog.setAttribute('aria-label', 'WSL · ' + name);
  dialog.addEventListener('cancel', event => event.preventDefault());
  const bar = document.createElement('div');
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  const back = document.createElement('button');
  back.type = 'button';
  back.className = 'top-btn';
  back.textContent = '返回 Windows';
  bar.append('WSL · ' + name, status, back);
  const frame = document.createElement('iframe');
  frame.title = 'WSL · ' + name;
  frame.src = '/#' + new URLSearchParams({ wsl: id, distro: name });
  function finish() {
    dialog.close();
    dialog.remove();
    el.btnWorkspaces.focus();
  }
  back.onclick = async () => {
    back.disabled = true;
    try {
      await wslAction('disconnect', { id });
      finish();
    } catch (error) {
      if (error.status === 410) return finish();
      status.textContent = error.message;
      back.disabled = false;
    }
  };
  frame.addEventListener('wsl-return', () => back.click());
  frame.addEventListener('wsl-interrupted', async () => {
    if (back.disabled) return;
    const current = await apiFetch('/api/wsl').catch(() => null);
    if (current && current.active?.id !== id && dialog.open && !back.disabled) {
      finish();
      toast('WSL 连接中断，已返回 Windows。', 'error');
    }
  });
  dialog.append(bar, frame);
  document.body.append(dialog);
  dialog.showModal();
}

async function webEnvironment() {
  if (wslId !== null) {
    return { distro, returnToWindows: () => {
      closeWsDialog();
      window.frameElement?.dispatchEvent(new Event('wsl-return'));
    } };
  }
  const info = await apiFetch('/api/wsl');
  if (!info.available) return null;
  return {
    nodeVersion: info.nodeVersion,
    list: () => info.active ? { names: [info.active.name] } : wslAction('list'),
    connect: name => wslAction('connect', { name }),
  };
}

async function showDistributions(environment) {
  el.wsDialogTitle.textContent = '连接 WSL';
  el.wsDialogContext.textContent = '选择信任的发行版。CLI、Git 和验证命令都在 Linux 中运行，使用发行版内的配置和账号。';
  const status = document.createElement('p');
  status.className = 'git-dialog-context';
  status.setAttribute('role', 'status');
  status.textContent = '正在查找已安装的发行版…';
  el.wsDialogBody.replaceChildren(status);
  el.wsDialogFoot.innerHTML = '<button type="button" class="top-btn">返回工作区</button>';
  const back = el.wsDialogFoot.firstChild;
  back.onclick = openWorkspaceList;
  back.focus();
  try {
    const { names, error } = await environment.list();
    if (!status.isConnected || !el.wsDialog.open) return;
    if (!names?.length) {
      status.textContent = error || '没有可用的发行版。可在 PowerShell 运行 wsl --list --verbose 检查。';
      return;
    }
    status.textContent = '需要 Linux 版 Node.js ' + (environment.nodeVersion || 20) + ' 或更高版本。可从工作区返回 Windows。';
    for (const name of names) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ws-choice';
      button.textContent = name;
      button.onclick = async () => {
        status.textContent = '正在连接 ' + name + '…';
        button.disabled = true;
        try {
          const result = await environment.connect(name);
          if (!status.isConnected || !el.wsDialog.open) return;
          if (result.active || result.ok) {
            closeWsDialog();
            if (result.active) openLinuxRoom(result.active);
          } else status.textContent = result.error;
        } catch (error) {
          status.textContent = error.message || '无法连接 WSL，请稍后重试。';
        } finally {
          button.disabled = false;
        }
      };
      el.wsDialogBody.insertBefore(button, status);
    }
    el.wsDialogBody.firstChild.focus();
  } catch (error) {
    status.textContent = error.message || '无法读取发行版，请重新打开工作区重试。';
  }
}

async function openPhone() {
  const wsName = state.workspaceName || '当前工作区';
  const totalWs = Math.max(1, (state.workspaces || []).length);
  const isFullAuto = state.config?.permissionMode === 'full';
  el.wsDialogTitle.textContent = '连接 Android 手机';
  el.wsDialogContext.textContent = '手机可独立切换讨论室，不干扰电脑当前页面';
  el.wsDialogBody.innerHTML = `
    <div class="ws-phone">
      <label>局域网 / 本机网络地址<select aria-label="电脑网络地址"></select></label>
      <div class="ws-phone-group">
        <span class="ws-phone-label">操作权限</span>
        <div class="ws-phone-segmented" role="radiogroup" aria-label="手机操作权限">
          <label class="ws-phone-opt"><input type="radio" name="ws-phone-control" value="control" checked> <span>允许远程操作<small>发消息、新建会话、停任务</small></span></label>
          <label class="ws-phone-opt"><input type="radio" name="ws-phone-control" value="readonly"> <span>仅查看<small>浏览和切换会话，不可发言</small></span></label>
        </div>
        ${isFullAuto ? '<p class="ws-phone-warn">注意：当前工作区处于「全自动」权限，允许远程操作后手机可直接指挥智能体改文件或执行命令。</p>' : ''}
      </div>
      <div class="ws-phone-group">
        <span class="ws-phone-label">授权工作区范围</span>
        <div class="ws-phone-segmented" role="radiogroup" aria-label="授权工作区范围">
          <label class="ws-phone-opt"><input type="radio" name="ws-phone-scope" value="current" checked> <span>仅当前工作区<small>${escapeAttr(wsName)} 下全部讨论室</small></span></label>
          <label class="ws-phone-opt"><input type="radio" name="ws-phone-scope" value="all" ${totalWs <= 1 ? 'disabled' : ''}> <span>全部已添加工作区<small>共 ${totalWs} 个工作区</small></span></label>
        </div>
      </div>
      <div class="ws-phone-tailnet" id="ws-phone-tailnet"></div>
      <p>开启内嵌跨网后，二维码会同时携带局域网与 Tailscale 地址，手机优先直连局域网，切 4G/5G 自动走跨网。</p>
      <div class="ws-phone-code"></div>
      <output role="status"></output>
    </div>`;
  el.wsDialogFoot.innerHTML = `
    <button type="button" class="top-btn">返回</button>
    <button type="button" class="top-btn hidden">撤销授权</button>
    <button type="button" class="btn-primary-act" disabled>生成二维码</button>`;
  const [back, revoke, pair] = el.wsDialogFoot.querySelectorAll('button');
  const form = el.wsDialogBody.firstElementChild;
  const select = form.querySelector('select');
  const controlRadios = [...form.querySelectorAll('input[name="ws-phone-control"]')];
  const scopeRadios = [...form.querySelectorAll('input[name="ws-phone-scope"]')];
  const getControl = () => controlRadios.find(r => r.checked)?.value === 'control';
  const setControl = (val) => {
    for (const r of controlRadios) r.checked = (r.value === (val ? 'control' : 'readonly'));
  };
  const getScopeMode = () => scopeRadios.find(r => r.checked)?.value === 'all' ? 'all' : 'current';
  const setScopeMode = (val) => {
    for (const r of scopeRadios) r.checked = (r.value === (val === 'all' ? 'all' : 'current'));
  };
  const tailnetBox = form.querySelector('#ws-phone-tailnet');
  const status = form.querySelector('output');
  const qr = form.querySelector('.ws-phone-code');
  back.onclick = openWorkspaceList;
  back.focus();
  const target = state.sessionId;
  const epoch = state.epoch;
  let working = false;
  let deadline = 0;
  let lastTailnet = null;
  let includeTailnet = true;
  const visible = () => form.isConnected && el.wsDialog.open;

  function renderTailnetPanel(tailnet, link) {
    lastTailnet = tailnet || { available: false, state: 'unavailable' };
    tailnetBox.replaceChildren();
    const head = document.createElement('div');
    head.className = 'ws-phone-tailnet-head';
    const title = document.createElement('span');
    title.textContent = '跨网连接 · 内嵌 Tailscale';
    const badge = document.createElement('span');
    badge.className = 'ws-phone-tailnet-badge';
    head.append(title, badge);
    tailnetBox.append(head);

    const desc = document.createElement('p');
    const actions = document.createElement('div');
    actions.className = 'ws-phone-tailnet-actions';

    if (!lastTailnet.available || lastTailnet.state === 'unavailable') {
      badge.textContent = '未内置';
      desc.textContent = '当前构建未包含内嵌 Tailscale 组件，可直接使用局域网或系统已安装的 Tailscale 网卡。';
      tailnetBox.append(desc);
      return;
    }

    if (lastTailnet.state === 'running') {
      badge.textContent = '已就绪 · ' + (lastTailnet.ip || '');
      badge.classList.add('ok');
      desc.textContent = (lastTailnet.account ? `账号：${lastTailnet.account} · ` : '') +
        (includeTailnet ? '生成二维码时将自动包含跨网地址（局域网优先，切 5G 自动走跨网）。' : '当前仅使用上方所选局域网地址。');
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'top-btn';
      toggleBtn.disabled = Boolean(link);
      toggleBtn.textContent = includeTailnet ? '二维码包含跨网：开' : '二维码包含跨网：关';
      toggleBtn.onclick = () => {
        includeTailnet = !includeTailnet;
        renderTailnetPanel(lastTailnet, link);
        pair.disabled = !select.value && !(includeTailnet && lastTailnet.state === 'running');
      };
      const logoutBtn = document.createElement('button');
      logoutBtn.type = 'button';
      logoutBtn.className = 'top-btn';
      logoutBtn.disabled = Boolean(link);
      logoutBtn.textContent = '退出账号';
      logoutBtn.onclick = () => void update('tailnet_logout');
      actions.append(toggleBtn, logoutBtn);
      tailnetBox.append(desc, actions);
      return;
    }

    if (lastTailnet.state === 'needs_login') {
      badge.textContent = '待登录';
      badge.classList.add('warn');
      desc.textContent = lastTailnet.loginUrl
        ? '首次跨网请在浏览器登录你的免费 Tailscale 账号（免安装客户端），完成后此处会自动就绪。'
        : '正在获取 Tailscale 登录链接…';
      if (lastTailnet.loginUrl) {
        const openLink = document.createElement('a');
        openLink.className = 'top-btn';
        openLink.href = lastTailnet.loginUrl;
        openLink.target = '_blank';
        openLink.rel = 'noopener noreferrer';
        openLink.textContent = '去浏览器登录 Tailscale';
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'top-btn';
        copyBtn.textContent = '复制登录链接';
        copyBtn.onclick = () => void copyToClipboard(lastTailnet.loginUrl, '已复制 Tailscale 登录链接');
        actions.append(openLink, copyBtn);
      }
      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.className = 'top-btn';
      stopBtn.textContent = '暂不启用';
      stopBtn.onclick = () => void update('tailnet_stop');
      actions.append(stopBtn);
      tailnetBox.append(desc, actions);
      return;
    }

    if (lastTailnet.state === 'starting') {
      badge.textContent = '连接中…';
      badge.classList.add('warn');
      desc.textContent = '正在启动内嵌 Tailscale 节点并连接协调网络…';
      tailnetBox.append(desc);
      return;
    }

    if (lastTailnet.state === 'error') {
      badge.textContent = '异常';
      badge.classList.add('warn');
      desc.textContent = '内嵌 Tailscale 启动失败：' + (lastTailnet.error || '请检查网络后重试');
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'top-btn';
      retryBtn.textContent = '重试开启跨网';
      retryBtn.onclick = () => void update('tailnet_start');
      actions.append(retryBtn);
      tailnetBox.append(desc, actions);
      return;
    }

    badge.textContent = '未开启';
    desc.textContent = '开启后电脑和手机均无需另装 Tailscale App，出门用 4G/5G 也能直连本讨论室。';
    const startBtn = document.createElement('button');
    startBtn.type = 'button';
    startBtn.className = 'top-btn';
    startBtn.disabled = Boolean(link);
    startBtn.textContent = '开启内嵌跨网连接';
    startBtn.onclick = () => void update('tailnet_start');
    actions.append(startBtn);
    tailnetBox.append(desc, actions);
  }

  async function update(action) {
    if (!visible() || working) return;
    if (target !== state.sessionId || epoch !== state.epoch) {
      openWorkspaceList();
      return;
    }
    working = true;
    try {
      const useTailnet = action === 'pair' && includeTailnet && lastTailnet?.state === 'running';
      const { addresses, link, payload, tailnet } = await apiFetch('/api/phone/room', {
        method: 'POST',
        body: JSON.stringify({
          action,
          ip: select.value,
          control: getControl(),
          scopeMode: getScopeMode(),
          useTailnet,
        }),
      });
      if (!visible()) return;
      if (!select.length || (action === 'status' && !link && !addresses.some(a => a.ip === select.value))) {
        select.replaceChildren(...addresses.map(({ name, ip }) => new Option(name + ' · ' + ip, ip)));
      }
      renderTailnetPanel(tailnet, link);
      if (link) {
        setControl(link.control);
        setScopeMode(link.scopeMode);
        if (link.lanAddress) select.value = link.lanAddress.split(':')[0];
        if (link.tailnetAddress) includeTailnet = true;
      } else if (select.disabled) {
        setControl(true);
        setScopeMode('current');
      }
      if (payload) {
        const { renderSVG } = await import('../vendor/uqr/uqr-0.1.2.js');
        deadline = link.expires;
        qr.innerHTML = renderSVG(payload, { border: 4 });
      }
      if (!link || link.paired || deadline !== link.expires) qr.replaceChildren();
      select.disabled = Boolean(link);
      for (const r of controlRadios) r.disabled = Boolean(link);
      for (const r of scopeRadios) r.disabled = Boolean(link) || (r.value === 'all' && totalWs <= 1);
      pair.classList.toggle('hidden', Boolean(link));
      const tailnetReady = includeTailnet && tailnet?.state === 'running';
      pair.disabled = !select.value && !tailnetReady;
      revoke.classList.toggle('hidden', !link);
      revoke.textContent = link?.paired ? '撤销授权' : '取消配对';
      const addrSummary = [link?.lanAddress, link?.tailnetAddress].filter(Boolean).join(' / ') || link?.address || '';
      const scopeLabel = link?.scopeMode === 'all' ? `全部 ${link.workspaceCount || totalWs} 个工作区` : wsName;
      status.textContent = link?.paired
        ? `已配对 · ${scopeLabel} · ${link.control ? '允许远程操作' : '仅查看'}（手机当前在：${link.title}）。电脑与手机可各自独立切换会话。`
        : link ? (qr.firstChild ? addrSummary + ' · 请在 5 分钟内扫码，勿分享二维码。' : '已有待扫描的二维码，可取消后重新生成。')
          : (select.value || tailnetReady) ? '请使用新版 Android 应用扫码。' : '没有可用私网地址，请先连接 Wi-Fi 或开启内嵌跨网连接。';
    } catch (error) {
      status.textContent = error.message;
      if (action !== 'status') toast(error.message, 'error');
    } finally {
      working = false;
    }
  }
  pair.onclick = () => update('pair');
  revoke.onclick = () => update('revoke');
  await update('status');
  const timer = setInterval(() => {
    if (!visible()) clearInterval(timer);
    else void update('status');
  }, 2000);
}

function openWorkspaceList() {
  if (!state.workspacesEnabled || picking) return;
  el.wsDialogTitle.textContent = distro ? '工作区 · WSL · ' + distro : '工作区';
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
  const add = el.wsDialogFoot.querySelector('#btn-add-workspace');
  if (!distro) {
    const phone = document.createElement('button');
    phone.id = 'btn-connect-phone';
    phone.type = 'button';
    phone.className = 'top-btn';
    phone.textContent = '连接手机…';
    phone.onclick = openPhone;
    el.wsDialogFoot.prepend(phone);
  }
  function offerEnvironment(environment) {
    if (!environment || !add.isConnected) return;
    const switcher = document.createElement('button');
    switcher.type = 'button';
    switcher.className = 'top-btn';
    switcher.textContent = environment.distro ? '返回 Windows' : '连接 WSL…';
    switcher.onclick = environment.distro ? () => environment.returnToWindows() : () => showDistributions(environment);
    el.wsDialogFoot.prepend(switcher);
  }
  if (window.desktopEnvironment) offerEnvironment(window.desktopEnvironment);
  else void webEnvironment().then(offerEnvironment).catch(() => {});
  add.onclick = async () => {
    closeWsDialog();
    const id = await chooseWorkspace(el.btnWorkspaces);
    if (id) await selectWorkspace(id);
  };
  if (!el.wsDialog.open) el.wsDialog.showModal();
  el.wsDialogBody.querySelector('[aria-current]')?.focus();
}

export function openPhoneDialog() {
  if (!state.workspacesEnabled || distro) return;
  if (!el.wsDialog.open) el.wsDialog.showModal();
  void openPhone();
}

export function renderTopbarEnvPills() {
  if (el.btnEnvPill) {
    if (distro) {
      el.btnEnvPill.classList.remove('hidden');
      el.btnEnvPill.classList.add('is-wsl');
      el.btnEnvPill.innerHTML = `<span class="led led-amber"></span><span>WSL · ${escapeAttr(distro)}</span>`;
      el.btnEnvPill.title = '当前运行在 WSL 发行版中，点击管理工作区或返回 Windows';
    } else if (state.workspacesEnabled && state.workspaceName) {
      const wtTag = state.worktree?.branch ? ` · ${state.worktree.branch}` : '';
      el.btnEnvPill.classList.remove('hidden');
      el.btnEnvPill.classList.remove('is-wsl');
      el.btnEnvPill.innerHTML = `<svg class="icon" aria-hidden="true"><use href="#i-folder"/></svg><span>${escapeAttr(state.workspaceName + wtTag)}</span>`;
      el.btnEnvPill.title = `当前工作区：${state.workspaceDisplayPath || state.workspaceName}（点击切换工作区${/^Win/.test(navigator.platform) ? '、WSL ' : ''}或连接手机）`;
    } else {
      el.btnEnvPill.classList.add('hidden');
    }
  }
  if (el.btnPhonePill) {
    const link = !distro ? state.phoneLink : null;
    if (link) {
      el.btnPhonePill.classList.remove('hidden');
      el.btnPhonePill.classList.toggle('is-paired', Boolean(link.paired));
      const ledCls = link.paired ? 'led-green' : 'led-amber led-pulse';
      const label = link.paired
        ? `手机已连 · ${link.control ? '可操作' : '只读'}`
        : '手机待扫码';
      el.btnPhonePill.innerHTML = `<span class="led ${ledCls}"></span><span>${label}</span>`;
      el.btnPhonePill.title = `${link.address || ''} · 点击查看或撤销手机授权`;
    } else {
      el.btnPhonePill.classList.add('hidden');
    }
  }
}

export function bindWorkspaceEvents() {
  el.btnWorkspaces.addEventListener('click', openWorkspaceList);
  el.btnEnvPill?.addEventListener('click', openWorkspaceList);
  el.btnPhonePill?.addEventListener('click', openPhoneDialog);
  el.btnWsDialogClose?.addEventListener('click', closeWsDialog);
  el.wsDialog?.addEventListener('click', (e) => {
    if (e.target === el.wsDialog) closeWsDialog();
  });
}
