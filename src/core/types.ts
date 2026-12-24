export type AdapterKind =
  | 'claude'
  | 'dsh'
  | 'codex'
  | 'gemini'
  | 'agy'
  | 'custom-cli'
  | 'openai-api'
  | 'anthropic-api';

export type RoomMode = 'free-pass' | 'roundtable' | 'vote';

export type ActiveProtocol = 'roundtable' | 'vote' | 'workflow' | 'goal';

export type FallbackTargetPolicy = 'last-responder' | 'all' | 'first';

export type WorkspaceConcurrencyMode = 'shared' | 'serial';

export type TurnWriteScope = 'none' | 'room' | 'workspace';

export type TurnAttribution = 'exclusive' | 'shared' | 'unknown';

/**
 * 3-tier execution permission policy for local headless Agent CLIs:
 * - 'read-only': read workspace + harmless read-only git inspection; no edits or arbitrary shell
 * - 'edit': auto-approve file edits + read-only git inspection; still blocks arbitrary shell
 * - 'full': full auto-approval (file edits + shell/git commands + skills + cross-dir reads)
 */
export type PermissionMode = 'read-only' | 'edit' | 'full';

export type ReasoningEffort = 'auto' | 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';

export interface AgentConfig {
  readonly id: string;
  name: string;
  /** Emoji or short avatar badge (e.g. '🐱', '🦊', '🤖'). */
  avatar?: string;
  adapter: AdapterKind;
  command?: string;
  model?: string;
  /** Operator-confirmed total input + output capacity for a stateless HTTP model. */
  contextWindowTokens?: number;
  /** Thinking / reasoning effort tier, adjustable on the fly without recreating the assistant. */
  reasoningEffort?: ReasoningEffort;
  /** Omit to inherit the Codex CLI service tier. */
  codexServiceTier?: 'default' | 'fast';
  aliases: string[];
  role: string;
  enabled: boolean;
  extraArgs?: string[];
  /** HTTP endpoint for a direct adapter or a CLI-managed provider. */
  apiBaseUrl?: string;
  /** Raw key or `env:ENV_VAR_NAME` reference. Masked before sending to browser UI. */
  apiKey?: string;
  /** Optional accent color hex (e.g. #22d3ee). */
  color?: string;
  /** Optional custom environment overrides for CLI adapters. */
  env?: Record<string, string>;
}

export interface VerifierConfig {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly timeoutMs?: number;
  readonly readOnly?: boolean;
  readonly autoInRoundtable?: boolean;
}

export interface VerificationMetricItem { readonly name: string; readonly value: number; readonly unit?: string }
export interface VerificationCheckItem { readonly name: string; readonly ok: boolean; readonly detail?: string }
export interface VerificationArtifactRef {
  readonly kind: 'screenshot' | 'log' | 'report' | 'file';
  readonly path: string;
  readonly label?: string;
  readonly imageId?: string;
}
export interface VerificationEvidence {
  readonly metrics?: readonly VerificationMetricItem[];
  readonly checks?: readonly VerificationCheckItem[];
  readonly artifacts?: readonly VerificationArtifactRef[];
}

export interface VerificationReport {
  readonly evidence?: VerificationEvidence;
  readonly id: string;
  readonly verifierId: string;
  readonly name: string;
  readonly command: string;
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly timedOut?: boolean;
  readonly durationMs: number;
  readonly executedAt: number;
  readonly summary: string;
  readonly outputExcerpt: string;
  readonly hadConcurrentWriters?: boolean;
  readonly directoryChangeGen?: number;
  stale?: boolean;
  staleReason?: string;
}

