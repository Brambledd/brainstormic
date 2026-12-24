import { createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { GitDriver } from './driver.js';

export type GitAvailability = 'ready' | 'no-git' | 'not-repo' | 'subdir' | 'bare' | 'error';

export type GitLayer = 'staged' | 'unstaged';

export type GitFileKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'typechange' | 'untracked' | 'conflicted';

export type GitOperationKind = 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'bisect' | null;

export interface GitFileEntry {
  readonly fileId: string;
  readonly layer: GitLayer;
  readonly path: string;
  readonly oldPath?: string;
  readonly kind: GitFileKind;
  readonly statusCode: string;
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly indexHash?: string;
  readonly indexMode?: string;
  readonly headHash?: string;
  readonly isSubmodule: boolean;
  readonly isSymlink: boolean;
  readonly conflicted: boolean;
  readonly protected: boolean;
  readonly unsafePath: boolean;
}

export interface GitStatusCounts {
  readonly staged: number;
  readonly unstaged: number;
  readonly untracked: number;
  readonly conflicted: number;
  readonly totalEntries: number;
  readonly uniqueFiles: number;
  readonly protectedStaged: number;
}

export interface GitRepoProbe {
  readonly availability: GitAvailability;
  readonly repoRoot?: string;
  readonly gitDir?: string;
  readonly reason?: string;
  readonly operation: GitOperationKind;
}

export interface GitStatusSnapshot {
  readonly availability: GitAvailability;
  readonly reason?: string;
  readonly repoId: string;
  readonly repoRoot?: string;
  readonly branch: string | null;
  readonly headOid: string | null;
  readonly unborn: boolean;
  readonly detached: boolean;
  readonly upstream: string | null;
  readonly remotes: readonly string[];
  readonly ahead: number | null;
  readonly behind: number | null;
  readonly operation: GitOperationKind;
  readonly revision: string;
  readonly counts: GitStatusCounts;
  readonly files: readonly GitFileEntry[];
  readonly truncated: boolean;
  readonly protectedStagedPaths: readonly string[];
  readonly fetchedAt: number;
}

export const MAX_GIT_STATUS_FILES = 2000;

const SAFE_ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template|dist)$/i;
const PROTECTED_FILENAMES = new Set([
  '.npmrc',
  '.pypirc',
  '.netrc',
  'credentials.json',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
]);

export function normalizePosixPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function isProtectedPath(relPath: string): boolean {
  const norm = normalizePosixPath(relPath).toLowerCase();
  if (!norm) return true;
  const segments = norm.split('/').filter(Boolean);
  if (segments.length === 0) return true;

  if (segments.includes('.git') || segments.includes('.brainstormic') || segments.includes('.stormic')) {
    return true;
  }

  const base = segments[segments.length - 1] ?? '';
  if (segments.length === 1 && /^(?:brain)?stormic\.config(?:\.[^/]+)?\.json$/i.test(base)) {
    return true;
  }
  if (/^\.(?:brain)?stormic-.*\.tmp$/.test(base)) return true;
  if ((base === '.env' || base.startsWith('.env.')) && !SAFE_ENV_TEMPLATE_RE.test(base)) {
    return true;
  }
  if (PROTECTED_FILENAMES.has(base)) {
    return true;
  }
  if (/\.(?:pem|key|p12|pfx|kdbx)$/i.test(base)) {
    return true;
  }
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i.test(base) && !base.endsWith('.pub')) {
    return true;
  }
  return false;
}

export function isSafeRepoRelativePath(relPath: string): boolean {
  if (!relPath || typeof relPath !== 'string') return false;
  if (relPath.includes('\0') || /[\r\n]/.test(relPath)) return false;
  const norm = relPath.replace(/\\/g, '/');
  if (norm.startsWith('/') || /^[a-zA-Z]:/.test(norm)) return false;
  if (isAbsolute(relPath)) return false;
  const parts = norm.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return false;
  }
  return true;
}

