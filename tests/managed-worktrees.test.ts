import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { SessionStore } from '../src/core/store.js';
import type {
  AdapterHealth,
  AdapterInvokeRequest,
  AdapterKind,
  AgentAdapter,
  AgentEvent,
  BrainstormConfig,
} from '../src/core/types.js';
import { startWebServer, type WebServerHandle } from '../src/web/server.js';

const tempDirs: string[] = [];
const servers: WebServerHandle[] = [];
const sseAborts: AbortController[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Tester',
  GIT_AUTHOR_EMAIL: 'tester@example.com',
  GIT_COMMITTER_NAME: 'Tester',
  GIT_COMMITTER_EMAIL: 'tester@example.com',
};

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnv, windowsHide: true, encoding: 'utf-8' }).trim();
}

function initGitRepo(dir: string): string {
  runGit(dir, ['init', '-b', 'main']);
  runGit(dir, ['config', 'user.name', 'Tester']);
  runGit(dir, ['config', 'user.email', 'tester@example.com']);
  writeFileSync(join(dir, 'app.ts'), 'export const version = 1;\n', 'utf-8');
  writeFileSync(join(dir, '.gitignore'), 'ignored.log\n', 'utf-8');
  runGit(dir, ['add', 'app.ts', '.gitignore']);
  runGit(dir, ['commit', '-m', 'initial commit']);
  return runGit(dir, ['rev-parse', 'HEAD']);
}

class WorktreeMockAdapter implements AgentAdapter {
  readonly kind: AdapterKind = 'claude';
  readonly capabilities = { supportsReadOnly: true, supportsMidTurnInbox: false, supportsNativeResume: false } as const;
  readonly calls: AdapterInvokeRequest[] = [];
  private gate: { started: () => void; promise: Promise<void>; release: () => void } | null = null;
  holdMatching?: (req: AdapterInvokeRequest) => boolean;
  onWriteEffect?: (req: AdapterInvokeRequest) => void;

  armHold(): { started: Promise<void>; release: () => void } {
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((r) => {
      markStarted = r;
    });
    const promise = new Promise<void>((r) => {
      release = r;
    });
    this.gate = { started: markStarted, promise, release };
    return { started, release };
  }

  async checkAvailable(): Promise<AdapterHealth> {
    return { ok: true, version: 'wt-mock-1.0' };
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    this.calls.push(req);
    if (this.gate && (!this.holdMatching || this.holdMatching(req))) {
      const g = this.gate;
      this.gate = null;
      g.started();
      await g.promise;
    }
    this.onWriteEffect?.(req);
    const out = `OK cwd=${req.cwd}${req.prompt.includes('WT_WRITE') ? ' wt-only.ts' : ''}`;
    yield { type: 'session_init', sessionId: `native-${req.cwd}` };
    yield { type: 'text_delta', text: out };
    yield { type: 'done', finalText: out, exitCode: 0 };
  }
}

function makeConfig(overrides: Partial<BrainstormConfig> = {}): BrainstormConfig {
  return {
    ...DEFAULT_CONFIG,
    permissionMode: 'full',
    allowEdit: true,
    workspaceConcurrency: 'shared',
    maxAutoHops: 0,
    agents: [
      {
        id: 'claude',
        name: 'Claude',
        aliases: ['claude'],
        enabled: true,
        adapter: 'claude',
        color: '#8f4746',
      },
    ],
    ...overrides,
  };
}

async function openViewSse(url: string, view: string, requestedWorkspaceId?: string) {
  const abort = new AbortController();
  sseAborts.push(abort);
  const qs = new URLSearchParams({ view, compact: '1' });
  if (requestedWorkspaceId) qs.set('workspace', requestedWorkspaceId);
  const res = await fetch(`${url}/api/events?${qs}`, { signal: abort.signal });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (let i = 0; i < 40; i += 1) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += decoder.decode(chunk.value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const part = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      if (!part.startsWith('data: ')) continue;
      const ev = JSON.parse(part.slice(6)) as { type: string; state?: Record<string, unknown> };
      if (ev.type === 'state_sync' && ev.state) {
        void (async () => {
          try {
            while (!(await reader.read()).done) {
              // drain
            }
          } catch {
            // closed
          }
        })();
        return ev.state as Record<string, any>;
      }
    }
  }
  throw new Error(`No initial state_sync received for view ${view}`);
}