export interface BrainstormConfig {
  readonly version: number;
  defaultMode: RoomMode;
  fallbackTarget: FallbackTargetPolicy;
  permissionMode: PermissionMode;
  /** Workspace concurrency mode across rooms in the same directory ('shared' | 'serial'). */
  workspaceConcurrency?: WorkspaceConcurrencyMode;
  /** @deprecated Kept for backward compatibility; mirrored from permissionMode !== 'read-only'. */
  allowEdit: boolean;
  maxAutoHops: number;
  pingPongThreshold: number;
  maxMentionsPerMessage: number;
  turnTimeoutMs: number;
  contextBudgetChars: number;
  /** Enable SHA-256 static prompt deduplication on verified resumed native CLI sessions (default false). */
  nativeContextDedup?: boolean;
  contextPolicy?: { dynamicBudget?: boolean; autoHandoff?: boolean; autoRecall?: boolean; reserveTokens?: number };
  /** Max agent turns dispatched within a single wave (0 = unlimited). */
  maxTurnsPerWave?: number;
  /** Max cumulative tokens consumed within a single wave (0 = unlimited). */
  maxWaveTokens?: number;
  /** Max wall-clock duration in ms for a single wave (0 = unlimited). */
  maxWaveDurationMs?: number;
  /** Automatically launch high-confidence natural-language autonomous goals without confirmation. */
  autoStartGoals?: boolean;
  verifiers?: VerifierConfig[];
  agents: AgentConfig[];
}

export type MessageRole = 'user' | 'agent' | 'system';

export interface MessageQuote {
  readonly messageId?: string;
  /** A foreign message must never resolve as a local dependency, even in a fork. */
  readonly origin?: { readonly workspaceId: string; readonly sessionId: string; readonly messageId: string };
  readonly kind?: 'full' | 'selection' | 'receipt' | 'abstraction';
  readonly sourceIds?: readonly string[];
  readonly truncated?: boolean;
  readonly seq?: number;
  readonly senderId?: string;
  readonly senderName?: string;
  readonly excerpt: string;
}

export interface MessageBranchRef {
  readonly dedupedCount?: number;
  readonly targetSessionId: string;
  readonly sourceSessionId: string;
  readonly sourceTitle: string;
  readonly lcaSessionId: string;
  readonly lcaSeq: number;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly throughSeq: number;
  readonly throughMessageId: string;
  readonly messageCount: number;
  readonly includedCount: number;
  readonly omittedCount?: number;
  readonly truncated?: boolean;
  readonly snapshot: string;
}

export interface SessionBranchRefSummary {
  readonly messageId: string;
  readonly seq: number;
  readonly targetSessionId: string;
  readonly sourceSessionId: string;
  readonly sourceTitle: string;
  readonly lcaSeq: number;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly messageCount: number;
  readonly promptPreview: string;
  readonly timestamp: number;
}

export interface MessageImage {
  readonly hash: string;
  readonly mime: 'image/png' | 'image/jpeg' | 'image/webp';
  readonly size: number;
}

export interface MessageAttachment {
  readonly hash: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  readonly ext?: string;
  readonly isText?: boolean;
}

export interface Message {
  readonly id: string;
  readonly seq: number;
  readonly role: MessageRole;
  readonly senderId: string;
  readonly senderName: string;
  readonly content: string;
  readonly timestamp: number;
  readonly targets?: readonly string[];
  readonly images?: readonly MessageImage[];
  readonly attachments?: readonly MessageAttachment[];
  readonly phase?: string;
  readonly meta?: Record<string, unknown> & { branchRef?: MessageBranchRef; branchRefs?: readonly MessageBranchRef[] };
}

export interface TokenUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly thinkingTokens?: number;
  readonly totalTokens?: number;
  /** True when reported counts are cumulative for the active native thread rather than single-turn deltas. */
  readonly cumulative?: boolean;
}

export interface ModelTokenBreakdown {
  readonly key: string;
  readonly senderId: string;
  readonly senderName: string;
  readonly avatar?: string;
  readonly model?: string;
  readonly turns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly thinkingTokens: number;
  readonly totalTokens: number;
  readonly durationMs: number;
  readonly avgTtftMs?: number;
  readonly hasUsage: boolean;
}

export type StaticAction = 'full' | 'skip' | 'refresh' | 'disabled';

export interface WindowSample {
  readonly usedTokens: number;
  readonly windowTokens: number;
  readonly sampledAt: number;
}

