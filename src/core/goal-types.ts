import type { VerificationEvidence } from './types.js';

export type GoalPauseKind = 'wait_human' | 'wait_external' | 'manual' | 'budget_turns' | 'budget_time' | 'stagnant' | 'lead_error';

export interface GoalExternalWait {
  readonly expId?: string;
  readonly reason: string;
  readonly autoResume: boolean;
  readonly requestedAt: number;
  readonly timeoutAt?: number;
}

export type GoalStatus = 'running' | 'paused' | 'completed' | 'aborted' | 'failed';

export type GoalTaskKind = 'read' | 'write' | 'verify';

export type GoalTaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'canceled';

export type GoalDecisionAction = 'continue' | 'wait_external' | 'wait_human' | 'complete' | 'abort';

export type MetricDirection = 'max' | 'min';

export type ExperimentStatus =
  | 'running'
  | 'candidate'
  | 'promoted'
  | 'rejected'
  | 'pending_external'
  | 'failed';

export interface ExperimentMetric {
  readonly evidence?: VerificationEvidence;
  readonly score: number;
  readonly label?: string;
  readonly note?: string;
  readonly recordedAt: number;
  readonly receiptId?: string;
}

export interface ExperimentVerification {
  readonly id: string;
  readonly verifierId: string;
  readonly name: string;
  readonly ok: boolean;
  readonly summary: string;
  readonly executedAt: number;
  readonly evidence?: VerificationEvidence;
}

export interface ExperimentRecord {
  readonly id: string;
  readonly taskId: string;
  readonly round: number;
  readonly title: string;
  readonly assigneeId: string;
  readonly isolated: boolean;
  baseOid?: string;
  candidateOid?: string;
  branch?: string;
  worktreePath?: string;
  changedFiles: number;
  files: string[];
  diffStat?: string;
  status: ExperimentStatus;
  localMetric?: ExperimentMetric;
  externalMetric?: ExperimentMetric;
  verification?: ExperimentVerification;
  divergenceDetected?: boolean;
  divergenceNote?: string;
  resultSeq?: number;
  promotedAt?: number;
  rejectedReason?: string;
  readonly createdAt: number;
  updatedAt: number;
}

export interface ExperimentLedger {
  metricName?: string;
  direction: MetricDirection;
  targetScore?: number;
  baselineOid?: string;
  baselineLocalScore?: number;
  baselineExternalScore?: number;
  bestLocalExpId?: string;
  bestExternalExpId?: string;
  calibrationRequired?: boolean;
  calibrationReason?: string;
  receiptIds: string[];
  records: ExperimentRecord[];
}

export interface ExternalReceiptInput {
  readonly goalId?: string;
  readonly evidence?: VerificationEvidence;
  readonly expId: string;
  readonly score: number;
  readonly label?: string;
  readonly note?: string;
  readonly receiptId?: string;
}

export interface GoalTask {
  readonly id: string;
  readonly title: string;
  readonly kind: GoalTaskKind;
  readonly assigneeId?: string;
  readonly verifierId?: string;
  readonly isolated?: boolean;
  experimentId?: string;
  readonly instruction: string;
  readonly dependsOn: readonly string[];
  status: GoalTaskStatus;
  readonly round: number;
  readonly createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  resultSeq?: number;
  resultExcerpt?: string;
  error?: string;
  verificationId?: string;
  verificationOk?: boolean;
  changedFiles?: number;
}

export interface GoalBestCandidate {
  readonly label: string;
  readonly metric?: string;
  readonly ref?: string;
  readonly updatedAt: number;
}

export interface GoalFalsifiedDirection {
  readonly direction: string;
  readonly evidenceRef: string;
  readonly recordedAt: number;
}

export interface GoalBlackboard {
  best?: GoalBestCandidate;
  falsified: GoalFalsifiedDirection[];
  hypotheses: string[];
  blockers: string[];
  notes?: string;
}

export interface GoalBudget {
  maxTurns: number;
  maxDurationMs: number;
  turnsUsed: number;
  /** Accumulated active milliseconds across all execution segments (persisted across pause/resume). */
  elapsedMs: number;
  /** Wall-clock start of the currently running segment, undefined while paused/stopped. */
  segmentStartedAt?: number;
}

export interface GoalSupervisorNote {
  readonly source?: 'receipt' | 'pre_mortem';
  readonly seq?: number;
  readonly content: string;
  readonly createdAt: number;
  consumedAtRound?: number;
}

