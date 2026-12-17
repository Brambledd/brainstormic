import { apiFetch, clipUtf16Safe, el, escapeAttr, scopeKey, state, toast } from './state.js';

let hooks = {
  setComposerQuote: () => {},
  insertIntoComposer: () => {},
  closeMobileGitPanel: () => {},
  refreshStatus: async () => {},
  onReturnToPlan: () => {},
  openRepoDiffForPath: () => {},
};

export function initGitDiff(callbacks) {
  hooks = { ...hooks, ...callbacks };
}

let diffController = null;
let diffReqSeq = 0;

export function abortGitDiffRequest() {
  diffReqSeq += 1;
  if (diffController) {
    diffController.abort();
    diffController = null;
  }
}

function splitDirAndName(relPath) {
  const idx = relPath.lastIndexOf('/');
  if (idx === -1) return { dir: '', name: relPath };
  return { dir: relPath.slice(0, idx), name: relPath.slice(idx + 1) };
}

function parseDiffLines(patchText) {
  const lines = String(patchText || '').replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines.at(-1) === '') lines.pop();
  let oldLn = 0;
  let newLn = 0;
  return lines.map((raw, idx) => {
    if (raw.startsWith('@@ ')) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (m) {
        oldLn = Number(m[1]);
        newLn = Number(m[2]);
      }
      return { idx, raw, kind: 'pos', lnText: '@@', lineNum: null };
    }
    if (raw.startsWith('--- ') || raw.startsWith('+++ ') || raw.startsWith('diff --git ') || raw.startsWith('index ') || raw.startsWith('old mode') || raw.startsWith('new mode') || raw.startsWith('rename ')) {
      return { idx, raw, kind: 'meta', lnText: '', lineNum: null };
    }
    if (raw.startsWith('+')) {
      const num = newLn;
      newLn += 1;
      return { idx, raw, kind: 'add', lnText: `+${num}`, lineNum: num };
    }
    if (raw.startsWith('-')) {
      const num = oldLn;
      oldLn += 1;
      return { idx, raw, kind: 'del', lnText: `-${num}`, lineNum: num };
    }
    const num = newLn || oldLn;
    if (newLn > 0) newLn += 1;
    if (oldLn > 0) oldLn += 1;
    return { idx, raw, kind: 'ctx', lnText: num ? String(num) : '', lineNum: num || null };
  });
}

function buildQuoteExcerpt(sourceLabel, filePath, parsedLines, selStart, selEnd) {
  const slice = parsedLines.slice(selStart, selEnd + 1);
  const nums = slice.map((l) => l.lineNum).filter((n) => typeof n === 'number' && n > 0);
  const rangeLabel =
    nums.length > 0
      ? nums.length === 1 || Math.min(...nums) === Math.max(...nums)
        ? `L${nums[0]}`
        : `L${Math.min(...nums)}-L${Math.max(...nums)}`
      : '';
  const body = slice
    .map((l) => l.raw)
    .join('\n')
    .replace(/\s+\n/g, '\n')
    .trim();

  const header = `[${sourceLabel}] ${filePath}${rangeLabel ? ` (${rangeLabel})` : ''}`;
  const senderName = clipUtf16Safe(`${sourceLabel} · ${filePath}`, 64);
  const rawCombined = body ? `${header}\n${body}` : header;
  const truncated = rawCombined.length > 300;
  const excerpt = truncated ? `${clipUtf16Safe(rawCombined, 299)}…` : rawCombined;
  return { senderName, excerpt, rangeLabel, truncated };
}