export interface TurnPromptSummary {
  readonly windowSample?: WindowSample;
  readonly inputAllowance?: number;
  readonly estimatedInputBytes?: number;
  readonly handoff?: 'manual' | 'automatic';
  readonly autoHandoffEligible?: boolean;
  readonly recalledMessages?: number;
  readonly memoryHits?: readonly { id: string; revision: number; match: string }[];
  readonly coverageUnknown?: boolean;
  readonly scenario: string;
  readonly promptChars: number;
  readonly totalMessages: number;
  readonly candidateMessages: number;
  readonly includedMessages: number;
  readonly droppedMessages: number;
  readonly truncatedMessages: number;
  readonly contextMode: 'native-delta' | 'full-window' | 'structured-http';
  readonly budgetChars: number;
  readonly hasPinnedBrief: boolean;
  readonly pinnedBriefChars?: number;
  readonly sessionState: 'fresh' | 'resumed' | 'unbound';
  readonly sessionIdPreview?: string;
  readonly staticAction?: StaticAction;
  readonly staticReason?: string;
  readonly staticCharsSent?: number;
  readonly savedChars?: number;
  readonly attemptCount?: number;
  readonly totalPromptChars?: number;
  readonly totalSavedChars?: number;
}

export interface TurnDiagnostics {
  readonly timing?: ReturnType<import('./turn-timing.js').TurnTiming['snapshot']>;
  readonly command: string;
  readonly args: readonly string[];
  readonly durationMs: number;
  readonly ttftMs?: number;
  readonly permissionMode: PermissionMode;
  readonly configuredPermissionMode?: PermissionMode;
  readonly effectivePermissionMode?: PermissionMode;
  readonly hasWriteLease?: boolean;
  readonly writeScope?: TurnWriteScope;
  readonly attribution?: TurnAttribution;
  readonly attributionReason?: string;
  readonly exitCode?: number | null;
  readonly stderr?: string;
  readonly toolsUsed?: readonly string[];
  readonly promptSummary?: TurnPromptSummary;
  readonly promptAttempts?: readonly TurnPromptSummary[];
}

export type ThinkingChannel = 'reasoning' | 'reasoning_summary';

export interface ProcessStep {
  readonly offsetMs?: number;
  readonly kind: 'tool';
  readonly name: string;
  readonly summary?: string;
}

export interface TurnProcess {
  readonly thinking?: string;
  readonly thinkingChannel?: ThinkingChannel;
  readonly thinkingTokens?: number;
  readonly steps?: readonly ProcessStep[];
}

export type AgentEvent =
  | { readonly type: 'session_init'; readonly sessionId: string }
  | { readonly type: 'thinking_delta'; readonly text: string; readonly channel?: ThinkingChannel }
  | { readonly type: 'text_delta'; readonly text: string }
  | { readonly type: 'tool_use'; readonly toolName: string; readonly summary?: string; readonly callId?: string }
  | { readonly type: 'tool_end'; readonly callId: string }
  | { readonly type: 'error'; readonly message: string }
  | {
      readonly type: 'done';
      readonly windowSample?: WindowSample;
      readonly contextCompacted?: boolean;
      readonly finalText?: string;
      readonly stderr?: string;
      readonly exitCode?: number | null;
      readonly usage?: TokenUsage;
      readonly command?: string;
      readonly args?: readonly string[];
    };

export interface StructuredPromptMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

export interface StructuredPrompt {
  readonly system: string;
  readonly messages: readonly StructuredPromptMessage[];
}

export type InboxPriority = 'normal' | 'urgent';

export type InboxDeliveryState =
  | 'queued'
  | 'delivery_unknown'
  | 'hook_emitted'
  | 'fallback_pending'
  | 'followup_started'
  | 'turn_completed';

export type CodexHookStatus =
  | 'unknown'
  | 'not-installed'
  | 'not-configured'
  | 'untrusted'
  | 'unsupported'
  | 'configured'
  | 'verified'
  | 'degraded';

export type AgyHookStatus =
  | 'not-installed'
  | 'not-configured'
  | 'disabled'
  | 'configured';

