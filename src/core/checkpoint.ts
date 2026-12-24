import { dataDirName } from './brand.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import type { Dirent, Stats } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { computeLineDiff, countLineChanges } from './checkpoint-diff.js';
import type { TurnAttribution, TurnWorkspaceChangeSummary } from './types.js';

const IGNORED_DIRS = new Set([
  '.git',
  '.brainstormic',
  '.stormic',
  'node_modules',
  'dist',
  'build',
  '.next',
  'coverage',
  'target',
  '__pycache__',
]);

const MAX_SCAN_FILES = 4_000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SNAPSHOT_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_SCAN_DURATION_MS = 1_500;

export interface ScanWorkspaceOptions {
  readonly maxFiles?: number;
  readonly maxBytes?: number;
  readonly maxDurationMs?: number;
  readonly signal?: AbortSignal;
}

interface CachedFileBlob {
  readonly size: number;
  readonly mtimeMs: number;
  readonly sha1: string;
  readonly content: Buffer;
  readonly lineCount: number;
}

export interface WorkspaceSnapshot {
  readonly entries: ReadonlyMap<string, CachedFileBlob>;
  readonly skipped: readonly string[];
  readonly skippedReason?: string;
}

export interface CheckpointFileEntry {
  readonly estimated?: boolean;
  readonly path: string;
  readonly kind: 'added' | 'modified' | 'deleted';
  readonly beforeHash?: string;
  readonly afterHash?: string;
  readonly insertions: number;
  readonly deletions: number;
}

export interface TurnCheckpointManifest {
  readonly version: 1;
  readonly checkpointId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly createdAt: number;
  readonly executionRootId?: string;
  readonly attribution?: TurnAttribution;
  readonly attributionReason?: string;
  readonly files: readonly CheckpointFileEntry[];
  readonly skippedLargeOrBinary?: readonly string[];
  readonly skippedReason?: string;
}

export type TurnDiffResult =
  | { readonly ok: true; readonly report: TurnDiffReport }
  | {
      readonly ok: false;
      readonly status: 404 | 409;
      readonly code: 'CHECKPOINT_NOT_FOUND' | 'CHECKPOINT_UNATTRIBUTABLE';
      readonly error: string;
    };

export interface DiffFileView {
  readonly estimated?: boolean;
  readonly missingObject?: boolean;
  readonly path: string;
  readonly kind: 'added' | 'modified' | 'deleted';
  readonly insertions: number;
  readonly deletions: number;
  readonly patch: string;
  readonly truncated: boolean;
}

export interface TurnDiffReport {
  readonly checkpointId: string;
  readonly turnId: string;
  readonly createdAt: number;
  readonly files: readonly DiffFileView[];
}

export type RollbackResult =
  | {
      readonly ok: true;
      readonly checkpointId: string;
      readonly restoredFiles: readonly string[];
      readonly protectionCheckpointId: string;
    }
  | {
      readonly ok: false;
      readonly status: 404 | 409 | 400;
      readonly code?: 'CHECKPOINT_UNATTRIBUTABLE' | 'CHECKPOINT_CONFLICT' | 'CHECKPOINT_NOT_FOUND' | 'INVALID_PATH';
      readonly error: string;
      readonly conflicts?: readonly string[];
    };

function isSafeSegment(value: string): boolean {
  return /^(?!\.\.?$)[A-Za-z0-9._-]+$/.test(value) && !value.includes('..');
}

