import { dataDirName } from '../core/brand.js';
import { randomUUID } from 'node:crypto';
import { RoomMessenger } from './room-messenger.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runDoctor } from '../adapters/registry.js';
import { loadConfig, sanitizeAgentForClient, saveConfig } from '../core/config.js';
import { GitService, type GitChangedEvent } from '../core/git/index.js';
import { ensureAdapterHooks, type EnsureAdapterHooksResult, type HookInstallScope } from '../core/hooks.js';
import { buildSessionLineageTree, type SessionLineageTree } from '../core/lineage.js';
import { loadProjectMemory } from '../core/memory.js';
import { TEAM_PRESETS } from '../core/presets.js';
import { BrainstormRoom, type WorkspaceLease } from '../core/room.js';
import { createTokenSummary, SessionStore } from '../core/store.js';
import { WorkspaceCoordinator } from '../core/workspace-coordinator.js';
import type {
  AdapterKind,
  AgentAdapter,
  AgentConfig,
  BrainstormConfig,
  FallbackTargetPolicy,
  PermissionMode,
  RoomEvent,
  SessionRecord,
  SessionSummary,
} from '../core/types.js';
import { EFFORT_OPTIONS_BY_ADAPTER } from '../adapters/registry.js';
import { codexModels } from './codex-models.js';
import {
  normalizeComparablePath,
  verifyRecordIdentity,
  type RegisteredWorkspaceRecord,
  type WorkspaceAvailability,
  type WorkspacePreferences,
} from './workspace-registry.js';
import { WorktreeManager, type ManagedWorktreeRecord, type WorktreeSummaryItem } from './worktree-manager.js';

export class RequestError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export type RuntimeWireEvent = RoomEvent;

export interface ExecutionRootState {
  readonly id: string;
  cwd: string;
  readonly coordinator: WorkspaceCoordinator;
  readonly git: GitService;
  readonly lease: WorkspaceLease;
  readonly gitVisibleViews: Set<string>;
  lastKnownGen: number;
  disposed: boolean;
}

export interface WorkspaceRuntimeCallbacks {
  readonly onRoomEvent: (runtime: WorkspaceRuntime, room: BrainstormRoom, event: RuntimeWireEvent) => void;
  readonly onGitChanged: (runtime: WorkspaceRuntime, executionRootId: string, event: GitChangedEvent) => void;
  readonly onActivityChanged: (runtime: WorkspaceRuntime) => void;
  readonly onConcurrencyChanged?: (runtime: WorkspaceRuntime, executionRootId: string) => void;
  readonly onRoomSettled: (runtime: WorkspaceRuntime, room: BrainstormRoom) => void;
  readonly onGetVisibleRooms: (runtime: WorkspaceRuntime) => ReadonlySet<BrainstormRoom>;
}

export interface WorkspaceRuntimeOptions {
  readonly record: RegisteredWorkspaceRecord;
  readonly startupRoot?: string;
  readonly worktreeRegistryDir?: string;
  readonly config: BrainstormConfig;
  readonly configPath?: string;
  readonly workspaceConcurrencyExplicit?: boolean;
  readonly adapters: ReadonlyMap<AdapterKind, AgentAdapter>;
  readonly store?: SessionStore;
  readonly existingSession?: SessionRecord;
  readonly newSession?: boolean;
  readonly cliOverrides?: readonly (keyof BrainstormConfig)[];
  readonly roomCloseTimeoutMs: number;
  readonly isRemote: boolean;
  readonly callbacks: WorkspaceRuntimeCallbacks;
}

function directoryChangeGenPath(primaryCwd: string, rootId: string): string {
  return rootId === 'primary'
    ? join(primaryCwd, dataDirName(primaryCwd), 'dir-gen.json')
    : join(primaryCwd, dataDirName(primaryCwd), 'worktree-gen', `${rootId}.json`);
}

function readDirectoryChangeGen(primaryCwd: string, rootId = 'primary'): number {
  const path = directoryChangeGenPath(primaryCwd, rootId);
  if (!existsSync(path)) return 0;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as { gen?: unknown };
    return typeof raw.gen === 'number' && Number.isInteger(raw.gen) && raw.gen >= 0 ? raw.gen : 0;
  } catch {
    return 0;
  }
}

function writeDirectoryChangeGen(primaryCwd: string, rootId: string, gen: number): void {
  const path = directoryChangeGenPath(primaryCwd, rootId);
  try {
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(path, JSON.stringify({ gen }), 'utf-8');
  } catch {
    // Non-fatal in read-only directories
  }
}

export class WorkspaceRuntime {
  readonly id: string;
  readonly isStartup: boolean;
  readonly cwd: string;
  readonly config: BrainstormConfig;
  readonly store: SessionStore;
  readonly messenger: RoomMessenger;
  readonly worktrees: WorktreeManager;
  readonly workspaceLease: WorkspaceLease;
  readonly coordinator: WorkspaceCoordinator;
  readonly git: GitService;
  readonly rooms = new Map<string, BrainstormRoom>();
  readonly tokens = new WeakMap<BrainstormRoom, ReturnType<typeof createTokenSummary>>();
  readonly pending = new Map<BrainstormRoom, number>();
  readonly outcomes = new Map<string, string>();
  readonly deleting = new Set<string>();
  selected: BrainstormRoom;
  draining = false;
  disposed = false;
  sessionListRevision = 1;
  concurrencyRevision = 1;
  workspaceConcurrencyExplicit: boolean;
  permissionSavePending = false;
  lastOutcome: string | undefined;

  private readonly configPath?: string;
  private readonly cliOverrides: Set<keyof BrainstormConfig>;
  private readonly adapters: ReadonlyMap<AdapterKind, AgentAdapter>;
  private readonly roomCloseTimeoutMs: number;
  private readonly isRemote: boolean;
  private readonly callbacks: WorkspaceRuntimeCallbacks;
  private readonly executionRoots = new Map<string, ExecutionRootState>();
  private readonly pendingConcurrencyRoots = new Set<string>();
  private repoExclusiveOwner: { readonly opId: string; readonly opName: string } | null = null;
  private activityScheduled = false;
  private concurrencyScheduled = false;

