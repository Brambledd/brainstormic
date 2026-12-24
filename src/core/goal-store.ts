import type { GoalState, SessionGoalSnapshot } from './goal-types.js';

export function cloneGoalSnapshot(snapshot: SessionGoalSnapshot): SessionGoalSnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as SessionGoalSnapshot;
}

/**
 * Normalize a persisted goal snapshot when a session is reloaded from disk
 * (e.g. after a server restart). Running goals never auto-resume silently;
 * they transition safely to `paused` while preserving accumulated budget.
 */
export function normalizeLoadedGoalSnapshot(snapshot: SessionGoalSnapshot | undefined): SessionGoalSnapshot {
  if (!snapshot || typeof snapshot !== 'object') return {};
  const copy = cloneGoalSnapshot(snapshot);
  const active = copy.activeGoal;
  if (active && active.status === 'running') {
    const now = Date.now();
    if (typeof active.budget.segmentStartedAt === 'number') {
      const delta = Math.max(0, now - active.budget.segmentStartedAt);
      active.budget.elapsedMs += delta;
      active.budget.segmentStartedAt = undefined;
    }
    for (const task of active.tasks) {
      if (task.status === 'running') {
        task.status = 'failed';
        task.finishedAt = now;
        task.error = '进程在任务完成前退出，状态未知，请核对后重派';
      }
    }
    if (active.experiments) {
      for (const exp of active.experiments.records) {
        if (exp.status === 'running') {
          exp.status = 'failed';
          exp.updatedAt = now;
        }
      }
    }
    active.status = 'paused';
    active.pauseKind = 'manual';
    active.externalWait = undefined;
    active.pauseAfterBatch = false;
    active.pauseReason = '服务重启或会话重新加载，已安全暂停。请核对进展后点击「继续推进」。';
    active.updatedAt = now;
  }
  if (active?.status === 'paused') active.pauseKind ??= active.waitingQuestion ? 'wait_human' : 'manual';
  return copy;
}

export function isGoalActive(goal: GoalState | undefined): boolean {
  return Boolean(goal && (goal.status === 'running' || goal.status === 'paused'));
}

export function getGoalElapsedMs(goal: GoalState, now = Date.now()): number {
  const activeDelta =
    goal.status === 'running' && typeof goal.budget.segmentStartedAt === 'number'
      ? Math.max(0, now - goal.budget.segmentStartedAt)
      : 0;
  return goal.budget.elapsedMs + activeDelta;
}

export function goalAttention(goal?: GoalState): import('./types.js').SessionGoalAttention | undefined {
  if (!goal || goal.status === 'aborted') return;
  const kind = goal.pauseKind ?? (goal.waitingQuestion ? 'wait_human' : 'manual');
  const status = goal.status === 'paused' && (kind === 'wait_human' || kind === 'wait_external') ? kind : goal.status;
  return {
    goalId: goal.id, title: goal.title, status, updatedAt: goal.updatedAt,
    reason: goal.waitingQuestion || goal.pauseReason || goal.stopReason,
    ...(status === 'wait_external' ? { expId: goal.externalWait?.expId, timeoutAt: goal.externalWait?.timeoutAt } : {}),
  };
}
