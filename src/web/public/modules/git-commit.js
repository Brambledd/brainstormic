import { apiFetch, clipUtf16Safe, el, escapeAttr, getActiveWorkspaceLabel, scopeKey, state, toast } from './state.js';

let hooks = {
  openPlanFileDiff: () => {},
  refreshStatus: async () => {},
  renderPanel: () => {},
};

export function initGitCommit(callbacks) {
  hooks = { ...hooks, ...callbacks };
}

function splitDirAndName(relPath) {
  const idx = relPath.lastIndexOf('/');
  if (idx === -1) return { dir: '', name: relPath };
  return { dir: relPath.slice(0, idx), name: relPath.slice(idx + 1) };
}

function normalizePath(relPath) {
  return String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function generateLocalCommitDraft(files) {
  const list = files || [];
  if (list.length === 0) return '';
  const names = list.slice(0, 3).map((f) => splitDirAndName(f.path).name);
  const suffix = list.length > 3 ? ` 等 ${list.length} 个文件` : '';
  const hasAdded = list.some((f) => f.kind === 'added');
  const hasDeleted = list.some((f) => f.kind === 'deleted');
  const verb = hasAdded && !hasDeleted && list.every((f) => f.kind === 'added')
    ? '新增'
    : hasDeleted && list.every((f) => f.kind === 'deleted')
      ? '清理'
      : '更新';
  return `${verb} ${names.join('、')}${suffix}`;
}

const GENERIC_HEADING_RE = /^(?:验证结果|核心改动|核心交付|实测截图|边界与限制|说明|总结|结论|概览|注意)$/;

function cleanMarkdownLine(rawLine) {
  let s = String(rawLine || '').trim();
  if (!s) return '';
  if (/^[-*_]{3,}$/.test(s)) return '';
  if (/^>?\s*\[![A-Z]+\]/i.test(s)) return '';
  s = s.replace(/^#{1,6}\s+/, '');
  s = s.replace(/^>\s*/, '');
  s = s.replace(/^(?:[-*+•]|\d+[.)])\s+/, '');
  // Convert markdown links [label](url) -> label
  s = s.replace(/!?\[([^\]]+)\]\([^)]*\)/g, '$1');
  // Strip inline formatting markers
  s = s.replace(/[*_`~]/g, '');
  // Strip leading @mentions
  s = s.replace(/^(?:@[a-zA-Z0-9_\u4e00-\u9fff-]+\s+)+/, '');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s || GENERIC_HEADING_RE.test(s)) return '';
  return s;
}

function extractCleanSentence(rawText, maxLen = 72) {
  const withoutCode = String(rawText || '').replace(/```[\s\S]*?```/g, '\n');
  const lines = withoutCode.split(/\r?\n/);
  let chosen = '';
  for (const line of lines) {
    const cleaned = cleanMarkdownLine(line);
    if (cleaned.length >= 4) {
      chosen = cleaned;
      break;
    }
  }
  if (!chosen) return '';

  // Prefer the first concise sentence so Git subject lines stay readable
  const sentMatch = /^(.{6,}?)(?:[。！？]|(?:\.|!|\?)(?:\s|$))/.exec(chosen);
  let sentence = (sentMatch ? sentMatch[1] : chosen).trim();
  sentence = sentence.replace(/[。.;；:：,，]+$/, '').trim();
  if (!sentence) return '';
  if (sentence.length > maxLen) {
    return `${clipUtf16Safe(sentence, maxLen - 1).trimEnd()}…`;
  }
  return sentence;
}

function getTurnTouchedFiles(msg) {
  const ws = msg?.meta?.workspaceChanges;
  if (!ws || !(ws.changedFiles > 0)) return [];
  const files = [...(ws.added || []), ...(ws.modified || []), ...(ws.deleted || [])].map(normalizePath).filter(Boolean);
  return [...new Set(files)];
}

function findTriggeringUserPrompt(messages, turnIndex) {
  for (let i = turnIndex - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
      return extractCleanSentence(m.content, 68);
    }
  }
  return '';
}

function collectEditingTurnSummaries(messages, sinceTs = 0) {
  const list = Array.isArray(messages) ? messages : [];
  const entries = [];
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    if (!m || m.role === 'user') continue;
    const ws = m.meta?.workspaceChanges;
    if (!ws || !(ws.changedFiles > 0)) continue;
    if (sinceTs > 0 && typeof m.timestamp === 'number' && m.timestamp <= sinceTs) continue;
    let summary = extractCleanSentence(m.content, 68);
    if (summary.length < 6) {
      summary = findTriggeringUserPrompt(list, i) || summary;
    }
    if (!summary) continue;
    entries.push({
      msg: m,
      files: new Set(getTurnTouchedFiles(m)),
      summary,
    });
  }
  return entries;
}

function composeCommitMessageFromTurns(matchedTurns) {
  if (!matchedTurns.length) return '';
  const latest = matchedTurns[matchedTurns.length - 1];
  const uniqueDetails = [];
  const seen = new Set([latest.summary]);
  for (let i = matchedTurns.length - 2; i >= 0 && uniqueDetails.length < 3; i -= 1) {
    const text = matchedTurns[i].summary;
    if (!text || seen.has(text)) continue;
    seen.add(text);
    uniqueDetails.push(`- ${text}`);
  }
  if (uniqueDetails.length === 0) return latest.summary;
  return `${latest.summary}\n\n${uniqueDetails.reverse().join('\n')}`;
}

function resolveDraftKey(sessionId = state.sessionId) {
  if (!sessionId) return '';
  return String(sessionId).includes('::') ? sessionId : scopeKey(state.workspaceId, sessionId);
}

export function buildSessionCommitSummary(planFiles = [], sessionId = state.sessionId) {
  const key = resolveDraftKey(sessionId);
  const sinceTs = key ? state.git.lastCommitAtBySession.get(key) || 0 : 0;
  const turns = collectEditingTurnSummaries(state.messages, sinceTs);
  const stagedPaths = new Set((planFiles || []).map((f) => normalizePath(f.path)).filter(Boolean));

  if (turns.length > 0) {
    let matched = turns;
    if (stagedPaths.size > 0) {
      matched = turns.filter((t) => {
        if (t.files.size === 0) return true;
        for (const p of t.files) {
          if (stagedPaths.has(p)) return true;
        }
        return false;
      });
    }
    if (matched.length > 0) {
      const text = composeCommitMessageFromTurns(matched);
      if (text) {
        return { text, fromSession: true };
      }
    }
  }

  const fallback = generateLocalCommitDraft(planFiles);
  if (fallback) {
    return { text: fallback, fromSession: false };
  }

  const titleFallback = extractCleanSentence(state.sessionTitle || '', 68);
  return { text: titleFallback, fromSession: Boolean(titleFallback) };
}

export function getCommitDraft(sessionId = state.sessionId) {
  const key = resolveDraftKey(sessionId);
  if (!key) return '';
  return state.git.commitDraftBySession.get(key) || '';
}

export function getCommitDraftSource(sessionId = state.sessionId) {
  const key = resolveDraftKey(sessionId);
  if (!key) return null;
  return state.git.commitDraftSourceBySession.get(key) || null;
}

export function setCommitDraft(text, sessionId = state.sessionId, source = 'user') {
  const key = resolveDraftKey(sessionId);
  if (!key) return;
  if (!text) {
    state.git.commitDraftBySession.delete(key);
    state.git.commitDraftSourceBySession.delete(key);
  } else {
    state.git.commitDraftBySession.set(key, text);
    state.git.commitDraftSourceBySession.set(key, source);
  }
}

export function primeCommitDraftFromTurn(msg, sessionId = state.sessionId) {
  const key = resolveDraftKey(sessionId);
  if (!key || !msg || msg.role === 'user') return;
  if (!(msg.meta?.workspaceChanges?.changedFiles > 0)) return;
  if (getCommitDraftSource(key) === 'user' && getCommitDraft(key).trim()) return;
  const sinceTs = state.git.lastCommitAtBySession.get(key) || 0;
  const turns = collectEditingTurnSummaries(state.messages, sinceTs);
  let text = composeCommitMessageFromTurns(turns);
  if (!text) {
    text = extractCleanSentence(msg.content, 68);
  }
  if (text) {
    setCommitDraft(text, key, 'auto');
  }
}

export function invalidateCommitPlan() {
  state.git.activePlan = null;
}

export function invalidatePushPlan() {
  state.git.activePushPlan = null;
}

function buildPlanFileRow(f) {
  const { dir, name } = splitDirAndName(f.path);
  const opCls = f.kind === 'added' ? 'op-A' : f.kind === 'deleted' ? 'op-D' : f.kind === 'renamed' ? 'op-R' : '';
  const addHtml = typeof f.additions === 'number' ? `<span class="git-add">+${f.additions}</span>` : '';
  const delHtml = typeof f.deletions === 'number' ? `<span class="git-del">−${f.deletions}</span>` : '';
  const fallbackStat = !addHtml && !delHtml ? '<span class="git-muted">—</span>' : '';

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'git-file-row';
  btn.innerHTML = `
    <span class="git-op ${opCls}">${escapeAttr(f.statusCode || 'M')}</span>
    <span class="git-file-main">
      <span class="git-file-name">${escapeAttr(name)}</span>
      <span class="git-file-dir">${escapeAttr(f.oldPath ? `${f.oldPath} → ${f.path}` : dir || '项目根目录')}</span>
    </span>
    <span class="git-file-counts">${addHtml}${delHtml}${fallbackStat}</span>
  `;
  return btn;
}

export function renderCommitReviewDialog(plan, errorBanner = '', isStale = false) {
  if (!el.gitDialog || !plan) return;
  state.git.activePlan = isStale ? null : plan;

  const repoShort = getActiveWorkspaceLabel('工作区');
  el.gitDialogTitle.textContent = '核对本地提交';
  el.gitDialogContext.textContent = `${repoShort}${state.cwd ? ` (${state.cwd})` : ''} · ${plan.branch} @ ${plan.headOid.slice(0, 7)} · 树 ${plan.treeOid.slice(0, 7)}`;

  const wrap = document.createElement('div');
  wrap.className = 'git-review-body';

  if (errorBanner) {
    const errNote = document.createElement('p');
    errNote.className = 'git-note err';
    errNote.textContent = errorBanner;
    wrap.appendChild(errNote);
  }

  for (const w of plan.warnings || []) {
    const note = document.createElement('p');
    note.className = 'git-note warn';
    note.textContent = w;
    wrap.appendChild(note);
  }

  const secHead = document.createElement('div');
  secHead.className = 'git-section-head';
  secHead.innerHTML = `<h3>即将提交的文件（点击可复查已暂存差异）</h3><span>${plan.files.length} 个</span>`;
  wrap.appendChild(secHead);

  const list = document.createElement('div');
  list.className = 'git-review-list';
  for (const f of plan.files) {
    const row = buildPlanFileRow(f);
    row.addEventListener('click', () => hooks.openPlanFileDiff(f, plan.planId));
    list.appendChild(row);
  }
  wrap.appendChild(list);

  const labelRow = document.createElement('div');
  labelRow.className = 'git-commit-label-row';
  const label = document.createElement('label');
  label.className = 'git-commit-label';
  label.htmlFor = 'git-commit-message';
  label.textContent = '提交说明 / Commit Message（必填）';
  const draftBadge = document.createElement('span');
  draftBadge.className = 'git-commit-draft-badge';
  labelRow.append(label, draftBadge);
  wrap.appendChild(labelRow);

  const textarea = document.createElement('textarea');
  textarea.id = 'git-commit-message';
  textarea.className = 'git-commit-textarea';
  textarea.placeholder = '概括本次本地提交的目的（如：新增 Git 推送确认弹窗）';

  const existingDraft = getCommitDraft();
  const existingSource = getCommitDraftSource();
  let autoHintText = '';
  if (existingSource === 'user' && existingDraft.trim()) {
    textarea.value = existingDraft;
  } else {
    const suggested = buildSessionCommitSummary(plan.files, state.sessionId);
    if (suggested.text) {
      textarea.value = suggested.text;
      setCommitDraft(suggested.text, state.sessionId, 'auto');
      autoHintText = suggested.fromSession ? '已按本会话编辑自动预填' : '已按待提交文件自动预填';
    } else {
      textarea.value = existingDraft;
    }
  }
  draftBadge.textContent = autoHintText;
  wrap.appendChild(textarea);

  const tools = document.createElement('div');
  tools.className = 'git-commit-tools';
  const draftBtn = document.createElement('button');
  draftBtn.type = 'button';
  draftBtn.className = 'git-btn-outline';
  draftBtn.textContent = '重新生成总结';
  draftBtn.title = '结合当前会话的编辑总结与已暂存文件重新填充提交说明';
  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'git-btn-outline';
  clearBtn.textContent = '清空';
  clearBtn.title = '清空提交说明以便手动填写';
  tools.append(draftBtn, clearBtn);
  wrap.appendChild(tools);

  el.gitDialogBody.innerHTML = '';
  el.gitDialogBody.appendChild(wrap);

  el.gitDialogFoot.innerHTML = '';
  const metaSpan = document.createElement('span');
  metaSpan.className = 'git-dialog-foot-meta';
  metaSpan.textContent = '仅本地提交，不自动推送、不跳过钩子';
  el.gitDialogFoot.appendChild(metaSpan);

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'git-btn-outline';
  cancelBtn.textContent = '关闭';
  cancelBtn.addEventListener('click', () => el.gitDialog.close());
  el.gitDialogFoot.appendChild(cancelBtn);

  const reprepareBtn = document.createElement('button');
  reprepareBtn.type = 'button';
  reprepareBtn.className = isStale ? 'git-btn-outline' : 'git-btn-outline hidden';
  reprepareBtn.textContent = '重新核对';
  reprepareBtn.addEventListener('click', () => void openCommitReviewDialog(true));
  el.gitDialogFoot.appendChild(reprepareBtn);

  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.className = 'git-btn-primary';
  confirmBtn.textContent = `确认本地提交 (${plan.files.length})`;
  el.gitDialogFoot.appendChild(confirmBtn);

  const syncControls = () => {
    const hasText = Boolean(textarea.value.trim());
    confirmBtn.disabled = isStale || !hasText || state.git.busyOp;
    draftBtn.disabled = isStale || state.git.busyOp;
    clearBtn.disabled = isStale || !hasText || state.git.busyOp;
  };

  textarea.addEventListener('input', () => {
    const trimmed = textarea.value.trim();
    setCommitDraft(textarea.value, state.sessionId, trimmed ? 'user' : 'auto');
    draftBadge.textContent = '';
    syncControls();
  });

  draftBtn.addEventListener('click', () => {
    const suggested = buildSessionCommitSummary(plan.files, state.sessionId);
    if (!suggested.text) return;
    textarea.value = suggested.text;
    setCommitDraft(suggested.text, state.sessionId, 'auto');
    draftBadge.textContent = suggested.fromSession ? '已按本会话编辑自动预填' : '已按待提交文件自动预填';
    syncControls();
    textarea.focus();
  });

  clearBtn.addEventListener('click', () => {
    textarea.value = '';
    setCommitDraft('', state.sessionId, 'user');
    draftBadge.textContent = '';
    syncControls();
    textarea.focus();
  });

  confirmBtn.addEventListener('click', async () => {
    const message = textarea.value.trim();
    if (!message || state.git.busyOp) return;
    const requestId = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const capturedScope = scopeKey();
    const capturedEpoch = state.epoch;
    state.git.busyOp = true;
    confirmBtn.disabled = true;
    confirmBtn.textContent = '正在本地提交…';

    try {
      const result = await apiFetch('/api/git/commit', {
        method: 'POST',
        body: JSON.stringify({
          planId: plan.planId,
          message,
          requestId,
        }),
      });
      if (scopeKey() === capturedScope && state.epoch === capturedEpoch) {
        setCommitDraft('', capturedScope);
        state.git.lastCommitAtBySession.set(capturedScope, Date.now());
        state.git.activePlan = null;
        state.git.staleNotice = null;
        state.git.lastPushSuccess = null;
        state.git.lastCommitSuccess = {
          oid: result.commitOid,
          branch: result.branch,
          warnings: result.warnings || [],
          treeMismatch: Boolean(result.treeMismatch),
        };
        el.gitDialog.close();
        await hooks.refreshStatus(true);
        toast(`已完成本地提交 ${String(result.commitOid || '').slice(0, 7)}`);
      }
    } catch (err) {
      if (scopeKey() !== capturedScope || state.epoch !== capturedEpoch) {
        state.git.busyOp = false;
        return;
      }
      if (err.data?.outcome === 'unknown' || err.status === 504) {
        let op = null;
        try {
          op = await apiFetch(`/api/git/operations/${encodeURIComponent(requestId)}`);
        } catch {
          // ignore
        }
        if (scopeKey() !== capturedScope || state.epoch !== capturedEpoch) return;
        await hooks.refreshStatus(true);
        if (op?.status === 'succeeded' && op.result) {
          setCommitDraft('', capturedScope);
          state.git.lastCommitAtBySession.set(capturedScope, Date.now());
          state.git.activePlan = null;
          state.git.lastCommitSuccess = {
            oid: op.result.commitOid,
            branch: op.result.branch,
            warnings: op.result.warnings || [],
            treeMismatch: Boolean(op.result.treeMismatch),
          };
          el.gitDialog.close();
          toast(`提交已完成 ${String(op.result.commitOid || '').slice(0, 7)}`);
          return;
        }
        state.git.activePlan = null;
        state.git.staleNotice = err.message || '提交结果未明，已刷新仓库状态，请核对当前 HEAD 与工作区。';
        state.git.busyOp = false;
        renderCommitReviewDialog(plan, state.git.staleNotice, true);
        return;
      }

      await hooks.refreshStatus(true);
      if (scopeKey() !== capturedScope || state.epoch !== capturedEpoch) return;
      const msg = err.message || '提交失败';
      if (err.status === 409) {
        state.git.staleNotice = msg;
      }
      state.git.busyOp = false;
      renderCommitReviewDialog(plan, msg, true);
      toast(msg, 'error');
    } finally {
      state.git.busyOp = false;
      hooks.renderPanel();
    }
  });

  syncControls();
  if (!el.gitDialog.open) el.gitDialog.showModal();
  requestAnimationFrame(() => textarea.focus());
}

export async function openCommitReviewDialog(refreshFirst = false) {
  const status = refreshFirst ? (await hooks.refreshStatus(true)) || state.git.status : state.git.status;
  if (!status || status.availability !== 'ready') return;
  if (!status.permissions?.canWrite) {
    toast(status.permissions?.writeDisabledReason || '当前仅支持只读审查', 'error');
    return;
  }

  const capturedScope = scopeKey();
  const capturedEpoch = state.epoch;
  state.git.busyOp = true;
  try {
    const plan = await apiFetch('/api/git/prepare-commit', {
      method: 'POST',
      body: JSON.stringify({ revision: status.revision }),
    });
    if (scopeKey() !== capturedScope || state.epoch !== capturedEpoch) return;
    state.git.busyOp = false;
    state.git.staleNotice = null;
    renderCommitReviewDialog(plan);
  } catch (err) {
    if (scopeKey() !== capturedScope || state.epoch !== capturedEpoch) return;
    if (err.status === 409) {
      state.git.staleNotice = err.message;
      await hooks.refreshStatus(true);
    }
    toast(err.message, 'error');
  } finally {
    state.git.busyOp = false;
    hooks.renderPanel();
  }
}

export function renderPushReviewDialog(plan, errorBanner = '', isStale = false) {
  if (!el.gitDialog || !plan) return;
  state.git.activePushPlan = isStale ? null : plan;

  const repoShort = getActiveWorkspaceLabel('工作区');
  el.gitDialogTitle.textContent = plan.setUpstream ? '核对首次推送分支' : '核对推送至远端';
  el.gitDialogContext.textContent = `${repoShort}${state.cwd ? ` (${state.cwd})` : ''} · ${plan.branch} → ${plan.remote}/${plan.remoteBranch} @ ${plan.headOid.slice(0, 7)}`;

  const wrap = document.createElement('div');
  wrap.className = 'git-review-body';

  if (plan.destination) {
    const target = document.createElement('p');
    target.className = 'git-note';
    target.textContent = '目标仓库 · '+plan.destination;
    wrap.append(target);
  }
  if (errorBanner) {
    const errNote = document.createElement('p');
    errNote.className = 'git-note err';
    errNote.textContent = errorBanner;
    wrap.appendChild(errNote);
  }

  for (const w of plan.warnings || []) {
    const note = document.createElement('p');
    note.className = 'git-note warn';
    note.textContent = w;
    wrap.appendChild(note);
  }

  const secHead = document.createElement('div');
  secHead.className = 'git-section-head';
  secHead.innerHTML = `<h3>待推送的提交记录</h3><span>${plan.ahead} 个提交${plan.commits.length < plan.ahead ? `（展示最近 ${plan.commits.length} 条）` : ''}</span>`;
  wrap.appendChild(secHead);

  const list = document.createElement('div');
  list.className = 'git-push-commit-list';
  for (const c of plan.commits || []) {
    const row = document.createElement('div');
    row.className = 'git-push-commit-row';
    row.innerHTML = `
      <span class="git-push-sha">${escapeAttr(c.shortOid)}</span>
      <span class="git-push-subject" title="${escapeAttr(c.subject)}">${escapeAttr(c.subject)}</span>
      <span class="git-push-meta">${escapeAttr(c.relativeDate || c.author || '')}</span>
    `;
    list.appendChild(row);
  }
  wrap.appendChild(list);

  el.gitDialogBody.innerHTML = '';
  el.gitDialogBody.appendChild(wrap);

  el.gitDialogFoot.innerHTML = '';
  const metaSpan = document.createElement('span');
  metaSpan.className = 'git-dialog-foot-meta';
  metaSpan.textContent = plan.setUpstream
    ? `将执行常规推送并设置上游 ${plan.remote}/${plan.remoteBranch}（绝不强制推送）`
    : `常规推送至 ${plan.remote}/${plan.remoteBranch}（绝不强制推送）`;
  el.gitDialogFoot.appendChild(metaSpan);

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'git-btn-outline';
  cancelBtn.textContent = '取消';
  cancelBtn.addEventListener('click', () => el.gitDialog.close());
  el.gitDialogFoot.appendChild(cancelBtn);

  const reprepareBtn = document.createElement('button');
  reprepareBtn.type = 'button';
  reprepareBtn.className = isStale ? 'git-btn-outline' : 'git-btn-outline hidden';
  reprepareBtn.textContent = '重新核对';
  reprepareBtn.addEventListener('click', () => void openPushReviewDialog(true));
  el.gitDialogFoot.appendChild(reprepareBtn);

  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.className = 'git-btn-primary';
  confirmBtn.textContent = plan.setUpstream ? '确认推送并绑定上游' : `确认推送 (${plan.ahead})`;
  confirmBtn.disabled = isStale || state.git.busyOp;
  el.gitDialogFoot.appendChild(confirmBtn);

  confirmBtn.addEventListener('click', async () => {
    if (state.git.busyOp) return;
    const requestId = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const capturedScope = scopeKey();
    const capturedEpoch = state.epoch;
    state.git.busyOp = true;
    confirmBtn.disabled = true;
    confirmBtn.textContent = '正在推送至远端…';

    try {
      const result = await apiFetch('/api/git/push', {
        method: 'POST',
        body: JSON.stringify({
          planId: plan.planId,
          requestId,
        }),
      });
      if (scopeKey() === capturedScope && state.epoch === capturedEpoch) {
        state.git.activePushPlan = null;
        state.git.staleNotice = null;
        state.git.lastCommitSuccess = null;
        state.git.remote = null;
        state.git.lastPushSuccess = {
          remote: result.remote,
          branch: result.branch,
          remoteBranch: result.remoteBranch,
          headOid: result.headOid,
          pushedCount: result.pushedCount,
          setUpstream: Boolean(result.setUpstream),
        };
        el.gitDialog.close();
        await hooks.refreshStatus(true);
        toast(`已推送至 ${result.remote}/${result.remoteBranch}`);
      }
    } catch (err) {
      if (scopeKey() !== capturedScope || state.epoch !== capturedEpoch) {
        state.git.busyOp = false;
        return;
      }
      if (err.data?.outcome === 'unknown' || err.status === 504) {
        let op = null;
        try {
          op = await apiFetch(`/api/git/operations/${encodeURIComponent(requestId)}`);
        } catch {
          // ignore
        }
        if (scopeKey() !== capturedScope || state.epoch !== capturedEpoch) return;
        await hooks.refreshStatus(true);
        if (op?.status === 'succeeded' && op.result) {
          state.git.activePushPlan = null;
          state.git.lastCommitSuccess = null;
          state.git.lastPushSuccess = {
            remote: op.result.remote,
            branch: op.result.branch,
            remoteBranch: op.result.remoteBranch,
            headOid: op.result.headOid,
            pushedCount: op.result.pushedCount,
            setUpstream: Boolean(op.result.setUpstream),
          };
          el.gitDialog.close();
          toast(`已推送至 ${op.result.remote}/${op.result.remoteBranch}`);
          return;
        }
        state.git.activePushPlan = null;
        state.git.staleNotice = err.message || '推送结果未明，已刷新仓库状态，请核对远端分支。';
        state.git.busyOp = false;
        renderPushReviewDialog(plan, state.git.staleNotice, true);
        return;
      }

      await hooks.refreshStatus(true);
      if (scopeKey() !== capturedScope || state.epoch !== capturedEpoch) return;
      const msg = err.message || '推送失败';
      if (err.status === 409) {
        state.git.staleNotice = msg;
      }
      state.git.busyOp = false;
      renderPushReviewDialog(plan, msg, true);
      toast(msg, 'error');
    } finally {
      state.git.busyOp = false;
      hooks.renderPanel();
    }
  });

  if (!el.gitDialog.open) el.gitDialog.showModal();
  requestAnimationFrame(() => confirmBtn.focus());
}

export async function openPushReviewDialog(refreshFirst = false) {
  const status = refreshFirst ? (await hooks.refreshStatus(true)) || state.git.status : state.git.status;
  if (!status || status.availability !== 'ready') return;
  if (!status.permissions?.canWrite) {
    toast(status.permissions?.writeDisabledReason || '当前仅支持只读审查', 'error');
    return;
  }

  const capturedScope = scopeKey();
  const capturedEpoch = state.epoch;
  state.git.busyOp = true;
  hooks.renderPanel();
  try {
    const plan = await apiFetch('/api/git/prepare-push', {
      method: 'POST',
      body: JSON.stringify({ revision: status.revision, remote: state.git.pushRemote }),
    });
    if (scopeKey() !== capturedScope || state.epoch !== capturedEpoch) return;
    state.git.busyOp = false;
    state.git.staleNotice = null;
    renderPushReviewDialog(plan);
  } catch (err) {
    if (scopeKey() !== capturedScope || state.epoch !== capturedEpoch) return;
    if (err.status === 409) {
      state.git.staleNotice = err.message;
      await hooks.refreshStatus(true);
    }
    toast(err.message, 'error');
  } finally {
    state.git.busyOp = false;
    hooks.renderPanel();
  }
}
