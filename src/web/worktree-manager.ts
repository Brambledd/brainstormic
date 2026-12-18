import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, parse, resolve, sep } from 'node:path';
import { GitDriver } from '../core/git/driver.js';
import { resolveGitCommonDir } from '../core/hooks.js';
import {
  isAncestorOrDescendantPath,
  normalizeComparablePath,
  type WorkspaceFsIdentity,
} from './workspace-registry.js';

export type WorktreeLifecycleState =
  | 'creating'
  | 'ready'
  | 'removing'
  | 'removed'
  | 'needs-attention';

export interface ManagedWorktreeRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly rootPath: string;
  fsIdentity?: WorkspaceFsIdentity;
  readonly branch: string;
  readonly baseBranch: string;
  readonly baseOid: string;
  readonly gitCommonDir: string;
  gitDir?: string;
  sessionId?: string;
  bindingRevision: number;
  state: WorktreeLifecycleState;
  lastError?: string;
  readonly createdAt: number;
  updatedAt: number;
  removedAt?: number;
  mergedAt?: number;
  mergedIntoOid?: string;
}

interface WorktreeStateFile {
  readonly version: 1;
  readonly workspaceId: string;
  readonly primaryRoot: string;
  worktrees: ManagedWorktreeRecord[];
}

export interface WorktreePreviewResponse {
  readonly ok: boolean;
  readonly eligible: boolean;
  readonly reason?: string;
  readonly repoRoot?: string;
  readonly baseBranch?: string;
  readonly baseOid?: string;
  readonly proposedBranch?: string;
  readonly proposedPath?: string;
  readonly dirtyPaths?: readonly string[];
  readonly dirtyCount?: number;
  readonly previewToken?: string;
}

interface PreviewTokenEntry {
  readonly token: string;
  readonly view: string;
  readonly workspaceId: string;
  readonly sourceCwd: string;
  readonly worktreeId: string;
  readonly targetPath: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly baseOid: string;
  readonly gitCommonDir: string;
  readonly expiresAt: number;
  consumed: boolean;
}

export interface MergePlanResponse {
  readonly planId: string;
  readonly worktreeId: string;
  readonly branch: string;
  readonly targetBranch: string;
  readonly sourceOid: string;
  readonly targetOid: string;
  readonly canFastForward: boolean;
  readonly alreadyMerged: boolean;
  readonly diverged: boolean;
  readonly aheadCount: number;
  readonly commits: readonly string[];
  readonly diffStat: string;
  readonly blockers: readonly string[];
  readonly expiresAt: number;
}

interface MergePlanEntry extends MergePlanResponse {
  readonly view: string;
  readonly sessionId: string;
  readonly epoch: number;
  readonly workspaceId: string;
  consumed: boolean;
}

export interface RemovePlanResponse {
  readonly planId: string;
  readonly worktreeId: string;
  readonly branch: string;
  readonly rootPath: string;
  readonly sessionId?: string;
  readonly canRemove: boolean;
  readonly merged: boolean;
  readonly dirtyFiles: readonly string[];
  readonly ignoredFiles: readonly string[];
  readonly blockers: readonly string[];
  readonly preservedNote: string;
  readonly expiresAt: number;
}

interface RemovePlanEntry extends RemovePlanResponse {
  readonly view: string;
  readonly workspaceId: string;
  readonly epoch: number;
  consumed: boolean;
}

export interface WorktreeSummaryItem {
  readonly id: string;
  readonly workspaceId: string;
  readonly rootPath: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly baseOid: string;
  readonly sessionId?: string;
  readonly bindingRevision: number;
  readonly state: WorktreeLifecycleState;
  readonly lastError?: string;
  readonly available: boolean;
  readonly unavailableReason?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly mergedAt?: number;
}

const PREVIEW_TTL_MS = 5 * 60_000;
const PLAN_TTL_MS = 5 * 60_000;
const STATE_VERSION = 1;

function resolveWorktreeBaseDir(customRegistryDir?: string): string {
  return (
    customRegistryDir?.trim() ||
    process.env.BRAINSTORMIC_WORKSPACES_DIR?.trim() ||
    join(homedir(), '.brainstormic', 'workspaces')
  );
}

function cleanRealPath(rawPath: string): string {
  let real = realpathSync.native ? realpathSync.native(rawPath) : realpathSync(rawPath);
  if (process.platform === 'win32') real = real.replace(/^\\\\\?\\/, '');
  const root = parse(real).root;
  if (real !== root) real = real.replace(/[\\/]+$/, '');
  return real;
}

function parsePorcelainZStatus(stdout: Buffer): {
  readonly dirtyPaths: string[];
  readonly ignoredPaths: string[];
} {
  const dirtyPaths: string[] = [];
  const ignoredPaths: string[] = [];
  const text = stdout.toString('utf-8');
  const entries = text.split('\0');
  for (let i = 0; i < entries.length; i += 1) {
    const item = entries[i];
    if (!item || item.length < 4) continue;
    const xy = item.slice(0, 2);
    const pathPart = item.slice(3);
    if (!pathPart) continue;
    if (xy === '!!') {
      if (!pathPart.startsWith('.brainstormic/') && pathPart !== '.brainstormic') {
        ignoredPaths.push(pathPart);
      }
      continue;
    }
    if (xy === '??' && (pathPart.startsWith('.brainstormic/') || pathPart === '.brainstormic')) {
      continue;
    }
    dirtyPaths.push(pathPart);
    if (xy.includes('R') || xy.includes('C')) {
      // Skip original path token for rename/copy in -z output
      i += 1;
    }
  }
  return { dirtyPaths, ignoredPaths };
}

export interface GitPorcelainWorktreeEntry {
  readonly path: string;
  readonly head?: string;
  readonly branch?: string;
  readonly bare?: boolean;
  readonly prunable?: string;
}