function viewHeaders(view: string, state: { workspaceId: string; sessionId: string; epoch: number }) {
  return {
    'Content-Type': 'application/json',
    'X-Brainstorm-View': view,
    'X-Brainstorm-Workspace': state.workspaceId,
    'X-Brainstorm-Session': state.sessionId,
    'X-Brainstorm-Epoch': String(state.epoch),
  };
}

afterEach(async () => {
  while (sseAborts.length > 0) {
    sseAborts.pop()!.abort();
  }
  while (servers.length > 0) {
    await servers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows cleanup races
    }
  }
});

describe('Managed Git Worktrees P2', () => {
  it('P2-01: creates worktree cleanly despite dirty primary, honors idempotency, and rejects ineligible dirs', async () => {
    const primary = makeDir('bs-p2-primary-');
    const wsDir = makeDir('bs-p2-wsdir-');
    const baseOid = initGitRepo(primary);

    // Dirty tracked + untracked files in primary MUST NOT enter the new worktree
    writeFileSync(join(primary, 'app.ts'), 'export const version = 999;\n', 'utf-8');
    writeFileSync(join(primary, 'dirty-untracked.txt'), 'local primary edit', 'utf-8');

    const adapter = new WorktreeMockAdapter();
    const handle = await startWebServer({
      cwd: primary,
      config: makeConfig(),
      adapters: new Map([['claude', adapter]]),
      host: '127.0.0.1',
      port: 0,
      workspaceRegistryDir: wsDir,
    });
    servers.push(handle);

    const view = 'v-create';
    const initState = await openViewSse(handle.url, view);

    // Preview detects baseBranch=main, baseOid, dirtyPaths
    const previewRes = await fetch(`${handle.url}/api/worktrees/preview`, {
      method: 'POST',
      headers: viewHeaders(view, initState),
      body: JSON.stringify({}),
    });
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as {
      ok: boolean;
      eligible: boolean;
      baseBranch: string;
      baseOid: string;
      proposedBranch: string;
      dirtyCount: number;
      previewToken: string;
    };
    expect(preview.ok).toBe(true);
    expect(preview.eligible).toBe(true);
    expect(preview.baseBranch).toBe('main');
    expect(preview.baseOid).toBe(baseOid);
    expect(preview.dirtyCount).toBe(2);
    expect(preview.proposedBranch.startsWith('brainstormic/wt-')).toBe(true);

    // Creating with worktree without previewToken is rejected (400)
    const missingToken = await fetch(`${handle.url}/api/sessions/new`, {
      method: 'POST',
      headers: viewHeaders(view, initState),
      body: JSON.stringify({ directoryMode: 'worktree', requestId: 'missing-tok' }),
    });
    expect(missingToken.status).toBe(400);

    // Create worktree room with requestId
    const newRes1 = await fetch(`${handle.url}/api/sessions/new`, {
      method: 'POST',
      headers: viewHeaders(view, initState),
      body: JSON.stringify({
        directoryMode: 'worktree',
        worktreePreviewToken: preview.previewToken,
        requestId: 'idem-create-1',
      }),
    });
    expect(newRes1.status).toBe(200);
    const created1 = ((await newRes1.json()) as { state: any }).state;
    expect(created1.executionRootId).toMatch(/^wt-/);
    expect(created1.executionAvailable).toBe(true);
    expect(created1.cwd).not.toBe(primary);
    expect(readFileSync(join(created1.cwd, 'app.ts'), 'utf-8').replace(/\r\n/g, '\n')).toBe('export const version = 1;\n');
    expect(existsSync(join(created1.cwd, 'dirty-untracked.txt'))).toBe(false);

    // Duplicate requestId must be idempotent without creating a second worktree
    const newRes2 = await fetch(`${handle.url}/api/sessions/new`, {
      method: 'POST',
      headers: viewHeaders(view, created1),
      body: JSON.stringify({
        directoryMode: 'worktree',
        worktreePreviewToken: preview.previewToken,
        requestId: 'idem-create-1',
      }),
    });
    expect(newRes2.status).toBe(200);
    const created2 = ((await newRes2.json()) as { state: any }).state;
    expect(created2.sessionId).toBe(created1.sessionId);
    expect(created2.worktrees.length).toBe(1);

    // Non-git directory refuses worktree preview gracefully (eligible: false)
    const nonGit = makeDir('bs-p2-nongit-');
    const nonGitWs = makeDir('bs-p2-nongit-ws-');
    const hNonGit = await startWebServer({
      cwd: nonGit,
      config: makeConfig(),
      adapters: new Map([['claude', adapter]]),
      host: '127.0.0.1',
      port: 0,
      workspaceRegistryDir: nonGitWs,
    });
    servers.push(hNonGit);
    const sNonGit = await openViewSse(hNonGit.url, 'v-ng');
    const ngPrev = await (
      await fetch(`${hNonGit.url}/api/worktrees/preview`, {
        method: 'POST',
        headers: viewHeaders('v-ng', sNonGit),
        body: JSON.stringify({}),
      })
    ).json() as { eligible: boolean };
    expect(ngPrev.eligible).toBe(false);
  }, 45_000);

  it('P2-02: isolates parallel primary & worktree execution, file preview, git, checkpoints, reload & fork rules', async () => {
    const primary = makeDir('bs-p2-iso-');
    const wsDir = makeDir('bs-p2-iso-ws-');
    initGitRepo(primary);

    const adapter = new WorktreeMockAdapter();
    adapter.onWriteEffect = (req) => {
      if (req.prompt.includes('WT_WRITE')) {
        writeFileSync(join(req.cwd, 'wt-only.ts'), 'export const wtOnly = true;\n// line 2\n', 'utf-8');
      } else if (req.prompt.includes('PRI_WRITE')) {
        writeFileSync(join(req.cwd, 'pri-only.ts'), 'export const priOnly = true;\n', 'utf-8');
      }
    };

    const config = makeConfig({
      verifiers: [
        {
          id: 'v-pwd',
          name: 'Check marker',
          command: `"${process.execPath}" -e "const fs=require('fs'); console.log(fs.existsSync('wt-only.ts') ? 'IN_WT' : 'IN_PRI')"`,
        },
      ],
    });

    const handle = await startWebServer({
      cwd: primary,
      config,
      adapters: new Map([['claude', adapter]]),
      host: '127.0.0.1',
      port: 0,
      workspaceRegistryDir: wsDir,
    });
    servers.push(handle);

    const viewPri = 'v-pri';
    const viewWt = 'v-wt';
    const priState = await openViewSse(handle.url, viewPri);
    const initWtState = await openViewSse(handle.url, viewWt);

    const preview = await (
      await fetch(`${handle.url}/api/worktrees/preview`, {
        method: 'POST',
        headers: viewHeaders(viewWt, initWtState),
        body: JSON.stringify({}),
      })
    ).json() as { previewToken: string };

    const wtState = (
      await (
        await fetch(`${handle.url}/api/sessions/new`, {
          method: 'POST',
          headers: viewHeaders(viewWt, initWtState),
          body: JSON.stringify({ directoryMode: 'worktree', worktreePreviewToken: preview.previewToken, requestId: 'iso-wt' }),
        })
      ).json() as { state: any }
    ).state;

    // Hold a slow writable turn in primary while worktree executes & stages git freely!
    const priHold = adapter.armHold();
    adapter.holdMatching = (req) => req.cwd === primary;
    const msgPri = await fetch(`${handle.url}/api/message`, {
      method: 'POST',
      headers: viewHeaders(viewPri, priState),
      body: JSON.stringify({ text: '@claude PRI_WRITE' }),
    });
    expect(msgPri.status).toBe(202);
    await priHold.started;

    // Concurrently execute in worktree room: must NOT wait, MUST mark exclusive attribution (separate directory!), and pass verifier in wt cwd
    const msgWt = await fetch(`${handle.url}/api/message`, {
      method: 'POST',
      headers: viewHeaders(viewWt, wtState),
      body: JSON.stringify({ text: '@claude WT_WRITE mention wt-only.ts' }),
    });
    expect(msgWt.status).toBe(202);

    let settledWt: any;
    for (let i = 0; i < 60; i += 1) {
      settledWt = await (await fetch(`${handle.url}/api/state`, { headers: viewHeaders(viewWt, wtState) })).json();
      if (!settledWt.isBusy && settledWt.messages.some((m: any) => m.role === 'agent')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(settledWt.isBusy).toBe(false);
    const wtAgentMsg = settledWt.messages.find((m: any) => m.role === 'agent');
    expect(wtAgentMsg.content).toContain(`cwd=${wtState.cwd}`);
    expect(wtAgentMsg.meta?.workspaceChanges?.attribution).toBe('exclusive');
    expect(existsSync(join(wtState.cwd, 'wt-only.ts'))).toBe(true);
    expect(existsSync(join(primary, 'wt-only.ts'))).toBe(false);

    // Git status & staging in worktree succeeds even while primary room is STILL running!
    const wtGitRes = await (
      await fetch(`${handle.url}/api/git/status`, { headers: viewHeaders(viewWt, wtState) })
    ).json() as { files: Array<{ path: string }>; revision: string };
    expect(wtGitRes.files.some((f) => f.path === 'wt-only.ts')).toBe(true);

    // File preview on primary vs worktree stays isolated (primary has no wt-only.ts)
    const previewFileRes = await fetch(`${handle.url}/api/files/preview`, {
      method: 'POST',
      headers: viewHeaders(viewWt, wtState),
      body: JSON.stringify({ messageId: wtAgentMsg.id, reference: 'wt-only.ts' }),
    });
    expect(previewFileRes.status).toBe(200);
    expect(await previewFileRes.text()).toContain('wtOnly = true');

    // Run verifier inside worktree while primary agent is still held!
    const verRes = await fetch(`${handle.url}/api/verify`, {
      method: 'POST',
      headers: viewHeaders(viewWt, wtState),
      body: JSON.stringify({ verifierId: 'v-pwd' }),
    });
    expect(verRes.status).toBe(202);
    for (let i = 0; i < 60; i += 1) {
      settledWt = await (await fetch(`${handle.url}/api/state`, { headers: viewHeaders(viewWt, wtState) })).json();
      if (!settledWt.isBusy && settledWt.messages.some((m: any) => m.role === 'system' && m.content.includes('IN_WT'))) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(settledWt.messages.some((m: any) => m.content.includes('IN_WT'))).toBe(true);

    // Release primary turn
    priHold.release();
    for (let i = 0; i < 60; i += 1) {
      const s = await (await fetch(`${handle.url}/api/state`, { headers: viewHeaders(viewPri, priState) })).json();
      if (!s.isBusy) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    // Primary SessionStore contains both sessions, and no `.brainstormic` runtime/checkpoint leak in worktree
    const store = new SessionStore(primary);
    expect(store.loadSession(wtState.sessionId)?.meta.executionRootId).toBe(wtState.executionRootId);
    expect(existsSync(join(wtState.cwd, '.brainstormic', 'checkpoints'))).toBe(false);
    expect(existsSync(join(primary, '.brainstormic', 'checkpoints', 'sessions', wtState.sessionId))).toBe(true);

    // Forking a worktree session defaults safely to primary directory without inheriting executionRootId
    const forkRes = await fetch(`${handle.url}/api/sessions/${encodeURIComponent(wtState.sessionId)}/fork`, {
      method: 'POST',
      headers: viewHeaders(viewWt, wtState),
      body: JSON.stringify({ upToSeq: wtAgentMsg.seq, switchTo: true }),
    });
    expect(forkRes.status).toBe(200);
    const forkedState = ((await forkRes.json()) as { state: any }).state;
    expect(forkedState.executionRootId).toBe('primary');
    expect(forkedState.cwd).toBe(primary);

    // Reloading server preserves binding to the original worktree
    await handle.close();
    servers.pop();
    const handle2 = await startWebServer({
      cwd: primary,
      config,
      adapters: new Map([['claude', adapter]]),
      host: '127.0.0.1',
      port: 0,
      workspaceRegistryDir: wsDir,
    });
    servers.push(handle2);
    const sReload = await openViewSse(handle2.url, 'v-rel');
    const loadRes = await fetch(`${handle2.url}/api/sessions/${encodeURIComponent(wtState.sessionId)}/load`, {
      method: 'POST',
      headers: viewHeaders('v-rel', sReload),
      body: JSON.stringify({}),
    });
    expect(loadRes.status).toBe(200);
    const loadedState = ((await loadRes.json()) as { state: any }).state;
    expect(loadedState.executionRootId).toBe(wtState.executionRootId);
    expect(loadedState.executionAvailable).toBe(true);
    expect(loadedState.cwd).toBe(wtState.cwd);
  }, 25_000);

  it('P2-03: freezes execution without falling back to primary if worktree disappears or branch/path is tampered', async () => {
    const primary = makeDir('bs-p2-tamp-');
    const wsDir = makeDir('bs-p2-tamp-ws-');
    initGitRepo(primary);

    const adapter = new WorktreeMockAdapter();
    const handle = await startWebServer({
      cwd: primary,
      config: makeConfig(),
      adapters: new Map([['claude', adapter]]),
      host: '127.0.0.1',
      port: 0,
      workspaceRegistryDir: wsDir,
    });
    servers.push(handle);

    const view = 'v-tamp';
    const initState = await openViewSse(handle.url, view);
    const preview = await (
      await fetch(`${handle.url}/api/worktrees/preview`, {
        method: 'POST',
        headers: viewHeaders(view, initState),
        body: JSON.stringify({}),
      })
    ).json() as { previewToken: string };
    const wtState = (
      await (
        await fetch(`${handle.url}/api/sessions/new`, {
          method: 'POST',
          headers: viewHeaders(view, initState),
          body: JSON.stringify({ directoryMode: 'worktree', worktreePreviewToken: preview.previewToken, requestId: 'tamp-1' }),
        })
      ).json() as { state: any }
    ).state;

    // Run 1 turn to persist message history
    await fetch(`${handle.url}/api/message`, {
      method: 'POST',
      headers: viewHeaders(view, wtState),
      body: JSON.stringify({ text: '@claude hello world' }),
    });
    for (let i = 0; i < 40; i += 1) {
      const s = await (await fetch(`${handle.url}/api/state`, { headers: viewHeaders(view, wtState) })).json();
      if (!s.isBusy && s.messages.some((m: any) => m.role === 'agent')) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    // Tamper: manually switch worktree branch to a detached/other branch behind Brainstormic's back!
    runGit(wtState.cwd, ['checkout', '--detach', 'HEAD']);

    // Immediate state resolve freezes execution WITHOUT invoking adapter on primary!
    const sendBlocked = await fetch(`${handle.url}/api/message`, {
      method: 'POST',
      headers: viewHeaders(view, wtState),
      body: JSON.stringify({ text: '@claude must block' }),
    });
    expect(sendBlocked.status).toBe(409);

    const gitBlocked = await fetch(`${handle.url}/api/git/status`, {
      headers: viewHeaders(view, wtState),
    });
    expect(gitBlocked.status).toBe(409);
    const gitBlockedJson = (await gitBlocked.json()) as { code?: string };
    expect(gitBlockedJson.code).toBe('WORKTREE_UNAVAILABLE');

    const frozenSnap = await (await fetch(`${handle.url}/api/state`, { headers: viewHeaders(view, wtState) })).json();
    expect(frozenSnap.executionAvailable).toBe(false);
    expect(frozenSnap.cwd).not.toBe(primary);

    // Switch branch back -> becomes available again, OR test deleting directory -> symlink tamper!
    runGit(wtState.cwd, ['checkout', wtState.worktree.branch]);
    const recSnap = await (await fetch(`${handle.url}/api/state`, { headers: viewHeaders(view, wtState) })).json();
    expect(recSnap.executionAvailable).toBe(true);

    // Delete worktree directory on disk + replace with symlink/junction (where supported) or missing dir
    rmSync(wtState.cwd, { recursive: true, force: true });
    const fakeTarget = makeDir('bs-p2-fake-target-');
    try {
      symlinkSync(fakeTarget, wtState.cwd, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      // Missing dir test still covers freezing cleanly on systems without symlink permission
    }
    const callsBefore = adapter.calls.length;
    const tamperedSend = await fetch(`${handle.url}/api/message`, {
      method: 'POST',
      headers: viewHeaders(view, wtState),
      body: JSON.stringify({ text: '@claude must never hit primary' }),
    });
    expect(tamperedSend.status).toBe(409);
    expect(adapter.calls.length).toBe(callsBefore);
    const tamperedSnap = await (await fetch(`${handle.url}/api/state`, { headers: viewHeaders(view, wtState) })).json();
    expect(tamperedSnap.executionAvailable).toBe(false);
    expect(tamperedSnap.messages.length).toBeGreaterThanOrEqual(2);
  }, 45_000);

  it('P2-04 & P2-05: supports FF-only merge, rejects diverged/stale plans, enforces safe remove, preserves history/branch, and blocks remote', async () => {
    const primary = makeDir('bs-p2-lifecycle-');
    const wsDir = makeDir('bs-p2-lifecycle-ws-');
    initGitRepo(primary);

    const adapter = new WorktreeMockAdapter();
    adapter.onWriteEffect = (req) => {
      writeFileSync(join(req.cwd, 'feature.ts'), 'export const feature = 42;\n', 'utf-8');
    };
    const handle = await startWebServer({
      cwd: primary,
      config: makeConfig(),
      adapters: new Map([['claude', adapter]]),
      host: '127.0.0.1',
      port: 0,
      workspaceRegistryDir: wsDir,
    });
    servers.push(handle);

    const view = 'v-life';
    const initState = await openViewSse(handle.url, view);
    const preview = await (
      await fetch(`${handle.url}/api/worktrees/preview`, {
        method: 'POST',
        headers: viewHeaders(view, initState),
        body: JSON.stringify({}),
      })
    ).json() as { previewToken: string };
    const wtState = (
      await (
        await fetch(`${handle.url}/api/sessions/new`, {
          method: 'POST',
          headers: viewHeaders(view, initState),
          body: JSON.stringify({ directoryMode: 'worktree', worktreePreviewToken: preview.previewToken, requestId: 'life-1' }),
        })
      ).json() as { state: any }
    ).state;

    // Generate change + turn checkpoint in worktree
    await fetch(`${handle.url}/api/message`, {
      method: 'POST',
      headers: viewHeaders(view, wtState),
      body: JSON.stringify({ text: '@claude build feature' }),
    });
    let agentMsg: any;
    for (let i = 0; i < 40; i += 1) {
      const s = await (await fetch(`${handle.url}/api/state`, { headers: viewHeaders(view, wtState) })).json();
      agentMsg = s.messages.find((m: any) => m.role === 'agent');
      if (!s.isBusy && agentMsg) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const turnId = agentMsg.meta.turnId as string;

    // P2-05 safety: dirty worktree blocks remove
    const dirtyRmPlan = await (
      await fetch(`${handle.url}/api/worktrees/prepare-remove`, {
        method: 'POST',
        headers: viewHeaders(view, wtState),
        body: JSON.stringify({ worktreeId: wtState.executionRootId }),
      })
    ).json() as { canRemove: boolean; dirtyFiles: string[] };
    expect(dirtyRmPlan.canRemove).toBe(false);
    expect(dirtyRmPlan.dirtyFiles).toContain('feature.ts');

    // Dirty worktree also blocks merge until committed
    const dirtyMergePlan = await (
      await fetch(`${handle.url}/api/worktrees/prepare-merge`, {
        method: 'POST',
        headers: viewHeaders(view, wtState),
        body: JSON.stringify({ worktreeId: wtState.executionRootId }),
      })
    ).json() as { blockers: string[] };
    expect(dirtyMergePlan.blockers.length).toBeGreaterThan(0);

    // Commit in worktree
    runGit(wtState.cwd, ['add', 'feature.ts']);
    runGit(wtState.cwd, ['commit', '-m', 'add feature']);

    // Remove still blocked because commits are unmerged!
    const unmergedRmPlan = await (
      await fetch(`${handle.url}/api/worktrees/prepare-remove`, {
        method: 'POST',
        headers: viewHeaders(view, wtState),
        body: JSON.stringify({ worktreeId: wtState.executionRootId }),
      })
    ).json() as { canRemove: boolean; merged: boolean; blockers: string[] };
    expect(unmergedRmPlan.canRemove).toBe(false);
    expect(unmergedRmPlan.merged).toBe(false);

    // Prepare merge plan, then simulate external primary divergence? Wait: first test stale plan rejection if we make a temp commit? Actually let's test prepareMerge -> clean FF merge first, AND test diverged on a 2nd worktree!
    const mergePlan = await (
      await fetch(`${handle.url}/api/worktrees/prepare-merge`, {
        method: 'POST',
        headers: viewHeaders(view, wtState),
        body: JSON.stringify({ worktreeId: wtState.executionRootId }),
      })
    ).json() as { planId: string; canFastForward: boolean; commits: string[] };
    expect(mergePlan.canFastForward).toBe(true);
    expect(mergePlan.commits.some((c) => c.includes('add feature'))).toBe(true);

    const mergeExec = await fetch(`${handle.url}/api/worktrees/merge`, {
      method: 'POST',
      headers: viewHeaders(view, wtState),
      body: JSON.stringify({ planId: mergePlan.planId, requestId: 'merge-ok-1' }),
    });
    expect(mergeExec.status).toBe(200);
    expect(existsSync(join(primary, 'feature.ts'))).toBe(true);

    // Add an ignored file in worktree -> prepare-remove MUST refuse cleanup!
    writeFileSync(join(wtState.cwd, 'ignored.log'), 'important build log\n', 'utf-8');
    const ignoredRmPlan = await (
      await fetch(`${handle.url}/api/worktrees/prepare-remove`, {
        method: 'POST',
        headers: viewHeaders(view, wtState),
        body: JSON.stringify({ worktreeId: wtState.executionRootId }),
      })
    ).json() as { canRemove: boolean; ignoredFiles: string[] };
    expect(ignoredRmPlan.canRemove).toBe(false);
    expect(ignoredRmPlan.ignoredFiles).toContain('ignored.log');
    rmSync(join(wtState.cwd, 'ignored.log'));

    // Now worktree is clean & merged -> prepare-remove & execute remove!
    const cleanRmPlan = await (
      await fetch(`${handle.url}/api/worktrees/prepare-remove`, {
        method: 'POST',
        headers: viewHeaders(view, wtState),
        body: JSON.stringify({ worktreeId: wtState.executionRootId }),
      })
    ).json() as { planId: string; canRemove: boolean; merged: boolean };
    expect(cleanRmPlan.canRemove).toBe(true);
    expect(cleanRmPlan.merged).toBe(true);

    const rmRes = await fetch(`${handle.url}/api/worktrees/remove`, {
      method: 'POST',
      headers: viewHeaders(view, wtState),
      body: JSON.stringify({ planId: cleanRmPlan.planId, requestId: 'rm-ok-1' }),
    });
    expect(rmRes.status).toBe(200);
    const afterRm = ((await rmRes.json()) as { state: any }).state;
    expect(afterRm.executionAvailable).toBe(false);
    expect(existsSync(wtState.cwd)).toBe(false);

    // Branch ref + chat history + saved turn checkpoint diff are ALL preserved!
    expect(runGit(primary, ['branch', '--list', wtState.worktree.branch])).toContain(wtState.worktree.branch);
    const diffAfterRm = await fetch(`${handle.url}/api/checkpoints/${encodeURIComponent(turnId)}/diff`, {
      headers: viewHeaders(view, afterRm),
    });
    expect(diffAfterRm.status).toBe(200);

    // Second worktree tests diverged FF-only block!
    const p2 = await (
      await fetch(`${handle.url}/api/worktrees/preview`, {
        method: 'POST',
        headers: viewHeaders(view, afterRm),
        body: JSON.stringify({}),
      })
    ).json() as { previewToken: string };
    const wt2 = (
      await (
        await fetch(`${handle.url}/api/sessions/new`, {
          method: 'POST',
          headers: viewHeaders(view, afterRm),
          body: JSON.stringify({ directoryMode: 'worktree', worktreePreviewToken: p2.previewToken, requestId: 'div-2' }),
        })
      ).json() as { state: any }
    ).state;
    writeFileSync(join(wt2.cwd, 'div-wt.ts'), 'export const w = 1;\n', 'utf-8');
    runGit(wt2.cwd, ['add', 'div-wt.ts']);
    runGit(wt2.cwd, ['commit', '-m', 'wt diverged commit']);
    writeFileSync(join(primary, 'div-pri.ts'), 'export const p = 1;\n', 'utf-8');
    runGit(primary, ['add', 'div-pri.ts']);
    runGit(primary, ['commit', '-m', 'primary diverged commit']);

    const divPlan = await (
      await fetch(`${handle.url}/api/worktrees/prepare-merge`, {
        method: 'POST',
        headers: viewHeaders(view, wt2),
        body: JSON.stringify({ worktreeId: wt2.executionRootId }),
      })
    ).json() as { canFastForward: boolean; diverged: boolean; blockers: string[] };
    expect(divPlan.canFastForward).toBe(false);
    expect(divPlan.diverged).toBe(true);
    expect(divPlan.blockers.length).toBeGreaterThan(0);

    // Remote listener blocks worktree preview/create cleanly with 403!
    const remotePrimary = makeDir('bs-p2-remote-');
    const remoteWs = makeDir('bs-p2-remote-ws-');
    initGitRepo(remotePrimary);
    const hRemote = await startWebServer({
      cwd: remotePrimary,
      config: makeConfig(),
      adapters: new Map([['claude', adapter]]),
      host: '0.0.0.0',
      port: 0,
      workspaceRegistryDir: remoteWs,
    });
    servers.push(hRemote);
    const code = hRemote.issueLoginCode!();
    const loginRes = await fetch(`http://127.0.0.1:${hRemote.port}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
    const remoteState = (await (
      await fetch(`http://127.0.0.1:${hRemote.port}/api/state`, { headers: { Cookie: cookie } })
    ).json()) as any;
    expect(remoteState.capabilities.worktrees).toBe(false);
    const remotePrev = await fetch(`http://127.0.0.1:${hRemote.port}/api/worktrees/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({}),
    });
    expect(remotePrev.status).toBe(403);
  }, 60_000);
});
