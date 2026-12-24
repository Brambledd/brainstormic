import { syncReplyTools } from './reply-tools.js';
import { prepareDirectedQuote } from './composer.js';
import { renderMessageImages } from './images.js';
import { decorateDiscussionCard, syncDiscussion } from './discussion.js';
import { bindMessageTools, registerMessageTools, resetMessageTools } from './message-tools.js';
import { renderLiveText, renderMarkdown } from '../markdown.js';
import { renderMermaidBlocks } from './mermaid.js';
import { bindReceiptQuote, openMail, renderReceipts } from './room-mail.js';
import { openLineageMap, updateLineageTopbarBadge } from './lineage-map.js';
import { registerFileReferences, resetFilePreview } from './file-preview.js';
import { minimap } from './minimap.js';
import { scrollController } from './scroll-controller.js';
import {
  apiFetch,
  copyToClipboard,
  confirmImpact,
  scopeKey,
  computePendingAgents,
  el,
  escapeAttr,
  formatTime,
  formatTokenCount,
  getNodeColor,
  getRoomAgents,
  isAgentInRoom,
  PERM_META,
  state,
  toast,
} from './state.js';
import { resolveAgentDisplayName, resolveAgentHandle, resolveAgentVisual } from './visuals.js';
import { openForkFromWorktreeDialog } from './worktrees.js';
import { renderEvidence, renderGoalProposalCard, openGoalStart } from './goal.js';

let hooks = {
  setComposerMode: () => {},
  updatePrimaryButton: () => {},
  renderNodesAndInspector: () => {},
  insertIntoComposer: () => {},
  setComposerQuote: () => {},
  openMembersPopover: () => {},
  openNodeStudio: () => {},
  ensureAgentInRoom: async () => false,
  openTurnSnapshot: () => {},
  openGitPanel: () => {},
};

let concurrencyClock = null;
let lastConcurrencyStripKey = '';

function formatDurationCompact(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min} 分 ${rem} 秒` : `${min} 分`;
}

function syncConcurrencyClock() {
  const needClock = Boolean(
    state.waitingForWorkspace ||
      (state.concurrency?.activeWriters || []).some((w) => w.sessionId !== state.sessionId),
  );
  if (needClock && concurrencyClock === null) {
    concurrencyClock = setInterval(() => {
      renderHeaderAndConsole();
      el.concurrencyStrip?.querySelectorAll('[data-since-ts]').forEach((node) => {
        const ts = Number(node.dataset.sinceTs);
        if (Number.isFinite(ts) && ts > 0) {
          node.textContent = formatDurationCompact(Date.now() - ts);
        }
      });
    }, 1000);
  } else if (!needClock && concurrencyClock !== null) {
    clearInterval(concurrencyClock);
    concurrencyClock = null;
  }
}

export function renderConcurrencyStrip() {
  if (!el.concurrencyStrip) return;
  const activePeers = (state.concurrency?.activeWriters || []).filter((w) => w.sessionId !== state.sessionId);
  const waiting = Boolean(state.waitingForWorkspace);
  const wInfo = state.waitingInfo;

  if (!waiting && activePeers.length === 0) {
    state.concurrencyExpanded = false;
    lastConcurrencyStripKey = '';
    el.concurrencyStrip.classList.add('hidden');
    el.concurrencyStrip.innerHTML = '';
    syncConcurrencyClock();
    return;
  }

  const stripKey = JSON.stringify({
    waiting,
    blockerSessionId: wInfo?.blockerSessionId || '',
    blockerAgentName: wInfo?.blockerAgentName || '',
    blockerSessionTitle: wInfo?.blockerSessionTitle || '',
    queuedAt: Number(wInfo?.queuedAt || 0),
    expanded: Boolean(state.concurrencyExpanded),
    peers: activePeers.map((w) => [w.sessionId, w.agentName, w.sessionTitle || '', w.startedAt]),
  });
  if (stripKey === lastConcurrencyStripKey && !el.concurrencyStrip.classList.contains('hidden')) {
    el.concurrencyStrip.querySelectorAll('[data-since-ts]').forEach((node) => {
      const ts = Number(node.dataset.sinceTs);
      if (Number.isFinite(ts) && ts > 0) {
        node.textContent = formatDurationCompact(Date.now() - ts);
      }
    });
    syncConcurrencyClock();
    return;
  }
  lastConcurrencyStripKey = stripKey;

  const parts = [];
  if (waiting) {
    const blockerLabel = wInfo?.blockerAgentName || '其他讨论室';
    const sinceTs = Number(wInfo?.queuedAt || 0);
    const elapsedHtml = sinceTs > 0
      ? ` · 已等待 <span data-since-ts="${sinceTs}">${formatDurationCompact(Date.now() - sinceTs)}</span>`
      : '';
    const jumpBtn =
      wInfo?.blockerSessionId && wInfo.blockerSessionId !== state.sessionId
        ? `<button type="button" class="btn-util-act" data-conc-jump="${escapeAttr(wInfo.blockerSessionId)}">查看持锁室</button>`
        : '';
    parts.push(`
      <div class="conc-row conc-row-waiting">
        <span class="conc-msg">⏳ 等待 <strong>${escapeAttr(blockerLabel)}</strong>${wInfo?.blockerSessionTitle ? `（${escapeAttr(wInfo.blockerSessionTitle)}）` : ''} 释放写锁${elapsedHtml}</span>
        <div class="conc-actions">
          ${jumpBtn}
          <button type="button" class="btn-util-act" data-conc-cancel-wait="1">取消等待</button>
        </div>
      </div>
    `);
  }

  if (activePeers.length > 0) {
    const distinctRooms = new Map();
    for (const w of activePeers) {
      if (!distinctRooms.has(w.sessionId)) {
        distinctRooms.set(w.sessionId, []);
      }
      distinctRooms.get(w.sessionId).push(w);
    }
    const expanded = Boolean(state.concurrencyExpanded);
    const listHtml = expanded
      ? `<div class="conc-peer-list" role="region" aria-label="同目录并行讨论室">
          ${[...distinctRooms.entries()]
            .map(([sid, writers]) => {
              const title = writers[0]?.sessionTitle || `讨论室 ${sid.slice(-6)}`;
              const agentsLabel = writers.map((w) => w.agentName).join('、');
              const sinceTs = writers[0]?.startedAt || 0;
              return `
                <div class="conc-peer-item">
                  <span class="conc-peer-title">${escapeAttr(title)}</span>
                  <span class="conc-peer-meta">${escapeAttr(agentsLabel)}${sinceTs ? ` · <span data-since-ts="${sinceTs}">${formatDurationCompact(Date.now() - sinceTs)}</span>` : ''}</span>
                  <button type="button" class="btn-util-act" data-conc-jump="${escapeAttr(sid)}">前往</button>
                </div>
              `;
            })
            .join('')}
        </div>`
      : '';
    parts.push(`
      <div class="conc-row conc-row-peers">
        <span class="conc-msg">同目录另有 <strong>${distinctRooms.size}</strong> 室可写</span>
        <div class="conc-actions">
          <button type="button" class="btn-util-act" data-conc-toggle="1" aria-expanded="${expanded ? 'true' : 'false'}">${expanded ? '收起列表 ▴' : '查看并行室 ▾'}</button>
        </div>
      </div>
      ${listHtml}
    `);
  }

  el.concurrencyStrip.innerHTML = parts.join('');
  el.concurrencyStrip.classList.remove('hidden');

  el.concurrencyStrip.querySelector('[data-conc-toggle]')?.addEventListener('click', () => {
    state.concurrencyExpanded = !state.concurrencyExpanded;
    renderConcurrencyStrip();
  });

  el.concurrencyStrip.querySelectorAll('[data-conc-jump]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetSid = btn.getAttribute('data-conc-jump');
      if (!targetSid) return;
      try {
        await apiFetch(`/api/sessions/${encodeURIComponent(targetSid)}/load`, {
          method: 'POST',
          body: JSON.stringify(state.workspaceId ? { workspaceId: state.workspaceId } : {}),
        });
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  el.concurrencyStrip.querySelector('[data-conc-cancel-wait]')?.addEventListener('click', async () => {
    try {
      await apiFetch('/api/stop', { method: 'POST', body: JSON.stringify({}) });
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  syncConcurrencyClock();
}

export function initTimeline(callbacks) {
  hooks = { ...hooks, ...callbacks };

  scrollController.init({
    container: el.timelineScroll,
    pillEl: el.unreadJumpPill,
    hasLater: () => windowEnd < state.messages.length,
    revealMessage,
    revealLatest: () => {
      if (windowEnd < state.messages.length) renderWindow(state.messages.length - WINDOW_SIZE);
    },
    onViewportChange: () => minimap.scheduleViewportUpdate(),
  });

  el.timelineScroll.addEventListener('scroll', () => {
    const box = el.timelineScroll;
    if ((scrollController.programmaticLock && scrollController.programmaticTargetTop === null) || state.searchOnlyMatches || box.scrollHeight <= box.clientHeight) return;
    if (windowStart && box.scrollTop < 48) pageTimeline(-1);
    else if (windowEnd < state.messages.length && box.scrollHeight - box.scrollTop - box.clientHeight < 48) pageTimeline(1);
  }, { passive: true });

  minimap.init({
    railEl: el.minimapRail,
    innerEl: el.minimapRailInner,
    canvas: el.minimapCanvas,
    viewportEl: el.minimapViewport,
    tooltipEl: el.minimapTooltip,
    liveDotsEl: el.minimapLiveDots,
    scrollContainer: el.timelineScroll,
    timelineEl: el.timeline,
    onJumpToElement: (targetEl) => scrollController.scrollToElement(targetEl, { highlight: true }),
    onJumpToLive: () => {
      if (state.liveBayCompact) {
        state.liveBayCompact = false;
        try {
          localStorage.setItem('bs.liveCompact', '0');
        } catch {
          // ignore
        }
        renderLiveBay();
      }
      scrollController.jumpToBottom(true);
    },
  });
}

export function renderHeaderAndConsole() {
  if (!state.config) return;
  el.btnSessionTitle.textContent = state.sessionTitle || '新讨论室';
  if (el.btnCopySessionId) {
    if (state.sessionId) {
      el.btnCopySessionId.textContent = `#${state.sessionId.slice(-6)}`;
      el.btnCopySessionId.title = `点击复制完整 Session ID: ${state.sessionId}`;
      el.btnCopySessionId.classList.remove('hidden');
    } else {
      el.btnCopySessionId.classList.add('hidden');
    }
  }
  updateLineageTopbarBadge();

  const busy = state.isBusy || state.activeTurns.size > 0;
  if (state.executionRootId !== 'primary' && state.executionAvailable === false) {
    el.stateLabel.textContent = '工作树不可用 · 只读历史';
  } else if (state.activeProtocol === 'goal') {
    const r = state.goal?.activeGoal?.round || 1;
    el.stateLabel.textContent = `自主推进 · 第 ${r} 轮`;
  } else if (state.workflowProgress?.steps.some(s => s.status === 'approval')) {
    el.stateLabel.textContent = state.activeTurns.size ? '运行中 · 待审批' : '等待人工审批';
  } else if (state.waitingForWorkspace) {
    const blocker = state.waitingInfo?.blockerAgentName;
    const queuedAt = Number(state.waitingInfo?.queuedAt || 0);
    const elapsed = queuedAt > 0 ? ` · ${formatDurationCompact(Date.now() - queuedAt)}` : '';
    el.stateLabel.textContent = blocker ? `等待 ${blocker} 释放写锁${elapsed}` : '等待工作区写入';
  } else {
    el.stateLabel.textContent = busy
      ? state.activeTurns.size > 1
        ? `并行 ×${state.activeTurns.size}`
        : '思考中'
      : '就绪';
  }

  const tok = state.totalTokens || 0;
  el.tokenLabel.textContent = formatTokenCount(tok);
  if (el.btnTokenBreakdown) {
    el.btnTokenBreakdown.title = `本会话累计 ${tok.toLocaleString()} tokens（点击展开各模型消耗明细）`;
  }
  if (state.tokenPopoverOpen) {
    renderTokenPopover();
  }

  const permMode = state.config.permissionMode || (state.config.allowEdit ? 'edit' : 'read-only');
  const pMeta = PERM_META[permMode] || PERM_META['read-only'];
  el.permTriggerLabel.textContent = pMeta.label;
  el.btnPermTrigger.className = `foot-btn ${pMeta.cls}`.trim();

  const hasBrief = Boolean(state.pinnedBrief && state.pinnedBrief.trim());
  el.briefStrip.classList.toggle('hidden', !hasBrief || state.composerMode !== 'free');
  el.briefStripText.textContent = state.pinnedBrief || '';
  el.btnBriefTrigger.classList.toggle('lit', hasBrief);

  hooks.updatePrimaryButton();
}

