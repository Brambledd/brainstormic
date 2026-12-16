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
import { dirname, join, relative, resolve } from 'node:path';
import type { TurnAttribution, TurnWorkspaceChangeSummary } from './types.js';

const IGNORED_DIRS = new Set([
  '.git',
  '.brainstormic',
  'node_modules',
  'dist',
  'build',
  '.next',
  'coverage',
  'target',
  '__pycache__',
]);

const MAX_SCAN_FILES = 15_000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SNAPSHOT_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_DIFF_LINES_PER_FILE = 400;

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

/**
 * Simple Myers-like LCS line diff producing unified diff lines & accurate +/- counts
 * while bounding DP work cleanly for very large files.
 */
function computeLineDiff(beforeText: string, afterText: string): {
  readonly insertions: number;
  readonly deletions: number;
  readonly hunks: string[];
  readonly truncated: boolean;
} {
  const aLines = beforeText === '' ? [] : beforeText.replace(/\r\n/g, '\n').split('\n');
  const bLines = afterText === '' ? [] : afterText.replace(/\r\n/g, '\n').split('\n');
  if (aLines.length > 0 && aLines.at(-1) === '') aLines.pop();
  if (bLines.length > 0 && bLines.at(-1) === '') bLines.pop();

  if (aLines.length === 0 && bLines.length === 0) {
    return { insertions: 0, deletions: 0, hunks: [], truncated: false };
  }

  // Fallback for huge files to prevent O(M*N) quadratic allocation
  if (aLines.length * bLines.length > 250_000) {
    const patchLines = [
      ...aLines.slice(0, MAX_DIFF_LINES_PER_FILE / 2).map((l) => `-${l}`),
      ...bLines.slice(0, MAX_DIFF_LINES_PER_FILE / 2).map((l) => `+${l}`),
    ];
    return {
      insertions: bLines.length,
      deletions: aLines.length,
      hunks: [`@@ -1,${aLines.length} +1,${bLines.length} @@`, ...patchLines],
      truncated: aLines.length + bLines.length > MAX_DIFF_LINES_PER_FILE,
    };
  }

  const m = aLines.length;
  const n = bLines.length;
  const width = n + 1;
  const dp = new Uint32Array((m + 1) * width);

  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (aLines[i] === bLines[j]) {
        dp[i * width + j] = dp[(i + 1) * width + (j + 1)]! + 1;
      } else {
        const down = dp[(i + 1) * width + j]!;
        const right = dp[i * width + (j + 1)]!;
        dp[i * width + j] = down >= right ? down : right;
      }
    }
  }

  const ops: Array<{ op: ' ' | '-' | '+'; text: string; aLine: number; bLine: number }> = [];
  let i = 0;
  let j = 0;
  let insertions = 0;
  let deletions = 0;

  while (i < m && j < n) {
    if (aLines[i] === bLines[j]) {
      ops.push({ op: ' ', text: aLines[i]!, aLine: i + 1, bLine: j + 1 });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
      ops.push({ op: '-', text: aLines[i]!, aLine: i + 1, bLine: j + 1 });
      deletions += 1;
      i += 1;
    } else {
      ops.push({ op: '+', text: bLines[j]!, aLine: i + 1, bLine: j + 1 });
      insertions += 1;
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ op: '-', text: aLines[i]!, aLine: i + 1, bLine: j + 1 });
    deletions += 1;
    i += 1;
  }
  while (j < n) {
    ops.push({ op: '+', text: bLines[j]!, aLine: i + 1, bLine: j + 1 });
    insertions += 1;
    j += 1;
  }

  // Group into compact unified diff hunks with 3 lines of context
  const CONTEXT = 3;
  const changedIndices: number[] = [];
  for (let k = 0; k < ops.length; k += 1) {
    if (ops[k]!.op !== ' ') changedIndices.push(k);
  }
  if (changedIndices.length === 0) {
    return { insertions: 0, deletions: 0, hunks: [], truncated: false };
  }

  const ranges: Array<[number, number]> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - CONTEXT);
    const end = Math.min(ops.length - 1, idx + CONTEXT);
    const last = ranges.at(-1);
    if (last && start <= last[1] + 1) {
      last[1] = Math.max(last[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const outLines: string[] = [];
  let truncated = false;
  for (const [start, end] of ranges) {
    const slice = ops.slice(start, end + 1);
    const firstA = slice.find((o) => o.op !== '+')?.aLine ?? (slice[0]?.aLine ?? 1);
    const firstB = slice.find((o) => o.op !== '-')?.bLine ?? (slice[0]?.bLine ?? 1);
    const countA = slice.filter((o) => o.op !== '+').length;
    const countB = slice.filter((o) => o.op !== '-').length;
    outLines.push(`@@ -${firstA},${countA} +${firstB},${countB} @@`);
    for (const item of slice) {
      if (outLines.length >= MAX_DIFF_LINES_PER_FILE) {
        truncated = true;
        break;
      }
      outLines.push(`${item.op}${item.text}`);
    }
    if (truncated) break;
  }

  if (truncated) {
    outLines.push(`... [Diff 已截断至前 ${MAX_DIFF_LINES_PER_FILE} 行]`);
  }

  return { insertions, deletions, hunks: outLines, truncated };
}

export class CheckpointManager {
  private readonly rootDir: string;
  private readonly objectsDir: string;
  private readonly sessionsDir: string;
  private readonly fileCache = new Map<string, CachedFileBlob>();

  constructor(private readonly cwd: string, storageRootDir?: string) {
    this.rootDir = storageRootDir ? resolve(storageRootDir) : resolve(cwd, '.brainstormic', 'checkpoints');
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
    if (!existsSync(objPath)) return null;
    return readFileSync(objPath);
  }

  private manifestPath(sessionId: string, turnId: string): string {
    return join(this.sessionsDir, sessionId, `${turnId}.json`);
  }

  scanWorkspace(): WorkspaceSnapshot {
    const entries = new Map<string, CachedFileBlob>();
    const skipped: string[] = [];
    let fileCount = 0;
    let totalCachedBytes = 0;

    const walk = (dir: string): string | undefined => {
      let dirents;
      try {
        dirents = readdirSync(dir, { withFileTypes: true });
      } catch {
        return undefined;
      }

      for (const d of dirents) {
        if (d.isSymbolicLink()) continue;
        const abs = join(dir, d.name);
        if (d.isDirectory()) {
          if (IGNORED_DIRS.has(d.name)) continue;
          const abortReason = walk(abs);
          if (abortReason) return abortReason;
          continue;
        }
        if (!d.isFile()) continue;

        fileCount += 1;
        if (fileCount > MAX_SCAN_FILES) {
          return `工作区文件数超过 ${MAX_SCAN_FILES}，已自动跳过本轮文件快照`;
        }

        const rel = normalizeRelPath(this.cwd, abs);
        let st;
        try {
          st = lstatSync(abs);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        if (st.size > MAX_FILE_BYTES) {
          skipped.push(`${rel} (>2MB)`);
          continue;
        }

        const cached = this.fileCache.get(rel);
        if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
          if (totalCachedBytes + cached.content.length <= MAX_SNAPSHOT_CACHE_BYTES) {
            entries.set(rel, cached);
            totalCachedBytes += cached.content.length;
          } else {
            skipped.push(`${rel} (snapshot budget)`);
          }
          continue;
        }

        let content: Buffer;
        try {
          content = readFileSync(abs);
        } catch {
          continue;
        }
        if (isBinaryBuffer(content)) {
          skipped.push(`${rel} (binary)`);
          continue;
        }

        if (totalCachedBytes + content.length > MAX_SNAPSHOT_CACHE_BYTES) {
          skipped.push(`${rel} (snapshot budget)`);
          continue;
        }

        const blob: CachedFileBlob = {
          size: st.size,
          mtimeMs: st.mtimeMs,
          sha1: sha1Hex(content),
          content,
          lineCount: countLines(content.toString('utf-8')),
        };
        this.fileCache.set(rel, blob);
        entries.set(rel, blob);
        totalCachedBytes += content.length;
      }
      return undefined;
    };

    const skippedReason = walk(this.cwd);
    if (skippedReason) {
      return { entries: new Map(), skipped, skippedReason };
    }
    return { entries, skipped };
  }

  capturePreTurn(): WorkspaceSnapshot {
    return this.scanWorkspace();
  }

  capturePostTurn(
    sessionId: string,
    turnId: string,
    pre: WorkspaceSnapshot,
    options?: { readonly executionRootId?: string },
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

    const post = this.scanWorkspace();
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

    for (const [rel, afterBlob] of post.entries) {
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
        const delta = computeLineDiff(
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
          insertions: delta.insertions,
          deletions: delta.deletions,
        });
      }
    }

    for (const [rel, beforeBlob] of pre.entries) {
      if (post.entries.has(rel)) continue;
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
      const beforeBuf = entry.beforeHash ? this.readObject(entry.beforeHash) : Buffer.alloc(0);
      const afterBuf = entry.afterHash ? this.readObject(entry.afterHash) : Buffer.alloc(0);
      const beforeText = beforeBuf ? beforeBuf.toString('utf-8') : '';
      const afterText = afterBuf ? afterBuf.toString('utf-8') : '';
      const computed = computeLineDiff(beforeText, afterText);
      const header = [
        `--- ${entry.kind === 'added' ? '/dev/null' : `a/${entry.path}`}`,
        `+++ ${entry.kind === 'deleted' ? '/dev/null' : `b/${entry.path}`}`,
        ...computed.hunks,
      ].join('\n');
      diffs.push({
        path: entry.path,
        kind: entry.kind,
        insertions: entry.insertions,
        deletions: entry.deletions,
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
      this.fileCache.delete(entry.path);
    }

    return {
      ok: true,
      checkpointId: manifest.checkpointId,
      restoredFiles,
      protectionCheckpointId: protectionId,
    };
  }
}
