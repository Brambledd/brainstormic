import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitDriver, probeRepository, readEntryDiff, readRepositoryStatus } from '../src/core/git/index.js';

const tempDirs: string[] = [];
function newDir(prefix = 'bs-git-drv-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const TEST_GIT_ENV = {
  GIT_AUTHOR_NAME: 'Test Bot',
  GIT_AUTHOR_EMAIL: 'bot@example.com',
  GIT_COMMITTER_NAME: 'Test Bot',
  GIT_COMMITTER_EMAIL: 'bot@example.com',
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

function initTempRepo(withInitialCommit = true): string {
  const dir = newDir();
  gitSync(dir, ['init', '-b', 'master']);
  gitSync(dir, ['config', 'user.name', 'Test Bot']);
  gitSync(dir, ['config', 'user.email', 'bot@example.com']);
  if (withInitialCommit) {
    writeFileSync(join(dir, 'README.md'), '# Repo\n', 'utf-8');
    gitSync(dir, ['add', 'README.md']);
    gitSync(dir, ['commit', '-m', 'init']);
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 4 });
  }
});

describe('Git driver, status parsing & layered diff', () => {
  it('handles no-git, non-repo, subdir, bare, unborn HEAD, and detached HEAD cleanly', async () => {
    const driver = new GitDriver({ baseEnv: TEST_GIT_ENV });

    const missingDriver = new GitDriver({ gitExecutable: join(newDir(), 'no-such-git.exe') });
    const noGitProbe = await probeRepository(missingDriver, process.cwd());
    expect(noGitProbe.availability).toBe('no-git');

    const nonRepo = newDir();
    expect((await readRepositoryStatus(driver, nonRepo)).availability).toBe('not-repo');

    const bareRepo = newDir('bs-git-bare-');
    gitSync(bareRepo, ['init', '--bare']);
    expect((await readRepositoryStatus(driver, bareRepo)).availability).toBe('bare');

    const unbornRepo = initTempRepo(false);
    const unbornStatus = await readRepositoryStatus(driver, unbornRepo);
    expect(unbornStatus.availability).toBe('ready');
    expect(unbornStatus.unborn).toBe(true);
    expect(unbornStatus.headOid).toBeNull();
    expect(unbornStatus.upstream).toBeNull();
    expect(unbornStatus.ahead).toBeNull();

    const normalRepo = initTempRepo(true);
    const subDir = join(normalRepo, 'packages', 'app');
    mkdirSync(subDir, { recursive: true });
    expect((await readRepositoryStatus(driver, subDir)).availability).toBe('subdir');

    gitSync(normalRepo, ['checkout', '--detach', 'HEAD']);
    const detached = await readRepositoryStatus(driver, normalRepo);
    expect(detached.availability).toBe('ready');
    expect(detached.detached).toBe(true);
  }, 15_000);

  it('distinguishes partial staging (A -> B in index, B -> C in worktree) and special filenames', async () => {
    const repo = initTempRepo(true);
    const specialName = '[中文] -file name.txt';
    writeFileSync(join(repo, specialName), 'line A\n', 'utf-8');
    gitSync(repo, ['add', '--', specialName]);
    gitSync(repo, ['commit', '-m', 'add special']);

    // Stage B, then write C in worktree
    writeFileSync(join(repo, specialName), 'line B\n', 'utf-8');
    gitSync(repo, ['add', '--', specialName]);
    writeFileSync(join(repo, specialName), 'line C\n', 'utf-8');

    const driver = new GitDriver({ baseEnv: TEST_GIT_ENV });
    const status = await readRepositoryStatus(driver, repo);
    expect(status.counts.staged).toBe(1);
    expect(status.counts.unstaged).toBe(1);
    expect(status.counts.uniqueFiles).toBe(1);

    const stagedEntry = status.files.find((f) => f.layer === 'staged' && f.path === specialName)!;
    const unstagedEntry = status.files.find((f) => f.layer === 'unstaged' && f.path === specialName)!;
    expect(stagedEntry).toBeDefined();
    expect(unstagedEntry).toBeDefined();

    const stagedDiff = await readEntryDiff(driver, repo, stagedEntry);
    const unstagedDiff = await readEntryDiff(driver, repo, unstagedEntry);
    expect(stagedDiff.patch).toContain('-line A');
    expect(stagedDiff.patch).toContain('+line B');
    expect(stagedDiff.patch).not.toContain('line C');
    expect(unstagedDiff.patch).toContain('-line B');
    expect(unstagedDiff.patch).toContain('+line C');
    expect(unstagedDiff.patch).not.toContain('line A');
  }, 15_000);

  it('handles renames, deletions, empty/binary/oversized files, merge conflicts, protected paths, and symlink escapes', async () => {
    const repo = initTempRepo(true);
    const outside = newDir('bs-git-out-');
    writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE_SECRET', 'utf-8');

    writeFileSync(join(repo, 'old-name.ts'), 'export const x = 1;\n', 'utf-8');
    writeFileSync(join(repo, 'to-delete.txt'), 'bye\n', 'utf-8');
    gitSync(repo, ['add', 'old-name.ts', 'to-delete.txt']);
    gitSync(repo, ['commit', '-m', 'base files']);

    gitSync(repo, ['mv', 'old-name.ts', 'new-name.ts']);
    rmSync(join(repo, 'to-delete.txt'));
    writeFileSync(join(repo, 'empty.txt'), '', 'utf-8');
    writeFileSync(join(repo, 'img.bin'), Buffer.from([0x89, 0x50, 0x00, 0x47, 0x01]));
    writeFileSync(join(repo, 'huge.txt'), 'x'.repeat(550 * 1024), 'utf-8');
    writeFileSync(join(repo, '.env'), 'API_KEY=super-secret-value\n', 'utf-8');
    writeFileSync(join(repo, 'brainstormic.config.json'), '{"agents":[]}\n', 'utf-8');

    // Attempt symlink pointing outside repo (skip gracefully if Windows lacks privilege)
    let symlinkCreated = false;
    try {
      symlinkSync(join(outside, 'secret.txt'), join(repo, 'escape-link.txt'));
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    const driver = new GitDriver({ baseEnv: TEST_GIT_ENV });
    const status = await readRepositoryStatus(driver, repo);

    const renamed = status.files.find((f) => f.layer === 'staged' && f.path === 'new-name.ts')!;
    expect(renamed.kind).toBe('renamed');
    expect(renamed.oldPath).toBe('old-name.ts');

    const deleted = status.files.find((f) => f.layer === 'unstaged' && f.path === 'to-delete.txt')!;
    expect(deleted.kind).toBe('deleted');

    const emptyDiff = await readEntryDiff(driver, repo, status.files.find((f) => f.path === 'empty.txt')!);
    expect(emptyDiff.patch).toContain('(空文件)');

    const binDiff = await readEntryDiff(driver, repo, status.files.find((f) => f.path === 'img.bin')!);
    expect(binDiff.binary).toBe(true);
    expect(binDiff.patch).toBe('');

    const hugeDiff = await readEntryDiff(driver, repo, status.files.find((f) => f.path === 'huge.txt')!);
    expect(hugeDiff.truncated).toBe(true);

    const envDiff = await readEntryDiff(driver, repo, status.files.find((f) => f.path === '.env')!);
    expect(envDiff.protected).toBe(true);
    expect(envDiff.patch).not.toContain('super-secret-value');

    const cfgDiff = await readEntryDiff(driver, repo, status.files.find((f) => f.path === 'brainstormic.config.json')!);
    expect(cfgDiff.protected).toBe(true);

    if (symlinkCreated) {
      const linkEntry = status.files.find((f) => f.path === 'escape-link.txt')!;
      expect(linkEntry.unsafePath || linkEntry.isSymlink).toBe(true);
      const linkDiff = await readEntryDiff(driver, repo, linkEntry);
      expect(linkDiff.patch).not.toContain('OUTSIDE_SECRET');
    }

    // Also test merge conflict detection on a fresh repo
    const conflictRepo = initTempRepo(true);
    writeFileSync(join(conflictRepo, 'c.txt'), 'base\n', 'utf-8');
    gitSync(conflictRepo, ['add', 'c.txt']);
    gitSync(conflictRepo, ['commit', '-m', 'c base']);
    gitSync(conflictRepo, ['checkout', '-b', 'side']);
    writeFileSync(join(conflictRepo, 'c.txt'), 'side change\n', 'utf-8');
    gitSync(conflictRepo, ['commit', '-am', 'side']);
    gitSync(conflictRepo, ['checkout', 'master']);
    writeFileSync(join(conflictRepo, 'c.txt'), 'master change\n', 'utf-8');
    gitSync(conflictRepo, ['commit', '-am', 'master']);
    try {
      gitSync(conflictRepo, ['merge', 'side']);
    } catch {
      // expected conflict
    }
    const conflictStatus = await readRepositoryStatus(driver, conflictRepo);
    expect(conflictStatus.operation).toBe('merge');
    expect(conflictStatus.counts.conflicted).toBe(1);
    const conflictFile = conflictStatus.files.find((f) => f.conflicted)!;
    const conflictDiff = await readEntryDiff(driver, conflictRepo, conflictFile);
    expect(conflictDiff.reason).toContain('冲突');
  }, 15_000);
});