  constructor(options: WorkspaceRuntimeOptions) {
    this.id = options.record.id;
    this.isStartup = options.record.isStartup;
    this.cwd = options.record.rootPath;
    this.config = options.config;
    this.configPath = options.configPath;
    this.workspaceConcurrencyExplicit =
      options.workspaceConcurrencyExplicit ??
      (options.record.preferences.workspaceConcurrencyExplicit ?? options.config.workspaceConcurrency !== undefined);
    this.cliOverrides = new Set(options.cliOverrides ?? []);
    this.adapters = options.adapters;
    this.roomCloseTimeoutMs = options.roomCloseTimeoutMs;
    this.isRemote = options.isRemote;
    this.callbacks = options.callbacks;
    this.store = options.store ?? new SessionStore(this.cwd);
    this.messenger = new RoomMessenger(this);
    this.worktrees = new WorktreeManager(
      this.id,
      this.cwd,
      options.startupRoot ?? this.cwd,
      options.worktreeRegistryDir,
    );

    const primaryState = this.createExecutionRootState('primary', this.cwd);
    this.executionRoots.set('primary', primaryState);
    this.workspaceLease = primaryState.lease;
    this.coordinator = primaryState.coordinator;
    this.git = primaryState.git;

    let initialSession = options.existingSession;
    if (!initialSession && !options.newSession) {
      const summaries = this.listSessionsSafe();
      const latest = summaries.find((s) => s.messageCount > 0) ?? summaries[0];
      if (latest) {
        initialSession = this.store.loadSession(latest.id) ?? undefined;
      }
    }
    this.selected = this.createRoom(initialSession);
  }

  private createExecutionRootState(rootId: string, targetCwd: string): ExecutionRootState {
    const initialGen = readDirectoryChangeGen(this.cwd, rootId);
    const lease: WorkspaceLease = { holder: null };
    const state: ExecutionRootState = {
      id: rootId,
      cwd: targetCwd,
      coordinator: null as unknown as WorkspaceCoordinator,
      git: null as unknown as GitService,
      lease,
      gitVisibleViews: new Set<string>(),
      lastKnownGen: initialGen,
      disposed: false,
    };
    const coordinator = new WorkspaceCoordinator({
      mode: this.config.workspaceConcurrency ?? 'serial',
      initialDirectoryChangeGen: initialGen,
      onDirectoryChangeGenBump: (gen) => {
        state.lastKnownGen = gen;
        writeDirectoryChangeGen(this.cwd, rootId, gen);
        this.syncLoadedRoomsDirectoryGen(gen, rootId);
      },
      onChange: () => {
        if (!this.disposed) {
          this.scheduleActivity();
          this.scheduleConcurrency(rootId);
        }
      },
    });
    const git = new GitService({
      workspaceId: this.id,
      cwd: targetCwd,
      isAgentBusy: () =>
        this.isExecutionRootBusy(rootId) ||
        coordinator.hasActiveWork() ||
        lease.holder !== null ||
        this.repoExclusiveOwner !== null,
      acquireExclusive: (op) => this.tryAcquireExecutionRootExclusive(rootId, `git-${op}`, `Git ${op}`),
      getPermissionMode: () => this.config.permissionMode,
      isRemote: () => this.isRemote,
      onChanged: (ev) => {
        if (ev.reason.startsWith('unlock:') && ev.reason !== 'unlock:fetch') {
          coordinator.bumpDirectoryChangeGen();
        }
        this.callbacks.onGitChanged(this, rootId, ev);
      },
    });
    lease.isExternalWriteBusy = () =>
      git.isWriteBusy || coordinator.isExclusiveBusy() || this.repoExclusiveOwner !== null;
    (state as { coordinator: WorkspaceCoordinator }).coordinator = coordinator;
    (state as { git: GitService }).git = git;
    return state;
  }

  ensureExecutionRootState(rootId: string, targetCwd: string): ExecutionRootState {
    if (rootId === 'primary') {
      return this.executionRoots.get('primary')!;
    }
    const existing = this.executionRoots.get(rootId);
    if (existing) {
      if (normalizeComparablePath(existing.cwd) === normalizeComparablePath(targetCwd)) {
        return existing;
      }
      existing.disposed = true;
      void existing.git.dispose();
      this.executionRoots.delete(rootId);
    }
    const created = this.createExecutionRootState(rootId, targetCwd);
    this.executionRoots.set(rootId, created);
    return created;
  }

  disposeExecutionRootState(rootId: string): void {
    if (rootId === 'primary') return;
    const state = this.executionRoots.get(rootId);
    if (!state) return;
    state.disposed = true;
    state.gitVisibleViews.clear();
    void state.git.dispose();
    this.executionRoots.delete(rootId);
  }

  tryAcquireExecutionRootExclusive(
    rootId: string,
    opId: string,
    opName: string,
    sessionId?: string,
  ): { readonly ok: true; readonly release: () => void } | { readonly ok: false; readonly reason: string } {
    if (this.repoExclusiveOwner) {
      return { ok: false, reason: `仓库正在执行「${this.repoExclusiveOwner.opName}」，请稍后再试。` };
    }
    const rootState = this.executionRoots.get(rootId);
    if (!rootState) {
      return { ok: false, reason: '执行目录状态尚未初始化或已释放。' };
    }
    return rootState.coordinator.tryEnterExclusive(opId, opName, sessionId);
  }

  acquireRepoExclusive(
    opId: string,
    opName: string,
  ): { readonly ok: true; readonly release: () => void } | { readonly ok: false; readonly reason: string } {
    if (this.repoExclusiveOwner) {
      return { ok: false, reason: `仓库正在执行「${this.repoExclusiveOwner.opName}」，请稍后再试。` };
    }
    this.repoExclusiveOwner = { opId, opName };
    return {
      ok: true,
      release: () => {
        if (this.repoExclusiveOwner?.opId === opId) {
          this.repoExclusiveOwner = null;
        }
      },
    };
  }

