import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { runDoctor } from '../adapters/registry.js';
import { loadConfig, sanitizeAgentForClient, saveConfig } from '../core/config.js';
import { GitService, type GitChangedEvent } from '../core/git/index.js';
import { ensureAdapterHooks, type EnsureAdapterHooksResult, type HookInstallScope } from '../core/hooks.js';
import { loadProjectMemory } from '../core/memory.js';
import { TEAM_PRESETS } from '../core/presets.js';
import { BrainstormRoom, type WorkspaceLease } from '../core/room.js';
import { createTokenSummary, SessionStore } from '../core/store.js';
import type {
  AdapterKind,
  AgentAdapter,
  AgentConfig,
  BrainstormConfig,
  FallbackTargetPolicy,
  PermissionMode,
  ReasoningEffort,
  RoomEvent,
  SessionRecord,
  SessionSummary,
} from '../core/types.js';
import { EFFORT_OPTIONS_BY_ADAPTER } from '../adapters/registry.js';
import {
  normalizeComparablePath,
  verifyRecordIdentity,
  type RegisteredWorkspaceRecord,
  type WorkspaceAvailability,
  type WorkspacePreferences,
} from './workspace-registry.js';

export class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export type RuntimeWireEvent = RoomEvent;

export interface WorkspaceRuntimeCallbacks {
  readonly onRoomEvent: (runtime: WorkspaceRuntime, room: BrainstormRoom, event: RuntimeWireEvent) => void;
  readonly onGitChanged: (runtime: WorkspaceRuntime, event: GitChangedEvent) => void;
  readonly onActivityChanged: (runtime: WorkspaceRuntime) => void;
  readonly onRoomSettled: (runtime: WorkspaceRuntime, room: BrainstormRoom) => void;
  readonly onGetVisibleRooms: (runtime: WorkspaceRuntime) => ReadonlySet<BrainstormRoom>;
}

export interface WorkspaceRuntimeOptions {
  readonly record: RegisteredWorkspaceRecord;
  readonly config: BrainstormConfig;
  readonly configPath?: string;
  readonly adapters: ReadonlyMap<AdapterKind, AgentAdapter>;
  readonly store?: SessionStore;
  readonly existingSession?: SessionRecord;
  readonly newSession?: boolean;
  readonly cliOverrides?: readonly (keyof BrainstormConfig)[];
  readonly roomCloseTimeoutMs: number;
  readonly isRemote: boolean;
  readonly callbacks: WorkspaceRuntimeCallbacks;
}

export class WorkspaceRuntime {
  readonly id: string;
  readonly isStartup: boolean;
  readonly cwd: string;
  readonly config: BrainstormConfig;
  readonly store: SessionStore;
  readonly workspaceLease: WorkspaceLease = { holder: null };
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
  lastOutcome: string | undefined;

  private readonly configPath?: string;
  private readonly cliOverrides: Set<keyof BrainstormConfig>;
  private readonly adapters: ReadonlyMap<AdapterKind, AgentAdapter>;
  private readonly roomCloseTimeoutMs: number;
  private readonly isRemote: boolean;
  private readonly callbacks: WorkspaceRuntimeCallbacks;
  private readonly gitVisibleViews = new Set<string>();
  private activityScheduled = false;

