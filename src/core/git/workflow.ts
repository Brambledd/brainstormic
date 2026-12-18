import { createHash, randomUUID } from 'node:crypto';
import type { PermissionMode } from '../types.js';
import { readEntryDiff, type GitDiffResult } from './diff.js';
import { GitDriver } from './driver.js';
import {
  readRepositoryStatus,
  type GitFileEntry,
  type GitLayer,
  type GitStatusSnapshot,
} from './status.js';

import {
  GitServiceError,
  RemoteReader,
  classifyRemoteError,
  endpoint,
  fetchFlags,
  localChanges,
  network,
  pullBlock,
  remoteTip,
  trackingTarget,
} from './remote.js';
export { GitServiceError } from './remote.js';

export interface GitPermissionsView {
  readonly canRead: boolean;
  readonly canWrite: boolean;
  readonly writeDisabledReason?: string;
}

export interface GitStatusResponse extends GitStatusSnapshot {
  readonly remoteEnabled: boolean;
  readonly permissions: GitPermissionsView;
  readonly busy: boolean;
  readonly activeOperation?: string;
}

export interface GitDiffResponse extends GitDiffResult {
  readonly fileToken?: string;
}

export interface GitCommitPlanResponse {
  readonly planId: string;
  readonly repoId: string;
  readonly branch: string;
  readonly headOid: string;
  readonly headCommittedAtMs?: number;
  readonly treeOid: string;
  readonly files: readonly GitFileEntry[];
  readonly unstagedCount: number;
  readonly expiresAt: number;
  readonly warnings: readonly string[];
}

export interface GitCommitResult {
  readonly ok: true;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly branch: string;
  readonly revision: string;
  readonly warnings: readonly string[];
  readonly treeMismatch?: boolean;
  readonly status: GitStatusResponse;
}

export interface GitStageResult {
  readonly ok: true;
  readonly action: 'stage' | 'unstage';
  readonly path: string;
  readonly revision: string;
  readonly status: GitStatusResponse;
}

export interface GitStageBatchResult {
  readonly ok: true;
  readonly action: 'stage' | 'unstage';
  readonly affectedCount: number;
  readonly skippedPaths: readonly string[];
  readonly revision: string;
  readonly status: GitStatusResponse;
}

export interface GitPushCommitSummary {
  readonly oid: string;
  readonly shortOid: string;
  readonly subject: string;
  readonly author: string;
  readonly relativeDate: string;
}

export interface GitPushPlanResponse {
  readonly destination: string;
  readonly planId: string;
  readonly repoId: string;
  readonly branch: string;
  readonly headOid: string;
  readonly remote: string;
  readonly remoteBranch: string;
  readonly upstream: string | null;
  readonly setUpstream: boolean;
  readonly ahead: number;
  readonly commits: readonly GitPushCommitSummary[];
  readonly expiresAt: number;
  readonly warnings: readonly string[];
}

export interface GitPushResult {
  readonly ok: true;
  readonly remote: string;
  readonly branch: string;
  readonly remoteBranch: string;
  readonly headOid: string;
  readonly setUpstream: boolean;
  readonly pushedCount: number;
  readonly revision: string;
  readonly warnings: readonly string[];
  readonly status: GitStatusResponse;
}

export type GitOperationStatus = 'running' | 'succeeded' | 'failed' | 'unknown';

export interface GitOperationRecord {
  readonly requestId: string;
  readonly op: 'stage' | 'unstage' | 'commit' | 'push';
  readonly workspaceId: string;
  readonly view: string;
  readonly sessionId: string;
  readonly paramsDigest: string;
  status: GitOperationStatus;
  result?: unknown;
  error?: string;
  code?: string;
  readonly startedAt: number;
  finishedAt?: number;
}

export interface GitChangedEvent {
  readonly type: 'git_changed';
  readonly workspaceId?: string;
  readonly repoId: string;
  readonly revision: string;
  readonly reason: string;
  readonly busy: boolean;
  readonly availability: GitStatusSnapshot['availability'];
}

interface FileTokenRecord {
  readonly token: string;
  readonly workspaceId: string;
  readonly repoId: string;
  readonly repoRoot: string;
  readonly view: string;
  readonly sessionId: string;
  readonly epoch: number;
  readonly fileId: string;
  readonly path: string;
  readonly oldPath?: string;
  readonly layer: GitLayer;
  readonly headOid: string | null;
  readonly indexHash?: string;
  readonly contentFingerprint: string;
  readonly issuedAt: number;
  consumed: boolean;
}

interface CommitPlanRecord {
  readonly planId: string;
  readonly workspaceId: string;
  readonly repoId: string;
  readonly repoRoot: string;
  readonly view: string;
  readonly sessionId: string;
  readonly epoch: number;
  readonly branch: string;
  readonly headOid: string;
  readonly treeOid: string;
  readonly files: readonly GitFileEntry[];
  readonly warnings: readonly string[];
  readonly createdAt: number;
  readonly expiresAt: number;
  consumed: boolean;
}

interface PushPlanRecord {
  readonly targetFingerprint: string;
  readonly targetOid: string | null;
  readonly planId: string;
  readonly workspaceId: string;
  readonly repoId: string;
  readonly repoRoot: string;
  readonly view: string;
  readonly sessionId: string;
  readonly epoch: number;
  readonly branch: string;
  readonly headOid: string;
  readonly remote: string;
  readonly remoteBranch: string;
  readonly upstream: string | null;
  readonly setUpstream: boolean;
  readonly ahead: number;
  readonly commits: readonly GitPushCommitSummary[];
  readonly warnings: readonly string[];
  readonly createdAt: number;
  readonly expiresAt: number;
  consumed: boolean;
}

const TOKEN_TTL_MS = 10 * 60_000;
const PLAN_TTL_MS = 5 * 60_000;
const PUSH_TIMEOUT_MS = 120_000;
const STAGE_BATCH_CHAR_BUDGET = 8_000;
const STAGE_BATCH_MAX_PATHS = 100;
const STATUS_CACHE_MS = 1_500;
const POLL_INTERVAL_MS = 4_000;
const MAX_TOKENS = 500;
const MAX_PLANS = 100;
const MAX_OPERATIONS = 500;