  /**
   * Acquires exclusive locks across multiple execution roots in deterministic order:
   * repo lock first, then sorted executionRootIds (`'primary'` before `'wt-...'`),
   * non-blocking single-check try-acquire with rollback on contention.
   */
  acquireExecutionRootsExclusive(
    rootIds: readonly string[],
    opId: string,
    opName: string,
    sessionId?: string,
  ): { readonly ok: true; readonly release: () => void } | { readonly ok: false; readonly reason: string } {
    if (this.repoExclusiveOwner) {
      return { ok: false, reason: `仓库正在执行「${this.repoExclusiveOwner.opName}」，请稍后再试。` };
    }
    if (this.worktrees.listRecords().some((w) => w.state === 'creating' || w.state === 'removing')) {
      return { ok: false, reason: '当前有受管工作树正在创建或清理中，请稍后再试。' };
    }
    const sorted = [...new Set(rootIds)].sort((a, b) => a.localeCompare(b));
    this.repoExclusiveOwner = { opId, opName };
    const acquired: Array<{ readonly release: () => void }> = [];
    for (const rootId of sorted) {
      if (this.isExecutionRootBusy(rootId)) {
        for (let i = acquired.length - 1; i >= 0; i -= 1) acquired[i]!.release();
        this.repoExclusiveOwner = null;
        return {
          ok: false,
          reason: rootId === 'primary' ? '主目录仍有讨论回合正在运行，请先等待完成。' : '目标工作树仍有讨论回合正在运行，请先等待完成。',
        };
      }
      const rootState = this.executionRoots.get(rootId);
      if (!rootState) continue;
      if (rootState.git.isWriteBusy) {
        for (let i = acquired.length - 1; i >= 0; i -= 1) acquired[i]!.release();
        this.repoExclusiveOwner = null;
        return { ok: false, reason: '目标目录 Git 写入进行中，请稍后再试。' };
      }
      const res = rootState.coordinator.tryEnterExclusive(opId, opName, sessionId);
      if (!res.ok) {
        for (let i = acquired.length - 1; i >= 0; i -= 1) acquired[i]!.release();
        this.repoExclusiveOwner = null;
        return { ok: false, reason: res.reason };
      }
      acquired.push(res);
    }
    return {
      ok: true,
      release: () => {
        for (let i = acquired.length - 1; i >= 0; i -= 1) {
          acquired[i]!.release();
        }
        if (this.repoExclusiveOwner?.opId === opId) {
          this.repoExclusiveOwner = null;
        }
      },
    };
  }

  async reconcileWorktrees(): Promise<void> {
    await this.worktrees.reconcileWithGit();
    this.refreshLoadedWorktreeRooms();
  }

  refreshLoadedWorktreeRooms(targetWorktreeId?: string): void {
    for (const room of this.rooms.values()) {
      const rootId = room.getExecutionRootId();
      if (rootId === 'primary') continue;
      if (targetWorktreeId && rootId !== targetWorktreeId) continue;
      this.refreshRoomAvailability(room);
    }
  }

  refreshRoomAvailability(room: BrainstormRoom): void {
    const rootId = room.getExecutionRootId();
    if (rootId === 'primary') {
      room.setExecutionAvailability(true);
      return;
    }
    const rec = this.worktrees.getById(rootId);
    if (!rec) {
      room.setExecutionAvailability(false, '找不到该独立工作树的登记记录，已冻结写入以保护主目录与历史。');
      this.disposeExecutionRootState(rootId);
      return;
    }
    if (rec.sessionId && rec.sessionId !== room.sessionId) {
      room.setExecutionAvailability(false, '该独立工作树已绑定至其他讨论室，当前会话已冻结为只读历史。', rec.bindingRevision);
      return;
    }
    const idCheck = this.worktrees.verifyWorktreeIdentity(rec);
    if (!idCheck.ok) {
      room.setExecutionAvailability(false, idCheck.reason || '独立工作树当前不可用，已冻结执行。', rec.bindingRevision);
      this.disposeExecutionRootState(rootId);
      return;
    }
    if (normalizeComparablePath(rec.rootPath) !== normalizeComparablePath(room.getCwd())) {
      room.setExecutionAvailability(false, '讨论室绑定路径与登记工作树目录不一致，已冻结执行。', rec.bindingRevision);
      return;
    }
    this.ensureExecutionRootState(rec.id, rec.rootPath);
    room.setExecutionAvailability(true, undefined, rec.bindingRevision);
  }

  allocateSessionId(): string {
    return `bs-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${randomUUID().slice(0, 6)}`;
  }

  hasAnySessionBoundToWorktree(worktreeId: string, expectedSessionId?: string): boolean {
    for (const room of this.rooms.values()) {
      if (room.getExecutionRootId() === worktreeId && (!expectedSessionId || room.sessionId !== expectedSessionId)) {
        return true;
      }
    }
    for (const summary of this.listSessionsSafe()) {
      if (summary.executionRootId === worktreeId && (!expectedSessionId || summary.id !== expectedSessionId)) {
        return true;
      }
    }
    return false;
  }

  private listSessionsSafe(): SessionSummary[] {
    if (!this.isStartup && !existsSync(join(this.cwd, dataDirName(this.cwd), 'sessions'))) {
      return [];
    }
    return this.store.listSessions(500);
  }

  verifyIdentity(record: RegisteredWorkspaceRecord): {
    readonly ok: boolean;
    readonly availability: WorkspaceAvailability;
    readonly reason?: string;
  } {
    return verifyRecordIdentity(record);
  }

