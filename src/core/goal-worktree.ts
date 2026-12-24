import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitDriver } from './git/driver.js';

export interface ExperimentWorktreeEligibility {
  readonly eligible: boolean;
  readonly reason?: string;
  readonly repoRoot?: string;
  readonly baseBranch?: string;
  readonly baseOid?: string;
}

export interface CreatedExperimentWorktree {
  readonly expId: string;
  readonly repoRoot: string;
  readonly path: string;
  readonly branch: string;
  readonly baseOid: string;
}

export interface FinalizedExperimentSnapshot {
  readonly candidateOid: string;
  readonly changedFiles: number;
  readonly files: string[];
  readonly diffStat: string;
}

export interface PromoteExperimentResult {
  readonly ok: boolean;
  readonly mergedOid?: string;
  readonly strategy?: 'ff-only' | 'cherry-pick' | 'noop';
  readonly reason?: string;
}

const COMMIT_AUTHOR_ARGS = ['-c', 'user.name=Stormic', '-c', 'user.email=stormic@local'];

function safeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48) || 'exp';
}

export function resolveExperimentWorktreePath(repoRoot: string, goalId: string, expId: string): string {
  const hash = createHash('sha256').update(repoRoot).digest('hex').slice(0, 10);
  return join(tmpdir(), `brainstormic-exp-${hash}`, safeSegment(goalId), safeSegment(expId));
}