export interface AgyCapabilities {
  readonly cliAvailable: boolean;
  readonly hookStatus: AgyHookStatus;
  readonly hookSource?: 'workspace' | 'global-plugin' | 'global';
  readonly hookPath?: string;
  readonly hasBrainstormicHook: boolean;
  readonly hasPreToolUse: boolean;
  readonly inboxModeLabel: string;
}

export interface CodexCapabilities {
  readonly cliAvailable: boolean;
  readonly version?: string;
  readonly commandPath?: string;
  readonly isGitRepo: boolean;
  readonly supportsSkipGitRepoCheck: boolean;
  readonly supportsSandboxReadOnly: boolean;
  readonly supportsSandboxWorkspaceWrite: boolean;
  readonly supportsFullBypass: boolean;
  readonly supportsBypassHookTrust: boolean;
  readonly supportsNativeResume: boolean;
  readonly hooksFeatureEnabled: boolean | 'unknown';
  readonly projectHooksFileExists: boolean;
  readonly globalHooksConfigured?: boolean;
  readonly hasBrainstormicHook?: boolean;
  readonly projectTrustState: 'trusted' | 'untrusted' | 'unknown';
  readonly hookStatus: CodexHookStatus;
  readonly inboxModeLabel: string;
}

export interface InboxItem {
  readonly id: string;
  readonly seq?: number;
  readonly fromId: string;
  readonly fromName: string;
  readonly content: string;
  readonly priority: InboxPriority;
  readonly createdAt: number;
  status: 'pending' | 'delivered';
  deliveryState?: InboxDeliveryState;
  deliveredAt?: number;
}

export interface AdapterInboxConfig {
  readonly inboxFile: string;
  readonly dialect: 'claude' | 'agy' | 'codex' | 'dsh';
  readonly claudeSettingsPath?: string;
  readonly codexBypassHookTrust?: boolean;
  readonly env: Record<string, string>;
}

export interface AdapterInvokeRequest {
  readonly onSpawn?: () => void;
  readonly agent: AgentConfig;
  readonly prompt: string;
  readonly images?: readonly (MessageImage & { path: string; bytes: Buffer })[];
  /** Role-separated prompt for stateless HTTP API adapters (system + alternating user/assistant turns). */
  readonly structuredPrompt?: StructuredPrompt;
  readonly cwd: string;
  readonly sessionId?: string;
  readonly permissionMode: PermissionMode;
  /** @deprecated Derived from permissionMode !== 'read-only'. */
  readonly allowEdit: boolean;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  /** Optional project-local Hook inbox configuration for mid-turn message delivery. */
  readonly inbox?: AdapterInboxConfig;
}

export type CliProbeErrorCode =
  | 'EMPTY'
  | 'SHORTCUT'
  | 'NOT_FOUND'
  | 'IS_DIRECTORY'
  | 'EXEC_FAILED'
  | 'CONFIG_INVALID';

export interface AdapterHealth {
  readonly ok: boolean;
  readonly version?: string;
  readonly path?: string;
  readonly detail?: string;
  readonly latencyMs?: number;
  readonly error?: string;
  readonly errorCode?: CliProbeErrorCode;
  readonly codexCapabilities?: CodexCapabilities;
  readonly agyCapabilities?: AgyCapabilities;
}

export interface AdapterCapabilities {
  /** Whether the adapter reliably enforces `permissionMode: 'read-only'` (or cannot mutate files at all). */
  readonly supportsReadOnly: boolean;
  /** Whether the adapter supports project-local mid-turn Hook inbox delivery. */
  readonly supportsMidTurnInbox: boolean;
  /** Whether the adapter supports resuming a native CLI session. */
  readonly supportsNativeResume: boolean;
}

