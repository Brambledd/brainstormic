import { apiFetch, copyToClipboard, el, escapeAttr, state, toast } from './state.js';
import {
  abortGitDiffRequest,
  initGitDiff,
  openRepoFileDiff,
  openTurnSnapshotFileDiff,
} from './git-diff.js';
import {
  initGitCommit,
  invalidateCommitPlan,
  openCommitReviewDialog,
  renderCommitReviewDialog,
} from './git-commit.js';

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

  const s = state.git.status;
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
  const fullBranch = syncBits.length > 0 ? `${branchLabel} ${syncBits.join('')}` : branchLabel;

  el.gitBranchName.textContent = fullBranch;
  btn.title = `分支：${fullBranch}（点击打开 Git 审查面板）`;
  btn.setAttribute('aria-label', `Git 分支 ${fullBranch}`);

  if (s.counts?.conflicted > 0 || s.operation) {
    btn.classList.add('is-conflict');
    el.gitBranchCount.textContent = '· 冲突';
    el.gitBranchCount.classList.remove('hidden');
  } else if (s.counts?.uniqueFiles > 0) {
    el.gitBranchCount.textContent = `· ${s.counts.uniqueFiles}`;
    el.gitBranchCount.classList.remove('hidden');
  }
}

export async function fetchGitStatus(force = false) {
  renderGitTopbarButton();
  if (!state.git.supported) {
    state.git.status = null;
    renderGitPanel();
    return null;
  }

  // Coalesce concurrent requests: reuse a matching/stronger in-flight fetch; only force supersedes non-force.
  if (activeStatusPromise && (!force || activeStatusForce)) {
    return activeStatusPromise;
  }

  if (statusAbort) statusAbort.abort();
  const seq = ++statusSeq;
  statusAbort = new AbortController();
  const capturedSession = state.sessionId;
  activeStatusForce = force;
  state.git.loading = true;
  state.git.error = null;
  if (state.rightPanelMode === 'git') renderGitPanel();

  const run = (async () => {
    try {
      const res = await apiFetch(`/api/git/status${force ? '?refresh=1' : ''}`, {
        signal: statusAbort.signal,
      });
      if (seq !== statusSeq || state.sessionId !== capturedSession) {
        return activeStatusPromise && activeStatusPromise !== run ? activeStatusPromise : null;
      }
      if (!res || typeof res !== 'object' || typeof res.availability !== 'string') {
        throw new Error('服务返回的 Git 状态格式无效');
      }
      state.git.status = res;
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

function buildFileRow(f, onClick) {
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
  return btn;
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

  if (!state.git.supported) {
    appendNote(el.gitBannerArea, '当前连接的后端服务尚未启用 Git 审查接口（如刚更新源码，请重启 Web 服务后刷新）。', 'warn');
    el.gitFootHint.textContent = '仅本轮对话快照仍可从时间线消息查看。';
    el.btnGitPrimary.textContent = '刷新重试';
    el.btnGitPrimary.disabled = false;
    el.btnGitPrimary.onclick = () => window.location.reload();
    return;
  }

  if (state.git.error) {
    appendNote(el.gitBannerArea, state.git.error, 'err');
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

  if (!s) {
    appendNote(el.gitBannerArea, state.git.loading ? '正在检测 Git 仓库状态…' : '尚未加载仓库状态，点击下方刷新。');
    el.gitFootHint.textContent = '加载仓库状态后可审查文件差异。';
    el.btnGitPrimary.textContent = state.git.loading ? '检测中…' : '刷新并重试';
    el.btnGitPrimary.disabled = state.git.loading;
    el.btnGitPrimary.onclick = () => void fetchGitStatus(true);
    return;
  }

  if (s.availability !== 'ready') {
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

  const stagedFiles = s.files.filter((f) => f.layer === 'staged');
  const unstagedFiles = s.files.filter((f) => f.layer === 'unstaged');

  if (stagedFiles.length > 0) {
    const head = document.createElement('div');
    head.className = 'git-section-head';
    head.innerHTML = `<h3>已暂存</h3><span>${stagedFiles.length} 个文件</span>`;
    el.gitFilesList.appendChild(head);
    for (const f of stagedFiles) {
      el.gitFilesList.appendChild(buildFileRow(f, () => void openRepoFileDiff(f)));
    }
  }

  if (unstagedFiles.length > 0) {
    const head = document.createElement('div');
    head.className = 'git-section-head';
    head.innerHTML = `<h3>未暂存与新文件</h3><span>${unstagedFiles.length} 个文件</span>`;
    el.gitFilesList.appendChild(head);
    for (const f of unstagedFiles) {
      el.gitFilesList.appendChild(buildFileRow(f, () => void openRepoFileDiff(f)));
    }
  }

  if (s.files.length === 0) {
    appendNote(el.gitFilesList, '工作区干净，当前没有待审查或待提交的改动。');
  }

  // Primary footer CTA strictly ordered by priority (§3.3)
  if (state.git.staleNotice) {
    el.gitFootHint.textContent = '仓库状态可能已变化，请先刷新并重新核对。';
    el.btnGitPrimary.textContent = '刷新并核对';
    el.btnGitPrimary.disabled = false;
    el.btnGitPrimary.onclick = () => void fetchGitStatus(true);
  } else if (s.counts.conflicted > 0 || s.operation) {
    const firstConflict = s.files.find((f) => f.conflicted);
    el.gitFootHint.textContent = '存在冲突或进行中的 Git 操作，已禁止页面写入。';
    el.btnGitPrimary.textContent = firstConflict ? '查看冲突项' : '暂不可提交';
    el.btnGitPrimary.disabled = !firstConflict;
    el.btnGitPrimary.onclick = firstConflict ? () => void openRepoFileDiff(firstConflict) : null;
  } else if (!s.permissions?.canWrite) {
    el.gitFootHint.textContent = s.permissions?.writeDisabledReason || '当前仅开放只读审查与引用。';
    el.btnGitPrimary.textContent = unstagedFiles.length || stagedFiles.length ? '只读查看第一处改动' : '暂不可提交';
    const firstFile = stagedFiles[0] || unstagedFiles[0];
    el.btnGitPrimary.disabled = !firstFile;
    el.btnGitPrimary.onclick = firstFile ? () => void openRepoFileDiff(firstFile) : null;
  } else if (s.counts.staged > 0) {
    el.gitFootHint.textContent = '提交将包含整个共享暂存区的全部已暂存文件。';
    el.btnGitPrimary.textContent = `核对提交 · ${s.counts.staged} 个文件`;
    el.btnGitPrimary.disabled = state.git.busyOp || s.counts.protectedStaged > 0;
    el.btnGitPrimary.onclick = () => void openCommitReviewDialog();
  } else if (unstagedFiles.length > 0) {
    el.gitFootHint.textContent = '点击任意文件查看差异，并按需要逐个暂存。';
    el.btnGitPrimary.textContent = '查看改动';
    el.btnGitPrimary.disabled = false;
    el.btnGitPrimary.onclick = () => void openRepoFileDiff(unstagedFiles[0]);
  } else {
    el.gitFootHint.textContent = `本地分支 ${s.branch || 'HEAD'}${s.upstream ? ` · 跟踪 ${s.upstream}` : ' · 未配置远端'}`;
    el.btnGitPrimary.textContent = '工作区干净';
    el.btnGitPrimary.disabled = true;
    el.btnGitPrimary.onclick = null;
  }
}

function renderTurnTab() {
  el.gitBannerArea.innerHTML = '';
  el.gitFilesList.innerHTML = '';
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
        };
        el.gitFilesList.appendChild(buildFileRow(entryLike, () => openTurnSnapshotFileDiff(f, snap)));
      }
    }
  }

  el.gitFootHint.textContent = '历史快照只读展示；提交版本请切换回「当前仓库」核对暂存区。';
  el.btnGitPrimary.textContent = '↩ 回滚此回合修改';
  el.btnGitPrimary.disabled = Boolean(state.isBusy || state.git.busyOp);
  el.btnGitPrimary.onclick = () => void hooks.triggerCheckpointRollback(snap.turnId);
}

export function renderGitPanel() {
  renderGitTopbarButton();
  if (!el.gitRail) return;

  const s = state.git.status;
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
      ? `${s.upstream}${typeof s.ahead === 'number' && s.ahead > 0 ? ` ↑${s.ahead}` : ''}${typeof s.behind === 'number' && s.behind > 0 ? ` ↓${s.behind}` : ''}`
      : '未配置远端';
  }
  const cwdShort = (state.cwd || '').split(/[\\/]/).filter(Boolean).pop() || state.cwd || '工作区';
  el.gitRailScope.textContent = `${cwdShort} · 所有讨论室共享`;

  const hasSnap = Boolean(state.git.turnSnapshot);
  if (el.gitTabTurn) el.gitTabTurn.hidden = !hasSnap;
  if (!hasSnap && state.git.tab === 'turn') state.git.tab = 'repo';

  const isTurn = state.git.tab === 'turn' && hasSnap;
  el.gitTabRepo?.setAttribute('aria-selected', String(!isTurn));
  el.gitTabTurn?.setAttribute('aria-selected', String(isTurn));

  if (isTurn) renderTurnTab();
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
  const capturedSession = state.sessionId;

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
    if (seq !== snapshotSeq || state.sessionId !== capturedSession) return;
    state.git.turnSnapshot = {
      ...state.git.turnSnapshot,
      loading: false,
      report,
    };
  } catch (err) {
    if (err.name === 'AbortError' || seq !== snapshotSeq || state.sessionId !== capturedSession) return;
    state.git.turnSnapshot = {
      ...state.git.turnSnapshot,
      loading: false,
      error: err.message || '读取回合检查点差异失败',
    };
  }
  renderGitPanel();
}

export function onSessionChangedForGit() {
  abortGitDiffRequest();
  if (snapshotAbort) {
    snapshotAbort.abort();
    snapshotAbort = null;
  }
  snapshotSeq += 1;
  invalidateCommitPlan();
  state.git.turnSnapshot = null;
  state.git.staleNotice = null;
  state.git.lastCommitSuccess = null;
  if (state.git.tab === 'turn') state.git.tab = 'repo';
  if (el.gitDialog?.open) el.gitDialog.close();
  if (state.rightPanelMode === 'git') {
    renderGitPanel();
  }
}

export function bindGitEvents() {
  el.btnToggleGit?.addEventListener('click', () => {
    if (state.rightPanelMode === 'git') closeGitPanel(false);
    else openGitPanel('repo');
  });
  el.btnCloseGit?.addEventListener('click', () => closeGitPanel(true));
  el.btnGitRefresh?.addEventListener('click', () => void fetchGitStatus(true));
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
