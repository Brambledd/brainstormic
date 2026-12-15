import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import type { GitDriver } from './driver.js';
import { resolveSafeWorktreePath, type GitFileEntry } from './status.js';

export const MAX_DIFF_BYTES = 512 * 1024;
export const MAX_DIFF_LINES = 4000;

export interface GitDiffResult {
  readonly fileId: string;
  readonly path: string;
  readonly oldPath?: string;
  readonly layer: 'staged' | 'unstaged';
  readonly patch: string;
  readonly binary: boolean;
  readonly truncated: boolean;
  readonly protected: boolean;
  readonly modeChanged: boolean;
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly contentFingerprint: string;
  readonly reason?: string;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 4096);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function sha256(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

function truncatePatch(raw: string): {
  readonly patch: string;
  readonly truncated: boolean;
  readonly additions: number;
  readonly deletions: number;
  readonly modeChanged: boolean;
} {
  const normalized = raw.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  let additions = 0;
  let deletions = 0;
  let modeChanged = false;
  let inHunk = false;

  for (const line of lines) {
    if (line.startsWith('old mode ') || line.startsWith('new mode ')) {
      modeChanged = true;
    } else if (line.startsWith('@@ ')) {
      inHunk = true;
    } else if (line.startsWith('diff --git ')) {
      inHunk = false;
    } else if (inHunk) {
      if (line.startsWith('+')) additions += 1;
      else if (line.startsWith('-')) deletions += 1;
    }
  }

  let truncated = false;
  let outLines = lines;
  if (lines.length > MAX_DIFF_LINES) {
    outLines = lines.slice(0, MAX_DIFF_LINES);
    truncated = true;
  }

  let out = outLines.join('\n');
  if (Buffer.byteLength(out, 'utf-8') > MAX_DIFF_BYTES) {
    // Trim cleanly along line boundaries to stay under MAX_DIFF_BYTES without splitting surrogate pairs
    const buf = Buffer.from(out, 'utf-8').subarray(0, MAX_DIFF_BYTES);
    out = buf.toString('utf-8');
    const lastNl = out.lastIndexOf('\n');
    if (lastNl > 0) out = out.slice(0, lastNl);
    truncated = true;
  }

  return { patch: out, truncated, additions, deletions, modeChanged };
}

export async function computeWorktreeFingerprint(repoRoot: string, relPath: string): Promise<string> {
  const safe = resolveSafeWorktreePath(repoRoot, relPath);
  if (!safe.ok) return `unsafe:${safe.reason}`;
  let st;
  try {
    st = lstatSync(safe.absPath);
  } catch {
    return 'missing';
  }
  if (st.isSymbolicLink()) return `symlink:${st.size}`;
  if (!st.isFile()) return `nonfile:${st.mode}`;
  if (st.size > MAX_DIFF_BYTES * 4) {
    // Still hash up to 2 MiB + size/mtime for oversized files
    return `large:${st.size}:${st.mtimeMs}`;
  }
  try {
    const content = readFileSync(safe.absPath);
    return `file:${sha256(content)}`;
  } catch {
    return 'unreadable';
  }
}

export async function readEntryDiff(
  driver: GitDriver,
  repoRoot: string,
  entry: GitFileEntry,
): Promise<GitDiffResult> {
  const base = {
    fileId: entry.fileId,
    path: entry.path,
    ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
    layer: entry.layer,
  };

  if (entry.protected) {
    return {
      ...base,
      patch: '',
      binary: false,
      truncated: false,
      protected: true,
      modeChanged: false,
      additions: null,
      deletions: null,
      contentFingerprint: 'protected',
      reason: '受保护路径或凭据文件，已屏蔽内容读取与提交',
    };
  }

  if (entry.unsafePath) {
    return {
      ...base,
      patch: '',
      binary: false,
      truncated: false,
      protected: false,
      modeChanged: false,
      additions: null,
      deletions: null,
      contentFingerprint: 'unsafe',
      reason: '路径不安全或指向仓库外部，已拒绝读取',
    };
  }

  if (entry.isSubmodule) {
    return {
      ...base,
      patch: '',
      binary: false,
      truncated: false,
      protected: false,
      modeChanged: false,
      additions: null,
      deletions: null,
      contentFingerprint: 'submodule',
      reason: '子模块变更，首版不支持直接审查或暂存',
    };
  }

  if (entry.isSymlink) {
    return {
      ...base,
      patch: '',
      binary: false,
      truncated: false,
      protected: false,
      modeChanged: false,
      additions: null,
      deletions: null,
      contentFingerprint: 'symlink',
      reason: '符号链接变更，首版不支持直接审查或暂存',
    };
  }

  if (entry.conflicted) {
    return {
      ...base,
      patch: '',
      binary: false,
      truncated: false,
      protected: false,
      modeChanged: false,
      additions: null,
      deletions: null,
      contentFingerprint: 'conflicted',
      reason: '该文件存在合并冲突，请先在外部编辑器中解决后刷新',
    };
  }

  // Untracked text file preview (never pass raw content from outside repo)
  if (entry.layer === 'unstaged' && entry.kind === 'untracked') {
    const safe = resolveSafeWorktreePath(repoRoot, entry.path);
    if (!safe.ok) {
      return {
        ...base,
        patch: '',
        binary: false,
        truncated: false,
        protected: false,
        modeChanged: false,
        additions: null,
        deletions: null,
        contentFingerprint: 'unsafe',
        reason: safe.reason,
      };
    }

    let st;
    try {
      st = lstatSync(safe.absPath);
    } catch {
      return {
        ...base,
        patch: '',
        binary: false,
        truncated: false,
        protected: false,
        modeChanged: false,
        additions: null,
        deletions: null,
        contentFingerprint: 'missing',
        reason: '文件已不存在，请刷新仓库状态',
      };
    }

    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        ...base,
        patch: '',
        binary: false,
        truncated: false,
        protected: false,
        modeChanged: false,
        additions: null,
        deletions: null,
        contentFingerprint: 'nonfile',
        reason: '非普通文本文件，无法预览或暂存',
      };
    }

    if (st.size > MAX_DIFF_BYTES) {
      return {
        ...base,
        patch: '',
        binary: false,
        truncated: true,
        protected: false,
        modeChanged: false,
        additions: null,
        deletions: null,
        contentFingerprint: `oversize:${st.size}:${st.mtimeMs}`,
        reason: `新文件体积 (${Math.round(st.size / 1024)} KiB) 超过 512 KiB 审查上限`,
      };
    }

    const buf = readFileSync(safe.absPath);
    const fingerprint = `file:${sha256(buf)}`;
    if (isBinaryBuffer(buf)) {
      return {
        ...base,
        patch: '',
        binary: true,
        truncated: false,
        protected: false,
        modeChanged: false,
        additions: null,
        deletions: null,
        contentFingerprint: fingerprint,
        reason: '二进制新文件，不支持文本差异审查与页面暂存',
      };
    }

    const rawText = buf.toString('utf-8').replace(/\r\n/g, '\n');
    const textLines = rawText === '' ? [] : rawText.split('\n');
    if (textLines.length > 0 && textLines.at(-1) === '') textLines.pop();
    const header = `--- /dev/null\n+++ b/${entry.path}`;
    const body =
      textLines.length === 0
        ? ''
        : `@@ -0,0 +1,${textLines.length} @@\n${textLines.map((l) => `+${l}`).join('\n')}`;
    const combined = body ? `${header}\n${body}` : `${header}\n(空文件)`;
    const truncatedResult = truncatePatch(combined);

    return {
      ...base,
      patch: truncatedResult.patch,
      binary: false,
      truncated: truncatedResult.truncated,
      protected: false,
      modeChanged: false,
      additions: textLines.length,
      deletions: 0,
      contentFingerprint: fingerprint,
      ...(truncatedResult.truncated ? { reason: '新文件行数超过 4000 行上限，仅预览前段内容' } : {}),
    };
  }

  const paths = entry.oldPath ? [entry.oldPath, entry.path] : [entry.path];
  const args = [
    '--literal-pathspecs',
    'diff',
    ...(entry.layer === 'staged' ? ['--cached'] : []),
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    ...(entry.oldPath ? ['-M'] : []),
    '--',
    ...paths,
  ];

  const diffRes = await driver.run({
    cwd: repoRoot,
    args,
    maxOutputBytes: MAX_DIFF_BYTES * 2,
  });

  if (diffRes.timedOut || diffRes.exitCode !== 0) {
    return {
      ...base,
      patch: '',
      binary: false,
      truncated: false,
      protected: false,
      modeChanged: false,
      additions: null,
      deletions: null,
      contentFingerprint: 'error',
      reason: diffRes.timedOut ? '读取差异超时' : diffRes.stderr || '读取文件差异失败',
    };
  }

  const rawText = diffRes.stdout.toString('utf-8');
  const worktreeFp =
    entry.layer === 'unstaged'
      ? await computeWorktreeFingerprint(repoRoot, entry.path)
      : `index:${entry.indexHash ?? ''}`;
  const fingerprint = `${worktreeFp}:${sha256(diffRes.stdout)}`;

  if (/^(?:GIT binary patch|Binary files .* differ)/m.test(rawText) || isBinaryBuffer(diffRes.stdout)) {
    return {
      ...base,
      patch: '',
      binary: true,
      truncated: false,
      protected: false,
      modeChanged: false,
      additions: null,
      deletions: null,
      contentFingerprint: fingerprint,
      reason: '二进制文件变更，不支持文本差异审查与页面暂存',
    };
  }

  const parsed = truncatePatch(rawText);
  const totalTruncated = diffRes.truncated || parsed.truncated;

  return {
    ...base,
    patch: parsed.patch,
    binary: false,
    truncated: totalTruncated,
    protected: false,
    modeChanged: parsed.modeChanged,
    additions: entry.additions ?? parsed.additions,
    deletions: entry.deletions ?? parsed.deletions,
    contentFingerprint: fingerprint,
    ...(totalTruncated ? { reason: '差异内容超过 512 KiB / 4000 行上限，禁止基于截断内容写入' } : {}),
  };
}
