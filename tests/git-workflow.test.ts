import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitDriver, GitService, GitServiceError } from '../src/core/git/index.js';
import type { PermissionMode } from '../src/core/types.js';

const tempDirs: string[] = [];
const services: GitService[] = [];
function newDir(prefix = 'bs-git-wf-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const TEST_GIT_ENV = {
  GIT_AUTHOR_NAME: 'Workflow Tester',
  GIT_AUTHOR_EMAIL: 'wf@example.com',
  GIT_COMMITTER_NAME: 'Workflow Tester',
  GIT_COMMITTER_EMAIL: 'wf@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
};

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    env: { ...process.env, ...TEST_GIT_ENV },
    encoding: 'utf-8',
    windowsHide: true,
  }).trim();
}

function initTempRepo(): string {
  const dir = newDir();
  gitSync(dir, ['init', '-b', 'master']);
  gitSync(dir, ['config', 'user.name', 'Workflow Tester']);
  gitSync(dir, ['config', 'user.email', 'wf@example.com']);
  writeFileSync(join(dir, 'README.md'), 'init\n', 'utf-8');
  writeFileSync(join(dir, 'app.ts'), 'export const v = "A";\n', 'utf-8');
  gitSync(dir, ['add', 'README.md', 'app.ts']);
  gitSync(dir, ['commit', '-m', 'initial commit']);
  return dir;
}

function makeService(
  cwd: string,
  opts?: { busy?: () => boolean; mode?: () => PermissionMode; remote?: () => boolean },
): GitService {
  const svc = new GitService({
    cwd,
    driver: new GitDriver({ baseEnv: TEST_GIT_ENV }),
    isAgentBusy: opts?.busy ?? (() => false),
    getPermissionMode: opts?.mode ?? (() => 'full'),
    isRemote: opts?.remote ?? (() => false),
  });
  services.push(svc);
  return svc;
}

afterEach(async () => {
  await Promise.allSettled(services.splice(0).map((s) => s.dispose()));
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 4 });
  }
});