  private resolveExecutionBinding(
    existingSession?: SessionRecord,
    overrides?: { readonly sessionId?: string; readonly worktree?: ManagedWorktreeRecord },
  ): {
    readonly rootId: string;
    readonly cwd: string;
    readonly bindingRevision: number;
    readonly available: boolean;
    readonly unavailableReason?: string;
    readonly rootState: ExecutionRootState | null;
  } {
    const requestedRootId = overrides?.worktree?.id ?? existingSession?.meta.executionRootId ?? 'primary';
    if (requestedRootId === 'primary') {
      const primary = this.executionRoots.get('primary')!;
      return {
        rootId: 'primary',
        cwd: this.cwd,
        bindingRevision: 0,
        available: true,
        rootState: primary,
      };
    }

    const rec = overrides?.worktree ?? this.worktrees.getById(requestedRootId);
    const targetSessionId = overrides?.sessionId ?? existingSession?.meta.id;
    if (!rec) {
      return {
        rootId: requestedRootId,
        cwd:
          existingSession?.meta.cwd &&
          normalizeComparablePath(existingSession.meta.cwd) !== normalizeComparablePath(this.cwd)
            ? existingSession.meta.cwd
            : join(this.worktrees.treesParentDir, '_missing_', requestedRootId),
        bindingRevision: existingSession?.meta.bindingRevision ?? 0,
        available: false,
        unavailableReason: '找不到该独立工作树的登记记录，已冻结写入以保护主目录与历史。',
        rootState: null,
      };
    }

    if (targetSessionId && rec.sessionId && rec.sessionId !== targetSessionId) {
      return {
        rootId: rec.id,
        cwd: rec.rootPath,
        bindingRevision: rec.bindingRevision,
        available: false,
        unavailableReason: '该独立工作树已绑定到其他讨论室，无法共用执行目录。',
        rootState: null,
      };
    }

    const idCheck = this.worktrees.verifyWorktreeIdentity(rec);
    if (!idCheck.ok) {
      return {
        rootId: rec.id,
        cwd: rec.rootPath,
        bindingRevision: rec.bindingRevision,
        available: false,
        unavailableReason: idCheck.reason || '独立工作树目录当前不可用，已冻结执行（仅支持只读浏览历史）。',
        rootState: null,
      };
    }

    if (
      existingSession?.meta.cwd &&
      normalizeComparablePath(existingSession.meta.cwd) !== normalizeComparablePath(rec.rootPath)
    ) {
      return {
        rootId: rec.id,
        cwd: existingSession.meta.cwd,
        bindingRevision: rec.bindingRevision,
        available: false,
        unavailableReason: '会话记录的路径与当前工作树登记路径不一致，已冻结执行。',
        rootState: null,
      };
    }

    const rootState = this.ensureExecutionRootState(rec.id, rec.rootPath);
    return {
      rootId: rec.id,
      cwd: rec.rootPath,
      bindingRevision: rec.bindingRevision,
      available: true,
      rootState,
    };
  }

  createRoom(
    existingSession?: SessionRecord,
    initialMemberIds?: readonly string[],
    overrides?: { readonly sessionId?: string; readonly worktree?: ManagedWorktreeRecord },
  ): BrainstormRoom {
    const binding = this.resolveExecutionBinding(existingSession, overrides);
    const coordinator = binding.rootState?.coordinator ?? new WorkspaceCoordinator({ mode: 'serial' });
    const lease = binding.rootState?.lease ?? { holder: null };
    const room = new BrainstormRoom({
      config: this.config,
      adapters: this.adapters,
      cwd: binding.cwd,
      memoryCwd: this.cwd,
      checkpointStorageDir: join(this.cwd, dataDirName(this.cwd), 'checkpoints'),
      inboxStorageDir: join(this.cwd, dataDirName(this.cwd), 'runtime'),
      executionRootId: binding.rootId,
      bindingRevision: binding.bindingRevision,
      executionAvailable: binding.available,
      executionUnavailableReason: binding.unavailableReason,
      store: this.store,
      existingSession,
      sessionId: overrides?.sessionId,
      workspaceLease: lease,
      workspaceCoordinator: coordinator,
      ...(initialMemberIds !== undefined ? { initialMemberIds } : {}),
    });
    this.rooms.set(room.sessionId, room);
    this.tokens.set(room, createTokenSummary());
    if (existingSession && binding.rootState) {
      room.syncDirectoryChangeGen(binding.rootState.coordinator.getDirectoryChangeGen());
    }
    room.onEvent((ev) => {
      const targetGit = this.executionRoots.get(room.getExecutionRootId())?.git;
      if (ev.type === 'turn_end') {
        if (room.getActiveProtocol() !== 'workflow') this.recordOutcome(room, ev.status);
        targetGit?.invalidate('turn_end');
      }
      if (ev.type === 'message' && ev.message.phase === 'workflow:end' && typeof ev.message.meta?.workflowStatus === 'string') {
        this.recordOutcome(room, ev.message.meta.workflowStatus);
      }
      if (ev.type === 'verify_result') {
        this.recordOutcome(room, ev.report.ok ? 'completed' : 'failed');
        targetGit?.invalidate('verify_result');
      }
      if (ev.type === 'message' && ev.message.phase === 'checkpoint:rollback') {
        targetGit?.invalidate('checkpoint_rollback');
      }
      this.callbacks.onRoomEvent(this, room, ev);
      if (ev.type === 'turn_start' || ev.type === 'turn_end' || ev.type === 'goal_update') {
        this.scheduleActivity();
      }
    });
    return room;
  }

  resolveRoom(id: string): BrainstormRoom | undefined {
    if (this.deleting.has(id)) return undefined;
    const live = this.rooms.get(id);
    if (live) {
      this.refreshRoomAvailability(live);
      const rootState = this.executionRoots.get(live.getExecutionRootId());
      if (rootState && live.isExecutionAvailable()) {
        live.syncDirectoryChangeGen(rootState.coordinator.getDirectoryChangeGen());
      }
      return live;
    }
    const record = this.store.loadSession(id);
    return record && record.meta.id === id && this.store.version(id) ? this.createRoom(record) : undefined;
  }