export function parseWorktreeListPorcelainZ(stdout: Buffer): GitPorcelainWorktreeEntry[] {
  const tokens = stdout.toString('utf-8').split('\0');
  const entries: GitPorcelainWorktreeEntry[] = [];
  let current: { path?: string; head?: string; branch?: string; bare?: boolean; prunable?: string } | null = null;
  for (const tok of tokens) {
    if (!tok) {
      if (current?.path) {
        entries.push({
          path: current.path,
          ...(current.head ? { head: current.head } : {}),
          ...(current.branch ? { branch: current.branch } : {}),
          ...(current.bare ? { bare: true } : {}),
          ...(current.prunable !== undefined ? { prunable: current.prunable } : {}),
        });
      }
      current = null;
      continue;
    }
    if (tok.startsWith('worktree ')) {
      current = { path: tok.slice('worktree '.length) };
    } else if (current) {
      if (tok.startsWith('HEAD ')) {
        current.head = tok.slice('HEAD '.length);
      } else if (tok.startsWith('branch ')) {
        const ref = tok.slice('branch '.length);
        current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
      } else if (tok === 'bare') {
        current.bare = true;
      } else if (tok === 'prunable' || tok.startsWith('prunable ')) {
        current.prunable = tok.slice('prunable'.length).trim();
      }
    }
  }
  return entries;
}