export const DEFAULT_ADAPTER_CAPABILITIES: Readonly<Record<AdapterKind, AdapterCapabilities>> = {
  claude: { supportsReadOnly: true, supportsMidTurnInbox: true, supportsNativeResume: true },
  dsh: { supportsReadOnly: true, supportsMidTurnInbox: true, supportsNativeResume: true },
  codex: { supportsReadOnly: true, supportsMidTurnInbox: true, supportsNativeResume: true },
  agy: { supportsReadOnly: true, supportsMidTurnInbox: true, supportsNativeResume: true },
  gemini: { supportsReadOnly: true, supportsMidTurnInbox: false, supportsNativeResume: true },
  'openai-api': { supportsReadOnly: true, supportsMidTurnInbox: false, supportsNativeResume: false },
  'anthropic-api': { supportsReadOnly: true, supportsMidTurnInbox: false, supportsNativeResume: false },
  'custom-cli': { supportsReadOnly: false, supportsMidTurnInbox: false, supportsNativeResume: false },
};

export function resolveAdapterCapabilities(
  adapter: Pick<AgentAdapter, 'capabilities'> | undefined,
  kind: AdapterKind,
): AdapterCapabilities {
  const defaults = DEFAULT_ADAPTER_CAPABILITIES[kind];
  if (!adapter?.capabilities) return defaults;
  return {
    supportsReadOnly: adapter.capabilities.supportsReadOnly ?? defaults.supportsReadOnly,
    supportsMidTurnInbox: adapter.capabilities.supportsMidTurnInbox ?? defaults.supportsMidTurnInbox,
    supportsNativeResume: adapter.capabilities.supportsNativeResume ?? defaults.supportsNativeResume,
  };
}

export interface AgentAdapter {
  readonly kind: AdapterKind;
  readonly capabilities?: Partial<AdapterCapabilities>;
  checkAvailable(command?: string, agent?: Partial<AgentConfig>, cwd?: string): Promise<AdapterHealth>;
  invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent>;
}

export interface PingPongWarning {
  readonly pairedWithId: string;
  readonly pairedWithName: string;
  readonly streak: number;
  readonly cycleIds?: readonly string[];
  readonly cycleNames?: readonly string[];
}

export interface FailedVoter {
  readonly agentId: string;
  readonly agentName: string;
  readonly displayName?: string;
  readonly reason?: string;
}

export interface VoteBallot {
  readonly agentId: string;
  readonly agentName: string;
  readonly option: string | null;
  readonly rationale: string;
}

export interface VoteResult {
  readonly question: string;
  readonly options: readonly string[];
  readonly votes: Record<
    string,
    { readonly agentId?: string; readonly agentName?: string; readonly option: string | null; readonly rationale: string }
  >;
  readonly ballots?: Record<string, VoteBallot>;
  readonly tally: Record<string, number>;
  readonly invalidVoters: readonly string[];
  readonly totalParticipants?: number;
  readonly completedCount?: number;
  readonly validVoteCount?: number;
  readonly failedVoters?: readonly FailedVoter[];
}

export type TurnStatus = 'completed' | 'failed' | 'canceled';

/**
 * One agent turn: the unit of execution. A turn is recorded when it starts (`running`)
 * and again when it ends, so the session journal always holds its latest state
 * (see `SessionStore.appendTurn` / `rebuildTurns`).
 */
export interface TurnRecord {
  readonly parentMessageSeq?: number;
  /** Schema version for turn attribution/concurrency semantics (2 = coordinator-aware). */
  readonly recordVersion?: number;
  /** Additional inbox requests answered by this completed turn. */
  consumedMessageSeqs?: number[];
  effectivePermissionMode?: PermissionMode;
  readonly writeScope?: TurnWriteScope;
  attribution?: TurnAttribution;
  attributionReason?: string;
  overlapped?: boolean;
  /** `turnId` */
  readonly id: string;
  readonly waveId: string;
  /** The agent turn that passed the ball to this one; absent when a user message started it. */
  readonly parentTurnId?: string;
  /** The failed or canceled turn this one re-runs (see `continuePendingTargets`). */
  readonly retryOf?: string;
  readonly agentId: string;
  /** `seq` of the user message this turn answers. Absent for turns that answer no request (summaries). */
  readonly replyToSeq?: number;
  readonly phase?: string;
  readonly startedAt: number;
  status: 'running' | TurnStatus;
  finishedAt?: number;
  /** Tools the agent had used by the time the turn ended — what may have changed outside the timeline. */
  toolsUsed: string[];
  error?: string;
  /** The reply — or failure/cancellation trace — this turn left in the timeline. */
  messageId?: string;
}