export function resolveSafeWorktreePath(
  repoRoot: string,
  relPath: string,
): { readonly ok: true; readonly absPath: string; readonly isSymlink: boolean } | { readonly ok: false; readonly reason: string } {
  if (!isSafeRepoRelativePath(relPath)) {
    return { ok: false, reason: '路径不安全或包含越界片段' };
  }
  const absRoot = resolve(repoRoot);
  const absTarget = resolve(absRoot, relPath);
  const rel = relative(absRoot, absTarget);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, reason: '路径逃逸出了仓库根目录' };
  }

  // Walk each existing segment to reject symlinks/junctions pointing outside the repo.
  const parts = relPath.replace(/\\/g, '/').split('/');
  let cur = absRoot;
  let isSymlink = false;
  for (let i = 0; i < parts.length; i += 1) {
    cur = join(cur, parts[i]!);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      // Missing path on disk (e.g. deleted file) is fine once syntax checks passed.
      break;
    }
    if (st.isSymbolicLink()) {
      isSymlink = true;
      try {
        const real = realpathSync(cur);
        const realRoot = realpathSync(absRoot);
        const realRel = relative(realRoot, real);
        if (realRel.startsWith('..') || isAbsolute(realRel)) {
          return { ok: false, reason: '符号链接指向仓库外部，已拒绝读取' };
        }
      } catch {
        return { ok: false, reason: '符号链接目标不可解析，已拒绝读取' };
      }
      // Do not follow symlinks further when inspecting worktree text
      if (i < parts.length - 1) {
        return { ok: false, reason: '路径经过符号链接目录，已拒绝读取' };
      }
    }
  }

  return { ok: true, absPath: absTarget, isSymlink };
}

function normalizeComparablePath(p: string): string {
  try {
    const real = realpathSync.native ? realpathSync.native(p) : realpathSync(p);
    const cleaned = real.replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
  } catch {
    const cleaned = resolve(p).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
  }
}

export function makeFileId(layer: GitLayer, path: string, oldPath?: string): string {
  return createHash('sha256')
    .update(`${layer}\0${path}\0${oldPath ?? ''}`)
    .digest('hex')
    .slice(0, 16);
}

export function detectGitOperation(gitDir: string): GitOperationKind {
  if (!gitDir || !existsSync(gitDir)) return null;
  if (existsSync(join(gitDir, 'MERGE_HEAD'))) return 'merge';
  if (
    existsSync(join(gitDir, 'REBASE_HEAD')) ||
    existsSync(join(gitDir, 'rebase-merge')) ||
    existsSync(join(gitDir, 'rebase-apply'))
  ) {
    return 'rebase';
  }
  if (existsSync(join(gitDir, 'CHERRY_PICK_HEAD'))) return 'cherry-pick';
  if (existsSync(join(gitDir, 'REVERT_HEAD'))) return 'revert';
  if (existsSync(join(gitDir, 'BISECT_LOG'))) return 'bisect';
  return null;
}

