import { apiFetch, el, escapeAttr, getRoomAgents, state, storagePrefix, toast } from './state.js';

import { rememberDeadEnd } from './memory.js';
import { renderMessageImages } from './images.js';

export function renderEvidence(evidence) {
  if (!evidence) return '';
  const rows = [
    ...(evidence.metrics || []).map(m => m.name + ' ' + m.value + (m.unit || '')),
    ...(evidence.checks || []).map(c => (c.ok ? '✓ ' : '✗ ') + c.name + (c.detail ? ' · ' + c.detail : '')),
    ...(evidence.artifacts || []).map(a => (a.label ? a.label + ' · ' : '') + a.path),
  ];
  if (!rows.length) return '';
  return '<details class="verification-proof"><summary>验证证据 · ' +
    escapeAttr(rows.slice(0, 2).join(' · ').slice(0, 90)) + (rows.length > 2 ? ' …' : '') +
    '</summary>' + rows.map(row => '<div>' + escapeAttr(row) + '</div>').join('') + '</details>';
}

const DISMISSED_GOALS_KEY = `${storagePrefix}brainstormic.dismissedGoalBars`;
const MAX_DISMISSED_GOALS = 200;

function goalDismissKey(sessionId, goalId) {
  return `${sessionId || ''}:${goalId}`;
}