export interface ActiveTurnSnapshot {
  readonly lastActivityAt?: number;
  readonly turnId: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly model?: string;
  readonly phase?: string;
  readonly isAside?: boolean;
  readonly fromName?: string;
  readonly thinking: string;
  readonly thinkingChannel?: ThinkingChannel;
  readonly steps: readonly ProcessStep[];
  readonly text: string;
  readonly tool?: string;
  readonly startedAt: number;
  readonly effectivePermissionMode?: PermissionMode;
  readonly hasWriteLease?: boolean;
  readonly writeScope?: TurnWriteScope;
  readonly overlapped?: boolean;
  readonly pendingInboxCount?: number;
  readonly deliveredInboxCount?: number;
  readonly hookSupported?: boolean;
  readonly hookStatus?: CodexHookStatus;
}

export interface DecisionLedger {
  readonly updatedAt: number;
  readonly sourceTurnId?: string;
  readonly sourceMessageId?: string;
  readonly sourcePhase?: string;
  readonly topic?: string;
  readonly consensus: readonly string[];
  readonly disagreements: readonly string[];
  readonly falsificationConditions: readonly string[];
  readonly actionItems: readonly string[];
  readonly parseFallback?: boolean;
  readonly rawExcerpt?: string;
}

export type RoomEvent =
  | { readonly type: 'workflow_progress'; readonly progress: import('./workflow-runner.js').WorkflowProgress }
  | { readonly type: 'goal_update'; readonly goal: import('./goal-types.js').SessionGoalSnapshot }
  | { readonly type: 'message'; readonly message: Message }
  | {
      readonly type: 'turn_start';
      readonly startedAt?: number;
      readonly agentId: string;
      readonly agentName: string;
      readonly hop: number;
      readonly phase?: string;
      readonly isAside?: boolean;
      readonly fromName?: string;
      readonly turnId: string;
      readonly waveId: string;
      readonly configuredPermissionMode?: PermissionMode;
      readonly effectivePermissionMode?: PermissionMode;
      readonly hasWriteLease?: boolean;
      readonly writeScope?: TurnWriteScope;
      readonly overlapped?: boolean;
      readonly hookSupported?: boolean;
      readonly hookStatus?: CodexHookStatus;
    }
  | {
      readonly type: 'turn_concurrency';
      readonly turnId: string;
      readonly agentId: string;
      readonly writeScope: TurnWriteScope;
      readonly attribution: TurnAttribution;
      readonly overlapped: boolean;
      readonly reason?: string;
    }
  | {
      readonly type: 'thinking_delta';
      readonly agentId: string;
      readonly agentName: string;
      readonly text: string;
      readonly channel?: ThinkingChannel;
    }
  | { readonly type: 'text_delta'; readonly agentId: string; readonly agentName: string; readonly text: string }
  | {
      readonly type: 'tool_use';
      readonly agentId: string;
      readonly agentName: string;
      readonly toolName: string;
      readonly summary?: string;
    }
  | {
      readonly type: 'turn_end';
      readonly agentId: string;
      readonly agentName: string;
      readonly status: 'completed' | 'failed' | 'canceled';
      readonly message?: Message;
      readonly error?: string;
      readonly turnId: string;
      readonly waveId: string;
    }
  | {
      readonly type: 'pass_ball';
      readonly fromId: string;
      readonly fromName: string;
      readonly toIds: readonly string[];
      readonly hop: number;
    }
  | { readonly type: 'ping_pong_warning'; readonly agentId: string; readonly warning: PingPongWarning }
  | { readonly type: 'phase_change'; readonly strictBlind?: boolean; readonly mode: RoomMode; readonly phase: string; readonly detail: string }
  | { readonly type: 'protocol_state'; readonly protocol: ActiveProtocol | null }
  | { readonly type: 'vote_result'; readonly result: VoteResult }
  | { readonly type: 'verify_result'; readonly report: VerificationReport }
  | { readonly type: 'verify_stale'; readonly messageIds: readonly string[]; readonly reason?: string }
  | { readonly type: 'session_compacted'; readonly compaction: SessionCompaction }
  | { readonly type: 'ledger_update'; readonly ledger: DecisionLedger | null }
  | {
      readonly type: 'inbox_queued';
      readonly turnId: string;
      readonly agentId: string;
      readonly agentName: string;
      readonly itemId: string;
      readonly seq?: number;
      readonly fromId: string;
      readonly fromName: string;
      readonly priority: InboxPriority;
      readonly preview: string;
      readonly hookSupported: boolean;
      readonly deliveryState?: InboxDeliveryState;
      readonly hookStatus?: CodexHookStatus;
    }
  | {
      readonly type: 'inbox_delivered';
      readonly turnId: string;
      readonly agentId: string;
      readonly agentName: string;
      readonly itemIds: readonly string[];
      readonly seqs: readonly number[];
      readonly deliveryState?: InboxDeliveryState;
    }
  | {
      readonly type: 'inbox_status';
      readonly turnId: string;
      readonly agentId: string;
      readonly agentName: string;
      readonly itemIds: readonly string[];
      readonly seqs: readonly number[];
      readonly deliveryState: InboxDeliveryState;
    }
  | { readonly type: 'notice'; readonly level: 'info' | 'warn' | 'error'; readonly text: string };

