import { evidenceSummary } from './verification-evidence.js';
import { randomUUID } from 'node:crypto';
import { truncateHeadTail } from './context.js';
import {
  DEFAULT_GOAL_MAX_MINUTES,
  DEFAULT_GOAL_MAX_TURNS,
  MAX_GOAL_MINUTES,
  MAX_GOAL_TURNS,
  formatGoalStateForPrompt,
  parseTeamOps, parsePreMortem,
} from './goal-ops.js';
import {
  ensureExperimentLedger,
  nextExperimentId,
  recordLocalMetric,
} from './goal-experiments.js';
import type {
  CreatedExperimentWorktree,
  ExperimentWorktreeEligibility,
  FinalizedExperimentSnapshot,
  PromoteExperimentResult,
} from './goal-worktree.js';
import { getGoalElapsedMs } from './goal-store.js';
import type {
  ExperimentRecord,
  GoalState,
  GoalTask,
  StartGoalInput,
  TeamBlackboardPatch,
  TeamExperimentOp,
  TeamTaskOp,
} from './goal-types.js';
import type { AgentConfig, Message, PermissionMode, TurnStatus, VerificationReport, VerifierConfig } from './types.js';

export interface GoalTurnInvocation {
  readonly agent: AgentConfig;
  readonly scenario: 'goal-lead' | 'goal-worker';
  readonly phase: string;
  readonly forceReadOnly: boolean;
  readonly taskInstruction: string;
  readonly goalStateBlock: string;
  readonly messageMeta: Record<string, unknown>;
  readonly snapshotTimeline?: boolean;
  readonly cwdOverride?: string;
  readonly signal: AbortSignal;
}

export interface GoalTurnResult {
  readonly agent: AgentConfig;
  readonly status: TurnStatus;
  readonly message?: Message;
  readonly error?: string;
  readonly changedFiles?: number;
}

export interface GoalControllerHost {
  readonly getEnabledAgents: () => AgentConfig[];
  readonly getPermissionMode: () => PermissionMode;
  readonly getVerifiers: () => VerifierConfig[];
  readonly supportsReadOnly: (agent: AgentConfig) => boolean;
  readonly runTurn: (invocation: GoalTurnInvocation) => Promise<GoalTurnResult>;
  readonly runVerifier: (verifierId: string, signal: AbortSignal, cwdOverride?: string) => Promise<VerificationReport>;
  readonly checkWorktreeEligibility?: () => Promise<ExperimentWorktreeEligibility>;
  readonly createWorktree?: (params: {
    readonly repoRoot: string;
    readonly goalId: string;
    readonly expId: string;
    readonly baseOid: string;
  }) => Promise<CreatedExperimentWorktree>;
  readonly finalizeWorktree?: (params: {
    readonly worktreePath: string;
    readonly expId: string;
    readonly title: string;
    readonly baseOid: string;
  }) => Promise<FinalizedExperimentSnapshot>;
  readonly promoteExperiment?: (params: {
    readonly candidateOid: string;
    readonly baseOid?: string;
  }) => Promise<PromoteExperimentResult>;
  readonly cleanupWorktree?: (params: {
    readonly worktreePath?: string;
    readonly branch?: string;
    readonly deleteBranch?: boolean;
  }) => Promise<void>;
  readonly addSystemMessage: (content: string, phase: string, meta?: Record<string, unknown>) => Message;
  readonly onGoalChange: (goal: GoalState) => void;
  readonly onNotice: (level: 'info' | 'warn' | 'error', text: string) => void;
  readonly now?: () => number;
}

const MAX_STAGNANT_ROUNDS = 3;

export function createInitialGoalState(
  input: StartGoalInput,
  agents: readonly AgentConfig[],
  permissionMode: PermissionMode,
  verifiers: readonly VerifierConfig[],
  now = Date.now(),
): GoalState {
  const enabled = agents.filter((a) => a.enabled);
  const lead = enabled.find((a) => a.id === input.leadId) ?? enabled[0];
  if (!lead) {
    throw new Error('当前讨论室没有可用成员，无法启动自主目标。');
  }
  const memberSet = new Set<string>();
  const requestedMembers = input.memberIds?.length
    ? input.memberIds
    : enabled.map((a) => a.id);
  for (const id of requestedMembers) {
    if (id !== lead.id && enabled.some((a) => a.id === id)) {
      memberSet.add(id);
    }
  }
  const maxTurns = Math.max(2, Math.min(MAX_GOAL_TURNS, Math.round(input.maxTurns ?? DEFAULT_GOAL_MAX_TURNS)));
  const maxMinutes = Math.max(5, Math.min(MAX_GOAL_MINUTES, Math.round(input.maxDurationMinutes ?? DEFAULT_GOAL_MAX_MINUTES)));
  const allowWrite = Boolean(input.allowWrite && permissionMode !== 'read-only');
  const verifierId = input.verifierId && verifiers.some((v) => v.id === input.verifierId)
    ? input.verifierId
    : undefined;

  const hasMetricConfig = Boolean(
    input.metricName ||
    input.metricDirection ||
    typeof input.targetScore === 'number' ||
    typeof input.baselineLocalScore === 'number' ||
    typeof input.baselineExternalScore === 'number',
  );

  return {
    id: `goal-${randomUUID().slice(0, 8)}`,
    title: input.title.trim().slice(0, 80) || '自主推进目标',
    goal: input.goal.trim().slice(0, 800),
    leadId: lead.id,
    memberIds: [...memberSet],
    ...(input.preMortem === true ? { preMortem: true } : {}),
    allowWrite,
    ...(verifierId ? { verifierId } : {}),
    status: 'running',
    round: 0,
    stagnantRounds: 0,
    tasks: [],
    blackboard: {
      falsified: [],
      hypotheses: [],
      blockers: [],
    },
    ...(hasMetricConfig
      ? {
          experiments: {
            ...(input.metricName ? { metricName: input.metricName } : {}),
            direction: input.metricDirection === 'min' ? 'min' : 'max',
            ...(typeof input.targetScore === 'number' && Number.isFinite(input.targetScore) ? { targetScore: input.targetScore } : {}),
            ...(typeof input.baselineLocalScore === 'number' && Number.isFinite(input.baselineLocalScore) ? { baselineLocalScore: input.baselineLocalScore } : {}),
            ...(typeof input.baselineExternalScore === 'number' && Number.isFinite(input.baselineExternalScore) ? { baselineExternalScore: input.baselineExternalScore } : {}),
            receiptIds: [],
            records: [],
          },
        }
      : {}),
    budget: {
      maxTurns,
      maxDurationMs: maxMinutes * 60_000,
      turnsUsed: 0,
      elapsedMs: 0,
      segmentStartedAt: now,
    },
    supervisorNotes: input.initialNote?.trim()
      ? [{ content: input.initialNote.trim(), createdAt: now }]
      : [],
    createdAt: now,
    updatedAt: now,
  };
}