  constructor(options: WorkspaceRuntimeOptions) {
    this.id = options.record.id;
    this.isStartup = options.record.isStartup;
    this.cwd = options.record.rootPath;
    this.config = options.config;
    this.configPath = options.configPath;
    this.cliOverrides = new Set(options.cliOverrides ?? []);
    this.adapters = options.adapters;
    this.roomCloseTimeoutMs = options.roomCloseTimeoutMs;
    this.isRemote = options.isRemote;
    this.callbacks = options.callbacks;
    this.store = options.store ?? new SessionStore(this.cwd);

    this.git = new GitService({
      workspaceId: this.id,
      cwd: this.cwd,
      isAgentBusy: () => this.anyBusy || this.workspaceLease.holder !== null,
      getPermissionMode: () => this.config.permissionMode,
      isRemote: () => this.isRemote,
      onChanged: (ev) => this.callbacks.onGitChanged(this, ev),
    });
    this.workspaceLease.isExternalWriteBusy = () => this.git.isWriteBusy;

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

  private listSessionsSafe(): SessionSummary[] {
    if (!this.isStartup && !existsSync(join(this.cwd, '.brainstormic', 'sessions'))) {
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

  createRoom(existingSession?: SessionRecord, initialMemberIds?: readonly string[]): BrainstormRoom {
    const room = new BrainstormRoom({
      config: this.config,
      adapters: this.adapters,
      cwd: this.cwd,
      store: this.store,
      existingSession,
      workspaceLease: this.workspaceLease,
      ...(initialMemberIds !== undefined ? { initialMemberIds } : {}),
    });
    this.rooms.set(room.sessionId, room);
    this.tokens.set(room, createTokenSummary());
    room.onEvent((ev) => {
      if (ev.type === 'turn_end') {
        this.recordOutcome(room, ev.status);
        this.git.invalidate('turn_end');
      }
      if (ev.type === 'verify_result') {
        this.recordOutcome(room, ev.report.ok ? 'completed' : 'failed');
        this.git.invalidate('verify_result');
      }
      if (ev.type === 'message' && ev.message.phase === 'checkpoint:rollback') {
        this.git.invalidate('checkpoint_rollback');
      }
      this.callbacks.onRoomEvent(this, room, ev);
      if (ev.type === 'turn_start' || ev.type === 'turn_end') {
        this.scheduleActivity();
      }
    });
    return room;
  }

  resolveRoom(id: string): BrainstormRoom | undefined {
    if (this.deleting.has(id)) return undefined;
    const live = this.rooms.get(id);
    if (live) return live;
    const record = this.store.loadSession(id);
    return record && record.meta.id === id && this.store.version(id) ? this.createRoom(record) : undefined;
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

  get anyBusy(): boolean {
    return [...this.rooms.values()].some((room) => this.busy(room));
  }

  get hasActiveOrGitWork(): boolean {
    return this.anyBusy || this.git.isWriteBusy || this.workspaceLease.holder !== null || this.deleting.size > 0;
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
    const aborted = room.abortCurrentWave(target);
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
    const wasBusy = this.anyBusy;
    this.pending.set(room, (this.pending.get(room) ?? 0) + 1);
    if (!wasBusy) this.git.invalidate('room_busy');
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
        if (!this.anyBusy) this.git.invalidate('room_idle');
        if (this.rooms.get(room.sessionId) !== room || this.disposed) return;
        this.callbacks.onRoomSettled(this, room);
        this.scheduleActivity();
        this.releaseIdle();
      });
  }

  sessionList(): Array<SessionSummary & { readonly activity?: string }> {
    return this.listSessionsSafe().map((s) => {
      const room = this.rooms.get(s.id);
      const activity =
        room && this.busy(room)
          ? room.waitingForWorkspace
            ? 'waiting'
            : 'running'
          : this.outcomes.get(s.id);
      return { ...s, activity };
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

  setGitPanelVisible(view: string, visible: boolean): void {
    if (!view) return;
    if (visible) this.gitVisibleViews.add(view);
    else this.gitVisibleViews.delete(view);
    this.git.setPollingActive(this.gitVisibleViews.size > 0);
  }

  clearAllGitPresence(): void {
    this.gitVisibleViews.clear();
    this.git.setPollingActive(false);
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

  persistStartupConfig(userEdited: readonly (keyof BrainstormConfig)[] = []): void {
    if (!this.isStartup) return;
    for (const key of userEdited) this.cliOverrides.delete(key);
    try {
      const toSave = { ...this.config } as BrainstormConfig;
      if (this.cliOverrides.size > 0) {
        const onDisk = loadConfig(this.cwd, this.configPath).config;
        for (const key of this.cliOverrides) {
          (toSave as unknown as Record<string, unknown>)[key] = onDisk[key];
        }
      }
      saveConfig(this.cwd, toSave, this.configPath);
    } catch {
      // Non-fatal in read-only workspaces
    }
  }

  applyPreferencesPatch(patch: Partial<WorkspacePreferences>): void {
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
    },
  ) {
    const messages = room.getMessages();
    const { totalTokens, byModel } = this.tokens.get(room)!(messages);
    const cfg = room.getConfig();
    const decisionLedger = room.getDecisionLedger();
    const sessionMetaCwd = room.exportSnapshotRecord().meta.cwd;
    const sessionCwdMismatch = Boolean(
      sessionMetaCwd && normalizeComparablePath(sessionMetaCwd) !== normalizeComparablePath(this.cwd),
    );
    return {
      backgroundSessions: true,
      capabilities: {
        git: true,
        workspaces: extra.workspacesEnabled,
      },
      workspaceId: this.id,
      workspaceName: extra.workspaceName,
      workspaceDisplayPath: extra.workspaceDisplayPath,
      isStartupWorkspace: this.isStartup,
      workspaceAvailability: extra.workspaceAvailability,
      ...(extra.workspaceAvailabilityReason ? { workspaceAvailabilityReason: extra.workspaceAvailabilityReason } : {}),
      epoch: extra.epoch,
      registryRevision: extra.registryRevision,
      workspaces: extra.workspaces,
      sessionId: room.sessionId,
      sessionTitle: room.getTitle(),
      ...(sessionCwdMismatch ? { sessionCwdMismatch: true, sessionOriginCwd: sessionMetaCwd } : {}),
      cwd: this.cwd,
      isBusy: this.busy(room),
      waitingForWorkspace: room.waitingForWorkspace,
      activeProtocol: room.getActiveProtocol(),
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
      roomMemberIds: room.getRoomMemberIds(),
      hasExplicitMembers: room.hasExplicitMembers(),
      totalTokens,
      tokenBreakdown: byModel,
      presets: TEAM_PRESETS.map((p) => ({ id: p.id, name: p.name, description: p.description })),
      effortOptionsByAdapter: EFFORT_OPTIONS_BY_ADAPTER,
      config: {
        ...cfg,
        agents: cfg.agents.map((a) => sanitizeAgentForClient(a)),
      },
      messages,
      sessions: this.sessionList(),
      sessionListRevision: this.sessionListRevision,
    };
  }

  async runDoctor() {
    return runDoctor(this.config, this.adapters, this.cwd);
  }

  installAgentHooks(
    adapter: AdapterKind,
    scope?: HookInstallScope,
    agentEnv?: Record<string, string>,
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
    const res = ensureAdapterHooks({
      adapter,
      cwd: this.cwd,
      ...(agentEnv ? { env: agentEnv } : {}),
      ...(scope ? { scope } : {}),
    });
    if (res.ok && res.writtenPaths.some((p) => p.startsWith(this.cwd))) {
      this.git.invalidate('hook_install');
    }
    return res;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.gitVisibleViews.clear();
    const draining = [...this.rooms.values()].map((room) => room.close(this.roomCloseTimeoutMs));
    await Promise.allSettled([...draining, this.git.dispose()]);
  }
}