  getRoomExecutionRootState(room: BrainstormRoom, requireAvailable = true): ExecutionRootState {
    this.refreshRoomAvailability(room);
    if (requireAvailable && !room.isExecutionAvailable()) {
      throw new RequestError(
        409,
        room.getExecutionUnavailableReason() || '该讨论室关联的独立工作树已移除或不可用，当前仅可只读浏览历史。',
        'WORKTREE_UNAVAILABLE',
      );
    }
    const rootId = room.getExecutionRootId();
    const state = this.executionRoots.get(rootId);
    if (!state) {
      throw new RequestError(
        409,
        room.getExecutionUnavailableReason() || '执行目录尚未就绪或不可用。',
        'WORKTREE_UNAVAILABLE',
      );
    }
    return state;
  }

  private syncLoadedRoomsDirectoryGen(gen: number, rootId = 'primary'): void {
    for (const room of this.rooms.values()) {
      if (room.getExecutionRootId() === rootId) {
        room.syncDirectoryChangeGen(gen);
      }
    }
  }

  private getSessionTitleSafe(sessionId: string): string {
    const live = this.rooms.get(sessionId);
    if (live) return live.getTitle();
    const summary = this.listSessionsSafe().find((s) => s.id === sessionId);
    return summary?.displayTitle || `讨论室 ${sessionId.slice(-6)}`;
  }

  getConcurrencySummary(executionRootId = 'primary') {
    const rootState = this.executionRoots.get(executionRootId);
    if (!rootState) {
      return {
        revision: this.concurrencyRevision,
        mode: this.config.workspaceConcurrency ?? 'serial',
        explicit: this.workspaceConcurrencyExplicit,
        activeWriters: [],
        waitingWriters: [],
        exclusiveOp: null,
        directoryChangeGen: 0,
      };
    }
    const snap = rootState.coordinator.getSnapshot();
    return {
      revision: this.concurrencyRevision,
      mode: snap.mode,
      explicit: this.workspaceConcurrencyExplicit,
      activeWriters: snap.activeWriters.map((w) => ({
        turnId: w.turnId,
        sessionId: w.sessionId,
        sessionTitle: this.getSessionTitleSafe(w.sessionId),
        kind: w.kind,
        agentId: w.agentId,
        agentName: w.agentName,
        startedAt: w.startedAt,
        writeScope: w.writeScope,
        overlapped: w.overlapped,
      })),
      waitingWriters: snap.waitingWriters.map((w) => ({
        waiterId: w.waiterId,
        sessionId: w.sessionId,
        sessionTitle: this.getSessionTitleSafe(w.sessionId),
        kind: w.kind,
        agentId: w.agentId,
        agentName: w.agentName,
        queuedAt: w.queuedAt,
        blockReason: w.blockReason,
        ...(w.blockerSessionId
          ? {
              blockerSessionId: w.blockerSessionId,
              blockerSessionTitle: this.getSessionTitleSafe(w.blockerSessionId),
            }
          : {}),
        ...(w.blockerAgentName ? { blockerAgentName: w.blockerAgentName } : {}),
      })),
      exclusiveOp: snap.exclusiveOp
        ? {
            opId: snap.exclusiveOp.opId,
            opName: snap.exclusiveOp.opName,
            ...(snap.exclusiveOp.sessionId ? { sessionId: snap.exclusiveOp.sessionId } : {}),
            startedAt: snap.exclusiveOp.startedAt,
          }
        : null,
      directoryChangeGen: snap.directoryChangeGen,
    };
  }

  scheduleConcurrency(executionRootId = 'primary'): void {
    this.pendingConcurrencyRoots.add(executionRootId);
    if (this.concurrencyScheduled) return;
    this.concurrencyScheduled = true;
    setImmediate(() => {
      this.concurrencyScheduled = false;
      if (this.disposed) {
        this.pendingConcurrencyRoots.clear();
        return;
      }
      const roots = [...this.pendingConcurrencyRoots];
      this.pendingConcurrencyRoots.clear();
      this.concurrencyRevision += 1;
      for (const rootId of roots) {
        this.callbacks.onConcurrencyChanged?.(this, rootId);
      }
    });
  }

  pickDefaultRoom(preferredSessionId?: string): BrainstormRoom {
    if (preferredSessionId) {
      const preferred = this.resolveRoom(preferredSessionId);
      if (preferred) return preferred;
    }
    const summaries = this.listSessionsSafe();
    const candidate = summaries.find((s) => s.messageCount > 0) ?? summaries[0];
    if (candidate) {
      const resolved = this.resolveRoom(candidate.id);
      if (resolved) return resolved;
    }
    if (this.selected && !this.deleting.has(this.selected.sessionId) && this.rooms.has(this.selected.sessionId)) {
      return this.selected;
    }
    return this.createRoom();
  }

  releaseIdle(): void {
    const visible = this.callbacks.onGetVisibleRooms(this);
    for (const [id, room] of this.rooms) {
      if (room === this.selected || visible.has(room) || this.busy(room) || this.deleting.has(id)) continue;
      this.rooms.delete(id);
      room.seal();
    }
  }

  busy(room: BrainstormRoom): boolean {
    return room.isBusy || this.pending.has(room);
  }

  isExecutionRootBusy(executionRootId: string): boolean {
    for (const room of this.rooms.values()) {
      if (room.getExecutionRootId() === executionRootId && this.busy(room)) {
        return true;
      }
    }
    return false;
  }

  get anyBusy(): boolean {
    return [...this.rooms.values()].some((room) => this.busy(room));
  }

  get isAnyRootGitWriteBusy(): boolean {
    for (const root of this.executionRoots.values()) {
      if (root.git.isWriteBusy) return true;
    }
    return false;
  }

  get isAnyRootCoordinatorBusy(): boolean {
    for (const root of this.executionRoots.values()) {
      if (root.coordinator.hasActiveWork()) return true;
    }
    return false;
  }

  get hasActiveOrGitWork(): boolean {
    return (
      this.anyBusy ||
      this.isAnyRootGitWriteBusy ||
      this.isAnyRootCoordinatorBusy ||
      this.repoExclusiveOwner !== null ||
      this.worktrees.listRecords().some((w) => w.state === 'creating' || w.state === 'removing') ||
      this.deleting.size > 0
    );
  }

  canSwitchConcurrencyMode(): { readonly ok: boolean; readonly reason?: string } {
    for (const root of this.executionRoots.values()) {
      const check = root.coordinator.canSwitchMode();
      if (!check.ok) return check;
    }
    return { ok: true };
  }