function applyBlackboardPatch(goal: GoalState, patch: TeamBlackboardPatch | undefined, now: number): boolean {
  if (!patch) return false;
  let progressed = false;
  if (patch.best) {
    const prev = goal.blackboard.best;
    if (!prev || prev.label !== patch.best.label || prev.metric !== patch.best.metric || prev.ref !== patch.best.ref) {
      progressed = true;
    }
    goal.blackboard.best = { ...patch.best, updatedAt: now };
  }
  if (patch.addFalsified?.length) {
    const seen = new Set(goal.blackboard.falsified.map((f) => `${f.direction}::${f.evidenceRef}`));
    for (const item of patch.addFalsified) {
      const key = `${item.direction}::${item.evidenceRef}`;
      if (!seen.has(key)) {
        seen.add(key);
        goal.blackboard.falsified.push({ ...item, recordedAt: now });
        progressed = true;
      }
    }
    if (goal.blackboard.falsified.length > 24) {
      goal.blackboard.falsified = goal.blackboard.falsified.slice(-24);
    }
  }
  if (patch.nextHypotheses !== undefined) {
    goal.blackboard.hypotheses = [...patch.nextHypotheses];
  }
  if (patch.blockers !== undefined) {
    goal.blackboard.blockers = [...patch.blockers];
  }
  if (patch.notes !== undefined) {
    goal.blackboard.notes = patch.notes;
  }
  return progressed;
}

function applyTaskOps(goal: GoalState, ops: readonly TeamTaskOp[], round: number, now: number): void {
  for (const op of ops) {
    if (op.op === 'cancel') {
      const task = goal.tasks.find((t) => t.id === op.id);
      if (task && (task.status === 'pending' || task.status === 'running')) {
        task.status = 'canceled';
        task.finishedAt = now;
        if (op.reason) task.error = `已取消：${op.reason}`;
      }
    } else if (op.op === 'create') {
      goal.tasks.push({
        id: op.id,
        title: op.title,
        kind: op.kind,
        ...(op.assigneeId ? { assigneeId: op.assigneeId } : {}),
        ...(op.verifierId ? { verifierId: op.verifierId } : {}),
        ...(op.isolated ? { isolated: true } : {}),
        ...(op.experimentId ? { experimentId: op.experimentId } : {}),
        instruction: op.instruction,
        dependsOn: [...op.dependsOn],
        status: 'pending',
        round,
        createdAt: now,
      });
    }
  }
}

export class GoalController {
  private readonly host: GoalControllerHost;
  private readonly goal: GoalState;
  private readonly now: () => number;
  private stopMode: 'abort' | 'pause' | null = null;

  constructor(goal: GoalState, host: GoalControllerHost) {
    this.goal = goal;
    this.host = host;
    this.now = host.now ?? (() => Date.now());
  }

  requestPauseAfterBatch(): void {
    this.goal.pauseAfterBatch = true;
    this.goal.updatedAt = this.now();
    this.host.onGoalChange(this.goal);
  }

  markStopping(mode: 'abort' | 'pause'): void {
    this.stopMode = mode;
  }

  private remainingDurationMs(): number {
    return Math.max(0, this.goal.budget.maxDurationMs - getGoalElapsedMs(this.goal, this.now()));
  }

  private hasTurnBudget(needed = 1): boolean {
    return this.goal.budget.turnsUsed + needed <= this.goal.budget.maxTurns;
  }

  private finalizeSegmentClock(): void {
    const t = this.now();
    if (typeof this.goal.budget.segmentStartedAt === 'number') {
      this.goal.budget.elapsedMs += Math.max(0, t - this.goal.budget.segmentStartedAt);
      this.goal.budget.segmentStartedAt = undefined;
    }
    this.goal.updatedAt = t;
  }

  private commit(): void {
    this.goal.updatedAt = this.now();
    this.host.onGoalChange(this.goal);
  }

  private buildBatchRecap(tasks: readonly GoalTask[], agents: readonly AgentConfig[]): string {
    if (tasks.length === 0) return '';
    const nameOf = (id?: string) => agents.find((a) => a.id === id)?.name ?? id ?? '系统';
    const lines = ['[上一批委派任务回收结果（已全部 settle）]'];
    for (const t of tasks) {
      const who = t.kind === 'verify' ? `验证器:${t.verifierId}` : nameOf(t.assigneeId);
      const ref = t.resultSeq ? ` · 见 #${String(t.resultSeq).padStart(3, '0')}` : '';
      const statusText = t.status === 'completed' ? '成功' : t.status === 'canceled' ? '已取消' : '失败';
      const detail = t.error
        ? `错误：${t.error}`
        : t.resultExcerpt
          ? `摘要：${t.resultExcerpt}`
          : '无文本摘要';
      lines.push(`- ${t.id} [${t.kind}] ${who}（${t.title}）→ ${statusText}${ref}\n  ${detail}`);
    }
    return lines.join('\n');
  }