// Line drawings use the card's ink color and scale without external assets.
function modeArt(mode) {
  let lines = '';
  if (mode === 'pass') {
    for (let i = 0; i <= 26; i++) {
      const y = 18 * Math.cos(i * Math.PI / 13);
      lines += `<ellipse cx="${17 + i * 3}" cy="${37 + y}" rx="13" ry="16"/>`;
    }
  } else if (mode === 'rt') {
    for (let i = 0; i < 36; i++) {
      lines += `<ellipse cx="78" cy="37" rx="14" ry="25" transform="rotate(${i * 10} 56 37)"/>`;
    }
  } else {
    for (let i = 0; i < 14; i++) {
      lines += `<path d="M56 3 98 21 56 39 14 21Z" transform="translate(0 ${i * 2.45})"/>`;
    }
  }
  return `<svg class="mode-art" aria-hidden="true" viewBox="0 0 112 74">${lines}</svg>`;
}

export function renderEmptyState() {
  const enabled = getRoomAgents();
  if (enabled.length === 0) {
    const agents = state.config?.agents || [];
    const needsSetup = !agents.some((agent) => agent.enabled);
    el.timeline.innerHTML = `
      <div class="empty-brief">
        <h1 class="brief-title">当前讨论室暂无智能体</h1>
        <p class="brief-desc">${needsSetup ? '添加一个本地 CLI 智能体即可开始讨论。' : '从全局智能体库勾选至少 1 位成员即可开始讨论'}</p>
        <div class="starter-grid">
          ${needsSetup ? `<button type="button" class="starter-card" data-starter="connect">
            ${modeArt('rt')}
            <span class="starter-label">添加智能体</span>
            <span class="starter-sample">选择本机已安装的命令行工具</span>
          </button>` : ''}
          ${agents.length ? `<button type="button" class="starter-card" data-starter="pick-members">
            ${modeArt('pass')}
            <span class="starter-label">选择讨论成员</span>
            <span class="starter-sample">勾选已配置的智能体</span>
          </button>` : ''}
        </div>
      </div>
    `;
    el.timeline.querySelector('[data-starter="connect"]')?.addEventListener('click', () => {
      void hooks.openNodeStudio();
    });
    el.timeline.querySelector('[data-starter="pick-members"]')?.addEventListener('click', () => {
      hooks.openMembersPopover();
    });
    return;
  }

  const firstHandle = enabled[0] ? resolveAgentHandle(enabled[0].id) : '@all';
  const secondHandle = enabled[1] ? resolveAgentHandle(enabled[1].id) : '';
  const passTemplate = secondHandle
    ? `${firstHandle} 请分析本项目的核心瓶颈，并在行首 ${secondHandle} 请队友挑刺补充`
    : `${firstHandle} 请分析本项目的核心瓶颈并给出建议`;

  el.timeline.innerHTML = `
    <div class="empty-brief">
      <h1 class="brief-title">今天想讨论什么？</h1>
      <p class="brief-desc">直接输入一个想法，或选择一种讨论方式</p>
      <div class="starter-grid">
        <button type="button" class="starter-card" data-starter="pass">
          ${modeArt('pass')}
          <span class="starter-label">${secondHandle ? '接力讨论' : '自由讨论'}</span>
          <span class="starter-sample">${secondHandle ? '一位提案，另一位补充或反驳' : '从一个问题开始，深入分析'}</span>
        </button>
        <button type="button" class="starter-card" data-starter="rt">
          ${modeArt('rt')}
          <span class="starter-label">圆桌脑暴</span>
          <span class="starter-sample">${secondHandle ? '独立思考，交叉质询，汇总观点' : '需至少 2 位成员，可随时编辑加入'}</span>
        </button>
        <button type="button" class="starter-card" data-starter="vote">
          ${modeArt('vote')}
          <span class="starter-label">独立投票</span>
          <span class="starter-sample">各自论证选项，自动统计票数</span>
        </button>
      </div>
    </div>
  `;

  el.timeline.querySelector('[data-starter="pass"]')?.addEventListener('click', () => {
    hooks.setComposerMode('free');
    if (!el.msgInput.value.trim()) {
      el.msgInput.value = passTemplate;
      hooks.insertIntoComposer('', { focus: true });
    } else {
      hooks.insertIntoComposer(firstHandle, { focus: true });
    }
  });
  el.timeline.querySelector('[data-starter="rt"]')?.addEventListener('click', () => hooks.setComposerMode('roundtable'));
  el.timeline.querySelector('[data-starter="vote"]')?.addEventListener('click', () => hooks.setComposerMode('vote'));
}