function readDismissedGoalKeys() {
  try {
    const raw = localStorage.getItem(DISMISSED_GOALS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((k) => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

function writeDismissedGoalKeys(keys) {
  try {
    localStorage.setItem(DISMISSED_GOALS_KEY, JSON.stringify(keys.slice(-MAX_DISMISSED_GOALS)));
  } catch {
    // ignore storage quota/privacy failures
  }
}

export function isGoalBarDismissed(sessionId, goalId) {
  if (!goalId) return false;
  if (state.dismissedGoalBarId === goalId) return true;
  const key = goalDismissKey(sessionId, goalId);
  return readDismissedGoalKeys().includes(key);
}

export function dismissGoalBar(sessionId, goalId) {
  if (!goalId) return;
  state.dismissedGoalBarId = goalId;
  const key = goalDismissKey(sessionId, goalId);
  const keys = readDismissedGoalKeys().filter((k) => k !== key);
  keys.push(key);
  writeDismissedGoalKeys(keys);
}

export function clearDismissedGoalBar(sessionId, goalId) {
  if (!goalId) return;
  if (state.dismissedGoalBarId === goalId) state.dismissedGoalBarId = null;
  const key = goalDismissKey(sessionId, goalId);
  const keys = readDismissedGoalKeys();
  if (keys.includes(key)) {
    writeDismissedGoalKeys(keys.filter((k) => k !== key));
  }
}

const STATUS_LABEL = {
  running: '自主推进中',
  paused: '已暂停',
  completed: '已完成',
  aborted: '已停止',
  failed: '异常终止',
};

const KIND_LABEL = {
  read: '只读',
  write: '写入',
  verify: '验证',
};

const TASK_ICON = {
  completed: '✓',
  running: '●',
  failed: '✗',
  canceled: '⊘',
  pending: '○',
};

const EXP_STATUS_LABEL = {
  running: '实验中',
  candidate: '候选',
  promoted: '已晋级',
  rejected: '已淘汰',
  pending_external: '待外部回执',
  failed: '失败',
};

function agentName(id) {
  const found = (state.config?.agents || []).find((a) => a.id === id);
  return found ? found.name : (id || '系统');
}

function formatDurationMinutes(ms) {
  const mins = Math.max(0, Math.round((ms || 0) / 60_000));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h}h${m}m` : `${h}h`;
}

let timeoutTimer;
export function renderGoalSupervisorBar() {
  clearTimeout(timeoutTimer);
  const bar = el.goalSupervisorBar;
  if (!bar) return;

  const goal = state.goal?.activeGoal;
  if (!goal || (goal.status !== 'running' && goal.status !== 'paused' && isGoalBarDismissed(state.sessionId, goal.id))) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }

  const tasks = Array.isArray(goal.tasks) ? goal.tasks : [];
  const expLedger = goal.experiments;
  const experiments = Array.isArray(expLedger?.records) ? expLedger.records : [];
  const doneCount = tasks.filter((t) => t.status === 'completed').length;
  const runCount = tasks.filter((t) => t.status === 'running').length;
  const failCount = tasks.filter((t) => t.status === 'failed').length;
  const best = goal.blackboard?.best;
  const bestExtExp = expLedger?.bestExternalExpId
    ? experiments.find((e) => e.id === expLedger.bestExternalExpId)
    : null;
  const bestLocalExp = expLedger?.bestLocalExpId
    ? experiments.find((e) => e.id === expLedger.bestLocalExpId)
    : null;
  const isRunning = goal.status === 'running';
  const isPaused = goal.status === 'paused';
  const wait = isPaused && goal.pauseKind === 'wait_external' ? goal.externalWait : undefined;
  const timedOut = wait?.timeoutAt <= Date.now();
  if (wait?.timeoutAt && !timedOut) {
    timeoutTimer = setTimeout(() => {
      const label = bar.querySelector('[data-wait-label]');
      if (label) label.textContent = '评测超时';
      const mode = bar.querySelector('[data-wait-mode]');
      if (mode) mode.textContent = '需手动继续';
    }, Math.max(0, wait.timeoutAt - Date.now()));
  }
  const pauseLabel = isPaused && ({
    wait_external: timedOut ? '评测超时' : '等待评测', wait_human: '等你决定', manual: '已暂停',
    budget_turns: '回合已用完', budget_time: '时间已用完', stagnant: '进展停滞', lead_error: '调度异常',
  })[goal.pauseKind];
  const isTerminal = !isRunning && !isPaused;
  const expanded = Boolean(state.goalExpanded);
  const activeTab = experiments.length > 0 && state.goalTab === 'experiments' ? 'experiments' : 'board';

  const pillsHtml = [
    `<span class="goal-pill" data-wait-label>${escapeAttr(pauseLabel || STATUS_LABEL[goal.status] || goal.status)}</span>`,
    `<span class="goal-pill">第 ${goal.round || 0} 轮</span>`,
    `<span class="goal-pill">回合 ${goal.budget?.turnsUsed ?? 0}/${goal.budget?.maxTurns ?? 0}</span>`,
    `<span class="goal-pill">任务 ✓${doneCount}${runCount ? ` ●${runCount}` : ''}${failCount ? ` ✗${failCount}` : ''}</span>`,
    experiments.length ? `<span class="goal-pill">实验 ${experiments.length}</span>` : '',
    bestExtExp?.externalMetric
      ? `<span class="goal-pill goal-pill-best">官方最佳：${escapeAttr(bestExtExp.id)} (${bestExtExp.externalMetric.score})</span>`
      : bestLocalExp?.localMetric
        ? `<span class="goal-pill">本地最佳：${escapeAttr(bestLocalExp.id)} (${bestLocalExp.localMetric.score})</span>`
        : best
          ? `<span class="goal-pill goal-pill-best">最佳：${escapeAttr(best.label)}${best.metric ? ` (${escapeAttr(best.metric)})` : ''}</span>`
          : '',
    expLedger?.calibrationRequired ? `<span class="goal-pill goal-pill-warn">⚠ 需校准评测</span>` : '',
  ].filter(Boolean).join('');

  const actionsHtml = [
    `<button type="button" class="goal-btn" data-goal-toggle="1">${expanded ? '收起看板 ▴' : (experiments.length ? `看板 / 实验(${experiments.length}) ▾` : '任务板 ▾')}</button>`,
    isRunning
      ? `<button type="button" class="goal-btn" data-goal-pause="batch" ${goal.pauseAfterBatch ? 'disabled' : ''}>${goal.pauseAfterBatch ? '本批后将暂停' : '本批后暂停'}</button>`
      : '',
    isPaused
      ? `<button type="button" class="goal-btn goal-btn-primary" data-goal-resume="1">继续推进</button>`
      : '',
    isRunning || isPaused
      ? `<button type="button" class="goal-btn goal-btn-danger" data-goal-stop="1">停止</button>`
      : `<button type="button" class="goal-btn" data-goal-hide="1">关闭</button>`,
  ].filter(Boolean).join('');

  const calibrationBannerHtml = expLedger?.calibrationRequired
    ? `<div class="goal-bar-calibration">⚠ 评测偏差预警：${escapeAttr(expLedger.calibrationReason || '检测到本地提升但外部回执下降，已锁定官方最佳。')}</div>`
    : '';

  let noticeHtml = '';
  if (isPaused) {
    const reasonText = wait
      ? [wait.reason, wait.expId,
          wait.timeoutAt && '截止 ' + new Date(wait.timeoutAt).toLocaleString()].filter(Boolean).join(' · ')
      : goal.waitingQuestion
      ? `需要补充：${goal.waitingQuestion}`
      : (goal.pauseReason || '自主目标已暂停，可补充要求后继续推进。');
    const turnsExhausted = (goal.budget?.turnsUsed ?? 0) >= (goal.budget?.maxTurns ?? 0);
    const timeExhausted = (goal.budget?.elapsedMs ?? 0) >= (goal.budget?.maxDurationMs ?? 0);
    const defaultAddTurns = turnsExhausted ? 8 : 0;
    const defaultAddMinutes = timeExhausted ? 30 : 0;
    noticeHtml = `
      <div class="goal-bar-notice">
        <span>${escapeAttr(reasonText)}</span>
        ${wait ? '<span data-wait-mode>' + (wait.autoResume && !timedOut && !turnsExhausted && !timeExhausted ? '允许匹配回执自动续跑' : '需手动继续') + '</span>' : ''}
        ${wait && experiments.length ? '<button type="button" class="goal-btn" data-open-receipt>录入回执</button>' : ''}
        <div class="goal-resume-row">
          <input type="text" class="goal-resume-input" data-goal-resume-note="1" placeholder="可选：输入补充信息或新要求，直接带入下一轮..." />
          <label class="goal-extend-field ${turnsExhausted ? 'exhausted' : ''}" title="追加回合数">
            <span>+回合</span>
            <input type="number" min="0" max="64" value="${defaultAddTurns}" data-goal-add-turns="1" />
          </label>
          <label class="goal-extend-field ${timeExhausted ? 'exhausted' : ''}" title="追加时长（分钟）">
            <span>+分钟</span>
            <input type="number" min="0" max="480" value="${defaultAddMinutes}" data-goal-add-minutes="1" />
          </label>
          <button type="button" class="goal-btn goal-btn-primary" data-goal-resume-with-note="1">${goal.waitingQuestion ? '回复并继续' : '带回复继续'}</button>
        </div>
      </div>`;
  } else if (isRunning) {
    noticeHtml = `
      <div class="goal-bar-notice">
        <span>主理人：${escapeAttr(agentName(goal.leadId))} · 权限：${goal.allowWrite ? '串行写入+验证' : '只读/验证'} · 运行中在下方聊天框直接发送即可实时插话纠偏</span>
      </div>`;
  } else if (isTerminal && goal.stopReason) {
    noticeHtml = `
      <div class="goal-bar-notice">
        <span>${escapeAttr(goal.stopReason)}</span>
      </div>`;
  }

  let drawerHtml = '';
  if (expanded) {
    const tabsHtml = experiments.length > 0
      ? `
        <div class="goal-drawer-tabs" role="tablist">
          <button type="button" class="goal-tab-btn ${activeTab === 'board' ? 'active' : ''}" data-goal-tab="board" role="tab">任务与黑板</button>
          <button type="button" class="goal-tab-btn ${activeTab === 'experiments' ? 'active' : ''}" data-goal-tab="experiments" role="tab">实验对比表 (${experiments.length})</button>
        </div>`
      : '';

    if (activeTab === 'experiments' && experiments.length > 0) {
      const rowsHtml = [...experiments].reverse().map((e) => {
        const badges = [
          expLedger?.bestExternalExpId === e.id ? '★官方最佳' : '',
          expLedger?.bestLocalExpId === e.id ? '☆本地最佳' : '',
          e.divergenceDetected ? '⚠方向背离' : '',
        ].filter(Boolean).join(' ');
        const statusCls = e.divergenceDetected ? 'divergent' : e.status;
        const canPromote = Boolean(e.isolated && e.candidateOid && !e.divergenceDetected && e.status !== 'promoted' && !isRunning);
        const canReject = Boolean(e.status !== 'promoted' && e.status !== 'rejected');
        return `
          <tr>
            <td><strong>${escapeAttr(e.id)}</strong> <span class="goal-kind-tag ${e.isolated ? 'write' : ''}">${e.isolated ? 'Worktree' : '主区'}</span></td>
            <td data-proof="${escapeAttr(e.verification?.id || '')}">${escapeAttr(e.title)}${renderEvidence(e.verification?.evidence)}${renderEvidence(e.externalMetric?.evidence)}${e.diffStat ? `<div class="goal-task-meta">${escapeAttr(e.diffStat)}</div>` : ''}</td>
            <td>${e.localMetric ? escapeAttr(String(e.localMetric.score)) : '-'}</td>
            <td>${e.externalMetric ? `<strong>${escapeAttr(String(e.externalMetric.score))}</strong>` : '-'}</td>
            <td><span class="goal-exp-status ${escapeAttr(statusCls)}">${escapeAttr(EXP_STATUS_LABEL[e.status] || e.status)}</span>${badges ? `<div class="goal-task-meta">${escapeAttr(badges)}</div>` : ''}</td>
            <td>
              ${e.baseOid && e.candidateOid ? `<button type="button" class="goal-btn" data-exp-diff="${escapeAttr(e.id)}">Diff</button>` : ''}
              ${canPromote ? `<button type="button" class="goal-btn goal-btn-primary" data-exp-promote="${escapeAttr(e.id)}">合并主线</button>` : ''}
              ${e.divergenceDetected || ['failed','rejected'].includes(e.status) ? `<button type="button" class="goal-btn" data-exp-dead="${escapeAttr(e.id)}">记为死胡同</button>` : ''}
              ${canReject ? `<button type="button" class="goal-btn" data-exp-reject="${escapeAttr(e.id)}">淘汰</button>` : ''}
            </td>
          </tr>`;
      }).join('');

      const diffBoxHtml = state.goalOpenDiffExpId
        ? `
          <div class="goal-diff-box">
            <div class="goal-diff-head">
              <span>实验 ${escapeAttr(state.goalOpenDiffExpId)} 相对基线差异</span>
              <button type="button" class="goal-btn" data-exp-diff-close="1">关闭差异</button>
            </div>
            <pre class="goal-diff-pre">${escapeAttr(state.goalDiffText || '加载中...')}</pre>
          </div>`
        : '';

      drawerHtml = `
        ${tabsHtml}
        <div class="goal-exp-pane">
          <div class="goal-receipt-form">
            <span>录入外部回执：</span>
            <select data-receipt-exp="1">
              ${experiments.map((e) => `<option value="${escapeAttr(e.id)}" ${wait?.expId === e.id ? 'selected' : ''}>${escapeAttr(e.id)} · ${escapeAttr(e.title)}</option>`).join('')}
            </select>
            <input type="number" step="any" class="goal-receipt-score" data-receipt-score="1" placeholder="官方分数" />
            <input type="text" class="goal-receipt-note" data-receipt-note="1" placeholder="可选：回执说明或编号..." />
            <button type="button" class="goal-btn" data-receipt-submit="0">仅录入回执</button>
            ${isPaused ? `<button type="button" class="goal-btn goal-btn-primary" data-receipt-submit="1">录入并续跑</button>` : ''}
          </div>
          <table class="goal-exp-table">
            <thead>
              <tr><th>实验</th><th>标题与变更</th><th>本地分</th><th>官方分</th><th>状态</th><th>操作</th></tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
          ${diffBoxHtml}
        </div>`;
    } else {
      const tasksHtml = tasks.length
        ? tasks.slice(-20).map((t) => {
            const proof = t.verificationId && state.messages.find(m => m.meta?.verification?.id === t.verificationId);
            const who = t.kind === 'verify' ? `验证器:${t.verifierId}` : agentName(t.assigneeId);
            const ref = t.resultSeq ? ` · #${String(t.resultSeq).padStart(3, '0')}` : '';
            const expTag = t.experimentId ? ` <span class="goal-kind-tag">${escapeAttr(t.experimentId)}</span>` : '';
            const detail = t.error ? `失败：${t.error}` : (t.resultExcerpt || '');
            return `
              <div class="goal-task-item">
                <span class="goal-task-icon ${escapeAttr(t.status)}">${TASK_ICON[t.status] || '○'}</span>
                <div class="goal-task-body" data-proof="${escapeAttr(t.verificationId || '')}">
                  <div class="goal-task-top">
                    <strong>${escapeAttr(t.id)}</strong>
                    <span class="goal-kind-tag ${escapeAttr(t.kind)}">${KIND_LABEL[t.kind] || t.kind}${t.isolated ? '·WT' : ''}</span>
                    ${expTag}
                    <span>${escapeAttr(t.title)}</span>
                  </div>
                  ${renderEvidence(proof?.meta?.verification?.evidence)}
                  <div class="goal-task-meta">${escapeAttr(who)}${escapeAttr(ref)}${detail ? ` · ${escapeAttr(detail)}` : ''}</div>
                </div>
              </div>`;
          }).join('')
        : '<div class="goal-task-meta">主理人尚未派发任务</div>';

      const bb = goal.blackboard || {};
      const falsifiedHtml = (bb.falsified || []).length
        ? `<ul class="goal-bb-list">${bb.falsified.slice(-8).map((f) => `<li>× ${escapeAttr(f.direction)}（${escapeAttr(f.evidenceRef)}）</li>`).join('')}</ul>`
        : '<div class="goal-task-meta">暂无</div>';
      const hypoHtml = (bb.hypotheses || []).length
        ? `<ul class="goal-bb-list">${bb.hypotheses.map((h) => `<li>○ ${escapeAttr(h)}</li>`).join('')}</ul>`
        : '<div class="goal-task-meta">暂无</div>';
      const blockerHtml = (bb.blockers || []).length
        ? `<ul class="goal-bb-list">${bb.blockers.map((b) => `<li>! ${escapeAttr(b)}</li>`).join('')}</ul>`
        : '';

      drawerHtml = `
        ${tabsHtml}
        <div class="goal-drawer">
          <div>
            <div class="goal-section-title">任务板（系统事实 · ${tasks.length}）</div>
            <div class="goal-task-list">${tasksHtml}</div>
          </div>
          <div>
            <div class="goal-section-title">主理人黑板</div>
            <div class="goal-bb-block">
              <div class="goal-bb-row"><strong>目标：</strong>${escapeAttr(goal.goal)}</div>
              <div class="goal-bb-row"><strong>最佳版本：</strong>${best ? `${escapeAttr(best.label)}${best.metric ? ` · ${escapeAttr(best.metric)}` : ''}${best.ref ? ` (${escapeAttr(best.ref)})` : ''}` : '尚未建立'}</div>
              <div class="goal-bb-row"><strong>已证伪方向：</strong>${falsifiedHtml}</div>
              <div class="goal-bb-row"><strong>待验证假设：</strong>${hypoHtml}</div>
              ${blockerHtml ? `<div class="goal-bb-row"><strong>当前阻塞：</strong>${blockerHtml}</div>` : ''}
              ${goal.lastVerification ? `<div class="goal-bb-row"><strong>最近验证：</strong>${escapeAttr(goal.lastVerification.name)} · ${goal.lastVerification.ok ? '通过' : '失败'}${goal.lastVerification.stale ? '（已过期）' : ''}</div>` : ''}
              <div class="goal-bb-row"><strong>时间预算：</strong>已用 ${formatDurationMinutes(goal.budget?.elapsedMs)} / ${formatDurationMinutes(goal.budget?.maxDurationMs)}</div>
            </div>
          </div>
        </div>`;
    }
  }

  bar.innerHTML = `
    <div class="goal-bar-head">
      <div class="goal-bar-left">
        <span class="goal-status-dot ${escapeAttr(goal.status)}"></span>
        <span class="goal-bar-title" title="${escapeAttr(goal.title)}">${escapeAttr(goal.title)}</span>
        <div class="goal-bar-pills">${pillsHtml}</div>
      </div>
      <div class="goal-bar-actions">${actionsHtml}</div>
    </div>
    ${calibrationBannerHtml}
    ${noticeHtml}
    ${drawerHtml}
  `;
  bar.classList.remove('hidden');

  for (const host of bar.querySelectorAll('[data-proof]')) {
    if (!host.dataset.proof) continue;
    const message = state.messages.find(m => m.meta?.verification?.id === host.dataset.proof);
    if (message?.images?.length) renderMessageImages(host, message);
  }
  bar.querySelector('[data-open-receipt]')?.addEventListener('click', () => {
    state.goalExpanded = true;
    state.goalTab = 'experiments';
    renderGoalSupervisorBar();
    bar.querySelector('[data-receipt-score]')?.focus();
  });
  bar.querySelector('[data-goal-toggle]')?.addEventListener('click', () => {
    state.goalExpanded = !state.goalExpanded;
    renderGoalSupervisorBar();
  });

  bar.querySelectorAll('[data-goal-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.goalTab = btn.dataset.goalTab || 'board';
      renderGoalSupervisorBar();
    });
  });

  bar.querySelectorAll('[data-exp-dead]').forEach(btn => {
    btn.onclick = () => {
      const exp = experiments.find(e => e.id === btn.dataset.expDead);
      if (exp) rememberDeadEnd(exp.title, (exp.rejectedReason || exp.divergenceNote ||
        (exp.verification?.ok === false && exp.verification.summary) || '').slice(0, 500),
        exp.files || [], { goalId: goal.id, expId: exp.id });
    };
  });
  bar.querySelectorAll('[data-exp-diff]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const expId = btn.dataset.expDiff;
      state.goalOpenDiffExpId = expId;
      state.goalDiffText = '正在读取差异...';
      renderGoalSupervisorBar();
      try {
        const res = await apiFetch(`/api/goal/experiment/diff?expId=${encodeURIComponent(expId)}`);
        state.goalDiffText = res.diff || '（无差异）';
        renderGoalSupervisorBar();
      } catch (err) {
        state.goalDiffText = `读取失败：${err.message}`;
        renderGoalSupervisorBar();
      }
    });
  });

  bar.querySelector('[data-exp-diff-close]')?.addEventListener('click', () => {
    state.goalOpenDiffExpId = null;
    state.goalDiffText = '';
    renderGoalSupervisorBar();
  });

  bar.querySelectorAll('[data-exp-promote]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const expId = btn.dataset.expPromote;
      btn.disabled = true;
      try {
        await apiFetch('/api/goal/experiment/promote', {
          method: 'POST',
          body: JSON.stringify({ expId }),
        });
        toast(`实验 ${expId} 已合并到主线`);
      } catch (err) {
        btn.disabled = false;
        toast(err.message, 'error');
      }
    });
  });

  bar.querySelectorAll('[data-exp-reject]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const expId = btn.dataset.expReject;
      btn.disabled = true;
      try {
        await apiFetch('/api/goal/experiment/reject', {
          method: 'POST',
          body: JSON.stringify({ expId, reason: '用户在实验对比表中淘汰' }),
        });
      } catch (err) {
        btn.disabled = false;
        toast(err.message, 'error');
      }
    });
  });

  bar.querySelectorAll('[data-receipt-submit]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const expId = bar.querySelector('[data-receipt-exp]')?.value || '';
      const rawScore = bar.querySelector('[data-receipt-score]')?.value;
      const score = Number(rawScore);
      const note = bar.querySelector('[data-receipt-note]')?.value?.trim() || '';
      if (!expId || rawScore === '' || !Number.isFinite(score)) {
        toast('请选择实验并输入有效的数值分数', 'error');
        return;
      }
      const resume = btn.dataset.receiptSubmit === '1';
      const addTurns = Number(bar.querySelector('[data-goal-add-turns]')?.value || 0);
      const addMinutes = Number(bar.querySelector('[data-goal-add-minutes]')?.value || 0);
      btn.disabled = true;
      try {
        const res = await apiFetch('/api/goal/receipt', {
          method: 'POST',
          body: JSON.stringify({
            goalId: goal.id, sessionId: state.sessionId, expId,
            score,
            ...(note ? { note } : {}),
            resume,
            ...(resume && addTurns > 0 ? { addTurns } : {}),
            ...(resume && addMinutes > 0 ? { addMinutes } : {}),
          }),
        });
        btn.disabled = false;
        if (res?.autoResumeSkippedReason === 'room_busy') toast('回执已记录，讨论室忙碌，请稍后手动继续。');
        else if (res?.outcome?.message) toast(res.outcome.message);
      } catch (err) {
        btn.disabled = false;
        toast(err.message, 'error');
      }
    });
  });

  bar.querySelector('[data-goal-pause]')?.addEventListener('click', async () => {
    try {
      await apiFetch('/api/goal/pause', { method: 'POST', body: JSON.stringify({ immediate: false }) });
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  const resumeWithNote = async (note) => {
    const addTurns = Number(bar.querySelector('[data-goal-add-turns]')?.value || 0);
    const addMinutes = Number(bar.querySelector('[data-goal-add-minutes]')?.value || 0);
    const payload = {
      ...(note ? { note } : {}),
      ...(addTurns > 0 ? { addTurns } : {}),
      ...(addMinutes > 0 ? { addMinutes } : {}),
    };
    try {
      await apiFetch('/api/goal/resume', { method: 'POST', body: JSON.stringify(payload) });
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  bar.querySelector('[data-goal-resume]')?.addEventListener('click', () => {
    const input = bar.querySelector('[data-goal-resume-note]');
    void resumeWithNote(input?.value?.trim() || '');
  });

  bar.querySelector('[data-goal-resume-with-note]')?.addEventListener('click', () => {
    const input = bar.querySelector('[data-goal-resume-note]');
    void resumeWithNote(input?.value?.trim() || '');
  });

  bar.querySelector('[data-goal-stop]')?.addEventListener('click', async () => {
    try {
      await apiFetch('/api/goal/stop', { method: 'POST', body: JSON.stringify({}) });
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  bar.querySelector('[data-goal-hide]')?.addEventListener('click', () => {
    dismissGoalBar(state.sessionId, goal.id);
    renderGoalSupervisorBar();
  });
}

function resolveProposalStatus(proposal) {
  const live = state.goal?.pendingProposal;
  if (live && live.id === proposal.id) return live.status;
  return proposal.status || 'dismissed';
}

export function openGoalStart(report) {
  const agents = getRoomAgents().filter(a => state.readOnlyMemberIds?.includes(a.id));
  if (!agents.length || state.isBusy || ['paused','running'].includes(state.goal?.activeGoal?.status))
    return toast('请先确认有空闲的只读成员且没有待处理目标');
  const dialog = document.createElement('dialog');
  dialog.className = 'goal-start-dialog';
  dialog.setAttribute('aria-label', '确认自主推进');
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  const proposal = {
    id: 'manual', title: report ? '修复并验证 ' + report.name : '自主推进',
    goal: report ? ('定位并修复「' + report.name + '」连续失败的问题，重新验证。最近失败摘要（仅作参考）' +
      JSON.stringify(report.summary || '').slice(0, 450)) : '',
    status: 'pending', verifierId: report?.verifierId, leadId: agents[0].id,
    memberIds: getRoomAgents().filter(a => a.id !== agents[0].id).map(a => a.id),
    maxTurns: 16, maxDurationMinutes: 60, allowWrite: false,
  };
  renderGoalProposalCard(dialog, { meta: { goalProposal: proposal } }, true);
  dialog.showModal();
}

export function renderGoalProposalCard(card, msg, direct = false) {
  const epoch = state.epoch;
  const sessionId = state.sessionId;
  const proposal = msg.meta?.goalProposal;
  if (!proposal) return;

  const existing = card.querySelector('.goal-proposal-card');
  if (existing) existing.remove();

  const status = resolveProposalStatus(proposal);
  const isPending = status === 'pending';
  const box = document.createElement('div');
  box.className = 'goal-proposal-card';
  box.dataset.proposalId = proposal.id;

  const statusText =
    status === 'accepted' ? '已启动自主推进'
      : status === 'dismissed' ? '已忽略（普通讨论）'
        : '等待确认';

  const membersText = (proposal.memberIds || []).map(agentName).join('、') || '仅主理人';
  const roomAgents = getRoomAgents().filter(a => state.readOnlyMemberIds?.includes(a.id));
  const verifiers = state.verifiers || [];
  const roomAllowsWrite = state.config?.permissionMode !== 'read-only';

  box.innerHTML = `
    <div class="goal-proposal-head">
      <span class="goal-proposal-title">自主推进提议 · ${escapeAttr(proposal.title)}</span>
      <span class="goal-proposal-status ${escapeAttr(status)}">${statusText}</span>
    </div>
    ${direct ? '<label class="goal-field">目标<textarea data-gp-goal rows="4" maxlength="800"></textarea></label>' :
      `<div class="goal-proposal-desc">${escapeAttr(proposal.goal)}</div>`}
    <div class="goal-proposal-meta">
      <span>主理人：${escapeAttr(agentName(proposal.leadId))}</span>
      <span>成员：${escapeAttr(membersText)}</span>
      <span>权限：${proposal.allowWrite ? '串行改代码+验证' : '仅只读+验证'}</span>
      <span>预算：${proposal.maxTurns} 回合 / ${proposal.maxDurationMinutes} 分钟</span>
      ${proposal.firstStep ? `<span>首步：${escapeAttr(proposal.firstStep)}</span>` : ''}
    </div>
    ${isPending ? `
      <div class="goal-proposal-config ${direct ? '' : 'hidden'}" data-gp-config="1">
        <label class="goal-field">
          <span>主理人</span>
          <select data-gp-lead="1">
            ${roomAgents.map((a) => `<option value="${escapeAttr(a.id)}" ${a.id === proposal.leadId ? 'selected' : ''}>${escapeAttr(a.name)}</option>`).join('')}
          </select>
        </label>
        <label class="goal-field">
          <span>最大回合</span>
          <input type="number" min="2" max="64" value="${proposal.maxTurns}" data-gp-turns="1" />
        </label>
        <label class="goal-field">
          <span>时长上限（分钟）</span>
          <input type="number" min="5" max="480" value="${proposal.maxDurationMinutes}" data-gp-mins="1" />
        </label>
        ${verifiers.length ? `
          <label class="goal-field">
            <span>结案必过验证器（可选）</span>
            <select data-gp-verifier="1">
              <option value="">不强制</option>
              ${verifiers.map((v) => `<option value="${escapeAttr(v.id)}" ${v.id === proposal.verifierId ? 'selected' : ''}>${escapeAttr(v.name)}</option>`).join('')}
            </select>
          </label>
        ` : ''}
        ${direct ? `<label class="goal-field">实验指标（可选）
          <input data-gp-metric maxlength="80" placeholder="与验证器指标名称一致" />
        </label>
        <label class="goal-field" data-direction hidden>优化方向
          <select data-gp-direction><option value="max">越大越好</option><option value="min">越小越好</option></select>
        </label>` : ''}
        <label class="goal-field goal-field-check">
          <input type="checkbox" data-gp-write="1" ${proposal.allowWrite && roomAllowsWrite ? 'checked' : ''} ${roomAllowsWrite ? '' : 'disabled'} />
          <span>允许串行改代码${roomAllowsWrite ? '' : '（当前房间只读）'}</span>
        </label>
      </div>
      <label class="goal-field goal-field-check" data-review-option hidden>
        <input type="checkbox" data-gp-review />
        <span>启动前做一次红队实验前审（只读，消耗 1 回合）</span>
      </label>
      <div class="goal-proposal-actions">
        <button type="button" class="goal-btn goal-btn-primary" data-gp-accept="1">确认自主推进</button>
        <button type="button" class="goal-btn" data-gp-customize="1">调整预算/权限</button>
        <button type="button" class="goal-btn" data-gp-dismiss="1">仅普通讨论</button>
      </div>
    ` : ''}
  `;

  if (isPending) {
    const cfgPanel = box.querySelector('[data-gp-config]');
    const lead = box.querySelector('[data-gp-lead]');
    const write = box.querySelector('[data-gp-write]');
    const review = box.querySelector('[data-gp-review]');
    const metric = box.querySelector('[data-gp-metric]');
    const refreshReview = () => {
      if (metric) box.querySelector('[data-direction]').hidden = !metric.value.trim();
      const eligible = roomAgents.some(a => a.id !== lead.value &&
        (direct || [proposal.leadId, ...proposal.memberIds].includes(a.id)));
      const show = eligible && (write.checked || Boolean(metric?.value.trim() || proposal.metricName));
      box.querySelector('[data-review-option]').hidden = !show;
      if (!show) review.checked = false;
    };
    if (metric) metric.oninput = refreshReview;
    write.onchange = lead.onchange = refreshReview;
    refreshReview();
    if (direct) {
      box.querySelector('[data-gp-goal]').value = proposal.goal;
      box.querySelector('[data-gp-customize]').remove();
      box.querySelector('[data-gp-dismiss]').textContent = '取消';
      box.querySelector('.goal-proposal-meta').textContent = '参与范围 · 当前讨论室全体成员';
    }
    box.querySelector('[data-gp-customize]')?.addEventListener('click', () => {
      cfgPanel?.classList.toggle('hidden');
    });

    box.querySelector('[data-gp-accept]')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      try {
        const leadId = box.querySelector('[data-gp-lead]')?.value || proposal.leadId;
        const maxTurns = Number(box.querySelector('[data-gp-turns]')?.value) || proposal.maxTurns;
        const maxDurationMinutes = Number(box.querySelector('[data-gp-mins]')?.value) || proposal.maxDurationMinutes;
        const allowWrite = Boolean(box.querySelector('[data-gp-write]')?.checked);
        const verifierEl = box.querySelector('[data-gp-verifier]');
        const verifierId = verifierEl ? verifierEl.value : (proposal.verifierId || '');
        if (state.epoch !== epoch || state.sessionId !== sessionId) throw Error('讨论室已切换，请重新打开');
        const goal = box.querySelector('[data-gp-goal]')?.value.trim();
        if (direct && !goal) throw Error('请填写自主推进目标');
        await apiFetch(direct ? '/api/goal/start' : '/api/goal/accept', {
          method: 'POST',
          body: JSON.stringify({
            ...(direct ? { goal, sessionId } : { proposalId: proposal.id }),
            preMortem: review.checked,
            ...(metric?.value.trim() ? { metricName: metric.value.trim(), metricDirection: box.querySelector('[data-gp-direction]').value } : {}),
            leadId,
            maxTurns,
            maxDurationMinutes,
            allowWrite,
            verifierId,
          }),
        });
        if (direct) card.close();
      } catch (err) {
        btn.disabled = false;
        toast(err.message, 'error');
      }
    });

    box.querySelector('[data-gp-dismiss]')?.addEventListener('click', async () => {
      try {
        if (direct) return card.close();
        await apiFetch('/api/goal/dismiss', {
          method: 'POST',
          body: JSON.stringify({ proposalId: proposal.id }),
        });
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  card.appendChild(box);
}

export function syncGoalProposalCards() {
  const cards = el.timeline?.querySelectorAll('.goal-proposal-card[data-proposal-id]') || [];
  for (const box of cards) {
    const pid = box.dataset.proposalId;
    const msgCard = box.closest('.msg-card');
    if (!pid || !msgCard) continue;
    const msgId = msgCard.dataset.msgId;
    const msg = (state.messages || []).find((m) => m.id === msgId);
    if (msg) renderGoalProposalCard(msgCard, msg);
  }
}