  async run(signal: AbortSignal): Promise<GoalState> {
    const goal = this.goal;
    goal.status = 'running';
    goal.pauseAfterBatch = false;
    goal.pauseReason = undefined;
    goal.externalWait = undefined;
    goal.pauseKind = undefined;
    goal.waitingQuestion = undefined;
    goal.budget.segmentStartedAt = this.now();
    this.commit();

    const durationController = new AbortController();
    const combinedSignal = AbortSignal.any([signal, durationController.signal]);
    const remainingMs = this.remainingDurationMs();
    let durationTimedOut = false;
    const timer = remainingMs > 0
      ? setTimeout(() => {
          durationTimedOut = true;
          durationController.abort();
        }, remainingMs)
      : undefined;
    timer?.unref();

    let lastBatchSettled: GoalTask[] = [];

    try {
      if (remainingMs <= 0) {
        durationTimedOut = true;
        goal.status = 'paused';
        goal.pauseKind = 'budget_time';
        goal.pauseReason = '已达到目标时间预算上限。';
        this.host.addSystemMessage(`自主目标「${goal.title}」已达到时间预算上限，自动暂停。`, 'goal:paused', {
          goalId: goal.id,
          reason: goal.pauseReason,
        });
        return goal;
      }

      while (!combinedSignal.aborted) {
        if (!this.hasTurnBudget(1)) {
          goal.status = 'paused';
          goal.pauseKind = 'budget_turns';
          goal.pauseReason = `已用完回合预算（${goal.budget.turnsUsed}/${goal.budget.maxTurns}）。`;
          this.host.addSystemMessage(
            `自主目标「${goal.title}」已达回合预算上限（${goal.budget.turnsUsed}/${goal.budget.maxTurns}），已暂停并保留当前最佳进展。`,
            'goal:paused',
            { goalId: goal.id, reason: goal.pauseReason },
          );
          break;
        }

        const agents = this.host.getEnabledAgents();
        const verifiers = this.host.getVerifiers();
        const lead = agents.find((a) => a.id === goal.leadId);
        if (!lead) {
          goal.status = 'failed';
          goal.stopReason = '主理人已不在当前讨论室中，自主推进终止。';
          this.host.addSystemMessage(goal.stopReason, 'goal:end', { goalId: goal.id, status: goal.status });
          break;
        }

        if (goal.preMortem && !goal.preMortemDone && goal.round === 0) {
          await this.reviewExperiment(agents, combinedSignal);
          if (combinedSignal.aborted || goal.status !== 'running') break;
          continue; // Recheck the remaining turn budget before planning.
        }
        goal.round += 1;
        this.commit();

        // 1. Lead planning / replanning turn (strictly read-only so planning never collides with writes)
        const recap = this.buildBatchRecap(lastBatchSettled, agents);
        const leadInstruction = [
          goal.round === 1 && goal.tasks.length === 0
            ? '这是自主推进的第 1 轮。请快速明确首步拆解并输出 <team-ops> 派发任务（可并行派发多个 read 任务，或安排依赖的 write / verify 任务）。'
            : '请吸收上方回收的任务结果、验证器证据和监督者插话，更新黑板并给出本轮 <team-ops> 裁决与后续任务。',
          recap,
        ].filter(Boolean).join('\n\n');

        const notesAtDispatch = goal.supervisorNotes.slice();
        let opsResult = await this.invokeLeadAndParse(lead, agents, verifiers, leadInstruction, combinedSignal, false);
        if (combinedSignal.aborted) break;

        // One deterministic retry if lead forgot or malformed <team-ops> and budget allows
        if (opsResult.error && this.hasTurnBudget(1) && !combinedSignal.aborted) {
          this.host.onNotice('warn', `主理人本轮控制块校验未通过（${opsResult.error}），正在请求修正一次。`);
          const repairInstruction = `上一轮输出的控制块未通过校验：${opsResult.error}。\n请仅补正并输出合法的 <team-ops> JSON 块，不要重复冗长正文。`;
          opsResult = await this.invokeLeadAndParse(lead, agents, verifiers, repairInstruction, combinedSignal, true);
          if (combinedSignal.aborted) break;
        }

        if (opsResult.error || !opsResult.ops) {
          goal.status = 'paused';
          goal.pauseKind = 'lead_error';
          goal.pauseReason = `主理人未输出有效调度指令（${opsResult.error ?? '未知原因'}），已暂停等待人工处理。`;
          this.host.addSystemMessage(goal.pauseReason, 'goal:paused', { goalId: goal.id, reason: goal.pauseReason });
          break;
        }

        // Consume supervisor notes that were visible to the lead in this planning round
        for (const note of notesAtDispatch) {
          if (note.consumedAtRound === undefined) note.consumedAtRound = goal.round;
        }

        const { ops } = opsResult;
        const bbProgressed = applyBlackboardPatch(goal, ops.blackboard, this.now());
        const expProgressed = ops.experiments?.length
          ? await this.applyExperimentOps(ops.experiments)
          : false;
        applyTaskOps(goal, ops.tasks, goal.round, this.now());
        this.commit();

        // 2. Evaluate lead decision
        if (ops.decision.action === 'abort') {
          goal.status = 'aborted';
          goal.stopReason = ops.decision.reason;
          goal.finalSummary = ops.decision.finalSummary;
          goal.completedAt = this.now();
          this.host.addSystemMessage(
            `自主目标「${goal.title}」已主动止损：${ops.decision.reason}${ops.decision.finalSummary ? `\n\n${ops.decision.finalSummary}` : ''}`,
            'goal:end',
            { goalId: goal.id, status: goal.status, reason: goal.stopReason },
          );
          break;
        }

        if (combinedSignal.aborted) break;
        if (ops.decision.action === 'wait_external') {
          const { expId, reason, waitTimeoutMinutes } = ops.decision;
          const requestedAt = this.now();
          const exp = goal.experiments?.records.find(e => e.id === expId);
          goal.status = 'paused';
          if (goal.pauseAfterBatch || !exp || !['candidate', 'pending_external'].includes(exp.status)) {
            goal.pauseKind = 'manual';
            goal.pauseAfterBatch = false;
            goal.pauseReason = '已暂停，请核对实验状态后继续。';
          } else {
            exp.status = 'pending_external';
            exp.updatedAt = requestedAt;
            goal.pauseKind = 'wait_external';
            goal.pauseReason = reason;
            goal.externalWait = {
              expId, reason, requestedAt, autoResume: ops.decision.autoResume !== false,
              ...(waitTimeoutMinutes ? { timeoutAt: requestedAt + waitTimeoutMinutes * 60_000 } : {}),
            };
          }
          this.host.addSystemMessage(
            goal.externalWait ? `等待外部评测 ${expId} · ${reason}` : goal.pauseReason,
            'goal:paused', { goalId: goal.id, pauseKind: goal.pauseKind, ...goal.externalWait },
          );
          break;
        }

        if (ops.decision.action === 'wait_human') {
          goal.status = 'paused';
          goal.pauseKind = 'wait_human';
          goal.waitingQuestion = ops.decision.question;
          goal.pauseReason = ops.decision.reason;
          this.host.addSystemMessage(
            `自主目标「${goal.title}」需要你的补充信息：${ops.decision.question}\n（原因：${ops.decision.reason}）`,
            'goal:paused',
            { goalId: goal.id, reason: goal.pauseReason, question: goal.waitingQuestion },
          );
          break;
        }

        if (ops.decision.action === 'complete') {
          const gateFailure = this.checkCompletionGate(verifiers);
          if (gateFailure) {
            goal.stagnantRounds += 1;
            goal.supervisorNotes.push({
              content: `[系统硬门禁拦截结案] ${gateFailure}`,
              createdAt: this.now(),
            });
            this.host.onNotice('warn', gateFailure);
            this.commit();
            if (goal.stagnantRounds >= MAX_STAGNANT_ROUNDS) {
              goal.status = 'paused';
              goal.pauseKind = 'stagnant';
              goal.pauseReason = `连续 ${goal.stagnantRounds} 轮未通过结案门禁，已自动暂停。`;
              this.host.addSystemMessage(goal.pauseReason, 'goal:paused', { goalId: goal.id, reason: goal.pauseReason });
              break;
            }
            lastBatchSettled = [];
            continue;
          }
          goal.status = 'completed';
          goal.stopReason = ops.decision.reason;
          goal.finalSummary = ops.decision.finalSummary;
          goal.completedAt = this.now();
          const bestNote = goal.blackboard.best
            ? `\n最佳成果：${goal.blackboard.best.label}${goal.blackboard.best.metric ? `（${goal.blackboard.best.metric}）` : ''}${goal.blackboard.best.ref ? ` ${goal.blackboard.best.ref}` : ''}`
            : '';
          this.host.addSystemMessage(
            `自主目标「${goal.title}」已完成（共 ${goal.round} 轮，消耗 ${goal.budget.turnsUsed} 回合）：${ops.decision.reason}${bestNote}${ops.decision.finalSummary ? `\n\n${ops.decision.finalSummary}` : ''}`,
            'goal:end',
            { goalId: goal.id, status: goal.status, reason: goal.stopReason },
          );
          break;
        }

        // 3. action === 'continue': dispatch ready tasks in deterministic waves until barrier settles
        const batchOutcome = await this.executeReadyWaves(combinedSignal);
        lastBatchSettled = batchOutcome.settledTasks;

        if (combinedSignal.aborted) break;

        const madeProgress = bbProgressed || expProgressed || batchOutcome.madeProgress;
        if (madeProgress) {
          goal.stagnantRounds = 0;
        } else {
          goal.stagnantRounds += 1;
        }
        this.commit();

        if (goal.pauseAfterBatch) {
          goal.status = 'paused';
          goal.pauseKind = 'manual';
          goal.pauseAfterBatch = false;
          goal.pauseReason = '已按你的要求在当前批次结束后暂停。';
          this.host.addSystemMessage(
            `自主目标「${goal.title}」已在第 ${goal.round} 轮结束后暂停。`,
            'goal:paused',
            { goalId: goal.id, reason: goal.pauseReason },
          );
          break;
        }

        if (goal.stagnantRounds >= MAX_STAGNANT_ROUNDS) {
          goal.status = 'paused';
          goal.pauseKind = 'stagnant';
          goal.pauseReason = `连续 ${goal.stagnantRounds} 轮无实质新进展，已自动触发停滞保护并暂停。`;
          this.host.addSystemMessage(goal.pauseReason, 'goal:paused', { goalId: goal.id, reason: goal.pauseReason });
          break;
        }
      }

      if (combinedSignal.aborted && goal.status === 'running') {
        if (durationTimedOut) {
          goal.status = 'paused';
          goal.pauseKind = 'budget_time';
          goal.pauseReason = '已达到目标时间预算上限，自动暂停。';
          this.host.addSystemMessage(`自主目标「${goal.title}」已达到时间预算上限，自动暂停。`, 'goal:paused', {
            goalId: goal.id,
            reason: goal.pauseReason,
          });
        } else if (this.stopMode === 'pause') {
          goal.status = 'paused';
          goal.pauseKind = 'manual';
          goal.pauseReason = '已由用户手动暂停。';
          this.host.addSystemMessage(`自主目标「${goal.title}」已暂停，可随时继续推进。`, 'goal:paused', {
            goalId: goal.id,
            reason: goal.pauseReason,
          });
        } else {
          goal.status = 'aborted';
          goal.stopReason = '已由用户停止。';
          goal.completedAt = this.now();
          this.host.addSystemMessage(`自主目标「${goal.title}」已停止。`, 'goal:end', {
            goalId: goal.id,
            status: goal.status,
            reason: goal.stopReason,
          });
        }
      }
    } finally {
      if (timer) clearTimeout(timer);
      this.finalizeSegmentClock();
      this.commit();
    }

    return goal;
  }

