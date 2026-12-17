import { bindRemote, localView, refreshRemote, renderIncoming, renderRemoteHeader, resetRemote } from './git-remote.js';
import { apiFetch, copyToClipboard, el, escapeAttr, getActiveWorkspaceLabel, scopeKey, state, toast } from './state.js';
import {
  abortGitDiffRequest,
  initGitDiff,
  openRepoFileDiff,
  openTurnSnapshotFileDiff,
} from './git-diff.js';
import {
  initGitCommit,
  invalidateCommitPlan,
  invalidatePushPlan,
  openCommitReviewDialog,
  openPushReviewDialog,
  renderCommitReviewDialog,
} from './git-commit.js';
import { openMergeWorktreeDialog, openRemoveWorktreeDialog } from './worktrees.js';

let hooks = {
  setRightPanelMode: () => {},
  setComposerQuote: () => {},
  insertIntoComposer: () => {},
  triggerCheckpointRollback: async () => {},
};

let statusAbort = null;
let statusSeq = 0;
let activeStatusPromise = null;
let activeStatusForce = false;
let snapshotAbort = null;
let snapshotSeq = 0;

export function initGitPanel(callbacks) {
  hooks = { ...hooks, ...callbacks };

  initGitDiff({
    setComposerQuote: callbacks.setComposerQuote,
    insertIntoComposer: callbacks.insertIntoComposer,
    closeMobileGitPanel: () => {
      if (state.rightPanelMode === 'git') closeGitPanel(false);
    },
    refreshStatus: (force) => fetchGitStatus(force),
    renderPanel: () => renderGitPanel(),
    onReturnToPlan: () => {
      if (state.git.activePlan) renderCommitReviewDialog(state.git.activePlan);
      else el.gitDialog?.close();
    },
    openRepoDiffForPath: (entry) => void openRepoFileDiff(entry),
  });

  initGitCommit({
    openPlanFileDiff: (entry, planId) => void openRepoFileDiff(entry, { planId }),
    refreshStatus: (force) => fetchGitStatus(force),
    renderPanel: () => renderGitPanel(),
  });
}

function splitDirAndName(relPath) {
  const idx = relPath.lastIndexOf('/');
  if (idx === -1) return { dir: '', name: relPath };
  return { dir: relPath.slice(0, idx), name: relPath.slice(idx + 1) };
}

export async function reportGitPresence(visible) {
  if (!state.git.supported || !state.sessionId) return;
  try {
    await apiFetch('/api/git/presence', {
      method: 'POST',
      body: JSON.stringify({ visible: Boolean(visible) }),
    });
  } catch {
    // Non-fatal presence notification
  }
}

export function renderGitTopbarButton() {
  if (!el.btnToggleGit || !el.gitBranchName || !el.gitBranchCount) return;
  const btn = el.btnToggleGit;
  btn.classList.remove('is-conflict', 'is-unavailable');
  el.gitBranchCount.classList.add('hidden');

  if (!state.git.supported) {
    el.gitBranchName.textContent = 'Git';
    btn.classList.add('is-unavailable');
    btn.title = '当前服务不支持 Git 审查能力';
    return;
  }

  const s = localView(state.git.status);
  if (!s) {
    el.gitBranchName.textContent = 'Git';
    btn.title = 'Git 审查与本地提交 (/git)';
    return;
  }

  if (s.availability !== 'ready') {
    el.gitBranchName.textContent = 'Git';
    btn.classList.add('is-unavailable');
    btn.title = s.reason || '当前目录不可用 Git';
    return;
  }

  const branchLabel = s.detached ? '游离 HEAD' : s.branch || 'HEAD';
  const syncBits = [];
  if (typeof s.ahead === 'number' && s.ahead > 0) syncBits.push(`↑${s.ahead}`);
  if (typeof s.behind === 'number' && s.behind > 0) syncBits.push(`↓${s.behind}`);
  if (!s.review || state.git.remote?.error) syncBits.length = 0;
  const fullBranch = syncBits.length > 0 ? `${branchLabel} ${syncBits.join('')}` : branchLabel;

  el.gitBranchName.textContent = fullBranch;
  btn.title = `分支：${fullBranch}（点击打开 Git 审查面板）`;
  btn.title += ' · 本地变更 ' + s.counts.uniqueFiles + ' 个文件';
  btn.setAttribute('aria-label', 'Git 分支 ' + fullBranch + ' · 本地变更 ' + s.counts.uniqueFiles + ' 个文件');

  if (s.counts?.conflicted > 0 || s.operation) {
    btn.classList.add('is-conflict');
    el.gitBranchCount.textContent = '· 冲突';
    el.gitBranchCount.classList.remove('hidden');
  } else if (s.counts?.uniqueFiles > 0) {
    el.gitBranchCount.textContent = `· 本地 ${s.counts.uniqueFiles}`;
    el.gitBranchCount.classList.remove('hidden');
  }
}