function digestParams(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export interface GitServiceOptions {
  readonly workspaceId?: string;
  readonly cwd: string;
  readonly driver?: GitDriver;
  readonly isAgentBusy: () => boolean;
  readonly acquireExclusive?: (op: string) => { readonly ok: true; readonly release: () => void } | { readonly ok: false; readonly reason: string };
  readonly getPermissionMode: () => PermissionMode;
  readonly isRemote: () => boolean;
  readonly onChanged?: (event: GitChangedEvent) => void;
  readonly pollIntervalMs?: number;
}

export class GitService {
  private readonly workspaceId: string;
  private readonly cwd: string;
  private readonly driver: GitDriver;
  private readonly isAgentBusy: () => boolean;
  private readonly acquireExclusive?: (op: string) => { readonly ok: true; readonly release: () => void } | { readonly ok: false; readonly reason: string };
  private readonly getPermissionMode: () => PermissionMode;
  private readonly isRemote: () => boolean;
  private readonly onChanged?: (event: GitChangedEvent) => void;
  private readonly pollIntervalMs: number;

  private cachedStatus: GitStatusSnapshot | null = null;
  private inFlightStatus: Promise<GitStatusSnapshot> | null = null;
  private lastEmittedKey = '';
  private pollTimer: NodeJS.Timeout | undefined;
  private hasStatusConsumer = false;
  private readonly reader: RemoteReader;
  private disposed = false;

  private activeWriteOp: { readonly op: string; readonly startedAt: number } | null = null;
  private readonly tokens = new Map<string, FileTokenRecord>();
  private readonly plans = new Map<string, CommitPlanRecord>();
  private readonly pushPlans = new Map<string, PushPlanRecord>();
  private readonly operations = new Map<string, GitOperationRecord>();

  constructor(options: GitServiceOptions) {
    this.workspaceId = options.workspaceId ?? 'default';
    this.cwd = options.cwd;
    this.driver = options.driver ?? new GitDriver();
    this.reader = new RemoteReader(this.driver);
    this.isAgentBusy = options.isAgentBusy;
    this.acquireExclusive = options.acquireExclusive;
    this.getPermissionMode = options.getPermissionMode;
    this.isRemote = options.isRemote;
    this.onChanged = options.onChanged;
    this.pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  }

  get isWriteBusy(): boolean {
    return this.activeWriteOp !== null;
  }

  setPollingActive(active: boolean): void {
    if (this.disposed) return;
    if (active && !this.pollTimer) {
      this.pollTimer = setInterval(() => {
        if (this.disposed || this.activeWriteOp) return;
        void this.refreshAndNotify('poll');
      }, this.pollIntervalMs);
      this.pollTimer.unref();
    } else if (!active && this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  invalidate(reason: string): void {
    if (this.disposed) return;
    this.cachedStatus = null;
    if (this.hasStatusConsumer || this.pollTimer) {
      void this.refreshAndNotify(reason);
    }
  }

  private async refreshAndNotify(reason: string): Promise<void> {
    try {
      const raw = await this.fetchRawStatus(true);
      const status = this.decorateStatus(raw);
      this.emitIfChanged(status, reason);
    } catch {
      // Non-fatal background refresh failure
    }
  }

  private emitIfChanged(status: GitStatusResponse, reason: string): void {
    const nextKey = `${status.repoId}|${status.revision}|${status.availability}|${status.busy}`;
    if (nextKey !== this.lastEmittedKey) {
      this.lastEmittedKey = nextKey;
      this.onChanged?.({
        type: 'git_changed',
        workspaceId: this.workspaceId,
        repoId: status.repoId,
        revision: status.revision,
        reason,
        busy: status.busy,
        availability: status.availability,
      });
    }
  }

  private computePermissions(snapshot: GitStatusSnapshot): GitPermissionsView {
    if (snapshot.availability !== 'ready') {
      return { canRead: false, canWrite: false, writeDisabledReason: snapshot.reason || '当前目录不可执行 Git 操作' };
    }
    if (this.isRemote()) {
      return { canRead: true, canWrite: false, writeDisabledReason: '非本机监听模式下已关闭 Git 写入操作' };
    }
    if (this.getPermissionMode() !== 'full') {
      return {
        canRead: true,
        canWrite: false,
        writeDisabledReason: '当前权限不是「全自动 (FULL AUTO)」，仅开放只读审查与引用',
      };
    }
    if (snapshot.unborn) {
      return {
        canRead: true,
        canWrite: false,
        writeDisabledReason: '当前仓库尚无首次提交 (unborn HEAD)，首版仅支持只读审查，请在终端完成首次提交',
      };
    }
    if (snapshot.detached) {
      return {
        canRead: true,
        canWrite: false,
        writeDisabledReason: '当前处于游离 HEAD 状态，首版仅支持只读审查，请先切回本地分支',
      };
    }
    if (snapshot.operation) {
      return {
        canRead: true,
        canWrite: false,
        writeDisabledReason: `仓库正处于 ${snapshot.operation} 过程中，请先在外部处理完成并刷新`,
      };
    }
    if (snapshot.counts.conflicted > 0) {
      return {
        canRead: true,
        canWrite: false,
        writeDisabledReason: '存在未解决的合并冲突，请先在外部解决冲突后刷新',
      };
    }
    if (snapshot.truncated) {
      return {
        canRead: true,
        canWrite: false,
        writeDisabledReason: '变更条目超出 2,000 项安全上限，禁止通过页面写入',
      };
    }
    if (this.activeWriteOp) {
      return {
        canRead: true,
        canWrite: false,
        writeDisabledReason: '另一项 Git 写入操作正在进行中，请稍候',
      };
    }
    if (this.isAgentBusy()) {
      return {
        canRead: true,
        canWrite: false,
        writeDisabledReason: '仍有讨论室任务正在执行或等待写入，完成后再操作 Git',
      };
    }
    return { canRead: true, canWrite: true };
  }

  private decorateStatus(snapshot: GitStatusSnapshot): GitStatusResponse {
    const permissions = this.computePermissions(snapshot);
    return {
      ...snapshot,
      remoteEnabled: !this.isRemote(),
      permissions,
      busy: this.activeWriteOp !== null,
      ...(this.activeWriteOp ? { activeOperation: this.activeWriteOp.op } : {}),
    };
  }

  private async fetchRawStatus(force: boolean): Promise<GitStatusSnapshot> {
    if (!force && this.cachedStatus && Date.now() - this.cachedStatus.fetchedAt < STATUS_CACHE_MS) {
      return this.cachedStatus;
    }
    if (!force && this.inFlightStatus) {
      return this.inFlightStatus;
    }
    const promise = readRepositoryStatus(this.driver, this.cwd)
      .then((snap) => {
        this.cachedStatus = snap;
        return snap;
      })
      .finally(() => {
        if (this.inFlightStatus === promise) {
          this.inFlightStatus = null;
        }
      });
    this.inFlightStatus = promise;
    return promise;
  }

  async getStatus(force = false): Promise<GitStatusResponse> {
    this.hasStatusConsumer = true;
    const raw = await this.fetchRawStatus(force);
    const response = this.decorateStatus(raw);
    this.lastEmittedKey = `${response.repoId}|${response.revision}|${response.availability}|${response.busy}`;
    return response;
  }

  private assertCanMutateEnvironment(): void {
    if (this.isRemote()) {
      throw new GitServiceError(403, 'REMOTE_WRITE_DISABLED', '非本机监听模式下已关闭 Git 写入操作。');
    }
    if (this.getPermissionMode() !== 'full') {
      throw new GitServiceError(403, 'PERMISSION_DENIED', 'Git 暂存与提交需要「全自动 (FULL AUTO)」权限。');
    }
  }

  private acquireWriteLockSync(op: string): (opts?: { refresh?: boolean; silent?: boolean }) => void {
    if (this.disposed) {
      throw new GitServiceError(409, 'SERVICE_DISPOSED', 'Git 服务正在关闭。');
    }
    if (this.activeWriteOp) {
      throw new GitServiceError(409, 'GIT_BUSY', '另一项 Git 写入操作正在进行中，请稍后重试。');
    }
    if (this.isAgentBusy()) {
      throw new GitServiceError(409, 'WORKSPACE_BUSY', '当前仍有讨论室在运行或等待写入，请等待完成后再操作 Git。');
    }
    const exclusive = this.acquireExclusive ? this.acquireExclusive(op) : null;
    if (exclusive && !exclusive.ok) {
      throw new GitServiceError(409, 'WORKSPACE_BUSY', exclusive.reason);
    }
    this.activeWriteOp = { op, startedAt: Date.now() };
    this.emitBusyChange(`lock:${op}`);
    return (opts) => {
      if (this.activeWriteOp?.op === op) {
        this.activeWriteOp = null;
        exclusive?.release();
        if (opts?.silent) return;
        if (opts?.refresh !== false) {
          this.invalidate(`unlock:${op}`);
        } else {
          this.emitBusyChange(`unlock:${op}`);
        }
      }
    };
  }

  private emitBusyChange(reason: string): void {
    if (!this.cachedStatus) return;
    const busy = this.activeWriteOp !== null;
    const nextKey = `${this.cachedStatus.repoId}|${this.cachedStatus.revision}|${this.cachedStatus.availability}|${busy}`;
    if (nextKey !== this.lastEmittedKey) {
      this.lastEmittedKey = nextKey;
      this.onChanged?.({
        type: 'git_changed',
        workspaceId: this.workspaceId,
        repoId: this.cachedStatus.repoId,
        revision: this.cachedStatus.revision,
        reason,
        busy,
        availability: this.cachedStatus.availability,
      });
    }
  }

  private assertWritableStatus(status: GitStatusSnapshot): void {
    if (status.availability !== 'ready' || !status.repoRoot) {
      throw new GitServiceError(409, 'REPO_UNAVAILABLE', status.reason || '当前目录不是可操作的 Git 仓库。');
    }
    if (status.unborn) {
      throw new GitServiceError(409, 'UNBORN_HEAD', '当前仓库尚无首次提交，首版仅支持只读审查。');
    }
    if (status.detached) {
      throw new GitServiceError(409, 'DETACHED_HEAD', '当前处于游离 HEAD 状态，首版仅支持只读审查。');
    }
    if (status.operation) {
      throw new GitServiceError(409, 'OPERATION_IN_PROGRESS', `仓库正在进行 ${status.operation}，请先在外部完成后刷新。`);
    }
    if (status.counts.conflicted > 0) {
      throw new GitServiceError(409, 'MERGE_CONFLICT', '存在未解决的合并冲突，请先在编辑器解决后刷新。');
    }
    if (status.truncated) {
      throw new GitServiceError(413, 'STATUS_TRUNCATED', '工作区变更超过 2,000 项安全上限，已拒绝写入。');
    }
  }

  private storeToken(record: FileTokenRecord): void {
    const now = Date.now();
    for (const [k, v] of this.tokens) {
      if (v.consumed || now - v.issuedAt > TOKEN_TTL_MS) this.tokens.delete(k);
    }
    while (this.tokens.size >= MAX_TOKENS) {
      this.tokens.delete(this.tokens.keys().next().value!);
    }
    this.tokens.set(record.token, record);
  }

  private storePlan(record: CommitPlanRecord): void {
    const now = Date.now();
    for (const [k, v] of this.plans) {
      if (v.consumed || now > v.expiresAt) this.plans.delete(k);
    }
    while (this.plans.size >= MAX_PLANS) {
      this.plans.delete(this.plans.keys().next().value!);
    }
    this.plans.set(record.planId, record);
  }

  private storePushPlan(record: PushPlanRecord): void {
    const now = Date.now();
    for (const [k, v] of this.pushPlans) {
      if (v.consumed || now > v.expiresAt) this.pushPlans.delete(k);
    }
    while (this.pushPlans.size >= MAX_PLANS) {
      this.pushPlans.delete(this.pushPlans.keys().next().value!);
    }
    this.pushPlans.set(record.planId, record);
  }

  private recordOperation(record: GitOperationRecord): void {
    while (this.operations.size >= MAX_OPERATIONS) {
      this.operations.delete(this.operations.keys().next().value!);
    }
    this.operations.set(this.opKey(record.view, record.sessionId, record.requestId), record);
  }

  private opKey(view: string, sessionId: string, requestId: string): string {
    return `${view}\0${sessionId}\0${requestId}`;
  }

  getOperation(requestId: string, view: string, sessionId: string): GitOperationRecord | null {
    const rec = this.operations.get(this.opKey(view, sessionId, requestId));
    if (!rec) return null;
    if (rec.workspaceId !== this.workspaceId || rec.view !== view || rec.sessionId !== sessionId) return null;
    return rec;
  }

  async getDiff(params: {
    readonly fileId: string;
    readonly layer: GitLayer;
    readonly revision: string;
    readonly planId?: string;
    readonly view: string;
    readonly sessionId: string;
    readonly epoch?: number;
  }): Promise<GitDiffResponse> {
    const epoch = params.epoch ?? 0;
    if (params.planId) {
      const plan = this.plans.get(params.planId);
      if (!plan) {
        throw new GitServiceError(404, 'PLAN_NOT_FOUND', '提交预览计划不存在或已失效，请重新核对。');
      }
      if (plan.workspaceId !== this.workspaceId || plan.view !== params.view || plan.sessionId !== params.sessionId) {
        throw new GitServiceError(403, 'SCOPE_MISMATCH', '提交预览计划不属于当前工作区、标签页或会话。');
      }
      if (plan.epoch !== epoch) {
        throw new GitServiceError(409, 'VIEW_CHANGED', '工作区或讨论室已切换，旧的提交预览计划已失效，请重新核对。');
      }
      if (Date.now() > plan.expiresAt || plan.consumed) {
        throw new GitServiceError(409, 'PLAN_EXPIRED', '提交预览计划已过期或已执行，请重新核对。');
      }
      if (params.layer !== 'staged') {
        throw new GitServiceError(400, 'INVALID_LAYER', '提交核对窗口只能查看已暂存区差异。');
      }
      const entry = plan.files.find((f) => f.fileId === params.fileId);
      if (!entry) {
        throw new GitServiceError(404, 'FILE_NOT_IN_PLAN', '该文件不在当前提交预览清单中。');
      }
      const diff = await readEntryDiff(this.driver, plan.repoRoot, entry);
      return diff;
    }

    const status = await this.getStatus(false);
    if (status.availability !== 'ready' || !status.repoRoot) {
      throw new GitServiceError(409, 'REPO_UNAVAILABLE', status.reason || '当前目录不可读取 Git 差异。');
    }
    if (status.revision !== params.revision) {
      throw new GitServiceError(409, 'STALE_STATUS', '仓库状态已变化，请刷新后再查看差异。');
    }

    const entry = status.files.find((f) => f.fileId === params.fileId && f.layer === params.layer);
    if (!entry) {
      throw new GitServiceError(404, 'FILE_NOT_FOUND', '目标文件变更已不存在，请刷新仓库状态。');
    }

    const diff = await readEntryDiff(this.driver, status.repoRoot, entry);
    const canIssueToken =
      status.permissions.canWrite &&
      !diff.protected &&
      !diff.binary &&
      !diff.truncated &&
      !entry.unsafePath &&
      !entry.isSubmodule &&
      !entry.isSymlink &&
      !entry.conflicted &&
      !diff.reason;

    if (!canIssueToken) {
      return diff;
    }

    const token = randomUUID();
    this.storeToken({
      token,
      workspaceId: this.workspaceId,
      repoId: status.repoId,
      repoRoot: status.repoRoot,
      view: params.view,
      sessionId: params.sessionId,
      epoch,
      fileId: entry.fileId,
      path: entry.path,
      ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
      layer: entry.layer,
      headOid: status.headOid,
      indexHash: entry.indexHash,
      contentFingerprint: diff.contentFingerprint,
      issuedAt: Date.now(),
      consumed: false,
    });

    return { ...diff, fileToken: token };
  }

  async mutateStage(params: {
    readonly action: 'stage' | 'unstage';
    readonly fileToken: string;
    readonly requestId: string;
    readonly view: string;
    readonly sessionId: string;
    readonly epoch?: number;
  }): Promise<GitStageResult> {
    const epoch = params.epoch ?? 0;
    if (!params.view || !params.sessionId) {
      throw new GitServiceError(400, 'MISSING_SCOPE', '缺少视图或会话上下文标识。');
    }
    if (!params.fileToken || !params.requestId) {
      throw new GitServiceError(400, 'INVALID_PARAMS', '缺少操作凭据或请求编号。');
    }

    const digest = digestParams({ action: params.action, fileToken: params.fileToken });
    const existingOp = this.getOperation(params.requestId, params.view, params.sessionId);
    if (existingOp) {
      if (existingOp.paramsDigest !== digest) {
        throw new GitServiceError(409, 'REQUEST_ID_CONFLICT', '同一请求编号不能用于不同的暂存操作。');
      }
      if (existingOp.status === 'succeeded' && existingOp.result) {
        return existingOp.result as GitStageResult;
      }
      if (existingOp.status === 'running') {
        throw new GitServiceError(409, 'OPERATION_RUNNING', '该请求仍在处理中，请稍候查询结果。');
      }
      throw new GitServiceError(409, existingOp.code || 'OPERATION_FAILED', existingOp.error || '该请求先前已失败。');
    }

    this.assertCanMutateEnvironment();

    const tokenRec = this.tokens.get(params.fileToken);
    if (!tokenRec) {
      throw new GitServiceError(409, 'TOKEN_INVALID', '文件操作凭据无效或已过期，请重新打开差异预览。');
    }
    if (tokenRec.workspaceId !== this.workspaceId || tokenRec.view !== params.view || tokenRec.sessionId !== params.sessionId) {
      throw new GitServiceError(403, 'SCOPE_MISMATCH', '文件操作凭据与当前工作区、标签页或会话不匹配。');
    }
    if (tokenRec.epoch !== epoch) {
      throw new GitServiceError(409, 'VIEW_CHANGED', '工作区或讨论室已切换，旧的文件操作凭据已失效，请重新打开差异。');
    }
    if (tokenRec.consumed || Date.now() - tokenRec.issuedAt > TOKEN_TTL_MS) {
      throw new GitServiceError(409, 'TOKEN_EXPIRED', '文件操作凭据已使用或过期，请重新打开差异预览。');
    }
    const expectedLayer: GitLayer = params.action === 'stage' ? 'unstaged' : 'staged';
    if (tokenRec.layer !== expectedLayer) {
      throw new GitServiceError(400, 'LAYER_MISMATCH', `操作凭据层级 (${tokenRec.layer}) 与请求 (${params.action}) 不符。`);
    }

    const release = this.acquireWriteLockSync(params.action);
    const opRecord: GitOperationRecord = {
      requestId: params.requestId,
      op: params.action,
      workspaceId: this.workspaceId,
      view: params.view,
      sessionId: params.sessionId,
      paramsDigest: digest,
      status: 'running',
      startedAt: Date.now(),
    };
    this.recordOperation(opRecord);

    try {
      const fresh = await readRepositoryStatus(this.driver, this.cwd);
      this.cachedStatus = fresh;
      this.assertWritableStatus(fresh);
      if (fresh.repoId !== tokenRec.repoId || !fresh.repoRoot) {
        throw new GitServiceError(409, 'REPO_CHANGED', '工作区仓库已变化，请刷新后再试。');
      }

      const entry = fresh.files.find(
        (f) => f.fileId === tokenRec.fileId && f.layer === tokenRec.layer && f.path === tokenRec.path,
      );
      if (!entry) {
        throw new GitServiceError(409, 'CONTENT_CHANGED', '该文件状态已发生变化，请刷新并重新审查差异。');
      }
      if (entry.protected) {
        throw new GitServiceError(403, 'PROTECTED_PATH', '受保护路径或凭据文件禁止操作。');
      }
      if (fresh.headOid !== tokenRec.headOid || entry.indexHash !== tokenRec.indexHash) {
        throw new GitServiceError(409, 'CONTENT_CHANGED', '索引或 HEAD 已发生变化，请重新核对差异后再操作。');
      }

      const freshDiff = await readEntryDiff(this.driver, fresh.repoRoot, entry);
      if (freshDiff.contentFingerprint !== tokenRec.contentFingerprint) {
        throw new GitServiceError(409, 'CONTENT_CHANGED', '文件内容在预览后已发生修改，请重新查看差异后再操作。');
      }
      if (freshDiff.binary || freshDiff.truncated || freshDiff.protected || entry.unsafePath || entry.isSubmodule || entry.isSymlink) {
        throw new GitServiceError(403, 'UNSAFE_FILE', freshDiff.reason || '该文件当前不可安全写入。');
      }

      const targetPaths = entry.oldPath ? [entry.oldPath, entry.path] : [entry.path];
      const gitArgs =
        params.action === 'stage'
          ? ['--literal-pathspecs', 'add', ...(entry.kind === 'deleted' || entry.oldPath ? ['-A'] : []), '--', ...targetPaths]
          : ['--literal-pathspecs', 'restore', '--staged', '--', ...targetPaths];

      const execRes = await this.driver.run({
        cwd: fresh.repoRoot,
        args: gitArgs,
        isWrite: true,
      });

      if (execRes.timedOut || execRes.aborted) {
        opRecord.status = 'unknown';
        opRecord.finishedAt = Date.now();
        opRecord.code = 'OPERATION_UNKNOWN';
        opRecord.error = execRes.timedOut ? 'Git 操作超时，结果未明，请刷新并核对仓库状态。' : 'Git 操作被中断，结果未明。';
        throw new GitServiceError(504, 'OPERATION_UNKNOWN', opRecord.error, { outcome: 'unknown' });
      }

      if (execRes.exitCode !== 0) {
        opRecord.status = 'failed';
        opRecord.finishedAt = Date.now();
        opRecord.code = 'GIT_STAGE_FAILED';
        opRecord.error = execRes.stderr || '更新 Git 暂存区失败';
        throw new GitServiceError(409, 'GIT_STAGE_FAILED', opRecord.error);
      }

      tokenRec.consumed = true;
      const nextRaw = await this.fetchRawStatus(true);
      release({ refresh: false, silent: true });
      const nextStatus = this.decorateStatus(nextRaw);
      this.emitIfChanged(nextStatus, params.action);
      const result: GitStageResult = {
        ok: true,
        action: params.action,
        path: entry.path,
        revision: nextStatus.revision,
        status: nextStatus,
      };
      opRecord.status = 'succeeded';
      opRecord.finishedAt = Date.now();
      opRecord.result = result;
      return result;
    } catch (err) {
      if (opRecord.status === 'running') {
        opRecord.status = 'failed';
        opRecord.finishedAt = Date.now();
        opRecord.code = err instanceof GitServiceError ? err.code : 'GIT_STAGE_FAILED';
        opRecord.error = err instanceof Error ? err.message : String(err);
      }
      throw err;
    } finally {
      release();
    }
  }

  private chunkPaths(paths: readonly string[]): string[][] {
    const chunks: string[][] = [];
    let current: string[] = [];
    let charCount = 0;
    for (const p of paths) {
      if (
        current.length > 0 &&
        (current.length >= STAGE_BATCH_MAX_PATHS || charCount + p.length + 2 > STAGE_BATCH_CHAR_BUDGET)
      ) {
        chunks.push(current);
        current = [];
        charCount = 0;
      }
      current.push(p);
      charCount += p.length + 2;
    }
    if (current.length > 0) chunks.push(current);
    return chunks;
  }

  async mutateStageBatch(params: {
    readonly action: 'stage' | 'unstage';
    readonly fileIds?: readonly string[];
    readonly all?: boolean;
    readonly revision: string;
    readonly requestId: string;
    readonly view: string;
    readonly sessionId: string;
  }): Promise<GitStageBatchResult> {
    if (!params.view || !params.sessionId) {
      throw new GitServiceError(400, 'MISSING_SCOPE', '缺少视图或会话上下文标识。');
    }
    if (!params.requestId || !params.revision) {
      throw new GitServiceError(400, 'INVALID_PARAMS', '缺少当前状态 revision 或请求编号。');
    }
    const requestedIds = Array.isArray(params.fileIds)
      ? [...new Set(params.fileIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))]
      : [];
    const useAll = Boolean(params.all);
    if (!useAll && requestedIds.length === 0) {
      throw new GitServiceError(400, 'INVALID_PARAMS', '请指定要操作的文件列表或选择全部操作。');
    }

    const digest = digestParams({
      action: params.action,
      all: useAll,
      fileIds: requestedIds,
      revision: params.revision,
    });
    const existingOp = this.getOperation(params.requestId, params.view, params.sessionId);
    if (existingOp) {
      if (existingOp.paramsDigest !== digest) {
        throw new GitServiceError(409, 'REQUEST_ID_CONFLICT', '同一请求编号不能用于不同的批量暂存操作。');
      }
      if (existingOp.status === 'succeeded' && existingOp.result) {
        return existingOp.result as GitStageBatchResult;
      }
      if (existingOp.status === 'running') {
        throw new GitServiceError(409, 'OPERATION_RUNNING', '该请求仍在处理中，请稍候查询结果。');
      }
      throw new GitServiceError(409, existingOp.code || 'OPERATION_FAILED', existingOp.error || '该请求先前已失败。');
    }

    this.assertCanMutateEnvironment();

    const release = this.acquireWriteLockSync(params.action);
    const opRecord: GitOperationRecord = {
      requestId: params.requestId,
      op: params.action,
      workspaceId: this.workspaceId,
      view: params.view,
      sessionId: params.sessionId,
      paramsDigest: digest,
      status: 'running',
      startedAt: Date.now(),
    };
    this.recordOperation(opRecord);

    try {
      const fresh = await readRepositoryStatus(this.driver, this.cwd);
      this.cachedStatus = fresh;
      this.assertWritableStatus(fresh);
      if (!fresh.repoRoot) {
        throw new GitServiceError(409, 'REPO_UNAVAILABLE', '当前目录不是可操作的 Git 仓库。');
      }
      if (fresh.revision !== params.revision) {
        throw new GitServiceError(409, 'STALE_STATUS', '仓库状态已变化，请刷新后再试。');
      }

      const targetLayer: GitLayer = params.action === 'stage' ? 'unstaged' : 'staged';
      const layerEntries = fresh.files.filter((f) => f.layer === targetLayer);
      const eligible: GitFileEntry[] = [];
      const skippedPaths: string[] = [];

      if (useAll) {
        for (const entry of layerEntries) {
          if (entry.protected || entry.unsafePath || entry.isSubmodule || entry.isSymlink || entry.conflicted) {
            skippedPaths.push(entry.path);
          } else {
            eligible.push(entry);
          }
        }
        if (eligible.length === 0) {
          const msg =
            skippedPaths.length > 0
              ? `没有可安全${params.action === 'stage' ? '暂存' : '取消暂存'}的文件（已跳过 ${skippedPaths.length} 个受保护或受限路径）。`
              : params.action === 'stage'
                ? '当前没有可暂存的改动。'
                : '当前暂存区为空。';
          throw new GitServiceError(409, 'NO_ELIGIBLE_FILES', msg);
        }
      } else {
        const byId = new Map(layerEntries.map((e) => [e.fileId, e]));
        for (const id of requestedIds) {
          const entry = byId.get(id);
          if (!entry) {
            throw new GitServiceError(409, 'CONTENT_CHANGED', '目标文件状态已变化，请刷新后重试。');
          }
          if (entry.protected) {
            throw new GitServiceError(403, 'PROTECTED_PATH', `受保护路径「${entry.path}」禁止通过页面暂存或提交。`);
          }
          if (entry.unsafePath || entry.isSubmodule || entry.isSymlink || entry.conflicted) {
            throw new GitServiceError(403, 'UNSAFE_FILE', `文件「${entry.path}」包含受限类型或冲突，禁止通过页面操作。`);
          }
          eligible.push(entry);
        }
      }

      const pathSet = new Set<string>();
      for (const entry of eligible) {
        if (entry.oldPath) pathSet.add(entry.oldPath);
        pathSet.add(entry.path);
      }
      const chunks = this.chunkPaths([...pathSet]);

      for (const chunk of chunks) {
        const gitArgs =
          params.action === 'stage'
            ? ['--literal-pathspecs', 'add', '-A', '--', ...chunk]
            : ['--literal-pathspecs', 'restore', '--staged', '--', ...chunk];
        const execRes = await this.driver.run({
          cwd: fresh.repoRoot,
          args: gitArgs,
          isWrite: true,
        });
        if (execRes.timedOut || execRes.aborted) {
          opRecord.status = 'unknown';
          opRecord.finishedAt = Date.now();
          opRecord.code = 'OPERATION_UNKNOWN';
          opRecord.error = execRes.timedOut ? 'Git 操作超时，结果未明，请刷新并核对仓库状态。' : 'Git 操作被中断，结果未明。';
          throw new GitServiceError(504, 'OPERATION_UNKNOWN', opRecord.error, { outcome: 'unknown' });
        }
        if (execRes.exitCode !== 0) {
          opRecord.status = 'failed';
          opRecord.finishedAt = Date.now();
          opRecord.code = 'GIT_STAGE_FAILED';
          opRecord.error = execRes.stderr || '更新 Git 暂存区失败';
          throw new GitServiceError(409, 'GIT_STAGE_FAILED', opRecord.error);
        }
      }

      const nextRaw = await this.fetchRawStatus(true);
      release({ refresh: false, silent: true });
      const nextStatus = this.decorateStatus(nextRaw);
      this.emitIfChanged(nextStatus, params.action);
      const result: GitStageBatchResult = {
        ok: true,
        action: params.action,
        affectedCount: eligible.length,
        skippedPaths,
        revision: nextStatus.revision,
        status: nextStatus,
      };
      opRecord.status = 'succeeded';
      opRecord.finishedAt = Date.now();
      opRecord.result = result;
      return result;
    } catch (err) {
      if (opRecord.status === 'running') {
        opRecord.status = 'failed';
        opRecord.finishedAt = Date.now();
        opRecord.code = err instanceof GitServiceError ? err.code : 'GIT_STAGE_FAILED';
        opRecord.error = err instanceof Error ? err.message : String(err);
      }
      throw err;
    } finally {
      release();
    }
  }

  async prepareCommit(params: {
    readonly revision: string;
    readonly view: string;
    readonly sessionId: string;
    readonly epoch?: number;
  }): Promise<GitCommitPlanResponse> {
    const epoch = params.epoch ?? 0;
    if (!params.view || !params.sessionId) {
      throw new GitServiceError(400, 'MISSING_SCOPE', '缺少视图或会话上下文标识。');
    }
    this.assertCanMutateEnvironment();

    const release = this.acquireWriteLockSync('prepare-commit');
    try {
      const fresh = await readRepositoryStatus(this.driver, this.cwd);
      this.cachedStatus = fresh;
      this.assertWritableStatus(fresh);
      if (fresh.revision !== params.revision) {
        throw new GitServiceError(409, 'STALE_STATUS', '仓库状态已更新，请先刷新列表后再核对提交。');
      }
      if (fresh.counts.protectedStaged > 0) {
        throw new GitServiceError(
          403,
          'PROTECTED_STAGED',
          `暂存区包含受保护文件（${fresh.protectedStagedPaths.join('、')}），请先在外部取消其暂存再提交。`,
        );
      }
      const stagedFiles = fresh.files.filter((f) => f.layer === 'staged');
      if (stagedFiles.length === 0) {
        throw new GitServiceError(409, 'NOTHING_STAGED', '当前暂存区为空，请先勾选并暂存需要提交的文件。');
      }
      const blockedItem = stagedFiles.find((f) => f.unsafePath || f.isSubmodule || f.isSymlink);
      if (blockedItem) {
        throw new GitServiceError(
          403,
          'UNSAFE_STAGED_ITEM',
          `暂存项「${blockedItem.path}」包含不支持的符号链接、子模块或异常路径，已阻止提交。`,
        );
      }
      if (!fresh.branch || !fresh.headOid || !fresh.repoRoot) {
        throw new GitServiceError(409, 'UNAVAILABLE_HEAD', '无法确认当前分支或 HEAD 提交。');
      }

      const [treeRes, headTimeRes] = await Promise.all([
        this.driver.run({
          cwd: fresh.repoRoot,
          args: ['write-tree'],
          isWrite: true,
        }),
        this.driver.run({
          cwd: fresh.repoRoot,
          args: ['show', '-s', '--format=%ct', 'HEAD'],
        }),
      ]);
      if (treeRes.timedOut || treeRes.exitCode !== 0) {
        throw new GitServiceError(
          treeRes.timedOut ? 504 : 409,
          'WRITE_TREE_FAILED',
          treeRes.stderr || '读取暂存区树指纹失败',
        );
      }
      const treeOid = treeRes.stdout.toString('utf-8').trim();
      if (!/^[0-9a-f]{40,64}$/i.test(treeOid)) {
        throw new GitServiceError(500, 'INVALID_TREE_OID', '暂存区树指纹格式异常。');
      }
      const headEpochSec = headTimeRes.exitCode === 0 ? Number(headTimeRes.stdout.toString('utf-8').trim()) : NaN;
      const headCommittedAtMs =
        Number.isFinite(headEpochSec) && headEpochSec > 0 ? Math.floor(headEpochSec * 1000) : undefined;

      const warnings: string[] = ['暂存区由所有讨论室共享，本次将提交当前全部已暂存文件。'];
      const unstagedCount = fresh.counts.unstaged + fresh.counts.untracked;
      if (unstagedCount > 0) {
        warnings.push(`工作区另有 ${unstagedCount} 项未暂存或未跟踪改动，不会进入本次提交。`);
      }
      if (fresh.branch === 'master' || fresh.branch === 'main') {
        warnings.push(`当前目标分支为默认分支「${fresh.branch}」，请确认提交内容无误。`);
      }

      const now = Date.now();
      const planId = randomUUID();
      const expiresAt = now + PLAN_TTL_MS;
      this.storePlan({
        planId,
        workspaceId: this.workspaceId,
        repoId: fresh.repoId,
        repoRoot: fresh.repoRoot,
        view: params.view,
        sessionId: params.sessionId,
        epoch,
        branch: fresh.branch,
        headOid: fresh.headOid,
        treeOid,
        files: stagedFiles,
        warnings,
        createdAt: now,
        expiresAt,
        consumed: false,
      });

      return {
        planId,
        repoId: fresh.repoId,
        branch: fresh.branch,
        headOid: fresh.headOid,
        ...(headCommittedAtMs !== undefined ? { headCommittedAtMs } : {}),
        treeOid,
        files: stagedFiles,
        unstagedCount,
        expiresAt,
        warnings,
      };
    } finally {
      release({ refresh: false });
    }
  }

  async refinementDiff(scope: { planId: string; view: string; sessionId: string; epoch: number }) {
    const plan = this.plans.get(scope.planId);
    if (!plan || plan.workspaceId !== this.workspaceId || plan.view !== scope.view ||
        plan.sessionId !== scope.sessionId || plan.epoch !== scope.epoch || plan.consumed ||
        Date.now() > plan.expiresAt) throw new GitServiceError(409, 'PLAN_EXPIRED', '请重新核对提交计划');
    if (plan.files.some(f => f.protected)) {
      throw new GitServiceError(403, 'PROTECTED_FILE', '包含受保护文件，已禁用 AI 精炼');
    }
    const check = async () => {
      const status = await this.getStatus(true);
      const staged = status.files.filter(f => f.layer === 'staged');
      const byPath = new Map(staged.map(f => [f.path, f]));
      if (!status.permissions.canWrite || status.repoId !== plan.repoId || status.branch !== plan.branch ||
          status.headOid !== plan.headOid || staged.length !== plan.files.length ||
          plan.files.some(f => byPath.get(f.path)?.indexHash !== f.indexHash || byPath.get(f.path)?.indexMode !== f.indexMode) ||
          plan.consumed || Date.now() > plan.expiresAt) {
        throw new GitServiceError(409, 'PLAN_CHANGED', '提交计划已变化，请重新核对');
      }
    };
    await check();
    const diff = await this.driver.run({ cwd: plan.repoRoot, maxOutputBytes: 24000,
      args: ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=2', plan.headOid, plan.treeOid, '--'] });
    if (diff.exitCode !== 0 || diff.truncated || !diff.stdout.length) {
      throw new GitServiceError(400, 'DIFF_UNAVAILABLE', '差异不可用或超过 24 KB，请使用本地摘要');
    }
    return { patch: diff.stdout.toString('utf8'), check };
  }

  async commit(params: {
    readonly planId: string;
    readonly message: string;
    readonly requestId: string;
    readonly view: string;
    readonly sessionId: string;
    readonly epoch?: number;
  }): Promise<GitCommitResult> {
    const epoch = params.epoch ?? 0;
    if (!params.view || !params.sessionId) {
      throw new GitServiceError(400, 'MISSING_SCOPE', '缺少视图或会话上下文标识。');
    }
    if (!params.planId || !params.requestId) {
      throw new GitServiceError(400, 'INVALID_PARAMS', '缺少提交计划编号或请求编号。');
    }
    const cleanMessage = typeof params.message === 'string' ? params.message.trim() : '';
    if (!cleanMessage) {
      throw new GitServiceError(400, 'EMPTY_COMMIT_MESSAGE', '请填写提交说明后再确认提交。');
    }

    const digest = digestParams({ planId: params.planId, message: cleanMessage });
    const existingOp = this.getOperation(params.requestId, params.view, params.sessionId);
    if (existingOp) {
      if (existingOp.paramsDigest !== digest) {
        throw new GitServiceError(409, 'REQUEST_ID_CONFLICT', '同一请求编号不能用于不同的提交内容。');
      }
      if (existingOp.status === 'succeeded' && existingOp.result) {
        return existingOp.result as GitCommitResult;
      }
      if (existingOp.status === 'running') {
        throw new GitServiceError(409, 'OPERATION_RUNNING', '该提交请求仍在执行中，请稍候查询结果。');
      }
      throw new GitServiceError(409, existingOp.code || 'COMMIT_FAILED', existingOp.error || '该提交请求先前已失败。');
    }

    this.assertCanMutateEnvironment();

    const plan = this.plans.get(params.planId);
    if (!plan) {
      throw new GitServiceError(409, 'PLAN_NOT_FOUND', '提交预览计划不存在，请重新核对暂存区。');
    }
    if (plan.workspaceId !== this.workspaceId || plan.view !== params.view || plan.sessionId !== params.sessionId) {
      throw new GitServiceError(403, 'SCOPE_MISMATCH', '提交预览计划不属于当前工作区、标签页或会话。');
    }
    if (plan.epoch !== epoch) {
      throw new GitServiceError(409, 'VIEW_CHANGED', '工作区或讨论室已切换，旧的提交核对计划已失效，请重新核对。');
    }
    if (plan.consumed) {
      throw new GitServiceError(409, 'PLAN_USED', '该提交计划已执行过，请勿重复提交。');
    }
    if (Date.now() > plan.expiresAt) {
      throw new GitServiceError(409, 'PLAN_EXPIRED', '提交预览计划已过期，请重新核对后再提交。');
    }

    const release = this.acquireWriteLockSync('commit');
    const opRecord: GitOperationRecord = {
      requestId: params.requestId,
      op: 'commit',
      workspaceId: this.workspaceId,
      view: params.view,
      sessionId: params.sessionId,
      paramsDigest: digest,
      status: 'running',
      startedAt: Date.now(),
    };
    this.recordOperation(opRecord);

    try {
      const fresh = await readRepositoryStatus(this.driver, this.cwd);
      this.cachedStatus = fresh;
      this.assertWritableStatus(fresh);

      if (fresh.repoId !== plan.repoId || !fresh.repoRoot) {
        plan.consumed = true;
        throw new GitServiceError(409, 'REPO_CHANGED', '仓库上下文已变化，提交已取消，请重新核对。');
      }
      if (fresh.counts.protectedStaged > 0) {
        plan.consumed = true;
        throw new GitServiceError(
          403,
          'PROTECTED_STAGED',
          `暂存区包含受保护文件（${fresh.protectedStagedPaths.join('、')}），已阻止提交。`,
        );
      }
      if (fresh.branch !== plan.branch || fresh.headOid !== plan.headOid) {
        plan.consumed = true;
        throw new GitServiceError(
          409,
          'STALE_PLAN',
          `分支或 HEAD 已由 ${plan.branch}@${plan.headOid.slice(0, 7)} 变为 ${fresh.branch ?? '?'}@${fresh.headOid?.slice(0, 7) ?? '?'}，提交已取消，请重新核对。`,
        );
      }

      const treeRes = await this.driver.run({
        cwd: fresh.repoRoot,
        args: ['write-tree'],
        isWrite: true,
      });
      if (treeRes.timedOut || treeRes.exitCode !== 0) {
        throw new GitServiceError(
          treeRes.timedOut ? 504 : 409,
          'WRITE_TREE_FAILED',
          treeRes.stderr || '提交前核对暂存区树失败',
        );
      }
      const currentTreeOid = treeRes.stdout.toString('utf-8').trim();
      if (currentTreeOid !== plan.treeOid) {
        plan.consumed = true;
        throw new GitServiceError(
          409,
          'STALE_PLAN',
          '暂存区内容在核对后已被修改，本次提交已取消，请重新核对文件清单。',
        );
      }

      // Notice: worktree changes outside the index do NOT change `currentTreeOid`, so commit proceeds with a note.
      const commitWarnings: string[] = [];
      const unstagedNow = fresh.counts.unstaged + fresh.counts.untracked;
      if (unstagedNow > 0) {
        commitWarnings.push(`工作区中未暂存的 ${unstagedNow} 项改动未包含在本次提交内。`);
      }

      const commitRes = await this.driver.run({
        cwd: fresh.repoRoot,
        args: ['commit', '-F', '-'],
        stdin: `${cleanMessage}\n`,
        isWrite: true,
      });

      if (commitRes.timedOut || commitRes.aborted) {
        plan.consumed = true;
        opRecord.status = 'unknown';
        opRecord.finishedAt = Date.now();
        opRecord.code = 'OPERATION_UNKNOWN';
        opRecord.error = commitRes.timedOut
          ? 'Git 提交超时，实际结果未明，请刷新并核对提交历史与工作区状态。'
          : 'Git 提交被中断，结果未明。';
        throw new GitServiceError(504, 'OPERATION_UNKNOWN', opRecord.error, { outcome: 'unknown' });
      }

      if (commitRes.exitCode !== 0) {
        plan.consumed = true;
        const rawErr = commitRes.stderr || commitRes.stdout.toString('utf-8').trim() || 'Git 提交失败';
        const lower = rawErr.toLowerCase();
        const isIdentityMissing =
          lower.includes('please tell me who you are') ||
          lower.includes('unable to auto-detect email') ||
          lower.includes('empty ident name');
        const code = isIdentityMissing ? 'IDENTITY_MISSING' : 'HOOK_OR_COMMIT_REJECTED';
        const message = isIdentityMissing
          ? '未配置 Git 提交身份 (user.name / user.email)，请先在终端配置后重试。'
          : `Git 提交被拒绝：${rawErr}`;
        opRecord.status = 'failed';
        opRecord.finishedAt = Date.now();
        opRecord.code = code;
        opRecord.error = message;
        throw new GitServiceError(422, code, message);
      }

      plan.consumed = true;

      // Verify actual HEAD, parent, and tree after commit (catches hooks/external races that alter the commit).
      const verifyRes = await this.driver.run({
        cwd: fresh.repoRoot,
        args: ['rev-parse', 'HEAD', 'HEAD^{tree}', 'HEAD^1'],
      });
      const verifyLines = verifyRes.stdout.toString('utf-8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const commitOid = verifyLines[0] ?? '';
      const actualTreeOid = verifyLines[1] ?? '';
      const actualParentOid = verifyLines[2] ?? '';

      let treeMismatch = false;
      if (!commitOid || actualTreeOid !== plan.treeOid || (actualParentOid && actualParentOid !== plan.headOid)) {
        treeMismatch = true;
        commitWarnings.push('仓库已变化，需核对实际提交内容与父提交。');
      }

      const nextRaw = await this.fetchRawStatus(true);
      release({ refresh: false, silent: true });
      const nextStatus = this.decorateStatus(nextRaw);
      this.emitIfChanged(nextStatus, 'commit');
      const result: GitCommitResult = {
        ok: true,
        commitOid,
        treeOid: actualTreeOid || plan.treeOid,
        branch: nextStatus.branch || plan.branch,
        revision: nextStatus.revision,
        warnings: commitWarnings,
        ...(treeMismatch ? { treeMismatch: true } : {}),
        status: nextStatus,
      };
      opRecord.status = 'succeeded';
      opRecord.finishedAt = Date.now();
      opRecord.result = result;
      return result;
    } catch (err) {
      if (opRecord.status === 'running') {
        opRecord.status = 'failed';
        opRecord.finishedAt = Date.now();
        opRecord.code = err instanceof GitServiceError ? err.code : 'COMMIT_FAILED';
        opRecord.error = err instanceof Error ? err.message : String(err);
      }
      throw err;
    } finally {
      release();
    }
  }

  async remoteStatus(force: boolean) {
    if (this.isRemote()) throw new GitServiceError(403, 'LOCAL_ONLY', '远端检查仅限本机服务。');
    return this.reader.refresh(await this.fetchRawStatus(false), force);
  }

  async incomingDiff(oid: string) {
    if (this.isRemote()) throw new GitServiceError(403, 'LOCAL_ONLY', '远端审查仅限本机服务。');
    return this.reader.diff(await this.fetchRawStatus(false), oid);
  }

  async pull(expected: Record<string, unknown>, checkRoom: () => void) {
    this.assertCanMutateEnvironment();
    const release = this.acquireWriteLockSync('pull');
    try {
      const verify = async () => {
        const status = await this.fetchRawStatus(true);
        checkRoom();
        this.assertCanMutateEnvironment();
        this.assertWritableStatus(status);
        if (!status.headOid || !status.branch || !status.upstream || status.headOid !== expected.headOid ||
            status.branch !== expected.branch || status.upstream !== expected.upstream || status.repoId !== expected.repoId) {
          throw new GitServiceError(409, 'STALE_REMOTE', '当前仓库或分支已改变，请刷新并重新核对。');
        }
        return status;
      };
      const fresh = await verify();
      const review = await this.reader.refresh(fresh, true);
      if (review.tip !== expected.tip || !review.behind) {
        throw new GitServiceError(409, 'STALE_REMOTE', '远端版本已变化，请刷新并重新核对。');
      }
      const block = pullBlock(fresh, review);
      if (block) throw new GitServiceError(409, 'PULL_BLOCKED', block);
      const {remote, branch} = trackingTarget(fresh);
      const target = await endpoint(this.driver, fresh, remote, branch, false);
      const ref = 'refs/remotes/' + fresh.upstream;
      checkRoom();
      this.assertCanMutateEnvironment();
      const fetched = await this.driver.run({
        cwd: this.cwd,
        extraEnv: target.netEnv,
        isWrite: true,
        timeoutMs: 60000,
        args: [...fetchFlags, remote, 'refs/heads/' + branch + ':' + ref],
      });
      if (fetched.exitCode !== 0 || fetched.timedOut || fetched.aborted) {
        throw classifyRemoteError(fetched, {
          label: target.label,
          code: 'FETCH_FAILED',
          status: 409,
        });
      }
      const tip = await this.driver.run({cwd:this.cwd, args:['rev-parse','--verify',ref]});
      if (tip.exitCode !== 0 || tip.stdout.toString().trim() !== review.tip) {
        throw new GitServiceError(409, 'STALE_REMOTE', '远端已更新，未合并，请重新核对。');
      }
      const reason = pullBlock(await verify(), review);
      if (reason) throw new GitServiceError(409, 'PULL_BLOCKED', reason);
      const merged = await this.driver.run({cwd:this.cwd, isWrite:true, timeoutMs:60000,
        args:['-c','submodule.recurse=false','merge','--ff-only','--no-edit','--no-autostash','--no-overwrite-ignore',review.tip]});
      if (merged.timedOut || merged.aborted) throw new GitServiceError(504, 'OPERATION_UNKNOWN', '拉取超时或中断，请检查分支状态。');
      if (merged.exitCode !== 0) throw new GitServiceError(409, 'PULL_BLOCKED', '无法安全快进，请在终端检查仓库状态。');
      const current = await this.fetchRawStatus(true);
      if (current.headOid !== review.tip) throw new GitServiceError(409, 'STALE_REMOTE', '分支状态已改变，请核对结果。');
      return {ok:true, headOid:current.headOid};
    } finally {
      release();
    }
  }

  private resolvePushTarget(status: GitStatusSnapshot, selected?: string) {
    const tracked = status.upstream ? trackingTarget(status) : null;
    const remote = selected || tracked?.remote || (status.remotes.includes('origin') ? 'origin' : status.remotes[0]);
    if (!remote) throw new GitServiceError(409, 'NO_REMOTE', '当前仓库未配置远端。');
    return { remote, remoteBranch: tracked?.remote === remote ? tracked.branch : status.branch!, setUpstream: !tracked };
  }

  private parseLogCommits(raw: string): GitPushCommitSummary[] {
    const commits: GitPushCommitSummary[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\x1f');
      if (parts.length < 5) continue;
      commits.push({
        oid: parts[0]!.trim(),
        shortOid: parts[1]!.trim(),
        subject: parts[2]!.trim(),
        author: parts[3]!.trim(),
        relativeDate: parts[4]!.trim(),
      });
    }
    return commits;
  }

  async preparePush(params: {
    readonly remote?: string;
    readonly revision: string;
    readonly view: string;
    readonly sessionId: string;
    readonly epoch?: number;
  }): Promise<GitPushPlanResponse> {
    const epoch = params.epoch ?? 0;
    if (!params.view || !params.sessionId) {
      throw new GitServiceError(400, 'MISSING_SCOPE', '缺少视图或会话上下文标识。');
    }
    this.assertCanMutateEnvironment();

    const release = this.acquireWriteLockSync('prepare-push');
    try {
      const fresh = await readRepositoryStatus(this.driver, this.cwd);
      this.cachedStatus = fresh;
      this.assertWritableStatus(fresh);
      if (!fresh.repoRoot || !fresh.branch || !fresh.headOid) {
        throw new GitServiceError(409, 'UNAVAILABLE_HEAD', '无法确认当前分支或 HEAD 提交。');
      }
      if (fresh.revision !== params.revision) {
        throw new GitServiceError(409, 'STALE_STATUS', '仓库状态已更新，请先刷新后再核对推送。');
      }
      const target = this.resolvePushTarget(fresh, params.remote);
      const dest = await remoteTip(this.driver, fresh, target.remote, target.remoteBranch, true);
      if (dest.oid === fresh.headOid) throw new GitServiceError(409, 'NOTHING_TO_PUSH', '目标分支已同步。');
      if (dest.oid) {
        const ancestor = await this.driver.run({cwd:fresh.repoRoot, args:['merge-base','--is-ancestor',dest.oid,fresh.headOid], extraEnv:network});
        if (ancestor.exitCode !== 0) throw new GitServiceError(409, 'PUSH_REJECTED', '目标分支有本地未包含的提交，请先同步。');
      }
      const range = dest.oid ? dest.oid+'..'+fresh.headOid : fresh.headOid;
      const logRes = await this.driver.run({
        cwd: fresh.repoRoot,
        args: ['log', '--format=%H%x1f%h%x1f%s%x1f%an%x1f%ar', '-n', '20', range],
      });
      if (logRes.exitCode !== 0) {
        throw new GitServiceError(409, 'LOG_FAILED', logRes.stderr || '读取待推送提交列表失败。');
      }
      const commits = this.parseLogCommits(logRes.stdout.toString('utf-8'));
      if (commits.length === 0) {
        throw new GitServiceError(409, 'NOTHING_TO_PUSH', '没有检测到可推送的新提交。');
      }

      const count = await this.driver.run({cwd:fresh.repoRoot, args:['rev-list','--count',range]});
      const ahead = Number(count.stdout.toString().trim());
      if (count.exitCode !== 0 || !ahead) throw new GitServiceError(409,'LOG_FAILED','无法确认待推送提交数。');
      const warnings: string[] = [];
      if (fresh.upstream && fresh.upstream !== target.remote+'/'+target.remoteBranch) {
        warnings.push('本次推送不会改变跟踪分支 '+fresh.upstream+'。');
      }
      if (target.setUpstream) {
        warnings.push(`当前分支尚未建立上游追踪，确认后将推送至 ${target.remote}/${target.remoteBranch} 并绑定追踪关系。`);
      }
      if (
        fresh.branch === 'master' ||
        fresh.branch === 'main' ||
        target.remoteBranch === 'master' ||
        target.remoteBranch === 'main'
      ) {
        warnings.push(`目标为默认分支「${target.remote}/${target.remoteBranch}」，请确认待推送提交无误。`);
      }
      if (new Set(localChanges(fresh).map(f=>f.path)).size > 0) {
        warnings.push(`工作区仍有 ${new Set(localChanges(fresh).map(f=>f.path)).size} 个未提交文件改动，不会随本次推送上传。`);
      }

      const now = Date.now();
      const planId = randomUUID();
      const expiresAt = now + PLAN_TTL_MS;
      this.storePushPlan({
        targetFingerprint: dest.fingerprint,
        targetOid: dest.oid,
        planId,
        workspaceId: this.workspaceId,
        repoId: fresh.repoId,
        repoRoot: fresh.repoRoot,
        view: params.view,
        sessionId: params.sessionId,
        epoch,
        branch: fresh.branch,
        headOid: fresh.headOid,
        remote: target.remote,
        remoteBranch: target.remoteBranch,
        upstream: fresh.upstream,
        setUpstream: target.setUpstream,
        ahead,
        commits,
        warnings,
        createdAt: now,
        expiresAt,
        consumed: false,
      });

      return {
        destination: dest.label,
        planId,
        repoId: fresh.repoId,
        branch: fresh.branch,
        headOid: fresh.headOid,
        remote: target.remote,
        remoteBranch: target.remoteBranch,
        upstream: fresh.upstream,
        setUpstream: target.setUpstream,
        ahead,
        commits,
        expiresAt,
        warnings,
      };
    } finally {
      release({ refresh: false });
    }
  }

  async push(params: {
    readonly checkRoom?: () => void;
    readonly planId: string;
    readonly requestId: string;
    readonly view: string;
    readonly sessionId: string;
    readonly epoch?: number;
  }): Promise<GitPushResult> {
    const epoch = params.epoch ?? 0;
    if (!params.view || !params.sessionId) {
      throw new GitServiceError(400, 'MISSING_SCOPE', '缺少视图或会话上下文标识。');
    }
    if (!params.planId || !params.requestId) {
      throw new GitServiceError(400, 'INVALID_PARAMS', '缺少推送计划编号或请求编号。');
    }

    const digest = digestParams({ op: 'push', planId: params.planId });
    const existingOp = this.getOperation(params.requestId, params.view, params.sessionId);
    if (existingOp) {
      if (existingOp.paramsDigest !== digest) {
        throw new GitServiceError(409, 'REQUEST_ID_CONFLICT', '同一请求编号不能用于不同的推送请求。');
      }
      if (existingOp.status === 'succeeded' && existingOp.result) {
        return existingOp.result as GitPushResult;
      }
      if (existingOp.status === 'running') {
        throw new GitServiceError(409, 'OPERATION_RUNNING', '该推送请求仍在执行中，请稍候查询结果。');
      }
      throw new GitServiceError(409, existingOp.code || 'PUSH_FAILED', existingOp.error || '该推送请求先前已失败。');
    }

    this.assertCanMutateEnvironment();

    const plan = this.pushPlans.get(params.planId);
    if (!plan) {
      throw new GitServiceError(409, 'PLAN_NOT_FOUND', '推送预览计划不存在，请重新核对推送。');
    }
    if (plan.workspaceId !== this.workspaceId || plan.view !== params.view || plan.sessionId !== params.sessionId) {
      throw new GitServiceError(403, 'SCOPE_MISMATCH', '推送预览计划不属于当前工作区、标签页或会话。');
    }
    if (plan.epoch !== epoch) {
      throw new GitServiceError(409, 'VIEW_CHANGED', '工作区或讨论室已切换，旧的推送核对计划已失效，请重新核对。');
    }
    if (plan.consumed) {
      throw new GitServiceError(409, 'PLAN_USED', '该推送计划已执行过，请勿重复推送。');
    }
    if (Date.now() > plan.expiresAt) {
      throw new GitServiceError(409, 'PLAN_EXPIRED', '推送预览计划已过期，请重新核对后再推送。');
    }

    const release = this.acquireWriteLockSync('push');
    const opRecord: GitOperationRecord = {
      requestId: params.requestId,
      op: 'push',
      workspaceId: this.workspaceId,
      view: params.view,
      sessionId: params.sessionId,
      paramsDigest: digest,
      status: 'running',
      startedAt: Date.now(),
    };
    this.recordOperation(opRecord);

    try {
      const fresh = await readRepositoryStatus(this.driver, this.cwd);
      this.cachedStatus = fresh;
      this.assertWritableStatus(fresh);
      if (fresh.repoId !== plan.repoId || !fresh.repoRoot) {
        plan.consumed = true;
        throw new GitServiceError(409, 'REPO_CHANGED', '仓库上下文已变化，推送已取消，请重新核对。');
      }
      if (fresh.branch !== plan.branch || fresh.headOid !== plan.headOid) {
        plan.consumed = true;
        throw new GitServiceError(
          409,
          'STALE_PLAN',
          `分支或 HEAD 已由 ${plan.branch}@${plan.headOid.slice(0, 7)} 变为 ${fresh.branch ?? '?'}@${fresh.headOid?.slice(0, 7) ?? '?'}，推送已取消，请重新核对。`,
        );
      }
      const dest = await remoteTip(this.driver, fresh, plan.remote, plan.remoteBranch, true);
      const current = await endpoint(this.driver, fresh, plan.remote, plan.remoteBranch, true);
      const head = await this.driver.run({ cwd: fresh.repoRoot, args: ['rev-parse', '--verify', 'HEAD'] });
      const branch = await this.driver.run({ cwd: fresh.repoRoot, args: ['symbolic-ref', '--short', 'HEAD'] });
      params.checkRoom?.();
      if (head.stdout.toString().trim() !== plan.headOid || branch.stdout.toString().trim() !== plan.branch ||
          current.fingerprint !== plan.targetFingerprint || fresh.upstream !== plan.upstream ||
          dest.oid !== plan.targetOid || dest.fingerprint !== plan.targetFingerprint) {
        plan.consumed = true;
        throw new GitServiceError(409, 'STALE_PLAN', '推送目标或远端版本已变化，请重新核对。');
      }
      this.assertCanMutateEnvironment();
      const pushArgs = [
        'push',
        '--porcelain', '--no-follow-tags', '--recurse-submodules=no',
        ...(plan.setUpstream ? ['--set-upstream'] : []),
        '--', plan.remote,
        `${plan.setUpstream ? "refs/heads/" + plan.branch : plan.headOid}:refs/heads/${plan.remoteBranch}`,
      ];
      const pushRes = await this.driver.run({
        cwd: fresh.repoRoot,
        args: pushArgs,
        extraEnv: current.netEnv,
        timeoutMs: PUSH_TIMEOUT_MS,
        isWrite: true,
      });

      if (pushRes.timedOut || pushRes.aborted) {
        plan.consumed = true;
        opRecord.status = 'unknown';
        opRecord.finishedAt = Date.now();
        opRecord.code = 'OPERATION_UNKNOWN';
        opRecord.error = pushRes.timedOut
          ? 'Git 推送超时，远端状态未明，请刷新并核对远端分支。'
          : 'Git 推送被中断，结果未明。';
        throw new GitServiceError(504, 'OPERATION_UNKNOWN', opRecord.error, { outcome: 'unknown' });
      }

      if (pushRes.exitCode !== 0) {
        plan.consumed = true;
        const stdoutText = pushRes.stdout.toString('utf-8').trim();
        const rawErr = [pushRes.stderr, stdoutText].filter(Boolean).join('\n') || 'Git 推送失败';
        const lower = rawErr.toLowerCase();
        if (
          lower.includes('non-fast-forward') ||
          lower.includes('fetch first') ||
          lower.includes('[rejected]') ||
          lower.includes('rejected')
        ) {
          throw new GitServiceError(
            409,
            'PUSH_REJECTED',
            `远端存在更新的提交，推送被拒绝（不执行强制推送）。请先在终端拉取合并后重试。`,
          );
        }
        if (
          lower.includes('authentication failed') ||
          lower.includes('could not read username') ||
          lower.includes('permission denied') ||
          lower.includes('403') ||
          lower.includes('repository not found') ||
          lower.includes('terminal prompts disabled')
        ) {
          throw new GitServiceError(
            422,
            'PUSH_AUTH_FAILED',
            `远端认证或权限失败，请检查本机 Git 凭据、SSH 密钥或 gh 登录态。`,
          );
        }
        if (
          lower.includes('could not resolve host') ||
          lower.includes('unable to access') ||
          lower.includes('timed out') ||
          lower.includes('connection refused') ||
          lower.includes('failed to connect')
        ) {
          throw new GitServiceError(502, 'PUSH_NETWORK_ERROR', `连接远端仓库失败，请检查网络或代理设置。`);
        }
        throw new GitServiceError(422, 'PUSH_FAILED', `Git 推送失败，请在本机终端查看详情。`);
      }

      this.reader.invalidate();
      plan.consumed = true;
      const nextRaw = await this.fetchRawStatus(true);
      release({ refresh: false, silent: true });
      const nextStatus = this.decorateStatus(nextRaw);
      this.emitIfChanged(nextStatus, 'push');
      const result: GitPushResult = {
        ok: true,
        remote: plan.remote,
        branch: plan.branch,
        remoteBranch: plan.remoteBranch,
        headOid: plan.headOid,
        setUpstream: plan.setUpstream,
        pushedCount: plan.ahead,
        revision: nextStatus.revision,
        warnings: [],
        status: nextStatus,
      };
      opRecord.status = 'succeeded';
      opRecord.finishedAt = Date.now();
      opRecord.result = result;
      return result;
    } catch (err) {
      if (opRecord.status === 'running') {
        opRecord.status = 'failed';
        opRecord.finishedAt = Date.now();
        opRecord.code = err instanceof GitServiceError ? err.code : 'PUSH_FAILED';
        opRecord.error = err instanceof Error ? err.message : String(err);
      }
      throw err;
    } finally {
      release();
    }
  }

  async dispose(): Promise<void> {
    this.setPollingActive(false);
    this.disposed = true;
    await this.driver.disposeAsync();
    await this.reader.dispose();
    if (this.inFlightStatus) {
      await Promise.allSettled([this.inFlightStatus]);
    }
  }
}