  private checkCompletionGate(verifiers: readonly VerifierConfig[]): string | undefined {
    if (this.goal.experiments?.calibrationRequired) {
      return `评测偏差尚未校准：${this.goal.experiments.calibrationReason ?? '存在本地提升但外部下降的背离实验'}，请先校准评测或通过新外部回执解除预警后再结案。`;
    }
    const requiredId = this.goal.verifierId;
    if (!requiredId) return undefined;
    const verifier = verifiers.find((v) => v.id === requiredId);
    const label = verifier ? `${verifier.name} (${requiredId})` : requiredId;
    const last = this.goal.lastVerification;
    if (!last || last.verifierId !== requiredId) {
      return `尚未运行必需的结案验证器 ${label}，请先派发 verify 任务通过后再申请结案。`;
    }
    if (last.stale) {
      return `验证器 ${label} 的结果已过期（${last.staleReason ?? '后续产生了新的文件改动'}），请重新派发 verify 任务确认通过。`;
    }
    if (!last.ok) {
      return `验证器 ${label} 最近一次执行未通过（${last.summary}），修复并通过验证前不得结案。`;
    }
    return undefined;
  }

  private async applyExperimentOps(ops: readonly TeamExperimentOp[]): Promise<boolean> {
    const ledger = ensureExperimentLedger(this.goal);
    let progressed = false;
    const now = this.now();

    for (const op of ops) {
      const exp = ledger.records.find((r) => r.id === op.expId);
      if (!exp) continue;

      if (op.op === 'record_local') {
        const res = recordLocalMetric(ledger, op.expId, op.score, { label: op.label, now });
        if (res.ok && res.improvedLocal) progressed = true;
      } else if (op.op === 'mark_pending_external') {
        if (exp.status !== 'promoted' && exp.status !== 'rejected') {
          exp.status = 'pending_external';
          exp.updatedAt = now;
        }
      } else if (op.op === 'reject') {
        exp.status = 'rejected';
        exp.rejectedReason = op.reason;
        exp.updatedAt = now;
        if (exp.worktreePath && this.host.cleanupWorktree) {
          const wtPath = exp.worktreePath;
          exp.worktreePath = undefined;
          await this.host.cleanupWorktree({ worktreePath: wtPath, branch: exp.branch, deleteBranch: false }).catch(() => undefined);
        }
      } else if (op.op === 'promote') {
        if (exp.divergenceDetected) {
          const msg = `拒绝晋级 ${exp.id}：该候选存在本地与外部方向背离，已锁定官方最佳。`;
          this.goal.supervisorNotes.push({ content: `[实验门禁拦截] ${msg}`, createdAt: now });
          this.host.onNotice('warn', msg);
          continue;
        }
        if (this.goal.verifierId && (!exp.verification || exp.verification.verifierId !== this.goal.verifierId || !exp.verification.ok)) {
          const msg = `拒绝晋级 ${exp.id}：尚未通过必需验证器 ${this.goal.verifierId}。`;
          this.goal.supervisorNotes.push({ content: `[实验门禁拦截] ${msg}`, createdAt: now });
          this.host.onNotice('warn', msg);
          continue;
        }
        if (!exp.isolated || !exp.candidateOid || !this.host.promoteExperiment) {
          exp.status = 'promoted';
          exp.promotedAt = now;
          exp.updatedAt = now;
          progressed = true;
          continue;
        }
        const promoted = await this.host.promoteExperiment({
          candidateOid: exp.candidateOid,
          baseOid: exp.baseOid,
        });
        if (!promoted.ok) {
          const msg = `晋级 ${exp.id} 到主线失败：${promoted.reason ?? '合并失败'}`;
          this.goal.supervisorNotes.push({ content: `[实验合并失败] ${msg}`, createdAt: now });
          this.host.onNotice('warn', msg);
          continue;
        }
        exp.status = 'promoted';
        exp.promotedAt = now;
        exp.updatedAt = now;
        if (promoted.mergedOid) ledger.baselineOid = promoted.mergedOid;
        if (exp.verification?.ok) {
          this.goal.lastVerification = { ...exp.verification };
        }
        if (exp.worktreePath && this.host.cleanupWorktree) {
          const wtPath = exp.worktreePath;
          exp.worktreePath = undefined;
          await this.host.cleanupWorktree({ worktreePath: wtPath, branch: exp.branch, deleteBranch: false }).catch(() => undefined);
        }
        this.host.addSystemMessage(
          `实验 ${exp.id}（${exp.title}）已安全晋级并合回主线${promoted.strategy ? `（${promoted.strategy}）` : ''}。`,
          'goal:experiment',
          { goalId: this.goal.id, expId: exp.id, mergedOid: promoted.mergedOid },
        );
        progressed = true;
      }
    }
    return progressed;
  }