export async function fetchGitStatus(force = false, { forceRemote = false, permissionChanged = false } = {}) {
  renderGitTopbarButton();
  if (!state.git.supported || state.removedWorkspace || (state.executionRootId !== 'primary' && state.executionAvailable === false)) {
    state.git.status = null;
    state.git.loading = false;
    renderGitPanel();
    return null;
  }

  // Coalesce concurrent requests: reuse a matching/stronger in-flight fetch; only force supersedes non-force.
  if (!permissionChanged && activeStatusPromise && (!force || activeStatusForce)) {
    if (forceRemote) {
      return activeStatusPromise.then((res) => {
        if (res) void refreshRemote(true);
        return res;
      });
    }
    return activeStatusPromise;
  }

  if (statusAbort) statusAbort.abort();
  const seq = ++statusSeq;
  statusAbort = new AbortController();
  const capturedScope = scopeKey();
  const capturedEpoch = state.epoch;
  activeStatusForce = force;
  state.git.loading = true;
  state.git.error = null;
  if (state.rightPanelMode === 'git') renderGitPanel();

  const run = (async () => {
    try {
      const res = await apiFetch(`/api/git/status${force ? '?refresh=1' : ''}`, {
        signal: statusAbort.signal,
      });
      if (seq !== statusSeq || scopeKey() !== capturedScope || state.epoch !== capturedEpoch) {
        return activeStatusPromise && activeStatusPromise !== run ? activeStatusPromise : null;
      }
      if (!res || typeof res !== 'object' || typeof res.availability !== 'string') {
        throw new Error('服务返回的 Git 状态格式无效');
      }
      state.git.status = res;
      void refreshRemote(forceRemote);
      state.git.error = null;
      if (force) state.git.staleNotice = null;
      return res;
    } catch (err) {
      if (err.name === 'AbortError' || seq !== statusSeq) {
        return activeStatusPromise && activeStatusPromise !== run ? activeStatusPromise : null;
      }
      state.git.error = err.message || '读取 Git 状态失败';
      return null;
    } finally {
      if (seq === statusSeq) {
        activeStatusPromise = null;
        activeStatusForce = false;
        state.git.loading = false;
        renderGitTopbarButton();
        if (state.rightPanelMode === 'git') renderGitPanel();
      }
    }
  })();

  activeStatusPromise = run;
  return run;
}

function isEligibleForQuickStage(f) {
  return Boolean(f && !f.protected && !f.conflicted && !f.unsafePath && !f.isSubmodule && !f.isSymlink);
}

function getPushSummary(s) {
  const remotes = Array.isArray(s?.remotes) ? s.remotes : [];
  const hasRemote = remotes.length > 0;
  const hasUpstream = Boolean(s?.upstream);
  const alternate = hasUpstream && state.git.pushRemote && !s.upstream.startsWith(state.git.pushRemote+'/');
  const checkTarget = alternate || (hasUpstream && (!s.review || state.git.remote?.error));
  const ahead = !alternate && typeof s?.ahead === 'number' ? s.ahead : 0;
  const behind = !checkTarget && typeof s?.behind === 'number' ? s.behind : 0;
  const canPublish = !hasUpstream && hasRemote && !s?.unborn && !s?.detached;
  const writable = Boolean(
    s?.availability === 'ready' &&
      s.permissions?.canWrite &&
      !state.git.busyOp &&
      !state.git.staleNotice &&
      s.counts?.conflicted === 0 &&
      !s.operation,
  );
  const canPush = writable && behind === 0 && (checkTarget || (hasUpstream && ahead > 0) || canPublish);
  return { checkTarget, remotes, hasRemote, hasUpstream, ahead, behind, canPublish, canPush };
}

async function runBatchStage(action, { fileIds = null, all = false, openCommitAfter = false } = {}) {
  const status = state.git.status;
  if (!status || status.availability !== 'ready' || !status.revision || state.git.busyOp) return;
  if (!status.permissions?.canWrite) {
    toast(status.permissions?.writeDisabledReason || '当前仅支持只读审查', 'error');
    return;
  }

  const requestId = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const capturedScope = scopeKey();
  const capturedEpoch = state.epoch;
  state.git.busyOp = true;
  renderGitPanel();

  try {
    const res = await apiFetch('/api/git/stage-batch', {
      method: 'POST',
      body: JSON.stringify({
        action,
        ...(fileIds ? { fileIds } : {}),
        all: Boolean(all),
        revision: status.revision,
        requestId,
      }),
    });
    if (scopeKey() !== capturedScope || state.epoch !== capturedEpoch) return;
    if (res?.status) {
      state.git.status = res.status;
      state.git.staleNotice = null;
    } else {
      await fetchGitStatus(true);
    }
    const skipped = Array.isArray(res?.skippedPaths) ? res.skippedPaths.length : 0;
    const count = typeof res?.affectedCount === 'number' ? res.affectedCount : 0;
    if (!openCommitAfter) {
      const verb = action === 'stage' ? '已暂存' : '已取消暂存';
      const skipText = skipped > 0 ? `（已跳过 ${skipped} 个受保护/受限项）` : '';
      toast(`${verb} ${count} 个文件${skipText}`);
    } else if (skipped > 0) {
      toast(`已跳过 ${skipped} 个受保护/受限路径，请核对本次提交文件`);
    }
    state.git.busyOp = false;
    renderGitPanel();
    if (openCommitAfter) {
      await openCommitReviewDialog(false);
    }
  } catch (err) {
    if (err.data?.outcome === 'unknown' || err.status === 504) {
      try {
        await apiFetch(`/api/git/operations/${encodeURIComponent(requestId)}`);
      } catch {
        // ignore
      }
      await fetchGitStatus(true);
      state.git.staleNotice = err.message || 'Git 操作结果未明，已刷新仓库状态，请核对。';
      toast(state.git.staleNotice, 'error');
    } else {
      if (err.status === 409) {
        state.git.staleNotice = err.message;
        await fetchGitStatus(true);
      }
      toast(err.message || '更新暂存区失败', 'error');
    }
  } finally {
    state.git.busyOp = false;
    renderGitPanel();
  }
}

