import type {
  ExperimentLedger,
  ExperimentRecord,
  ExternalReceiptInput,
  GoalState,
  MetricDirection,
} from './goal-types.js';

export function ensureExperimentLedger(goal: GoalState): ExperimentLedger {
  if (!goal.experiments) {
    goal.experiments = {
      direction: 'max',
      receiptIds: [],
      records: [],
    };
  }
  return goal.experiments;
}

export function nextExperimentId(ledger: ExperimentLedger): string {
  const num = ledger.records.length + 1;
  return `exp-${String(num).padStart(2, '0')}`;
}

export function isScoreBetter(next: number, prev: number, direction: MetricDirection): boolean {
  if (!Number.isFinite(next) || !Number.isFinite(prev)) return false;
  return direction === 'min' ? next < prev : next > prev;
}

export function getBestLocalExperiment(ledger: ExperimentLedger): ExperimentRecord | undefined {
  return ledger.bestLocalExpId ? ledger.records.find((r) => r.id === ledger.bestLocalExpId) : undefined;
}

export function getBestExternalExperiment(ledger: ExperimentLedger): ExperimentRecord | undefined {
  return ledger.bestExternalExpId ? ledger.records.find((r) => r.id === ledger.bestExternalExpId) : undefined;
}

/**
 * Record a local benchmark score for an experiment.
 * Dual-track invariant: local metrics NEVER overwrite `bestExternalExpId` or official best.
 */
export function recordLocalMetric(
  ledger: ExperimentLedger,
  expId: string,
  score: number,
  options?: { readonly label?: string; readonly note?: string; readonly now?: number },
): { readonly ok: boolean; readonly improvedLocal: boolean; readonly error?: string } {
  if (!Number.isFinite(score)) {
    return { ok: false, improvedLocal: false, error: '本地指标分数必须是有限数值。' };
  }
  const exp = ledger.records.find((r) => r.id === expId);
  if (!exp) {
    return { ok: false, improvedLocal: false, error: `未找到实验记录 ${expId}。` };
  }
  const now = options?.now ?? Date.now();
  exp.localMetric = {
    score,
    ...(options?.label ? { label: options.label } : {}),
    ...(options?.note ? { note: options.note } : {}),
    recordedAt: now,
  };
  exp.updatedAt = now;

  const prevBest = getBestLocalExperiment(ledger);
  const reference = prevBest?.localMetric?.score ?? ledger.baselineLocalScore;
  const improvedLocal = reference === undefined || isScoreBetter(score, reference, ledger.direction);
  if (improvedLocal) {
    ledger.bestLocalExpId = exp.id;
  }
  return { ok: true, improvedLocal };
}

export interface ExternalReceiptOutcome {
  readonly ok: boolean;
  readonly duplicate?: boolean;
  readonly improvedExternal?: boolean;
  readonly divergenceDetected?: boolean;
  readonly message: string;
  readonly error?: string;
}

/**
 * Record an external/official receipt against a specific experiment ID.
 * - Deduplicates by `receiptId` (or identical expId+score when no new receiptId is provided).
 * - Dual-track V22 anti-pollution guard: if local score improved over baseline while external
 *   score regressed compared to the current external best/baseline, locks the official best,
 *   rejects the divergent candidate, and raises `calibrationRequired`.
 */
