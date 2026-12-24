import { dataDirName, brandEnv } from '../core/brand.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { GitDriver } from '../core/git/driver.js';
import { resolveGitCommonDir } from '../core/hooks.js';
import type { FallbackTargetPolicy, PermissionMode, WorkspaceConcurrencyMode } from '../core/types.js';

export interface WorkspaceFsIdentity {
  readonly dev: string;
  readonly ino: string;
}

export interface WorkspacePreferences {
  permissionMode: PermissionMode;
  workspaceConcurrency?: WorkspaceConcurrencyMode;
  workspaceConcurrencyExplicit?: boolean;
  fallbackTarget: FallbackTargetPolicy;
  maxAutoHops: number;
  autoStartGoals?: boolean;
  maxTurnsPerWave?: number;
  maxWaveTokens?: number;
  maxWaveDurationMs?: number;
  turnTimeoutMs?: number;
}

export interface RegisteredWorkspaceRecord {
  readonly id: string;
  readonly name: string;
  readonly rootPath: string;
  readonly fsIdentity: WorkspaceFsIdentity;
  readonly gitCommonDir?: string;
  readonly isStartup: boolean;
  collapsed?: boolean;
  preferences: WorkspacePreferences;
  readonly addedAt: number;
}

export interface WorkspaceRegistryFile {
  readonly version: 1;
  readonly startupRoot: string;
  revision: number;
  workspaces: RegisteredWorkspaceRecord[];
}

export type WorkspaceAvailability = 'ready' | 'missing' | 'identity-changed';

export interface WorkspacePreviewResult {
  readonly ok: boolean;
  readonly normalizedPath?: string;
  readonly name?: string;
  readonly duplicateWorkspaceId?: string;
  readonly duplicateWorkspaceName?: string;
  readonly gitAvailability?: 'ready' | 'not-repo' | 'subdir' | 'bare' | 'no-git';
  readonly gitLabel?: string;
  readonly previewToken?: string;
  readonly error?: string;
}

interface PreviewTokenEntry {
  readonly token: string;
  readonly view: string;
  readonly rootPath: string;
  readonly name: string;
  readonly fsIdentity: WorkspaceFsIdentity;
  readonly gitCommonDir?: string;
  readonly expiresAt: number;
}

const PREVIEW_TTL_MS = 5 * 60_000;
const REGISTRY_VERSION = 1;
export const STARTUP_WORKSPACE_ID = 'ws-startup';