function buildFileRow(f, onClick, quickAction = null) {
  const { dir, name } = splitDirAndName(f.path);
  const opCls =
    f.conflicted
      ? 'op-U'
      : f.kind === 'added'
        ? 'op-A'
        : f.kind === 'untracked'
          ? 'op-untracked'
          : f.kind === 'deleted'
            ? 'op-D'
            : f.kind === 'renamed'
              ? 'op-R'
              : '';
  const addHtml = typeof f.additions === 'number' ? `<span class="git-add">+${f.additions}</span>` : '';
  const delHtml = typeof f.deletions === 'number' ? `<span class="git-del">−${f.deletions}</span>` : '';
  const fallbackStat = !addHtml && !delHtml ? '<span class="git-muted">—</span>' : '';
  const subParts = [];
  if (f.missingObject) subParts.push('快照缺失，仅显示记录值');
  else if (f.estimated) subParts.push('行数为估算值');
  if (f.oldPath) subParts.push(`${f.oldPath} → ${f.path}`);
  else subParts.push(dir || '项目根目录');
  if (f.protected) subParts.push('受保护');
  else if (f.isSubmodule) subParts.push('子模块');
  else if (f.isSymlink) subParts.push('符号链接');

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'git-file-row';
  btn.title = f.path;
  btn.innerHTML = `
    <span class="git-op ${opCls}">${escapeAttr(f.statusCode || 'M')}</span>
    <span class="git-file-main">
      <span class="git-file-name">${escapeAttr(name)}</span>
      <span class="git-file-dir">${escapeAttr(subParts.join(' · '))}</span>
    </span>
    <span class="git-file-counts">${addHtml}${delHtml}${fallbackStat}</span>
  `;
  btn.addEventListener('click', onClick);

  if (!quickAction) return btn;

  const item = document.createElement('div');
  item.className = 'git-file-item';
  const actBtn = document.createElement('button');
  actBtn.type = 'button';
  actBtn.className = 'git-row-stage-btn';
  actBtn.textContent = quickAction.symbol;
  actBtn.title = quickAction.title;
  actBtn.setAttribute('aria-label', quickAction.title);
  actBtn.disabled = Boolean(quickAction.disabled);
  actBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    quickAction.onClick();
  });
  item.append(btn, actBtn);
  return item;
}

function appendNote(container, text, kind = '') {
  const p = document.createElement('div');
  p.className = `git-note ${kind}`.trim();
  p.textContent = text;
  container.appendChild(p);
  return p;
}