export function recordExternalReceipt(
  ledger: ExperimentLedger,
  input: ExternalReceiptInput,
  now = Date.now(),
): ExternalReceiptOutcome {
  if (!Number.isFinite(input.score)) {
    return { ok: false, message: '', error: '外部回执分数必须是有限数值。' };
  }
  const exp = ledger.records.find((r) => r.id === input.expId);
  if (!exp) {
    return { ok: false, message: '', error: `未找到候选实验 ${input.expId}，无法绑定外部回执。` };
  }

  const dedupeKey = input.receiptId?.trim()
    ? `rid:${input.receiptId.trim()}`
    : `exp:${exp.id}:${input.score}`;
  if (ledger.receiptIds.includes(dedupeKey)) {
    return {
      ok: true,
      duplicate: true,
      message: `实验 ${exp.id} 的相同外部回执已记录（已去重，未重复计数）。`,
    };
  }
  ledger.receiptIds.push(dedupeKey);
  if (ledger.receiptIds.length > 200) {
    ledger.receiptIds = ledger.receiptIds.slice(-200);
  }

  exp.externalMetric = {
    score: input.score,
    ...(input.evidence ? { evidence: input.evidence } : {}),
    ...(input.label?.trim() ? { label: input.label.trim() } : {}),
    ...(input.note?.trim() ? { note: input.note.trim() } : {}),
    ...(input.receiptId?.trim() ? { receiptId: input.receiptId.trim() } : {}),
    recordedAt: now,
  };
  exp.updatedAt = now;

  const prevExtBest = getBestExternalExperiment(ledger);
  const extReference = prevExtBest?.externalMetric?.score ?? ledger.baselineExternalScore;
  const improvedExternal = extReference === undefined || isScoreBetter(input.score, extReference, ledger.direction);
  const regressedExternal = extReference !== undefined && isScoreBetter(extReference, input.score, ledger.direction);

  // Check whether this candidate showed a local improvement over baseline or prior local best
  const localRef = ledger.baselineLocalScore;
  const localImproved =
    exp.localMetric !== undefined &&
    (ledger.bestLocalExpId === exp.id ||
      (localRef !== undefined && isScoreBetter(exp.localMetric.score, localRef, ledger.direction)));

  if (regressedExternal && localImproved) {
    exp.divergenceDetected = true;
    exp.divergenceNote = `本地指标 ${exp.localMetric!.score} 较基线提升，但外部回执 ${input.score} 低于当前官方最佳 ${extReference}`;
    exp.status = 'rejected';
    exp.rejectedReason = exp.divergenceNote;
    ledger.calibrationRequired = true;
    ledger.calibrationReason = `${exp.id} 出现“本地提升、外部下降”的方向背离（${exp.divergenceNote}），已锁定官方最佳并要求优先校准本地评测体系。`;
    return {
      ok: true,
      improvedExternal: false,
      divergenceDetected: true,
      message: ledger.calibrationReason,
    };
  }

  if (improvedExternal) {
    ledger.bestExternalExpId = exp.id;
    ledger.calibrationRequired = false;
    ledger.calibrationReason = undefined;
    exp.divergenceDetected = false;
    exp.divergenceNote = undefined;
    if (exp.status === 'pending_external' || exp.status === 'candidate') {
      exp.status = 'candidate';
    }
    return {
      ok: true,
      improvedExternal: true,
      divergenceDetected: false,
      message: `实验 ${exp.id} 外部回执 ${input.score}${extReference !== undefined ? ` 优于先前官方最佳 ${extReference}` : '（建立官方基线）'}，已更新为官方最佳候选。`,
    };
  }

  // External score did not improve (and no local divergence)
  exp.status = 'rejected';
  exp.rejectedReason = `外部回执 ${input.score} 未超过当前官方最佳 ${extReference}`;
  return {
    ok: true,
    improvedExternal: false,
    divergenceDetected: false,
    message: `实验 ${exp.id} 外部回执 ${input.score} 未超过当前官方最佳 ${extReference}，保留原官方最佳。`,
  };
}

/** Only a new receipt matching the active wait may wake a room. Never grant additional budget. */
export function evaluateExternalReceiptAutoResume(
  goal: GoalState, input: ExternalReceiptInput, outcome: { ok: boolean; duplicate?: boolean }, now = Date.now(),
): string | undefined {
  if (!outcome.ok || outcome.duplicate) return 'duplicate';
  if (input.goalId !== goal.id) return 'goal_mismatch';
  const wait = goal.externalWait;
  if (goal.status !== 'paused' || goal.pauseKind !== 'wait_external' || !wait) return 'not_waiting';
  if (!wait.autoResume) return 'disabled';
  if (!wait.expId || wait.expId !== input.expId) return 'experiment_mismatch';
  if (wait.timeoutAt !== undefined && now >= wait.timeoutAt) return 'timeout';
  if (goal.budget.turnsUsed >= goal.budget.maxTurns || goal.budget.elapsedMs >= goal.budget.maxDurationMs)
    return 'budget_exhausted';
  return undefined;
}