function normalizeRelPath(cwd: string, absPath: string): string {
  return relative(cwd, absPath).replace(/\\/g, '/');
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function countLines(text: string): number {
  if (!text) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  if (text.endsWith('\n')) count -= 1;
  return Math.max(0, count);
}

function sha1Hex(buf: Buffer): string {
  return createHash('sha1').update(buf).digest('hex');
}

type FileRead = { stat: Stats; content?: Buffer };
type ScanRequest = { dir: string } | { files: string[] };

function shouldRead(stat: Stats): boolean {
  return stat.isFile() && stat.size <= MAX_FILE_BYTES;
}

async function readSnapshotFile(path: string): Promise<FileRead> {
  const stat = await lstat(path);
  return { stat, content: shouldRead(stat) ? await readFile(path) : undefined };
}

export class CheckpointManager {
  private readonly rootDir: string;
  private readonly objectsDir: string;
  private readonly sessionsDir: string;

  private readonly cwd: string;

  constructor(cwd: string, storageRootDir?: string) {
    this.cwd = cwd;
    this.rootDir = storageRootDir ? resolve(storageRootDir) : resolve(cwd, dataDirName(cwd), 'checkpoints');
    this.objectsDir = join(this.rootDir, 'objects');
    this.sessionsDir = join(this.rootDir, 'sessions');
  }

  private ensureDirs(sessionId?: string): void {
    if (!existsSync(this.objectsDir)) mkdirSync(this.objectsDir, { recursive: true });
    if (sessionId) {
      const sDir = join(this.sessionsDir, sessionId);
      if (!existsSync(sDir)) mkdirSync(sDir, { recursive: true });
    }
  }

  private storeObject(hash: string, content: Buffer): void {
    this.ensureDirs();
    const objPath = join(this.objectsDir, hash);
    if (!existsSync(objPath)) {
      writeFileSync(objPath, content);
    }
  }

  private readObject(hash: string): Buffer | null {
    if (!/^[a-f0-9]{40}$/.test(hash)) return null;
    const objPath = join(this.objectsDir, hash);
    try {
      return readFileSync(objPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  private manifestPath(sessionId: string, turnId: string): string {
    return join(this.sessionsDir, sessionId, `${turnId}.json`);
  }

  // Both drivers share budgets and traversal. Never retain file contents
  // between turns or trust size + mtime as evidence that bytes are unchanged.
  private *scan(options: ScanWorkspaceOptions = {}): Generator<ScanRequest, WorkspaceSnapshot, Dirent[] | FileRead[]> {
    const { maxFiles = MAX_SCAN_FILES, maxBytes = MAX_SNAPSHOT_CACHE_BYTES,
      maxDurationMs = MAX_SCAN_DURATION_MS } = options;
    const deadline = performance.now() + maxDurationMs;
    const entries = new Map<string, CachedFileBlob>();
    const skipped: string[] = [];
    const abort = (skippedReason: string) => ({ entries: new Map<string, CachedFileBlob>(), skipped, skippedReason });
    const timeout = '工作区扫描超过 ' + maxDurationMs + 'ms，已自动跳过本轮文件快照以防阻塞服务';
    const dirs = [this.cwd];
    let count = 0;
    let bytes = 0;
    try {
      while (dirs.length) {
        if (performance.now() > deadline) return abort(timeout);
        const dir = dirs.pop()!;
        const children = (yield { dir }) as Dirent[];
        const files: string[] = [];
        for (const child of children) {
          if (child.isSymbolicLink()) continue;
          if (child.isDirectory() && !IGNORED_DIRS.has(child.name)) dirs.push(join(dir, child.name));
          if (!child.isFile() || /^(?:brain)?stormic\.config(?:\.[^/]+)?\.json$/i.test(child.name) ||
              /^\.(?:brain)?stormic-.*\.tmp$/.test(child.name)) continue;
          if (++count > maxFiles) return abort('工作区文件数超过 ' + maxFiles + '，已自动跳过本轮文件快照以防阻塞服务');
          files.push(join(dir, child.name));
        }
        for (let i = 0; i < files.length; i += 8) {
          if (performance.now() > deadline) return abort(timeout);
          const batch = files.slice(i, i + 8);
          const results = (yield { files: batch }) as FileRead[];
          for (const [index, { stat, content }] of results.entries()) {
            const rel = normalizeRelPath(this.cwd, batch[index]!);
            if (!content || content.length > MAX_FILE_BYTES || isBinaryBuffer(content)) {
              skipped.push(rel + (content && content.length <= MAX_FILE_BYTES ? ' (binary)' : ' (>2MB)'));
              continue;
            }
            bytes += content.length;
            if (bytes > maxBytes) {
              const mb = Math.round(maxBytes / (1024 * 1024) * 10) / 10;
              return abort('工作区待快照体积超过 ' + mb + ' MiB，已自动跳过本轮文件快照以防阻塞服务');
            }
            entries.set(rel, { size: content.length, mtimeMs: stat.mtimeMs,
              sha1: sha1Hex(content), content, lineCount: countLines(content.toString('utf8')) });
          }
        }
      }
    } catch {
      // A partial scan could turn a transient read failure into a false deletion.
      return abort('工作区文件读取失败，已跳过本轮文件快照');
    }
    return performance.now() > deadline ? abort(timeout) : { entries, skipped };
  }

  scanWorkspace(options?: ScanWorkspaceOptions): WorkspaceSnapshot {
    const scan = this.scan(options);
    let step = scan.next();
    while (!step.done) {
      const request = step.value;
      try {
        step = scan.next('dir' in request ? readdirSync(request.dir, { withFileTypes: true })
          : request.files.map(path => {
            const stat = lstatSync(path);
            return { stat, content: shouldRead(stat) ? readFileSync(path) : undefined };
          }));
      } catch (error) {
        step = scan.throw(error);
      }
    }
    return step.value;
  }

  async scanWorkspaceAsync(options?: ScanWorkspaceOptions): Promise<WorkspaceSnapshot> {
    const scan = this.scan(options);
    let step = scan.next();
    while (!step.done) {
      if (options?.signal?.aborted) return { entries: new Map(), skipped: [], skippedReason: '扫描已中止' };
      const request = step.value;
      try {
        step = scan.next('dir' in request ? await readdir(request.dir, { withFileTypes: true })
          : await Promise.all(request.files.map(readSnapshotFile)));
      } catch (error) {
        step = scan.throw(error);
      }
    }
    return step.value;
  }

  capturePreTurn(options?: ScanWorkspaceOptions): WorkspaceSnapshot {
    return this.scanWorkspace(options);
  }

  capturePostTurn(
    sessionId: string,
    turnId: string,
    pre: WorkspaceSnapshot,
    options?: { readonly post?: WorkspaceSnapshot; readonly executionRootId?: string; onSnapshot?: (pre: WorkspaceSnapshot, post: WorkspaceSnapshot) => void },
  ): TurnWorkspaceChangeSummary | undefined {
    if (!isSafeSegment(sessionId) || !isSafeSegment(turnId)) return undefined;
    if (pre.skippedReason) {
      return {
        checkpointId: turnId,
        changedFiles: 0,
        added: [],
        modified: [],
        deleted: [],
        insertions: 0,
        deletions: 0,
        skippedReason: pre.skippedReason,
      };
    }

    const post = options?.post ?? this.scanWorkspace();
    if (post.skippedReason) {
      return {
        checkpointId: turnId,
        changedFiles: 0,
        added: [],
        modified: [],
        deleted: [],
        insertions: 0,
        deletions: 0,
        skippedReason: post.skippedReason,
      };
    }

    const files: CheckpointFileEntry[] = [];
    const added: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];
    let insertions = 0;
    let deletions = 0;

    // A file that crossed the binary/size threshold is neither new nor deleted.
    const omitted = new Set([...pre.skipped, ...post.skipped].map(item => item.replace(/ \((?:binary|>2MB)\)$/, '')));
    for (const [rel, afterBlob] of post.entries) {
      if (omitted.has(rel)) continue;
      const beforeBlob = pre.entries.get(rel);
      if (!beforeBlob) {
        this.storeObject(afterBlob.sha1, afterBlob.content);
        const ins = afterBlob.lineCount;
        insertions += ins;
        added.push(rel);
        files.push({
          path: rel,
          kind: 'added',
          afterHash: afterBlob.sha1,
          insertions: ins,
          deletions: 0,
        });
      } else if (beforeBlob.sha1 !== afterBlob.sha1) {
        this.storeObject(beforeBlob.sha1, beforeBlob.content);
        this.storeObject(afterBlob.sha1, afterBlob.content);
        const delta = countLineChanges(
          beforeBlob.content.toString('utf-8'),
          afterBlob.content.toString('utf-8'),
        );
        insertions += delta.insertions;
        deletions += delta.deletions;
        modified.push(rel);
        files.push({
          path: rel,
          kind: 'modified',
          beforeHash: beforeBlob.sha1,
          afterHash: afterBlob.sha1,
          ...delta,
        });
      }
    }

    for (const [rel, beforeBlob] of pre.entries) {
      if (post.entries.has(rel) || omitted.has(rel)) continue;
      this.storeObject(beforeBlob.sha1, beforeBlob.content);
      const del = beforeBlob.lineCount;
      deletions += del;
      deleted.push(rel);
      files.push({
        path: rel,
        kind: 'deleted',
        beforeHash: beforeBlob.sha1,
        insertions: 0,
        deletions: del,
      });
    }

    if (files.length === 0) return undefined;

    options?.onSnapshot?.(pre, post);
    files.sort((a, b) => a.path.localeCompare(b.path));
    added.sort();
    modified.sort();
    deleted.sort();

    const skippedList = [...new Set([...pre.skipped, ...post.skipped])];
    const manifest: TurnCheckpointManifest = {
      version: 1,
      checkpointId: turnId,
      sessionId,
      turnId,
      createdAt: Date.now(),
      ...(options?.executionRootId ? { executionRootId: options.executionRootId } : {}),
      attribution: 'exclusive',
      files,
      ...(skippedList.length > 0 ? { skippedLargeOrBinary: skippedList.slice(0, 20) } : {}),
    };

    this.ensureDirs(sessionId);
    writeFileSync(this.manifestPath(sessionId, turnId), JSON.stringify(manifest, null, 2), 'utf-8');

    return {
      checkpointId: turnId,
      changedFiles: files.length,
      ...(files.some((file) => file.estimated) ? { estimated: true } : {}),
      added,
      modified,
      deleted,
      insertions,
      deletions,
      attribution: 'exclusive',
      ...(manifest.skippedLargeOrBinary ? { skippedLargeOrBinary: manifest.skippedLargeOrBinary } : {}),
    };
  }

  loadManifest(sessionId: string, turnId: string): TurnCheckpointManifest | null {
    if (!isSafeSegment(sessionId) || !isSafeSegment(turnId)) return null;
    const p = this.manifestPath(sessionId, turnId);
    if (!existsSync(p)) return null;
    try {
      return JSON.parse(readFileSync(p, 'utf-8')) as TurnCheckpointManifest;
    } catch {
      return null;
    }
  }

  generateTurnDiffResult(sessionId: string, turnId: string): TurnDiffResult {
    const manifest = this.loadManifest(sessionId, turnId);
    if (!manifest) {
      return {
        ok: false,
        status: 404,
        code: 'CHECKPOINT_NOT_FOUND',
        error: `未找到回合 ${turnId} 的文件变更快照`,
      };
    }
    if (manifest.sessionId !== sessionId) {
      return {
        ok: false,
        status: 409,
        code: 'CHECKPOINT_UNATTRIBUTABLE',
        error: '快照不属于当前讨论室，已拒绝读取差异。',
      };
    }
    if (manifest.attribution && manifest.attribution !== 'exclusive') {
      return {
        ok: false,
        status: 409,
        code: 'CHECKPOINT_UNATTRIBUTABLE',
        error:
          manifest.attributionReason ||
          '该回合在并发写入或异常中断期间执行，文件改动归属无法确认，已禁止单独查看差异。',
      };
    }

    const diffs: DiffFileView[] = [];
    for (const entry of manifest.files) {
      const before = entry.kind === 'added' ? '' : this.readObject(entry.beforeHash ?? '')?.toString('utf8');
      const after = entry.kind === 'deleted' ? '' : this.readObject(entry.afterHash ?? '')?.toString('utf8');
      if (before === undefined || after === undefined) {
        diffs.push({
          path: entry.path, kind: entry.kind, insertions: entry.insertions, deletions: entry.deletions,
          patch: '', truncated: false, missingObject: true,
          ...(entry.estimated ? { estimated: true } : {}),
        });
        continue;
      }
      const computed = computeLineDiff(before, after);
      const header = [
        `--- ${entry.kind === 'added' ? '/dev/null' : `a/${entry.path}`}`,
        `+++ ${entry.kind === 'deleted' ? '/dev/null' : `b/${entry.path}`}`,
        ...computed.hunks,
      ].join('\n');
      diffs.push({
        path: entry.path,
        kind: entry.kind,
        insertions: computed.insertions,
        deletions: computed.deletions,
        ...(computed.estimated ? { estimated: true } : {}),
        patch: header,
        truncated: computed.truncated,
      });
    }

    return {
      ok: true,
      report: {
        checkpointId: manifest.checkpointId,
        turnId: manifest.turnId,
        createdAt: manifest.createdAt,
        files: diffs,
      },
    };
  }

  generateTurnDiff(sessionId: string, turnId: string): TurnDiffReport | null {
    const res = this.generateTurnDiffResult(sessionId, turnId);
    return res.ok ? res.report : null;
  }

  rollbackTurn(
    sessionId: string,
    turnId: string,
    options?: { readonly force?: boolean; readonly expectedExecutionRootId?: string },
  ): RollbackResult {
    const manifest = this.loadManifest(sessionId, turnId);
    if (!manifest) {
      return { ok: false, status: 404, code: 'CHECKPOINT_NOT_FOUND', error: `未找到回合快照：${turnId}` };
    }
    if (manifest.sessionId !== sessionId) {
      return {
        ok: false,
        status: 409,
        code: 'CHECKPOINT_UNATTRIBUTABLE',
        error: '快照不属于当前讨论室，已拒绝回滚。',
      };
    }
    if (
      options?.expectedExecutionRootId &&
      manifest.executionRootId &&
      manifest.executionRootId !== options.expectedExecutionRootId
    ) {
      return {
        ok: false,
        status: 409,
        code: 'CHECKPOINT_UNATTRIBUTABLE',
        error: '快照所属执行目录与当前讨论室不一致，已拒绝回滚。',
      };
    }
    if (manifest.attribution && manifest.attribution !== 'exclusive') {
      return {
        ok: false,
        status: 409,
        code: 'CHECKPOINT_UNATTRIBUTABLE',
        error:
          manifest.attributionReason ||
          '该回合在并发写入或异常中断期间执行，文件改动归属无法确认，已禁止单独回滚。',
      };
    }

    const conflicts: string[] = [];
    const currentDiskByPath = new Map<string, { exists: boolean; content?: Buffer; sha1?: string }>();

    for (const entry of manifest.files) {
      const absPath = resolve(this.cwd, entry.path);
      if (absPath !== this.cwd && !absPath.startsWith(`${this.cwd}\\`) && !absPath.startsWith(`${this.cwd}/`)) {
        return { ok: false, status: 400, code: 'INVALID_PATH', error: `非法文件路径：${entry.path}` };
      }

      const exists = existsSync(absPath);
      if (!exists) {
        currentDiskByPath.set(entry.path, { exists: false });
        if (entry.kind === 'modified') {
          conflicts.push(`${entry.path}（文件已被后续操作删除）`);
        }
        continue;
      }

      let diskBuf: Buffer;
      try {
        diskBuf = readFileSync(absPath);
      } catch {
        conflicts.push(`${entry.path}（无法读取当前磁盘状态）`);
        continue;
      }
      const diskSha1 = sha1Hex(diskBuf);
      currentDiskByPath.set(entry.path, { exists: true, content: diskBuf, sha1: diskSha1 });

      if (entry.kind === 'added' || entry.kind === 'modified') {
        if (diskSha1 !== entry.afterHash) {
          conflicts.push(entry.path);
        }
      } else if (entry.kind === 'deleted') {
        conflicts.push(`${entry.path}（已删除的文件被重新创建）`);
      }
    }

    if (conflicts.length > 0 && !options?.force) {
      return {
        ok: false,
        status: 409,
        code: 'CHECKPOINT_CONFLICT',
        conflicts,
        error: `回滚冲突：检测到 ${conflicts.length} 个文件在此回合之后又被修改：${conflicts.slice(0, 3).join('、')}`,
      };
    }

    // Create automatic pre-rollback protection checkpoint so even a rollback can be undone.
    const protectionId = `pre-rollback-${randomUUID().slice(0, 8)}`;
    const protectionEntries: CheckpointFileEntry[] = [];
    for (const entry of manifest.files) {
      const disk = currentDiskByPath.get(entry.path);
      if (disk?.exists && disk.content && disk.sha1) {
        this.storeObject(disk.sha1, disk.content);
      }
      // Inverse operation relative to restoring pre-turn state
      if (entry.kind === 'added') {
        // Restore deleted the added file; undoing rollback recreates disk.sha1
        if (disk?.exists && disk.sha1) {
          protectionEntries.push({
            path: entry.path,
            kind: 'deleted',
            beforeHash: disk.sha1,
            insertions: 0,
            deletions: 0,
          });
        }
      } else if (entry.kind === 'deleted') {
        // Restore re-created the deleted file; undoing rollback deletes it (or restores disk version)
        if (disk?.exists && disk.sha1) {
          protectionEntries.push({
            path: entry.path,
            kind: 'modified',
            beforeHash: disk.sha1,
            afterHash: entry.beforeHash,
            insertions: 0,
            deletions: 0,
          });
        } else {
          protectionEntries.push({
            path: entry.path,
            kind: 'added',
            afterHash: entry.beforeHash,
            insertions: 0,
            deletions: 0,
          });
        }
      } else if (entry.kind === 'modified') {
        if (disk?.exists && disk.sha1) {
          protectionEntries.push({
            path: entry.path,
            kind: 'modified',
            beforeHash: disk.sha1,
            afterHash: entry.beforeHash,
            insertions: 0,
            deletions: 0,
          });
        } else {
          protectionEntries.push({
            path: entry.path,
            kind: 'added',
            afterHash: entry.beforeHash,
            insertions: 0,
            deletions: 0,
          });
        }
      }
    }

    if (protectionEntries.length > 0) {
      const protectionManifest: TurnCheckpointManifest = {
        version: 1,
        checkpointId: protectionId,
        sessionId,
        turnId: protectionId,
        createdAt: Date.now(),
        ...(manifest.executionRootId ? { executionRootId: manifest.executionRootId } : {}),
        files: protectionEntries,
      };
      this.ensureDirs(sessionId);
      writeFileSync(
        this.manifestPath(sessionId, protectionId),
        JSON.stringify(protectionManifest, null, 2),
        'utf-8',
      );
    }

    // Apply restoration
    const restoredFiles: string[] = [];
    for (const entry of manifest.files) {
      const absPath = resolve(this.cwd, entry.path);
      if (entry.kind === 'added') {
        if (existsSync(absPath)) {
          unlinkSync(absPath);
        }
        restoredFiles.push(`- [删除新增] ${entry.path}`);
      } else if (entry.kind === 'modified' || entry.kind === 'deleted') {
        const buf = entry.beforeHash ? this.readObject(entry.beforeHash) : null;
        if (!buf) {
          return {
            ok: false,
            status: 404,
            error: `快照对象缺失，无法恢复 ${entry.path} (${entry.beforeHash ?? 'none'})`,
          };
        }
        const parent = dirname(absPath);
        if (!existsSync(parent)) mkdirSync(parent, { recursive: true });
        writeFileSync(absPath, buf);
        restoredFiles.push(
          entry.kind === 'deleted' ? `- [恢复删除] ${entry.path}` : `- [回滚修改] ${entry.path}`,
        );
      }
    }

    return {
      ok: true,
      checkpointId: manifest.checkpointId,
      restoredFiles,
      protectionCheckpointId: protectionId,
    };
  }
}