describe('Git workflow: partial staging, consistency checks & idempotency', () => {
  it('commits exact staged tree (B) while preserving worktree (C) and untracked files, and unstage keeps worktree', async () => {
    const repo = initTempRepo();
    writeFileSync(join(repo, 'app.ts'), 'export const v = "B";\n', 'utf-8');
    gitSync(repo, ['add', 'app.ts']);
    writeFileSync(join(repo, 'app.ts'), 'export const v = "C";\n', 'utf-8');
    writeFileSync(join(repo, 'scratch.txt'), 'keep untracked\n', 'utf-8');

    const svc = makeService(repo);
    const status = await svc.getStatus(true);
    const plan = await svc.prepareCommit({ revision: status.revision, view: 'v1', sessionId: 's1' });
    expect(plan.files.map((f) => f.path)).toEqual(['app.ts']);

    const committed = await svc.commit({
      planId: plan.planId,
      message: 'commit version B',
      requestId: 'req-commit-1',
      view: 'v1',
      sessionId: 's1',
    });
    expect(committed.treeMismatch).toBeUndefined();
    expect(gitSync(repo, ['show', 'HEAD:app.ts'])).toBe('export const v = "B";');
    expect(readFileSync(join(repo, 'app.ts'), 'utf-8')).toBe('export const v = "C";\n');
    expect(readFileSync(join(repo, 'scratch.txt'), 'utf-8')).toBe('keep untracked\n');

    // Stage C and then unstage it -> worktree C must remain intact
    const st2 = await svc.getStatus(true);
    const unstagedApp = st2.files.find((f) => f.layer === 'unstaged' && f.path === 'app.ts')!;
    const diff1 = await svc.getDiff({
      fileId: unstagedApp.fileId,
      layer: 'unstaged',
      revision: st2.revision,
      view: 'v1',
      sessionId: 's1',
    });
    await svc.mutateStage({ action: 'stage', fileToken: diff1.fileToken!, requestId: 'req-stage-1', view: 'v1', sessionId: 's1' });

    const st3 = await svc.getStatus(true);
    const stagedApp = st3.files.find((f) => f.layer === 'staged' && f.path === 'app.ts')!;
    const diff2 = await svc.getDiff({
      fileId: stagedApp.fileId,
      layer: 'staged',
      revision: st3.revision,
      view: 'v1',
      sessionId: 's1',
    });
    await svc.mutateStage({ action: 'unstage', fileToken: diff2.fileToken!, requestId: 'req-unstage-1', view: 'v1', sessionId: 's1' });

    expect(readFileSync(join(repo, 'app.ts'), 'utf-8')).toBe('export const v = "C";\n');
    expect((await svc.getStatus(true)).counts.staged).toBe(0);
  }, 30_000);

  it('exposes pre-existing staged README, allows unstaging it, and blocks commit if a protected path is staged', async () => {
    const repo = initTempRepo();
    writeFileSync(join(repo, 'README.md'), 'pre-staged readme\n', 'utf-8');
    gitSync(repo, ['add', 'README.md']);
    writeFileSync(join(repo, 'app.ts'), 'export const v = "next";\n', 'utf-8');

    const svc = makeService(repo);
    const st1 = await svc.getStatus(true);
    const appEntry = st1.files.find((f) => f.layer === 'unstaged' && f.path === 'app.ts')!;
    const appDiff = await svc.getDiff({ fileId: appEntry.fileId, layer: 'unstaged', revision: st1.revision, view: 'v1', sessionId: 's1' });
    await svc.mutateStage({ action: 'stage', fileToken: appDiff.fileToken!, requestId: 'req-s-app', view: 'v1', sessionId: 's1' });

    // Prepare must show both pre-staged README.md and app.ts
    const st2 = await svc.getStatus(true);
    const plan1 = await svc.prepareCommit({ revision: st2.revision, view: 'v1', sessionId: 's1' });
    expect(plan1.files.map((f) => f.path).sort()).toEqual(['README.md', 'app.ts']);

    // Unstage README.md -> commit only app.ts; README.md stays modified in worktree
    const readmeStaged = st2.files.find((f) => f.layer === 'staged' && f.path === 'README.md')!;
    const readmeDiff = await svc.getDiff({ fileId: readmeStaged.fileId, layer: 'staged', revision: st2.revision, view: 'v1', sessionId: 's1' });
    await svc.mutateStage({ action: 'unstage', fileToken: readmeDiff.fileToken!, requestId: 'req-u-readme', view: 'v1', sessionId: 's1' });

    const st3 = await svc.getStatus(true);
    const plan2 = await svc.prepareCommit({ revision: st3.revision, view: 'v1', sessionId: 's1' });
    expect(plan2.files.map((f) => f.path)).toEqual(['app.ts']);
    await svc.commit({ planId: plan2.planId, message: 'only app', requestId: 'req-c-app', view: 'v1', sessionId: 's1' });
    expect(readFileSync(join(repo, 'README.md'), 'utf-8')).toBe('pre-staged readme\n');
    expect(gitSync(repo, ['show', 'HEAD:README.md'])).toBe('init');

    // If a protected file (.env) is staged directly in Git, prepareCommit must block overall commit
    writeFileSync(join(repo, '.env'), 'SECRET=1\n', 'utf-8');
    gitSync(repo, ['add', '-f', '.env']);
    const st4 = await svc.getStatus(true);
    await expect(svc.prepareCommit({ revision: st4.revision, view: 'v1', sessionId: 's1' })).rejects.toMatchObject({
      status: 403,
      code: 'PROTECTED_STAGED',
    });
  }, 30_000);

  it('rejects same-length replacement on stage, rejects same-SHA branch switch & index drift on commit, and handles idempotency & hooks', async () => {
    const repo = initTempRepo();
    writeFileSync(join(repo, 'app.ts'), 'export const v = "111";\n', 'utf-8');

    const svc = makeService(repo);
    const st1 = await svc.getStatus(true);
    const entry = st1.files.find((f) => f.layer === 'unstaged' && f.path === 'app.ts')!;
    const diff = await svc.getDiff({ fileId: entry.fileId, layer: 'unstaged', revision: st1.revision, view: 'v1', sessionId: 's1' });

    // Same-length modification after diff preview must be rejected!
    writeFileSync(join(repo, 'app.ts'), 'export const v = "222";\n', 'utf-8');
    await expect(
      svc.mutateStage({ action: 'stage', fileToken: diff.fileToken!, requestId: 'req-same-len', view: 'v1', sessionId: 's1' }),
    ).rejects.toMatchObject({ status: 409, code: 'CONTENT_CHANGED' });

    // Stage cleanly and prepare commit
    const st2 = await svc.getStatus(true);
    const diff2 = await svc.getDiff({
      fileId: st2.files.find((f) => f.path === 'app.ts')!.fileId,
      layer: 'unstaged',
      revision: st2.revision,
      view: 'v1',
      sessionId: 's1',
    });
    await svc.mutateStage({ action: 'stage', fileToken: diff2.fileToken!, requestId: 'req-stage-ok', view: 'v1', sessionId: 's1' });
    const st3 = await svc.getStatus(true);
    const plan = await svc.prepareCommit({ revision: st3.revision, view: 'v1', sessionId: 's1' });

    // Switch to another branch pointing at the exact same HEAD SHA -> commit MUST be rejected
    gitSync(repo, ['checkout', '-b', 'other-branch']);
    await expect(
      svc.commit({ planId: plan.planId, message: 'branch changed', requestId: 'req-br-change', view: 'v1', sessionId: 's1' }),
    ).rejects.toMatchObject({ status: 409, code: 'STALE_PLAN' });

    // Prepare again on other-branch, modify ONLY worktree (keep index identical) -> commit succeeds with warning!
    const st4 = await svc.getStatus(true);
    const plan2 = await svc.prepareCommit({ revision: st4.revision, view: 'v1', sessionId: 's1' });
    writeFileSync(join(repo, 'app.ts'), 'export const v = "333";\n', 'utf-8');
    const okCommit = await svc.commit({ planId: plan2.planId, message: 'commit 222', requestId: 'req-ok-222', view: 'v1', sessionId: 's1' });
    expect(okCommit.warnings.some((w) => w.includes('未暂存'))).toBe(true);
    expect(gitSync(repo, ['show', 'HEAD:app.ts'])).toBe('export const v = "222";');

    // Idempotent replay with same requestId returns same commitOid without adding another commit
    const countBefore = gitSync(repo, ['rev-list', '--count', 'HEAD']);
    const replayed = await svc.commit({ planId: plan2.planId, message: 'commit 222', requestId: 'req-ok-222', view: 'v1', sessionId: 's1' });
    expect(replayed.commitOid).toBe(okCommit.commitOid);
    expect(gitSync(repo, ['rev-list', '--count', 'HEAD'])).toBe(countBefore);

    // Same requestId with different params rejected
    await expect(
      svc.commit({ planId: plan2.planId, message: 'different msg', requestId: 'req-ok-222', view: 'v1', sessionId: 's1' }),
    ).rejects.toMatchObject({ status: 409, code: 'REQUEST_ID_CONFLICT' });

    // Hook rejection returns 422 without incrementing commits
    const hooksDir = join(repo, '.git', 'hooks');
    const hookPath = join(hooksDir, 'pre-commit');
    writeFileSync(hookPath, '#!/bin/sh\necho "blocked by hook" >&2\nexit 1\n', 'utf-8');
    try {
      chmodSync(hookPath, 0o755);
    } catch {
      // Windows git-bash handles #! script
    }
    const st5 = await svc.getStatus(true);
    const d5 = await svc.getDiff({
      fileId: st5.files.find((f) => f.layer === 'unstaged' && f.path === 'app.ts')!.fileId,
      layer: 'unstaged',
      revision: st5.revision,
      view: 'v1',
      sessionId: 's1',
    });
    await svc.mutateStage({ action: 'stage', fileToken: d5.fileToken!, requestId: 'req-stage-hook', view: 'v1', sessionId: 's1' });
    const st6 = await svc.getStatus(true);
    const plan3 = await svc.prepareCommit({ revision: st6.revision, view: 'v1', sessionId: 's1' });
    let caught: unknown;
    try {
      await svc.commit({ planId: plan3.planId, message: 'should fail hook', requestId: 'req-hook-fail', view: 'v1', sessionId: 's1' });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(GitServiceError);
    expect((caught as GitServiceError).status).toBe(422);
    expect(gitSync(repo, ['rev-list', '--count', 'HEAD'])).toBe(countBefore);
  }, 30_000);

  it('supports batch stage/unstage skipping protected paths and rejecting explicit protected path', async () => {
    const repo = initTempRepo();
    const svc = makeService(repo);

    writeFileSync(join(repo, 'app.ts'), 'export const v = "BATCH";\n', 'utf-8');
    writeFileSync(join(repo, 'notes.txt'), 'hello batch\n', 'utf-8');
    writeFileSync(join(repo, '.env'), 'API_KEY=secret\n', 'utf-8');

    const stDirty = await svc.getStatus(true);
    const envEntry = stDirty.files.find((f) => f.path === '.env')!;
    await expect(
      svc.mutateStageBatch({
        action: 'stage',
        fileIds: [envEntry.fileId],
        revision: stDirty.revision,
        requestId: 'req-batch-env',
        view: 'v1',
        sessionId: 's1',
      }),
    ).rejects.toMatchObject({ status: 403, code: 'PROTECTED_PATH' });

    const stagedAll = await svc.mutateStageBatch({
      action: 'stage',
      all: true,
      revision: stDirty.revision,
      requestId: 'req-batch-all',
      view: 'v1',
      sessionId: 's1',
    });
    expect(stagedAll.affectedCount).toBe(2);
    expect(stagedAll.skippedPaths).toEqual(['.env']);
    expect(stagedAll.status.counts.staged).toBe(2);
    expect(stagedAll.status.counts.protectedStaged).toBe(0);

    const notesStaged = stagedAll.status.files.find((f) => f.layer === 'staged' && f.path === 'notes.txt')!;
    const afterUnstage = await svc.mutateStageBatch({
      action: 'unstage',
      fileIds: [notesStaged.fileId],
      revision: stagedAll.revision,
      requestId: 'req-unstage-notes',
      view: 'v1',
      sessionId: 's1',
    });
    expect(afterUnstage.status.counts.staged).toBe(1);
    expect(readFileSync(join(repo, 'notes.txt'), 'utf-8')).toBe('hello batch\n');
  }, 45_000);

  it('supports safe push with upstream setup, idempotency, stale HEAD check, and non-ff rejection', async () => {
    const bareRemote = newDir('bs-git-bare-');
    gitSync(bareRemote, ['init', '--bare', '-b', 'master']);

    const repo = initTempRepo();
    const svc = makeService(repo);

    // Without remote -> preparePush fails cleanly with 409 NO_REMOTE
    const stNoRemote = await svc.getStatus(true);
    expect(stNoRemote.remotes).toEqual([]);
    await expect(svc.preparePush({ revision: stNoRemote.revision, view: 'v1', sessionId: 's1' })).rejects.toMatchObject({
      status: 409,
      code: 'NO_REMOTE',
    });

    // Attach bare remote (no upstream yet) -> first push publishes branch & binds upstream
    gitSync(repo, ['remote', 'add', 'origin', bareRemote]);
    const stWithRemote = await svc.getStatus(true);
    expect(stWithRemote.remotes).toEqual(['origin']);
    expect(stWithRemote.upstream).toBeNull();

    const firstPushPlan = await svc.preparePush({ revision: stWithRemote.revision, view: 'v1', sessionId: 's1' });
    expect(firstPushPlan.setUpstream).toBe(true);
    expect(firstPushPlan.remote).toBe('origin');
    expect(firstPushPlan.remoteBranch).toBe('master');
    expect(firstPushPlan.commits.length).toBeGreaterThanOrEqual(1);

    const firstPushRes = await svc.push({
      planId: firstPushPlan.planId,
      requestId: 'req-push-1',
      view: 'v1',
      sessionId: 's1',
    });
    expect(firstPushRes.ok).toBe(true);
    expect(firstPushRes.setUpstream).toBe(true);
    expect(firstPushRes.status.upstream).toBe('origin/master');
    expect(firstPushRes.status.ahead).toBe(0);
    expect(gitSync(bareRemote, ['rev-parse', 'refs/heads/master'])).toBe(gitSync(repo, ['rev-parse', 'HEAD']));

    // Idempotent replay & synced check
    const replayedPush = await svc.push({
      planId: firstPushPlan.planId,
      requestId: 'req-push-1',
      view: 'v1',
      sessionId: 's1',
    });
    expect(replayedPush.headOid).toBe(firstPushRes.headOid);
    await expect(
      svc.preparePush({ revision: firstPushRes.revision, view: 'v1', sessionId: 's1' }),
    ).rejects.toMatchObject({ status: 409, code: 'NOTHING_TO_PUSH' });

    // Local commit -> preparePush -> move HEAD -> push rejects STALE_PLAN
    writeFileSync(join(repo, 'app.ts'), 'export const v = "PUSH1";\n', 'utf-8');
    gitSync(repo, ['add', 'app.ts']);
    gitSync(repo, ['commit', '-m', 'push commit 1']);
    const stAhead1 = await svc.getStatus(true);
    const pushPlanStale = await svc.preparePush({ revision: stAhead1.revision, view: 'v1', sessionId: 's1' });
    expect(pushPlanStale.setUpstream).toBe(false);
    expect(pushPlanStale.ahead).toBe(1);
    expect(pushPlanStale.commits[0]?.subject).toBe('push commit 1');

    writeFileSync(join(repo, 'app.ts'), 'export const v = "PUSH2";\n', 'utf-8');
    gitSync(repo, ['add', 'app.ts']);
    gitSync(repo, ['commit', '-m', 'external move head']);
    await expect(
      svc.push({ planId: pushPlanStale.planId, requestId: 'req-push-stale', view: 'v1', sessionId: 's1' }),
    ).rejects.toMatchObject({ status: 409, code: 'STALE_PLAN' });

    // Re-prepare & push both commits
    const stAhead2 = await svc.getStatus(true);
    const pushPlan2 = await svc.preparePush({ revision: stAhead2.revision, view: 'v1', sessionId: 's1' });
    expect(pushPlan2.ahead).toBe(2);
    const pushRes2 = await svc.push({
      planId: pushPlan2.planId,
      requestId: 'req-push-2',
      view: 'v1',
      sessionId: 's1',
    });
    expect(pushRes2.status.ahead).toBe(0);
    expect(gitSync(bareRemote, ['rev-parse', 'refs/heads/master'])).toBe(gitSync(repo, ['rev-parse', 'HEAD']));

    // Non-fast-forward remote divergence -> push MUST reject (no force push)
    const peer = newDir('bs-git-peer-');
    gitSync(peer, ['clone', bareRemote, '.']);
    gitSync(peer, ['config', 'user.name', 'Peer']);
    gitSync(peer, ['config', 'user.email', 'peer@example.com']);
    writeFileSync(join(peer, 'peer.txt'), 'remote ahead\n', 'utf-8');
    gitSync(peer, ['add', 'peer.txt']);
    gitSync(peer, ['commit', '-m', 'peer commit']);
    gitSync(peer, ['push', 'origin', 'master']);

    writeFileSync(join(repo, 'local.txt'), 'local diverged\n', 'utf-8');
    gitSync(repo, ['add', 'local.txt']);
    gitSync(repo, ['commit', '-m', 'local diverged commit']);

    const stDiv = await svc.getStatus(true);
    await expect(
      svc.preparePush({ revision: stDiv.revision, view: 'v1', sessionId: 's1' }),
    ).rejects.toMatchObject({ status: 409, code: 'PUSH_REJECTED' });
  }, 45_000);
});

it('reviews incoming changes without writing refs, then fast-forwards only the reviewed clean branch', async () => {
  const peer = initTempRepo();
  const cwd = newDir('bs local ');
  gitSync(cwd, ['clone', peer, '.']);
  let mode: PermissionMode = 'read-only';
  const svc = makeService(cwd, {mode:()=>mode});
  const status = await svc.getStatus();
  gitSync(peer, ['checkout','-b','side']);
  writeFileSync(join(peer, 'app.ts'), 'new remote content\n');
  gitSync(peer, ['commit','-am','peer update']);
  gitSync(peer, ['checkout','master']);
  gitSync(peer, ['merge','--ff-only','side']);
  const review = await svc.remoteStatus(false);
  expect(review).toMatchObject({ahead:0,behind:1,blocked:null});
  expect(gitSync(cwd,['rev-parse','origin/master'])).toBe(status.headOid);
  expect((await svc.incomingDiff(review.tip)).patch).toContain('+new remote content');
  await expect(svc.incomingDiff(status.headOid!)).rejects.toMatchObject({code:'STALE_REMOTE'});
  const request = {...review,repoId:status.repoId};
  await expect(svc.pull(request,()=>{})).rejects.toMatchObject({status:403});
  mode = 'full';
  writeFileSync(join(cwd,'app.ts'), 'dirty');
  await expect(svc.pull(request,()=>{})).rejects.toMatchObject({code:'PULL_BLOCKED'});
  gitSync(cwd,['restore','app.ts']);
  await expect(svc.pull({...request,tip:status.headOid},()=>{})).rejects.toMatchObject({code:'STALE_REMOTE'});
  await svc.pull(request,()=>{});
  expect(gitSync(cwd,['rev-parse','HEAD'])).toBe(review.tip);
  expect((await svc.remoteStatus(true)).behind).toBe(0);
},60000);

it('reviews a separate push remote and preserves existing upstream', async () => {
  const peer = initTempRepo();
  const cwd = newDir();
  const fork = newDir();
  gitSync(cwd,['clone','-o','upstream',peer,'.']);
  gitSync(fork,['init','--bare']);
  gitSync(cwd,['remote','add','origin',fork]);
  const svc=makeService(cwd);
  const status=await svc.getStatus();
  const scope={view:'v',sessionId:'s'};
  const params={...scope,revision:status.revision,remote:'origin'};
  await expect(svc.preparePush({...params,remote:'fake'})).rejects.toMatchObject({code:'INVALID_TARGET'});
  const old=await svc.preparePush(params);
  const other=newDir();
  gitSync(other,['init','--bare','-b','master']);
  gitSync(cwd,['remote','set-url','--push','origin',other]);
  await expect(svc.push({...scope,planId:old.planId,requestId:'changed-url'})).rejects.toMatchObject({code:'STALE_PLAN'});
  expect(gitSync(other,['for-each-ref'])).toBe('');
  gitSync(cwd,['remote','set-url','--push','origin',fork]);
  const plan=await svc.preparePush(params);
  expect(plan).toMatchObject({remote:'origin',setUpstream:false,ahead:1});
  await svc.push({...scope,planId:plan.planId,requestId:'send-fork'});
  expect(gitSync(fork,['rev-parse','master'])).toBe(status.headOid);
  expect(gitSync(cwd,['rev-parse','--abbrev-ref','@{u}'])).toBe('upstream/master');
},45000);