function renderRepoTab(s) {
  el.gitBannerArea.innerHTML = '';
  el.gitFilesList.innerHTML = '';
  const pushBtn = el.btnGitPush;
  const hidePush = () => {
    if (!pushBtn) return;
    pushBtn.hidden = true;
    pushBtn.disabled = true;
    pushBtn.classList.remove('is-emphasized');
    pushBtn.onclick = null;
  };

  if (!state.git.supported) {
    hidePush();
    appendNote(el.gitBannerArea, '当前连接的后端服务尚未启用 Git 审查接口（如刚更新源码，请重启 Web 服务后刷新）。', 'warn');
    el.gitFootHint.textContent = '仅本轮对话快照仍可从时间线消息查看。';
    el.btnGitPrimary.textContent = '刷新重试';
    el.btnGitPrimary.disabled = false;
    el.btnGitPrimary.onclick = () => window.location.reload();
    return;
  }

  if (state.removedWorkspace) {
    hidePush();
    appendNote(el.gitBannerArea, `工作区「${state.removedWorkspace.name}」已从列表移除，已停止仓库读取与写入。`, 'warn');
    el.gitFootHint.textContent = '请先返回启动项目或选择其他工作区。';
    el.btnGitPrimary.textContent = '不可操作';
    el.btnGitPrimary.disabled = true;
    el.btnGitPrimary.onclick = null;
    return;
  }

  if (state.workspaceAvailability && state.workspaceAvailability !== 'ready') {
    hidePush();
    appendNote(el.gitBannerArea, state.workspaceAvailabilityReason || '工作区目录不可访问，Git 操作已停用。', 'err');
    el.gitFootHint.textContent = '请在页面上方重新检测目录或返回启动项目。';
    el.btnGitPrimary.textContent = '不可操作';
    el.btnGitPrimary.disabled = true;
    el.btnGitPrimary.onclick = null;
    return;
  }

  if (state.worktree) {
    const wt = state.worktree;
    if (!wt.available || state.executionAvailable === false) {
      hidePush();
      appendNote(
        el.gitBannerArea,
        `${wt.unavailableReason || state.executionUnavailableReason || '独立工作树已清理或不可访问'}（分支 ${wt.branch}；讨论历史与快照仍可查看，主工作区未受影响）。`,
        'warn',
      );
      el.gitFootHint.textContent = '已停止对该工作树的 Git 读取与写入。';
      el.btnGitPrimary.textContent = '不可操作';
      el.btnGitPrimary.disabled = true;
      el.btnGitPrimary.onclick = null;
      return;
    }
    const wtCard = document.createElement('div');
    wtCard.className = 'git-wt-card';
    wtCard.innerHTML = `
      <div class="git-wt-info">
        <strong>独立工作树</strong>
        <span>${escapeAttr(wt.branch)} · 基于 ${escapeAttr(wt.baseBranch || 'HEAD')}</span>
      </div>
      ${state.worktreesEnabled ? `<div class="git-wt-actions">
        <button type="button" class="btn-util-act" id="btn-wt-merge">合入主分支</button>
        <button type="button" class="btn-util-act" id="btn-wt-remove">清理工作树</button>
      </div>` : ''}
    `;
    wtCard.querySelector('#btn-wt-merge')?.addEventListener('click', () => void openMergeWorktreeDialog(wt));
    wtCard.querySelector('#btn-wt-remove')?.addEventListener('click', () => void openRemoveWorktreeDialog(wt));
    el.gitBannerArea.appendChild(wtCard);
  }

  if (state.git.error) {
    appendNote(el.gitBannerArea, state.git.error, 'err');
  }

  const pushInfo = getPushSummary(s);

  if (state.git.lastPushSuccess) {
    const ok = state.git.lastPushSuccess;
    const box = appendNote(
      el.gitBannerArea,
      `已推送至 ${ok.remote}/${ok.remoteBranch} · ${ok.pushedCount} 个提交 @ ${String(ok.headOid || '').slice(0, 7)}`,
    );
    const acts = document.createElement('div');
    acts.className = 'git-note-actions';
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'mini-link';
    copyBtn.textContent = `复制 SHA (${String(ok.headOid || '').slice(0, 7)})`;
    copyBtn.addEventListener('click', () => void copyToClipboard(ok.headOid, `已复制提交 SHA：${ok.headOid}`));
    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'mini-link';
    dismissBtn.textContent = '收起';
    dismissBtn.addEventListener('click', () => {
      state.git.lastPushSuccess = null;
      renderGitPanel();
    });
    acts.append(copyBtn, dismissBtn);
    box.appendChild(acts);
  }

  if (state.git.lastCommitSuccess) {
    const ok = state.git.lastCommitSuccess;
    const box = appendNote(
      el.gitBannerArea,
      ok.treeMismatch
        ? `仓库已变化，需核对实际提交 (${ok.oid.slice(0, 7)})。${(ok.warnings || []).join(' ')}`
        : `本地提交完成 · ${ok.branch} @ ${ok.oid.slice(0, 7)}${ok.warnings?.length ? ` · ${ok.warnings.join(' ')}` : ''}`,
      ok.treeMismatch ? 'warn' : '',
    );
    const acts = document.createElement('div');
    acts.className = 'git-note-actions';
    if (pushInfo.canPush) {
      const pushNowBtn = document.createElement('button');
      pushNowBtn.type = 'button';
      pushNowBtn.className = 'mini-link';
      pushNowBtn.textContent = pushInfo.checkTarget ? '核对推送' : pushInfo.canPublish ? '推送新分支' : `立即推送 ↑${pushInfo.ahead}`;
      pushNowBtn.addEventListener('click', () => void openPushReviewDialog(false));
      acts.appendChild(pushNowBtn);
    }
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'mini-link';
    copyBtn.textContent = `复制 SHA (${ok.oid.slice(0, 7)})`;
    copyBtn.addEventListener('click', () => void copyToClipboard(ok.oid, `已复制提交 SHA：${ok.oid}`));
    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'mini-link';
    dismissBtn.textContent = '收起';
    dismissBtn.addEventListener('click', () => {
      state.git.lastCommitSuccess = null;
      renderGitPanel();
    });
    acts.append(copyBtn, dismissBtn);
    box.appendChild(acts);
  }

  if (state.git.staleNotice) {
    appendNote(el.gitBannerArea, state.git.staleNotice, 'warn');
  }

  const peerWriters = (state.concurrency?.activeWriters || []).filter((w) => w.sessionId !== state.sessionId);
  if (peerWriters.length > 0) {
    const names = peerWriters.map((w) => `${w.sessionTitle || '其他讨论室'} (${w.agentName})`).join('、');
    appendNote(el.gitBannerArea, `当前目录另有并行可写任务（${names}），下方展示共享目录实时变更。`, 'warn');
  }

  if (!s) {
    hidePush();
    appendNote(el.gitBannerArea, state.git.loading ? '正在检测 Git 仓库状态…' : '尚未加载仓库状态，点击下方刷新。');
    el.gitFootHint.textContent = '加载仓库状态后可审查文件差异。';
    el.btnGitPrimary.textContent = state.git.loading ? '检测中…' : '刷新并重试';
    el.btnGitPrimary.disabled = state.git.loading;
    el.btnGitPrimary.onclick = () => void fetchGitStatus(true);
    return;
  }

  if (s.availability !== 'ready') {
    hidePush();
    appendNote(el.gitBannerArea, s.reason || '当前目录不支持 Git 操作。', 'warn');
    el.gitFootHint.textContent = '非仓库状态下仍可使用讨论室与「本轮快照」检查点。';
    el.btnGitPrimary.textContent = '刷新并重试';
    el.btnGitPrimary.disabled = false;
    el.btnGitPrimary.onclick = () => void fetchGitStatus(true);
    return;
  }

  if (s.counts.conflicted > 0 || s.operation) {
    appendNote(
      el.gitBannerArea,
      s.operation
        ? `仓库正处于 ${s.operation} 过程中，请先在外部完成后刷新状态。`
        : `检测到 ${s.counts.conflicted} 个冲突文件，请先在编辑器解决冲突后刷新。`,
      'err',
    );
  } else if (s.counts.protectedStaged > 0) {
    appendNote(
      el.gitBannerArea,
      `暂存区包含受保护路径（${s.protectedStagedPaths.join('、')}），请先在外部取消其暂存再提交。`,
      'err',
    );
  } else if (!s.permissions?.canWrite && s.permissions?.writeDisabledReason) {
    appendNote(el.gitBannerArea, s.permissions.writeDisabledReason, 'warn');
  }

  if (s.truncated) {
    appendNote(el.gitBannerArea, '变更条目超过 2,000 项安全上限，仅展示前段清单且已禁止提交。', 'err');
  }

  const canWrite = Boolean(s.permissions?.canWrite);
  if (s.files.length) {
    const labels = { modified:'修改', added:'新增', deleted:'删除', untracked:'未跟踪', renamed:'重命名',
      copied:'复制', conflicted:'冲突', typechange:'类型变更' };
    const unique = new Map(s.files.map(f => [f.path, f.kind]));
    const counts = {};
    for (const kind of unique.values()) counts[kind] = (counts[kind] || 0) + 1;
    const summary = document.createElement('div');
    summary.className = 'git-local-summary';
    summary.textContent = Object.entries(labels).filter(([k])=>counts[k]).map(([k,v])=>v+' '+counts[k]).join('   ·   ');
    el.gitFilesList.append(summary);
  }
  const stagedFiles = s.files.filter((f) => f.layer === 'staged');
  const unstagedFiles = s.files.filter((f) => f.layer === 'unstaged');
  const eligibleStaged = stagedFiles.filter(isEligibleForQuickStage);
  const eligibleUnstaged = unstagedFiles.filter(isEligibleForQuickStage);

  if (stagedFiles.length > 0) {
    const head = document.createElement('div');
    head.className = 'git-section-head';
    const title = document.createElement('h3');
    title.textContent = '已暂存';
    const meta = document.createElement('div');
    meta.className = 'git-section-meta';
    const countSpan = document.createElement('span');
    countSpan.textContent = `${stagedFiles.length} 个文件`;
    meta.appendChild(countSpan);
    if (canWrite && eligibleStaged.length > 0) {
      const unstageAllBtn = document.createElement('button');
      unstageAllBtn.type = 'button';
      unstageAllBtn.className = 'mini-link';
      unstageAllBtn.textContent = '全部取消';
      unstageAllBtn.disabled = state.git.busyOp;
      unstageAllBtn.addEventListener('click', () => void runBatchStage('unstage', { all: true }));
      meta.appendChild(unstageAllBtn);
    }
    head.append(title, meta);
    el.gitFilesList.appendChild(head);
    for (const f of stagedFiles) {
      const quick =
        canWrite && isEligibleForQuickStage(f)
          ? {
              symbol: '−',
              title: `取消暂存 ${f.path}`,
              disabled: state.git.busyOp,
              onClick: () => void runBatchStage('unstage', { fileIds: [f.fileId] }),
            }
          : null;
      el.gitFilesList.appendChild(buildFileRow(f, () => void openRepoFileDiff(f), quick));
    }
  }

  if (unstagedFiles.length > 0) {
    const head = document.createElement('div');
    head.className = 'git-section-head';
    const title = document.createElement('h3');
    title.textContent = '未暂存与新文件';
    const meta = document.createElement('div');
    meta.className = 'git-section-meta';
    const countSpan = document.createElement('span');
    countSpan.textContent = `${unstagedFiles.length} 个文件`;
    meta.appendChild(countSpan);
    if (canWrite && eligibleUnstaged.length > 0) {
      const stageAllBtn = document.createElement('button');
      stageAllBtn.type = 'button';
      stageAllBtn.className = 'mini-link';
      stageAllBtn.textContent = '全部暂存';
      stageAllBtn.disabled = state.git.busyOp;
      stageAllBtn.addEventListener('click', () => void runBatchStage('stage', { all: true }));
      meta.appendChild(stageAllBtn);
    }
    head.append(title, meta);
    el.gitFilesList.appendChild(head);
    for (const f of unstagedFiles) {
      const quick =
        canWrite && isEligibleForQuickStage(f)
          ? {
              symbol: '+',
              title: `暂存 ${f.path}`,
              disabled: state.git.busyOp,
              onClick: () => void runBatchStage('stage', { fileIds: [f.fileId] }),
            }
          : null;
      el.gitFilesList.appendChild(buildFileRow(f, () => void openRepoFileDiff(f), quick));
    }
  }

  if (s.files.length === 0) {
    appendNote(el.gitFilesList, '工作区干净，当前没有待审查或待提交的改动。');
  }

  // Push button state (always visible alongside Commit in ready repo state)
  if (pushBtn) {
    pushBtn.hidden = false;
    pushBtn.classList.remove('is-emphasized');
    if (pushInfo.behind > 0) {
      pushBtn.textContent = `需拉取 ↓${pushInfo.behind}`;
      pushBtn.disabled = true;
      pushBtn.title = `本地落后远端 ${pushInfo.behind} 个提交，请先查看远端更新`;
      pushBtn.onclick = null;
    } else if (!pushInfo.hasRemote) {
      pushBtn.textContent = '推送';
      pushBtn.disabled = true;
      pushBtn.title = '当前仓库尚未配置远端 (git remote)';
      pushBtn.onclick = null;
    } else if (!canWrite || s.counts.conflicted > 0 || s.operation || state.git.staleNotice) {
      pushBtn.textContent = pushInfo.ahead > 0 ? `推送 ↑${pushInfo.ahead}` : '推送';
      pushBtn.disabled = true;
      pushBtn.title = state.git.staleNotice || s.permissions?.writeDisabledReason || '当前不可推送';
      pushBtn.onclick = null;
    } else if (state.git.busyOp) {
      pushBtn.textContent = '推送';
      pushBtn.disabled = true;
    } else if (pushInfo.canPush) {
      pushBtn.textContent = pushInfo.checkTarget ? '核对推送' : pushInfo.canPublish ? '推送分支' : `推送 ↑${pushInfo.ahead}`;
      pushBtn.disabled = state.git.busyOp;
      pushBtn.title = pushInfo.checkTarget ? '检查目标分支后核对提交' : pushInfo.canPublish
        ? `推送当前分支到 ${state.git.pushRemote} 并建立追踪`
        : `推送 ${pushInfo.ahead} 个本地提交到 ${s.upstream}`;
      if (s.files.length === 0) {
        pushBtn.classList.add('is-emphasized');
      }
      pushBtn.onclick = () => void openPushReviewDialog(false);
    } else {
      pushBtn.textContent = '已同步';
      pushBtn.disabled = true;
      pushBtn.title = s.upstream ? `当前分支已与 ${s.upstream} 同步` : '当前没有待推送的提交';
      pushBtn.onclick = null;
    }
  }

  // Primary footer CTA: Commit & status actions
  if (state.git.staleNotice) {
    el.gitFootHint.textContent = '仓库状态可能已变化，请先刷新并重新核对。';
    el.btnGitPrimary.textContent = '刷新并核对';
    el.btnGitPrimary.disabled = false;
    el.btnGitPrimary.title = '刷新仓库状态';
    el.btnGitPrimary.onclick = () => void fetchGitStatus(true);
  } else if (s.counts.conflicted > 0 || s.operation) {
    const firstConflict = s.files.find((f) => f.conflicted);
    el.gitFootHint.textContent = '存在冲突或进行中的 Git 操作，已禁止页面写入。';
    el.btnGitPrimary.textContent = firstConflict ? '查看冲突项' : '暂不可提交';
    el.btnGitPrimary.disabled = !firstConflict;
    el.btnGitPrimary.title = el.gitFootHint.textContent;
    el.btnGitPrimary.onclick = firstConflict ? () => void openRepoFileDiff(firstConflict) : null;
  } else if (!canWrite) {
    el.gitFootHint.textContent = s.permissions?.writeDisabledReason || '当前仅开放只读审查与引用。';
    el.btnGitPrimary.textContent = '提交';
    el.btnGitPrimary.disabled = true;
    el.btnGitPrimary.title = el.gitFootHint.textContent;
    el.btnGitPrimary.onclick = null;
  } else if (s.counts.staged > 0) {
    el.gitFootHint.textContent = '提交将包含整个共享暂存区的全部已暂存文件。';
    el.btnGitPrimary.textContent = `核对提交 · ${s.counts.staged} 个文件`;
    el.btnGitPrimary.disabled = state.git.busyOp || s.counts.protectedStaged > 0;
    el.btnGitPrimary.title = '打开提交核对窗口';
    el.btnGitPrimary.onclick = () => void openCommitReviewDialog();
  } else if (eligibleUnstaged.length > 0) {
    el.gitFootHint.textContent = '可点文件右侧 + 逐个暂存，或直接暂存全部并核对提交。';
    el.btnGitPrimary.textContent = `暂存并提交 · ${eligibleUnstaged.length}`;
    el.btnGitPrimary.disabled = state.git.busyOp;
    el.btnGitPrimary.title = '暂存所有可安全提交的文件并打开提交核对窗口';
    el.btnGitPrimary.onclick = () => void runBatchStage('stage', { all: true, openCommitAfter: true });
  } else if (unstagedFiles.length > 0) {
    el.gitFootHint.textContent = '当前变更均为受保护或受限路径，仅支持查看差异。';
    el.btnGitPrimary.textContent = '查看改动';
    el.btnGitPrimary.disabled = false;
    el.btnGitPrimary.title = '查看首个文件差异';
    el.btnGitPrimary.onclick = () => void openRepoFileDiff(unstagedFiles[0]);
  } else if (pushInfo.canPush) {
    el.gitFootHint.textContent = pushInfo.checkTarget ? '推送前将单独核对目标分支。' : pushInfo.canPublish
      ? `本地分支 ${s.branch || 'HEAD'} 尚未推送到远端，点击右侧「推送分支」发布。`
      : `本地领先 ${s.upstream} 共 ${pushInfo.ahead} 个提交，点击右侧推送。`;
    el.btnGitPrimary.textContent = '工作区干净';
    el.btnGitPrimary.disabled = true;
    el.btnGitPrimary.title = '当前没有待提交的文件改动';
    el.btnGitPrimary.onclick = null;
  } else {
    el.gitFootHint.textContent = `本地分支 ${s.branch || 'HEAD'}${s.upstream ? ` · 跟踪 ${s.upstream}` : ' · 未配置远端'}`;
    el.btnGitPrimary.textContent = '工作区干净';
    el.btnGitPrimary.disabled = true;
    el.btnGitPrimary.title = '当前没有待提交的文件改动';
    el.btnGitPrimary.onclick = null;
  }
}