function renderDiffViewer({
  title,
  context,
  sourceLabel,
  filePath,
  patch,
  emptyReason,
  footerMeta,
  actions,
}) {
  const parsed = parseDiffLines(patch);
  const contentLines = parsed.filter((l) => l.kind === 'add' || l.kind === 'del' || l.kind === 'ctx');
  let selStart = contentLines.length > 0 ? contentLines[0].idx : -1;
  let selEnd = contentLines.length > 0 ? contentLines[Math.min(contentLines.length - 1, 7)].idx : -1;

  el.gitDialogTitle.textContent = title;
  el.gitDialogContext.textContent = context;
  el.gitDialogBody.innerHTML = '';

  const quoteBox = document.createElement('div');
  quoteBox.className = 'git-quote-box hidden';

  const updateQuoteBox = () => {
    if (selStart < 0 || selEnd < selStart || parsed.length === 0) {
      quoteBox.classList.add('hidden');
      return null;
    }
    const q = buildQuoteExcerpt(sourceLabel, filePath, parsed, selStart, selEnd);
    quoteBox.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
        <strong>引用预览 · ${escapeAttr(q.rangeLabel || '选中片段')}</strong>
        <span style="font-size:11.5px;color:var(--text-muted)">${q.excerpt.length}/300 字${q.truncated ? '（已按消息上限裁剪）' : ''}</span>
      </div>
      <pre>${escapeAttr(q.excerpt)}</pre>
    `;
    quoteBox.classList.remove('hidden');
    return q;
  };

  if (emptyReason && !patch) {
    const empty = document.createElement('div');
    empty.className = 'git-diff-empty';
    empty.textContent = emptyReason;
    el.gitDialogBody.appendChild(empty);
  } else {
    if (emptyReason) {
      const note = document.createElement('p');
      note.className = 'git-note warn';
      note.textContent = emptyReason;
      el.gitDialogBody.appendChild(note);
    }

    const pre = document.createElement('div');
    pre.className = 'git-diff-pre';

    const syncHighlight = () => {
      pre.querySelectorAll('.git-diff-line').forEach((row) => {
        const idx = Number(row.dataset.idx);
        row.classList.toggle('selected', selStart >= 0 && idx >= selStart && idx <= selEnd);
      });
      updateQuoteBox();
    };

    for (const item of parsed) {
      const row = document.createElement('div');
      row.className = `git-diff-line ${item.kind}`;
      row.dataset.idx = String(item.idx);
      row.innerHTML = `<span class="git-diff-ln">${escapeAttr(item.lnText)}</span><span>${escapeAttr(item.raw)}</span>`;
      row.addEventListener('click', (e) => {
        if (item.kind === 'pos') {
          // Clicking a hunk header selects the whole hunk
          let end = item.idx + 1;
          while (end < parsed.length && parsed[end].kind !== 'pos' && parsed[end].kind !== 'meta') {
            end += 1;
          }
          selStart = Math.min(item.idx + 1, parsed.length - 1);
          selEnd = Math.max(selStart, end - 1);
        } else if (e.shiftKey && selStart >= 0) {
          const anchor = selStart;
          selStart = Math.min(anchor, item.idx);
          selEnd = Math.max(anchor, item.idx);
        } else {
          selStart = item.idx;
          selEnd = Math.min(parsed.length - 1, item.idx + 5);
        }
        syncHighlight();
      });
      pre.appendChild(row);
    }

    el.gitDialogBody.appendChild(pre);
    if (parsed.length > 0) {
      el.gitDialogBody.appendChild(quoteBox);
      syncHighlight();
    }
  }

  el.gitDialogFoot.innerHTML = '';
  const metaSpan = document.createElement('span');
  metaSpan.className = 'git-dialog-foot-meta';
  metaSpan.textContent = footerMeta;
  el.gitDialogFoot.appendChild(metaSpan);

  if (parsed.length > 0) {
    const quoteBtn = document.createElement('button');
    quoteBtn.type = 'button';
    quoteBtn.className = 'git-btn-outline';
    quoteBtn.textContent = '引用到讨论';
    quoteBtn.addEventListener('click', () => {
      const q = updateQuoteBox();
      if (!q) return;
      if (state.activeQuote && !window.confirm('当前输入框已有引用内容，是否替换为所选代码差异？')) {
        return;
      }
      if (!hooks.setComposerQuote({
        senderId: 'git',
        senderName: q.senderName,
        color: '#486783',
        excerpt: q.excerpt,
      })) return;
      el.gitDialog.close();
      if (window.innerWidth <= 960) hooks.closeMobileGitPanel();
      hooks.insertIntoComposer('', { focus: true });
      toast('已将选中差异附加到输入框草稿');
    });
    el.gitDialogFoot.appendChild(quoteBtn);
  }

  for (const act of actions || []) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = act.primary ? 'git-btn-primary' : 'git-btn-outline';
    btn.textContent = act.label;
    btn.disabled = Boolean(act.disabled);
    btn.addEventListener('click', () => act.onClick(btn));
    el.gitDialogFoot.appendChild(btn);
  }
}

async function pollUnknownOperation(requestId) {
  try {
    return await apiFetch(`/api/git/operations/${encodeURIComponent(requestId)}`);
  } catch {
    return null;
  }
}

async function runStageMutation(action, fileToken, btn) {
  if (!fileToken || state.git.busyOp) return;
  const requestId = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  state.git.busyOp = true;
  btn.disabled = true;
  btn.textContent = action === 'stage' ? '暂存中…' : '取消暂存中…';
  try {
    await apiFetch(`/api/git/${action}`, {
      method: 'POST',
      body: JSON.stringify({ fileToken, requestId }),
    });
    el.gitDialog.close();
    await hooks.refreshStatus(true);
    toast(action === 'stage' ? '已暂存该文件' : '已取消该文件暂存');
  } catch (err) {
    if (err.data?.outcome === 'unknown' || err.status === 504) {
      const op = await pollUnknownOperation(requestId);
      await hooks.refreshStatus(true);
      if (op?.status === 'succeeded') {
        el.gitDialog.close();
        toast('操作已完成，状态已刷新');
        return;
      }
      state.git.staleNotice = err.message || 'Git 操作结果未明，已刷新仓库状态，请核对后再试。';
      toast(state.git.staleNotice, 'error');
    } else {
      if (err.status === 409) {
        state.git.staleNotice = err.message;
        await hooks.refreshStatus(true);
      }
      toast(err.message, 'error');
    }
    btn.disabled = false;
    btn.textContent = action === 'stage' ? '暂存此文件' : '取消暂存';
  } finally {
    state.git.busyOp = false;
    hooks.renderPanel?.();
  }
}

export async function openRepoFileDiff(entry, { planId = null } = {}) {
  if (!el.gitDialog) return;
  const status = state.git.status;
  if (!planId && !status?.revision) return;

  abortGitDiffRequest();
  const seq = ++diffReqSeq;
  diffController = new AbortController();
  const capturedScope = scopeKey();
  const capturedEpoch = state.epoch;
  const { name, dir } = splitDirAndName(entry.path);
  const layerLabel = entry.layer === 'staged' ? '已暂存 · HEAD → 暂存区' : '未暂存 · 暂存区 → 工作区';

  el.gitDialogTitle.textContent = name;
  el.gitDialogContext.textContent = `${layerLabel} · ${dir || '项目根目录'}`;
  el.gitDialogBody.innerHTML = '<div class="git-diff-empty">正在读取文件差异…</div>';
  el.gitDialogFoot.innerHTML = '';
  if (!el.gitDialog.open) el.gitDialog.showModal();

  try {
    const diff = await apiFetch('/api/git/diff', {
      method: 'POST',
      signal: diffController.signal,
      body: JSON.stringify({
        fileId: entry.fileId,
        layer: entry.layer,
        revision: status?.revision || '',
        ...(planId ? { planId } : {}),
      }),
    });
    if (seq !== diffReqSeq || scopeKey() !== capturedScope || state.epoch !== capturedEpoch) return;

    const renameNote = diff.oldPath ? `重命名：${diff.oldPath} → ${diff.path}` : '';
    const emptyReason = [renameNote, diff.reason].filter(Boolean).join(' · ');
    const actions = [];

    if (planId) {
      actions.push({
        label: '返回核对',
        primary: true,
        onClick: () => hooks.onReturnToPlan(),
      });
    } else {
      const canMutate = Boolean(diff.fileToken && status?.permissions?.canWrite);
      if (entry.layer === 'unstaged' && !entry.conflicted && !diff.protected) {
        actions.push({
          label: '暂存此文件',
          primary: canMutate,
          disabled: !canMutate,
          onClick: (btn) => void runStageMutation('stage', diff.fileToken, btn),
        });
      } else if (entry.layer === 'staged' && !diff.protected) {
        actions.push({
          label: '取消暂存',
          primary: false,
          disabled: !canMutate,
          onClick: (btn) => void runStageMutation('unstage', diff.fileToken, btn),
        });
      }
      actions.push({
        label: '关闭',
        onClick: () => el.gitDialog.close(),
      });
    }

    const footerMeta = planId
      ? '来自当前提交核对计划（只读复查）'
      : status?.permissions?.canWrite
        ? '按整文件操作，作用于共享暂存区'
        : status?.permissions?.writeDisabledReason || '当前仅开放只读审查';

    renderDiffViewer({
      title: name,
      context: `${layerLabel} · ${entry.oldPath ? `${entry.oldPath} → ` : ''}${entry.path}`,
      sourceLabel: entry.layer === 'staged' ? '暂存区' : '工作区',
      filePath: entry.path,
      patch: diff.patch || '',
      emptyReason,
      footerMeta,
      actions,
    });
  } catch (err) {
    if (err.name === 'AbortError' || seq !== diffReqSeq || scopeKey() !== capturedScope || state.epoch !== capturedEpoch) return;
    if (err.status === 409 && !planId) {
      state.git.staleNotice = err.message;
      void hooks.refreshStatus(true);
    }
    renderDiffViewer({
      title: name,
      context: `${layerLabel} · ${entry.path}`,
      sourceLabel: entry.layer === 'staged' ? '暂存区' : '工作区',
      filePath: entry.path,
      patch: '',
      emptyReason: err.message || '读取差异失败',
      footerMeta: '请刷新仓库状态后重试',
      actions: planId
        ? [{ label: '返回核对', primary: true, onClick: () => hooks.onReturnToPlan() }]
        : [{ label: '关闭', onClick: () => el.gitDialog.close() }],
    });
  }
}

export function openTurnSnapshotFileDiff(file, snapshotMeta) {
  if (!el.gitDialog) return;
  abortGitDiffRequest();
  const { name, dir } = splitDirAndName(file.path);
  const statusFiles = state.git.status?.files || [];
  const matchingRepoEntry = statusFiles.find((f) => f.path === file.path);

  const actions = [];
  if (matchingRepoEntry) {
    actions.push({
      label: '查看当前仓库同名项',
      onClick: () => hooks.openRepoDiffForPath(matchingRepoEntry),
    });
  }
  actions.push({
    label: '关闭',
    primary: true,
    onClick: () => el.gitDialog.close(),
  });

  const reason = [
    file.estimated && '超出逐行比较上限，未确认的部分按整段替换估算',
    file.truncated && '快照内容过长已截断（历史差异只读）',
  ].filter(Boolean).join(' · ');
  if (!el.gitDialog.open) el.gitDialog.showModal();

  renderDiffViewer({
    title: name,
    context: `回合快照 · ${snapshotMeta.senderName || '成员'} #${String(snapshotMeta.seq || '').padStart(3, '0')} · ${dir || '项目根目录'}`,
    sourceLabel: '回合快照',
    filePath: file.path,
    patch: file.patch || '',
    emptyReason: file.missingObject
      ? '快照对象缺失，无法还原差异。列表中的行数来自原始记录。'
      : file.patch ? reason : '该文件在快照中无文本差异可展示（可能为空文件或二进制文件）。',
    footerMeta: '历史回合快照仅作审查参考，实际提交以当前仓库暂存区为准',
    actions,
  });
}