export function normalizeComparablePath(inputPath: string): string {
  let cleaned = resolve(inputPath.trim());
  if (process.platform === 'win32') {
    cleaned = cleaned.replace(/^\\\\\?\\/, '');
  }
  const root = parse(cleaned).root;
  if (cleaned !== root) {
    cleaned = cleaned.replace(/[\\/]+$/, '');
  }
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

function isSameIdentity(a: WorkspaceFsIdentity, b: WorkspaceFsIdentity): boolean {
  return a.dev !== '0' && a.ino !== '0' && a.dev === b.dev && a.ino === b.ino;
}

export function isAncestorOrDescendantPath(a: string, b: string): boolean {
  const normA = normalizeComparablePath(a);
  const normB = normalizeComparablePath(b);
  if (normA === normB) return true;
  const rootA = parse(normA).root;
  const rootB = parse(normB).root;
  const prefixA = normA === rootA ? normA : `${normA}${sep}`;
  const prefixB = normB === rootB ? normB : `${normB}${sep}`;
  return normB.startsWith(prefixA) || normA.startsWith(prefixB);
}

export function resolveRealDirectory(rawPath: string): {
  readonly ok: true;
  readonly rootPath: string;
  readonly name: string;
  readonly fsIdentity: WorkspaceFsIdentity;
  readonly gitCommonDir?: string;
} | {
  readonly ok: false;
  readonly reason: 'missing' | 'not-directory' | 'unreadable' | 'invalid-path';
  readonly error: string;
} {
  const trimmed = rawPath.trim();
  if (!trimmed || !isAbsolute(trimmed)) {
    return { ok: false, reason: 'invalid-path', error: '请输入服务端本机的绝对目录路径。' };
  }
  if (!existsSync(trimmed)) {
    return { ok: false, reason: 'missing', error: '目标目录不存在，请检查路径是否正确。' };
  }
  let realPath: string;
  try {
    realPath = realpathSync.native ? realpathSync.native(trimmed) : realpathSync(trimmed);
  } catch {
    return { ok: false, reason: 'unreadable', error: '无法解析该目录的真实路径。' };
  }
  if (process.platform === 'win32') {
    realPath = realPath.replace(/^\\\\\?\\/, '');
  }
  const root = parse(realPath).root;
  if (realPath !== root) {
    realPath = realPath.replace(/[\\/]+$/, '');
  }

  let st;
  try {
    st = statSync(realPath, { bigint: true });
  } catch {
    return { ok: false, reason: 'unreadable', error: '无法读取目标目录属性。' };
  }
  if (!st.isDirectory()) {
    return { ok: false, reason: 'not-directory', error: '目标路径不是文件夹。' };
  }
  try {
    accessSync(realPath, constants.R_OK);
  } catch {
    return { ok: false, reason: 'unreadable', error: '当前服务进程没有该目录的读取权限。' };
  }

  const gitInfo = resolveGitCommonDir(realPath);
  let gitCommonDir: string | undefined;
  if (gitInfo?.gitDir) {
    try {
      gitCommonDir = realpathSync.native ? realpathSync.native(gitInfo.gitDir) : realpathSync(gitInfo.gitDir);
    } catch {
      gitCommonDir = resolve(gitInfo.gitDir);
    }
  }

  const name = basename(realPath) || realPath;
  return {
    ok: true,
    rootPath: realPath,
    name,
    fsIdentity: {
      dev: st.dev.toString(),
      ino: st.ino.toString(),
    },
    ...(gitCommonDir ? { gitCommonDir } : {}),
  };
}

export function verifyRecordIdentity(record: RegisteredWorkspaceRecord): {
  readonly ok: boolean;
  readonly availability: WorkspaceAvailability;
  readonly reason?: string;
} {
  if (!existsSync(record.rootPath)) {
    return { ok: false, availability: 'missing', reason: '工作区目录已不存在或被移动。' };
  }
  let realPath: string;
  let st;
  try {
    realPath = realpathSync.native ? realpathSync.native(record.rootPath) : realpathSync(record.rootPath);
    if (process.platform === 'win32') realPath = realPath.replace(/^\\\\\?\\/, '');
    const root = parse(realPath).root;
    if (realPath !== root) realPath = realPath.replace(/[\\/]+$/, '');
    st = statSync(realPath, { bigint: true });
  } catch {
    return { ok: false, availability: 'missing', reason: '无法访问该工作区目录。' };
  }
  if (!st.isDirectory()) {
    return { ok: false, availability: 'identity-changed', reason: '工作区路径不再指向目录。' };
  }
  if (normalizeComparablePath(realPath) !== normalizeComparablePath(record.rootPath)) {
    return { ok: false, availability: 'identity-changed', reason: '工作区路径真实指向已发生变化，请重新确认。' };
  }
  const currentId: WorkspaceFsIdentity = { dev: st.dev.toString(), ino: st.ino.toString() };
  if (
    record.fsIdentity.dev !== '0' &&
    record.fsIdentity.ino !== '0' &&
    currentId.dev !== '0' &&
    currentId.ino !== '0' &&
    (currentId.dev !== record.fsIdentity.dev || currentId.ino !== record.fsIdentity.ino)
  ) {
    return { ok: false, availability: 'identity-changed', reason: '工作区目录已被替换，请移除后重新添加。' };
  }
  return { ok: true, availability: 'ready' };
}

export function computeWorkspaceDisplayPaths(
  workspaces: readonly Pick<RegisteredWorkspaceRecord, 'id' | 'name' | 'rootPath'>[],
): Map<string, string> {
  const byName = new Map<string, typeof workspaces[number][]>();
  for (const ws of workspaces) {
    const key = process.platform === 'win32' ? ws.name.toLowerCase() : ws.name;
    const arr = byName.get(key) ?? [];
    arr.push(ws);
    byName.set(key, arr);
  }

  const out = new Map<string, string>();
  for (const ws of workspaces) {
    const key = process.platform === 'win32' ? ws.name.toLowerCase() : ws.name;
    const group = byName.get(key) ?? [];
    if (group.length <= 1) {
      out.set(ws.id, ws.name);
      continue;
    }
    const splitSegments = (p: string) => p.split(/[\\/]+/).filter(Boolean);
    const mySegs = splitSegments(ws.rootPath);
    const others = group.filter((o) => o.id !== ws.id).map((o) => splitSegments(o.rootPath));
    let depth = 2;
    while (depth < mySegs.length) {
      const candidate = mySegs.slice(-depth).join('/');
      const normCand = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
      const collides = others.some((segs) => {
        const otherTail = segs.slice(-depth).join('/');
        return (process.platform === 'win32' ? otherTail.toLowerCase() : otherTail) === normCand;
      });
      if (!collides) break;
      depth += 1;
    }
    out.set(ws.id, mySegs.slice(-depth).join('/'));
  }
  return out;
}

export function resolveWorkspaceRegistryPath(startupRoot: string, customDir?: string): string {
  const dir = customDir?.trim() || brandEnv('WORKSPACES_DIR') || join(homedir(), dataDirName(homedir()), 'workspaces');
  const hash = createHash('sha256').update(normalizeComparablePath(startupRoot)).digest('hex').slice(0, 16);
  return join(dir, `${hash}.json`);
}

function defaultAttachedPreferences(): WorkspacePreferences {
  return {
    permissionMode: 'read-only',
    workspaceConcurrency: 'shared',
    workspaceConcurrencyExplicit: true,
    fallbackTarget: 'last-responder',
    maxAutoHops: 6,
    turnTimeoutMs: 900_000,
    maxTurnsPerWave: 24,
    maxWaveTokens: 0,
    maxWaveDurationMs: 0,
  };
}

export class WorkspaceRegistry {
  readonly filePath: string;
  private data: WorkspaceRegistryFile;
  private corruptOnLoad = false;
  private readonly previews = new Map<string, PreviewTokenEntry>();
  private readonly registrationReceipts = new Map<string, RegisteredWorkspaceRecord>();
  private readonly gitDriver = new GitDriver();

  constructor(
    startupRoot: string,
    startupPreferences: WorkspacePreferences,
    customRegistryDir?: string,
  ) {
    const resolvedStartup = resolveRealDirectory(startupRoot);
    const canonicalStartup = resolvedStartup.ok ? resolvedStartup.rootPath : resolve(startupRoot);
    const startupName = resolvedStartup.ok ? resolvedStartup.name : basename(canonicalStartup) || canonicalStartup;
    const startupIdentity: WorkspaceFsIdentity = resolvedStartup.ok
      ? resolvedStartup.fsIdentity
      : { dev: '0', ino: '0' };
    const startupGitCommon = resolvedStartup.ok ? resolvedStartup.gitCommonDir : undefined;

    this.filePath = resolveWorkspaceRegistryPath(canonicalStartup, customRegistryDir);
    const startupRecord: RegisteredWorkspaceRecord = {
      id: STARTUP_WORKSPACE_ID,
      name: startupName,
      rootPath: canonicalStartup,
      fsIdentity: startupIdentity,
      ...(startupGitCommon ? { gitCommonDir: startupGitCommon } : {}),
      isStartup: true,
      collapsed: false,
      preferences: { ...startupPreferences },
      addedAt: Date.now(),
    };

    this.data = {
      version: REGISTRY_VERSION,
      startupRoot: canonicalStartup,
      revision: 1,
      workspaces: [startupRecord],
    };

    this.loadFromDisk(startupRecord);
  }

  get revision(): number {
    return this.data.revision;
  }

  get isCorruptOnLoad(): boolean {
    return this.corruptOnLoad;
  }

  private loadFromDisk(startupRecord: RegisteredWorkspaceRecord): void {
    if (!existsSync(this.filePath)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, 'utf-8'));
    } catch {
      this.corruptOnLoad = true;
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.corruptOnLoad = true;
      return;
    }
    const raw = parsed as Partial<WorkspaceRegistryFile>;
    if (raw.version !== REGISTRY_VERSION || !Array.isArray(raw.workspaces)) {
      this.corruptOnLoad = true;
      return;
    }

    const loaded: RegisteredWorkspaceRecord[] = [];
    let sawStartup = false;
    for (const item of raw.workspaces) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || typeof item.rootPath !== 'string') {
        this.corruptOnLoad = true;
        return;
      }
      if (item.isStartup || item.id === STARTUP_WORKSPACE_ID) {
        if (!sawStartup) {
          sawStartup = true;
          loaded.unshift({
            ...startupRecord,
            collapsed: Boolean(item.collapsed),
            addedAt: typeof item.addedAt === 'number' ? item.addedAt : startupRecord.addedAt,
          });
        }
        continue;
      }
      const prefs = item.preferences && typeof item.preferences === 'object' ? item.preferences : defaultAttachedPreferences();
      const permissionMode: PermissionMode =
        prefs.permissionMode === 'edit' || prefs.permissionMode === 'full' ? prefs.permissionMode : 'read-only';
      loaded.push({
        id: item.id,
        name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : basename(item.rootPath) || item.rootPath,
        rootPath: item.rootPath,
        fsIdentity:
          item.fsIdentity && typeof item.fsIdentity.dev === 'string' && typeof item.fsIdentity.ino === 'string'
            ? item.fsIdentity
            : { dev: '0', ino: '0' },
        ...(typeof item.gitCommonDir === 'string' ? { gitCommonDir: item.gitCommonDir } : {}),
        isStartup: false,
        collapsed: Boolean(item.collapsed),
        preferences: {
          permissionMode,
          workspaceConcurrency:
            prefs.workspaceConcurrency === 'shared' || prefs.workspaceConcurrency === 'serial'
              ? prefs.workspaceConcurrency
              : 'serial',
          workspaceConcurrencyExplicit:
            prefs.workspaceConcurrency === 'shared' || prefs.workspaceConcurrency === 'serial',
          fallbackTarget:
            prefs.fallbackTarget === 'all' || prefs.fallbackTarget === 'first' ? prefs.fallbackTarget : 'last-responder',
          maxAutoHops: typeof prefs.maxAutoHops === 'number' && Number.isInteger(prefs.maxAutoHops) ? prefs.maxAutoHops : 6,
          autoStartGoals: prefs.autoStartGoals === true,
          ...(typeof prefs.maxTurnsPerWave === 'number' ? { maxTurnsPerWave: prefs.maxTurnsPerWave } : {}),
          ...(typeof prefs.maxWaveTokens === 'number' ? { maxWaveTokens: prefs.maxWaveTokens } : {}),
          ...(typeof prefs.maxWaveDurationMs === 'number' ? { maxWaveDurationMs: prefs.maxWaveDurationMs } : {}),
          ...(typeof prefs.turnTimeoutMs === 'number' ? { turnTimeoutMs: prefs.turnTimeoutMs } : {}),
        },
        addedAt: typeof item.addedAt === 'number' ? item.addedAt : Date.now(),
      });
    }
    if (!sawStartup) loaded.unshift(startupRecord);
    this.data = {
      version: REGISTRY_VERSION,
      startupRoot: startupRecord.rootPath,
      revision: typeof raw.revision === 'number' && raw.revision >= 1 ? raw.revision : 1,
      workspaces: loaded,
    };
  }

  private persist(): void {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    if (this.corruptOnLoad && existsSync(this.filePath)) {
      const backup = `${this.filePath}.corrupt.${Date.now()}`;
      try {
        renameSync(this.filePath, backup);
      } catch {
        // Keep moving only if backup succeeded or fallback copy
        writeFileSync(backup, readFileSync(this.filePath));
      }
      this.corruptOnLoad = false;
    }
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, 'utf-8');
    try {
      renameSync(tmp, this.filePath);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore
      }
      throw err;
    }
  }

  list(): readonly RegisteredWorkspaceRecord[] {
    return this.data.workspaces;
  }

  getById(id: string): RegisteredWorkspaceRecord | undefined {
    return this.data.workspaces.find((w) => w.id === id);
  }

  private findConflict(candidate: {
    readonly rootPath: string;
    readonly fsIdentity: WorkspaceFsIdentity;
    readonly gitCommonDir?: string;
  }):
    | { readonly kind: 'duplicate'; readonly existing: RegisteredWorkspaceRecord }
    | { readonly kind: 'overlap'; readonly existing: RegisteredWorkspaceRecord }
    | { readonly kind: 'shared-git'; readonly existing: RegisteredWorkspaceRecord }
    | null {
    const normCand = normalizeComparablePath(candidate.rootPath);
    for (const existing of this.data.workspaces) {
      if (
        normalizeComparablePath(existing.rootPath) === normCand ||
        isSameIdentity(existing.fsIdentity, candidate.fsIdentity)
      ) {
        return { kind: 'duplicate', existing };
      }
      if (isAncestorOrDescendantPath(existing.rootPath, candidate.rootPath)) {
        return { kind: 'overlap', existing };
      }
      if (
        candidate.gitCommonDir &&
        existing.gitCommonDir &&
        normalizeComparablePath(candidate.gitCommonDir) === normalizeComparablePath(existing.gitCommonDir)
      ) {
        return { kind: 'shared-git', existing };
      }
    }
    return null;
  }

  async previewCandidate(rawPath: string, view: string, includeGitDetails = true): Promise<WorkspacePreviewResult> {
    const resolved = resolveRealDirectory(rawPath);
    if (!resolved.ok) {
      return { ok: false, error: resolved.error };
    }

    const conflict = this.findConflict(resolved);
    if (conflict?.kind === 'duplicate') {
      return {
        ok: true,
        normalizedPath: resolved.rootPath,
        name: resolved.name,
        duplicateWorkspaceId: conflict.existing.id,
        duplicateWorkspaceName: conflict.existing.name,
        gitAvailability: resolved.gitCommonDir ? 'ready' : 'not-repo',
        gitLabel: '该目录已在当前工作区列表中，将直接切入。',
      };
    }
    if (conflict?.kind === 'overlap') {
      return {
        ok: false,
        normalizedPath: resolved.rootPath,
        error: `该目录与已添加工作区「${conflict.existing.name}」存在上下级包含关系，P1 暂不支持同时注册祖孙目录。`,
      };
    }
    if (conflict?.kind === 'shared-git') {
      return {
        ok: false,
        normalizedPath: resolved.rootPath,
        error: `该目录与已添加工作区「${conflict.existing.name}」共享同一 Git 仓库元数据（Worktree），将在后续 P2 支持。`,
      };
    }

    // Native folder selection needs identity and conflict checks only. The Git
    // panel will probe the actual repository after navigation.
    const details = includeGitDetails ? await this.previewGit(resolved) : {};
    const token = randomUUID();
    this.previews.set(token, {
      token,
      view,
      rootPath: resolved.rootPath,
      name: resolved.name,
      fsIdentity: resolved.fsIdentity,
      ...(resolved.gitCommonDir ? { gitCommonDir: resolved.gitCommonDir } : {}),
      expiresAt: Date.now() + PREVIEW_TTL_MS,
    });
    if (this.previews.size > 100) {
      this.previews.delete(this.previews.keys().next().value!);
    }
    return { ok: true, normalizedPath: resolved.rootPath, name: resolved.name, ...details, previewToken: token };
  }

  private async previewGit(resolved: { rootPath: string; gitCommonDir?: string }) {
    let gitAvailability: WorkspacePreviewResult['gitAvailability'] = 'not-repo';
    let gitLabel = '普通目录（非 Git 仓库，支持讨论与检查点）';
    const gitCheck = await this.gitDriver.checkInstalled();
    if (!gitCheck.installed) {
      gitAvailability = 'no-git';
      gitLabel = '系统未安装 Git（仅支持讨论与检查点）';
    } else if (resolved.gitCommonDir) {
      const topRes = await this.gitDriver.run({
        cwd: resolved.rootPath,
        args: ['rev-parse', '--is-bare-repository', '--show-toplevel'],
      });
      if (topRes.exitCode === 0) {
        const lines = topRes.stdout.toString('utf-8').trim().split(/\r?\n/);
        const isBare = lines[0]?.trim() === 'true';
        const topRaw = lines[1]?.trim() ?? '';
        if (isBare) {
          gitAvailability = 'bare';
          gitLabel = '裸仓库 (bare)，Git 操作不可用';
        } else if (topRaw) {
          let realTop = topRaw;
          try {
            realTop = realpathSync.native ? realpathSync.native(topRaw) : realpathSync(topRaw);
          } catch {
            // keep raw
          }
          if (normalizeComparablePath(realTop) === normalizeComparablePath(resolved.rootPath)) {
            gitAvailability = 'ready';
            gitLabel = 'Git 仓库就绪（新增后默认只读）';
          } else {
            gitAvailability = 'subdir';
            gitLabel = '位于 Git 仓库子目录中（Git 写入受限）';
          }
        }
      }
    }

    return { gitAvailability, gitLabel };
  }

  registerFromPreview(params: {
    readonly previewToken: string;
    readonly requestId: string;
    readonly view: string;
  }): { readonly record: RegisteredWorkspaceRecord; readonly created: boolean } {
    const receiptKey = JSON.stringify([params.view, params.requestId]);
    const existingReceipt = this.registrationReceipts.get(receiptKey);
    if (existingReceipt) {
      const stillThere = this.getById(existingReceipt.id);
      if (stillThere) return { record: stillThere, created: false };
    }

    const preview = this.previews.get(params.previewToken);
    if (!preview || preview.view !== params.view || Date.now() > preview.expiresAt) {
      throw new Error('目录预览凭据已失效或不属于当前标签页，请重新预览路径。');
    }

    const resolved = resolveRealDirectory(preview.rootPath);
    if (!resolved.ok) {
      throw new Error(resolved.error);
    }
    if (
      normalizeComparablePath(resolved.rootPath) !== normalizeComparablePath(preview.rootPath) ||
      (preview.fsIdentity.dev !== '0' &&
        resolved.fsIdentity.dev !== '0' &&
        (resolved.fsIdentity.dev !== preview.fsIdentity.dev || resolved.fsIdentity.ino !== preview.fsIdentity.ino))
    ) {
      throw new Error('目录身份在确认前已发生变化，请重新预览路径。');
    }

    const conflict = this.findConflict(resolved);
    if (conflict?.kind === 'duplicate') {
      this.previews.delete(params.previewToken);
      this.registrationReceipts.set(receiptKey, conflict.existing);
      return { record: conflict.existing, created: false };
    }
    if (conflict?.kind === 'overlap') {
      throw new Error(`该目录与已添加工作区「${conflict.existing.name}」存在上下级包含关系，不能重复注册。`);
    }
    if (conflict?.kind === 'shared-git') {
      throw new Error(`该目录与已添加工作区「${conflict.existing.name}」共享同一 Git 仓库元数据。`);
    }

    const record: RegisteredWorkspaceRecord = {
      id: `ws-${randomBytes(6).toString('hex')}`,
      name: resolved.name,
      rootPath: resolved.rootPath,
      fsIdentity: resolved.fsIdentity,
      ...(resolved.gitCommonDir ? { gitCommonDir: resolved.gitCommonDir } : {}),
      isStartup: false,
      collapsed: false,
      preferences: defaultAttachedPreferences(),
      addedAt: Date.now(),
    };

    const nextWorkspaces = [...this.data.workspaces, record];
    const nextRevision = this.data.revision + 1;
    const prevWorkspaces = this.data.workspaces;
    const prevRevision = this.data.revision;
    this.data.workspaces = nextWorkspaces;
    this.data.revision = nextRevision;
    try {
      this.persist();
    } catch (err) {
      this.data.workspaces = prevWorkspaces;
      this.data.revision = prevRevision;
      throw new Error(`写入工作区注册表失败：${err instanceof Error ? err.message : String(err)}`);
    }

    this.previews.delete(params.previewToken);
    this.registrationReceipts.set(receiptKey, record);
    if (this.registrationReceipts.size > 200) {
      this.registrationReceipts.delete(this.registrationReceipts.keys().next().value!);
    }
    return { record, created: true };
  }

  updatePreferences(id: string, patch: Partial<WorkspacePreferences>): RegisteredWorkspaceRecord | null {
    const rec = this.getById(id);
    if (!rec) return null;
    const prev = { ...rec.preferences };
    rec.preferences = { ...rec.preferences, ...patch };
    if (!rec.isStartup) {
      this.data.revision += 1;
      try {
        this.persist();
      } catch (err) {
        rec.preferences = prev;
        this.data.revision -= 1;
        throw err;
      }
    }
    return rec;
  }

  setCollapsed(id: string, collapsed: boolean): RegisteredWorkspaceRecord | null {
    const rec = this.getById(id);
    if (!rec) return null;
    const prev = rec.collapsed;
    rec.collapsed = collapsed;
    this.data.revision += 1;
    try {
      this.persist();
    } catch (err) {
      rec.collapsed = prev;
      this.data.revision -= 1;
      throw err;
    }
    return rec;
  }

  remove(id: string, expectedRevision?: number): RegisteredWorkspaceRecord {
    const idx = this.data.workspaces.findIndex((w) => w.id === id);
    if (idx === -1) {
      throw new Error('工作区不存在或已被移除。');
    }
    const target = this.data.workspaces[idx]!;
    if (target.isStartup) {
      throw new Error('启动项目不可从当前服务中移除。');
    }
    if (expectedRevision !== undefined && expectedRevision !== this.data.revision) {
      throw new Error('REGISTRY_REVISION_MISMATCH');
    }
    const prevWorkspaces = [...this.data.workspaces];
    const prevRevision = this.data.revision;
    this.data.workspaces.splice(idx, 1);
    this.data.revision += 1;
    try {
      this.persist();
    } catch (err) {
      this.data.workspaces = prevWorkspaces;
      this.data.revision = prevRevision;
      throw err;
    }
    return target;
  }
}