function hasAnyDirectorySymlink(ancestorBase: string, target: string): boolean {
  const rel = target.slice(ancestorBase.length).replace(/^[\\/]+/, '');
  const parts = rel ? rel.split(/[\\/]+/) : [];
  let cur = ancestorBase;
  for (const part of parts) {
    cur = join(cur, part);
    if (!existsSync(cur)) break;
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

export class WorktreeManager {
  readonly stateFilePath: string;
  readonly treesParentDir: string;
  private data: WorktreeStateFile;
  private readonly gitDriver = new GitDriver();
  private readonly previews = new Map<string, PreviewTokenEntry>();
  private readonly creationReceipts = new Map<string, ManagedWorktreeRecord>();
  private readonly mergePlans = new Map<string, MergePlanEntry>();
  private readonly mergeReceipts = new Map<string, Record<string, unknown>>();
  private readonly removePlans = new Map<string, RemovePlanEntry>();
  private readonly removeReceipts = new Map<string, Record<string, unknown>>();
  private corruptOnLoad = false;

  readonly workspaceId: string;
  readonly primaryRoot: string;

  constructor(
    workspaceId: string,
    primaryRoot: string,
    startupRootForHash: string,
    customRegistryDir?: string,
  ) {
    this.workspaceId = workspaceId;
    this.primaryRoot = primaryRoot;
    const baseDir = resolveWorktreeBaseDir(customRegistryDir);
    const keyHash = createHash('sha256')
      .update(`${normalizeComparablePath(startupRootForHash)}::${workspaceId}`)
      .digest('hex')
      .slice(0, 16);
    this.stateFilePath = join(baseDir, 'worktrees', `${keyHash}.json`);
    this.treesParentDir = join(baseDir, 'trees', keyHash);
    this.data = {
      version: STATE_VERSION,
      workspaceId,
      primaryRoot,
      worktrees: [],
    };
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!existsSync(this.stateFilePath)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.stateFilePath, 'utf-8'));
    } catch {
      this.corruptOnLoad = true;
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.corruptOnLoad = true;
      return;
    }
    const raw = parsed as Partial<WorktreeStateFile>;
    if (raw.version !== STATE_VERSION || !Array.isArray(raw.worktrees)) {
      this.corruptOnLoad = true;
      return;
    }
    const loaded: ManagedWorktreeRecord[] = [];
    for (const item of raw.worktrees) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || typeof item.rootPath !== 'string') {
        continue;
      }
      loaded.push({ ...item });
    }
    this.data.worktrees = loaded;
  }

  private persist(): void {
    const dir = dirname(this.stateFilePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    if (this.corruptOnLoad && existsSync(this.stateFilePath)) {
      const backup = `${this.stateFilePath}.corrupt.${Date.now()}`;
      try {
        renameSync(this.stateFilePath, backup);
      } catch {
        writeFileSync(backup, readFileSync(this.stateFilePath));
      }
      this.corruptOnLoad = false;
    }
    const tmp = `${this.stateFilePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, 'utf-8');
    try {
      renameSync(tmp, this.stateFilePath);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore
      }
      throw err;
    }
  }

  listRecords(): readonly ManagedWorktreeRecord[] {
    return this.data.worktrees;
  }

  getById(id: string): ManagedWorktreeRecord | undefined {
    return this.data.worktrees.find((w) => w.id === id);
  }

  getBySessionId(sessionId: string): ManagedWorktreeRecord | undefined {
    return this.data.worktrees.find((w) => w.sessionId === sessionId && w.state !== 'removed');
  }

  verifyWorktreeIdentity(record: ManagedWorktreeRecord): {
    readonly ok: boolean;
    readonly reason?: string;
  } {
    if (record.state === 'removed') {
      return { ok: false, reason: '该独立工作树已被清理。' };
    }
    if (record.state === 'creating') {
      return { ok: false, reason: record.lastError || '工作树正在创建或上次创建未完成。' };
    }
    if (record.state === 'removing') {
      return { ok: false, reason: record.lastError || '工作树正在清理或上次清理未完成。' };
    }
    if (record.state === 'needs-attention') {
      return { ok: false, reason: record.lastError || '工作树状态需要核查，已冻结写入。' };
    }
    if (!existsSync(record.rootPath)) {
      return { ok: false, reason: '独立工作树目录已不存在或被移动。' };
    }
    let st;
    try {
      st = lstatSync(record.rootPath, { bigint: true });
    } catch {
      return { ok: false, reason: '无法访问独立工作树目录。' };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, reason: '工作树路径已被替换为符号链接或非目录对象。' };
    }
    let realPath: string;
    try {
      realPath = cleanRealPath(record.rootPath);
    } catch {
      return { ok: false, reason: '无法解析工作树真实路径。' };
    }
    if (normalizeComparablePath(realPath) !== normalizeComparablePath(record.rootPath)) {
      return { ok: false, reason: '工作树路径真实指向已发生变化。' };
    }
    if (record.fsIdentity && record.fsIdentity.dev !== '0' && record.fsIdentity.ino !== '0') {
      const curDev = st.dev.toString();
      const curIno = st.ino.toString();
      if (curDev !== '0' && curIno !== '0' && (curDev !== record.fsIdentity.dev || curIno !== record.fsIdentity.ino)) {
        return { ok: false, reason: '工作树目录身份（inode/dev）已发生变化，已被替换。' };
      }
    }
    const gitInfo = resolveGitCommonDir(record.rootPath);
    if (!gitInfo?.gitDir) {
      return { ok: false, reason: '工作树目录缺少有效 Git 元数据。' };
    }
    let commonReal: string;
    try {
      commonReal = cleanRealPath(gitInfo.gitDir);
    } catch {
      commonReal = resolve(gitInfo.gitDir);
    }
    if (normalizeComparablePath(commonReal) !== normalizeComparablePath(record.gitCommonDir)) {
      return { ok: false, reason: '工作树所属 Git 仓库已发生变化。' };
    }
    // Check HEAD symbolic branch synchronously from .git file -> HEAD file to catch manual branch switch fast
    try {
      const dotGit = join(record.rootPath, '.git');
      if (existsSync(dotGit) && lstatSync(dotGit).isFile()) {
        const dotContent = readFileSync(dotGit, 'utf-8').trim();
        const match = /^gitdir:\s*(.+)$/i.exec(dotContent);
        if (match?.[1]) {
          const wtGitDir = resolve(record.rootPath, match[1].trim());
          const headPath = join(wtGitDir, 'HEAD');
          if (existsSync(headPath)) {
            const headText = readFileSync(headPath, 'utf-8').trim();
            const expectedRef = `ref: refs/heads/${record.branch}`;
            if (headText !== expectedRef) {
              return { ok: false, reason: `工作树分支已变更为「${headText}」（预期 ${record.branch}），已冻结写入。` };
            }
          }
        }
      }
    } catch {
      // Non-fatal fallback; async check catches deeper issues
    }
    return { ok: true };
  }

  async reconcileWithGit(): Promise<void> {
    const check = await this.gitDriver.checkInstalled();
    if (!check.installed) return;
    const listRes = await this.gitDriver.run({
      cwd: this.primaryRoot,
      args: ['worktree', 'list', '--porcelain', '-z'],
    });
    if (listRes.exitCode !== 0) return;

    const entries = parseWorktreeListPorcelainZ(listRes.stdout);
    const byNormPath = new Map(entries.map((e) => [normalizeComparablePath(e.path), e]));
    let changed = false;

    for (const rec of this.data.worktrees) {
      if (rec.state === 'removed') continue;
      const norm = normalizeComparablePath(rec.rootPath);
      const gitEntry = byNormPath.get(norm);

      if (rec.state === 'removing') {
        if (!gitEntry && !existsSync(rec.rootPath)) {
          rec.state = 'removed';
          rec.removedAt = Date.now();
          rec.updatedAt = Date.now();
          rec.lastError = undefined;
          changed = true;
        } else {
          rec.state = 'needs-attention';
          rec.lastError = '上次清理工作树未完成，请核查后重新清理。';
          rec.updatedAt = Date.now();
          changed = true;
        }
        continue;
      }

      if (rec.state === 'creating') {
        if (gitEntry && existsSync(rec.rootPath)) {
          const idCheck = this.verifyWorktreeIdentity({ ...rec, state: 'ready' });
          if (idCheck.ok && gitEntry.branch === rec.branch && !rec.sessionId) {
            rec.state = 'needs-attention';
            rec.lastError = '上次创建工作树在绑定讨论室前中断，可认领或清理。';
          } else if (idCheck.ok && gitEntry.branch === rec.branch && rec.sessionId) {
            rec.state = 'ready';
            rec.lastError = undefined;
          } else {
            rec.state = 'needs-attention';
            rec.lastError = idCheck.reason || '上次创建工作树中断，状态异常。';
          }
        } else {
          rec.state = 'needs-attention';
          rec.lastError = '上次创建工作树未能完成，未检测到有效目录。';
        }
        rec.updatedAt = Date.now();
        changed = true;
        continue;
      }

      if (rec.state === 'ready') {
        const idCheck = this.verifyWorktreeIdentity(rec);
        if (!idCheck.ok) {
          rec.state = 'needs-attention';
          rec.lastError = idCheck.reason;
          rec.updatedAt = Date.now();
          changed = true;
        } else if (!gitEntry) {
          rec.state = 'needs-attention';
          rec.lastError = 'Git worktree 注册表已不包含该目录，已冻结写入。';
          rec.updatedAt = Date.now();
          changed = true;
        } else if (gitEntry.branch !== rec.branch) {
          rec.state = 'needs-attention';
          rec.lastError = `工作树分支已变更为 ${gitEntry.branch ?? '游离 HEAD'}（预期 ${rec.branch}），已冻结写入。`;
          rec.updatedAt = Date.now();
          changed = true;
        }
      }
    }

    if (changed) this.persist();
  }

  private async checkGitRootEligible(cwd: string): Promise<{
    readonly ok: true;
    readonly repoRoot: string;
    readonly gitCommonDir: string;
    readonly gitDir: string;
    readonly baseBranch: string;
    readonly baseOid: string;
    readonly dirtyPaths: string[];
  } | {
    readonly ok: false;
    readonly reason: string;
  }> {
    const installed = await this.gitDriver.checkInstalled();
    if (!installed.installed) {
      return { ok: false, reason: '系统未安装 Git，无法创建独立工作树。' };
    }
    const revRes = await this.gitDriver.run({
      cwd,
      args: ['rev-parse', '--is-bare-repository', '--show-toplevel', '--git-common-dir', '--git-dir'],
    });
    if (revRes.exitCode !== 0) {
      return { ok: false, reason: '当前目录不是 Git 仓库，仅支持当前目录并发。' };
    }
    const lines = revRes.stdout.toString('utf-8').trim().split(/\r?\n/);
    if (lines[0]?.trim() === 'true') {
      return { ok: false, reason: '裸仓库不支持创建工作树。' };
    }
    const topRaw = lines[1]?.trim() ?? '';
    const commonRaw = lines[2]?.trim() ?? '';
    const gitDirRaw = lines[3]?.trim() ?? '';
    if (!topRaw || !commonRaw || !gitDirRaw) {
      return { ok: false, reason: '无法解析 Git 仓库根目录信息。' };
    }
    let repoRoot: string;
    let gitCommonDir: string;
    let gitDir: string;
    try {
      repoRoot = cleanRealPath(topRaw);
      gitCommonDir = cleanRealPath(resolve(cwd, commonRaw));
      gitDir = cleanRealPath(resolve(cwd, gitDirRaw));
    } catch {
      return { ok: false, reason: '无法验证仓库真实路径。' };
    }
    if (normalizeComparablePath(repoRoot) !== normalizeComparablePath(cwd)) {
      return { ok: false, reason: '当前目录位于 Git 仓库子目录中，请在仓库根目录使用独立工作树。' };
    }

    const headRes = await this.gitDriver.run({ cwd, args: ['rev-parse', '--verify', 'HEAD'] });
    if (headRes.exitCode !== 0) {
      return { ok: false, reason: '当前仓库尚无首次提交（unborn HEAD），请先完成首次提交。' };
    }
    const baseOid = headRes.stdout.toString('utf-8').trim();

    const branchRes = await this.gitDriver.run({ cwd, args: ['symbolic-ref', '--short', '-q', 'HEAD'] });
    if (branchRes.exitCode !== 0 || !branchRes.stdout.toString('utf-8').trim()) {
      return { ok: false, reason: '当前处于游离 HEAD 状态，请先切换到本地分支后再创建独立工作树。' };
    }
    const baseBranch = branchRes.stdout.toString('utf-8').trim();

    const opFiles = ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG'];
    if (opFiles.some((f) => existsSync(join(gitDir, f))) || existsSync(join(gitDir, 'rebase-merge')) || existsSync(join(gitDir, 'rebase-apply'))) {
      return { ok: false, reason: '仓库正在进行合并或变基操作，请先完成后再创建独立工作树。' };
    }

    const stRes = await this.gitDriver.run({
      cwd,
      args: ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    });
    const { dirtyPaths } = stRes.exitCode === 0 ? parsePorcelainZStatus(stRes.stdout) : { dirtyPaths: [] };

    return {
      ok: true,
      repoRoot,
      gitCommonDir,
      gitDir,
      baseBranch,
      baseOid,
      dirtyPaths,
    };
  }

  async previewCreate(params: {
    readonly view: string;
    readonly sourceCwd?: string;
  }): Promise<WorktreePreviewResponse> {
    const baseCwd = params.sourceCwd ?? this.primaryRoot;
    const eligible = await this.checkGitRootEligible(baseCwd);
    if (!eligible.ok) {
      return { ok: true, eligible: false, reason: eligible.reason };
    }

    let worktreeId = '';
    let branch = '';
    let targetPath = '';
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidateId = `wt-${randomBytes(4).toString('hex')}`;
      const candidateBranch = `brainstormic/${candidateId}`;
      const candidatePath = resolve(this.treesParentDir, candidateId);
      const refCheck = await this.gitDriver.run({
        cwd: this.primaryRoot,
        args: ['show-ref', '--verify', '--quiet', `refs/heads/${candidateBranch}`],
      });
      if (refCheck.exitCode !== 0 && !existsSync(candidatePath) && !this.getById(candidateId)) {
        worktreeId = candidateId;
        branch = candidateBranch;
        targetPath = candidatePath;
        break;
      }
    }
    if (!worktreeId) {
      return { ok: false, eligible: false, reason: '无法分配唯一的工作树分支名，请重试。' };
    }

    const token = randomUUID();
    this.previews.set(token, {
      token,
      view: params.view,
      workspaceId: this.workspaceId,
      sourceCwd: baseCwd,
      worktreeId,
      targetPath,
      branch,
      baseBranch: eligible.baseBranch,
      baseOid: eligible.baseOid,
      gitCommonDir: eligible.gitCommonDir,
      expiresAt: Date.now() + PREVIEW_TTL_MS,
      consumed: false,
    });
    if (this.previews.size > 100) {
      this.previews.delete(this.previews.keys().next().value!);
    }

    return {
      ok: true,
      eligible: true,
      repoRoot: eligible.repoRoot,
      baseBranch: eligible.baseBranch,
      baseOid: eligible.baseOid,
      proposedBranch: branch,
      proposedPath: targetPath,
      dirtyPaths: eligible.dirtyPaths.slice(0, 30),
      dirtyCount: eligible.dirtyPaths.length,
      previewToken: token,
    };
  }

  async createFromPreview(params: {
    readonly view: string;
    readonly previewToken: string;
    readonly requestId: string;
    readonly sessionId: string;
  }): Promise<ManagedWorktreeRecord> {
    const receiptKey = JSON.stringify([params.view, params.requestId]);
    const existingReceipt = this.creationReceipts.get(receiptKey);
    if (existingReceipt) {
      const rec = this.getById(existingReceipt.id);
      if (rec) return rec;
    }

    const preview = this.previews.get(params.previewToken);
    if (!preview || preview.consumed || preview.view !== params.view || preview.workspaceId !== this.workspaceId || Date.now() > preview.expiresAt) {
      throw new Error('工作树预览凭据已失效或不属于当前视图，请重新打开创建弹窗。');
    }

    if (isAncestorOrDescendantPath(this.primaryRoot, preview.targetPath)) {
      throw new Error('受管工作树目录不能与主工作区目录重叠。');
    }

    if (existsSync(preview.targetPath)) {
      const contents = readdirSync(preview.targetPath);
      if (contents.length > 0 || existsSync(join(preview.targetPath, '.git'))) {
        throw new Error('目标工作树目录已存在且非空，已拒绝覆盖。');
      }
    }

    const refCheck = await this.gitDriver.run({
      cwd: this.primaryRoot,
      args: ['show-ref', '--verify', '--quiet', `refs/heads/${preview.branch}`],
    });
    if (refCheck.exitCode === 0) {
      throw new Error(`分支 ${preview.branch} 已存在，请重新预览生成新分支。`);
    }

    if (!existsSync(this.treesParentDir)) {
      mkdirSync(this.treesParentDir, { recursive: true });
    }
    const baseReal = cleanRealPath(dirname(this.treesParentDir));
    if (hasAnyDirectorySymlink(baseReal, preview.targetPath)) {
      throw new Error('目标路径包含符号链接或目录联接，已拒绝创建工作树。');
    }

    preview.consumed = true;
    const now = Date.now();
    const record: ManagedWorktreeRecord = {
      id: preview.worktreeId,
      workspaceId: this.workspaceId,
      rootPath: preview.targetPath,
      branch: preview.branch,
      baseBranch: preview.baseBranch,
      baseOid: preview.baseOid,
      gitCommonDir: preview.gitCommonDir,
      sessionId: params.sessionId,
      bindingRevision: 1,
      state: 'creating',
      createdAt: now,
      updatedAt: now,
    };
    this.data.worktrees.push(record);
    this.persist();

    const addRes = await this.gitDriver.run({
      cwd: this.primaryRoot,
      args: ['worktree', 'add', '-b', preview.branch, preview.targetPath, preview.baseOid],
      isWrite: true,
    });
    if (addRes.exitCode !== 0) {
      record.state = 'needs-attention';
      record.lastError = addRes.stderr || 'git worktree add 执行失败。';
      record.updatedAt = Date.now();
      this.persist();
      throw new Error(`创建独立工作树失败：${record.lastError}`);
    }

    try {
      const st = lstatSync(preview.targetPath, { bigint: true });
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error('新建工作树目标不是普通目录。');
      }
      const realCreated = cleanRealPath(preview.targetPath);
      const revCheck = await this.gitDriver.run({
        cwd: realCreated,
        args: ['rev-parse', '--show-toplevel', '--git-common-dir', '--git-dir', '--verify', 'HEAD'],
      });
      if (revCheck.exitCode !== 0) {
        throw new Error(revCheck.stderr || '无法校验新工作树 Git 状态。');
      }
      const lines = revCheck.stdout.toString('utf-8').trim().split(/\r?\n/);
      const createdTop = cleanRealPath(lines[0]!.trim());
      const createdCommon = cleanRealPath(resolve(realCreated, lines[1]!.trim()));
      const createdGitDir = cleanRealPath(resolve(realCreated, lines[2]!.trim()));
      const createdHead = lines[3]!.trim();

      if (
        normalizeComparablePath(createdTop) !== normalizeComparablePath(realCreated) ||
        normalizeComparablePath(createdCommon) !== normalizeComparablePath(preview.gitCommonDir) ||
        normalizeComparablePath(createdGitDir) === normalizeComparablePath(createdCommon) ||
        createdHead !== preview.baseOid
      ) {
        throw new Error('新建工作树元数据或基准提交校验不匹配。');
      }

      const branchRes = await this.gitDriver.run({
        cwd: realCreated,
        args: ['symbolic-ref', '--short', '-q', 'HEAD'],
      });
      if (branchRes.exitCode !== 0 || branchRes.stdout.toString('utf-8').trim() !== preview.branch) {
        throw new Error('新建工作树分支校验不匹配。');
      }

      const updated: ManagedWorktreeRecord = {
        ...record,
        rootPath: realCreated,
        fsIdentity: { dev: st.dev.toString(), ino: st.ino.toString() },
        gitDir: createdGitDir,
        state: 'ready',
        lastError: undefined,
        updatedAt: Date.now(),
      };
      const idx = this.data.worktrees.findIndex((w) => w.id === record.id);
      if (idx !== -1) this.data.worktrees[idx] = updated;
      this.persist();

      this.creationReceipts.set(receiptKey, updated);
      if (this.creationReceipts.size > 200) {
        this.creationReceipts.delete(this.creationReceipts.keys().next().value!);
      }
      return updated;
    } catch (err) {
      record.state = 'needs-attention';
      record.lastError = err instanceof Error ? err.message : String(err);
      record.updatedAt = Date.now();
      this.persist();
      throw err;
    }
  }

  claimWorktree(worktreeId: string, sessionId: string): ManagedWorktreeRecord {
    const rec = this.getById(worktreeId);
    if (!rec) throw new Error('未找到指定工作树记录。');
    if (rec.state === 'removed') throw new Error('该工作树已清理。');
    if (rec.sessionId && rec.sessionId !== sessionId) {
      throw new Error('该工作树已绑定到其他讨论室。');
    }
    const idCheck = this.verifyWorktreeIdentity({ ...rec, state: 'ready' });
    if (!idCheck.ok) {
      throw new Error(idCheck.reason || '工作树目录校验未通过，无法认领。');
    }
    rec.sessionId = sessionId;
    rec.state = 'ready';
    rec.lastError = undefined;
    rec.bindingRevision += 1;
    rec.updatedAt = Date.now();
    this.persist();
    return rec;
  }

  listSummaries(): WorktreeSummaryItem[] {
    return this.data.worktrees
      .filter((w) => w.state !== 'removed')
      .map((w) => {
        const idCheck = this.verifyWorktreeIdentity(w);
        return {
          id: w.id,
          workspaceId: w.workspaceId,
          rootPath: w.rootPath,
          branch: w.branch,
          baseBranch: w.baseBranch,
          baseOid: w.baseOid,
          ...(w.sessionId ? { sessionId: w.sessionId } : {}),
          bindingRevision: w.bindingRevision,
          state: w.state,
          ...(w.lastError ? { lastError: w.lastError } : {}),
          available: w.state === 'ready' && idCheck.ok,
          ...(!idCheck.ok && idCheck.reason ? { unavailableReason: idCheck.reason } : {}),
          createdAt: w.createdAt,
          updatedAt: w.updatedAt,
          ...(w.mergedAt ? { mergedAt: w.mergedAt } : {}),
        };
      });
  }

  async prepareMerge(params: {
    readonly worktreeId: string;
    readonly view: string;
    readonly sessionId: string;
    readonly epoch: number;
    readonly isBusyCheck: (executionRootId: string) => boolean;
  }): Promise<MergePlanResponse> {
    const rec = this.getById(params.worktreeId);
    if (!rec) throw new Error('未找到指定工作树。');
    const idCheck = this.verifyWorktreeIdentity(rec);
    if (!idCheck.ok) throw new Error(idCheck.reason || '工作树状态不可合入。');

    const blockers: string[] = [];
    if (params.isBusyCheck('primary') || params.isBusyCheck(rec.id)) {
      blockers.push('主目录或目标工作树仍有讨论回合或 Git 操作正在运行。');
    }

    const srcHeadRes = await this.gitDriver.run({ cwd: rec.rootPath, args: ['rev-parse', '--verify', 'HEAD'] });
    const tgtHeadRes = await this.gitDriver.run({ cwd: this.primaryRoot, args: ['rev-parse', '--verify', 'HEAD'] });
    const tgtBranchRes = await this.gitDriver.run({ cwd: this.primaryRoot, args: ['symbolic-ref', '--short', '-q', 'HEAD'] });
    if (srcHeadRes.exitCode !== 0 || tgtHeadRes.exitCode !== 0) {
      throw new Error('无法解析工作树或主目录 HEAD。');
    }
    if (tgtBranchRes.exitCode !== 0 || !tgtBranchRes.stdout.toString('utf-8').trim()) {
      blockers.push('主目录处于游离 HEAD 状态，请先切换到本地分支后再合入。');
    }

    const sourceOid = srcHeadRes.stdout.toString('utf-8').trim();
    const targetOid = tgtHeadRes.stdout.toString('utf-8').trim();
    const targetBranch = tgtBranchRes.stdout.toString('utf-8').trim() || 'HEAD';

    const srcStatus = await this.gitDriver.run({
      cwd: rec.rootPath,
      args: ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    });
    const tgtStatus = await this.gitDriver.run({
      cwd: this.primaryRoot,
      args: ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    });
    const srcDirty = srcStatus.exitCode === 0 ? parsePorcelainZStatus(srcStatus.stdout).dirtyPaths : [];
    const tgtDirty = tgtStatus.exitCode === 0 ? parsePorcelainZStatus(tgtStatus.stdout).dirtyPaths : [];
    if (srcDirty.length > 0) {
      blockers.push(`工作树尚有 ${srcDirty.length} 个未提交或未跟踪文件，请先提交或清理。`);
    }
    if (tgtDirty.length > 0) {
      blockers.push(`主工作区尚有 ${tgtDirty.length} 个未提交或未跟踪改动，请先保持主目录干净。`);
    }

    const srcInTgt = await this.gitDriver.run({
      cwd: this.primaryRoot,
      args: ['merge-base', '--is-ancestor', sourceOid, targetOid],
    });
    const alreadyMerged = sourceOid === targetOid || srcInTgt.exitCode === 0;

    let canFastForward = false;
    let diverged = false;
    if (!alreadyMerged) {
      const tgtInSrc = await this.gitDriver.run({
        cwd: this.primaryRoot,
        args: ['merge-base', '--is-ancestor', targetOid, sourceOid],
      });
      if (tgtInSrc.exitCode === 0) {
        canFastForward = true;
      } else {
        diverged = true;
        blockers.push('工作树分支与主目录当前分支已分叉，首版仅支持快进合并（Fast-Forward），请先手动处理分叉。');
      }
    }

    const logRes = await this.gitDriver.run({
      cwd: this.primaryRoot,
      args: ['log', '--oneline', '-n', '30', `${targetOid}..${sourceOid}`],
    });
    const commits = logRes.exitCode === 0
      ? logRes.stdout.toString('utf-8').trim().split(/\r?\n/).filter(Boolean)
      : [];

    const statRes = await this.gitDriver.run({
      cwd: this.primaryRoot,
      args: ['diff', '--stat', `${targetOid}..${sourceOid}`],
    });
    const diffStat = statRes.exitCode === 0 ? statRes.stdout.toString('utf-8').trim() : '';

    const planId = randomUUID();
    const expiresAt = Date.now() + PLAN_TTL_MS;
    const plan: MergePlanEntry = {
      planId,
      worktreeId: rec.id,
      branch: rec.branch,
      targetBranch,
      sourceOid,
      targetOid,
      canFastForward: canFastForward && blockers.length === 0,
      alreadyMerged,
      diverged,
      aheadCount: commits.length,
      commits,
      diffStat,
      blockers,
      expiresAt,
      view: params.view,
      sessionId: params.sessionId,
      epoch: params.epoch,
      workspaceId: this.workspaceId,
      consumed: false,
    };
    this.mergePlans.set(planId, plan);
    if (this.mergePlans.size > 100) {
      this.mergePlans.delete(this.mergePlans.keys().next().value!);
    }

    return {
      planId: plan.planId,
      worktreeId: plan.worktreeId,
      branch: plan.branch,
      targetBranch: plan.targetBranch,
      sourceOid: plan.sourceOid,
      targetOid: plan.targetOid,
      canFastForward: plan.canFastForward,
      alreadyMerged: plan.alreadyMerged,
      diverged: plan.diverged,
      aheadCount: plan.aheadCount,
      commits: plan.commits,
      diffStat: plan.diffStat,
      blockers: plan.blockers,
      expiresAt: plan.expiresAt,
    };
  }

  async executeMerge(params: {
    readonly planId: string;
    readonly requestId: string;
    readonly view: string;
    readonly sessionId: string;
    readonly epoch: number;
    readonly acquireMergeLocks: (worktreeId: string) => { readonly ok: true; readonly release: () => void } | { readonly ok: false; readonly reason: string };
  }) {
    const receiptKey = JSON.stringify([params.view, params.requestId]);
    const hit = this.mergeReceipts.get(receiptKey);
    if (hit) return hit;

    const plan = this.mergePlans.get(params.planId);
    if (!plan || plan.consumed || plan.view !== params.view || plan.workspaceId !== this.workspaceId || plan.sessionId !== params.sessionId || plan.epoch !== params.epoch) {
      throw new Error('合入核对计划无效或已过期，请重新检查差异。');
    }
    if (Date.now() > plan.expiresAt) {
      throw new Error('合入核对计划已超时，请重新核对差异。');
    }

    const rec = this.getById(plan.worktreeId);
    if (!rec) throw new Error('工作树记录不存在。');
    const idCheck = this.verifyWorktreeIdentity(rec);
    if (!idCheck.ok) throw new Error(idCheck.reason || '工作树状态不可合入。');

    const lock = params.acquireMergeLocks(rec.id);
    if (!lock.ok) {
      throw new Error(lock.reason);
    }

    try {
      const srcHeadRes = await this.gitDriver.run({ cwd: rec.rootPath, args: ['rev-parse', '--verify', 'HEAD'] });
      const tgtHeadRes = await this.gitDriver.run({ cwd: this.primaryRoot, args: ['rev-parse', '--verify', 'HEAD'] });
      const tgtBranchRes = await this.gitDriver.run({ cwd: this.primaryRoot, args: ['symbolic-ref', '--short', '-q', 'HEAD'] });
      const curSourceOid = srcHeadRes.stdout.toString('utf-8').trim();
      const curTargetOid = tgtHeadRes.stdout.toString('utf-8').trim();
      const curTargetBranch = tgtBranchRes.stdout.toString('utf-8').trim();

      if (curSourceOid !== plan.sourceOid || curTargetOid !== plan.targetOid || curTargetBranch !== plan.targetBranch) {
        throw new Error('预览后源工作树或主目录分支/提交已发生变化，请重新核对后再合入。');
      }

      const srcStatus = await this.gitDriver.run({ cwd: rec.rootPath, args: ['status', '--porcelain=v1', '-z', '--untracked-files=all'] });
      const tgtStatus = await this.gitDriver.run({ cwd: this.primaryRoot, args: ['status', '--porcelain=v1', '-z', '--untracked-files=all'] });
      if (parsePorcelainZStatus(srcStatus.stdout).dirtyPaths.length > 0 || parsePorcelainZStatus(tgtStatus.stdout).dirtyPaths.length > 0) {
        throw new Error('源工作树或主目录存在未提交改动，已拒绝合入。');
      }

      if (plan.alreadyMerged) {
        plan.consumed = true;
        const result = {
          ok: true,
          alreadyMerged: true,
          worktreeId: rec.id,
          branch: rec.branch,
          targetBranch: curTargetBranch,
          headOid: curTargetOid,
        };
        this.mergeReceipts.set(receiptKey, result);
        return result;
      }

      if (!plan.canFastForward) {
        throw new Error(plan.blockers[0] || '当前分支不满足快进合并条件。');
      }

      const mergeRes = await this.gitDriver.run({
        cwd: this.primaryRoot,
        args: ['merge', '--ff-only', plan.sourceOid],
        isWrite: true,
      });
      if (mergeRes.exitCode !== 0) {
        throw new Error(mergeRes.stderr || '快进合并失败，已保留双方工作。');
      }

      plan.consumed = true;
      rec.mergedAt = Date.now();
      rec.mergedIntoOid = plan.sourceOid;
      rec.updatedAt = Date.now();
      this.persist();

      const result = {
        ok: true,
        alreadyMerged: false,
        worktreeId: rec.id,
        branch: rec.branch,
        targetBranch: curTargetBranch,
        headOid: plan.sourceOid,
      };
      this.mergeReceipts.set(receiptKey, result);
      return result;
    } finally {
      lock.release();
    }
  }

  async prepareRemove(params: {
    readonly worktreeId: string;
    readonly view: string;
    readonly epoch: number;
    readonly isWorktreeBusy: (worktreeId: string) => boolean;
    readonly hasOtherSessionBound: (worktreeId: string, expectedSessionId?: string) => boolean;
  }): Promise<RemovePlanResponse> {
    const rec = this.getById(params.worktreeId);
    if (!rec) throw new Error('未找到指定工作树记录。');
    if (rec.state === 'removed') throw new Error('该工作树已完成清理。');

    const blockers: string[] = [];
    if (params.isWorktreeBusy(rec.id)) {
      blockers.push('该工作树仍有讨论回合或 Git 操作正在运行。');
    }
    if (params.hasOtherSessionBound(rec.id, rec.sessionId)) {
      blockers.push('检测到不止一个会话关联到此工作树，已禁止自动清理。');
    }

    let dirtyFiles: string[] = [];
    let ignoredFiles: string[] = [];
    let merged = false;

    const dirExists = existsSync(rec.rootPath);
    if (dirExists) {
      const idCheck = rec.state === 'ready' ? this.verifyWorktreeIdentity(rec) : { ok: false, reason: rec.lastError };
      if (!idCheck.ok && rec.state === 'ready') {
        blockers.push(idCheck.reason || '工作树目录身份校验异常，请手动检查后再处理。');
      }
      const stRes = await this.gitDriver.run({
        cwd: rec.rootPath,
        args: ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching'],
      });
      if (stRes.exitCode === 0) {
        const parsed = parsePorcelainZStatus(stRes.stdout);
        dirtyFiles = parsed.dirtyPaths;
        ignoredFiles = parsed.ignoredPaths;
        if (dirtyFiles.length > 0) {
          blockers.push(`存在 ${dirtyFiles.length} 个未提交或未跟踪文件，必须先提交或处理后才能清理。`);
        }
        if (ignoredFiles.length > 0) {
          blockers.push(`存在 ${ignoredFiles.length} 个被忽略的文件（如本地产物或配置），已阻止静默删除。`);
        }
      } else {
        blockers.push('无法读取工作树 Git 状态，已阻止自动清理。');
      }

      const wtHeadRes = await this.gitDriver.run({ cwd: rec.rootPath, args: ['rev-parse', '--verify', 'HEAD'] });
      const priHeadRes = await this.gitDriver.run({ cwd: this.primaryRoot, args: ['rev-parse', '--verify', 'HEAD'] });
      if (wtHeadRes.exitCode === 0 && priHeadRes.exitCode === 0) {
        const wtHead = wtHeadRes.stdout.toString('utf-8').trim();
        const priHead = priHeadRes.stdout.toString('utf-8').trim();
        const anc = await this.gitDriver.run({
          cwd: this.primaryRoot,
          args: ['merge-base', '--is-ancestor', wtHead, priHead],
        });
        merged = wtHead === priHead || anc.exitCode === 0;
        if (!merged) {
          blockers.push(`分支 ${rec.branch} 尚有未合入主分支的提交，请先合入后再清理。`);
        }
      } else {
        blockers.push('无法确认分支合入状态。');
      }
    } else {
      blockers.push('工作树磁盘目录已丢失，请先核查状态。');
    }

    const planId = randomUUID();
    const expiresAt = Date.now() + PLAN_TTL_MS;
    const plan: RemovePlanEntry = {
      planId,
      worktreeId: rec.id,
      branch: rec.branch,
      rootPath: rec.rootPath,
      ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
      canRemove: blockers.length === 0,
      merged,
      dirtyFiles: dirtyFiles.slice(0, 30),
      ignoredFiles: ignoredFiles.slice(0, 30),
      blockers,
      preservedNote: `将保留：讨论室聊天记录、分支 ${rec.branch} 以及已保存的回合差异快照；仅移除工作树检出目录。`,
      expiresAt,
      view: params.view,
      workspaceId: this.workspaceId,
      epoch: params.epoch,
      consumed: false,
    };
    this.removePlans.set(planId, plan);
    if (this.removePlans.size > 100) {
      this.removePlans.delete(this.removePlans.keys().next().value!);
    }

    return {
      planId: plan.planId,
      worktreeId: plan.worktreeId,
      branch: plan.branch,
      rootPath: plan.rootPath,
      ...(plan.sessionId ? { sessionId: plan.sessionId } : {}),
      canRemove: plan.canRemove,
      merged: plan.merged,
      dirtyFiles: plan.dirtyFiles,
      ignoredFiles: plan.ignoredFiles,
      blockers: plan.blockers,
      preservedNote: plan.preservedNote,
      expiresAt: plan.expiresAt,
    };
  }

  async executeRemove(params: {
    readonly planId: string;
    readonly requestId: string;
    readonly view: string;
    readonly epoch: number;
    readonly acquireRemoveLock: (worktreeId: string) => { readonly ok: true; readonly release: () => void } | { readonly ok: false; readonly reason: string };
    readonly isWorktreeBusy: (worktreeId: string) => boolean;
  }) {
    const receiptKey = JSON.stringify([params.view, params.requestId]);
    const hit = this.removeReceipts.get(receiptKey);
    if (hit) return hit;

    const plan = this.removePlans.get(params.planId);
    if (!plan || plan.consumed || plan.view !== params.view || plan.workspaceId !== this.workspaceId || plan.epoch !== params.epoch) {
      throw new Error('清理核对计划无效或已过期，请重新检查状态。');
    }
    if (Date.now() > plan.expiresAt) {
      throw new Error('清理核对计划已超时，请重新核对。');
    }

    const rec = this.getById(plan.worktreeId);
    if (!rec) throw new Error('工作树记录不存在。');
    if (rec.state === 'removed') {
      const res = { ok: true, worktreeId: rec.id, branch: rec.branch, alreadyRemoved: true };
      this.removeReceipts.set(receiptKey, res);
      return res;
    }

    const lock = params.acquireRemoveLock(rec.id);
    if (!lock.ok) {
      throw new Error(lock.reason);
    }

    try {
      if (params.isWorktreeBusy(rec.id)) {
        throw new Error('该工作树仍有运行中的任务，无法清理。');
      }
      if (!plan.canRemove) {
        throw new Error(plan.blockers[0] || '当前工作树不满足安全清理条件。');
      }
      const idCheck = this.verifyWorktreeIdentity(rec);
      if (!idCheck.ok) {
        throw new Error(idCheck.reason || '工作树目录身份校验异常，已拒绝删除。');
      }
      // Re-verify cleanliness & merge status right before invoking git worktree remove
      const stRes = await this.gitDriver.run({
        cwd: rec.rootPath,
        args: ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching'],
      });
      if (stRes.exitCode !== 0) {
        throw new Error('无法读取工作树最新状态，已拒绝清理。');
      }
      const parsed = parsePorcelainZStatus(stRes.stdout);
      if (parsed.dirtyPaths.length > 0 || parsed.ignoredPaths.length > 0) {
        throw new Error('核对后工作树新增了未提交、未跟踪或被忽略文件，已拒绝清理。');
      }
      const wtHeadRes = await this.gitDriver.run({ cwd: rec.rootPath, args: ['rev-parse', '--verify', 'HEAD'] });
      const priHeadRes = await this.gitDriver.run({ cwd: this.primaryRoot, args: ['rev-parse', '--verify', 'HEAD'] });
      const anc = await this.gitDriver.run({
        cwd: this.primaryRoot,
        args: ['merge-base', '--is-ancestor', wtHeadRes.stdout.toString('utf-8').trim(), priHeadRes.stdout.toString('utf-8').trim()],
      });
      if (wtHeadRes.stdout.toString('utf-8').trim() !== priHeadRes.stdout.toString('utf-8').trim() && anc.exitCode !== 0) {
        throw new Error('分支存在未合入主分支的提交，已拒绝清理。');
      }

      const prevState = rec.state;
      rec.state = 'removing';
      rec.updatedAt = Date.now();
      this.persist();

      // Plain `git worktree remove` without `--force` and without recursive fallback delete.
      const rmRes = await this.gitDriver.run({
        cwd: this.primaryRoot,
        args: ['worktree', 'remove', rec.rootPath],
        isWrite: true,
      });
      if (rmRes.exitCode !== 0) {
        rec.state = prevState === 'ready' ? 'needs-attention' : prevState;
        rec.lastError = rmRes.stderr || 'git worktree remove 执行失败，目录和记录已保留。';
        rec.updatedAt = Date.now();
        this.persist();
        throw new Error(rec.lastError);
      }

      plan.consumed = true;
      rec.state = 'removed';
      rec.removedAt = Date.now();
      rec.updatedAt = Date.now();
      rec.lastError = undefined;
      this.persist();

      const res = {
        ok: true,
        worktreeId: rec.id,
        branch: rec.branch,
        alreadyRemoved: false,
      };
      this.removeReceipts.set(receiptKey, res);
      return res;
    } finally {
      lock.release();
    }
  }
}
