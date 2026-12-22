import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import * as status from '../src/core/git/status.js';
import { GitService, type GitChangedEvent } from '../src/core/git/workflow.js';

const snapshot: status.GitStatusSnapshot = {
  availability: 'ready', repoId: 'repo', revision: 'unchanged', branch: 'main', headOid: 'abc',
  unborn: false, detached: false, upstream: null, remotes: [], ahead: null, behind: null,
  operation: null, files: [], truncated: false, protectedStagedPaths: [], fetchedAt: Date.now(),
  counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, totalEntries: 0, uniqueFiles: 0, protectedStaged: 0 },
};

afterEach(() => vi.restoreAllMocks());

function setup() {
  vi.spyOn(status, 'readRepositoryStatus').mockResolvedValue(snapshot);
  const events: GitChangedEvent[] = [];
  const tasks = new Set<string>();
  const git = new GitService({
    cwd: process.cwd(), isAgentBusy: () => tasks.size > 0, getPermissionMode: () => 'full',
    isRemote: () => false, onChanged: event => events.push(event),
  });
  return { git, tasks, events };
}

it('notifies a panel opened mid-turn when the last room finishes without a new Git revision', async () => {
  const { git, tasks, events } = setup();
  try {
    tasks.add('running');
    tasks.add('queued');
    expect((await git.getStatus()).permissions.canWrite).toBe(false);
    tasks.delete('running');
    git.invalidate('turn_end');
    await setImmediate();
    expect(events).toHaveLength(0);
    await expect(git.prepareCommit({ revision: snapshot.revision, view: 'v', sessionId: 's' }))
      .rejects.toMatchObject({ code: 'WORKSPACE_BUSY' });
    tasks.delete('queued');
    git.invalidate('room_idle');
    await setImmediate();
    expect(events).toMatchObject([{ reason: 'room_idle', revision: snapshot.revision, busy: false }]);
    expect((await git.getStatus()).permissions.canWrite).toBe(true);
    git.invalidate('poll');
    await setImmediate();
    expect(events).toHaveLength(1);
  } finally {
    await git.dispose();
  }
});

it('keeps other views informed when a status read races the room notifications', async () => {
  const { git, tasks, events } = setup();
  try {
    expect((await git.getStatus()).permissions.canWrite).toBe(true);
    tasks.add('editing');
    git.invalidate('room_busy');
    await setImmediate();
    expect(events).toHaveLength(1);
    expect((await git.getStatus()).permissions.canWrite).toBe(false);
    tasks.clear();
    expect((await git.getStatus()).permissions.canWrite).toBe(true);
    git.invalidate('room_idle');
    await setImmediate();
    expect(events).toHaveLength(2);
  } finally {
    await git.dispose();
  }
});