  private async reviewExperiment(agents: AgentConfig[], signal: AbortSignal) {
    const goal = this.goal;
    const agent = agents.find(a => a.id !== goal.leadId && goal.memberIds.includes(a.id) && this.host.supportsReadOnly(a));
    let review = { verdict: 'warn', findings: '没有可用的只读审查成员，跳过实验前审。', question: '' };
    if (agent) {
      goal.budget.turnsUsed++;
      this.commit();
      const result = await this.host.runTurn({
        agent, scenario: 'goal-worker', phase: 'goal:pre-mortem', forceReadOnly: true, signal,
        taskInstruction: '独立只读前审。检查基线与对照是否公平、数据泄漏或代理指标失真、停机与推翻条件是否明确。只有必须先由用户解决的硬伤才用 block。仅输出 JSON {"verdict":"pass|warn|block","findings":["发现"],"question":"要澄清的问题"}。',
        goalStateBlock: formatGoalStateForPrompt(goal, agents, 'worker'),
        messageMeta: { goalId: goal.id, goalRole: 'reviewer', goalRound: 0 },
      });
      if (signal.aborted) return;
      review = parsePreMortem(result.status === 'completed' ? result.message?.content || '' : result.error || '前审回合未完成');
    }
    goal.preMortemDone = true;
    const content = ['实验前审 · ' + review.verdict, review.findings, review.question].filter(Boolean).join(' · ');
    goal.supervisorNotes.push({ source: 'pre_mortem', content, createdAt: this.now() });
    if (review.verdict === 'block' || goal.pauseAfterBatch) {
      goal.status = 'paused';
      goal.pauseKind = review.verdict === 'block' ? 'wait_human' : 'manual';
      goal.pauseAfterBatch = false;
      goal.pauseReason = review.verdict === 'block' ? '实验前审发现阻塞项' : '已按要求在前审后暂停';
      if (goal.pauseKind === 'wait_human') goal.waitingQuestion =
        [review.findings, review.question || '请确认如何修正实验条件。'].filter(Boolean).join(' ');
      this.host.addSystemMessage(content, 'goal:paused', { goalId: goal.id, pauseKind: goal.pauseKind });
    } else if (!agent) {
      this.host.addSystemMessage(content, 'goal:pre-mortem', { goalId: goal.id });
    }
    this.commit();
  }