function renderTurnTab() {
  el.gitBannerArea.innerHTML = '';
  el.gitFilesList.innerHTML = '';
  if (el.btnGitPush) {
    el.btnGitPush.hidden = true;
    el.btnGitPush.disabled = true;
    el.btnGitPush.classList.remove('is-emphasized');
    el.btnGitPush.onclick = null;
  }
  const snap = state.git.turnSnapshot;
  if (!snap) {
    appendNote(el.gitBannerArea, '从任意带文件改动的智能体回复点击「本轮改动」，可在此查看当时快照。');
    el.gitFootHint.textContent = '历史快照仅供审查参考。';
    el.btnGitPrimary.textContent = '查看当前仓库';
    el.btnGitPrimary.disabled = false;
    el.btnGitPrimary.onclick = () => {
      state.git.tab = 'repo';
      renderGitPanel();
    };
    return;
  }

  const timeText = snap.timestamp ? new Date(snap.timestamp).toLocaleTimeString('zh-CN', { hour12: false }) : '';
  appendNote(
    el.gitBannerArea,
    `${snap.senderName || '成员'} · #${String(snap.seq || '').padStart(3, '0')}${timeText ? ` (${timeText})` : ''} 的执行快照。文件之后可能已被其他回合或编辑器继续修改。`,
  );

  if (snap.loading) {
    appendNote(el.gitFilesList, '正在读取回合检查点差异…');
  } else if (snap.error) {
    appendNote(el.gitFilesList, snap.error, 'warn');
  } else {
    const files = snap.report?.files || [];
    if (files.length === 0) {
      appendNote(el.gitFilesList, '该回合快照没有可展示的文件差异记录（可能被裁剪或未产生文本改动）。');
    } else {
      const head = document.createElement('div');
      head.className = 'git-section-head';
      head.innerHTML = `<h3>本轮涉及</h3><span>${files.length} 个文件</span>`;
      el.gitFilesList.appendChild(head);
      for (const f of files) {
        const entryLike = {
          fileId: f.path,
          path: f.path,
          kind: f.kind,
          statusCode: f.kind === 'added' ? 'A' : f.kind === 'deleted' ? 'D' : 'M',
          additions: f.insertions,
          deletions: f.deletions,
          estimated: f.estimated,
          missingObject: f.missingObject,
        };
        el.gitFilesList.appendChild(buildFileRow(entryLike, () => openTurnSnapshotFileDiff(f, snap)));
      }
    }
  }

  el.gitFootHint.textContent = '历史快照只读展示；提交版本请切换回「本地变更」核对暂存区。';
  el.btnGitPrimary.textContent = '↩ 回滚此回合修改';
  el.btnGitPrimary.disabled = Boolean(state.isBusy || state.git.busyOp);
  el.btnGitPrimary.onclick = () => void hooks.triggerCheckpointRollback(snap.turnId);
}