export async function triggerCheckpointRollback(turnId) {
  const scope = scopeKey();
  const epoch = state.epoch;
  const message = state.messages.find(m => m.meta?.workspaceChanges &&
    (m.meta.turnId === turnId || m.meta.workspaceChanges.checkpointId === turnId));
  const changes = message?.meta.workspaceChanges;
  const files = [
    ...(changes?.added || []).map(path => '删除新增文件  ' + path),
    ...(changes?.modified || []).map(path => '还原修改  ' + path),
    ...(changes?.deleted || []).map(path => '恢复已删文件  ' + path),
  ];
  const details = [
    state.sessionTitle + ' · 回合 ' + turnId,
    state.worktree?.branch || state.cwd,
    '将改写磁盘文件。回滚前会自动创建保护快照。',
    ...files,
  ];
  if (!files.length || files.length < changes?.changedFiles) details.push('文件清单不完整，请先核对本回合差异。');
  if (!await confirmImpact('回滚此回合的改动？', details.join('\n'), '执行回滚')) return;
  try {
    await apiFetch(`/api/checkpoints/${encodeURIComponent(turnId)}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ force: false }),
    });
  } catch (err) {
    const isFileConflict =
      err.data?.code === 'CHECKPOINT_CONFLICT' ||
      (Array.isArray(err.data?.conflicts) && err.data.conflicts.length > 0);
    if (isFileConflict) {
      if (scope !== scopeKey() || epoch !== state.epoch) return;
      const conflicts = (err.data?.conflicts || []).join('\n');
      if (await confirmImpact('强制覆盖当前磁盘改动？', [turnId, err.message, conflicts].join('\n'), '强制回滚')) {
        try {
          await apiFetch(`/api/checkpoints/${encodeURIComponent(turnId)}/rollback`, {
            method: 'POST',
            body: JSON.stringify({ force: true }),
          });
        } catch (err2) {
          toast(err2.message, 'error');
        }
      }
    } else {
      toast(err.message, 'error');
    }
  }
}

function renderDiffPanelHtml(report) {
  const files = report?.files || [];
  if (files.length === 0) {
    return '<div class="diff-empty">无文本文件差异可展示。</div>';
  }
  return files
    .map((f) => {
      const linesHtml = String(f.patch || '')
        .split('\n')
        .map((line) => {
          const cls = line.startsWith('+') && !line.startsWith('+++')
            ? 'diff-line-add'
            : line.startsWith('-') && !line.startsWith('---')
              ? 'diff-line-del'
              : line.startsWith('@@')
                ? 'diff-line-hunk'
                : 'diff-line-ctx';
          return `<div class="${cls}">${escapeAttr(line)}</div>`;
        })
        .join('');
      return `
        <div class="diff-file">
          <div class="diff-file-head">
            <span>${escapeAttr(f.path)} <em class="diff-kind">[${escapeAttr(f.kind)}]</em></span>
            <span class="diff-counts">+${Number(f.insertions || 0)} / -${Number(f.deletions || 0)}</span>
          </div>
          <div class="diff-pre">${linesHtml}</div>
        </div>
      `;
    })
    .join('');
}

function buildVerifyCardElement(msg) {
  const report = msg.meta?.verification || {};
  const card = document.createElement('div');
  const hadConcurrent = Boolean(report.hadConcurrentWriters);
  card.className = `verify-card ${report.ok ? 'verify-ok' : 'verify-fail'}${report.stale ? ' verify-stale' : ''}${hadConcurrent ? ' verify-concurrent' : ''}`;
  card.dataset.msgSeq = String(msg.seq);
  card.dataset.msgId = msg.id;
  card.dataset.senderId = 'system';

  const statusTag = report.timedOut ? 'TIMEOUT' : report.ok ? (hadConcurrent ? 'PASS (并发)' : 'PASS') : 'FAIL';
  const durationLabel = typeof report.durationMs === 'number' ? `${(report.durationMs / 1000).toFixed(2)}s` : '';
  const exitLabel = report.exitCode === null || report.exitCode === undefined ? '' : `exit ${report.exitCode}`;
  const metaParts = [durationLabel, exitLabel, `#${String(msg.seq).padStart(3, '0')}`].filter(Boolean).join(' · ');

  let fixTargetMsg = null;
  if (!report.ok) {
    const idx = (state.messages || []).findIndex((m) => m.seq === msg.seq);
    const searchEnd = idx >= 0 ? idx : (state.messages || []).length;
    for (let i = searchEnd - 1; i >= 0; i -= 1) {
      const candidate = state.messages[i];
      if (candidate?.role === 'agent') {
        fixTargetMsg = candidate;
        break;
      }
    }
  }
  const fixTargetAttr = fixTargetMsg?.meta?.workspaceChanges?.attribution;
  const fixTargetUnattributable = fixTargetAttr === 'shared' || fixTargetAttr === 'unknown';
  const canRollback =
    !report.ok &&
    !fixTargetUnattributable &&
    fixTargetMsg?.meta?.turnId &&
    Number(fixTargetMsg?.meta?.workspaceChanges?.changedFiles || 0) > 0;

  const fixAgent = fixTargetMsg
    ? (state.config?.agents || []).find((a) => a.id === fixTargetMsg.senderId) || null
    : null;
  const fixHandle = fixAgent?.aliases?.[0] || (fixAgent ? `@${fixAgent.id}` : '');
  const fixBtnHtml =
    !report.ok && fixAgent
      ? `<button type="button" class="btn-util-act verify-fix-btn">让 ${escapeAttr(fixAgent.name)} 修复报错</button>`
      : '';
  const rollbackBtnHtml = canRollback
    ? `<button type="button" class="btn-util-act verify-rollback-btn" title="回滚该回合的工作区改动">↩ 回滚刚才修改</button>`
    : '';

  const excerptText = report.outputExcerpt || '';
  const detailsOpen = !report.ok && excerptText ? 'open' : '';

  card.innerHTML = `
    <div class="verify-head">
      <div class="verify-head-left">
        <span class="verify-status-pill">${statusTag}</span>
        <span class="verify-title">${escapeAttr(report.name || '客观验证')}</span>
        <code class="verify-cmd">${escapeAttr(report.command || '')}</code>
        ${hadConcurrent ? '<span class="verify-concurrent-badge" title="验证期间工作目录存在其他并行可写任务，结果仅供参考">验证时目录有并行任务</span>' : ''}
        <span class="verify-stale-badge ${report.stale ? '' : 'hidden'}" data-verify-stale="1" title="${escapeAttr(report.staleReason || '后续发生了工作区改动')}">STALE · 已过期</span>
      </div>
      <div class="verify-meta">${escapeAttr(metaParts)}</div>
    </div>
    <div class="verify-summary">${escapeAttr(report.summary || '')}</div>
    ${renderEvidence(report.evidence)}
    ${
      excerptText
        ? `<details class="verify-details" ${detailsOpen}>
            <summary>查看验证输出日志（${excerptText.length} chars）</summary>
            <pre class="verify-output">${escapeAttr(excerptText)}</pre>
          </details>`
        : ''
    }
    <div class="verify-actions">
      <button type="button" class="btn-util-act verify-rerun-btn">重新验证</button>
      ${fixBtnHtml}
      ${rollbackBtnHtml}
    </div>
  `;

  card.querySelector('.verify-rerun-btn')?.addEventListener('click', async () => {
    try {
      await apiFetch('/api/verify', {
        method: 'POST',
        body: JSON.stringify({ verifierId: report.verifierId }),
      });
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  if (fixAgent) {
    card.querySelector('.verify-fix-btn')?.addEventListener('click', async () => {
      if (!isAgentInRoom(fixAgent.id)) {
        const added = await hooks.ensureAgentInRoom(fixAgent.id);
        if (!added) return;
      }
      const tail = (excerptText || report.summary || '').slice(-260).replace(/\s+/g, ' ').trim();
      if (!hooks.setComposerQuote({
        seq: msg.seq,
        senderId: 'system',
        senderName: `Verifier (${report.name})`,
        color: '#aa4746',
        excerpt: tail || report.summary || '验证失败',
      })) return;
      hooks.insertIntoComposer(`${fixHandle} 请根据以上客观验证失败信息定位原因并修复：`);
    });
  }

  if (canRollback) {
    card.querySelector('.verify-rollback-btn')?.addEventListener('click', () => {
      void triggerCheckpointRollback(fixTargetMsg.meta.turnId);
    });
  }

  return card;
}

export function markVerifyCardsStale(messageIds, reason) {
  const idSet = new Set(messageIds || []);
  el.timeline.querySelectorAll('.verify-card[data-msg-id]').forEach((card) => {
    if (!idSet.has(card.dataset.msgId)) return;
    card.classList.add('verify-stale');
    const badge = card.querySelector('[data-verify-stale]');
    if (badge) {
      badge.classList.remove('hidden');
      if (reason) badge.title = reason;
    }
  });
}

function getMilestonePhaseBanner(phase) {
  if (!phase) return null;
  if (phase === 'roundtable:topic') return '圆桌脑暴开始 · 三阶段协同';
  if (phase.startsWith('阶段1·')) return '阶段 1/3：独立盲发思考（互不可见，防锚定）';
  if (phase.startsWith('阶段2·')) return `阶段 2/3：${phase.replace(/^阶段2·/, '')}`;
  if (phase.startsWith('阶段3·')) return `阶段 3/3：${phase.replace(/^阶段3·/, '')}`;
  if (phase === 'vote:call') return '独立投票表决 · 并行论证';
  return null;
}

function buildVoteCardElement(result, msgSeq = null) {
  const card = document.createElement('div');
  card.className = 'vote-card';
  if (msgSeq != null) {
    card.dataset.msgSeq = String(msgSeq);
    card.dataset.senderId = 'system';
  }
  const validTotal = Object.values(result.tally || {}).reduce((a, b) => a + b, 0);
  const denom = validTotal || 1;
  const totalParticipants = result.totalParticipants;
  const failedVoters = result.failedVoters || [];
  const invalidVoters = result.invalidVoters || [];
  const sorted = [...(result.options || [])].sort((a, b) => (result.tally?.[b] || 0) - (result.tally?.[a] || 0));
  const rowsHtml = sorted
    .map((opt) => {
      const count = result.tally?.[opt] || 0;
      const pct = validTotal > 0 ? Math.round((count / denom) * 100) : 0;
      const overallPct = totalParticipants > 0 ? Math.round((count / totalParticipants) * 100) : null;
      const voters = Object.entries(result.votes || {})
        .filter(([, v]) => v.option === opt)
        .map(([name]) => name);
      const pctLabel =
        overallPct !== null && failedVoters.length + invalidVoters.length > 0
          ? `${count} 票 (有效 ${pct}% · 全体 ${overallPct}%)`
          : `${count} 票 (${pct}%)`;
      return `
        <div class="vote-row">
          <div class="vote-row-top"><span>${escapeAttr(opt)}</span><span>${pctLabel}</span></div>
          <div class="vote-track"><div class="vote-fill" style="width:${pct}%"></div></div>
          <div class="vote-voters">${voters.length ? `投票者：${escapeAttr(voters.join(', '))}` : '暂无票'}</div>
        </div>
      `;
    })
    .join('');

  const metaParts = [];
  if (totalParticipants !== undefined) {
    metaParts.push(`参与 ${totalParticipants} · 有效投票 ${validTotal} · 失败 ${failedVoters.length}`);
  } else {
    metaParts.push(`有效投票 ${validTotal}`);
  }
  if (invalidVoters.length > 0) {
    metaParts.push(`未解析: ${invalidVoters.join(', ')}`);
  }
  if (failedVoters.length > 0) {
    metaParts.push(`缺席: ${failedVoters.map((f) => f.displayName || f.agentName).join(', ')}`);
  }
  const metaHtml = metaParts.length > 0 ? `<div class="vote-voters">${escapeAttr(metaParts.join(' | '))}</div>` : '';

  card.innerHTML = `<div class="vote-title">BALLOT TALLY // ${escapeAttr(result.question)}</div>${rowsHtml}${metaHtml}`;
  return card;
}

function appendMessageCard(msg, scroll = true, retained) {
  if (state.renderedMessageIds.has(msg.id)) return;
  state.renderedMessageIds.add(msg.id);

  const brief = el.timeline.querySelector('.empty-brief');
  if (brief) brief.remove();

  // Derive deterministic phase separators from persisted msg.phase
  const bannerLabel = getMilestonePhaseBanner(msg.phase);
  if (bannerLabel && msg.phase !== state.lastRenderedPhase) {
    // Replace any trailing ephemeral live phase banner so we don't duplicate
    const lastChild = el.timeline.lastElementChild;
    if (lastChild?.classList.contains('phase-banner') && lastChild.dataset.livePhase === '1') {
      lastChild.remove();
    }
    const banner = document.createElement('div');
    banner.className = 'phase-banner';
    banner.dataset.phaseKey = msg.phase;
    banner.textContent = `▸ ${bannerLabel}`;
    el.timeline.appendChild(banner);
    state.lastRenderedPhase = msg.phase;
  } else if (msg.phase && msg.phase !== 'roundtable:aside') {
    state.lastRenderedPhase = msg.phase;
  }

  if (retained) {
    el.timeline.appendChild(retained);
    return;
  }

  // Unified Vote Result rendering (eliminates live double-card & preserves chart after reload)
  if (msg.phase === 'vote:result' && msg.meta?.voteResult) {
    const voteCard = buildVoteCardElement(msg.meta.voteResult, msg.seq);
    el.timeline.appendChild(voteCard);
    if (scroll) {
      scrollController.onContentAppended({ isMessage: true, senderId: 'system' });
    }
    return;
  }

  if (msg.phase === 'verify:report' && msg.meta?.verification) {
    const verifyCard = buildVerifyCardElement(msg);
    renderMessageImages(verifyCard, msg);
    el.timeline.appendChild(verifyCard);
    if (scroll) {
      scrollController.onContentAppended({ isMessage: true, senderId: 'system' });
    }
    return;
  }

  const card = document.createElement('article');
  card.dataset.msgSeq = String(msg.seq);
  card.dataset.msgId = msg.id;
  card.dataset.senderId = msg.senderId || '';
  const isAsideMsg = msg.phase === 'roundtable:aside' || Boolean(msg.meta?.aside);
  const turnStatus = msg.meta?.status;
  const statusCls = turnStatus === 'failed' ? ' status-failed' : turnStatus === 'canceled' ? ' status-canceled' : '';
  const asideCls = isAsideMsg ? ' is-aside' : '';
  const phaseCardCls =
    msg.phase === 'session:compaction'
      ? ' msg-card-compaction'
      : msg.phase === 'checkpoint:rollback'
        ? ' msg-card-rollback'
        : '';
  card.className = `msg-card role-${msg.role}${statusCls}${asideCls}${phaseCardCls}`;

  const visual = resolveAgentVisual(msg.senderId, {
    senderName: msg.senderName,
  });
  card.style.setProperty('--node-color', visual.color);

  const seqText = `#${String(msg.seq).padStart(3, '0')}`;
  const modelBadge = msg.meta?.model ? `<span class="msg-badge">${escapeAttr(msg.meta.model)}</span>` : '';
  const statusBadge =
    turnStatus === 'failed'
      ? '<span class="msg-badge badge-fail">FAILED</span>'
      : turnStatus === 'canceled'
        ? '<span class="msg-badge badge-cancel">CANCELED</span>'
        : '';
  const workflowLabel = msg.phase === 'workflow:call' ? '启动 · ' + msg.meta?.workflowName
    : msg.phase === 'workflow:approval' ? '人工审批'
    : msg.phase === 'workflow:decision' ? '审批结果'
    : msg.phase === 'workflow:round' ? '轮次评价'
    : msg.phase === 'workflow:end' ? '结束 · ' + msg.meta?.workflowName
    : msg.phase === 'goal:start' ? '自主推进 · 启动'
    : msg.phase === 'goal:resume' ? '自主推进 · 续跑'
    : msg.phase === 'goal:paused' ? '自主推进 · 暂停'
    : msg.phase === 'goal:end' ? '自主推进 · 结束'
    : msg.phase === 'goal:supervisor' ? '监督者插话'
    : msg.phase === 'goal:receipt' ? '外部回执'
    : msg.phase === 'goal:experiment' ? '实验晋级'
    : msg.phase?.startsWith('goal:round-') ? `自主推进 · 第 ${msg.meta?.goalRound || ''} 轮规划`
    : msg.phase === 'goal:pre-mortem' ? '实验前审'
    : msg.phase === 'goal:lead-repair' ? '自主推进 · 补正指令'
    : msg.phase?.startsWith('goal:task-') ? `自主任务 · ${msg.meta?.goalTaskId || ''}` : '';
  const hiddenSeqs = msg.meta?.independentReanswer && Array.isArray(msg.meta.blindToSeqs)
    ? msg.meta.blindToSeqs.filter(Number.isSafeInteger).map(seq => '#' + String(seq).padStart(3, '0')) : [];
  const phaseBadge = hiddenSeqs.length
    ? `<span class="msg-badge" title="未见 ${hiddenSeqs.join('、')}">独立再答 · 未见 ${hiddenSeqs[0]}${hiddenSeqs.length > 1 ? ' 等' : ''}</span>`
    : isAsideMsg
    ? '<span class="msg-badge badge-aside">旁路协作</span>'
    : msg.phase
      ? `<span class="msg-badge">${escapeAttr(workflowLabel || msg.phase)}</span>`
      : '';
  const inboxDelivery = msg.meta?.delivery === 'inbox' || msg.meta?.delivery === 'mixed';
  const inboxBadgeHtml = inboxDelivery
    ? `<span class="msg-badge badge-inbox-pending" data-inbox-badge="1">已投递步间信箱</span>`
    : '';
  const targetBadge =
    msg.targets && msg.targets.length > 0
      ? `<span class="msg-badge" data-target-badge="1">→ ${msg.targets.map((t) => escapeAttr(resolveAgentHandle(t))).join(' ')}</span>`
      : '';
  const wsChanges = msg.meta?.workspaceChanges;
  const checkpointTurnId = msg.meta?.turnId || wsChanges?.checkpointId;
  const isUnattributable = Boolean(wsChanges && (wsChanges.attribution === 'shared' || wsChanges.attribution === 'unknown'));
  const hasWorkspaceDelta = Boolean(wsChanges && Number(wsChanges.changedFiles || 0) > 0 && checkpointTurnId && !isUnattributable);
  const deltaCardHtml = hasWorkspaceDelta
    ? `<div class="turn-delta-group"><button type="button" class="turn-delta-card" data-hover="diff" data-turn-delta="1" title="查看本轮文件改动快照（新增 ${wsChanges.added?.length || 0} / 修改 ${wsChanges.modified?.length || 0} / 删除 ${wsChanges.deleted?.length || 0}）">
        <svg class="icon" aria-hidden="true"><use href="#i-doc"/></svg>
        <strong>本轮改动 · ${wsChanges.changedFiles} 个文件${wsChanges.estimated ? '（行数估算）' : ''}</strong>
        <span class="turn-delta-counts"><span class="git-add">+${wsChanges.insertions || 0}</span><span class="git-del">−${wsChanges.deletions || 0}</span></span>
        <span class="turn-delta-go">查看差异 ›</span>
      </button>
      <button type="button" class="hover-act" data-hover="rollback" title="查看回滚影响并确认">回滚…</button></div>`
    : isUnattributable
      ? `<div class="turn-delta-unattributable" data-turn-unattributable="1">
          <span class="turn-delta-unattr-text">${escapeAttr(
            wsChanges.attribution === 'shared'
              ? '执行期间有其他讨论室可写，无法单独回滚'
              : '回合未正常收尾，改动归属未确认，无法单独回滚',
          )}</span>
          <button type="button" class="btn-util-act" data-open-workspace-git="1">查看工作区变更</button>
        </div>`
      : '';

  const durationMs = msg.meta?.durationMs;
  const usage = msg.meta?.usage;
  const diag = msg.meta?.diagnostics;
  const telemParts = [];
  if (diag?.timing?.firstActivityMs != null) {
    telemParts.push(`首次活动 ${(diag.timing.firstActivityMs / 1000).toFixed(1)}s`);
  } else if (typeof diag?.ttftMs === 'number') telemParts.push(`TTFT ${(diag.ttftMs / 1000).toFixed(2)}s`);
  if (typeof durationMs === 'number') telemParts.push(`耗时 ${(durationMs / 1000).toFixed(1)}s`);
  if (usage?.totalTokens) {
    telemParts.push(
      usage.totalTokens >= 1000 ? `${(usage.totalTokens / 1000).toFixed(1)}k tok` : `${usage.totalTokens} tok`,
    );
  }
  const summary = diag?.promptSummary;
  const sample = summary?.windowSample;
  const details = [];
  if (summary) {
    const { usedTokens: used, windowTokens: limit } = sample || {};
    if (Number.isSafeInteger(used) && Number.isSafeInteger(limit) && used > 0 && used <= limit) {
      const percent = Math.floor(100 * used / limit);
      details.push(`本轮末次请求占用 ${used} / ${limit} tokens`);
      if (percent >= 75) telemParts.push(`窗口 ${percent}%`);
      if (summary.autoHandoffEligible) details.push('下次普通发言时将复核窗口占用，按需自动交接');
      else if (percent >= 85 && msg.meta.sessionSlot === 'primary') details.push('可用 /handoff @成员 本轮任务 进行单成员交接');
    } else if (summary.contextMode !== 'structured-http') {
      details.push('原生窗口占用未知');
    }
    if (summary.handoff) telemParts.push(summary.handoff === 'manual' ? '手动交接' : '自动交接');
    if (summary.memoryHits?.length) {
      telemParts.push('记忆 ' + summary.memoryHits.length + ' 条');
      details.push('本轮注入记忆 ' + summary.memoryHits.map(hit =>
        hit.id.slice(0, 8) + ' v' + hit.revision + ' · ' + hit.match).join('，'));
    }
    if (Number.isSafeInteger(summary.recalledMessages) && summary.recalledMessages > 0) {
      details.push(`本轮补读 ${summary.recalledMessages} 条历史记录`);
    }
    details.push(`本轮省略 ${summary.droppedMessages} 条，截断 ${summary.truncatedMessages} 条`);
  }
  const telemetry = escapeAttr([...telemParts, ...details].join(' · '));
  const time = formatTime(msg.timestamp);
  const timeHtml = telemetry
    ? `<button type="button" class="msg-time" title="${telemetry}" aria-label="${time}，查看本轮详情" aria-expanded="false">${time}</button>`
    : `<span class="msg-time">${time}</span>`;

  const isLongCard =
    msg.role !== 'user' && (msg.content.length > 480 || msg.content.split('\n').length > 14);
  const collapseBtnHtml = isLongCard
    ? `<button type="button" class="msg-collapse-btn" title="折叠或展开长回复">▾ 收起</button>`
    : '';

  const quoteData = msg.meta?.quote;
  const quoteHtml =
    quoteData && quoteData.excerpt
      ? `<div class="msg-quote-block"><span class="msg-quote-ref">↩ 引用${quoteData.senderName ? ` ${escapeAttr(quoteData.senderName)}` : ''}${quoteData.seq != null ? ` #${String(quoteData.seq).padStart(3, '0')}` : ''}${quoteData.kind === 'selection' ? ' · 用户摘录' : quoteData.kind === 'receipt' ? ' · 跨室回执' : ''}${quoteData.truncated ? ' · 已按预算截断' : ''}</span><span class="msg-quote-text">「${escapeAttr(quoteData.excerpt.slice(0, 300))}」</span></div>`
      : '';

  const branchRefHtml = (msg.meta?.branchRefs ?? [msg.meta?.branchRef]).map(branchRefData =>
    branchRefData && branchRefData.sourceSessionId && branchRefData.snapshot
      ? (() => {
          const fromTag = `#${String(branchRefData.fromSeq).padStart(3, '0')}`;
          const toTag = `#${String(branchRefData.toSeq).padStart(3, '0')}`;
          const rangeText = branchRefData.fromSeq === branchRefData.toSeq ? fromTag : `${fromTag}~${toTag}`;
          const lcaTag = `#${String(branchRefData.lcaSeq).padStart(3, '0')}`;
          const countText = `${branchRefData.includedCount ?? branchRefData.messageCount}/${branchRefData.messageCount} 条`;
          const truncText = branchRefData.truncated ? ' · 按预算截断' : '';
          return `<details class="msg-branch-ref-block">
            <summary class="msg-branch-ref-head">
              <span class="msg-branch-ref-tag">⎇ 跨分支参考 · ${escapeAttr(branchRefData.sourceTitle || branchRefData.sourceSessionId)}</span>
              <span class="msg-branch-ref-meta">分叉点 ${lcaTag} 后 ${rangeText}（${countText}${truncText}）</span>
              <button type="button" class="msg-branch-ref-map-btn" data-open-lineage="${escapeAttr(branchRefData.sourceSessionId)}">地图中查看</button>
            </summary>
            <pre class="msg-branch-ref-snapshot">${escapeAttr(branchRefData.snapshot)}</pre>
          </details>`;
        })()
      : '').join('');

  const proc = msg.meta?.process;
  let processHtml = '';
  if (proc && (proc.thinking || proc.thinkingTokens || (proc.steps && proc.steps.length > 0))) {
    const kindLabel =
      proc.thinkingChannel === 'reasoning_summary'
        ? 'REASONING SUMMARY'
        : proc.thinking
          ? 'THINKING'
          : 'ACTIVITY';
    const summaryBits = [];
    if (proc.thinking) summaryBits.push(`${proc.thinking.length} 字`);
    if (proc.thinkingTokens) summaryBits.push(`${proc.thinkingTokens} thinking tok`);
    if (proc.steps && proc.steps.length > 0) {
      const names = [...new Set(proc.steps.map((s) => s.name))].slice(0, 4).join(', ');
      summaryBits.push(`${proc.steps.length} 次工具调用 (${names})`);
    }
    const stepsHtml =
      proc.steps && proc.steps.length > 0
        ? `<div class="process-steps">${proc.steps
            .map((s) => {
              const safeName = escapeAttr(s.name);
              const safeArg = s.summary ? `<span class="process-step-arg">${escapeAttr(s.summary)}</span>` : '';
              return `<span class="process-step-chip"><span class="process-step-name">${safeName}</span>${safeArg}</span>`;
            })
            .join('')}</div>`
        : '';
    const thinkingHtml = proc.thinking
      ? `<div class="process-thinking"><div class="md-body">${renderMarkdown(proc.thinking)}</div></div>`
      : '';

    processHtml = `
      <div class="process-block">
        <button type="button" class="process-head">
          <span class="process-head-left">
            <span class="process-arrow">▸</span>
            <span class="process-kind">${kindLabel}</span>
            <span class="process-summary">${escapeAttr(summaryBits.join(' · '))}</span>
          </span>
          <span class="process-summary">点击展开</span>
        </button>
        <div class="process-body">${stepsHtml}${thinkingHtml}</div>
      </div>
    `;
  }

  const isIncompleteTurn = turnStatus === 'failed' || turnStatus === 'canceled';
  const senderExistsGlobally = (state.config?.agents || []).some((a) => a.id === msg.senderId);
  const canQuote = (msg.role === 'agent' || msg.role === 'user') && !isIncompleteTurn;
  const passLabel = !canQuote ? '拖动或点击选择信箱转发' :
    msg.role === 'user' ? '拖到其他讨论室引用，点击选择引用或信箱转发' : '拖到输入框或其他讨论室引用，点击选择更多操作';
  const forkBtnHtml = `<button type="button" class="hover-act" data-hover="fork" title="从本条消息处分叉创建新会话">⑂ 分叉</button>`;
  const hoverBarHtml =
    msg.role === 'agent'
      ? `
        <div class="msg-hover-bar">
          <button type="button" class="hover-act" data-hover="copy">复制</button>
          ${isIncompleteTurn && senderExistsGlobally ? '<button type="button" class="hover-act hover-act-retry" data-hover="retry">继续 / 重试</button>' : ''}
          ${canQuote && state.forkedFrom && msg.seq > state.forkedFrom.seq ? '<button type="button" class="hover-act" data-hover="return">回传结论</button>' : ''}
          ${forkBtnHtml}
        </div>
      `
      : msg.role === 'user'
        ? `<div class="msg-hover-bar">${forkBtnHtml}</div>`
        : '';

  card.innerHTML = `
    <div class="msg-head">
      <div class="msg-head-left">
        ${msg.role === 'agent' || msg.role === 'user' ? `<button type="button" class="pass-handle" aria-label="${passLabel}" title="${passLabel}">⠿</button>` : ''}
        <span class="msg-seq">${seqText}</span>
        <span class="msg-sender">${escapeAttr(visual.name)}</span>
        ${modelBadge}
        ${statusBadge}
        ${phaseBadge}
        ${targetBadge}
        ${inboxBadgeHtml}
      </div>
      <div class="msg-head-right">
        ${hoverBarHtml}
        ${timeHtml}
        ${collapseBtnHtml}
      </div>
    </div>
    ${telemetry ? `<div class="msg-telemetry" hidden>${telemetry}</div>` : ''}
    ${quoteHtml}
    ${branchRefHtml}
    ${processHtml}
    <div class="md-body">${msg.meta?.evaluation && msg.meta?.runId && turnStatus !== 'failed' && turnStatus !== 'canceled'
      ? '<details><summary>查看评审原文</summary><pre>' + escapeAttr(msg.content) + '</pre></details>'
      : renderMarkdown(
          msg.role === 'agent'
            ? msg.content.replace(/(?:\r?\n)+(?: {0,3}(?:`{3,}|~{3,})[ \t]*(?:json|xml)?[ \t]*\r?\n)? {0,3}<commit-notes>[\s\S]{0,16384}?<\/commit-notes>(?:\r?\n {0,3}(?:`{3,}|~{3,})[ \t]*)?\s*$/i, '')
            : msg.content,
          { files: msg.role === 'agent' },
        )}</div>
    ${deltaCardHtml}
    ${isLongCard ? '<button type="button" class="msg-expand-footer hidden">展开完整内容 ▾</button>' : ''}
  `;

  card.querySelector('button.msg-time')?.addEventListener('click', (event) => {
    const info = card.querySelector('.msg-telemetry');
    info.hidden = !info.hidden;
    event.currentTarget.setAttribute('aria-expanded', String(!info.hidden));
  });

  if (['workflow:call', 'workflow:end', 'workflow:approval'].includes(msg.phase) && msg.meta?.runId) {
    const button = document.createElement('button');
    button.className = 'wf-view-run';
    button.type = 'button';
    button.textContent = msg.phase === 'workflow:approval' ? '查看审批' : '查看运行图';
    button.addEventListener('click', () => hooks.openWorkflowRun(msg.meta.runId, msg.meta.approvalNode));
    card.append(button);
  }
  if (Array.isArray(msg.meta?.goalOpsSummary) && msg.meta.goalOpsSummary.length > 0) {
    const chips = document.createElement('div');
    chips.className = 'goal-ops-chips';
    chips.innerHTML = msg.meta.goalOpsSummary
      .map((line) => `<span class="goal-ops-chip">${escapeAttr(line)}</span>`)
      .join('');
    card.append(chips);
  }
  if (msg.meta?.goalProposal) {
    renderGoalProposalCard(card, msg);
  }
  renderMessageImages(card, msg);
  if (msg.role !== 'system') renderReceipts(card);
  if (msg.role === 'agent') registerFileReferences(card, msg.id);
  const collapseBtn = card.querySelector('.msg-collapse-btn');
  const expandFooter = card.querySelector('.msg-expand-footer');
  const toggleCollapse = () => {
    scrollController.preserveAnchor(() => {
      const collapsed = card.classList.toggle('msg-collapsed');
      if (collapseBtn) collapseBtn.textContent = collapsed ? '▸ 展开' : '▾ 收起';
      if (expandFooter) expandFooter.classList.toggle('hidden', !collapsed);
    });
    minimap.scheduleRefresh();
  };
  collapseBtn?.addEventListener('click', toggleCollapse);
  expandFooter?.addEventListener('click', toggleCollapse);

  const procHead = card.querySelector('.process-head');
  if (procHead) {
    procHead.addEventListener('click', () => {
      const block = procHead.closest('.process-block');
      if (!block) return;
      scrollController.preserveAnchor(() => {
        const isOpen = block.classList.toggle('open');
        const hint = procHead.querySelectorAll('.process-summary')[1];
        if (hint) hint.textContent = isOpen ? '收起' : '点击展开';
      });
      minimap.scheduleRefresh();
    });
  }

  card.querySelector('[data-open-lineage]')?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const sid = e.currentTarget.dataset.openLineage;
    openLineageMap({ focusSessionId: sid });
  });

  card.querySelector('[data-hover="fork"]')?.addEventListener('click', async () => {
    if (!state.sessionId) return;
    if (state.executionRootId && state.executionRootId !== 'primary' && state.worktreesEnabled) {
      void openForkFromWorktreeDialog(msg.seq);
      return;
    }
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(state.sessionId)}/fork`, {
        method: 'POST',
        body: JSON.stringify({ upToSeq: msg.seq, switchTo: true }),
      });
      toast(`已从 #${String(msg.seq).padStart(3, '0')} 分叉并切换至新分支`);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  const hoverBar = card.querySelector('.msg-hover-bar');
  if (hoverBar) registerMessageTools(card, msg, canQuote ? visual : null);
  if (msg.role === 'agent') {
    hoverBar.querySelector('[data-hover="return"]')?.addEventListener('click', () => {
      const parent = state.forkedFrom;
      if (!parent || !state.sessions.some(s => s.id === parent.sessionId && s.worktreeAvailable !== false)) {
        return toast('原讨论室已不可用');
      }
      openMail({ branchReturn: true, original: msg, to: parent.sessionId,
        text: '分叉点 #' + parent.seq + ' · 结论来源 #' + msg.seq + '\n\n验证结果\n' + msg.content +
          '\n\n修正的假设\n\n待确认的问题\n' });
    });

    const copyBtn = hoverBar?.querySelector('[data-hover="copy"]');
    copyBtn?.addEventListener('click', async () => {
      if (!await copyToClipboard(msg.content)) return;
      copyBtn.textContent = '已复制';
      setTimeout(() => {
        copyBtn.textContent = '复制';
      }, 1200);
    });

    hoverBar?.querySelector('[data-hover="retry"]')?.addEventListener('click', async () => {
      try {
        if (!isAgentInRoom(msg.senderId)) {
          const added = await hooks.ensureAgentInRoom(msg.senderId);
          if (!added) return;
        }
        await apiFetch('/api/continue', {
          method: 'POST',
          body: JSON.stringify({ agentIds: [msg.senderId], messageId: msg.id }),
        });
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  if (hasWorkspaceDelta) {
    const openDeltaSnapshot = () =>
      hooks.openTurnSnapshot({
        turnId: checkpointTurnId,
        seq: msg.seq,
        senderId: msg.senderId,
        senderName: visual.name,
        timestamp: msg.timestamp,
        wsChanges,
      });

    card.querySelector('[data-turn-delta]')?.addEventListener('click', openDeltaSnapshot);

    card.querySelector('[data-hover="rollback"]')?.addEventListener('click', () => {
      void triggerCheckpointRollback(checkpointTurnId);
    });
  } else if (isUnattributable) {
    card.querySelector('[data-open-workspace-git]')?.addEventListener('click', () => {
      if (!state.git.supported) {
        toast('当前服务未启用 Git 审查能力', 'error');
        return;
      }
      hooks.openGitPanel();
    });
  }

  card.querySelectorAll('[data-copy-code]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const pre = btn.closest('.code-block').querySelector('pre');
      if (!await copyToClipboard(pre.textContent)) return;
      btn.textContent = 'COPIED';
      setTimeout(() => {
        btn.textContent = 'COPY';
      }, 1400);
    });
  });

  decorateDiscussionCard(card, msg, isMessageMilestone(msg));
  el.timeline.appendChild(card);
  renderMermaidBlocks(card, update => {
    scrollController.preserveAnchor(update);
    minimap.scheduleRefresh();
  });
  if (scroll) {
    syncDiscussion();
    scrollController.onContentAppended({
      isMessage: true,
      senderId: msg.senderId,
      forceFollow: msg.role === 'user',
    });
  }
}

export function refreshRenderedCardVisuals() {
  const msgBySeq = new Map();
  for (const m of state.messages || []) {
    msgBySeq.set(m.seq, m);
  }
  el.timeline.querySelectorAll('article.msg-card[data-msg-seq]').forEach((card) => {
    const seq = Number(card.dataset.msgSeq);
    const msg = msgBySeq.get(seq);
    if (!msg) return;
    const visual = resolveAgentVisual(msg.senderId, {
      senderName: msg.senderName,
    });
    card.style.setProperty('--node-color', visual.color);
    const senderEl = card.querySelector('.msg-sender');
    if (senderEl) senderEl.textContent = visual.name;
    const targetBadge = card.querySelector('[data-target-badge]');
    if (targetBadge && msg.targets?.length) {
      targetBadge.textContent = `→ ${msg.targets.map((t) => resolveAgentHandle(t)).join(' ')}`;
    }
  });
}

export function appendRelayDivider(fromName, toIds, hop) {
  const div = document.createElement('div');
  div.className = 'relay-divider';
  const targetsText = (toIds || []).map((id) => resolveAgentHandle(id)).join(' ');
  div.textContent = `接力 #${hop} · ${fromName} → ${targetsText}`;
  el.timeline.appendChild(div);
  scrollController.onContentAppended({ isMessage: false });
}

export function appendPhaseBanner(detail, phaseKey = '') {
  const brief = el.timeline.querySelector('.empty-brief');
  if (brief) brief.remove();
  const div = document.createElement('div');
  div.className = 'phase-banner';
  div.dataset.livePhase = '1';
  if (phaseKey) div.dataset.phaseKey = phaseKey;
  div.textContent = `▸ ${detail}`;
  el.timeline.appendChild(div);
  scrollController.onContentAppended({ isMessage: false });
  minimap.scheduleRefresh();
}

export function appendVoteCard(result) {
  const card = buildVoteCardElement(result);
  el.timeline.appendChild(card);
  scrollController.onContentAppended({ isMessage: true, senderId: 'system' });
  minimap.scheduleRefresh();
}

const WINDOW_SIZE = 120;
const WINDOW_STEP = 60;
let windowStart = 0;
let windowEnd = 0;

function pageButton(direction) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'timeline-page';
  button.textContent = direction < 0 ? '查看更早消息（' + windowStart + '）' : '查看后续消息（' + (state.messages.length - windowEnd) + '）';
  button.onclick = () => pageTimeline(direction);
  el.timeline.appendChild(button);
}

function renderWindow(start, reset = false) {
  const messages = state.messages;
  windowStart = Math.max(0, Math.min(start, messages.length - WINDOW_SIZE));
  windowEnd = Math.min(messages.length, windowStart + WINDOW_SIZE);
  const retained = new Map();
  if (!reset) {
    for (const node of el.timeline.querySelectorAll(':scope > [data-msg-seq]')) {
      retained.set(Number(node.dataset.msgSeq), node);
    }
  }
  el.timeline.replaceChildren();
  state.renderedMessageIds.clear();
  state.lastRenderedPhase = null;
  if (windowStart) pageButton(-1);
  for (let i = windowStart; i < windowEnd; i++) {
    const msg = messages[i];
    appendMessageCard(msg, false, retained.get(msg.seq));
  }
  if (windowEnd < messages.length) pageButton(1);
  if (!messages.length) renderEmptyState();
  syncReplyTools();
  syncDiscussion();
  if (state.searchOpen) applyTimelineSearch({ jump: false });
  minimap.scheduleRefresh();
}

function pageTimeline(direction) {
  const anchor = scrollController.findTopVisibleAnchor();
  scrollController.isFollowing = false;
  const start = direction < 0 ? windowStart - WINDOW_STEP : windowEnd - WINDOW_STEP;
  renderWindow(start);
  const box = el.timelineScroll;
  if (anchor?.el.isConnected) {
    const delta = anchor.el.getBoundingClientRect().top - box.getBoundingClientRect().top - anchor.viewportOffset;
    scrollController.setProgrammaticScrollTop(box.scrollTop + delta);
  } else {
    scrollController.setProgrammaticScrollTop(direction < 0 ? box.scrollHeight : 0);
  }
}

function revealMessage(seq) {
  const index = state.messages.findIndex(m => m.seq === seq);
  if (index >= 0 && (index < windowStart || index >= windowEnd)) renderWindow(index - WINDOW_STEP);
}

// Index links outside the visible window in short background slices. Keep
// the file inspector complete without constructing every historical card.
let fileIndexGeneration = 0;
function indexHistoryLinks() {
  const generation = ++fileIndexGeneration;
  let index = 0;
  const start = windowStart;
  const end = windowEnd;
  const count = state.messages.length;
  if (!start && end === count) return;
  const template = document.createElement('template');
  function slice() {
    if (generation !== fileIndexGeneration) return;
    const deadline = performance.now() + 5;
    while (index < count && performance.now() < deadline) {
      const i = index++;
      if (i >= start && i < end) continue;
      const msg = state.messages[i];
      if (msg?.role !== 'agent' || !/[.\[\uE200]/.test(msg.content)) continue;
      template.innerHTML = renderMarkdown(msg.content, { files: true });
      registerFileReferences(template.content, msg.id);
    }
    if (index < count) setTimeout(slice, 16);
  }
  setTimeout(slice, 16);
}

export function renderTimelineFull() {
  resetMessageTools();
  syncDiscussion();
  resetFilePreview();
  const saved = scrollController.sessionPositions.get(scopeKey());
  const index = saved?.seq != null ? state.messages.findIndex(m => m.seq === saved.seq) : -1;
  renderWindow(index < 0 ? state.messages.length - WINDOW_SIZE : index - WINDOW_STEP, true);
  indexHistoryLinks();
}

// During reconnect, append only messages that arrived while disconnected.
// A reader browsing history keeps the current window until they request newer messages.
export function syncTimelineTail(previousCount) {
  const added = state.messages.length - previousCount;
  if (added <= 0) return;
  const last = state.messages.at(-1);
  if (added > WINDOW_SIZE) indexHistoryLinks();
  const follow = scrollController.isFollowing || last.role === 'user';
  if (windowEnd < previousCount || windowEnd - windowStart + added > WINDOW_SIZE + WINDOW_STEP) {
    if (follow) {
      renderWindow(state.messages.length - WINDOW_SIZE);
    } else {
      el.timeline.querySelector(':scope > .timeline-page:last-child')?.remove();
      pageButton(1);
    }
    scrollController.onContentAppended({ senderId: last.senderId, forceFollow: follow });
    return;
  }
  windowEnd = state.messages.length;
  for (let i = previousCount; i < windowEnd; i++) appendMessageCard(state.messages[i], false);
  syncDiscussion();
  scrollController.onContentAppended({ senderId: last.senderId, forceFollow: follow });
}

const liveCardRegistry = new Map();
let liveBayRafId = null;
let liveClock = null;

function updateLiveClock() {
  const now = Date.now();
  for (const [id, entry] of liveCardRegistry) {
    const turn = state.activeTurns.get(id);
    if (!turn?.startedAt) continue;
    const seconds = Math.max(0, Math.floor((now - turn.startedAt) / 1000));
    const quiet = Math.max(0, Math.floor((now - (turn.lastActivityAt || turn.startedAt)) / 1000));
    if (entry.clock) {
      entry.clock.textContent =
        `已运行 ${seconds}s · ${turn.steps.length} 次工具` + (quiet >= 15 ? ` · ${quiet}s 无新输出` : '');
    }
    if (entry.compactClock) {
      entry.compactClock.textContent = `${seconds}s`;
    }
  }
}

export function scheduleLiveBayRender() {
  if (liveBayRafId !== null) return;
  liveBayRafId = requestAnimationFrame(() => {
    liveBayRafId = null;
    renderLiveBay();
  });
}

const INBOX_BADGE_META = {
  queued: { label: '等待步间投递', cls: 'badge-inbox-pending' },
  delivery_unknown: { label: '投递结果不明', cls: 'badge-inbox-pending' },
  hook_emitted: { label: 'Hook 已转交', cls: 'badge-inbox-delivered' },
  fallback_pending: { label: '等待本轮结束后接力', cls: 'badge-inbox-pending' },
  followup_started: { label: '正在接力处理', cls: 'badge-inbox-pending' },
  turn_completed: { label: '对应回合已完成', cls: 'badge-inbox-delivered' },
};

export function markInboxDeliveredOnCard(seqs, agentName, deliveryState = 'hook_emitted') {
  if (!Array.isArray(seqs) || seqs.length === 0) return;
  const meta = INBOX_BADGE_META[deliveryState] || INBOX_BADGE_META.hook_emitted;
  for (const seq of seqs) {
    const card = el.timeline.querySelector(`article[data-msg-seq="${seq}"]`);
    if (!card) continue;
    let badge = card.querySelector('[data-inbox-badge]');
    if (!badge) {
      const left = card.querySelector('.msg-head-left');
      if (!left) continue;
      badge = document.createElement('span');
      badge.dataset.inboxBadge = '1';
      left.appendChild(badge);
    }
    badge.className = `msg-badge ${meta.cls}`;
    badge.textContent = `${agentName} ${meta.label}`;
  }
}

function triggerWhisperForTurn(turn) {
  const agent = getRoomAgents().find(a => a.id === turn.agentId);
  if (!agent || !turn.turnId) return toast('回合信息尚未同步');
  prepareDirectedQuote({ kind: 'note', senderName: agent.name, excerpt: '仅投递给当前运行中的任务' }, agent, turn.turnId);
}

function getIdleEnabledAgents() {
  return getRoomAgents().filter((a) => !state.activeTurns.has(a.id));
}

function triggerAsideReviewForTurn(turn) {
  const idle = getIdleEnabledAgents();
  if (idle.length === 0) {
    toast('当前没有空闲智能体可旁路评议');
    return;
  }
  const idleHandle = resolveAgentHandle(idle[0].id);
  const targetHandle = resolveAgentHandle(turn.agentId);
  hooks.setComposerMode('free');
  const cur = el.msgInput.value.trim();
  el.msgInput.value = cur
    ? `${idleHandle} 看看 ${targetHandle} 的实时进度：${cur}`
    : `${idleHandle} 看看 ${targetHandle} 当前的思考进度有没有偏航或遗漏，必要时直接给它递纸条。`;
  hooks.insertIntoComposer('', { focus: true });
}

async function triggerStopForTurn(turn) {
  try {
    if (!turn.turnId) return toast('回合信息尚未同步');
    const result = await apiFetch('/api/stop', {
      method: 'POST',
      body: JSON.stringify({ agentId: turn.agentId, turnId: turn.turnId }),
    });
    if (!result.aborted) return toast('该回合已结束，未中止其他任务');
    toast(`已发送单节点中止信号：${resolveAgentDisplayName(turn.agentId, turn.agentName)}`);
  } catch (err) {
    toast(err.message, 'error');
  }
}

function createLiveCardDom(turn) {
  const visual = resolveAgentVisual(turn.agentId, { senderName: turn.agentName });
  const color = visual.color;
  const card = document.createElement('div');
  card.className = 'live-card';
  card.dataset.passAgent = turn.agentId;
  card.dataset.passTurn = turn.turnId;
  card.style.setProperty('--node-color', color);
  const subtitle = [turn.phase, turn.fromName ? `← ${turn.fromName}` : ''].filter(Boolean).join(' · ');

  card.innerHTML = `
    <div class="live-card-head">
      <div class="live-card-title-wrap">
        <span style="color:${color};font-weight:700">● ${escapeAttr(visual.name)} <span style="color:var(--text-muted);font-weight:400">${escapeAttr(subtitle)}</span></span>
        <span class="live-clock" style="color:var(--text-muted);font-size:11px"></span>
        <span class="live-lease-tag hidden"></span>
        <span class="live-inbox-tag hidden"></span>
      </div>
      <div class="live-card-actions">
        <span class="live-tool-tag hidden"></span>
        <button type="button" class="live-act-btn hidden" data-live-act="aside-review" title="让空闲节点实时审阅此圆桌成员进度并在需要时递纸条">旁路评议</button>
        <button type="button" class="live-act-btn" data-live-act="whisper" title="向此节点发送步间纸条（不打断）">递纸条</button>
        <button type="button" class="live-act-btn danger" data-live-act="stop" title="仅中止此节点，不影响其他正在运行的节点">■ 停</button>
      </div>
    </div>
    <div class="live-thinking hidden">
      <div class="live-thinking-label">
        <span class="live-think-kind">THINKING PROCESS</span>
        <span class="live-think-stat"></span>
      </div>
      <div class="live-thinking-text"></div>
    </div>
    <div class="live-card-body"><span class="live-body-text"></span><span class="cursor-block"></span></div>
  `;

  card.querySelector('[data-live-act="aside-review"]')?.addEventListener('click', () => triggerAsideReviewForTurn(turn));
  card.querySelector('[data-live-act="whisper"]')?.addEventListener('click', () => triggerWhisperForTurn(turn));
  card.querySelector('[data-live-act="stop"]')?.addEventListener('click', () => void triggerStopForTurn(turn));

  const thinkWrap = card.querySelector('.live-thinking');
  const bodyWrap = card.querySelector('.live-card-body');
  scrollController.bindLiveScrollable(thinkWrap);
  scrollController.bindLiveScrollable(bodyWrap);

  return {
    card,
    turnId: turn.turnId,
    leaseTag: card.querySelector('.live-lease-tag'),
    inboxTag: card.querySelector('.live-inbox-tag'),
    asideReviewBtn: card.querySelector('[data-live-act="aside-review"]'),
    toolTag: card.querySelector('.live-tool-tag'),
    thinkWrap,
    thinkKind: card.querySelector('.live-think-kind'),
    thinkStat: card.querySelector('.live-think-stat'),
    thinkText: card.querySelector('.live-thinking-text'),
    bodyWrap,
    clock: card.querySelector('.live-clock'),
    bodyText: card.querySelector('.live-body-text'),
    mathCache: new Map(),
    compactClock: null,
  };
}

let compactKey = '';
let asideKey = '';

function renderLiveCompactBar() {
  if (!el.liveCompactBar) return;
  const key = JSON.stringify([...state.activeTurns.values()].map(t => {
    const { name, color } = resolveAgentVisual(t.agentId, { senderName: t.agentName });
    return [t.turnId, t.tool, name, color];
  }));
  if (key === compactKey) return;
  compactKey = key;
  el.liveCompactBar.innerHTML = '';
  for (const turn of state.activeTurns.values()) {
    const visual = resolveAgentVisual(turn.agentId, { senderName: turn.agentName });
    const chip = document.createElement('div');
    chip.className = 'live-compact-chip';
    chip.dataset.passAgent = turn.agentId;
    chip.dataset.passTurn = turn.turnId;
    chip.style.setProperty('--node-color', visual.color);
    const toolLabel = turn.tool ? ` · ${turn.tool}` : '';
    chip.innerHTML = `
      <span class="live-compact-dot" style="background:${visual.color}"></span>
      <span class="live-compact-name">${escapeAttr(visual.name)}</span>
      <span class="live-compact-clock">0s</span>
      ${toolLabel ? `<span class="live-compact-tool">${escapeAttr(toolLabel)}</span>` : ''}
      <button type="button" class="live-act-btn" data-act="whisper" title="递纸条">递纸条</button>
      <button type="button" class="live-act-btn danger" data-act="stop" title="停止此节点">■</button>
    `;
    chip.querySelector('[data-act="whisper"]')?.addEventListener('click', () => triggerWhisperForTurn(turn));
    chip.querySelector('[data-act="stop"]')?.addEventListener('click', () => void triggerStopForTurn(turn));
    const entry = liveCardRegistry.get(turn.agentId);
    if (entry) {
      entry.compactClock = chip.querySelector('.live-compact-clock');
    }
    el.liveCompactBar.appendChild(chip);
  }
}

export function renderLiveBay() {
  const count = state.activeTurns.size;
  if (count === 0) {
    if (liveBayRafId !== null) {
      cancelAnimationFrame(liveBayRafId);
      liveBayRafId = null;
    }
    el.liveBay.classList.add('hidden');
    el.liveBay.classList.remove('compact');
    if (el.liveAsideBar) {
      el.liveAsideBar.classList.add('hidden');
      el.liveAsideBar.innerHTML = '';
    }
    el.liveGrid.innerHTML = '';
    if (el.liveCompactBar) el.liveCompactBar.innerHTML = '';
    compactKey = asideKey = '';
    liveCardRegistry.clear();
    clearInterval(liveClock);
    liveClock = null;
    minimap.renderLiveIndicators();
    return;
  }

  el.liveBay.classList.remove('hidden');
  el.liveBay.classList.toggle('compact', state.liveBayCompact);
  if (el.btnLiveCompact) {
    el.btnLiveCompact.textContent = state.liveBayCompact ? '▴ 展开详情' : '▾ 紧凑模式';
  }
  el.liveCompactBar?.classList.toggle('hidden', !state.liveBayCompact);
  el.liveGrid.classList.toggle('hidden', state.liveBayCompact);

  el.liveBayTitle.textContent =
    count > 1 ? `${count} 位成员正在并行讨论` : '正在回复';

  for (const [id, entry] of liveCardRegistry.entries()) {
    if (state.activeTurns.get(id)?.turnId !== entry.turnId) {
      entry.card.remove();
      liveCardRegistry.delete(id);
    }
  }

  const idleAsideAgents = state.activeProtocol === 'roundtable' && !state.strictBlind ? getIdleEnabledAgents() : [];
  const key = JSON.stringify(idleAsideAgents.map(a => [a.id, a.name, a.color]));
  if (el.liveAsideBar && key !== asideKey) {
    asideKey = key;
    if (idleAsideAgents.length > 0) {
      el.liveAsideBar.classList.remove('hidden');
      el.liveAsideBar.innerHTML = '<span class="live-aside-label">空闲可旁路协作：</span>';
      for (const ag of idleAsideAgents) {
        const visual = resolveAgentVisual(ag.id);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'live-aside-chip';
        btn.style.setProperty('--node-color', visual.color);
        btn.title = `点击 @${ag.name} 并发旁路交流（可实时查看运行中队友进度并代你递纸条）`;
        btn.textContent = `@${ag.name}`;
        btn.addEventListener('click', () => {
          hooks.setComposerMode('free');
          hooks.insertIntoComposer(resolveAgentHandle(ag.id), { focus: true });
        });
        el.liveAsideBar.appendChild(btn);
      }
    } else {
      el.liveAsideBar.classList.add('hidden');
      el.liveAsideBar.innerHTML = '';
    }
  }

  for (const turn of state.activeTurns.values()) {
    let entry = liveCardRegistry.get(turn.agentId);
    if (!entry) {
      entry = createLiveCardDom(turn);
      liveCardRegistry.set(turn.agentId, entry);
      el.liveGrid.appendChild(entry.card);
    }

    if (entry.asideReviewBtn) {
      entry.asideReviewBtn.classList.toggle('hidden', !(state.activeProtocol === 'roundtable' && !turn.isAside && idleAsideAgents.length > 0));
    }

    if (entry.leaseTag) {
      const roomWritable = state.config?.permissionMode && state.config.permissionMode !== 'read-only';
      if (turn.hasWriteLease) {
        entry.leaseTag.textContent = '写锁';
        entry.leaseTag.className = 'live-lease-tag lease-write';
      } else if (turn.writeScope === 'room') {
        entry.leaseTag.textContent = turn.overlapped ? '并行共享 · 禁回滚' : '本室可写';
        entry.leaseTag.className = `live-lease-tag ${turn.overlapped ? 'lease-shared' : 'lease-room'}`;
      } else if (roomWritable && turn.effectivePermissionMode === 'read-only') {
        entry.leaseTag.textContent = '只读参谋';
        entry.leaseTag.className = 'live-lease-tag lease-ro';
      } else {
        entry.leaseTag.className = 'live-lease-tag hidden';
      }
    }

    if (entry.inboxTag) {
      const pend = turn.pendingInboxCount || 0;
      const deliv = turn.deliveredInboxCount || 0;
      if (pend > 0) {
        entry.inboxTag.textContent =
          turn.hookSupported === false ? `${pend} 等待本轮结束后接力` : `${pend} 等待步间投递`;
        entry.inboxTag.className = 'live-inbox-tag inbox-pending';
      } else if (deliv > 0) {
        entry.inboxTag.textContent = `${deliv} Hook 已转交`;
        entry.inboxTag.className = 'live-inbox-tag inbox-delivered';
      } else if (
        turn.hookSupported === false &&
        turn.hookStatus &&
        ['untrusted', 'not-configured', 'unsupported'].includes(turn.hookStatus)
      ) {
        entry.inboxTag.textContent =
          turn.hookStatus === 'untrusted' ? '未信任 · 收尾接力' : '当前使用收尾接力';
        entry.inboxTag.title =
          turn.hookStatus === 'untrusted'
            ? '当前目录尚未加入 Codex 受信任列表，可在右侧检查器复制一次性授权命令开启步间 Hook'
            : '当前节点暂走回合收尾自动接力投递';
        entry.inboxTag.className = 'live-inbox-tag inbox-pending';
      } else {
        entry.inboxTag.className = 'live-inbox-tag hidden';
      }
    }

    if (turn.tool) {
      entry.toolTag.textContent = `TOOL: ${turn.tool}`;
      entry.toolTag.classList.remove('hidden');
    } else {
      entry.toolTag.classList.add('hidden');
    }

    const hasThink = Boolean(turn.thinking || (turn.steps && turn.steps.length > 0));
    if (hasThink) {
      entry.thinkWrap.classList.remove('hidden');
      entry.thinkKind.textContent =
        turn.thinkingChannel === 'reasoning_summary' ? 'REASONING SUMMARY' : 'THINKING PROCESS';
      entry.thinkStat.textContent = `${turn.thinking ? `${turn.thinking.length} 字` : ''}${
        turn.steps?.length ? ` · ${turn.steps.length} tools` : ''
      }`;
      const stepLine =
        turn.steps && turn.steps.length > 0
          ? `[工具] ${turn.steps.slice(-8).map((s) => (s.summary ? `${s.name}(${s.summary})` : s.name)).join(' → ')}\n`
          : '';
      entry.thinkText.textContent = `${stepLine}${turn.thinking?.slice(-4000) || ''}`.trim();
      scrollController.followLiveScrollable(entry.thinkWrap);
    } else {
      entry.thinkWrap.classList.add('hidden');
    }

    const livePreview =
      turn.text.length > 12000 ? `…[前文已省略，完成后完整展示]…\n${turn.text.slice(-12000)}` : turn.text;
    const preview = livePreview || (turn.thinking ? '正在整理最终回复...' : '正在建立推理链路...');
    if (entry.preview !== preview) {
      entry.preview = preview;
      // A truncated prefix may contain the opening code fence.
      if (turn.text.length > 12000 || !/[$\\]/.test(preview)) entry.bodyText.textContent = preview;
      else entry.bodyText.innerHTML = renderLiveText(preview, entry.mathCache);
    }
    scrollController.followLiveScrollable(entry.bodyWrap);
  }

  if (state.liveBayCompact) {
    renderLiveCompactBar();
  }
  if (liveClock === null) liveClock = setInterval(updateLiveClock, 1000);
  updateLiveClock();
  minimap.renderLiveIndicators();
}

const dismissedRounds = new Map();

function pickDefaultVerifier() {
  const list = state.verifiers || [];
  if (!list.length) return null;
  return (
    list.find(v => v.autoInRoundtable) ||
    list.find(v => /typecheck|test/i.test(`${v.id} ${v.name}`)) ||
    list[0]
  );
}

export function renderContextRibbon() {
  syncReplyTools();
  const bar = el.contextRibbon;
  const hide = () => {
    bar.classList.add('hidden');
    bar.replaceChildren();
    delete bar.dataset.hint;
  };
  if (!scopeKey() || state.isBusy || state.activeTurns.size || state.activeProtocol ||
      state.composerMode !== 'free' || state.activeQuote || el.msgInput.value.trim() || !state.messages.length) return hide();

  const scope = scopeKey();
  const user = state.messages.findLast(m => m.role === 'user');
  const round = user?.id || user?.seq || 'initial';
  if (dismissedRounds.get(scope) === round) return hide();

  const pending = computePendingAgents();
  const targets = document.createElement('select');
  let label = '';
  let primaryAction = null; // { text, run }
  let secondaryAction = null; // { text, run }
  let hintTag = '';

  if (pending.length && user) {
    const names = pending.map(a => resolveAgentDisplayName(a.id, a.name));
    label = pending.length === 1 ? names[0] + ' 尚未完成回答' : pending.length + ' 位成员未完成回答';
    if (pending.length > 1) {
      targets.setAttribute('aria-label', '选择补答成员');
      targets.add(new Option('全部未完成成员', ''));
      pending.forEach((a, i) => targets.add(new Option(names[i], a.id)));
    }
    hintTag = 'continue:' + pending.map(a => a.id).join(',');
    primaryAction = {
      text: '继续补答',
      run: async () => {
        await apiFetch('/api/continue', {
          method: 'POST',
          body: JSON.stringify({
            replyToSeq: user.seq,
            agentIds: targets.value ? [targets.value] : pending.map(a => a.id),
          }),
        });
      },
    };
  } else if (state.pingPongHit) {
    label = '检测到连续交锋';
    hintTag = 'pingpong';
    primaryAction = {
      text: '总结分歧',
      run: async () => {
        await apiFetch('/api/summarize', { method: 'POST', body: '{}' });
      },
    };
  } else {
    // Priority 3: Post-edit verify -> Git review closeout flow
    const latestEdit = state.messages.findLast(
      m => m.role === 'agent' && m.seq > (user?.seq || 0) && Number(m.meta?.workspaceChanges?.changedFiles || 0) > 0,
    );
    const changedCount = Number(latestEdit?.meta?.workspaceChanges?.changedFiles || 0);
    const latestVerify = latestEdit
      ? state.messages.findLast(m => m.phase === 'verify:report' && m.meta?.verification && m.seq > latestEdit.seq)
      : null;

    if (latestEdit && changedCount > 0) {
      const report = latestVerify?.meta?.verification;
      if (!report) {
        const verifier = state.executionAvailable ? pickDefaultVerifier() : null;
        if (verifier) {
          label = `本轮改动了 ${changedCount} 个文件，建议先运行验证再提交`;
          hintTag = `post-edit-verify:${latestEdit.seq}:${verifier.id}`;
          primaryAction = {
            text: `运行 ${verifier.name}`,
            run: async () => {
              await apiFetch('/api/verify', {
                method: 'POST',
                body: JSON.stringify({ verifierId: verifier.id }),
              });
            },
          };
          if (state.git?.supported) {
            secondaryAction = {
              text: '查看改动 / Git',
              run: () => { hooks.openGitPanel(); },
            };
          }
        } else if (state.git?.supported) {
          label = `本轮改动了 ${changedCount} 个文件，可审查改动并提交`;
          hintTag = `post-edit-git:${latestEdit.seq}`;
          primaryAction = {
            text: '打开 Git 审查',
            run: () => { hooks.openGitPanel(); },
          };
        }
      } else if (!report.ok) {
        const agent = (state.config?.agents || []).find(a => a.id === latestEdit.senderId);
        const displayName = resolveAgentDisplayName(latestEdit.senderId, latestEdit.senderName);
        const handle = agent?.aliases?.[0] || `@${latestEdit.senderId}`;
        label = `验证未通过（${report.name || '检查'}），可交给 ${displayName} 定位修复`;
        hintTag = `post-verify-fail:${latestVerify.seq}`;
        primaryAction = {
          text: `发给 ${displayName} 修复`,
          run: () => {
            hooks.insertIntoComposer(`${handle} 验证（${report.name || '检查'}）未通过，请结合最新验证报错定位并修复。`);
          },
        };
        if (state.git?.supported) {
          secondaryAction = {
            text: '查看改动 / Git',
            run: () => { hooks.openGitPanel(); },
          };
        }
      } else if (state.git?.supported) {
        label = `验证已通过（${report.name || '检查'}），可审查 ${changedCount} 个改动文件并提交`;
        hintTag = `post-verify-ok:${latestVerify.seq}`;
        primaryAction = {
          text: '打开 Git 审查',
          run: () => { hooks.openGitPanel(); },
        };
      }
    }

    // Priority 4: Context compaction (dropped messages or high window usage)
    if (!primaryAction) {
      const latest = state.messages.findLast(m => m.role === 'agent' && m.meta?.diagnostics?.promptSummary);
      const summary = latest?.meta?.diagnostics?.promptSummary;
      const dropped = summary?.droppedMessages || 0;
      const sample = summary?.windowSample;
      const ratio = sample && sample.windowTokens > 0 ? sample.usedTokens / sample.windowTokens : 0;
      const alreadyCompacted =
        !latest ||
        latest.seq <= (state.compaction?.upToSeq || 0) ||
        latest.seq < (user?.seq || 0) ||
        state.messages.some(m => m.phase === 'session:compaction' && m.seq > latest.seq);
      if (!alreadyCompacted && (dropped >= 8 || ratio >= 0.78)) {
        label = dropped >= 8
          ? `本次上下文已省略 ${dropped} 条消息，可用 /recall 按序号补读`
          : `当前上下文窗口已占用 ${Math.round(ratio * 100)}%，建议压缩整理历史`;
        hintTag = `compact:${latest.seq}:${dropped}:${Math.round(ratio * 100)}`;
        primaryAction = {
          text: '压缩全室历史',
          run: async () => {
            await apiFetch('/api/compact', { method: 'POST', body: '{}' });
          },
        };
      }
    }

    // Priority 5: Structured decision ledger ready to tidy to desk edge
    if (!primaryAction && !state.strictBlind && state.decisionLedger && !state.pinnedBrief) {
      const ledger = state.decisionLedger;
      const count = (ledger.consensus?.length || 0) + (ledger.actionItems?.length || 0);
      if (count > 0) {
        label = `本轮已沉淀 ${count} 条讨论结论，可顺手收纳到桌边`;
        hintTag = `ledger:${ledger.updatedAt || count}`;
        primaryAction = {
          text: '钉入背景',
          run: async () => {
            await apiFetch('/api/ledger/pin', { method: 'POST', body: '{}' });
            toast('已将讨论结论钉入讨论背景');
          },
        };
        if (state.projectMemory?.enabled !== false) {
          secondaryAction = {
            text: '提取候选记忆',
            run: async () => {
              const res = await apiFetch('/api/memory/promote', { method: 'POST', body: '{}' });
              toast(
                res.addedCount > 0
                  ? `新增 ${res.addedCount} 条待确认记忆`
                  : '没有新增候选，请检查记忆开关与已有条目',
              );
            },
          };
        }
      }
    }
  }

  if (!primaryAction && state.executionAvailable && !state.strictBlind && state.readOnlyMemberIds?.length &&
      !['running', 'paused'].includes(state.goal?.activeGoal?.status) && state.goal?.pendingProposal?.status !== 'pending') {
    const checks = state.messages.slice(-12).filter(m => m.phase === 'verify:report').reverse();
    const report = checks[0]?.meta?.verification;
    let count = 0;
    for (const msg of checks) {
      const v = msg.meta?.verification;
      if (v?.ok !== false || !v.verifierId || v.verifierId !== report.verifierId || v.stale || v.hadConcurrentWriters) break;
      count++;
    }
    if (count >= 2 && state.verifiers?.some(v => v.id === report.verifierId)) {
      hintTag = 'repeat-failure:' + checks[0].id;
      label = '「' + report.name + '」已连续失败 ' + count + ' 次，可交给团队自主修复并验证';
      primaryAction = { text: '自主推进', run: () => openGoalStart(report) };
    }
  }
  if (!primaryAction) return hide();

  const key = JSON.stringify([scope, round, hintTag, label]);
  if (bar.dataset.hint === key) return;
  bar.dataset.hint = key;
  bar.innerHTML = '<span class="ribbon-label"></span><div class="ribbon-actions">' +
    '<button type="button" class="ribbon-btn"></button>' +
    '<button type="button" class="mini-link" aria-label="本轮忽略建议">本轮忽略</button></div>';
  bar.querySelector('.ribbon-label').textContent = label;
  const actionsWrap = bar.querySelector('.ribbon-actions');
  const button = bar.querySelector('.ribbon-btn');
  const ignoreBtn = bar.querySelector('.mini-link');
  if (targets.length) button.before(targets);
  button.textContent = primaryAction.text;
  button.onclick = async () => {
    if (scope !== scopeKey() || button.disabled) return;
    button.disabled = true;
    try {
      await primaryAction.run();
      if (bar.dataset.hint === key) hide();
    } catch (err) {
      if (scope === scopeKey()) toast(err.message, 'error');
    } finally {
      button.disabled = false;
    }
  };
  if (secondaryAction) {
    const secBtn = document.createElement('button');
    secBtn.type = 'button';
    secBtn.className = 'ribbon-btn ribbon-btn-secondary';
    secBtn.textContent = secondaryAction.text;
    secBtn.onclick = async () => {
      if (scope !== scopeKey() || secBtn.disabled) return;
      secBtn.disabled = true;
      try {
        await secondaryAction.run();
      } catch (err) {
        if (scope === scopeKey()) toast(err.message, 'error');
      } finally {
        secBtn.disabled = false;
      }
    };
    actionsWrap.insertBefore(secBtn, ignoreBtn);
  }
  ignoreBtn.onclick = () => {
    dismissedRounds.set(scope, round);
    hide();
  };
  bar.classList.remove('hidden');
}

export function hydrateActiveTurns(snapshotTurns) {
  state.activeTurns.clear();
  for (const t of snapshotTurns || []) {
    state.activeTurns.set(t.agentId, {
      turnId: t.turnId || '',
      startedAt: t.startedAt || Date.now(),
      lastActivityAt: t.lastActivityAt,
      agentId: t.agentId,
      agentName: t.agentName,
      model: t.model || '',
      phase: t.phase || '',
      isAside: Boolean(t.isAside),
      fromName: t.fromName || '',
      thinking: t.thinking || '',
      thinkingChannel: t.thinkingChannel || 'reasoning',
      steps: Array.isArray(t.steps) ? [...t.steps] : [],
      text: t.text || '',
      tool: t.tool || '',
      effectivePermissionMode: t.effectivePermissionMode || '',
      hasWriteLease: Boolean(t.hasWriteLease),
      writeScope: t.writeScope || (t.hasWriteLease ? 'workspace' : 'none'),
      overlapped: Boolean(t.overlapped),
      pendingInboxCount: t.pendingInboxCount || 0,
      deliveredInboxCount: t.deliveredInboxCount || 0,
      hookSupported: Boolean(t.hookSupported),
      hookStatus: t.hookStatus || '',
    });
  }
}

export function ensureActiveTurn(agentId, agentName) {
  let turn = state.activeTurns.get(agentId);
  if (!turn) {
    state.isBusy = true;
    turn = {
      turnId: '',
      agentId,
      agentName: agentName || agentId,
      model: '',
      phase: '',
      fromName: '',
      thinking: '',
      thinkingChannel: 'reasoning',
      steps: [],
      text: '',
      tool: '',
      effectivePermissionMode: '',
      hasWriteLease: false,
      writeScope: 'none',
      overlapped: false,
      pendingInboxCount: 0,
      deliveredInboxCount: 0,
      hookSupported: false,
      hookStatus: '',
    };
    state.activeTurns.set(agentId, turn);
    renderHeaderAndConsole();
    hooks.renderNodesAndInspector();
  }
  return turn;
}

export function setTokenPopoverOpen(open) {
  state.tokenPopoverOpen = Boolean(open);
  el.tokenPopover?.classList.toggle('hidden', !state.tokenPopoverOpen);
  el.btnTokenBreakdown?.classList.toggle('open', state.tokenPopoverOpen);
  el.btnTokenBreakdown?.setAttribute('aria-expanded', state.tokenPopoverOpen ? 'true' : 'false');
  if (state.tokenPopoverOpen) {
    renderTokenPopover();
  }
}

function formatCacheHitRate(row) {
  const { inputTokens, cachedInputTokens: cached } = row;
  if (!row.hasUsage || !Number.isFinite(cached) || cached < 0 || !Number.isFinite(inputTokens) || inputTokens < 0) return '';
  const adapter = state.config?.agents?.find((agent) => agent.id === row.senderId)?.adapter;
  if (cached === 0 && adapter !== 'agy' && adapter !== 'codex') return '';
  // AGY reports cache reads separately. Codex already includes them in input.
  const separate = adapter === 'agy' || (!adapter && cached > inputTokens);
  const totalInput = separate ? inputTokens + cached : inputTokens;
  if (!totalInput || cached > totalInput) return '';
  return `缓存命中率 ${Math.round(1000 * cached / totalInput) / 10}%`;
}

export function renderTokenPopover() {
  if (!el.tokenPopover) return;
  const rows = state.tokenBreakdown || [];
  const total = state.totalTokens || rows.reduce((acc, r) => acc + (r.totalTokens || 0), 0);
  const totalTurns = rows.reduce((acc, r) => acc + (r.turns || 0), 0);

  if (rows.length === 0) {
    el.tokenPopover.innerHTML = `
      <div class="tok-head">
        <span class="tok-head-title">MODEL TOKEN BREAKDOWN</span>
        <span class="tok-head-total">0 TOK</span>
      </div>
      <div class="tok-empty">本会话尚无模型发言统计</div>
    `;
    return;
  }

  const rowsHtml = rows
    .map((r) => {
      const visual = resolveAgentVisual(r.senderId, { senderName: r.senderName });
      const color = visual.color;
      const pct = total > 0 ? Math.round((r.totalTokens / total) * 100) : 0;
      const totalStr = r.hasUsage ? `${formatTokenCount(r.totalTokens)} TOK` : '未上报';
      const pctHtml = r.hasUsage && total > 0 ? `<span class="tok-row-pct">${pct}%</span>` : '';
      const modelHtml = r.model ? `<span class="tok-row-model" title="${escapeAttr(r.model)}">${escapeAttr(r.model)}</span>` : '';

      const subParts = [];
      if (r.hasUsage) {
        subParts.push(`IN ${formatTokenCount(r.inputTokens)}`);
        subParts.push(`OUT ${formatTokenCount(r.outputTokens)}`);
        if (r.thinkingTokens > 0) subParts.push(`THINK ${formatTokenCount(r.thinkingTokens)}`);
      } else {
        subParts.push('无 Token 明细');
      }
      const durText = r.durationMs > 0 ? `${(r.durationMs / 1000).toFixed(1)}s` : '';
      const ttftText = typeof r.avgTtftMs === 'number' ? `首段思考或正文 ${(r.avgTtftMs / 1000).toFixed(2)}s` : '';
      const cacheRate = formatCacheHitRate(r);
      const cacheTip = cacheRate ? ` / ${cacheRate}` : '';

      return `
        <div class="tok-row" style="--node-color:${color}" title="合计 ${r.totalTokens.toLocaleString()} tokens (输入 ${r.inputTokens.toLocaleString()}${cacheTip} / 输出 ${r.outputTokens.toLocaleString()}${r.thinkingTokens ? ` / 思考 ${r.thinkingTokens.toLocaleString()}` : ''})">
          <div class="tok-row-top">
            <div class="tok-row-name">
              <span>${escapeAttr(visual.name)}</span>
              ${modelHtml}
            </div>
            <div class="tok-row-total">${escapeAttr(totalStr)}${pctHtml}</div>
          </div>
          <div class="tok-bar-track"><div class="tok-bar-fill" style="width:${r.hasUsage ? Math.max(pct, r.totalTokens > 0 ? 4 : 0) : 0}%"></div></div>
          <div class="tok-row-sub">
            <span>${escapeAttr(subParts.join(' · '))}</span>
            ${cacheRate ? `<span>${cacheRate}</span>` : ''}
            <span>${r.turns} 轮${ttftText ? ` · ${ttftText}` : ''}${durText ? ` · ${durText}` : ''}</span>
          </div>
        </div>
      `;
    })
    .join('');

  el.tokenPopover.innerHTML = `
    <div class="tok-head">
      <span class="tok-head-title">MODEL TOKEN BREAKDOWN</span>
      <span class="tok-head-total">${escapeAttr(formatTokenCount(total))} TOK · ${totalTurns} 轮</span>
    </div>
    <div class="tok-list">${rowsHtml}</div>
    <div class="tok-foot">
      <span>按当前会话每轮真实增量累计</span>
      <button type="button" class="mini-link tok-context-link" data-open-context-tray="1">管理视野与线程 →</button>
    </div>
  `;
  el.tokenPopover.querySelector('[data-open-context-tray]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    setTokenPopoverOpen(false);
    hooks.openBriefPopover?.();
  });
}

// ── Timeline Search & Filtering ─────────────────────────────────────────────

export function refreshSearchAgentOptions() {
  if (!el.timelineSearchAgent) return;
  const cur = state.searchAgentId || '';
  const participants = new Map();
  for (const a of state.config?.agents || []) {
    participants.set(a.id, resolveAgentVisual(a.id).name);
  }
  for (const m of state.messages || []) {
    if (m.role === 'agent' && m.senderId && !participants.has(m.senderId)) {
      participants.set(m.senderId, resolveAgentDisplayName(m.senderId, m.senderName));
    }
  }
  el.timelineSearchAgent.innerHTML = '<option value="">全部成员</option>';
  for (const [id, name] of participants) {
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = name;
    el.timelineSearchAgent.appendChild(opt);
  }
  el.timelineSearchAgent.value = participants.has(cur) ? cur : '';
}

function isMessageMilestone(msg) {
  if (!msg) return false;
  if (msg.role === 'system') return true;
  if (!msg.phase) return false;
  return (
    msg.phase === 'roundtable:topic' ||
    msg.phase.startsWith('阶段3') ||
    msg.phase === 'vote:call' ||
    msg.phase === 'vote:result' ||
    msg.phase === 'roundtable:disclosure' ||
    msg.phase === 'roundtable:aborted'
  );
}

export function applyTimelineSearch({ jump = true } = {}) {
  const query = state.searchQuery.trim().toLowerCase();
  const type = state.searchType || 'all';
  const agentId = state.searchAgentId || '';
  const hasFilter = Boolean(query || type !== 'all' || agentId);

  const hits = [];
  const hitSeqs = new Set();

  if (hasFilter) {
    for (const msg of state.messages || []) {
      if (type === 'user' && msg.role !== 'user') continue;
      if (type === 'milestone' && !isMessageMilestone(msg)) continue;
      if (agentId && msg.senderId !== agentId) continue;
      if (query) {
        const hay = `${msg.content || ''}\n${msg.senderName || ''}\n${msg.phase || ''}`.toLowerCase();
        if (!hay.includes(query)) continue;
      }
      hits.push(msg.seq);
      hitSeqs.add(msg.seq);
    }
  }

  state.searchHits = hits;
  if (hits.length === 0) {
    state.searchHitIdx = -1;
  } else if (state.searchHitIdx < 0 || state.searchHitIdx >= hits.length) {
    state.searchHitIdx = 0;
  }

  const activeSeq = state.searchHitIdx >= 0 ? hits[state.searchHitIdx] : null;
  if (jump && activeSeq != null) revealMessage(activeSeq);
  if (el.timelineSearchCount) {
    el.timelineSearchCount.textContent = hits.length > 0 ? `${state.searchHitIdx + 1}/${hits.length}` : '0/0';
  }

  el.timeline.querySelectorAll('[data-msg-seq]').forEach((card) => {
    const seq = Number(card.dataset.msgSeq);
    const isHit = hitSeqs.has(seq);
    const isActive = seq === activeSeq;
    card.classList.toggle('search-hit', isHit);
    card.classList.toggle('search-active', isActive);
    card.classList.toggle('hidden', Boolean(state.searchOnlyMatches && hasFilter && !isHit));
  });

  if (state.searchOnlyMatches && hasFilter) {
    el.timeline.querySelectorAll('.phase-banner, .relay-divider').forEach((node) => {
      node.classList.add('hidden');
    });
  } else {
    el.timeline.querySelectorAll('.phase-banner, .relay-divider').forEach((node) => {
      node.classList.remove('hidden');
    });
  }

  minimap.setHighlightedAgent(agentId || null);
  minimap.setSearchMatches(hitSeqs, activeSeq);
  minimap.scheduleRefresh();

  if (jump && activeSeq != null) {
    const targetCard = el.timeline.querySelector(`[data-msg-seq="${activeSeq}"]`);
    if (targetCard) {
      scrollController.scrollToElement(targetCard, { highlight: true });
    }
  }
}

export function stepTimelineSearch(delta) {
  const total = state.searchHits.length;
  if (total === 0) return;
  state.searchHitIdx = (state.searchHitIdx + delta + total) % total;
  const activeSeq = state.searchHits[state.searchHitIdx];
  revealMessage(activeSeq);
  if (el.timelineSearchCount) {
    el.timelineSearchCount.textContent = `${state.searchHitIdx + 1}/${total}`;
  }

  el.timeline.querySelectorAll('[data-msg-seq]').forEach((card) => {
    card.classList.toggle('search-active', Number(card.dataset.msgSeq) === activeSeq);
  });
  minimap.setSearchMatches(new Set(state.searchHits), activeSeq);
  const targetCard = el.timeline.querySelector(`[data-msg-seq="${activeSeq}"]`);
  if (targetCard) {
    scrollController.scrollToElement(targetCard, { highlight: true });
  }
}

export function toggleTimelineSearch(forceOpen) {
  const next = typeof forceOpen === 'boolean' ? forceOpen : !state.searchOpen;
  state.searchOpen = next;
  el.timelineSearchBar?.classList.toggle('hidden', !next);
  el.btnTimelineSearch?.classList.toggle('active', next);
  if (next) {
    refreshSearchAgentOptions();
    applyTimelineSearch({ jump: false });
    requestAnimationFrame(() => el.timelineSearchInput?.focus());
  } else {
    state.searchQuery = '';
    state.searchType = 'all';
    state.searchAgentId = '';
    state.searchOnlyMatches = false;
    state.searchHits = [];
    state.searchHitIdx = -1;
    if (el.timelineSearchInput) el.timelineSearchInput.value = '';
    if (el.timelineSearchOnly) el.timelineSearchOnly.checked = false;
    el.timelineSearchFilters?.querySelectorAll('[data-search-type]').forEach((b) => {
      b.classList.toggle('active', b.dataset.searchType === 'all');
    });
    applyTimelineSearch({ jump: false });
  }
}

export function bindTimelineEvents() {
  bindMessageTools();
  bindReceiptQuote(quote => {
    if (!hooks.setComposerQuote(quote)) return false;
    hooks.setComposerMode('free');
    return true;
  });
  el.btnTimelineSearch?.addEventListener('click', () => toggleTimelineSearch());
  el.btnSearchClose?.addEventListener('click', () => toggleTimelineSearch(false));

  el.timelineSearchInput?.addEventListener('input', () => {
    state.searchQuery = el.timelineSearchInput.value;
    state.searchHitIdx = 0;
    applyTimelineSearch({ jump: true });
  });

  el.timelineSearchInput?.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      stepTimelineSearch(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      toggleTimelineSearch(false);
    }
  });

  el.btnSearchPrev?.addEventListener('click', () => stepTimelineSearch(-1));
  el.btnSearchNext?.addEventListener('click', () => stepTimelineSearch(1));

  el.timelineSearchFilters?.querySelectorAll('[data-search-type]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.searchType = btn.dataset.searchType || 'all';
      state.searchHitIdx = 0;
      el.timelineSearchFilters.querySelectorAll('[data-search-type]').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      applyTimelineSearch({ jump: true });
    });
  });

  el.timelineSearchAgent?.addEventListener('change', () => {
    state.searchAgentId = el.timelineSearchAgent.value || '';
    state.searchHitIdx = 0;
    applyTimelineSearch({ jump: true });
  });

  el.timelineSearchOnly?.addEventListener('change', () => {
    state.searchOnlyMatches = Boolean(el.timelineSearchOnly.checked);
    applyTimelineSearch({ jump: false });
  });

  el.btnLiveCompact?.addEventListener('click', () => {
    state.liveBayCompact = !state.liveBayCompact;
    try {
      localStorage.setItem('bs.liveCompact', state.liveBayCompact ? '1' : '0');
    } catch {
      // ignore
    }
    scrollController.preserveAnchor(() => {
      renderLiveBay();
    });
    minimap.scheduleRefresh();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.isComposing && state.concurrencyExpanded) {
      state.concurrencyExpanded = false;
      renderConcurrencyStrip();
    }
  });
}