export async function probeRepository(driver: GitDriver, cwd: string): Promise<GitRepoProbe> {
  const res = await driver.run({
    cwd,
    args: ['rev-parse', '--show-toplevel', '--git-dir', '--is-bare-repository'],
  });

  if (res.spawnErrorCode === 'ENOENT') {
    return {
      availability: 'no-git',
      reason: '系统未安装 Git 或不在 PATH 中',
      operation: null,
    };
  }

  if (res.timedOut) {
    return {
      availability: 'error',
      reason: '探测 Git 仓库状态超时',
      operation: null,
    };
  }

  if (res.exitCode !== 0) {
    const msg = res.stderr.toLowerCase();
    if (msg.includes('not a git repository') || msg.includes('not in a git directory')) {
      return {
        availability: 'not-repo',
        reason: '当前工作区不是 Git 仓库（首期不自动执行 git init）',
        operation: null,
      };
    }
    if (msg.includes('must be run in a work tree')) {
      return {
        availability: 'bare',
        reason: '当前目录是裸仓库 (bare)，不支持工作区审查与提交',
        operation: null,
      };
    }
    return {
      availability: 'error',
      reason: res.stderr || '无法读取当前目录的 Git 信息',
      operation: null,
    };
  }

  const lines = res.stdout.toString('utf-8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const toplevelRaw = lines[0];
  const gitDirRaw = lines[1];
  const isBareRaw = lines[2];

  if (isBareRaw === 'true') {
    return {
      availability: 'bare',
      reason: '当前目录是裸仓库 (bare)，不支持工作区审查与提交',
      operation: null,
    };
  }

  if (!toplevelRaw) {
    return {
      availability: 'not-repo',
      reason: '未能定位 Git 仓库根目录',
      operation: null,
    };
  }

  const normCwd = normalizeComparablePath(cwd);
  const normTop = normalizeComparablePath(toplevelRaw);
  if (normCwd !== normTop) {
    return {
      availability: 'subdir',
      repoRoot: resolve(toplevelRaw),
      reason: `当前工作区位于仓库子目录，请从仓库根目录 (${toplevelRaw}) 启动 Stormic`,
      operation: null,
    };
  }

  const repoRoot = resolve(toplevelRaw);
  const gitDir = gitDirRaw ? resolve(repoRoot, gitDirRaw) : join(repoRoot, '.git');
  const operation = detectGitOperation(gitDir);

  return {
    availability: 'ready',
    repoRoot,
    gitDir,
    operation,
  };
}

function splitFirstNFields(line: string, count: number): { readonly fields: string[]; readonly rest: string } | null {
  const fields: string[] = [];
  let cursor = 0;
  for (let i = 0; i < count; i += 1) {
    const spaceIdx = line.indexOf(' ', cursor);
    if (spaceIdx === -1) return null;
    fields.push(line.slice(cursor, spaceIdx));
    cursor = spaceIdx + 1;
  }
  return { fields, rest: line.slice(cursor) };
}

function codeToKind(code: string): GitFileKind {
  switch (code) {
    case 'A':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    case 'T':
      return 'typechange';
    case '?':
      return 'untracked';
    default:
      return 'modified';
  }
}

export function parseNumstatZ(buf: Buffer): Map<string, { readonly additions: number | null; readonly deletions: number | null }> {
  const map = new Map<string, { readonly additions: number | null; readonly deletions: number | null }>();
  if (!buf || buf.length === 0) return map;

  const tokens = buf.toString('utf-8').split('\0');
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    i += 1;
    if (!tok) continue;
    const firstTab = tok.indexOf('\t');
    const secondTab = firstTab === -1 ? -1 : tok.indexOf('\t', firstTab + 1);
    if (firstTab === -1 || secondTab === -1) continue;

    const addStr = tok.slice(0, firstTab);
    const delStr = tok.slice(firstTab + 1, secondTab);
    const tail = tok.slice(secondTab + 1);
    const additions = addStr === '-' ? null : Number.isFinite(Number(addStr)) ? Number(addStr) : null;
    const deletions = delStr === '-' ? null : Number.isFinite(Number(delStr)) ? Number(delStr) : null;

    if (tail === '') {
      // Rename/copy format in `-z`: `<add>\t<del>\t\0<origPath>\0<newPath>\0`
      const origPath = tokens[i] ?? '';
      const newPath = tokens[i + 1] ?? '';
      i += 2;
      if (newPath) {
        map.set(newPath, { additions, deletions });
      } else if (origPath) {
        map.set(origPath, { additions, deletions });
      }
    } else {
      map.set(tail, { additions, deletions });
    }
  }
  return map;
}

export interface ParsedPorcelainV2 {
  readonly branch: string | null;
  readonly headOid: string | null;
  readonly unborn: boolean;
  readonly detached: boolean;
  readonly upstream: string | null;
  readonly ahead: number | null;
  readonly behind: number | null;
  readonly files: GitFileEntry[];
  readonly truncated: boolean;
}