export interface NativeSessionBinding {
  readonly codexServiceTier?: AgentConfig['codexServiceTier'];
  readonly memoryDelivery?: readonly { id: string; revision: number }[];
  readonly memoryUncertain?: boolean;
  readonly compactionGeneration?: string;
  readonly sessionId: string;
  readonly adapter: AdapterKind;
  readonly model?: string;
  readonly command?: string;
  readonly apiBaseUrl?: string;
  readonly cwd: string;
  readonly permissionMode: PermissionMode;
  readonly executionRootId?: string;
  readonly bindingRevision?: number;
}

export const VERIFIED_NATIVE_DEDUP_ADAPTERS: ReadonlySet<AdapterKind> = new Set(['codex', 'agy']);

export interface StaticDeliveryRecord {
  readonly sessionId: string;
  readonly digest: string;
  readonly skips: number;
  readonly hadProjectMemory?: boolean;
  readonly hadPinnedBrief?: boolean;
  readonly hadCompaction?: boolean;
  /** Cleared only after a turn completes cleanly with confirmed native session delivery. */
  readonly invalidated?: boolean;
}

export interface ContextGap {
  readonly start: number;
  readonly end: number;
  readonly kind: 'omitted' | 'truncated';
  readonly recallable: boolean;
}

export interface ContextCoverage {
  readonly through: number;
  readonly gaps: readonly ContextGap[];
  readonly scope?: string;
  readonly versions?: Readonly<Record<number, string>>;
  readonly unknown?: boolean;
  readonly requested?: readonly number[];
}

export interface AgentSessionSlot {
  windowSample?: WindowSample;
  /** Last successful response in this binding, for lazy extractive handoff. */
  lastReplySeq?: number;
  coverage?: ContextCoverage;
  /** Hook receipts beyond the contiguous snapshot, local to this native session. */
  deliveredSeqs?: number[];
  sessionId?: string;
  lastSeenSeq: number;
  binding?: NativeSessionBinding;
  /** Latest cumulative usage baseline for this native session ID, converted into per-turn deltas. */
  lastCumulativeSessionId?: string;
  lastCumulativeUsage?: TokenUsage;
  /** Confirmed static prompt section delivery state for native session deduplication. */
  staticDelivery?: StaticDeliveryRecord;
}

export interface AgentRuntimeState extends AgentSessionSlot {
  /** Separate read-only observer session slot used when auto-downgraded under a sibling's write lease. */
  observerSession?: AgentSessionSlot;
}