  private async invokeLeadAndParse(
    lead: AgentConfig,
    agents: readonly AgentConfig[],
    verifiers: readonly VerifierConfig[],
    instruction: string,
    signal: AbortSignal,
    isRepair: boolean,
  ) {
    this.goal.budget.turnsUsed += 1;
    this.commit();

    const goalStateBlock = formatGoalStateForPrompt(this.goal, agents, 'lead');
    const phase = isRepair
      ? `goal:lead-repair`
      : `goal:round-${this.goal.round}`;

    const result = await this.host.runTurn({
      agent: lead,
      scenario: 'goal-lead',
      phase,
      forceReadOnly: true,
      taskInstruction: instruction,
      goalStateBlock,
      messageMeta: {
        goalId: this.goal.id,
        goalRound: this.goal.round,
        goalRole: 'lead',
      },
      signal,
    });

    if (result.status !== 'completed' || !result.message) {
      return {
        content: '',
        error: result.error || '主理人回合未完成',
        summaryLines: [] as string[],
      };
    }

    const rawText = typeof result.message.meta?.rawGoalContent === 'string'
      ? result.message.meta.rawGoalContent
      : result.message.content;

    return parseTeamOps(rawText, {
      goal: this.goal,
      agents,
      verifiers,
    });
  }

  private async executeReadyWaves(signal: AbortSignal): Promise<{
    readonly settledTasks: GoalTask[];
    readonly madeProgress: boolean;
  }> {
    const goal = this.goal;
    const settledTasks: GoalTask[] = [];
    let madeProgress = false;

    while (!signal.aborted) {
      // Fail any pending task whose dependency has failed or was canceled so we never deadlock
      let cascadeBlocked = false;
      for (const task of goal.tasks) {
        if (task.status !== 'pending') continue;
        const failedDep = task.dependsOn
          .map((id) => goal.tasks.find((t) => t.id === id))
          .find((dep) => dep && (dep.status === 'failed' || dep.status === 'canceled'));
        if (failedDep) {
          task.status = 'failed';
          task.finishedAt = this.now();
          task.error = `上游依赖任务 ${failedDep.id} 未成功，已跳过并交回主理人重规划`;
          settledTasks.push(task);
          cascadeBlocked = true;
        }
      }
      if (cascadeBlocked) this.commit();

      const ready = goal.tasks.filter((task) => {
        if (task.status !== 'pending') return false;
        return task.dependsOn.every((depId) => {
          const dep = goal.tasks.find((t) => t.id === depId);
          return dep?.status === 'completed';
        });
      });

      if (ready.length === 0) break;

      const readTasks = ready.filter((t) => t.kind === 'read');
      const writeTasks = ready.filter((t) => t.kind === 'write');
      const verifyTasks = ready.filter((t) => t.kind === 'verify');

      // 1. Run ready READ tasks truly in parallel with frozen snapshot & read-only isolation
      if (readTasks.length > 0 && !signal.aborted) {
        const runnableReads: GoalTask[] = [];
        for (const task of readTasks) {
          if (!this.hasTurnBudget(1)) {
            task.status = 'failed';
            task.finishedAt = this.now();
            task.error = '剩余回合预算不足，未能启动此任务';
            settledTasks.push(task);
            continue;
          }
          this.goal.budget.turnsUsed += 1;
          task.status = 'running';
          task.startedAt = this.now();
          runnableReads.push(task);
        }
        this.commit();

        if (runnableReads.length > 0) {
          const results = await Promise.allSettled(
            runnableReads.map((task) => this.executeAgentTask(task, true, runnableReads.length > 1, signal)),
          );
          for (let i = 0; i < runnableReads.length; i += 1) {
            const task = runnableReads[i]!;
            settledTasks.push(task);
            const r = results[i];
            if (r?.status === 'fulfilled' && r.value) madeProgress = true;
          }
          this.commit();
        }
      }

      // 2. Partition WRITE tasks: isolated Worktree experiments (parallel!) vs primary serial writes
      const isolatedWrites = writeTasks.filter((t) => t.isolated === true);
      const serialWrites = writeTasks.filter((t) => !t.isolated);

      if (isolatedWrites.length > 0 && !signal.aborted) {
        if (!goal.allowWrite || this.host.getPermissionMode() === 'read-only') {
          for (const task of isolatedWrites) {
            task.status = 'failed';
            task.finishedAt = this.now();
            task.error = '当前目标或房间权限为只读，拒绝执行隔离写入实验';
            settledTasks.push(task);
          }
          this.commit();
        } else {
          const eligibility = this.host.checkWorktreeEligibility && this.host.createWorktree && this.host.finalizeWorktree
            ? await this.host.checkWorktreeEligibility()
            : { eligible: false, reason: '当前运行环境未启用隔离工作树，自动降级为串行写锁模式。' };

          if (!eligibility.eligible || !eligibility.repoRoot || !eligibility.baseOid) {
            this.host.onNotice('warn', eligibility.reason || '不满足隔离工作树条件，已降级为主区串行写入。');
            serialWrites.unshift(...isolatedWrites);
          } else {
            const ledger = ensureExperimentLedger(goal);
            ledger.baselineOid ??= eligibility.baseOid;
            const prepared: Array<{ task: GoalTask; exp: ExperimentRecord; wt: CreatedExperimentWorktree }> = [];

            for (const task of isolatedWrites) {
              if (!this.hasTurnBudget(1)) {
                task.status = 'failed';
                task.finishedAt = this.now();
                task.error = '剩余回合预算不足，未能启动隔离实验';
                settledTasks.push(task);
                continue;
              }
              const expId = nextExperimentId(ledger);
              const now = this.now();
              try {
                const wt = await this.host.createWorktree!({
                  repoRoot: eligibility.repoRoot,
                  goalId: goal.id,
                  expId,
                  baseOid: eligibility.baseOid,
                });
                const exp: ExperimentRecord = {
                  id: expId,
                  taskId: task.id,
                  round: goal.round,
                  title: task.title,
                  assigneeId: task.assigneeId || goal.leadId,
                  isolated: true,
                  baseOid: wt.baseOid,
                  branch: wt.branch,
                  worktreePath: wt.path,
                  changedFiles: 0,
                  files: [],
                  status: 'running',
                  createdAt: now,
                  updatedAt: now,
                };
                ledger.records.push(exp);
                task.experimentId = expId;
                this.goal.budget.turnsUsed += 1;
                task.status = 'running';
                task.startedAt = now;
                prepared.push({ task, exp, wt });
              } catch (err) {
                task.status = 'failed';
                task.finishedAt = now;
                task.error = err instanceof Error ? err.message : '创建隔离实验工作树失败';
                settledTasks.push(task);
              }
            }
            this.commit();

            if (prepared.length > 0) {
              await Promise.allSettled(
                prepared.map(async ({ task, exp, wt }) => {
                  const ok = await this.executeAgentTask(task, false, true, signal, wt.path);
                  const now = this.now();
                  if (ok) {
                    try {
                      const snap = await this.host.finalizeWorktree!({
                        worktreePath: wt.path,
                        expId: exp.id,
                        title: task.title,
                        baseOid: wt.baseOid,
                      });
                      exp.candidateOid = snap.candidateOid;
                      exp.changedFiles = snap.changedFiles;
                      exp.files = snap.files;
                      exp.diffStat = snap.diffStat;
                      exp.resultSeq = task.resultSeq;
                      exp.status = 'candidate';
                      exp.updatedAt = now;
                      task.changedFiles = snap.changedFiles;
                      madeProgress = true;
                    } catch (err) {
                      exp.status = 'failed';
                      exp.updatedAt = now;
                      task.status = 'failed';
                      task.error = err instanceof Error ? err.message : '归档隔离实验提交失败';
                    }
                  } else {
                    exp.status = 'failed';
                    exp.updatedAt = now;
                  }
                  settledTasks.push(task);
                }),
              );
              this.commit();
            }
          }
        }
      }

      // 2b. Run ready primary WRITE tasks strictly serially under workspace write lock
      for (const task of serialWrites) {
        if (signal.aborted) break;
        if (!this.hasTurnBudget(1)) {
          task.status = 'failed';
          task.finishedAt = this.now();
          task.error = '剩余回合预算不足，未能启动写入任务';
          settledTasks.push(task);
          this.commit();
          continue;
        }
        if (!goal.allowWrite || this.host.getPermissionMode() === 'read-only') {
          task.status = 'failed';
          task.finishedAt = this.now();
          task.error = '当前目标或房间权限为只读，拒绝执行写入任务';
          settledTasks.push(task);
          this.commit();
          continue;
        }
        this.goal.budget.turnsUsed += 1;
        task.status = 'running';
        task.startedAt = this.now();
        this.commit();

        const ok = await this.executeAgentTask(task, false, false, signal);
        settledTasks.push(task);
        if (ok) madeProgress = true;
        this.commit();
      }

      // 3. Run ready VERIFY tasks (isolated worktree verifications run in parallel; primary ones serially)
      const resolveTargetExp = (task: GoalTask): ExperimentRecord | undefined => {
        const ledger = goal.experiments;
        if (!ledger) return undefined;
        if (task.experimentId) {
          return ledger.records.find((e) => e.id === task.experimentId);
        }
        if (task.dependsOn.length === 1) {
          const parent = goal.tasks.find((t) => t.id === task.dependsOn[0]);
          if (parent?.experimentId) {
            return ledger.records.find((e) => e.id === parent.experimentId);
          }
        }
        return undefined;
      };

      const runOneVerify = async (task: GoalTask, targetExp?: ExperimentRecord) => {
        task.status = 'running';
        task.startedAt = this.now();
        if (targetExp && !task.experimentId) task.experimentId = targetExp.id;
        this.commit();
        try {
          const cwdOverride = targetExp?.isolated && targetExp.worktreePath ? targetExp.worktreePath : undefined;
          const report = await this.host.runVerifier(task.verifierId!, signal, cwdOverride);
          task.finishedAt = this.now();
          task.verificationId = report.id;
          task.verificationOk = report.ok && !report.hadConcurrentWriters && !report.stale;
          const summary = [report.summary, evidenceSummary(report.evidence)].filter(Boolean).join(' · ');
          task.resultExcerpt = truncateHeadTail(summary, 480);
          if (targetExp) {
            targetExp.verification = {
              id: report.id,
              verifierId: report.verifierId,
              name: report.name,
              ok: Boolean(task.verificationOk),
              summary: report.summary,
              executedAt: report.executedAt,
              evidence: report.evidence,
            };
            targetExp.updatedAt = this.now();
            const ledger = goal.experiments;
            const metric = ledger?.metricName?.trim().toLowerCase();
            const found = report.evidence?.metrics?.filter(m => m.name.toLowerCase() === metric);
            if (ledger && metric && task.verificationOk && !targetExp.localMetric && found?.length === 1) {
              recordLocalMetric(ledger, targetExp.id, found[0]!.value, { label: found[0]!.name, now: this.now() });
            }
          } else {
            goal.lastVerification = {
              id: report.id,
              verifierId: report.verifierId,
              name: report.name,
              ok: Boolean(task.verificationOk),
              summary: report.summary,
              executedAt: report.executedAt,
              evidence: report.evidence,
              ...(report.stale ? { stale: true, staleReason: report.staleReason } : {}),
            };
          }
          if (report.hadConcurrentWriters) {
            task.status = 'failed';
            task.error = '验证期间存在并发写入，结果不可采信';
          } else if (report.stale) {
            task.status = 'failed';
            task.error = '验证结果已过期';
          } else if (report.ok) {
            task.status = 'completed';
            madeProgress = true;
          } else {
            task.status = 'failed';
            task.error = truncateHeadTail(summary || '验证器返回非零退出码', 480);
          }
        } catch (err) {
          task.finishedAt = this.now();
          task.status = signal.aborted ? 'canceled' : 'failed';
          task.error = err instanceof Error ? err.message : '验证执行异常';
        }
        settledTasks.push(task);
        this.commit();
      };

      const isolatedVerifies: Array<{ task: GoalTask; exp: ExperimentRecord }> = [];
      const primaryVerifies: GoalTask[] = [];
      for (const task of verifyTasks) {
        const exp = resolveTargetExp(task);
        if (exp?.isolated && exp.worktreePath) isolatedVerifies.push({ task, exp });
        else primaryVerifies.push(task);
      }
      if (isolatedVerifies.length > 0 && !signal.aborted) {
        await Promise.allSettled(isolatedVerifies.map(({ task, exp }) => runOneVerify(task, exp)));
      }
      for (const task of primaryVerifies) {
        if (signal.aborted) break;
        await runOneVerify(task, resolveTargetExp(task));
      }

      // If any task failed in this wave and there are dependent tasks waiting, let next loop iteration
      // cascade-block them and immediately return to Lead for replanning instead of blindly continuing.
      if (settledTasks.some((t) => t.status === 'failed')) {
        let hasRemainingIndependent = false;
        for (const t of goal.tasks) {
          if (t.status !== 'pending') continue;
          const blocked = t.dependsOn.some((depId) => {
            const dep = goal.tasks.find((d) => d.id === depId);
            return dep?.status === 'failed' || dep?.status === 'canceled';
          });
          if (blocked) {
            t.status = 'failed';
            t.finishedAt = this.now();
            t.error = '上游依赖任务失败，已交回主理人重规划';
            settledTasks.push(t);
          } else if (t.dependsOn.every((depId) => goal.tasks.find((d) => d.id === depId)?.status === 'completed')) {
            hasRemainingIndependent = true;
          }
        }
        this.commit();
        if (!hasRemainingIndependent) break;
      }
    }

    return { settledTasks, madeProgress };
  }