  setConcurrencyMode(mode: 'shared' | 'serial'): { readonly ok: boolean; readonly reason?: string } {
    const check = this.canSwitchConcurrencyMode();
    if (!check.ok) return check;
    for (const root of this.executionRoots.values()) {
      const res = root.coordinator.setMode(mode);
      if (!res.ok) return res;
    }
    this.config.workspaceConcurrency = mode;
    return { ok: true };
  }

  invalidateAllGit(reason: string): void {
    for (const root of this.executionRoots.values()) {
      root.git.invalidate(reason);
    }
  }

  getActivitySummary(): {
    readonly runningCount: number;
    readonly waitingCount: number;
    readonly lastOutcome?: string;
  } {
    let runningCount = 0;
    let waitingCount = 0;
    for (const room of this.rooms.values()) {
      if (!this.busy(room)) continue;
      if (room.waitingForWorkspace) waitingCount += 1;
      else runningCount += 1;
    }
    return {
      runningCount,
      waitingCount,
      ...(this.lastOutcome ? { lastOutcome: this.lastOutcome } : {}),
    };
  }

  stop(room: BrainstormRoom, target?: { agentId?: string; turnId?: string }): boolean {
    const waiting = room.waitingForWorkspace;
    const aborted = !target && room.getActiveProtocol() === 'goal'
      ? room.stopGoal()
      : room.abortCurrentWave(target);
    if (aborted && waiting) this.recordOutcome(room, 'canceled');
    return aborted;
  }

  recordOutcome(room: BrainstormRoom, status: string): void {
    this.outcomes.delete(room.sessionId);
    this.outcomes.set(room.sessionId, status);
    this.lastOutcome = status;
    if (this.outcomes.size > 500) this.outcomes.delete(this.outcomes.keys().next().value!);
  }

  track(room: BrainstormRoom, completion: Promise<unknown>, onError: (error: unknown) => void): void {
    if (!this.pending.has(room)) this.outcomes.delete(room.sessionId);
    const rootId = room.getExecutionRootId();
    // The new wave may already have set room.isBusy before track() is called.
    const wasRootBusy = [...this.pending.keys()].some(active => active.getExecutionRootId() === rootId);
    this.pending.set(room, (this.pending.get(room) ?? 0) + 1);
    if (!wasRootBusy) this.executionRoots.get(rootId)?.git.invalidate('room_busy');
    this.scheduleActivity();
    void completion
      .catch((error) => {
        this.recordOutcome(room, 'failed');
        onError(error);
      })
      .finally(() => {
        const left = (this.pending.get(room) ?? 1) - 1;
        if (left > 0) this.pending.set(room, left);
        else this.pending.delete(room);
        if (!this.isExecutionRootBusy(rootId)) this.executionRoots.get(rootId)?.git.invalidate('room_idle');
        if (this.rooms.get(room.sessionId) !== room || this.disposed) return;
        this.messenger.pump(room);
        this.callbacks.onRoomSettled(this, room);
        this.scheduleActivity();
        this.releaseIdle();
      });
  }

  getLineageTree(currentRoom: BrainstormRoom): SessionLineageTree {
    const listed = this.sessionList();
    const activityById = new Map<string, string>();
    const worktreeById = new Map<string, { readonly branch?: string; readonly available?: boolean }>();
    for (const s of listed) {
      if (s.activity) activityById.set(s.id, s.activity);
      if (s.worktreeBranch !== undefined || s.worktreeAvailable !== undefined) {
        worktreeById.set(s.id, {
          ...(s.worktreeBranch !== undefined ? { branch: s.worktreeBranch } : {}),
          ...(s.worktreeAvailable !== undefined ? { available: s.worktreeAvailable } : {}),
        });
      }
    }
    return buildSessionLineageTree(listed, currentRoom.sessionId, { activityById, worktreeById });
  }

  listSessionSummariesForLineage(): SessionSummary[] {
    return this.listSessionsSafe();
  }

  isSessionRunning(sessionId: string): boolean {
    const live = this.rooms.get(sessionId);
    return Boolean(live && this.busy(live));
  }

  /**
   * Read committed messages for `sessionId` without instantiating a live room.
   * Rejects deleting/unavailable/strict-blind rooms.
   */
  loadCommittedSessionRecord(sessionId: string): SessionRecord {
    if (this.draining || this.disposed) {
      throw new RequestError(409, '工作区当前不可用，请稍后重试。');
    }
    if (this.deleting.has(sessionId)) {
      throw new RequestError(409, '来源分支正在删除，无法引用。');
    }
    const live = this.rooms.get(sessionId);
    if (live) {
      if (!live.isAcceptingWork) {
        throw new RequestError(409, '来源分支已失效，请重新选择。');
      }
      if (live.strictBlind) {
        throw new RequestError(409, '严格盲发期间暂停跨分支引用。');
      }
      return live.getCommittedSessionRecord();
    }
    const record = this.store.loadSession(sessionId);
    if (!record) {
      throw new RequestError(404, '未找到来源分支会话。');
    }
    return record;
  }