function isUserDirtyStatus(porcelainOutput: string): boolean {
  for (const rawLine of porcelainOutput.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    // Porcelain format: XY <path> (or XY <orig> -> <dest>)
    const pathPart = rawLine.slice(3).trim().replace(/^"/, '');
    if (/^\.(?:brain)?stormic(?:\/|$)/i.test(pathPart)) continue;
    return true;
  }
  return false;
}

export async function checkExperimentWorktreeEligibility(
  cwd: string,
  driver = new GitDriver(),
): Promise<ExperimentWorktreeEligibility> {
  const top = await driver.run({ cwd, args: ['rev-parse', '--show-toplevel'] });
  if (top.exitCode !== 0) {
    return { eligible: false, reason: '当前目录不是 Git 仓库，自动降级为串行写锁模式。' };
  }
  const repoRoot = top.stdout.toString('utf-8').trim();
  const head = await driver.run({ cwd: repoRoot, args: ['rev-parse', 'HEAD'] });
  if (head.exitCode !== 0) {
    return { eligible: false, reason: '当前 Git 仓库尚无初始提交，自动降级为串行写锁模式。' };
  }
  const baseOid = head.stdout.toString('utf-8').trim();
  const status = await driver.run({ cwd: repoRoot, args: ['status', '--porcelain'] });
  if (status.exitCode !== 0) {
    return { eligible: false, reason: '无法检查主工作区 Git 状态，自动降级为串行写锁模式。' };
  }
  if (isUserDirtyStatus(status.stdout.toString('utf-8'))) {
    return { eligible: false, reason: '主工作区存在未提交改动，为避免基线偏差自动降级为串行写锁模式。' };
  }
  const branchRes = await driver.run({ cwd: repoRoot, args: ['rev-parse', '--abbrev-ref', 'HEAD'] });
  const baseBranch = branchRes.exitCode === 0 ? branchRes.stdout.toString('utf-8').trim() : 'HEAD';
  return { eligible: true, repoRoot, baseBranch, baseOid };
}

export async function createExperimentWorktree(params: {
  readonly repoRoot: string;
  readonly goalId: string;
  readonly expId: string;
  readonly baseOid: string;
  readonly driver?: GitDriver;
}): Promise<CreatedExperimentWorktree> {
  const driver = params.driver ?? new GitDriver();
  const wtPath = resolveExperimentWorktreePath(params.repoRoot, params.goalId, params.expId);
  const branch = `bs-exp/${safeSegment(params.goalId)}/${safeSegment(params.expId)}`;

  mkdirSync(join(wtPath, '..'), { recursive: true });
  if (existsSync(wtPath)) {
    await driver.run({ cwd: params.repoRoot, args: ['worktree', 'remove', '--force', wtPath], isWrite: true });
    rmSync(wtPath, { recursive: true, force: true });
  }
  // Delete stale branch with same name if any
  await driver.run({ cwd: params.repoRoot, args: ['branch', '-D', branch], isWrite: true });

  const added = await driver.run({
    cwd: params.repoRoot,
    args: ['worktree', 'add', '-b', branch, wtPath, params.baseOid],
    isWrite: true,
  });
  if (added.exitCode !== 0) {
    throw new Error(`创建隔离实验工作树失败：${added.stderr || 'git worktree add 失败'}`);
  }
  return {
    expId: params.expId,
    repoRoot: params.repoRoot,
    path: wtPath,
    branch,
    baseOid: params.baseOid,
  };
}

export async function finalizeExperimentWorktree(params: {
  readonly worktreePath: string;
  readonly expId: string;
  readonly title: string;
  readonly baseOid: string;
  readonly driver?: GitDriver;
}): Promise<FinalizedExperimentSnapshot> {
  const driver = params.driver ?? new GitDriver();
  const status = await driver.run({ cwd: params.worktreePath, args: ['status', '--porcelain'] });
  const dirty = status.exitCode === 0 && isUserDirtyStatus(status.stdout.toString('utf-8'));

  if (dirty) {
    const addRes = await driver.run({
      cwd: params.worktreePath,
      args: ['add', '-A', '--', '.', ':!.brainstormic', ':!.stormic', ':!brainstormic.config*.json', ':!stormic.config*.json', ':!.stormic-*.tmp', ':!.brainstormic-*.tmp'],
      isWrite: true,
    });
    if (addRes.exitCode !== 0) {
      throw new Error(`实验 ${params.expId} 暂存改动失败：${addRes.stderr}`);
    }
    const safeTitle = params.title.replace(/[\r\n]+/g, ' ').trim().slice(0, 72) || params.expId;
    const commitRes = await driver.run({
      cwd: params.worktreePath,
      args: [...COMMIT_AUTHOR_ARGS, 'commit', '-m', `exp(${params.expId}): ${safeTitle}`],
      isWrite: true,
    });
    if (commitRes.exitCode !== 0) {
      throw new Error(`实验 ${params.expId} 归档提交失败：${commitRes.stderr}`);
    }
  }

  const headRes = await driver.run({ cwd: params.worktreePath, args: ['rev-parse', 'HEAD'] });
  const candidateOid = headRes.exitCode === 0 ? headRes.stdout.toString('utf-8').trim() : params.baseOid;
  if (candidateOid === params.baseOid) {
    return { candidateOid, changedFiles: 0, files: [], diffStat: '无文件改动' };
  }

  const namesRes = await driver.run({
    cwd: params.worktreePath,
    args: ['diff', '--name-only', `${params.baseOid}..${candidateOid}`],
  });
  const files = namesRes.exitCode === 0
    ? namesRes.stdout.toString('utf-8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    : [];
  const statRes = await driver.run({
    cwd: params.worktreePath,
    args: ['diff', '--shortstat', `${params.baseOid}..${candidateOid}`],
  });
  const diffStat = statRes.exitCode === 0 ? statRes.stdout.toString('utf-8').trim() : `${files.length} 个文件改动`;

  return {
    candidateOid,
    changedFiles: files.length,
    files,
    diffStat: diffStat || `${files.length} 个文件改动`,
  };
}

export async function getExperimentDiff(params: {
  readonly cwd: string;
  readonly baseOid: string;
  readonly candidateOid: string;
  readonly driver?: GitDriver;
}): Promise<{ readonly ok: boolean; readonly diff?: string; readonly error?: string }> {
  const driver = params.driver ?? new GitDriver();
  if (params.baseOid === params.candidateOid) {
    return { ok: true, diff: '（该候选实验相对基线无文件改动）' };
  }
  const res = await driver.run({
    cwd: params.cwd,
    args: ['diff', `${params.baseOid}..${params.candidateOid}`],
  });
  if (res.exitCode !== 0) {
    return { ok: false, error: res.stderr || '无法读取实验差异' };
  }
  const raw = res.stdout.toString('utf-8');
  return {
    ok: true,
    diff: raw.length > 64_000 ? `${raw.slice(0, 64_000)}\n...（差异过长已截断）` : raw,
  };
}

/**
 * Safely promote a committed experiment candidate onto the primary workspace mainline.
 * - Refuses if primary workspace has uncommitted changes.
 * - Prefers fast-forward (`merge --ff-only`); falls back to `cherry-pick` when mainline
 *   moved ahead cleanly, aborting cleanly on any conflict so primary is never corrupted.
 */
export async function promoteExperimentToMainline(params: {
  readonly cwd: string;
  readonly candidateOid: string;
  readonly baseOid?: string;
  readonly driver?: GitDriver;
}): Promise<PromoteExperimentResult> {
  const driver = params.driver ?? new GitDriver();
  const status = await driver.run({ cwd: params.cwd, args: ['status', '--porcelain'] });
  if (status.exitCode !== 0) {
    return { ok: false, reason: '无法读取主工作区 Git 状态。' };
  }
  if (isUserDirtyStatus(status.stdout.toString('utf-8'))) {
    return { ok: false, reason: '主工作区存在未提交改动，拒绝自动合并候选实验。请先提交或清理主工作区。' };
  }

  const headBefore = await driver.run({ cwd: params.cwd, args: ['rev-parse', 'HEAD'] });
  const currentHead = headBefore.exitCode === 0 ? headBefore.stdout.toString('utf-8').trim() : '';
  if (currentHead === params.candidateOid || (params.baseOid && params.baseOid === params.candidateOid)) {
    return { ok: true, mergedOid: currentHead, strategy: 'noop' };
  }

  const ff = await driver.run({
    cwd: params.cwd,
    args: ['merge', '--ff-only', params.candidateOid],
    isWrite: true,
  });
  if (ff.exitCode === 0) {
    const after = await driver.run({ cwd: params.cwd, args: ['rev-parse', 'HEAD'] });
    return { ok: true, mergedOid: after.stdout.toString('utf-8').trim(), strategy: 'ff-only' };
  }

  // Mainline moved forward (e.g., another experiment was already promoted); try clean cherry-pick
  const cp = await driver.run({
    cwd: params.cwd,
    args: [...COMMIT_AUTHOR_ARGS, 'cherry-pick', params.candidateOid],
    isWrite: true,
  });
  if (cp.exitCode === 0) {
    const after = await driver.run({ cwd: params.cwd, args: ['rev-parse', 'HEAD'] });
    return { ok: true, mergedOid: after.stdout.toString('utf-8').trim(), strategy: 'cherry-pick' };
  }

  await driver.run({ cwd: params.cwd, args: ['cherry-pick', '--abort'], isWrite: true });
  return {
    ok: false,
    reason: '候选分支与当前主线存在合并冲突，已自动中止合并以保护主线。请基于最新主线重做实验或手动处理。',
  };
}

export async function cleanupExperimentWorktree(params: {
  readonly cwd: string;
  readonly worktreePath?: string;
  readonly branch?: string;
  readonly deleteBranch?: boolean;
  readonly driver?: GitDriver;
}): Promise<void> {
  const driver = params.driver ?? new GitDriver();
  if (params.worktreePath) {
    await driver.run({ cwd: params.cwd, args: ['worktree', 'remove', '--force', params.worktreePath], isWrite: true });
    rmSync(params.worktreePath, { recursive: true, force: true });
  }
  if (params.deleteBranch && params.branch) {
    await driver.run({ cwd: params.cwd, args: ['branch', '-D', params.branch], isWrite: true });
  }
}
