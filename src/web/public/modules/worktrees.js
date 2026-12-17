import { apiFetch, el, escapeAttr, state, toast } from './state.js';

function closeDialog() {
  if (el.wsDialog?.open) el.wsDialog.close();
}

export async function previewWorktree(sourceSessionId = null) {
  return apiFetch('/api/worktrees/preview', {
    method: 'POST',
    body: JSON.stringify(sourceSessionId ? { sourceSessionId } : {}),
  });
}

export async function openMergeWorktreeDialog(wt) {
  if (!wt || !el.wsDialog) return;
  let plan;
  try {
    plan = await apiFetch('/api/worktrees/prepare-merge', {
      method: 'POST',
      body: JSON.stringify({ worktreeId: wt.id }),
    });
  } catch (err) {
    toast(err.message, 'error');
    return;
  }

  el.wsDialogTitle.textContent = `合入主分支 · ${plan.branch}`;
  el.wsDialogContext.textContent = `源提交 ${String(plan.sourceOid || '').slice(0, 7)} → 目标分支 ${plan.targetBranch} (${String(plan.targetOid || '').slice(0, 7)})`;

  const blockersHtml = (plan.blockers || []).length
    ? `<div class="wt-blockers"><strong>当前无法合入：</strong><ul>${plan.blockers.map((b) => `<li>${escapeAttr(b)}</li>`).join('')}</ul></div>`
    : '';
  const commitsHtml = (plan.commits || []).length
    ? `<div class="wt-section"><div class="wt-sec-title">待合入提交 (${plan.aheadCount})</div><ul class="wt-plan-list">${plan.commits.map((c) => `<li>${escapeAttr(c)}</li>`).join('')}</ul></div>`
    : plan.alreadyMerged
      ? '<p class="ws-remove-note">该工作树分支的所有提交已在目标分支中，无需额外合并。</p>'
      : '<p class="ws-remove-note">当前工作树没有新的提交。</p>';
  const diffHtml = plan.diffStat
    ? `<details class="wt-diff-details"><summary>变更统计</summary><pre class="wt-diff-stat">${escapeAttr(plan.diffStat)}</pre></details>`
    : '';

  el.wsDialogBody.innerHTML = `${blockersHtml}${commitsHtml}${diffHtml}<p role="alert" class="ws-path-error"></p>`;
  const canConfirm = Boolean(plan.alreadyMerged || (plan.canFastForward && !(plan.blockers || []).length));
  el.wsDialogFoot.innerHTML = `
    <button type="button" id="btn-wt-cancel" class="top-btn">取消</button>
    <button type="button" id="btn-wt-confirm-merge" class="btn-primary-act" ${canConfirm ? '' : 'disabled'}>${plan.alreadyMerged ? '确认状态' : '快进合入主分支'}</button>
  `;

  el.wsDialogFoot.querySelector('#btn-wt-cancel').onclick = closeDialog;
  const confirmBtn = el.wsDialogFoot.querySelector('#btn-wt-confirm-merge');
  confirmBtn.onclick = async () => {
    confirmBtn.disabled = true;
    const reqId = crypto.randomUUID?.() ?? `merge-${Date.now()}`;
    try {
      const res = await apiFetch('/api/worktrees/merge', {
        method: 'POST',
        body: JSON.stringify({ planId: plan.planId, requestId: reqId }),
      });
      closeDialog();
      toast(res.alreadyMerged ? '该分支早已合入主分支' : `已快进合入 ${res.targetBranch}`);
    } catch (err) {
      el.wsDialogBody.querySelector('[role="alert"]').textContent = err.message;
      confirmBtn.disabled = false;
    }
  };
  el.wsDialog.showModal();
  el.wsDialogFoot.querySelector('#btn-wt-cancel').focus();
}

export async function openRemoveWorktreeDialog(wt) {
  if (!wt || !el.wsDialog) return;
  let plan;
  try {
    plan = await apiFetch('/api/worktrees/prepare-remove', {
      method: 'POST',
      body: JSON.stringify({ worktreeId: wt.id }),
    });
  } catch (err) {
    toast(err.message, 'error');
    return;
  }

  el.wsDialogTitle.textContent = `清理独立工作树 · ${plan.branch}`;
  el.wsDialogContext.textContent = plan.rootPath || wt.rootPath || '';

  const blockersHtml = (plan.blockers || []).length
    ? `<div class="wt-blockers"><strong>当前已阻止清理：</strong><ul>${plan.blockers.map((b) => `<li>${escapeAttr(b)}</li>`).join('')}</ul></div>`
    : '<p class="ws-remove-note">目录干净且分支已合入，可以安全移除检出目录。</p>';
  const filesList = [...(plan.dirtyFiles || []), ...(plan.ignoredFiles || []).map((f) => `[已忽略] ${f}`)];
  const filesHtml = filesList.length
    ? `<div class="wt-section"><div class="wt-sec-title">未清理文件 (${filesList.length})</div><ul class="wt-plan-list">${filesList.map((f) => `<li>${escapeAttr(f)}</li>`).join('')}</ul></div>`
    : '';

  el.wsDialogBody.innerHTML = `
    ${blockersHtml}
    ${filesHtml}
    <p class="ws-remove-sub">${escapeAttr(plan.preservedNote || '聊天记录与历史快照将保留。')}</p>
    <p role="alert" class="ws-path-error"></p>
  `;
  el.wsDialogFoot.innerHTML = `
    <button type="button" id="btn-wt-cancel" class="top-btn">取消</button>
    <button type="button" id="btn-wt-confirm-remove" class="top-btn top-btn-danger" ${plan.canRemove ? '' : 'disabled'}>确认清理工作树</button>
  `;

  el.wsDialogFoot.querySelector('#btn-wt-cancel').onclick = closeDialog;
  const confirmBtn = el.wsDialogFoot.querySelector('#btn-wt-confirm-remove');
  confirmBtn.onclick = async () => {
    confirmBtn.disabled = true;
    const reqId = crypto.randomUUID?.() ?? `remove-${Date.now()}`;
    try {
      const res = await apiFetch('/api/worktrees/remove', {
        method: 'POST',
        body: JSON.stringify({ planId: plan.planId, requestId: reqId }),
      });
      if (res?.state?.executionAvailable === false) {
        state.executionAvailable = false;
      }
      closeDialog();
      toast('已安全清理独立工作树，历史记录已保留为只读');
    } catch (err) {
      el.wsDialogBody.querySelector('[role="alert"]').textContent = err.message;
      confirmBtn.disabled = false;
    }
  };
  el.wsDialog.showModal();
  el.wsDialogFoot.querySelector('#btn-wt-cancel').focus();
}