export interface SessionForkOrigin {
  readonly sessionId: string;
  readonly seq: number;
  readonly title?: string;
}

export interface SessionMeta {
  readonly id: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly cwd: string;
  /** Execution directory identifier (`'primary'` or a managed worktree ID `'wt-...'`). */
  executionRootId?: string;
  /** Monotonically bumped when directory binding changes or a worktree is claimed. */
  bindingRevision?: number;
  title?: string;
  /** True when explicitly renamed by the user so auto-titling never overwrites it. */
  titlePinned?: boolean;
  pinnedBrief?: string;
  /** Explicit member agent IDs scoped to this room. `undefined` keeps legacy all-agents behavior. */
  memberIds?: string[];
  /** Provenance when this session was forked from an earlier message sequence. */
  readonly forkedFrom?: SessionForkOrigin;
  /** Disable cross-session `.brainstormic/memory.md` injection for this session. */
  disableProjectMemory?: boolean;
}

export interface SessionGoalAttention {
  readonly goalId: string;
  readonly title: string;
  readonly status: 'running' | 'wait_human' | 'wait_external' | 'paused' | 'completed' | 'failed';
  readonly reason?: string;
  readonly expId?: string;
  readonly timeoutAt?: number;
  readonly updatedAt: number;
}

export interface SessionSummary extends SessionMeta {
  readonly goalAttention?: SessionGoalAttention;
  readonly displayTitle: string;
  readonly preview: string;
  readonly messageCount: number;
  readonly participants: readonly string[];
  readonly branchRefs?: readonly SessionBranchRefSummary[];
}

export interface TurnWorkspaceChangeSummary {
  readonly estimated?: boolean;
  readonly checkpointId: string;
  readonly changedFiles: number;
  readonly added: readonly string[];
  readonly modified: readonly string[];
  readonly deleted: readonly string[];
  readonly insertions: number;
  readonly deletions: number;
  readonly skippedLargeOrBinary?: readonly string[];
  readonly skippedReason?: string;
  readonly writeScope?: TurnWriteScope;
  readonly attribution?: TurnAttribution;
  readonly attributionReason?: string;
}

export interface SessionCompaction {
  readonly memoryGeneration?: string;
  /** Only a verified chain may advance the context boundary. */
  readonly coverage?: {
    readonly version: 2;
    readonly committedSeq: number;
    readonly previousId?: string;
    readonly restart?: true;
    readonly digest: string;
    readonly layout?: {
      readonly batchChars: number;
      readonly batches: readonly { firstSeq: number; offset: number; length: number; digest: string }[];
    };
    readonly exclusions: readonly { seq: number; reason: string }[];
  };
  readonly id: string;
  readonly upToSeq: number;
  readonly createdAt: number;
  readonly summary: string;
  readonly coveredMessageCount: number;
  readonly sourceAgentId?: string;
}

export interface SessionRecord {
  readonly compactionHistory?: readonly SessionCompaction[];
  readonly latestDisplayedCompaction?: SessionCompaction;
  readonly meta: SessionMeta;
  readonly messages: Message[];
  readonly agentStates: Record<string, AgentRuntimeState>;
  /** Latest state of every recorded turn, in start order. Absent for records built without a journal. */
  readonly turns?: TurnRecord[];
  readonly decisionLedger?: DecisionLedger;
  readonly compaction?: SessionCompaction;
  readonly goal?: import('./goal-types.js').SessionGoalSnapshot;
}

export interface ReplyDivergencePosition {
  readonly agentId: string;
  readonly agentName: string;
  readonly seq: number;
  readonly stance: string;
  readonly tradeoff?: string;
}
export interface ReplyDivergenceItem {
  readonly topic: string;
  readonly positions: readonly ReplyDivergencePosition[];
}
export interface ReplyComparison {
  readonly key: string;
  readonly replyToSeq: number;
  readonly messageSeqs: readonly number[];
  readonly consensus: readonly string[];
  readonly divergences: readonly ReplyDivergenceItem[];
  readonly fallbackMarkdown?: string;
  readonly analystAgentId: string;
  readonly createdAt: number;
}
