import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeWorkspaceDisplayPaths,
  STARTUP_WORKSPACE_ID,
  verifyRecordIdentity,
  WorkspaceRegistry,
  type WorkspacePreferences,
} from '../src/web/workspace-registry.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const DEFAULT_PREFS: WorkspacePreferences = {
  permissionMode: 'read-only',
  fallbackTarget: 'last-responder',
  maxAutoHops: 6,
};

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('WorkspaceRegistry path verification, isolation, and recovery', () => {
  it('registers directories without mutating them, rejects ancestors/descendants/shared git, and assigns fresh IDs on re-add', async () => {
    const root = makeTempDir('bs-reg-');
    const regDir = join(root, 'registry');
    const startup = join(root, 'startup');
    const projA = join(root, 'group-a', 'app');
    const projB = join(root, 'group-b', 'app');
    const childOfA = join(projA, 'packages', 'sub');
    const parentOfA = join(root, 'group-a');
    const worktreeB = join(root, 'wt-b');

    mkdirSync(startup, { recursive: true });
    mkdirSync(childOfA, { recursive: true });
    mkdirSync(projB, { recursive: true });

    execFileSync('git', ['init', '-b', 'master'], { cwd: projB, windowsHide: true });
    writeFileSync(join(projB, 'README.md'), '# B\n', 'utf-8');
    execFileSync('git', ['add', 'README.md'], { cwd: projB, windowsHide: true });
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-m', 'init'], {
      cwd: projB,
      windowsHide: true,
    });
    execFileSync('git', ['worktree', 'add', '-b', 'wt-branch', worktreeB], { cwd: projB, windowsHide: true });

    const reg = new WorkspaceRegistry(startup, DEFAULT_PREFS, regDir);
    expect(reg.list().map((w) => w.id)).toEqual([STARTUP_WORKSPACE_ID]);

    // 1. Relative path rejected
    const relPreview = await reg.previewCandidate('./relative/path', 'v1');
    expect(relPreview.ok).toBe(false);

    // 2. Preview & register projA without writing anything into projA
    const prevA = await reg.previewCandidate(projA, 'v1');
    expect(prevA.ok).toBe(true);
    expect(prevA.gitAvailability).toBe('not-repo');
    expect(prevA.previewToken).toBeTruthy();
    expect(existsSync(join(projA, '.brainstormic'))).toBe(false);

    const addedA = reg.registerFromPreview({ previewToken: prevA.previewToken!, requestId: 'req-a1', view: 'v1' });
    expect(addedA.created).toBe(true);
    expect(addedA.record.id).not.toBe(STARTUP_WORKSPACE_ID);
    expect(addedA.record.preferences.permissionMode).toBe('read-only');
    expect(existsSync(join(projA, '.brainstormic'))).toBe(false);

    // 3. Duplicate (including trailing slash / case alias / symlink or junction) resolves to existing
    const trailingPreview = await reg.previewCandidate(projA + (process.platform === 'win32' ? '\\' : '/'), 'v1');
    expect(trailingPreview.ok).toBe(true);
    expect(trailingPreview.duplicateWorkspaceId).toBe(addedA.record.id);

    const linkToA = join(root, 'link-a');
    symlinkSync(projA, linkToA, process.platform === 'win32' ? 'junction' : 'dir');
    const linkPreview = await reg.previewCandidate(linkToA, 'v1');
    expect(linkPreview.ok).toBe(true);
    expect(linkPreview.duplicateWorkspaceId).toBe(addedA.record.id);

    // 4. Ancestor & descendant rejected
    expect((await reg.previewCandidate(childOfA, 'v1')).ok).toBe(false);
    expect((await reg.previewCandidate(parentOfA, 'v1')).ok).toBe(false);

    // 5. Register projB (same basename `app`)
    const prevB = await reg.previewCandidate(projB, 'v1');
    expect(prevB.ok).toBe(true);
    expect(prevB.gitAvailability).toBe('ready');
    const quickB = await reg.previewCandidate(projB, 'v1', false);
    expect(quickB.gitAvailability).toBeUndefined();
    const addedB = reg.registerFromPreview({ previewToken: quickB.previewToken!, requestId: 'req-b1', view: 'v1' });
    expect(addedB.created).toBe(true);

    // Shortest distinguishing display paths for same-name directories
    const displayMap = computeWorkspaceDisplayPaths(reg.list());
    expect(displayMap.get(addedA.record.id)).toBe('group-a/app');
    expect(displayMap.get(addedB.record.id)).toBe('group-b/app');

    // 6. Git worktree sharing projB's common git dir is rejected in P1
    const wtPreview = await reg.previewCandidate(worktreeB, 'v1');
    expect((await reg.previewCandidate(worktreeB, 'v1', false)).ok).toBe(false);
    expect(wtPreview.ok).toBe(false);
    expect(wtPreview.error).toContain('Git');

    // 7. Reloading registry restores A & B; remove+re-add allocates fresh ID
    const reloaded = new WorkspaceRegistry(startup, DEFAULT_PREFS, regDir);
    expect(reloaded.list().map((w) => w.id)).toEqual([STARTUP_WORKSPACE_ID, addedA.record.id, addedB.record.id]);

    reloaded.remove(addedA.record.id, reloaded.revision);
    expect(existsSync(projA)).toBe(true);

    const prevA2 = await reloaded.previewCandidate(projA, 'v1');
    const reAddedA = reloaded.registerFromPreview({
      previewToken: prevA2.previewToken!,
      requestId: 'req-a2',
      view: 'v1',
    });
    expect(reAddedA.record.id).not.toBe(addedA.record.id);
  }, 15_000);

  it('preserves corrupt registry file and detects missing/replaced directories', async () => {
    const root = makeTempDir('bs-reg-corrupt-');
    const regDir = join(root, 'registry');
    const startup = join(root, 'startup');
    const proj = join(root, 'proj');
    mkdirSync(startup, { recursive: true });
    mkdirSync(proj, { recursive: true });

    const initial = new WorkspaceRegistry(startup, DEFAULT_PREFS, regDir);
    const p = await initial.previewCandidate(proj, 'v1');
    const added = initial.registerFromPreview({ previewToken: p.previewToken!, requestId: 'r1', view: 'v1' });
    expect(verifyRecordIdentity(added.record).ok).toBe(true);

    // Missing directory detected
    rmSync(proj, { recursive: true, force: true });
    expect(verifyRecordIdentity(added.record).availability).toBe('missing');

    // Corrupt registry file is preserved on load and only startup is loaded
    writeFileSync(initial.filePath, '{corrupted-json', 'utf-8');
    const recovered = new WorkspaceRegistry(startup, DEFAULT_PREFS, regDir);
    expect(recovered.isCorruptOnLoad).toBe(true);
    expect(recovered.list().map((w) => w.id)).toEqual([STARTUP_WORKSPACE_ID]);
    expect(readFileSync(initial.filePath, 'utf-8')).toBe('{corrupted-json');
  });
});