  sessionList(): Array<
    SessionSummary & {
      readonly activity?: string;
      readonly mailUnread: number;
      readonly hasMail: boolean;
      readonly mailRevision: number;
      readonly waitingInfo?: unknown;
      readonly worktreeBranch?: string;
      readonly worktreeAvailable?: boolean;
    }
  > {
    const wtMap = new Map(this.worktrees.listSummaries().map((w) => [w.id, w]));
    const mail = this.messenger.summary();
    return this.listSessionsSafe().map((s) => {
      const room = this.rooms.get(s.id);
      const waiting = room && this.busy(room) && room.waitingForWorkspace;
      const waiter = waiting ? room.getWorkspaceWaiterInfo() : null;
      const activity =
        room && this.busy(room)
          ? room.waitingForWorkspace
            ? 'waiting'
            : 'running'
          : this.outcomes.get(s.id);
      const wt = s.executionRootId && s.executionRootId !== 'primary' ? wtMap.get(s.executionRootId) : undefined;
      return {
        ...s,
        ...(room ? { goalAttention: room.getGoalAttention() } : {}),
        mailUnread: mail.counts.get(s.id) ?? 0,
        hasMail: mail.participants.has(s.id),
        mailRevision: mail.revision,
        ...(s.executionRootId && s.executionRootId !== 'primary'
          ? {
              worktreeBranch: wt?.branch ?? this.worktrees.getById(s.executionRootId)?.branch,
              worktreeAvailable: wt ? wt.available : false,
            }
          : {}),
        activity,
        ...(waiter
          ? {
              waitingInfo: {
                blockReason: waiter.blockReason,
                queuedAt: waiter.queuedAt,
                ...(waiter.blockerSessionId
                  ? {
                      blockerSessionId: waiter.blockerSessionId,
                      blockerSessionTitle: this.getSessionTitleSafe(waiter.blockerSessionId),
                    }
                  : {}),
                ...(waiter.blockerAgentName ? { blockerAgentName: waiter.blockerAgentName } : {}),
              },
            }
          : {}),
      };
    });
  }

  scheduleActivity(): void {
    if (this.activityScheduled) return;
    this.activityScheduled = true;
    setImmediate(() => {
      this.activityScheduled = false;
      if (this.disposed) return;
      this.sessionListRevision += 1;
      this.callbacks.onActivityChanged(this);
    });
  }

  syncGitPresence(visible: ReadonlyMap<string, string>): void {
    for (const root of this.executionRoots.values()) root.gitVisibleViews.clear();
    for (const [view, rootId] of visible) this.executionRoots.get(rootId)?.gitVisibleViews.add(view);
    for (const root of this.executionRoots.values()) root.git.setPollingActive(root.gitVisibleViews.size > 0);
  }

  resetBindings(except?: BrainstormRoom): void {
    for (const room of this.rooms.values()) {
      if (room !== except) {
        for (const agent of this.config.agents) room.resetAgentSession(agent.id);
      }
    }
  }

  resetAgentSessionEverywhere(agentId: string): void {
    for (const room of this.rooms.values()) {
      room.resetAgentSession(agentId);
    }
  }

  removeDeletedAgentEverywhere(agentId: string): void {
    for (const room of this.rooms.values()) {
      room.removeDeletedAgentId(agentId);
    }
  }

  persistStartupConfig(userEdited: readonly (keyof BrainstormConfig)[] = [], patch: Partial<BrainstormConfig> = {}): void {
    if (!this.isStartup) return;
    try {
      const toSave = { ...this.config, ...patch };
      const overrides = [...this.cliOverrides].filter(key => !userEdited.includes(key));
      if (overrides.length) {
        const onDisk = loadConfig(this.cwd, this.configPath).config;
        for (const key of overrides) Object.assign(toSave, { [key]: onDisk[key] });
      }
      saveConfig(this.cwd, toSave, this.configPath);
      for (const key of userEdited) this.cliOverrides.delete(key);
    } catch {
      throw new RequestError(500, '配置保存失败，请检查文件写入权限和磁盘空间。', 'CONFIG_SAVE_FAILED');
    }
  }

  applyPreferencesPatch(patch: Partial<WorkspacePreferences>): void {
    if (patch.autoStartGoals !== undefined) this.config.autoStartGoals = patch.autoStartGoals;
    if (patch.fallbackTarget !== undefined) this.config.fallbackTarget = patch.fallbackTarget;
    if (patch.maxAutoHops !== undefined) this.config.maxAutoHops = patch.maxAutoHops;
    if (patch.maxTurnsPerWave !== undefined) this.config.maxTurnsPerWave = patch.maxTurnsPerWave;
    if (patch.maxWaveTokens !== undefined) this.config.maxWaveTokens = patch.maxWaveTokens;
    if (patch.maxWaveDurationMs !== undefined) this.config.maxWaveDurationMs = patch.maxWaveDurationMs;
    if (patch.turnTimeoutMs !== undefined) this.config.turnTimeoutMs = patch.turnTimeoutMs;
    if (patch.permissionMode !== undefined) {
      this.config.permissionMode = patch.permissionMode;
      this.config.allowEdit = patch.permissionMode !== 'read-only';
    }
    if (patch.workspaceConcurrency !== undefined) {
      this.setConcurrencyMode(patch.workspaceConcurrency);
    }
  }