export function renderGitPanel() {
  renderGitTopbarButton();
  if (!el.gitRail) return;

  const s = localView(state.git.status);
  if (!state.git.supported) {
    el.gitRailBranchName.textContent = '当前服务不支持 Git';
    el.gitRailUpstream.textContent = '';
  } else if (!s) {
    el.gitRailBranchName.textContent = state.git.loading ? '检测中…' : '未加载';
    el.gitRailUpstream.textContent = '';
  } else if (s.availability !== 'ready') {
    el.gitRailBranchName.textContent = s.availability === 'not-repo' ? '非 Git 仓库' : '不可用';
    el.gitRailUpstream.textContent = '';
  } else {
    el.gitRailBranchName.textContent = s.detached ? '游离 HEAD' : s.branch || 'HEAD';
    el.gitRailUpstream.textContent = s.upstream
      ? '跟踪 ' + s.upstream
      : Array.isArray(s.remotes) && s.remotes.length > 0
        ? `远端 ${s.remotes.includes('origin') ? 'origin' : s.remotes[0]} · 未追踪`
        : '未配置远端';
  }
  const cwdShort = getActiveWorkspaceLabel('工作区');
  el.gitRailUpstream.title = s?.upstream || '';
  el.gitRailScope.textContent = `${cwdShort} · 本项目内所有讨论室共享`;
  if (state.cwd) el.gitRailScope.title = state.cwd;

  renderRemoteHeader(s);
  const hasSnap = Boolean(state.git.turnSnapshot);
  if (el.gitTabTurn) el.gitTabTurn.hidden = !hasSnap;
  if (!hasSnap && state.git.tab === 'turn') state.git.tab = 'repo';

  const isTurn = state.git.tab === 'turn' && hasSnap;
  el.gitTabRepo?.setAttribute('aria-selected', String(state.git.tab === 'repo'));
  el.gitTabTurn?.setAttribute('aria-selected', String(isTurn));

  if (state.git.tab === 'remote') renderIncoming(s);
  else if (isTurn) renderTurnTab();
  else renderRepoTab(s);
}

