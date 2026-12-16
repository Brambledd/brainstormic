import { randomUUID } from 'node:crypto';
import type { TurnWriteScope, WorkspaceConcurrencyMode } from './types.js';

export type WriteWaitBlockReason = 'workspace-serial' | 'room-writer' | 'exclusive-op';

export interface ActiveWriterInfo {
  readonly turnId: string;
  readonly sessionId: string;
  readonly kind: 'agent' | 'verifier';
  readonly agentId: string;
  readonly agentName: string;
  readonly startedAt: number;
  readonly writeScope: Exclude<TurnWriteScope, 'none'>;
  readonly overlapped: boolean;
  readonly overlapReason?: string;
}

export interface WaitingWriterInfo {
  readonly waiterId: string;
  readonly sessionId: string;
  readonly kind: 'agent' | 'verifier';
  readonly agentId: string;
  readonly agentName: string;
  readonly queuedAt: number;
  readonly blockReason: WriteWaitBlockReason;
  readonly blockerSessionId?: string;
  readonly blockerAgentName?: string;
}

export interface ExclusiveOperationInfo {
  readonly opId: string;
  readonly opName: string;
  readonly sessionId?: string;
  readonly startedAt: number;
}

export interface WritePermit {
  readonly token: string;
  readonly turnId: string;
  readonly writeScope: Exclude<TurnWriteScope, 'none'>;
  readonly overlapped: boolean;
  readonly overlapReason?: string;
  readonly overlappingPeers: readonly ActiveWriterInfo[];
}

export interface WritePermitRequest {
  readonly turnId: string;
  readonly kind: 'agent' | 'verifier';
  readonly sessionId: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly onOverlap?: (reason: string, peers: readonly ActiveWriterInfo[]) => void;
}

export type AcquirePermitResult =
  | { readonly ok: true; readonly permit: WritePermit }
  | {
      readonly ok: false;
      readonly reason: WriteWaitBlockReason | 'persistence-failed';
      readonly message: string;
      readonly blockerSessionId?: string;
      readonly blockerAgentName?: string;
    };

export interface CoordinatorSnapshot {
  readonly mode: WorkspaceConcurrencyMode;
  readonly activeWriters: readonly ActiveWriterInfo[];
  readonly waitingWriters: readonly WaitingWriterInfo[];
  readonly exclusiveOp: ExclusiveOperationInfo | null;
  readonly directoryChangeGen: number;
}

interface InternalActiveWriter {
  readonly token: string;
  readonly turnId: string;
  readonly sessionId: string;
  readonly kind: 'agent' | 'verifier';
  readonly agentId: string;
  readonly agentName: string;
  readonly startedAt: number;
  readonly writeScope: Exclude<TurnWriteScope, 'none'>;
  overlapped: boolean;
  overlapReason?: string;
  readonly onOverlap?: (reason: string, peers: readonly ActiveWriterInfo[]) => void;
}

interface InternalWaiter {
  readonly waiterId: string;
  readonly sessionId: string;
  readonly kind: 'agent' | 'verifier';
  readonly agentId: string;
  readonly agentName: string;
  readonly queuedAt: number;
  blockReason: WriteWaitBlockReason;
  blockerSessionId?: string;
  blockerAgentName?: string;
  state: 'waiting' | 'woken' | 'canceled';
  readonly resolve: (outcome: 'ready' | 'canceled') => void;
  cleanup?: () => void;
}

interface InternalExclusiveOp extends ExclusiveOperationInfo {
  readonly token: string;
}

function toPublicWriter(w: InternalActiveWriter): ActiveWriterInfo {
  return {
    turnId: w.turnId,
    sessionId: w.sessionId,
    kind: w.kind,
    agentId: w.agentId,
    agentName: w.agentName,
    startedAt: w.startedAt,
    writeScope: w.writeScope,
    overlapped: w.overlapped,
    ...(w.overlapReason ? { overlapReason: w.overlapReason } : {}),
  };
}

/**
 * Coordinates writable operations sharing a single working directory.
 *
 * - `serial` mode permits at most one active writer across the entire directory,
 *   waking queued writers in strict FIFO order.
 * - `shared` mode permits concurrent writers from distinct rooms (`sessionId`),
 *   keeping at most one active writer per room and notifying all active writers
 *   before an overlapping writer starts so snapshot attribution stays safe.
 * - Exclusive operations (Git writes, checkpoint rollbacks) enter synchronously
 *   only when there are zero active writers and zero queued waiters.
 */