  buildRoomSnapshot(
    room: BrainstormRoom,
    extra: {
      readonly epoch: number;
      readonly workspaceName: string;
      readonly workspaceDisplayPath: string;
      readonly workspaceAvailability: WorkspaceAvailability;
      readonly workspaceAvailabilityReason?: string;
      readonly workspacesEnabled: boolean;
      readonly registryRevision: number;
      readonly workspaces: readonly unknown[];
      readonly phoneLink?: unknown;
    },
  ) {
    const messages = room.getMessages();
    const { totalTokens, byModel } = this.tokens.get(room)!(messages);
    const rootId = room.getExecutionRootId();
    const roomCwd = room.getCwd();
    const isWorktreeRoom = rootId !== 'primary';
    const wtSummaries: WorktreeSummaryItem[] = this.worktrees.listSummaries();
    const wtSummary = isWorktreeRoom
      ? wtSummaries.find((w) => w.id === rootId) ?? (() => {
          const rec = this.worktrees.getById(rootId);
          return {
            id: rootId,
            workspaceId: this.id,
            rootPath: rec?.rootPath ?? roomCwd,
            branch: rec?.branch ?? `stormic/${rootId}`,
            baseBranch: rec?.baseBranch ?? '',
            baseOid: rec?.baseOid ?? '',
            sessionId: room.sessionId,
            bindingRevision: room.getBindingRevision(),
            state: rec?.state ?? ('needs-attention' as const),
            ...(rec?.lastError ? { lastError: rec.lastError } : {}),
            available: false,
            unavailableReason: room.getExecutionUnavailableReason() || '该独立工作树已被清理或不可用。',
            createdAt: rec?.createdAt ?? 0,
            updatedAt: rec?.updatedAt ?? 0,
            ...(rec?.mergedAt ? { mergedAt: rec.mergedAt } : {}),
          };
        })()
      : null;

    const cfg = room.getConfig();
    const decisionLedger = room.getDecisionLedger();
    const sessionMetaCwd = room.exportSnapshotRecord().meta.cwd;
    const sessionCwdMismatch = Boolean(
      !isWorktreeRoom &&
        sessionMetaCwd &&
        normalizeComparablePath(sessionMetaCwd) !== normalizeComparablePath(this.cwd),
    );
    const waiter = room.waitingForWorkspace ? room.getWorkspaceWaiterInfo() : null;
    const waitingInfo = waiter
      ? {
          blockReason: waiter.blockReason,
          queuedAt: waiter.queuedAt,
          ...(waiter.blockerSessionId
            ? {
                blockerSessionId: waiter.blockerSessionId,
                blockerSessionTitle: this.getSessionTitleSafe(waiter.blockerSessionId),
              }
            : {}),
          ...(waiter.blockerAgentName ? { blockerAgentName: waiter.blockerAgentName } : {}),
        }
      : null;
    return {
      backgroundSessions: true,
      capabilities: {
        git: true,
        workspaces: extra.workspacesEnabled,
        worktrees: !this.isRemote,
        localCliTools: !this.isRemote,
      },
      workspaceId: this.id,
      workspaceName: extra.workspaceName,
      workspaceDisplayPath: extra.workspaceDisplayPath,
      isStartupWorkspace: this.isStartup,
      workspaceAvailability: extra.workspaceAvailability,
      ...(extra.workspaceAvailabilityReason ? { workspaceAvailabilityReason: extra.workspaceAvailabilityReason } : {}),
      workspaceConcurrency: this.config.workspaceConcurrency ?? 'serial',
      workspaceConcurrencyExplicit: this.workspaceConcurrencyExplicit,
      permissionSavePending: this.permissionSavePending,
      concurrency: this.getConcurrencySummary(rootId),
      executionRootId: rootId,
      executionAvailable: room.isExecutionAvailable(),
      ...(room.getExecutionUnavailableReason()
        ? { executionUnavailableReason: room.getExecutionUnavailableReason() }
        : {}),
      worktree: wtSummary,
      worktrees: this.isRemote ? [] : wtSummaries,
      waitingInfo,
      epoch: extra.epoch,
      registryRevision: extra.registryRevision,
      workspaces: extra.workspaces,
      phoneLink: extra.phoneLink ?? null,
      sessionId: room.sessionId,
      sessionTitle: room.getTitle(),
      forkedFrom: room.forkedFrom,
      ...(sessionCwdMismatch ? { sessionCwdMismatch: true, sessionOriginCwd: sessionMetaCwd } : {}),
      cwd: roomCwd,
      isBusy: this.busy(room),
      waitingForWorkspace: room.waitingForWorkspace,
      activeProtocol: room.getActiveProtocol(),
      workflowProgress: room.getWorkflowProgress(),
      goal: room.getGoalSnapshot(),
      strictBlind: room.strictBlind,
      pinnedBrief: room.getPinnedBrief(),
      verifiers: room.getAvailableVerifiers(),
      compaction: room.getCompaction() ?? null,
      projectMemory: {
        ...loadProjectMemory(this.cwd),
        enabled: room.isProjectMemoryEnabled(),
      },
      ...(decisionLedger ? { decisionLedger } : {}),
      activeTurns: room.getActiveTurns(),
      pendingTargets: room.getPendingTargets().map((a) => a.id),
      replyParents: room.legacyReplyParents(),
      readOnlyMemberIds: room.workflowMembers().map(a => a.id),
      roomMemberIds: room.getRoomMemberIds(),
      hasExplicitMembers: room.hasExplicitMembers(),
      nativeSessions: room.getNativeSessionSummaries(),
      totalTokens,
      tokenBreakdown: byModel,
      presets: TEAM_PRESETS.map((p) => ({ id: p.id, name: p.name, description: p.description })),
      effortOptionsByAdapter: EFFORT_OPTIONS_BY_ADAPTER,
      codexModels,
      config: {
        ...cfg,
        agents: cfg.agents.map((a) => sanitizeAgentForClient(a)),
      },
      messages,
      sessions: this.sessionList(),
      sessionListRevision: this.sessionListRevision,
    };
  }

  async runDoctor(room?: BrainstormRoom) {
    const targetCwd = room ? this.getRoomExecutionRootState(room, true).cwd : this.cwd;
    return runDoctor(this.config, this.adapters, targetCwd);
  }

  installAgentHooks(
    adapter: AdapterKind,
    scope?: HookInstallScope,
    agentEnv?: Record<string, string>,
    room?: BrainstormRoom,
  ): EnsureAdapterHooksResult {
    if (this.isRemote) {
      return {
        ok: false,
        adapter,
        mode: adapter === 'agy' ? 'global-plugin' : 'workspace',
        writtenPaths: [],
        message: '远程监听模式下禁止写入本机 Hook 配置。',
        error: 'REMOTE_FORBIDDEN',
      };
    }
    const targetRoot = room ? this.getRoomExecutionRootState(room, true) : this.executionRoots.get('primary')!;
    const res = ensureAdapterHooks({
      adapter,
      cwd: targetRoot.cwd,
      ...(agentEnv ? { env: agentEnv } : {}),
      ...(scope ? { scope } : {}),
    });
    if (res.ok && res.writtenPaths.some((p) => p.startsWith(targetRoot.cwd))) {
      targetRoot.git.invalidate('hook_install');
    }
    return res;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const draining = [...this.rooms.values()].map((room) => room.close(this.roomCloseTimeoutMs));
    const gitDisposals = [...this.executionRoots.values()].map((root) => {
      root.disposed = true;
      root.gitVisibleViews.clear();
      return root.git.dispose();
    });
    await Promise.allSettled([...draining, ...gitDisposals]);
  }
}