  private async executeAgentTask(
    task: GoalTask,
    forceReadOnly: boolean,
    snapshotTimeline: boolean,
    signal: AbortSignal,
    cwdOverride?: string,
  ): Promise<boolean> {
    const agents = this.host.getEnabledAgents();
    const agent = agents.find((a) => a.id === task.assigneeId);
    if (!agent) {
      task.status = 'failed';
      task.finishedAt = this.now();
      task.error = `执行成员 ${task.assigneeId ?? ''} 不在当前讨论室`;
      return false;
    }
    if (forceReadOnly && !this.host.supportsReadOnly(agent)) {
      task.status = 'failed';
      task.finishedAt = this.now();
      task.error = `${agent.name} 不支持只读隔离，无法执行只读任务`;
      return false;
    }

    const goalStateBlock = formatGoalStateForPrompt(this.goal, agents, 'worker', task);
    const depNotes = task.dependsOn
      .map((depId) => this.goal.tasks.find((t) => t.id === depId))
      .filter((d): d is GoalTask => Boolean(d))
      .map((d) => `- 上游 ${d.id}（${d.title}）${d.resultSeq ? ` #${String(d.resultSeq).padStart(3, '0')}` : ''}：${d.resultExcerpt ?? '已完成'}`);

    const taskInstruction = [
      depNotes.length > 0 ? `[依赖任务摘要]\n${depNotes.join('\n')}` : '',
      `[当前任务 ${task.id} · ${task.title}]\n${task.instruction}`,
    ].filter(Boolean).join('\n\n');

    try {
      const outcome = await this.host.runTurn({
        agent,
        scenario: 'goal-worker',
        phase: `goal:task-${task.id}`,
        forceReadOnly,
        taskInstruction,
        goalStateBlock,
        snapshotTimeline,
        ...(cwdOverride ? { cwdOverride } : {}),
        messageMeta: {
          goalId: this.goal.id,
          goalRound: this.goal.round,
          goalRole: 'worker',
          goalTaskId: task.id,
          goalTaskKind: task.kind,
          goalTaskTitle: task.title,
          ...(task.experimentId ? { goalExperimentId: task.experimentId } : {}),
          ...(cwdOverride ? { isolatedWorktree: true } : {}),
        },
        signal,
      });

      task.finishedAt = this.now();
      if (outcome.status === 'completed' && outcome.message) {
        task.status = 'completed';
        task.resultSeq = outcome.message.seq;
        task.resultExcerpt = truncateHeadTail(outcome.message.content.replace(/\s+/g, ' ').trim(), 280);
        if (typeof outcome.changedFiles === 'number') {
          task.changedFiles = outcome.changedFiles;
        }
        return true;
      } else if (outcome.status === 'canceled' || signal.aborted) {
        task.status = 'canceled';
        task.error = outcome.error || '任务已中止';
      } else {
        task.status = 'failed';
        task.error = outcome.error || '成员执行失败';
      }
      return false;
    } catch (err) {
      task.finishedAt = this.now();
      task.status = signal.aborted ? 'canceled' : 'failed';
      task.error = err instanceof Error ? err.message : '任务执行异常';
      return false;
    }
  }
}