export class WorkspaceCoordinator {
  private mode: WorkspaceConcurrencyMode;
  private readonly activeWriters = new Map<string, InternalActiveWriter>();
  private readonly tokenToTurnId = new Map<string, string>();
  private readonly waiters: InternalWaiter[] = [];
  private exclusiveOp: InternalExclusiveOp | null = null;
  private directoryChangeGen = 0;
  private readonly listeners = new Set<() => void>();
  private readonly onChange?: () => void;
  private readonly onDirectoryChangeGenBump?: (gen: number) => void;

  constructor(options?: {
    readonly mode?: WorkspaceConcurrencyMode;
    readonly onChange?: () => void;
    readonly initialDirectoryChangeGen?: number;
    readonly onDirectoryChangeGenBump?: (gen: number) => void;
  }) {
    this.mode = options?.mode ?? 'serial';
    this.onChange = options?.onChange;
    this.directoryChangeGen = options?.initialDirectoryChangeGen ?? 0;
    this.onDirectoryChangeGenBump = options?.onDirectoryChangeGenBump;
  }

  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    this.onChange?.();
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Listeners must not break coordinator state transitions.
      }
    }
  }

  getMode(): WorkspaceConcurrencyMode {
    return this.mode;
  }

  hasActiveWork(): boolean {
    return this.activeWriters.size > 0 || this.waiters.length > 0 || this.exclusiveOp !== null;
  }

  canSwitchMode(): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    if (this.exclusiveOp) {
      return {
        ok: false,
        reason: `当前正在执行「${this.exclusiveOp.opName}」，请等待完成后再切换并发策略。`,
      };
    }
    if (this.activeWriters.size > 0 || this.waiters.length > 0) {
      return {
        ok: false,
        reason: '当前工作目录仍有讨论回合在执行或排队等待中，请先等待完成或停止后再切换并发策略。',
      };
    }
    return { ok: true };
  }

  setMode(mode: WorkspaceConcurrencyMode): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    if (this.mode === mode) return { ok: true };
    const check = this.canSwitchMode();
    if (!check.ok) return check;
    this.mode = mode;
    this.notify();
    return { ok: true };
  }

  /** Force-update mode only when constructing or testing an idle coordinator. */
  setModeIfIdle(mode: WorkspaceConcurrencyMode): boolean {
    if (this.mode === mode) return true;
    if (this.hasActiveWork()) return false;
    this.mode = mode;
    this.notify();
    return true;
  }

  getDirectoryChangeGen(): number {
    return this.directoryChangeGen;
  }

  bumpDirectoryChangeGen(): number {
    this.directoryChangeGen += 1;
    this.onDirectoryChangeGenBump?.(this.directoryChangeGen);
    this.notify();
    return this.directoryChangeGen;
  }

  isExclusiveBusy(): boolean {
    return this.exclusiveOp !== null;
  }

  getExclusiveOp(): ExclusiveOperationInfo | null {
    if (!this.exclusiveOp) return null;
    return {
      opId: this.exclusiveOp.opId,
      opName: this.exclusiveOp.opName,
      ...(this.exclusiveOp.sessionId ? { sessionId: this.exclusiveOp.sessionId } : {}),
      startedAt: this.exclusiveOp.startedAt,
    };
  }

  tryEnterExclusive(
    opId: string,
    opName: string,
    sessionId?: string,
  ): { readonly ok: true; readonly release: () => void } | { readonly ok: false; readonly reason: string } {
    if (this.exclusiveOp) {
      return {
        ok: false,
        reason: `另一项独占操作（${this.exclusiveOp.opName}）正在进行中，请稍后重试。`,
      };
    }
    if (this.activeWriters.size > 0) {
      return {
        ok: false,
        reason: '当前仍有讨论室在运行或写入工作区，请等待完成后再操作。',
      };
    }
    if (this.waiters.length > 0) {
      return {
        ok: false,
        reason: '当前仍有讨论室正在排队等待写入，请先等待或取消排队后再操作。',
      };
    }
    const token = randomUUID();
    this.exclusiveOp = {
      token,
      opId,
      opName,
      ...(sessionId ? { sessionId } : {}),
      startedAt: Date.now(),
    };
    this.notify();
    return {
      ok: true,
      release: () => {
        if (this.exclusiveOp?.token !== token) return;
        this.exclusiveOp = null;
        this.dispatchWaiters();
        this.notify();
      },
    };
  }

  hasActiveWriterInSession(sessionId: string): boolean {
    for (const w of this.activeWriters.values()) {
      if (w.sessionId === sessionId) return true;
    }
    return false;
  }

  getActiveWriters(excludeSessionId?: string): ActiveWriterInfo[] {
    const list: ActiveWriterInfo[] = [];
    for (const w of this.activeWriters.values()) {
      if (excludeSessionId && w.sessionId === excludeSessionId) continue;
      list.push(toPublicWriter(w));
    }
    return list;
  }

  getWaitersForSession(sessionId: string): WaitingWriterInfo[] {
    return this.waiters
      .filter((w) => w.sessionId === sessionId && w.state !== 'canceled')
      .map((w) => ({
        waiterId: w.waiterId,
        sessionId: w.sessionId,
        kind: w.kind,
        agentId: w.agentId,
        agentName: w.agentName,
        queuedAt: w.queuedAt,
        blockReason: w.blockReason,
        ...(w.blockerSessionId ? { blockerSessionId: w.blockerSessionId } : {}),
        ...(w.blockerAgentName ? { blockerAgentName: w.blockerAgentName } : {}),
      }));
  }

  isSessionWaiting(sessionId: string): boolean {
    return this.waiters.some((w) => w.sessionId === sessionId && w.state === 'waiting');
  }

  getSnapshot(): CoordinatorSnapshot {
    return {
      mode: this.mode,
      activeWriters: [...this.activeWriters.values()].map(toPublicWriter),
      waitingWriters: this.waiters
        .filter((w) => w.state !== 'canceled')
        .map((w) => ({
          waiterId: w.waiterId,
          sessionId: w.sessionId,
          kind: w.kind,
          agentId: w.agentId,
          agentName: w.agentName,
          queuedAt: w.queuedAt,
          blockReason: w.blockReason,
          ...(w.blockerSessionId ? { blockerSessionId: w.blockerSessionId } : {}),
          ...(w.blockerAgentName ? { blockerAgentName: w.blockerAgentName } : {}),
        })),
      exclusiveOp: this.getExclusiveOp(),
      directoryChangeGen: this.directoryChangeGen,
    };
  }

  private checkBlocker(
    sessionId: string,
    claimingWaiterId?: string,
  ): {
    readonly reason: WriteWaitBlockReason;
    readonly message: string;
    readonly blockerSessionId?: string;
    readonly blockerAgentName?: string;
  } | null {
    if (this.exclusiveOp) {
      return {
        reason: 'exclusive-op',
        message: `工作区正在执行「${this.exclusiveOp.opName}」，请等待完成后再写入。`,
        ...(this.exclusiveOp.sessionId ? { blockerSessionId: this.exclusiveOp.sessionId } : {}),
        blockerAgentName: this.exclusiveOp.opName,
      };
    }

    for (const w of this.activeWriters.values()) {
      if (w.sessionId === sessionId) {
        return {
          reason: 'room-writer',
          message: `本讨论室写许可正由 ${w.agentName} 持有。`,
          blockerSessionId: w.sessionId,
          blockerAgentName: w.agentName,
        };
      }
    }

    if (this.mode === 'serial') {
      const firstWriter = this.activeWriters.values().next().value as InternalActiveWriter | undefined;
      if (firstWriter) {
        return {
          reason: 'workspace-serial',
          message: `工作区写锁正由 ${firstWriter.agentName} 持有。`,
          blockerSessionId: firstWriter.sessionId,
          blockerAgentName: firstWriter.agentName,
        };
      }
      // Prevent newcomers (and out-of-order waiters) from jumping ahead of FIFO queue.
      const head = this.waiters.find((w) => w.state !== 'canceled');
      if (head && head.waiterId !== claimingWaiterId) {
        return {
          reason: 'workspace-serial',
          message: `工作区写锁排队中（队首：${head.agentName}）。`,
          blockerSessionId: head.sessionId,
          blockerAgentName: head.agentName,
        };
      }
    } else {
      // In shared mode, ensure FIFO ordering within the same room (`sessionId`) or ahead of an earlier woken waiter for the same room.
      for (const w of this.waiters) {
        if (w.state === 'canceled') continue;
        if (w.waiterId === claimingWaiterId) break;
        if (w.sessionId === sessionId) {
          return {
            reason: 'room-writer',
            message: `本讨论室已有成员（${w.agentName}）正在排队等待写入。`,
            blockerSessionId: w.sessionId,
            blockerAgentName: w.agentName,
          };
        }
      }
    }

    return null;
  }

  private grantPermitSync(req: WritePermitRequest): AcquirePermitResult {
    const existingWriters = [...this.activeWriters.values()];
    const writeScope: Exclude<TurnWriteScope, 'none'> = this.mode === 'serial' ? 'workspace' : 'room';
    const existingPublic = existingWriters.map(toPublicWriter);
    const overlapped = existingWriters.length > 0;
    let overlapReason: string | undefined;

    if (overlapped) {
      const peerNames = existingWriters.map((w) => w.agentName).join('、');
      overlapReason = `与同目录并行任务（${peerNames}）存在可写时段重叠`;

      const incomingSummary: ActiveWriterInfo = {
        turnId: req.turnId,
        sessionId: req.sessionId,
        kind: req.kind,
        agentId: req.agentId,
        agentName: req.agentName,
        startedAt: Date.now(),
        writeScope,
        overlapped: true,
        overlapReason,
      };
      const reasonForExisting = `与同目录并行任务（${req.agentName}）存在可写时段重叠`;

      for (const existing of existingWriters) {
        existing.overlapped = true;
        if (!existing.overlapReason) {
          existing.overlapReason = reasonForExisting;
        }
        try {
          existing.onOverlap?.(reasonForExisting, [incomingSummary]);
        } catch (err) {
          // Persistence failure on overlap tracking: conservatively refuse the incoming writer
          // while existing writers stay marked overlapped in memory (and thus cannot rollback).
          this.notify();
          return {
            ok: false,
            reason: 'persistence-failed',
            message:
              err instanceof Error
                ? `无法持久化并发重叠状态，已拒绝新写入：${err.message}`
                : '无法持久化并发重叠状态，已拒绝新写入。',
          };
        }
      }
    }

    const token = randomUUID();
    const entry: InternalActiveWriter = {
      token,
      turnId: req.turnId,
      sessionId: req.sessionId,
      kind: req.kind,
      agentId: req.agentId,
      agentName: req.agentName,
      startedAt: Date.now(),
      writeScope,
      overlapped,
      ...(overlapReason ? { overlapReason } : {}),
      ...(req.onOverlap ? { onOverlap: req.onOverlap } : {}),
    };

    this.activeWriters.set(req.turnId, entry);
    this.tokenToTurnId.set(token, req.turnId);
    this.notify();

    return {
      ok: true,
      permit: {
        token,
        turnId: req.turnId,
        writeScope,
        overlapped,
        ...(overlapReason ? { overlapReason } : {}),
        overlappingPeers: existingPublic,
      },
    };
  }

  tryAcquireWritePermit(req: WritePermitRequest): AcquirePermitResult {
    const blocker = this.checkBlocker(req.sessionId);
    if (blocker) {
      return {
        ok: false,
        reason: blocker.reason,
        message: blocker.message,
        ...(blocker.blockerSessionId ? { blockerSessionId: blocker.blockerSessionId } : {}),
        ...(blocker.blockerAgentName ? { blockerAgentName: blocker.blockerAgentName } : {}),
      };
    }
    return this.grantPermitSync(req);
  }

  waitForTurn(
    req: Pick<WritePermitRequest, 'kind' | 'sessionId' | 'agentId' | 'agentName'> & { readonly queuedAt?: number },
    signals: readonly AbortSignal[],
  ): {
    readonly waiterId: string;
    readonly blockReason: WriteWaitBlockReason;
    readonly blockerSessionId?: string;
    readonly blockerAgentName?: string;
    readonly promise: Promise<'ready' | 'canceled'>;
  } {
    const waiterId = randomUUID();
    const blocker = this.checkBlocker(req.sessionId);
    const blockReason: WriteWaitBlockReason = blocker?.reason ?? (this.mode === 'serial' ? 'workspace-serial' : 'room-writer');

    if (signals.some((s) => s.aborted)) {
      return {
        waiterId,
        blockReason,
        ...(blocker?.blockerSessionId ? { blockerSessionId: blocker.blockerSessionId } : {}),
        ...(blocker?.blockerAgentName ? { blockerAgentName: blocker.blockerAgentName } : {}),
        promise: Promise.resolve('canceled'),
      };
    }

    let resolveWait!: (outcome: 'ready' | 'canceled') => void;
    const promise = new Promise<'ready' | 'canceled'>((resolve) => {
      resolveWait = resolve;
    });

    const waiter: InternalWaiter = {
      waiterId,
      sessionId: req.sessionId,
      kind: req.kind,
      agentId: req.agentId,
      agentName: req.agentName,
      queuedAt: req.queuedAt ?? Date.now(),
      blockReason,
      ...(blocker?.blockerSessionId ? { blockerSessionId: blocker.blockerSessionId } : {}),
      ...(blocker?.blockerAgentName ? { blockerAgentName: blocker.blockerAgentName } : {}),
      state: 'waiting',
      resolve: resolveWait,
    };

    const onAbort = () => {
      this.cancelWaiter(waiterId);
    };
    for (const sig of signals) {
      sig.addEventListener('abort', onAbort, { once: true });
    }
    waiter.cleanup = () => {
      for (const sig of signals) {
        sig.removeEventListener('abort', onAbort);
      }
    };

    this.waiters.push(waiter);
    this.notify();

    return {
      waiterId,
      blockReason,
      ...(waiter.blockerSessionId ? { blockerSessionId: waiter.blockerSessionId } : {}),
      ...(waiter.blockerAgentName ? { blockerAgentName: waiter.blockerAgentName } : {}),
      promise,
    };
  }

  claimAndAcquire(waiterId: string, req: WritePermitRequest): AcquirePermitResult {
    const idx = this.waiters.findIndex((w) => w.waiterId === waiterId);
    if (idx !== -1) {
      const waiter = this.waiters[idx]!;
      waiter.cleanup?.();
      this.waiters.splice(idx, 1);
    }

    const blocker = this.checkBlocker(req.sessionId);
    if (blocker) {
      this.dispatchWaiters();
      this.notify();
      return {
        ok: false,
        reason: blocker.reason,
        message: blocker.message,
        ...(blocker.blockerSessionId ? { blockerSessionId: blocker.blockerSessionId } : {}),
        ...(blocker.blockerAgentName ? { blockerAgentName: blocker.blockerAgentName } : {}),
      };
    }
    const result = this.grantPermitSync(req);
    if (!result.ok) {
      this.dispatchWaiters();
    }
    return result;
  }

  cancelWaiter(waiterId: string): void {
    const idx = this.waiters.findIndex((w) => w.waiterId === waiterId);
    if (idx === -1) return;
    const [waiter] = this.waiters.splice(idx, 1);
    if (!waiter) return;
    const wasWoken = waiter.state === 'woken';
    waiter.state = 'canceled';
    waiter.cleanup?.();
    waiter.resolve('canceled');
    if (wasWoken || idx === 0) {
      this.dispatchWaiters();
    }
    this.notify();
  }

  release(token: string): boolean {
    const turnId = this.tokenToTurnId.get(token);
    if (!turnId) return false;
    this.tokenToTurnId.delete(token);
    const existing = this.activeWriters.get(turnId);
    if (!existing || existing.token !== token) return false;
    this.activeWriters.delete(turnId);
    this.dispatchWaiters();
    this.notify();
    return true;
  }

  private dispatchWaiters(): void {
    if (this.exclusiveOp) return;

    if (this.mode === 'serial') {
      if (this.activeWriters.size > 0) return;
      const head = this.waiters.find((w) => w.state !== 'canceled');
      if (!head) return;
      if (head.state === 'waiting') {
        head.state = 'woken';
        head.cleanup?.();
        head.resolve('ready');
      }
      return;
    }

    // Shared mode: wake at most one waiting writer per distinct idle session in FIFO order.
    const seenSessions = new Set<string>();
    for (const active of this.activeWriters.values()) {
      seenSessions.add(active.sessionId);
    }
    for (const w of this.waiters) {
      if (w.state === 'canceled') continue;
      if (seenSessions.has(w.sessionId)) continue;
      seenSessions.add(w.sessionId);
      if (w.state === 'waiting') {
        w.state = 'woken';
        w.cleanup?.();
        w.resolve('ready');
      }
    }
  }
}