export interface GoalLastVerification {
  readonly id: string;
  readonly verifierId: string;
  readonly name: string;
  readonly ok: boolean;
  readonly summary: string;
  readonly executedAt: number;
  readonly evidence?: VerificationEvidence;
  stale?: boolean;
  staleReason?: string;
}

export interface GoalState {
  readonly preMortem?: boolean;
  preMortemDone?: boolean;
  readonly id: string;
  readonly title: string;
  readonly goal: string;
  readonly leadId: string;
  readonly memberIds: readonly string[];
  readonly allowWrite: boolean;
  readonly verifierId?: string;
  status: GoalStatus;
  round: number;
  pauseAfterBatch?: boolean;
  pauseKind?: GoalPauseKind;
  externalWait?: GoalExternalWait;
  pauseReason?: string;
  stopReason?: string;
  waitingQuestion?: string;
  finalSummary?: string;
  stagnantRounds: number;
  tasks: GoalTask[];
  blackboard: GoalBlackboard;
  experiments?: ExperimentLedger;
  budget: GoalBudget;
  supervisorNotes: GoalSupervisorNote[];
  lastVerification?: GoalLastVerification;
  readonly createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

export interface GoalProposal {
  readonly id: string;
  readonly sourceMessageSeq: number;
  readonly sourceAgentId: string;
  readonly title: string;
  readonly goal: string;
  readonly leadId: string;
  readonly memberIds: readonly string[];
  readonly allowWrite: boolean;
  readonly verifierId?: string;
  readonly maxTurns: number;
  readonly maxDurationMinutes: number;
  readonly firstStep?: string;
  readonly autoStartHint?: boolean;
  status: 'pending' | 'accepted' | 'dismissed';
  readonly createdAt: number;
}

export interface SessionGoalSnapshot {
  activeGoal?: GoalState;
  pendingProposal?: GoalProposal;
  /** Suppresses new natural-language proposals until room user message count reaches this threshold. */
  proposalCooldownUntilUserCount?: number;
}

export interface StartGoalInput {
  readonly preMortem?: boolean;
  readonly title: string;
  readonly goal: string;
  readonly leadId: string;
  readonly memberIds?: readonly string[];
  readonly allowWrite?: boolean;
  readonly verifierId?: string;
  readonly maxTurns?: number;
  readonly maxDurationMinutes?: number;
  readonly metricName?: string;
  readonly metricDirection?: MetricDirection;
  readonly targetScore?: number;
  readonly baselineLocalScore?: number;
  readonly baselineExternalScore?: number;
  readonly initialNote?: string;
}

export interface ResumeGoalOptions {
  readonly note?: string;
  readonly addTurns?: number;
  readonly addMinutes?: number;
}

export interface TeamTaskCreateOp {
  readonly op: 'create';
  readonly id: string;
  readonly title: string;
  readonly kind: GoalTaskKind;
  readonly assigneeId?: string;
  readonly verifierId?: string;
  readonly isolated?: boolean;
  readonly experimentId?: string;
  readonly instruction: string;
  readonly dependsOn: readonly string[];
}

export interface TeamTaskCancelOp {
  readonly op: 'cancel';
  readonly id: string;
  readonly reason?: string;
}

export type TeamTaskOp = TeamTaskCreateOp | TeamTaskCancelOp;

export type TeamExperimentOp =
  | { readonly op: 'record_local'; readonly expId: string; readonly score: number; readonly label?: string }
  | { readonly op: 'promote'; readonly expId: string; readonly reason?: string }
  | { readonly op: 'reject'; readonly expId: string; readonly reason: string }
  | { readonly op: 'mark_pending_external'; readonly expId: string; readonly note?: string };

export interface TeamBlackboardPatch {
  readonly best?: {
    readonly label: string;
    readonly metric?: string;
    readonly ref?: string;
  };
  readonly addFalsified?: readonly {
    readonly direction: string;
    readonly evidenceRef: string;
  }[];
  readonly nextHypotheses?: readonly string[];
  readonly blockers?: readonly string[];
  readonly notes?: string;
}

export interface TeamOpsDecision {
  readonly expId?: string;
  readonly autoResume?: boolean;
  readonly waitTimeoutMinutes?: number;
  readonly action: GoalDecisionAction;
  readonly reason: string;
  readonly question?: string;
  readonly finalSummary?: string;
}

export interface TeamOps {
  readonly blackboard?: TeamBlackboardPatch;
  readonly tasks: readonly TeamTaskOp[];
  readonly experiments?: readonly TeamExperimentOp[];
  readonly decision: TeamOpsDecision;
}