export async function openForkFromWorktreeDialog(seq) {
  if (!el.wsDialog) {
    return apiFetch(`/api/sessions/${encodeURIComponent(state.sessionId)}/fork`, {
      method: 'POST',
      body: JSON.stringify({ upToSeq: seq, switchTo: true }),
    });
  }

  let mode = 'primary';
  let previewData = null;
  let previewLoading = false;
  let previewError = '';

  el.wsDialogTitle.textContent = `从 #${String(seq).padStart(3, '0')} 创建分叉`;
  el.wsDialogContext.textContent = '选择新分支的运行目录（默认切回主目录，确保历史清晰、不继承旧工作树锁定）。';

  const renderBody = () => {
    const previewHtml =
      mode === 'worktree'
        ? previewLoading
          ? '<div class="wt-preview-card">正在检测当前工作树 Git 提交基准…</div>'
          : previewError
            ? `<div class="wt-preview-card err">${escapeAttr(previewError)}</div>`
            : previewData && !previewData.eligible
              ? `<div class="wt-preview-card err">${escapeAttr(previewData.reason || '当前不可创建独立工作树')}</div>`
              : previewData
                ? `<div class="wt-preview-card">
                    <div>新分支：<code>${escapeAttr(previewData.proposedBranch)}</code>（基线 ${escapeAttr(String(previewData.baseOid || '').slice(0, 7))}）</div>
                    ${previewData.dirtyCount ? `<div class="wt-preview-warn">当前工作树有 ${previewData.dirtyCount} 项未提交改动，不会自动带入分叉工作树。</div>` : ''}
                  </div>`
                : ''
        : '<div class="wt-preview-card">将在主工作区目录中启动新分支讨论，仅携带到该条消息为止的对话上下文。</div>';

    el.wsDialogBody.innerHTML = `
      <div class="room-dir-mode wt-fork-mode" role="group" aria-label="分叉目录选择">
        <button type="button" class="room-dir-btn" data-fork-mode="primary" aria-pressed="${mode === 'primary'}">
          <span>主工作区目录</span>
          <small>默认 · 轻便安全</small>
        </button>
        <button type="button" class="room-dir-btn" data-fork-mode="worktree" aria-pressed="${mode === 'worktree'}">
          <span>新建独立工作树</span>
          <small>基于当前 HEAD</small>
        </button>
      </div>
      ${previewHtml}
      <p role="alert" class="ws-path-error"></p>
    `;

    el.wsDialogBody.querySelectorAll('[data-fork-mode]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        mode = btn.dataset.forkMode;
        if (mode === 'worktree' && !previewData && !previewLoading) {
          previewLoading = true;
          previewError = '';
          renderBody();
          syncConfirm();
          try {
            previewData = await previewWorktree(state.sessionId);
          } catch (err) {
            previewError = err.message;
          } finally {
            previewLoading = false;
          }
        }
        renderBody();
        syncConfirm();
      });
    });
  };

  el.wsDialogFoot.innerHTML = `
    <button type="button" id="btn-fork-cancel" class="top-btn">取消</button>
    <button type="button" id="btn-fork-confirm" class="btn-primary-act">确认分叉</button>
  `;
  const confirmBtn = el.wsDialogFoot.querySelector('#btn-fork-confirm');
  const syncConfirm = () => {
    if (!confirmBtn) return;
    if (mode === 'worktree') {
      confirmBtn.disabled = previewLoading || Boolean(previewError) || !previewData?.eligible || !previewData?.previewToken;
    } else {
      confirmBtn.disabled = false;
    }
  };

  el.wsDialogFoot.querySelector('#btn-fork-cancel').onclick = closeDialog;
  confirmBtn.onclick = async () => {
    confirmBtn.disabled = true;
    const reqId = crypto.randomUUID?.() ?? `fork-${Date.now()}`;
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(state.sessionId)}/fork`, {
        method: 'POST',
        body: JSON.stringify({
          upToSeq: seq,
          switchTo: true,
          directoryMode: mode,
          ...(mode === 'worktree' && previewData?.previewToken ? { worktreePreviewToken: previewData.previewToken } : {}),
          requestId: reqId,
        }),
      });
      closeDialog();
      toast(mode === 'worktree' ? `已从 #${String(seq).padStart(3, '0')} 分叉至新独立工作树` : `已从 #${String(seq).padStart(3, '0')} 分叉并切换至新分支`);
    } catch (err) {
      el.wsDialogBody.querySelector('[role="alert"]').textContent = err.message;
      syncConfirm();
    }
  };

  renderBody();
  syncConfirm();
  el.wsDialog.showModal();
  confirmBtn.focus();
}