export function parsePorcelainV2Z(
  buf: Buffer,
  repoRoot: string,
  stagedStats?: ReadonlyMap<string, { readonly additions: number | null; readonly deletions: number | null }>,
  unstagedStats?: ReadonlyMap<string, { readonly additions: number | null; readonly deletions: number | null }>,
): ParsedPorcelainV2 {
  let branch: string | null = null;
  let headOid: string | null = null;
  let unborn = false;
  let detached = false;
  let upstream: string | null = null;
  let ahead: number | null = null;
  let behind: number | null = null;
  const files: GitFileEntry[] = [];
  let truncated = false;

  // Split buffer on NUL bytes cleanly so filenames with non-ASCII chars stay exact UTF-8.
  const records: string[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0) {
      records.push(buf.subarray(start, i).toString('utf-8'));
      start = i + 1;
    }
  }
  if (start < buf.length) {
    records.push(buf.subarray(start).toString('utf-8'));
  }

  let idx = 0;
  while (idx < records.length) {
    const rec = records[idx]!;
    idx += 1;
    if (!rec) continue;

    if (rec.startsWith('# ')) {
      if (rec.startsWith('# branch.oid ')) {
        const oid = rec.slice('# branch.oid '.length).trim();
        if (oid === '(initial)') {
          headOid = null;
          unborn = true;
        } else {
          headOid = oid;
        }
      } else if (rec.startsWith('# branch.head ')) {
        const head = rec.slice('# branch.head '.length).trim();
        if (head === '(detached)') {
          detached = true;
          branch = '(detached)';
        } else {
          branch = head;
        }
      } else if (rec.startsWith('# branch.upstream ')) {
        upstream = rec.slice('# branch.upstream '.length).trim() || null;
      } else if (rec.startsWith('# branch.ab ')) {
        const ab = /^\+(\d+)\s+-(\d+)$/.exec(rec.slice('# branch.ab '.length).trim());
        if (ab) {
          ahead = Number(ab[1]);
          behind = Number(ab[2]);
        }
      }
      continue;
    }

    const pushEntry = (entry: GitFileEntry) => {
      if (files.length >= MAX_GIT_STATUS_FILES) {
        truncated = true;
        return;
      }
      files.push(entry);
    };

    if (rec.startsWith('1 ')) {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const parsed = splitFirstNFields(rec, 8);
      if (!parsed) continue;
      const [, xy, sub, , mI, mW, hH, hI] = parsed.fields;
      const path = parsed.rest;
      const x = xy?.[0] ?? '.';
      const y = xy?.[1] ?? '.';
      const isSubmodule = Boolean(sub?.startsWith('S'));
      const safeCheck = resolveSafeWorktreePath(repoRoot, path);
      const unsafePath = !safeCheck.ok;
      const prot = isProtectedPath(path);

      if (x !== '.') {
        const st = stagedStats?.get(path);
        pushEntry({
          fileId: makeFileId('staged', path),
          layer: 'staged',
          path,
          kind: codeToKind(x),
          statusCode: x,
          additions: st ? st.additions : null,
          deletions: st ? st.deletions : null,
          indexHash: hI,
          indexMode: mI,
          headHash: hH,
          isSubmodule,
          isSymlink: mI === '120000' || (safeCheck.ok && safeCheck.isSymlink),
          conflicted: false,
          protected: prot,
          unsafePath,
        });
      }
      if (y !== '.') {
        const st = unstagedStats?.get(path);
        pushEntry({
          fileId: makeFileId('unstaged', path),
          layer: 'unstaged',
          path,
          kind: codeToKind(y),
          statusCode: y,
          additions: st ? st.additions : null,
          deletions: st ? st.deletions : null,
          indexHash: hI,
          indexMode: mI,
          headHash: hH,
          isSubmodule,
          isSymlink: mW === '120000' || (safeCheck.ok && safeCheck.isSymlink),
          conflicted: false,
          protected: prot,
          unsafePath,
        });
      }
    } else if (rec.startsWith('2 ')) {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <Xscore> <path>\0<origPath>
      const parsed = splitFirstNFields(rec, 9);
      const origPath = records[idx] ?? '';
      idx += 1;
      if (!parsed) continue;
      const [, xy, sub, , mI, mW, hH, hI] = parsed.fields;
      const path = parsed.rest;
      const x = xy?.[0] ?? '.';
      const y = xy?.[1] ?? '.';
      const isSubmodule = Boolean(sub?.startsWith('S'));
      const safeNew = resolveSafeWorktreePath(repoRoot, path);
      const safeOld = origPath ? isSafeRepoRelativePath(origPath) : true;
      const unsafePath = !safeNew.ok || !safeOld;
      const prot = isProtectedPath(path) || (origPath ? isProtectedPath(origPath) : false);

      if (x !== '.') {
        const st = stagedStats?.get(path);
        pushEntry({
          fileId: makeFileId('staged', path, origPath),
          layer: 'staged',
          path,
          ...(origPath ? { oldPath: origPath } : {}),
          kind: codeToKind(x),
          statusCode: x,
          additions: st ? st.additions : null,
          deletions: st ? st.deletions : null,
          indexHash: hI,
          indexMode: mI,
          headHash: hH,
          isSubmodule,
          isSymlink: mI === '120000' || (safeNew.ok && safeNew.isSymlink),
          conflicted: false,
          protected: prot,
          unsafePath,
        });
      }
      if (y !== '.') {
        const st = unstagedStats?.get(path);
        pushEntry({
          fileId: makeFileId('unstaged', path),
          layer: 'unstaged',
          path,
          kind: codeToKind(y),
          statusCode: y,
          additions: st ? st.additions : null,
          deletions: st ? st.deletions : null,
          indexHash: hI,
          indexMode: mI,
          headHash: hH,
          isSubmodule,
          isSymlink: mW === '120000' || (safeNew.ok && safeNew.isSymlink),
          conflicted: false,
          protected: prot,
          unsafePath,
        });
      }
    } else if (rec.startsWith('u ')) {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const parsed = splitFirstNFields(rec, 10);
      if (!parsed) continue;
      const [, xy, sub, , , , mW, , , h3] = parsed.fields;
      const path = parsed.rest;
      const isSubmodule = Boolean(sub?.startsWith('S'));
      const safeCheck = resolveSafeWorktreePath(repoRoot, path);
      pushEntry({
        fileId: makeFileId('unstaged', path),
        layer: 'unstaged',
        path,
        kind: 'conflicted',
        statusCode: xy || 'UU',
        additions: null,
        deletions: null,
        indexHash: h3,
        indexMode: mW,
        isSubmodule,
        isSymlink: mW === '120000' || (safeCheck.ok && safeCheck.isSymlink),
        conflicted: true,
        protected: isProtectedPath(path),
        unsafePath: !safeCheck.ok,
      });
    } else if (rec.startsWith('? ')) {
      const path = rec.slice(2);
      const safeCheck = resolveSafeWorktreePath(repoRoot, path);
      pushEntry({
        fileId: makeFileId('unstaged', path),
        layer: 'unstaged',
        path,
        kind: 'untracked',
        statusCode: '?',
        additions: null,
        deletions: null,
        isSubmodule: false,
        isSymlink: safeCheck.ok && safeCheck.isSymlink,
        conflicted: false,
        protected: isProtectedPath(path),
        unsafePath: !safeCheck.ok,
      });
    }
  }

  return {
    branch,
    headOid,
    unborn,
    detached,
    upstream,
    ahead,
    behind,
    files,
    truncated,
  };
}