export function openGitPanel(tab = 'repo') {
  state.git.tab = tab === 'turn' && state.git.turnSnapshot ? 'turn' : 'repo';
  hooks.setRightPanelMode('git');
  renderGitPanel();
  void reportGitPresence(true);
  void fetchGitStatus(false);
}

export function closeGitPanel(restoreFocus = true) {
  const targetMode = state.lastInspectorOpen && window.innerWidth > 960 ? 'inspector' : 'closed';
  hooks.setRightPanelMode(targetMode);
  void reportGitPresence(false);
  if (restoreFocus) el.btnToggleGit?.focus();
}

export async function openTurnSnapshot(meta) {
  if (!meta?.turnId) return;
  if (snapshotAbort) snapshotAbort.abort();
  const seq = ++snapshotSeq;
  snapshotAbort = new AbortController();
  const capturedScope = scopeKey();
  const capturedEpoch = state.epoch;

  state.git.turnSnapshot = {
    turnId: meta.turnId,
    seq: meta.seq,
    senderName: meta.senderName,
    timestamp: meta.timestamp,
    loading: true,
    report: null,
    error: null,
  };
  openGitPanel('turn');

  try {
    const report = await apiFetch(`/api/checkpoints/${encodeURIComponent(meta.turnId)}/diff`, {
      signal: snapshotAbort.signal,
    });
    if (seq !== snapshotSeq || scopeKey() !== capturedScope || state.epoch !== capturedEpoch) return;
    state.git.turnSnapshot = {
      ...state.git.turnSnapshot,
      loading: false,
      report,
    };
  } catch (err) {
    if (err.name === 'AbortError' || seq !== snapshotSeq || scopeKey() !== capturedScope || state.epoch !== capturedEpoch) return;
    state.git.turnSnapshot = {
      ...state.git.turnSnapshot,
      loading: false,
      error: err.message || '读取回合检查点差异失败',
    };
  }
  renderGitPanel();
}

