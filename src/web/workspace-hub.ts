import { dataDirName } from '../core/brand.js';
import { randomUUID } from 'node:crypto';
import { discoverLocalCliCandidates, getCliGuidance } from '../adapters/cli-discovery.js';
import { validateCliProvider } from '../adapters/cli-provider.js';
import { clearCodexHelpCache } from '../adapters/codex-capabilities.js';
import { clearCliProbeCache, normalizeCliCommand, validateCliCommandInput } from '../adapters/process.js';
import { existsSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { createDefaultAdapters, EFFORT_OPTIONS_BY_ADAPTER, PROVIDER_TEMPLATES } from '../adapters/registry.js';
import { codexModels } from './codex-models.js';
import { DEFAULT_CONFIG, sanitizeAgentForClient } from '../core/config.js';
import type { GitChangedEvent } from '../core/git/index.js';
import { assignPresetRoles, TEAM_PRESETS } from '../core/presets.js';
import { BrainstormRoom } from '../core/room.js';
import { SessionStore } from '../core/store.js';
import type {
  AdapterKind,
  AgentAdapter,
  AgentConfig,
  BrainstormConfig,
  SessionRecord,
  SessionSummary,
} from '../core/types.js';
import {
  computeWorkspaceDisplayPaths,
  STARTUP_WORKSPACE_ID,
  verifyRecordIdentity,
  WorkspaceRegistry,
  type RegisteredWorkspaceRecord,
  type WorkspaceAvailability,
  type WorkspacePreferences,
  type WorkspacePreviewResult,
} from './workspace-registry.js';
import { RequestError, WorkspaceRuntime, type RuntimeWireEvent } from './workspace-runtime.js';
import type { PhoneLinkSummary } from './room-phone.js';

function parseAgentSettings(raw: Record<string, unknown>, adapter: AdapterKind, model?: string) {
  const settings: Pick<AgentConfig, 'reasoningEffort' | 'codexServiceTier'> = {};
  const options = adapter === 'codex' && model ? codexModels[model] : undefined;
  if (raw.reasoningEffort !== undefined) {
    const effort = typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort.trim().toLowerCase() : '';
    const allowed = options?.efforts ?? EFFORT_OPTIONS_BY_ADAPTER[adapter];
    const selected = allowed.find(value => value === effort);
    if (!selected) throw new RequestError(400, '当前模型不支持此思考强度');
    settings.reasoningEffort = selected;
  }
  const tier = raw.codexServiceTier;
  if (tier !== undefined) {
    if (adapter !== 'codex' || (tier !== 'auto' && tier !== 'default' && tier !== 'fast') ||
        (tier === 'fast' && options?.fast === false)) {
      throw new RequestError(400, '当前模型不支持此速度档位');
    }
    settings.codexServiceTier = tier === 'auto' ? undefined : tier;
  }
  return settings;
}

export interface ViewBinding {
  readonly view: string;
  workspaceId: string;
  sessionId: string;
  epoch: number;
  connectionId: string;
  removedWorkspace?: {
    readonly id: string;
    readonly name: string;
    readonly rootPath: string;
  };
  readonly lastSessionByWorkspace: Map<string, string>;
}

export interface CapturedScope {
  readonly runtime: WorkspaceRuntime;
  readonly room: BrainstormRoom;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly epoch: number;
  readonly view: string;
}

export interface WorkspaceHubOptions {
  readonly config: BrainstormConfig;
  readonly cwd: string;
  readonly configPath?: string;
  readonly workspaceConcurrencyExplicit?: boolean;
  readonly adapters?: ReadonlyMap<AdapterKind, AgentAdapter>;
  readonly store?: SessionStore;
  readonly existingSession?: SessionRecord;
  readonly newSession?: boolean;
  readonly cliOverrides?: readonly (keyof BrainstormConfig)[];
  readonly roomCloseTimeoutMs?: number;
  readonly isRemote: boolean;
  readonly workspaceRegistryDir?: string;
}

export interface WorkspaceSummaryItem {
  readonly id: string;
  readonly name: string;
  readonly displayPath: string;
  readonly rootPath?: string;
  readonly isStartup: boolean;
  readonly collapsed: boolean;
  readonly availability: WorkspaceAvailability;
  readonly availabilityReason?: string;
  readonly removable: boolean;
  readonly runningCount: number;
  readonly waitingCount: number;
  readonly lastOutcome?: string;
  readonly permissionMode: BrainstormConfig['permissionMode'];
}

export class WorkspaceHub {
  readonly registry: WorkspaceRegistry;
  readonly isRemote: boolean;
  private readonly adapters: ReadonlyMap<AdapterKind, AgentAdapter>;
  private readonly sharedAgents: AgentConfig[];
  private readonly commitReviews = new Set<{ agentId: string }>();
  private readonly startupConfigPath?: string;
  private readonly roomCloseTimeoutMs: number;
  private readonly runtimes = new Map<string, WorkspaceRuntime>();
  private readonly viewBindings = new Map<string, ViewBinding>();
  private readonly disconnectedAt = new Map<string, number>();
  private readonly navQueues = new Map<string, Promise<unknown>>();
  private readonly subscriptions = new Map<
    ServerResponse,
    { readonly view: string; readonly connectionId: string; readonly compact: boolean }
  >();
  private readonly pendingSnapshot = new WeakMap<ServerResponse, number>();
  private readonly gitVisibleViews = new Map<string, { readonly workspaceId: string; readonly executionRootId: string }>();
  private readonly createSessionReceipts = new Map<string, { readonly workspaceId: string; readonly sessionId: string }>();
  private readonly startupRootPath: string;
  private readonly worktreeRegistryDir?: string;
  private phoneLinkProvider?: (workspaceId: string, sessionId: string) => PhoneLinkSummary | null;
  private phoneVisibleRoomProvider?: () => { readonly workspaceId: string; readonly sessionId: string } | null;
  private disposed = false;

  setPhoneLinkProvider(provider: (workspaceId: string, sessionId: string) => PhoneLinkSummary | null): void {
    this.phoneLinkProvider = provider;
  }

  setPhoneVisibleRoomProvider(
    provider: () => { readonly workspaceId: string; readonly sessionId: string } | null,
  ): void {
    this.phoneVisibleRoomProvider = provider;
  }
  private workspaceListScheduled = false;

  constructor(options: WorkspaceHubOptions) {
    this.isRemote = options.isRemote;
    this.adapters = options.adapters ?? createDefaultAdapters();
    this.sharedAgents = options.config.agents;
    this.startupConfigPath = options.configPath;
    this.roomCloseTimeoutMs = options.roomCloseTimeoutMs ?? 5000;
    this.worktreeRegistryDir = options.workspaceRegistryDir;

    const startupPrefs: WorkspacePreferences = {
      permissionMode: options.config.permissionMode,
      workspaceConcurrency: options.config.workspaceConcurrency ?? 'serial',
      workspaceConcurrencyExplicit: options.workspaceConcurrencyExplicit ?? options.config.workspaceConcurrency !== undefined,
      fallbackTarget: options.config.fallbackTarget,
      maxAutoHops: options.config.maxAutoHops,
      ...(options.config.maxTurnsPerWave !== undefined ? { maxTurnsPerWave: options.config.maxTurnsPerWave } : {}),
      ...(options.config.maxWaveTokens !== undefined ? { maxWaveTokens: options.config.maxWaveTokens } : {}),
      ...(options.config.maxWaveDurationMs !== undefined
        ? { maxWaveDurationMs: options.config.maxWaveDurationMs }
        : {}),
      ...(options.config.turnTimeoutMs !== undefined ? { turnTimeoutMs: options.config.turnTimeoutMs } : {}),
    };

    this.registry = new WorkspaceRegistry(options.cwd, startupPrefs, options.workspaceRegistryDir);
    const startupRec = this.registry.getById(STARTUP_WORKSPACE_ID)!;
    this.startupRootPath = startupRec.rootPath;

    const startupRuntime = new WorkspaceRuntime({
      record: startupRec,
      startupRoot: this.startupRootPath,
      worktreeRegistryDir: this.worktreeRegistryDir,
      config: options.config,
      configPath: options.configPath,
      workspaceConcurrencyExplicit: options.workspaceConcurrencyExplicit,
      adapters: this.adapters,
      store: options.store,
      existingSession: options.existingSession,
      newSession: options.newSession,
      cliOverrides: options.cliOverrides,
      roomCloseTimeoutMs: this.roomCloseTimeoutMs,
      isRemote: this.isRemote,
      callbacks: this.makeRuntimeCallbacks(),
    });
    this.runtimes.set(STARTUP_WORKSPACE_ID, startupRuntime);
  }

  async reconcileAllWorktrees(): Promise<void> {
    await Promise.allSettled(
      [...this.runtimes.values()]
        .filter((rt) => rt.worktrees.listRecords().some((w) => w.state !== 'removed'))
        .map((rt) => rt.reconcileWorktrees()),
    );
  }

  private makeRuntimeCallbacks() {
    return {
      onRoomEvent: (runtime: WorkspaceRuntime, room: BrainstormRoom, event: RuntimeWireEvent) => {
        this.broadcastRoomEvent(runtime, room, event);
        if (event.type === 'turn_start' || event.type === 'turn_end' || event.type === 'verify_result') {
          this.scheduleWorkspaceListBroadcast();
        }
      },
      onGitChanged: (runtime: WorkspaceRuntime, executionRootId: string, event: GitChangedEvent) => {
        this.broadcastGitChanged(runtime.id, executionRootId, event);
      },
      onActivityChanged: (runtime: WorkspaceRuntime) => {
        this.broadcastSessionList(runtime);
        this.scheduleWorkspaceListBroadcast();
      },
      onConcurrencyChanged: (runtime: WorkspaceRuntime, executionRootId: string) => {
        this.broadcastConcurrencyChanged(runtime, executionRootId);
      },
      onRoomSettled: (runtime: WorkspaceRuntime, room: BrainstormRoom) => {
        this.broadcastStateSync(runtime, false, room);
      },
      onGetVisibleRooms: (runtime: WorkspaceRuntime) => this.getVisibleRoomsForRuntime(runtime),
    };
  }

  get startupRuntime(): WorkspaceRuntime {
    return this.runtimes.get(STARTUP_WORKSPACE_ID)!;
  }

  get hasActiveWork(): boolean {
    return [...this.runtimes.values()].some(runtime => runtime.hasActiveOrGitWork);
  }

  get anyRuntimeBusy(): boolean {
    for (const rt of this.runtimes.values()) {
      if (rt.anyBusy || rt.isAnyRootGitWriteBusy) return true;
    }
    return false;
  }

  private getVisibleRoomsForRuntime(runtime: WorkspaceRuntime): ReadonlySet<BrainstormRoom> {
    const set = new Set<BrainstormRoom>();
    for (const sub of this.subscriptions.values()) {
      const binding = this.viewBindings.get(sub.view);
      if (binding && !binding.removedWorkspace && binding.workspaceId === runtime.id) {
        const room = runtime.rooms.get(binding.sessionId);
        if (room) set.add(room);
      }
    }
    const phoneActive = this.phoneVisibleRoomProvider?.();
    if (phoneActive && phoneActive.workspaceId === runtime.id) {
      const phoneRoom = runtime.rooms.get(phoneActive.sessionId);
      if (phoneRoom) set.add(phoneRoom);
    }
    return set;
  }

  /**
   * Resolve a room for the paired mobile client without mutating any desktop
   * browser view binding or changing the desktop's active room selection.
   */
  resolvePhoneRoom(
    workspaceId: string,
    sessionId: string,
    requireWritableRoot = false,
  ): { readonly runtime: WorkspaceRuntime; readonly room: BrainstormRoom; readonly workspaceName: string } {
    if (this.disposed) {
      throw new RequestError(409, '服务正在关闭。');
    }
    const rec = this.registry.getById(workspaceId);
    if (!rec) {
      throw new RequestError(404, '工作区不存在或已被移除。', 'WORKSPACE_NOT_FOUND');
    }
    if (requireWritableRoot) {
      const idCheck = verifyRecordIdentity(rec);
      if (!idCheck.ok) {
        throw new RequestError(409, idCheck.reason || '工作区目录不可用，已阻止写入操作。', 'WORKSPACE_UNAVAILABLE');
      }
    }
    const runtime = this.ensureRuntime(workspaceId);
    if (runtime.draining || runtime.disposed) {
      throw new RequestError(409, '目标工作区已移除或正在关闭。', 'WORKSPACE_REMOVED');
    }
    const room = sessionId ? runtime.resolveRoom(sessionId) : runtime.pickDefaultRoom();
    if (!room || !room.isAcceptingWork) {
      throw new RequestError(404, '讨论室不存在或已关闭。', 'SESSION_NOT_FOUND');
    }
    return { runtime, room, workspaceName: rec.name };
  }

  /**
   * Create a new standard session in the specified workspace on behalf of the
   * paired mobile client without altering any desktop browser view.
   */
  createPhoneSession(
    workspaceId: string,
    requestId?: string,
  ): { readonly runtime: WorkspaceRuntime; readonly room: BrainstormRoom; readonly workspaceName: string } {
    if (this.disposed) {
      throw new RequestError(409, '服务正在关闭。');
    }
    const receiptKey = requestId ? JSON.stringify(['__phone__', workspaceId, requestId]) : '';
    if (receiptKey) {
      const hit = this.createSessionReceipts.get(receiptKey);
      if (hit) {
        return this.resolvePhoneRoom(hit.workspaceId, hit.sessionId, false);
      }
    }
    const rec = this.registry.getById(workspaceId);
    if (!rec) {
      throw new RequestError(404, '目标工作区不存在或已被移除。', 'WORKSPACE_NOT_FOUND');
    }
    const idCheck = verifyRecordIdentity(rec);
    if (!idCheck.ok) {
      throw new RequestError(409, idCheck.reason || '工作区目录不可用，无法创建讨论室。', 'WORKSPACE_UNAVAILABLE');
    }
    const runtime = this.ensureRuntime(workspaceId);
    if (runtime.draining || runtime.disposed) {
      throw new RequestError(409, '目标工作区正在移除中。', 'WORKSPACE_REMOVED');
    }
    const room = runtime.createRoom();
    if (receiptKey) {
      this.createSessionReceipts.set(receiptKey, { workspaceId, sessionId: room.sessionId });
      if (this.createSessionReceipts.size > 200) {
        this.createSessionReceipts.delete(this.createSessionReceipts.keys().next().value!);
      }
    }
    runtime.scheduleActivity();
    this.broadcastSessionList(runtime);
    this.scheduleWorkspaceListBroadcast();
    return { runtime, room, workspaceName: rec.name };
  }

  /**
   * List sessions in a workspace for the mobile client, merging persisted
   * sessions with any live in-memory empty rooms so newly created rooms appear
   * immediately in the phone drawer.
   */
  getPhoneWorkspaceSessions(workspaceId: string): {
    readonly workspaceName: string;
    readonly sessions: Array<{
      readonly id: string;
      readonly title: string;
      readonly updatedAt: number;
      readonly messageCount: number;
      readonly preview: string;
      readonly activity: string;
    }>;
  } {
    const listing = this.getWorkspaceSessions(workspaceId);
    const rec = this.registry.getById(workspaceId);
    const merged = new Map<
      string,
      { id: string; title: string; updatedAt: number; messageCount: number; preview: string; activity: string }
    >();
    for (const s of listing.sessions) {
      merged.set(s.id, {
        id: s.id,
        title: s.displayTitle || s.title || '新讨论室',
        updatedAt: s.updatedAt,
        messageCount: s.messageCount,
        preview: (s.preview || '').slice(0, 120),
        activity: s.activity || 'idle',
      });
    }
    const runtime = this.runtimes.get(workspaceId);
    if (runtime) {
      for (const [id, room] of runtime.rooms) {
        if (runtime.deleting.has(id) || !room.isAcceptingWork || merged.has(id)) continue;
        const msgs = room.getMessages();
        const last = msgs[msgs.length - 1];
        merged.set(id, {
          id,
          title: room.getTitle() || '新讨论室',
          updatedAt: last?.timestamp ?? Date.now(),
          messageCount: msgs.length,
          preview: (last?.content ?? '').slice(0, 120),
          activity: runtime.busy(room) ? 'running' : 'idle',
        });
      }
    }
    const sessions = [...merged.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 100);
    return {
      workspaceName: rec?.name || workspaceId,
      sessions,
    };
  }

  private ensureRuntime(workspaceId: string): WorkspaceRuntime {
    const existing = this.runtimes.get(workspaceId);
    if (existing) return existing;
    const rec = this.registry.getById(workspaceId);
    if (!rec) {
      throw new RequestError(404, '工作区不存在或已被移除。', 'WORKSPACE_NOT_FOUND');
    }
    if (this.isRemote && !rec.isStartup) {
      throw new RequestError(403, '远程监听模式下仅允许访问启动项目。');
    }
    const config: BrainstormConfig = {
      ...DEFAULT_CONFIG,
      permissionMode: rec.preferences.permissionMode,
      workspaceConcurrency: rec.preferences.workspaceConcurrency ?? 'serial',
      allowEdit: rec.preferences.permissionMode !== 'read-only',
      fallbackTarget: rec.preferences.fallbackTarget,
      maxAutoHops: rec.preferences.maxAutoHops,
      autoStartGoals: rec.preferences.autoStartGoals === true,
      maxTurnsPerWave: rec.preferences.maxTurnsPerWave ?? DEFAULT_CONFIG.maxTurnsPerWave,
      maxWaveTokens: rec.preferences.maxWaveTokens ?? DEFAULT_CONFIG.maxWaveTokens,
      maxWaveDurationMs: rec.preferences.maxWaveDurationMs ?? DEFAULT_CONFIG.maxWaveDurationMs,
      turnTimeoutMs: rec.preferences.turnTimeoutMs ?? DEFAULT_CONFIG.turnTimeoutMs,
      verifiers: undefined,
      agents: this.sharedAgents,
    };
    const runtime = new WorkspaceRuntime({
      record: rec,
      startupRoot: this.startupRootPath,
      worktreeRegistryDir: this.worktreeRegistryDir,
      config,
      adapters: this.adapters,
      roomCloseTimeoutMs: this.roomCloseTimeoutMs,
      isRemote: this.isRemote,
      callbacks: this.makeRuntimeCallbacks(),
    });
    this.runtimes.set(workspaceId, runtime);
    if (runtime.worktrees.listRecords().some((w) => w.state !== 'removed')) {
      void runtime.reconcileWorktrees();
    }
    return runtime;
  }

  private navigateView<T>(view: string, fn: () => Promise<T> | T): Promise<T> {
    const key = view || '__unscoped__';
    const prev = this.navQueues.get(key) ?? Promise.resolve();
    const run = prev.then(
      () => fn(),
      () => fn(),
    );
    const settled = run.then(() => undefined, () => undefined);
    this.navQueues.set(key, settled);
    void settled.then(() => {
      if (this.navQueues.get(key) !== settled) return;
      this.navQueues.delete(key);
      if (view && !this.viewBindings.get(view)?.connectionId && !this.disposed) {
        this.disconnectedAt.set(view, Date.now());
      }
    });
    return run;
  }

  getWorkspaceListPayload(): {
    readonly defaultWorkspaceId: string;
    readonly registryRevision: number;
    readonly registryCorrupt?: boolean;
    readonly workspaces: WorkspaceSummaryItem[];
  } {
    const records = this.isRemote
      ? this.registry.list().filter((w) => w.isStartup)
      : this.registry.list();
    const displayMap = computeWorkspaceDisplayPaths(records);

    const workspaces: WorkspaceSummaryItem[] = records.map((rec) => {
      const runtime = this.runtimes.get(rec.id);
      const idCheck = verifyRecordIdentity(rec);
      const activity = runtime ? runtime.getActivitySummary() : { runningCount: 0, waitingCount: 0 };
      const busyNow = runtime ? runtime.hasActiveOrGitWork : false;
      return {
        id: rec.id,
        name: rec.name,
        displayPath: this.isRemote ? rec.name : (displayMap.get(rec.id) ?? rec.name),
        ...(!this.isRemote ? { rootPath: rec.rootPath } : {}),
        isStartup: rec.isStartup,
        collapsed: Boolean(rec.collapsed),
        availability: idCheck.availability,
        ...(idCheck.reason ? { availabilityReason: idCheck.reason } : {}),
        removable: !rec.isStartup && !busyNow,
        runningCount: activity.runningCount,
        waitingCount: activity.waitingCount,
        ...(activity.lastOutcome ? { lastOutcome: activity.lastOutcome } : {}),
        permissionMode: runtime ? runtime.config.permissionMode : rec.preferences.permissionMode,
      };
    });

    return {
      defaultWorkspaceId: STARTUP_WORKSPACE_ID,
      registryRevision: this.registry.revision,
      ...(this.registry.isCorruptOnLoad ? { registryCorrupt: true } : {}),
      workspaces,
    };
  }

  getSnapshotFor(
    runtime: WorkspaceRuntime,
    room: BrainstormRoom,
    epoch: number,
  ) {
    const rec = this.registry.getById(runtime.id);
    const idCheck = rec
      ? verifyRecordIdentity(rec)
      : { ok: false, availability: 'missing' as const, reason: '工作区已从列表移除' };
    const listPayload = this.getWorkspaceListPayload();
    const wsSummary = listPayload.workspaces.find((w) => w.id === runtime.id);

    return runtime.buildRoomSnapshot(room, {
      epoch,
      workspaceName: rec?.name ?? runtime.id,
      workspaceDisplayPath: wsSummary?.displayPath ?? rec?.name ?? runtime.cwd,
      workspaceAvailability: idCheck.availability,
      ...(idCheck.reason ? { workspaceAvailabilityReason: idCheck.reason } : {}),
      workspacesEnabled: !this.isRemote,
      registryRevision: listPayload.registryRevision,
      workspaces: listPayload.workspaces,
      phoneLink: !this.isRemote ? (this.phoneLinkProvider?.(runtime.id, room.sessionId) ?? null) : null,
    });
  }

  resolveScope(params: {
    readonly view: string;
    readonly workspaceId?: string;
    readonly sessionId?: string;
    readonly epoch?: number;
    readonly requireWritableRoot?: boolean;
  }): CapturedScope {
    const { view, workspaceId, sessionId, epoch, requireWritableRoot = false } = params;

    if (!view) {
      if (workspaceId && workspaceId !== STARTUP_WORKSPACE_ID) {
        throw new RequestError(400, '缺少视图标识 X-Brainstorm-View，无法跨工作区操作。');
      }
      const rt = this.startupRuntime;
      if (sessionId && rt.selected.sessionId !== sessionId) {
        throw new RequestError(409, '会话已切换或正在重连，请检查操作目标。', 'VIEW_CHANGED');
      }
      if (this.disposed || rt.draining) {
        throw new RequestError(409, '服务正在关闭或工作区已移除。', 'VIEW_CHANGED');
      }
      return {
        runtime: rt,
        room: rt.selected,
        workspaceId: rt.id,
        sessionId: rt.selected.sessionId,
        epoch: 0,
        view: '',
      };
    }

    const binding = this.viewBindings.get(view);
    if (!binding) {
      throw new RequestError(409, '页面尚未完成初始化或连接已重置，请刷新后重试。', 'VIEW_CHANGED');
    }
    if (binding.removedWorkspace) {
      throw new RequestError(
        409,
        `工作区「${binding.removedWorkspace.name}」已从列表移除，请先返回启动项目或选择其他工作区。`,
        'WORKSPACE_REMOVED',
      );
    }
    if (this.isRemote && (binding.workspaceId !== STARTUP_WORKSPACE_ID || (workspaceId && workspaceId !== STARTUP_WORKSPACE_ID))) {
      throw new RequestError(403, '远程监听模式下仅允许访问启动项目。');
    }
    if (workspaceId && workspaceId !== binding.workspaceId) {
      throw new RequestError(409, '工作区已切换，旧页面请求已失效。', 'VIEW_CHANGED');
    }
    if (sessionId && sessionId !== binding.sessionId) {
      throw new RequestError(409, '讨论室已切换，旧页面请求已失效。', 'VIEW_CHANGED');
    }
    if (epoch !== undefined && epoch !== binding.epoch) {
      throw new RequestError(409, '视图状态已更新（代次过期），请在新页面重新发起操作。', 'VIEW_CHANGED');
    }

    const runtime = this.runtimes.get(binding.workspaceId);
    if (!runtime || runtime.draining || runtime.disposed || this.disposed) {
      throw new RequestError(409, '目标工作区已移除或正在关闭。', 'WORKSPACE_REMOVED');
    }

    const rec = this.registry.getById(binding.workspaceId);
    if (!rec) {
      throw new RequestError(409, '工作区已从列表移除。', 'WORKSPACE_REMOVED');
    }
    if (requireWritableRoot) {
      const idCheck = verifyRecordIdentity(rec);
      if (!idCheck.ok) {
        throw new RequestError(409, idCheck.reason || '工作区目录不可用，已阻止写入操作。', 'WORKSPACE_UNAVAILABLE');
      }
    }

    const room = runtime.resolveRoom(binding.sessionId);
    if (!room) {
      throw new RequestError(409, '会话已切换或被删除，请刷新页面。', 'VIEW_CHANGED');
    }

    return {
      runtime,
      room,
      workspaceId: binding.workspaceId,
      sessionId: binding.sessionId,
      epoch: binding.epoch,
      view,
    };
  }

  assertScopeMatches(captured: CapturedScope, requireWritableRoot = false): void {
    const fresh = this.resolveScope({
      view: captured.view,
      workspaceId: captured.workspaceId,
      sessionId: captured.sessionId,
      epoch: captured.view ? captured.epoch : undefined,
      requireWritableRoot,
    });
    if (fresh.room !== captured.room || !fresh.room.isAcceptingWork) {
      throw new RequestError(409, '会话已切换或正在关闭，请检查操作目标。', 'VIEW_CHANGED');
    }
  }

  addSseClient(
    res: ServerResponse,
    compact: boolean,
    view: string,
    requestedWorkspaceId: string,
    requestedSessionId: string,
  ): void {
    const connectionId = randomUUID();

    // Terminate any previous stream for the same view; its close handler checks connectionId
    if (view) {
      for (const [client, sub] of this.subscriptions) {
        if (sub.view === view) {
          this.subscriptions.delete(client);
          try {
            client.end();
          } catch {
            // ignore
          }
        }
      }
    }

    let initialPayload: string;
    if (!view) {
      const rt = this.startupRuntime;
      const room = rt.selected;
      initialPayload =
        'data: ' +
        JSON.stringify({ type: 'state_sync', state: this.getSnapshotFor(rt, room, 0) }) +
        '\n\n';
    } else {
      const prevBinding = this.viewBindings.get(view);
      const nextEpoch = (prevBinding?.epoch ?? 0) + 1;
      const targetWsId =
        this.isRemote || !requestedWorkspaceId
          ? STARTUP_WORKSPACE_ID
          : requestedWorkspaceId;

      const rec = this.registry.getById(targetWsId);
      if (!rec) {
        const removedBinding: ViewBinding = {
          view,
          workspaceId: targetWsId,
          sessionId: '',
          epoch: nextEpoch,
          connectionId,
          removedWorkspace: { id: targetWsId, name: targetWsId, rootPath: '' },
          lastSessionByWorkspace: prevBinding?.lastSessionByWorkspace ?? new Map(),
        };
        this.viewBindings.set(view, removedBinding);
        initialPayload =
          'data: ' +
          JSON.stringify({
            type: 'workspace_removed',
            workspaceId: targetWsId,
            name: targetWsId,
            rootPath: '',
            epoch: nextEpoch,
            workspaces: this.getWorkspaceListPayload(),
          }) +
          '\n\n';
      } else {
        const runtime = this.ensureRuntime(targetWsId);
        // Only match requestedSessionId inside the target workspace
        const room =
          requestedSessionId && !(!requestedWorkspaceId && !rec.isStartup)
            ? runtime.pickDefaultRoom(requestedSessionId)
            : runtime.pickDefaultRoom(prevBinding?.lastSessionByWorkspace.get(targetWsId));
        const lastMap = prevBinding?.lastSessionByWorkspace ?? new Map<string, string>();
        lastMap.set(targetWsId, room.sessionId);
        const binding: ViewBinding = {
          view,
          workspaceId: targetWsId,
          sessionId: room.sessionId,
          epoch: nextEpoch,
          connectionId,
          lastSessionByWorkspace: lastMap,
        };
        this.viewBindings.set(view, binding);
        initialPayload =
          'data: ' +
          JSON.stringify({ type: 'state_sync', state: this.getSnapshotFor(runtime, room, nextEpoch) }) +
          '\n\n';
      }
    }

    if (compact) {
      // Track compact mode per response inside subscriptions
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    this.subscriptions.set(res, { view, connectionId, compact });
    this.disconnectedAt.delete(view);
    if (view && this.gitVisibleViews.has(view)) this.setGitPanelVisible(view, !this.viewBindings.get(view)?.removedWorkspace);

    res.on('close', () => {
      const sub = this.subscriptions.get(res);
      if (!sub || sub.connectionId !== connectionId) return;
      this.subscriptions.delete(res);
      if (view) {
        const activeBinding = this.viewBindings.get(view);
        if (activeBinding?.connectionId === connectionId) {
          activeBinding.connectionId = '';
          this.disconnectedAt.set(view, Date.now());
          this.setGitPanelVisible(view, false);
        }
      }
      for (const rt of this.runtimes.values()) rt.releaseIdle();
    });
    this.writeEvent(res, initialPayload, true);
  }

  setGitPanelVisible(
    view: string,
    visible: boolean,
    expectedWorkspaceId?: string,
    expectedExecutionRootId?: string,
  ): void {
    if (!view) return;
    const prev = this.gitVisibleViews.get(view);
    if (!visible) {
      if (prev) {
        this.gitVisibleViews.delete(view);
        this.syncGitPolling(prev.workspaceId);
      }
      return;
    }
    const targetWsId = expectedWorkspaceId ?? this.viewBindings.get(view)?.workspaceId ?? STARTUP_WORKSPACE_ID;
    const targetRt = this.runtimes.get(targetWsId);
    const activeBinding = this.viewBindings.get(view);
    if (this.disconnectedAt.has(view)) return;
    const boundRoom =
      activeBinding && activeBinding.workspaceId === targetWsId
        ? targetRt?.rooms.get(activeBinding.sessionId)
        : undefined;
    const targetRootId = expectedExecutionRootId ?? boundRoom?.getExecutionRootId() ?? 'primary';
    if (prev && prev.workspaceId !== targetWsId) {
      this.gitVisibleViews.delete(view);
      this.syncGitPolling(prev.workspaceId);
    }
    this.gitVisibleViews.set(view, { workspaceId: targetWsId, executionRootId: targetRootId });
    this.syncGitPolling(targetWsId);
  }

  private syncGitPolling(workspaceId: string): void {
    const rt = this.runtimes.get(workspaceId);
    if (!rt) return;
    const visible = new Map<string, string>();
    for (const [view, entry] of this.gitVisibleViews) {
      if (entry.workspaceId === workspaceId) visible.set(view, entry.executionRootId);
    }
    rt.syncGitPresence(visible);
  }

  private writeEvent(client: ServerResponse, payload: string, snapshot = false): void {
    const limit = 2 * 1024 * 1024;
    const size = snapshot ? Buffer.byteLength(payload) : 0;
    const large = size > limit;
    if (
      client.destroyed ||
      (large && this.pendingSnapshot.has(client)) ||
      client.writableLength > limit + (this.pendingSnapshot.get(client) ?? 0)
    ) {
      client.destroy();
      return;
    }
    try {
      if (large) {
        this.pendingSnapshot.set(client, size);
        client.write(payload, () => this.pendingSnapshot.delete(client));
      } else {
        client.write(payload);
      }
    } catch {
      client.destroy();
    }
  }

  heartbeat(): void {
    const cutoff = Date.now() - 60_000;
    for (const [view, since] of this.disconnectedAt) {
      if (since > cutoff || this.navQueues.has(view)) continue;
      this.disconnectedAt.delete(view);
      if (this.viewBindings.get(view)?.connectionId) continue;
      this.setGitPanelVisible(view, false);
      this.viewBindings.delete(view);
    }
    for (const client of this.subscriptions.keys()) {
      this.writeEvent(client, ': ping\n\n');
    }
  }

  private broadcastRoomEvent(runtime: WorkspaceRuntime, room: BrainstormRoom, event: RuntimeWireEvent): void {
    if (!this.subscriptions.size) return;
    const wire =
      event.type === 'message' && event.message.role === 'agent'
        ? { ...event, tokens: runtime.tokens.get(room)!(room.getMessages()) }
        : event;
    let payload: string | undefined;
    for (const [client, sub] of this.subscriptions) {
      if (!this.clientMatchesRoom(sub.view, runtime, room)) continue;
      payload ??= 'data: ' + JSON.stringify(wire) + '\n\n';
      this.writeEvent(client, payload);
    }
  }

  private clientMatchesRoom(view: string, runtime: WorkspaceRuntime, room: BrainstormRoom): boolean {
    if (!view) return runtime === this.startupRuntime && runtime.selected === room;
    const binding = this.viewBindings.get(view);
    return Boolean(
      binding &&
        !binding.removedWorkspace &&
        binding.workspaceId === runtime.id &&
        binding.sessionId === room.sessionId,
    );
  }

  private broadcastGitChanged(workspaceId: string, executionRootId: string, event: GitChangedEvent): void {
    if (!this.subscriptions.size) return;
    const runtime = this.runtimes.get(workspaceId);
    let payload: string | undefined;
    for (const [client, sub] of this.subscriptions) {
      const binding = sub.view ? this.viewBindings.get(sub.view) : undefined;
      if (binding?.removedWorkspace) continue;
      const clientWsId = sub.view ? binding?.workspaceId : STARTUP_WORKSPACE_ID;
      if (clientWsId !== workspaceId) continue;
      const room =
        sub.view && binding
          ? runtime?.rooms.get(binding.sessionId)
          : runtime?.selected;
      const clientRootId = room ? room.getExecutionRootId() : 'primary';
      if (clientRootId !== executionRootId) continue;
      payload ??= 'data: ' + JSON.stringify({ ...event, executionRootId }) + '\n\n';
      this.writeEvent(client, payload);
    }
  }

  private broadcastConcurrencyChanged(runtime: WorkspaceRuntime, executionRootId = 'primary'): void {
    if (!this.subscriptions.size) return;
    const summary = runtime.getConcurrencySummary(executionRootId);
    let payload: string | undefined;
    for (const [client, sub] of this.subscriptions) {
      const binding = sub.view ? this.viewBindings.get(sub.view) : undefined;
      if (binding?.removedWorkspace) continue;
      const clientWsId = sub.view ? binding?.workspaceId : STARTUP_WORKSPACE_ID;
      if (clientWsId !== runtime.id) continue;
      const room =
        sub.view && binding
          ? runtime.rooms.get(binding.sessionId)
          : runtime.selected;
      const clientRootId = room ? room.getExecutionRootId() : 'primary';
      if (clientRootId !== executionRootId) continue;
      payload ??=
        'data: ' +
        JSON.stringify({
          type: 'concurrency_changed',
          workspaceId: runtime.id,
          executionRootId,
          revision: summary.revision,
          concurrency: summary,
        }) +
        '\n\n';
      this.writeEvent(client, payload);
    }
  }

  private broadcastSessionList(runtime: WorkspaceRuntime): void {
    if (!this.subscriptions.size) return;
    let payload: string | undefined;
    for (const [client, sub] of this.subscriptions) {
      const binding = sub.view ? this.viewBindings.get(sub.view) : undefined;
      if (binding?.removedWorkspace) continue;
      if ((!sub.view || this.isRemote) && runtime.id !== STARTUP_WORKSPACE_ID) continue;
      payload ??=
        'data: ' +
        JSON.stringify({
          type: 'session_list',
          workspaceId: runtime.id,
          revision: runtime.sessionListRevision,
          sessions: runtime.sessionList(),
        }) +
        '\n\n';
      this.writeEvent(client, payload);
    }
  }

  private scheduleWorkspaceListBroadcast(): void {
    if (this.workspaceListScheduled || this.disposed) return;
    this.workspaceListScheduled = true;
    setImmediate(() => {
      this.workspaceListScheduled = false;
      if (this.disposed || !this.subscriptions.size) return;
      const payload =
        'data: ' +
        JSON.stringify({
          type: 'workspace_list',
          ...this.getWorkspaceListPayload(),
        }) +
        '\n\n';
      for (const client of this.subscriptions.keys()) {
        this.writeEvent(client, payload);
      }
    });
  }

  broadcastStateSync(runtime?: WorkspaceRuntime, full = false, targetRoom?: BrainstormRoom, targetView?: string): void {
    if (!this.subscriptions.size) return;
    const cache = new Map<string, { full?: string; patch?: string }>();
    for (const [client, sub] of this.subscriptions) {
      if (targetView !== undefined && sub.view !== targetView) continue;
      const binding = sub.view ? this.viewBindings.get(sub.view) : undefined;
      if (binding?.removedWorkspace) continue;

      const rt = sub.view ? (binding ? this.runtimes.get(binding.workspaceId) : undefined) : this.startupRuntime;
      if (!rt) continue;
      if (runtime && rt !== runtime) continue;

      const room = sub.view ? (binding ? rt.resolveRoom(binding.sessionId) : undefined) : rt.selected;
      if (!room) continue;
      if (targetRoom && room !== targetRoom) continue;

      const epoch = binding?.epoch ?? 0;
      const mode = !full && sub.compact ? 'patch' : 'full';
      const cacheKey = `${rt.id}:${room.sessionId}:${epoch}`;
      const payloads = cache.get(cacheKey) ?? {};
      if (!payloads[mode]) {
        const snapshot = this.getSnapshotFor(rt, room, epoch);
        const { messages, ...stateWithoutMessages } = snapshot;
        const event =
          mode === 'patch'
            ? { type: 'state_patch', state: stateWithoutMessages, count: messages.length, lastId: messages.at(-1)?.id }
            : { type: 'state_sync', state: snapshot };
        payloads[mode] = 'data: ' + JSON.stringify(event) + '\n\n';
        cache.set(cacheKey, payloads);
      }
      this.writeEvent(client, payloads[mode]!, mode === 'full');
    }
  }

  private pushStateToView(view: string, runtime: WorkspaceRuntime, room: BrainstormRoom, epoch: number,
    snapshot?: ReturnType<WorkspaceHub['getSnapshotFor']>): void {
    if (!view) {
      this.broadcastStateSync(runtime, true, room);
      return;
    }
    for (const [client, sub] of this.subscriptions) {
      if (sub.view !== view) continue;
      const payload =
        'data: ' +
        JSON.stringify({ type: 'state_sync', state: snapshot ?? this.getSnapshotFor(runtime, room, epoch) }) +
        '\n\n';
      this.writeEvent(client, payload, true);
    }
  }

  hasViewStream(view: string, epoch: number): boolean {
    const binding = this.viewBindings.get(view);
    return !!binding?.connectionId && binding.epoch === epoch;
  }

  private switchGitPresenceOnNavigate(
    view: string,
    oldWorkspaceId: string,
    newWorkspaceId: string,
    newExecutionRootId = 'primary',
  ): void {
    if (!view) return;
    if (this.gitVisibleViews.has(view)) {
      this.gitVisibleViews.set(view, { workspaceId: newWorkspaceId, executionRootId: newExecutionRootId });
      if (oldWorkspaceId !== newWorkspaceId) {
        this.syncGitPolling(oldWorkspaceId);
      }
      this.syncGitPolling(newWorkspaceId);
    }
  }

  async previewWorkspace(rawPath: string, view: string, includeGitDetails = true): Promise<WorkspacePreviewResult> {
    if (this.isRemote) {
      throw new RequestError(403, '远程监听模式下禁止探测或添加本机其他工作区。');
    }
    return this.registry.previewCandidate(rawPath, view || '__unscoped__', includeGitDetails);
  }

  async registerWorkspace(params: {
    readonly previewToken: string;
    readonly requestId: string;
    readonly view: string;
  }): Promise<{ readonly workspace: RegisteredWorkspaceRecord; readonly created: boolean }> {
    if (this.isRemote) {
      throw new RequestError(403, '远程监听模式下禁止添加本机其他工作区。');
    }
    const res = this.registry.registerFromPreview({
      previewToken: params.previewToken,
      requestId: params.requestId,
      view: params.view || '__unscoped__',
    });
    this.scheduleWorkspaceListBroadcast();
    return { workspace: res.record, created: res.created };
  }

  getWorkspaceSessions(workspaceId: string): {
    readonly workspaceId: string;
    readonly availability: WorkspaceAvailability;
    readonly availabilityReason?: string;
    readonly revision: number;
    readonly sessions: Array<SessionSummary & { readonly activity?: string }>;
  } {
    const rec = this.registry.getById(workspaceId);
    if (!rec) {
      throw new RequestError(404, '工作区不存在或已被移除。', 'WORKSPACE_NOT_FOUND');
    }
    if (this.isRemote && !rec.isStartup) {
      throw new RequestError(403, '远程监听模式下仅允许访问启动项目。');
    }
    const idCheck = verifyRecordIdentity(rec);
    const runtime = this.runtimes.get(workspaceId);
    if (runtime) {
      return {
        workspaceId,
        availability: idCheck.availability,
        ...(idCheck.reason ? { availabilityReason: idCheck.reason } : {}),
        revision: runtime.sessionListRevision,
        sessions: runtime.sessionList(),
      };
    }
    if (!idCheck.ok) {
      return {
        workspaceId,
        availability: idCheck.availability,
        ...(idCheck.reason ? { availabilityReason: idCheck.reason } : {}),
        revision: 1,
        sessions: [],
      };
    }
    // Lightweight read-only session listing without creating runtime/dirs
    const sessionsDir = join(rec.rootPath, dataDirName(rec.rootPath), 'sessions');
    const summaries =
      idCheck.ok && existsSync(sessionsDir)
        ? (() => {
            try {
              return new SessionStore(rec.rootPath).listSessions(500);
            } catch {
              return [];
            }
          })()
        : [];
    return {
      workspaceId,
      availability: idCheck.availability,
      ...(idCheck.reason ? { availabilityReason: idCheck.reason } : {}),
      revision: 1,
      sessions: summaries,
    };
  }

  setWorkspaceCollapsed(workspaceId: string, collapsed: boolean): void {
    const rec = this.registry.setCollapsed(workspaceId, collapsed);
    if (!rec) throw new RequestError(404, '工作区不存在。');
    this.scheduleWorkspaceListBroadcast();
  }

  resolveQuoteRoom(target: CapturedScope, workspaceId: string, sessionId: string) {
    if (this.isRemote && workspaceId !== STARTUP_WORKSPACE_ID) {
      throw new RequestError(403, '远程监听模式下仅允许访问启动项目。');
    }
    const rec = this.registry.getById(workspaceId);
    const runtime = this.runtimes.get(workspaceId);
    if (!rec || !runtime || runtime.draining || runtime.disposed || !verifyRecordIdentity(rec).ok) {
      throw new RequestError(409, '引用的工作区已不可用，请移除引用。');
    }
    const room = runtime.resolveRoom(sessionId);
    if (!room || room === target.room || !room.isAcceptingWork) {
      throw new RequestError(409, '引用的讨论室已失效，请重新选择。');
    }
    if (room.strictBlind || target.room.strictBlind) {
      throw new RequestError(409, '严格盲发期间暂停跨室引用。');
    }
    runtime.getRoomExecutionRootState(room, true);
    const workspace = runtime === target.runtime ? '' :
      (computeWorkspaceDisplayPaths(this.registry.list()).get(workspaceId) ?? rec.name) + ' · ';
    return { room, label: workspace + room.getTitle() };
  }

  async selectWorkspace(params: {
    readonly view: string;
    readonly workspaceId: string;
    readonly sessionId?: string;
    readonly expectedEpoch?: number;
  }) {
    const { view, workspaceId, sessionId, expectedEpoch } = params;
    if (this.isRemote && workspaceId !== STARTUP_WORKSPACE_ID) {
      throw new RequestError(403, '远程监听模式下仅允许访问启动项目。');
    }
    return this.navigateView(view, async () => {
      const rec = this.registry.getById(workspaceId);
      if (!rec) {
        throw new RequestError(404, '目标工作区不存在或已被移除。', 'WORKSPACE_NOT_FOUND');
      }
      const existingBinding = view ? this.viewBindings.get(view) : undefined;
      if (view && expectedEpoch !== undefined && existingBinding && existingBinding.epoch !== expectedEpoch) {
        throw new RequestError(409, '视图状态已变化，请重试切换。', 'VIEW_CHANGED');
      }

      const runtime = this.ensureRuntime(workspaceId);
      if (runtime.worktrees.listRecords().some((w) => w.state !== 'removed')) {
        await runtime.reconcileWorktrees();
      }
      let room: BrainstormRoom;
      if (sessionId) {
        const found = runtime.resolveRoom(sessionId);
        if (!found) {
          throw new RequestError(404, '目标工作区中不存在指定讨论室。', 'SESSION_NOT_FOUND');
        }
        room = found;
      } else {
        const preferred = existingBinding?.lastSessionByWorkspace.get(workspaceId);
        room = runtime.pickDefaultRoom(preferred);
      }

      const nextEpoch = (existingBinding?.epoch ?? 0) + 1;
      const oldWsId = existingBinding?.workspaceId ?? STARTUP_WORKSPACE_ID;
      const snapshot = this.getSnapshotFor(runtime, room, nextEpoch);

      runtime.selected = room;
      if (!view) {
        this.broadcastStateSync(runtime, true, room);
      } else {
        const lastMap = existingBinding?.lastSessionByWorkspace ?? new Map<string, string>();
        lastMap.set(workspaceId, room.sessionId);
        this.viewBindings.set(view, {
          view,
          workspaceId,
          sessionId: room.sessionId,
          epoch: nextEpoch,
          connectionId: existingBinding?.connectionId ?? '',
          lastSessionByWorkspace: lastMap,
        });
        this.switchGitPresenceOnNavigate(view, oldWsId, workspaceId, room.getExecutionRootId());
        this.pushStateToView(view, runtime, room, nextEpoch, snapshot);
      }

      const oldRuntime = this.runtimes.get(oldWsId);
      oldRuntime?.releaseIdle();
      this.scheduleWorkspaceListBroadcast();
      return snapshot;
    });
  }

  async createNewSession(params: {
    readonly view: string;
    readonly targetWorkspaceId?: string;
    readonly memberIds?: readonly string[];
    readonly directoryMode?: 'primary' | 'worktree';
    readonly worktreePreviewToken?: string;
    readonly requestId?: string;
    readonly expectedEpoch?: number;
  }) {
    const { view, targetWorkspaceId, memberIds, directoryMode = 'primary', worktreePreviewToken, requestId, expectedEpoch } = params;
    const receiptKey = view && requestId ? JSON.stringify([view, requestId]) : '';
    if (receiptKey) {
      const hit = this.createSessionReceipts.get(receiptKey);
      if (hit) {
        return this.selectWorkspace({ view, workspaceId: hit.workspaceId, sessionId: hit.sessionId });
      }
    }

    return this.navigateView(view, async () => {
      const existingBinding = view ? this.viewBindings.get(view) : undefined;
      if (view && expectedEpoch !== undefined && existingBinding && existingBinding.epoch !== expectedEpoch) {
        throw new RequestError(409, '视图状态已变化，无法在旧视图创建讨论室。', 'VIEW_CHANGED');
      }
      const wsId =
        targetWorkspaceId ||
        (!existingBinding?.removedWorkspace ? existingBinding?.workspaceId : undefined) ||
        STARTUP_WORKSPACE_ID;

      if (this.isRemote && wsId !== STARTUP_WORKSPACE_ID) {
        throw new RequestError(403, '远程监听模式下仅允许在启动项目创建讨论室。');
      }
      if (directoryMode === 'worktree' && this.isRemote) {
        throw new RequestError(403, '远程监听模式下禁止创建或管理独立工作树。');
      }
      const rec = this.registry.getById(wsId);
      if (!rec) {
        throw new RequestError(404, '目标工作区不存在或已被移除。', 'WORKSPACE_NOT_FOUND');
      }
      const idCheck = verifyRecordIdentity(rec);
      if (!idCheck.ok) {
        throw new RequestError(409, idCheck.reason || '目标工作区目录不可用，无法创建讨论室。', 'WORKSPACE_UNAVAILABLE');
      }

      const runtime = this.ensureRuntime(wsId);
      if (runtime.draining) {
        throw new RequestError(409, '目标工作区正在移除中。', 'WORKSPACE_REMOVED');
      }

      if (directoryMode === 'worktree' || runtime.worktrees.listRecords().some((w) => w.state !== 'removed')) {
        await runtime.reconcileWorktrees();
      }

      let room: BrainstormRoom;
      if (directoryMode === 'worktree') {
        if (!worktreePreviewToken) {
          throw new RequestError(400, '缺少 worktreePreviewToken，请先预览确认后再创建独立工作树。', 'MISSING_PREVIEW_TOKEN');
        }
        const sessionId = runtime.allocateSessionId();
        const lock = runtime.acquireRepoExclusive(`create-wt-${sessionId}`, '创建独立工作树');
        if (!lock.ok) {
          throw new RequestError(409, lock.reason, 'REPO_BUSY');
        }
        try {
          const wt = await runtime.worktrees.createFromPreview({
            view: view || '__unscoped__',
            previewToken: worktreePreviewToken,
            requestId: requestId || `${Date.now()}-${sessionId}`,
            sessionId,
          });
          runtime.ensureExecutionRootState(wt.id, wt.rootPath);
          room = runtime.createRoom(undefined, memberIds, { sessionId, worktree: wt });
        } finally {
          lock.release();
        }
      } else {
        room = runtime.createRoom(undefined, memberIds);
      }

      const oldWsId = existingBinding?.workspaceId ?? STARTUP_WORKSPACE_ID;
      const nextEpoch = (existingBinding?.epoch ?? 0) + 1;
      const snapshot = this.getSnapshotFor(runtime, room, nextEpoch);

      runtime.selected = room;
      if (!view) {
        this.broadcastStateSync(runtime, true, room);
      } else {
        const lastMap = existingBinding?.lastSessionByWorkspace ?? new Map<string, string>();
        lastMap.set(wsId, room.sessionId);
        this.viewBindings.set(view, {
          view,
          workspaceId: wsId,
          sessionId: room.sessionId,
          epoch: nextEpoch,
          connectionId: existingBinding?.connectionId ?? '',
          lastSessionByWorkspace: lastMap,
        });
        this.switchGitPresenceOnNavigate(view, oldWsId, wsId, room.getExecutionRootId());
        this.pushStateToView(view, runtime, room, nextEpoch, snapshot);
      }

      if (receiptKey) {
        this.createSessionReceipts.set(receiptKey, { workspaceId: wsId, sessionId: room.sessionId });
        if (this.createSessionReceipts.size > 200) {
          this.createSessionReceipts.delete(this.createSessionReceipts.keys().next().value!);
        }
      }

      runtime.scheduleActivity();
      this.runtimes.get(oldWsId)?.releaseIdle();
      this.scheduleWorkspaceListBroadcast();
      return snapshot;
    });
  }

  async loadSession(params: {
    readonly view: string;
    readonly sessionId: string;
    readonly workspaceId?: string;
    readonly expectedEpoch?: number;
  }) {
    const existingBinding = params.view ? this.viewBindings.get(params.view) : undefined;
    const targetWsId =
      params.workspaceId ||
      (!existingBinding?.removedWorkspace ? existingBinding?.workspaceId : undefined) ||
      STARTUP_WORKSPACE_ID;
    return this.selectWorkspace({
      view: params.view,
      workspaceId: targetWsId,
      sessionId: params.sessionId,
      expectedEpoch: params.expectedEpoch,
    });
  }

  async forkSession(params: {
    readonly scope: CapturedScope;
    readonly sourceSessionId: string;
    readonly upToSeq: number;
    readonly title?: string;
    readonly switchTo: boolean;
    readonly directoryMode?: 'primary' | 'worktree';
    readonly worktreePreviewToken?: string;
    readonly requestId?: string;
  }) {
    const {
      scope,
      sourceSessionId,
      upToSeq,
      title,
      switchTo,
      directoryMode = 'primary',
      worktreePreviewToken,
      requestId,
    } = params;
    return this.navigateView(scope.view, async () => {
      this.assertScopeMatches(scope, true);
      const runtime = scope.runtime;
      if (runtime.deleting.has(sourceSessionId)) return null;
      if (directoryMode === 'worktree' && this.isRemote) {
        throw new RequestError(403, '远程监听模式下禁止基于独立工作树创建分叉。');
      }

      const sourceRoom = runtime.resolveRoom(sourceSessionId);
      const sourceRecord = sourceRoom?.exportSnapshotRecord() ?? runtime.store.loadSession(sourceSessionId) ?? undefined;
      if (!sourceRecord) return null;

      let forked: SessionRecord | null;
      let createdWt: ReturnType<typeof runtime.worktrees.getById>;
      if (directoryMode === 'worktree') {
        if (!worktreePreviewToken) {
          throw new RequestError(400, '缺少 worktreePreviewToken，请先预览再从分叉创建工作树。', 'MISSING_PREVIEW_TOKEN');
        }
        const forkSessionId = runtime.allocateSessionId();
        const lock = runtime.acquireRepoExclusive(`fork-wt-${forkSessionId}`, '从分叉创建独立工作树');
        if (!lock.ok) {
          throw new RequestError(409, lock.reason, 'REPO_BUSY');
        }
        try {
          createdWt = await runtime.worktrees.createFromPreview({
            view: scope.view || '__unscoped__',
            previewToken: worktreePreviewToken,
            requestId: requestId || `fork-${forkSessionId}`,
            sessionId: forkSessionId,
          });
          runtime.ensureExecutionRootState(createdWt.id, createdWt.rootPath);
          forked = runtime.store.forkSession(sourceSessionId, upToSeq, {
            title,
            sourceRecord,
            sessionId: forkSessionId,
            cwd: createdWt.rootPath,
            executionRootId: createdWt.id,
            bindingRevision: createdWt.bindingRevision,
          });
        } finally {
          lock.release();
        }
      } else {
        forked = runtime.store.forkSession(sourceSessionId, upToSeq, {
          title,
          sourceRecord,
          cwd: runtime.cwd,
          executionRootId: undefined,
          bindingRevision: undefined,
        });
      }
      if (!forked) return null;

      if (!switchTo) {
        runtime.scheduleActivity();
        return { forkedSessionId: forked.meta.id, state: this.getSnapshotFor(runtime, scope.room, scope.epoch) };
      }

      const room = runtime.createRoom(forked, undefined, createdWt ? { worktree: createdWt } : undefined);
      const binding = scope.view ? this.viewBindings.get(scope.view) : undefined;
      const nextEpoch = (binding?.epoch ?? 0) + 1;
      const snapshot = this.getSnapshotFor(runtime, room, nextEpoch);
      runtime.selected = room;
      if (!scope.view) {
        this.broadcastStateSync(runtime, true, room);
      } else if (binding) {
        binding.sessionId = room.sessionId;
        binding.epoch = nextEpoch;
        binding.lastSessionByWorkspace.set(runtime.id, room.sessionId);
        this.switchGitPresenceOnNavigate(scope.view, runtime.id, runtime.id, room.getExecutionRootId());
        this.pushStateToView(scope.view, runtime, room, nextEpoch);
      }
      runtime.scheduleActivity();
      runtime.releaseIdle();
      return { forkedSessionId: forked.meta.id, state: snapshot };
    });
  }

  async previewWorktree(params: {
    readonly scope: CapturedScope;
    readonly sourceSessionId?: string;
  }) {
    if (this.isRemote) {
      throw new RequestError(403, '远程监听模式下禁止探测或创建独立工作树。');
    }
    const { scope, sourceSessionId } = params;
    this.assertScopeMatches(scope, false);
    const runtime = scope.runtime;
    await runtime.reconcileWorktrees();
    let sourceCwd = runtime.cwd;
    if (sourceSessionId) {
      const srcRoom = runtime.resolveRoom(sourceSessionId);
      if (srcRoom) {
        sourceCwd = runtime.getRoomExecutionRootState(srcRoom, true).cwd;
      }
    }
    return runtime.worktrees.previewCreate({
      view: scope.view || '__unscoped__',
      sourceCwd,
    });
  }

  async claimWorktree(params: {
    readonly scope: CapturedScope;
    readonly worktreeId: string;
  }) {
    if (this.isRemote) {
      throw new RequestError(403, '远程监听模式下禁止认领或修改工作树绑定。');
    }
    const { scope, worktreeId } = params;
    this.assertScopeMatches(scope, false);
    const runtime = scope.runtime;
    const rec = runtime.worktrees.claimWorktree(worktreeId, scope.sessionId);
    runtime.ensureExecutionRootState(rec.id, rec.rootPath);
    runtime.refreshLoadedWorktreeRooms(rec.id);
    const binding = scope.view ? this.viewBindings.get(scope.view) : undefined;
    const epoch = binding?.epoch ?? scope.epoch;
    this.broadcastStateSync(runtime, true, scope.room);
    runtime.scheduleActivity();
    return {
      ok: true,
      worktree: rec,
      state: this.getSnapshotFor(runtime, scope.room, epoch),
    };
  }

  async prepareWorktreeMerge(params: {
    readonly scope: CapturedScope;
    readonly worktreeId: string;
  }) {
    if (this.isRemote) {
      throw new RequestError(403, '远程监听模式下禁止合入独立工作树。');
    }
    const { scope, worktreeId } = params;
    this.assertScopeMatches(scope, false);
    const runtime = scope.runtime;
    await runtime.reconcileWorktrees();
    return runtime.worktrees.prepareMerge({
      worktreeId,
      view: scope.view || '__unscoped__',
      sessionId: scope.sessionId,
      epoch: scope.epoch,
      isBusyCheck: (rootId) =>
        runtime.isExecutionRootBusy(rootId) ||
        (rootId === 'primary' ? runtime.git.isWriteBusy : false),
    });
  }

  async executeWorktreeMerge(params: {
    readonly scope: CapturedScope;
    readonly planId: string;
    readonly requestId: string;
  }) {
    if (this.isRemote) {
      throw new RequestError(403, '远程监听模式下禁止合入独立工作树。');
    }
    const { scope, planId, requestId } = params;
    this.assertScopeMatches(scope, false);
    const runtime = scope.runtime;
    const result = await runtime.worktrees.executeMerge({
      planId,
      requestId,
      view: scope.view || '__unscoped__',
      sessionId: scope.sessionId,
      epoch: scope.epoch,
      acquireMergeLocks: (wtId) =>
        runtime.acquireExecutionRootsExclusive(
          ['primary', wtId],
          `merge-${wtId}`,
          '合入主分支',
          scope.sessionId,
        ),
    });
    runtime.coordinator.bumpDirectoryChangeGen();
    runtime.git.invalidate('worktree_merge');
    runtime.refreshLoadedWorktreeRooms();
    this.broadcastStateSync(runtime, false, scope.room);
    runtime.scheduleActivity();
    this.scheduleWorkspaceListBroadcast();
    return {
      ...result,
      state: this.getSnapshotFor(runtime, scope.room, scope.epoch),
    };
  }

  async prepareWorktreeRemove(params: {
    readonly scope: CapturedScope;
    readonly worktreeId: string;
  }) {
    if (this.isRemote) {
      throw new RequestError(403, '远程监听模式下禁止清理独立工作树。');
    }
    const { scope, worktreeId } = params;
    this.assertScopeMatches(scope, false);
    const runtime = scope.runtime;
    await runtime.reconcileWorktrees();
    return runtime.worktrees.prepareRemove({
      worktreeId,
      view: scope.view || '__unscoped__',
      epoch: scope.epoch,
      isWorktreeBusy: (wtId) => runtime.isExecutionRootBusy(wtId),
      hasOtherSessionBound: (wtId, expectedSessionId) =>
        runtime.hasAnySessionBoundToWorktree(wtId, expectedSessionId),
    });
  }

  async executeWorktreeRemove(params: {
    readonly scope: CapturedScope;
    readonly planId: string;
    readonly requestId: string;
  }) {
    if (this.isRemote) {
      throw new RequestError(403, '远程监听模式下禁止清理独立工作树。');
    }
    const { scope, planId, requestId } = params;
    this.assertScopeMatches(scope, false);
    const runtime = scope.runtime;
    const result = await runtime.worktrees.executeRemove({
      planId,
      requestId,
      view: scope.view || '__unscoped__',
      epoch: scope.epoch,
      acquireRemoveLock: (wtId) =>
        runtime.acquireExecutionRootsExclusive([wtId], `remove-${wtId}`, '清理工作树', scope.sessionId),
      isWorktreeBusy: (wtId) => runtime.isExecutionRootBusy(wtId),
    });
    if (typeof (result as { worktreeId?: unknown }).worktreeId === 'string') {
      const wtId = (result as { worktreeId: string }).worktreeId;
      runtime.disposeExecutionRootState(wtId);
      runtime.refreshLoadedWorktreeRooms(wtId);
    }
    this.syncGitPolling(runtime.id);
    this.broadcastStateSync(runtime, false, scope.room);
    runtime.scheduleActivity();
    this.scheduleWorkspaceListBroadcast();
    return {
      ...result,
      state: this.getSnapshotFor(runtime, scope.room, scope.epoch),
    };
  }

  async deleteSession(params: {
    readonly scope: CapturedScope;
    readonly targetSessionId: string;
  }): Promise<{ readonly ok: boolean; readonly state?: unknown }> {
    const { scope, targetSessionId } = params;
    const runtime = scope.runtime;
    if (runtime.deleting.has(targetSessionId)) {
      throw new RequestError(409, '会话正在删除中。');
    }
    const room = runtime.rooms.get(targetSessionId);
    runtime.deleting.add(targetSessionId);
    try {
      if (room) {
        try {
          await room.close(this.roomCloseTimeoutMs);
        } catch (err) {
          throw new RequestError(409, err instanceof Error ? err.message : String(err));
        }
      }
      if (!runtime.store.deleteSession(targetSessionId)) {
        return { ok: false };
      }
      runtime.rooms.delete(targetSessionId);
      runtime.messenger.removeSession(targetSessionId);
      runtime.outcomes.delete(targetSessionId);

      if (runtime.selected === room || runtime.selected.sessionId === targetSessionId) {
        runtime.selected = runtime.pickDefaultRoom();
      }

      for (const binding of this.viewBindings.values()) {
        if (binding.workspaceId === runtime.id && binding.sessionId === targetSessionId) {
          const fallbackRoom = runtime.selected;
          binding.sessionId = fallbackRoom.sessionId;
          binding.epoch += 1;
          binding.lastSessionByWorkspace.set(runtime.id, fallbackRoom.sessionId);
          this.switchGitPresenceOnNavigate(binding.view, runtime.id, runtime.id, fallbackRoom.getExecutionRootId());
          this.pushStateToView(binding.view, runtime, fallbackRoom, binding.epoch);
        }
      }
      if (!scope.view) {
        this.broadcastStateSync(runtime, true);
      }
      runtime.scheduleActivity();
      this.scheduleWorkspaceListBroadcast();
      const updatedScope = scope.view ? this.viewBindings.get(scope.view) : undefined;
      const finalRoom = updatedScope ? (runtime.resolveRoom(updatedScope.sessionId) ?? runtime.selected) : runtime.selected;
      return {
        ok: true,
        state: this.getSnapshotFor(runtime, finalRoom, updatedScope?.epoch ?? 0),
      };
    } finally {
      runtime.deleting.delete(targetSessionId);
      if (room && runtime.rooms.has(targetSessionId)) room.resumeAfterFailedSwitch();
      runtime.releaseIdle();
    }
  }

  async removeWorkspace(workspaceId: string, expectedRevision?: number): Promise<RegisteredWorkspaceRecord> {
    if (this.isRemote) {
      throw new RequestError(403, '远程监听模式下禁止修改工作区列表。');
    }
    if (workspaceId === STARTUP_WORKSPACE_ID) {
      throw new RequestError(409, '启动项目不可从当前服务中移除。');
    }
    const rec = this.registry.getById(workspaceId);
    if (!rec) {
      throw new RequestError(404, '工作区不存在或已被移除。', 'WORKSPACE_NOT_FOUND');
    }
    if (expectedRevision !== undefined && expectedRevision !== this.registry.revision) {
      throw new RequestError(409, '工作区列表已更新，请刷新后再试。', 'REGISTRY_REVISION_MISMATCH');
    }

    const runtime = this.runtimes.get(workspaceId);
    if (runtime) {
      if (runtime.draining || runtime.hasActiveOrGitWork) {
        throw new RequestError(409, '该工作区仍有讨论回合、验证、回滚或 Git 写入正在进行，无法移除。', 'WORKSPACE_BUSY');
      }
      runtime.draining = true;
      if (runtime.hasActiveOrGitWork) {
        runtime.draining = false;
        throw new RequestError(409, '该工作区刚刚开始执行任务，无法移除。', 'WORKSPACE_BUSY');
      }
    }

    let removed: RegisteredWorkspaceRecord;
    try {
      removed = this.registry.remove(workspaceId, expectedRevision);
    } catch (err) {
      if (runtime) runtime.draining = false;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'REGISTRY_REVISION_MISMATCH') {
        throw new RequestError(409, '工作区列表已更新，请刷新后再试。', 'REGISTRY_REVISION_MISMATCH');
      }
      throw new RequestError(409, msg);
    }

    if (runtime) {
      this.runtimes.delete(workspaceId);
      await runtime.dispose();
    }

    for (const [view, binding] of this.viewBindings) {
      if (binding.workspaceId === workspaceId) {
        this.gitVisibleViews.delete(view);
        binding.removedWorkspace = { id: removed.id, name: removed.name, rootPath: removed.rootPath };
        binding.sessionId = '';
        binding.epoch += 1;
        for (const [client, sub] of this.subscriptions) {
          if (sub.view !== view) continue;
          const payload =
            'data: ' +
            JSON.stringify({
              type: 'workspace_removed',
              workspaceId: removed.id,
              name: removed.name,
              rootPath: removed.rootPath,
              epoch: binding.epoch,
              workspaces: this.getWorkspaceListPayload(),
            }) +
            '\n\n';
          this.writeEvent(client, payload);
        }
      }
    }
    this.scheduleWorkspaceListBroadcast();
    return removed;
  }

  // ── Global Shared Agent Library ────────────────────────────────────────────
  async getProvidersWithStatus(
    runtime: WorkspaceRuntime,
    cwdOverride?: string,
    options: { readonly fresh?: boolean } = {},
  ) {
    if (options.fresh && !this.isRemote) {
      clearCliProbeCache();
      clearCodexHelpCache();
    }
    const cliStatus = new Map<string, Awaited<ReturnType<AgentAdapter['checkAvailable']>>>();
    const cliKinds: AdapterKind[] = ['claude', 'codex', 'gemini', 'agy', 'dsh'];
    const targetCwd = cwdOverride ?? runtime.cwd;
    await Promise.all(
      cliKinds.map(async (kind) => {
        const adapter = this.adapters.get(kind);
        if (!adapter) return;
        cliStatus.set(kind, await adapter.checkAvailable(kind, undefined, targetCwd));
      }),
    );

    return PROVIDER_TEMPLATES.map((tpl) => {
      const isCli = tpl.category === 'cli';
      const candidates =
        !this.isRemote && isCli && tpl.defaultCommand
          ? discoverLocalCliCandidates(tpl.defaultCommand)
          : [];
      return {
        ...tpl,
        ...(tpl.adapter === 'codex'
          ? { modelOptions: [...new Set([...Object.keys(codexModels), ...(tpl.modelOptions ?? [])])] }
          : {}),
        detected: isCli && tpl.defaultCommand ? cliStatus.get(tpl.adapter) : undefined,
        ...(isCli ? { candidates, guidance: getCliGuidance(tpl.adapter, tpl.defaultCommand) } : {}),
      };
    });
  }

  discoverCli(raw: Record<string, unknown>, validAdapters: ReadonlySet<AdapterKind>) {
    const adapterKind =
      typeof raw.adapter === 'string' && validAdapters.has(raw.adapter as AdapterKind)
        ? (raw.adapter as AdapterKind)
        : 'custom-cli';
    const isApi = adapterKind === 'openai-api' || adapterKind === 'anthropic-api';
    const rawCommand = typeof raw.command === 'string' ? raw.command : '';
    const normalizedCommand = normalizeCliCommand(rawCommand);
    const defaultCommand = !isApi && adapterKind !== 'custom-cli' ? adapterKind : '';
    const lookupCommand = normalizedCommand || defaultCommand;

    if (raw.fresh === true && !this.isRemote) {
      clearCliProbeCache(lookupCommand || undefined);
      clearCodexHelpCache();
    }

    const validation = isApi
      ? { ok: true as const, normalized: '', isExplicitPath: false }
      : validateCliCommandInput(lookupCommand);

    let candidates =
      !this.isRemote && !isApi && lookupCommand
        ? discoverLocalCliCandidates(lookupCommand)
        : [];
    if (
      candidates.length === 0 &&
      !this.isRemote &&
      !isApi &&
      defaultCommand &&
      lookupCommand !== defaultCommand
    ) {
      candidates = discoverLocalCliCandidates(defaultCommand);
    }

    return {
      normalizedCommand,
      validation,
      candidates,
      guidance: isApi ? undefined : getCliGuidance(adapterKind, lookupCommand || defaultCommand),
      localToolsAvailable: !this.isRemote,
    };
  }

  getAgentById(id: string): AgentConfig | undefined {
    return this.sharedAgents.find((a) => a.id === id);
  }

  createAgent(
    raw: Record<string, unknown>,
    targetRoom?: BrainstormRoom,
    helpers?: {
      readonly normalizeAgentId: (s: string) => string;
      readonly normalizeAliases: (raw: unknown, id: string) => string[];
      readonly normalizeExtraArgs: (raw: unknown) => string[] | undefined;
      readonly validAdapters: ReadonlySet<AdapterKind>;
    },
  ): AgentConfig {
    const adapter =
      typeof raw.adapter === 'string' && helpers?.validAdapters.has(raw.adapter as AdapterKind)
        ? (raw.adapter as AdapterKind)
        : null;
    if (!adapter) {
      throw new Error('请选择有效的接入类型（CLI 或 API）');
    }
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : adapter;
    const baseId = (helpers?.normalizeAgentId(typeof raw.id === 'string' && raw.id.trim() ? raw.id : name) || adapter);
    let finalId = baseId;
    let suffix = 2;
    while (this.sharedAgents.some((a) => a.id === finalId)) {
      finalId = `${baseId}-${suffix++}`;
    }

    const extraArgs = helpers?.normalizeExtraArgs(raw.extraArgs);
    const model = typeof raw.model === 'string' ? raw.model.trim() : '';
    const normalizedCommand = typeof raw.command === 'string' ? normalizeCliCommand(raw.command) : '';
    if (adapter !== 'openai-api' && adapter !== 'anthropic-api' && /\.lnk$/i.test(normalizedCommand)) {
      throw new Error('不能直接使用 Windows 快捷方式（.lnk），请选择实际的可执行文件（.exe / .cmd / .bat）。');
    }
    const agent: AgentConfig = {
      id: finalId,
      name,
      ...(typeof raw.avatar === 'string' && raw.avatar.trim() ? { avatar: raw.avatar.trim().slice(0, 8) } : {}),
      adapter,
      ...(normalizedCommand ? { command: normalizedCommand } : {}),
      ...(model ? { model } : {}),
      reasoningEffort: 'auto',
      ...parseAgentSettings(raw, adapter, model),
      aliases: helpers ? helpers.normalizeAliases(raw.aliases, finalId) : [`@${finalId}`],
      role: typeof raw.role === 'string' && raw.role.trim() ? raw.role.trim() : '独立讨论视角，按需参与分析与反驳',
      enabled: raw.enabled !== false,
      ...(extraArgs ? { extraArgs } : {}),
      ...(typeof raw.apiBaseUrl === 'string' && raw.apiBaseUrl.trim() ? { apiBaseUrl: raw.apiBaseUrl.trim() } : {}),
      ...(typeof raw.apiKey === 'string' && raw.apiKey.trim() ? { apiKey: raw.apiKey.trim() } : {}),
      ...(typeof raw.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(raw.color.trim()) ? { color: raw.color.trim() } : {}),
    };

    validateCliProvider(agent);
    this.startupRuntime.persistStartupConfig([], { agents: [...this.sharedAgents, agent] });
    this.sharedAgents.push(agent);
    if (raw.addToCurrentRoom === true && agent.enabled !== false && targetRoom) {
      targetRoom.addRoomMember(agent.id);
    }
    this.broadcastStateSync();
    return agent;
  }

  updateAgent(
    id: string,
    raw: Record<string, unknown>,
    helpers: {
      readonly normalizeAliases: (raw: unknown, id: string) => string[];
      readonly normalizeExtraArgs: (raw: unknown) => string[] | undefined;
    },
  ): AgentConfig | null {
    const current = this.sharedAgents.find((a) => a.id === id);
    if (!current) return null;
    const agent = { ...current };

    // Validate the whole connection before mutating the shared member. Never forward an
    // existing member's secret to a different endpoint without explicit re-entry.
    if (agent.adapter === 'dsh' || agent.adapter === 'claude') {
      const apiBaseUrl = typeof raw.apiBaseUrl === 'string' ? raw.apiBaseUrl.trim() || undefined : agent.apiBaseUrl;
      const newKey = typeof raw.apiKey === 'string' && !raw.apiKey.includes('••••') ? raw.apiKey.trim() : undefined;
      if (apiBaseUrl !== agent.apiBaseUrl && agent.apiKey && newKey === undefined) {
        throw new Error('更改 API 地址时请重新填写或清空 API Key。');
      }
      validateCliProvider({ ...agent, apiBaseUrl, apiKey: newKey ?? agent.apiKey,
        extraArgs: raw.extraArgs === undefined ? agent.extraArgs : helpers.normalizeExtraArgs(raw.extraArgs) });
    }
    Object.assign(agent, parseAgentSettings(raw, agent.adapter, agent.model));
    if (typeof raw.name === 'string' && raw.name.trim()) agent.name = raw.name.trim();
    if (typeof raw.avatar === 'string') {
      agent.avatar = raw.avatar.trim() ? raw.avatar.trim().slice(0, 8) : undefined;
    }
    if (typeof raw.command === 'string') {
      const normalizedCommand = normalizeCliCommand(raw.command);
      if (agent.adapter !== 'openai-api' && agent.adapter !== 'anthropic-api' && /\.lnk$/i.test(normalizedCommand)) {
        throw new Error('不能直接使用 Windows 快捷方式（.lnk），请选择实际的可执行文件（.exe / .cmd / .bat）。');
      }
      agent.command = normalizedCommand || undefined;
      clearCliProbeCache();
    }
    if (raw.aliases !== undefined) agent.aliases = helpers.normalizeAliases(raw.aliases, agent.id);
    if (typeof raw.role === 'string' && raw.role.trim()) agent.role = raw.role.trim();
    if (typeof raw.enabled === 'boolean') agent.enabled = raw.enabled;
    if (raw.extraArgs !== undefined) agent.extraArgs = helpers.normalizeExtraArgs(raw.extraArgs);
    if (typeof raw.apiBaseUrl === 'string') agent.apiBaseUrl = raw.apiBaseUrl.trim() || undefined;
    if (typeof raw.apiKey === 'string') {
      const trimmed = raw.apiKey.trim();
      if (!trimmed.includes('••••')) {
        agent.apiKey = trimmed || undefined;
      }
    }
    if (typeof raw.color === 'string') {
      agent.color = /^#[0-9a-f]{3,8}$/i.test(raw.color.trim()) ? raw.color.trim() : undefined;
    }

    this.saveAgentUpdate(current, agent);
    const structuralChanged =
      raw.command !== undefined ||
      raw.apiBaseUrl !== undefined ||
      (typeof raw.apiKey === 'string' && !raw.apiKey.trim().includes('••••')) ||
      raw.extraArgs !== undefined;
    if (structuralChanged) {
      for (const rt of this.runtimes.values()) rt.resetAgentSessionEverywhere(agent.id);
    }
    this.broadcastStateSync();
    return agent;
  }

  // Commit reviews run outside the turn scheduler and can outlive a room switch.
  async refineCommit(room: BrainstormRoom, agentId: string, patch: string): Promise<string> {
    const review = { agentId };
    this.commitReviews.add(review);
    try {
      return await room.refineCommit(agentId, patch);
    } finally {
      this.commitReviews.delete(review);
    }
  }

  private isAgentRunning(id: string): boolean {
    for (const review of this.commitReviews) {
      if (review.agentId === id) return true;
    }
    for (const runtime of this.runtimes.values()) {
      for (const room of runtime.rooms.values()) {
        if (room.getBusyAgentIds().includes(id)) return true;
      }
    }
    return false;
  }

  deleteAgent(id: string): boolean {
    const idx = this.sharedAgents.findIndex((a) => a.id === id);
    if (idx === -1) return false;
    if (this.isAgentRunning(id)) {
      throw new RequestError(409, `智能体「${this.sharedAgents[idx]!.name}」正在执行任务，请等它完成或中止该任务后再删除。`);
    }
    this.startupRuntime.persistStartupConfig([], { agents: this.sharedAgents.filter(a => a.id !== id) });
    this.sharedAgents.splice(idx, 1);
    for (const rt of this.runtimes.values()) rt.removeDeletedAgentEverywhere(id);
    this.broadcastStateSync();
    return true;
  }

  toggleSharedAgent(id: string): AgentConfig | null {
    const agent = this.sharedAgents.find((a) => a.id === id);
    if (!agent) return null;
    this.saveAgentUpdate(agent, { ...agent, enabled: !agent.enabled });
    this.broadcastStateSync();
    return agent;
  }

  private saveAgentUpdate(current: AgentConfig, updated: AgentConfig): void {
    const agents = this.sharedAgents.map(a => a === current ? updated : a);
    this.startupRuntime.persistStartupConfig([], { agents });
    Object.assign(current, updated);
  }

  applySharedPreset(presetId: string): boolean {
    const preset = TEAM_PRESETS.find((p) => p.id === presetId);
    if (!preset) return false;
    const agents = this.sharedAgents.map(a => ({ ...a }));
    assignPresetRoles(preset, agents);
    this.startupRuntime.persistStartupConfig([], { agents });
    agents.forEach((a, i) => { this.sharedAgents[i]!.role = a.role; });
    return true;
  }

  async testAgentConnection(
    runtime: WorkspaceRuntime,
    raw: Record<string, unknown>,
    validAdapters: ReadonlySet<AdapterKind>,
    cwdOverride?: string,
  ) {
    const adapterKind =
      typeof raw.adapter === 'string' && validAdapters.has(raw.adapter as AdapterKind)
        ? (raw.adapter as AdapterKind)
        : null;
    if (!adapterKind) return { ok: false, error: '无效的适配器类型' };
    const adapter = this.adapters.get(adapterKind);
    if (!adapter) return { ok: false, error: `未注册适配器：${adapterKind}` };

    const existing = this.sharedAgents.find(a => a.id === raw.existingId && a.adapter === adapterKind);
    const apiBaseUrl = typeof raw.apiBaseUrl === 'string' ? raw.apiBaseUrl.trim() || undefined : existing?.apiBaseUrl;
    let apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : undefined;
    if (apiKey === undefined || apiKey.includes('••••')) {
      if (existing?.apiKey && existing.apiBaseUrl !== apiBaseUrl) {
        return { ok: false, error: '更改地址后请重新填写 API Key。' };
      }
      apiKey = existing?.apiKey;
    }

    const isApi = adapterKind === 'openai-api' || adapterKind === 'anthropic-api';
    const rawCommand = typeof raw.command === 'string' ? normalizeCliCommand(raw.command) : '';
    if (this.isRemote && !isApi) {
      const requested = rawCommand || (adapterKind !== 'custom-cli' ? adapterKind : '');
      const allowed = existing
        ? normalizeCliCommand(existing.command ?? (adapterKind !== 'custom-cli' ? adapterKind : ''))
        : adapterKind !== 'custom-cli'
          ? adapterKind
          : '';
      if (!allowed || requested !== allowed) {
        throw new RequestError(403, '远程监听模式下禁止探测自定义本机命令。');
      }
    }

    if (!isApi && /\.lnk$/i.test(rawCommand)) {
      return {
        ok: false,
        error: '不能直接使用 Windows 快捷方式（.lnk），请选择实际的可执行文件（.exe / .cmd / .bat）。',
        errorCode: 'SHORTCUT' as const,
      };
    }

    if (!isApi && raw.fresh === true) {
      clearCliProbeCache(rawCommand || adapterKind);
      clearCodexHelpCache();
    }

    const draft: Partial<AgentConfig> = {
      adapter: adapterKind,
      command: rawCommand || undefined,
      model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined,
      apiBaseUrl,
      apiKey,
    };

    return adapter.checkAvailable(draft.command ?? adapterKind, draft, cwdOverride ?? runtime.cwd);
  }

  persistWorkspacePreferences(runtime: WorkspaceRuntime, patch: Partial<BrainstormConfig>): void {
    if (runtime.isStartup) {
      runtime.persistStartupConfig(Object.keys(patch) as (keyof BrainstormConfig)[], patch);
      return;
    }
    const next = { ...runtime.config, ...patch };
    const saved = this.registry.updatePreferences(runtime.id, {
      permissionMode: next.permissionMode,
      workspaceConcurrency: next.workspaceConcurrency ?? 'serial',
      workspaceConcurrencyExplicit: patch.workspaceConcurrency !== undefined || runtime.workspaceConcurrencyExplicit,
      fallbackTarget: next.fallbackTarget,
      maxAutoHops: next.maxAutoHops,
      autoStartGoals: next.autoStartGoals === true,
      ...(next.maxTurnsPerWave !== undefined ? { maxTurnsPerWave: next.maxTurnsPerWave } : {}),
      ...(next.maxWaveTokens !== undefined ? { maxWaveTokens: next.maxWaveTokens } : {}),
      ...(next.maxWaveDurationMs !== undefined ? { maxWaveDurationMs: next.maxWaveDurationMs } : {}),
      ...(next.turnTimeoutMs !== undefined ? { turnTimeoutMs: next.turnTimeoutMs } : {}),
    });
    if (!saved) throw new RequestError(404, '工作区已移除。');
    this.scheduleWorkspaceListBroadcast();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.gitVisibleViews.clear();
    this.disconnectedAt.clear();
    this.viewBindings.clear();
    for (const client of this.subscriptions.keys()) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.subscriptions.clear();
    await Promise.allSettled([...this.runtimes.values()].map((rt) => rt.dispose()));
  }
}