export async function readRepositoryStatus(driver: GitDriver, cwd: string): Promise<GitStatusSnapshot> {
  const repoId = createHash('sha256').update(normalizeComparablePath(cwd)).digest('hex').slice(0, 12);
  const probe = await probeRepository(driver, cwd);
  const fetchedAt = Date.now();

  if (probe.availability !== 'ready' || !probe.repoRoot) {
    const rev = createHash('sha256')
      .update(`${probe.availability}\0${probe.reason ?? ''}\0${repoId}`)
      .digest('hex')
      .slice(0, 16);
    return {
      availability: probe.availability,
      ...(probe.reason ? { reason: probe.reason } : {}),
      repoId,
      ...(probe.repoRoot ? { repoRoot: probe.repoRoot } : {}),
      branch: null,
      headOid: null,
      unborn: false,
      detached: false,
      upstream: null,
      remotes: [],
      ahead: null,
      behind: null,
      operation: probe.operation,
      revision: rev,
      counts: {
        staged: 0,
        unstaged: 0,
        untracked: 0,
        conflicted: 0,
        totalEntries: 0,
        uniqueFiles: 0,
        protectedStaged: 0,
      },
      files: [],
      truncated: false,
      protectedStagedPaths: [],
      fetchedAt,
    };
  }

  const repoRoot = probe.repoRoot;
  const [statusRes, cachedStatRes, unstagedStatRes, remoteRes] = await Promise.all([
    driver.run({ cwd: repoRoot, args: ['status', '--porcelain=v2', '--branch', '-z', '-uall'] }),
    driver.run({ cwd: repoRoot, args: ['diff', '--cached', '--numstat', '-z'] }),
    driver.run({ cwd: repoRoot, args: ['diff', '--numstat', '-z'] }),
    driver.run({ cwd: repoRoot, args: ['remote'] }),
  ]);

  if (statusRes.exitCode !== 0) {
    return {
      availability: 'error',
      reason: statusRes.stderr || '执行 git status 失败',
      repoId,
      repoRoot,
      branch: null,
      headOid: null,
      unborn: false,
      detached: false,
      upstream: null,
      remotes: [],
      ahead: null,
      behind: null,
      operation: probe.operation,
      revision: createHash('sha256').update(`error\0${statusRes.stderr}`).digest('hex').slice(0, 16),
      counts: {
        staged: 0,
        unstaged: 0,
        untracked: 0,
        conflicted: 0,
        totalEntries: 0,
        uniqueFiles: 0,
        protectedStaged: 0,
      },
      files: [],
      truncated: false,
      protectedStagedPaths: [],
      fetchedAt,
    };
  }

  const remotes =
    remoteRes.exitCode === 0
      ? [...new Set(remoteRes.stdout.toString('utf-8').split(/\r?\n/).map((r) => r.trim()).filter(Boolean))]
      : [];

  const stagedStats = cachedStatRes.exitCode === 0 ? parseNumstatZ(cachedStatRes.stdout) : undefined;
  const unstagedStats = unstagedStatRes.exitCode === 0 ? parseNumstatZ(unstagedStatRes.stdout) : undefined;
  const parsed = parsePorcelainV2Z(statusRes.stdout, repoRoot, stagedStats, unstagedStats);

  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  let conflicted = 0;
  const uniquePaths = new Set<string>();
  const protectedStagedPaths: string[] = [];

  for (const f of parsed.files) {
    uniquePaths.add(f.path);
    if (f.conflicted) conflicted += 1;
    else if (f.layer === 'staged') {
      staged += 1;
      if (f.protected) protectedStagedPaths.push(f.path);
    } else if (f.kind === 'untracked') untracked += 1;
    else unstaged += 1;
  }

  const revision = createHash('sha256')
    .update(
      JSON.stringify({
        availability: 'ready',
        repoId,
        branch: parsed.branch,
        headOid: parsed.headOid,
        unborn: parsed.unborn,
        detached: parsed.detached,
        upstream: parsed.upstream,
        remotes,
        ahead: parsed.ahead,
        behind: parsed.behind,
        operation: probe.operation,
        truncated: parsed.truncated,
        files: parsed.files.map((f) => [
          f.fileId,
          f.statusCode,
          f.indexHash,
          f.headHash,
          f.additions,
          f.deletions,
          f.conflicted,
        ]),
      }),
    )
    .digest('hex')
    .slice(0, 16);

  return {
    availability: 'ready',
    repoId,
    repoRoot,
    branch: parsed.branch,
    headOid: parsed.headOid,
    unborn: parsed.unborn,
    detached: parsed.detached,
    upstream: parsed.upstream,
    remotes,
    ahead: parsed.ahead,
    behind: parsed.behind,
    operation: probe.operation,
    revision,
    counts: {
      staged,
      unstaged,
      untracked,
      conflicted,
      totalEntries: parsed.files.length,
      uniqueFiles: uniquePaths.size,
      protectedStaged: protectedStagedPaths.length,
    },
    files: parsed.files,
    truncated: parsed.truncated,
    protectedStagedPaths,
    fetchedAt,
  };
}