export function onSessionChangedForGit(workspaceChanged = false) {
  resetRemote();
  abortGitDiffRequest();
  if (statusAbort) {
    statusAbort.abort();
    statusAbort = null;
  }
  statusSeq += 1;
  activeStatusPromise = null;
  activeStatusForce = false;
  if (snapshotAbort) {
    snapshotAbort.abort();
    snapshotAbort = null;
  }
  snapshotSeq += 1;
  invalidateCommitPlan();
  invalidatePushPlan();
  state.git.busyOp = false;
  if (workspaceChanged) {
    state.git.status = null;
    state.git.error = null;
    state.git.loading = false;
  }
  state.git.turnSnapshot = null;
  state.git.staleNotice = null;
  state.git.lastCommitSuccess = null;
  state.git.lastPushSuccess = null;
  if (workspaceChanged || state.git.tab === 'turn') state.git.tab = 'repo';
  if (el.gitDialog?.open) el.gitDialog.close();
  renderGitTopbarButton();
  if (state.rightPanelMode === 'git') {
    renderGitPanel();
  }
}

export function bindGitEvents() {
  bindRemote(renderGitPanel, fetchGitStatus);
  el.btnToggleGit?.addEventListener('click', () => {
    if (state.rightPanelMode === 'git') closeGitPanel(false);
    else openGitPanel('repo');
  });
  el.btnCloseGit?.addEventListener('click', () => closeGitPanel(true));
  el.btnGitRefresh?.addEventListener('click', () => void fetchGitStatus(true, { forceRemote: true }));
  el.gitTabRepo?.addEventListener('click', () => {
    state.git.tab = 'repo';
    renderGitPanel();
  });
  el.gitTabTurn?.addEventListener('click', () => {
    if (!state.git.turnSnapshot) return;
    state.git.tab = 'turn';
    renderGitPanel();
  });
  el.btnGitDialogClose?.addEventListener('click', () => el.gitDialog?.close());
  el.gitDialog?.addEventListener('click', (e) => {
    if (e.target === el.gitDialog) el.gitDialog.close();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
    if (el.gitDialog?.open) return; // Native dialog handles Escape first
    if (state.studioOpen || state.activePopover || state.tokenPopoverOpen || state.searchOpen) return;
    if (state.rightPanelMode === 'git' && (el.gitRail?.contains(e.target) || window.innerWidth <= 960)) {
      e.preventDefault();
      closeGitPanel(true);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.git.supported) {
      void fetchGitStatus(false);
    }
  });
}
