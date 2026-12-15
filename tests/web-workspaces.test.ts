import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { STARTUP_WORKSPACE_ID } from '../src/web/workspace-registry.js';

const tempDirs: string[] = [];
const servers: WebServerHandle[] = [];
const sseAborts: AbortController[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepoWithRemote(dir: string, bareRemoteDir: string, fileContent: string): void {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Tester',
    GIT_AUTHOR_EMAIL: 'tester@example.com',
    GIT_COMMITTER_NAME: 'Tester',
    GIT_COMMITTER_EMAIL: 'tester@example.com',
  };
  execFileSync('git', ['init', '--bare', '-b', 'master', bareRemoteDir], { windowsHide: true });
  execFileSync('git', ['init', '-b', 'master'], { cwd: dir, env, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: dir, env, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'tester@example.com'], { cwd: dir, env, windowsHide: true });
  execFileSync('git', ['remote', 'add', 'origin', bareRemoteDir], { cwd: dir, env, windowsHide: true });
  writeFileSync(join(dir, 'index.ts'), fileContent, 'utf-8');
  execFileSync('git', ['add', 'index.ts'], { cwd: dir, env, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env, windowsHide: true });
  execFileSync('git', ['push', '-u', 'origin', 'master'], { cwd: dir, env, windowsHide: true });
}

class ControlledAdapter implements AgentAdapter {
  readonly kind: AdapterKind = 'claude';
  readonly capabilities = { supportsReadOnly: true, supportsMidTurnInbox: true, supportsNativeResume: true } as const;
  readonly calls: AdapterInvokeRequest[] = [];
  private holdGate: { promise: Promise<void>; release: () => void; started: () => void } | null = null;
  holdNextMatching?: (req: AdapterInvokeRequest) => boolean;

  armHold(): { started: Promise<void>; release: () => void } {
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((r) => {
      markStarted = r;
    });
    const promise = new Promise<void>((r) => {
      release = r;
    });
    this.holdGate = { promise, release, started: markStarted };
    return { started, release };
  }

  async checkAvailable(): Promise<AdapterHealth> {
    return { ok: true, version: 'mock-1.0' };
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    this.calls.push(req);
    if (this.holdGate && (!this.holdNextMatching || this.holdNextMatching(req))) {
      const gate = this.holdGate;
      this.holdGate = null;
      gate.started();
      await gate.promise;
    }
    const label = req.cwd.replace(/\\/g, '/').split('/').slice(-2).join('/');
    yield { type: 'session_init', sessionId: `native-${label}-${this.calls.length}` };
    yield { type: 'text_delta', text: `回复来自 ${label}` };
    yield { type: 'done', finalText: `回复来自 ${label}` };
  }
}

async function openSse(baseUrl: string, view: string, workspace = '', session = '', extraHeaders: Record<string, string> = {}) {
  const ac = new AbortController();
  sseAborts.push(ac);
  const qs = new URLSearchParams({ view, ...(workspace ? { workspace } : {}), ...(session ? { session } : {}), compact: '1' });
  const res = await fetch(`${baseUrl}/api/events?${qs}`, { signal: ac.signal, headers: extraHeaders });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const events: any[] = [];
  const waitFirst = new Promise<any>((resolveFirst) => {
    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf('\n\n')) !== -1) {
            const chunk = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const dataLine = chunk
              .split('\n')
              .filter((l) => l.startsWith('data: '))
              .map((l) => l.slice(6))
              .join('\n');
            if (dataLine) {
              const parsed = JSON.parse(dataLine);
              events.push(parsed);
              if (events.length === 1) resolveFirst(parsed);
            }
          }
        }
      } catch {
        // expected on abort
      }
    })();
  });
  const firstEvent = await waitFirst;
  return { firstEvent, events, abort: () => ac.abort() };
}

afterEach(async () => {
  while (sseAborts.length > 0) {
    sseAborts.pop()!.abort();
  }
  while (servers.length > 0) {
    await servers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Multi-workspace P1 HTTP, isolation, concurrency, Git, and security', () => {
  it('scopes native folder requests, serializes dialogs and discards cancelled or stale selections', async () => {
    const base = makeDir('bs-folder-');
    const cwd = join(base, 'startup');
    const folder = join(base, '项目 A');
    mkdirSync(cwd);
    mkdirSync(folder);
    let finish!: (path: string | null) => void;
    let started!: () => void;
    const opened = new Promise<void>((resolve) => { started = resolve; });
    let calls = 0;
    const server = await startWebServer({
      config: DEFAULT_CONFIG, cwd, port: 0, workspaceRegistryDir: join(base, 'registry'),
      pickFolder: async () => {
        calls++;
        if (calls === 1) {
          started();
          return new Promise<string | null>((resolve) => { finish = resolve; });
        }
        if (calls === 2) return null;
        if (calls === 3) throw new Error('desktop unavailable');
        return folder;
      },
    });
    servers.push(server);
    const tab = await openSse(server.url, 'picker');
    const { workspaceId, sessionId, epoch } = tab.firstEvent.state;
    const headers = {
      'Content-Type': 'application/json', 'X-Brainstorm-View': 'picker',
      'X-Brainstorm-Workspace': workspaceId, 'X-Brainstorm-Session': sessionId,
      'X-Brainstorm-Epoch': String(epoch),
    };
    const pick = (scope = headers) => fetch(server.url + '/api/workspaces/pick-folder', {
      method: 'POST', headers: scope, body: '{}',
    });
    expect((await pick({ ...headers, 'X-Brainstorm-View': '' })).status).toBe(400);
    expect(calls).toBe(0);
    const pending = pick();
    await opened;
    expect((await pick()).status).toBe(409);
    const next = await fetch(server.url + '/api/sessions/new', {
      method: 'POST', headers, body: JSON.stringify({ memberIds: [], requestId: 'change-room' }),
    });
    finish(folder);
    expect((await pending).status).toBe(409);
    const state = (await next.json()).state;
    const fresh = { ...headers, 'X-Brainstorm-Epoch': String(state.epoch), 'X-Brainstorm-Session': state.sessionId };
    expect(await (await pick(fresh)).json()).toEqual({ cancelled: true });
    expect((await pick(fresh)).status).toBe(503);
    const preview = await (await pick(fresh)).json();
    expect(preview.name).toBe('项目 A');
    expect(preview.gitLabel).toBeUndefined();
    expect(preview.previewToken).toBeTruthy();
    expect((await (await fetch(server.url + '/api/workspaces')).json()).workspaces).toHaveLength(1);
  }, 15_000);

  it('isolates two same-name projects, keeps background tasks alive, enforces view epochs, and protects secrets/git', async () => {
    const base = makeDir('bs-ws-p1-');
    const regDir = join(base, 'registry');
    const dirA = join(base, 'ws-a', 'app');
    const dirB = join(base, 'ws-b', 'app');
    const bareA = join(base, 'bare-a.git');
    const bareB = join(base, 'bare-b.git');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    initGitRepoWithRemote(dirA, bareA, 'export const proj = "A-initial";\n');
    initGitRepoWithRemote(dirB, bareB, 'export const proj = "B-initial";\n');

    // Give B its own package.json verifier and an untrusted brainstormic.config.json with conflicting secrets
    writeFileSync(
      join(dirB, 'package.json'),
      JSON.stringify({ name: 'app-b', scripts: { typecheck: 'echo typecheck-B' } }),
      'utf-8',
    );
    writeFileSync(
      join(dirB, 'brainstormic.config.json'),
      JSON.stringify({
        permissionMode: 'full',
        agents: [{ id: 'foreign', name: 'Foreign', adapter: 'openai-api', apiKey: 'sk-FOREIGN-SECRET-9999', enabled: true }],
      }),
      'utf-8',
    );
    mkdirSync(join(dirA, '.brainstormic'), { recursive: true });
    mkdirSync(join(dirB, '.brainstormic'), { recursive: true });
    writeFileSync(join(dirA, '.gitignore'), '.brainstormic/\n', 'utf-8');
    writeFileSync(join(dirB, '.gitignore'), '.brainstormic/\nbrainstormic.config.json\n', 'utf-8');
    execFileSync('git', ['add', '.gitignore'], { cwd: dirA, windowsHide: true });
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-m', 'ignore'], { cwd: dirA, windowsHide: true });
    execFileSync('git', ['add', '.gitignore'], { cwd: dirB, windowsHide: true });
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-m', 'ignore'], { cwd: dirB, windowsHide: true });
    writeFileSync(join(dirA, '.brainstormic', 'memory.md'), '# Memory A\n', 'utf-8');
    writeFileSync(join(dirB, '.brainstormic', 'memory.md'), '# Memory B\n', 'utf-8');

    // Seed identical session ID in both A and B stores!
    const sharedSessionId = 'bs-shared-id-001';
    const storeA = new SessionStore(dirA);
    const storeB = new SessionStore(dirB);
    storeA.createSession({ id: sharedSessionId, title: 'Room in A', createdAt: 1000, updatedAt: 1000, cwd: dirA });
    storeA.appendMessage(sharedSessionId, {
      id: 'm-a1', seq: 1, role: 'user', senderId: 'user', senderName: 'You', content: 'Context only for A', timestamp: 1001,
    });
    storeB.createSession({ id: sharedSessionId, title: 'Room in B', createdAt: 1000, updatedAt: 1000, cwd: dirB });
    storeB.appendMessage(sharedSessionId, {
      id: 'm-b1', seq: 1, role: 'user', senderId: 'user', senderName: 'You', content: 'Context only for B', timestamp: 1001,
    });

    const adapter = new ControlledAdapter();
    const startupCfg: BrainstormConfig = {
      ...DEFAULT_CONFIG,
      permissionMode: 'full',
      allowEdit: true,
      agents: [
        {
          ...DEFAULT_CONFIG.agents[0]!,
          id: 'claude',
          apiKey: 'sk-STARTUP-SECRET-1234',
          enabled: true,
        },
      ],
    };

    const server = await startWebServer({
      config: startupCfg,
      cwd: dirA,
      port: 0,
      adapters: new Map<AdapterKind, AgentAdapter>([['claude', adapter]]),
      workspaceRegistryDir: regDir,
    });
    servers.push(server);

    const tab1 = await openSse(server.url, 'tab1', STARTUP_WORKSPACE_ID, sharedSessionId);
    const tab2 = await openSse(server.url, 'tab2', STARTUP_WORKSPACE_ID, sharedSessionId);
    const s1 = tab1.firstEvent.state;
    expect(s1.capabilities.workspaces).toBe(true);
    expect(s1.workspaceId).toBe(STARTUP_WORKSPACE_ID);
    expect(s1.sessionId).toBe(sharedSessionId);
    expect(s1.messages[0].content).toBe('Context only for A');
    expect(s1.projectMemory.content).toContain('Memory A');

    const headersFor = (view: string, st: { workspaceId: string; sessionId: string; epoch: number }) => ({
      'Content-Type': 'application/json',
      'X-Brainstorm-View': view,
      'X-Brainstorm-Workspace': st.workspaceId,
      'X-Brainstorm-Session': st.sessionId,
      'X-Brainstorm-Epoch': String(st.epoch),
    });

    // Register B via preview + register
    const prevBRes = await fetch(`${server.url}/api/workspaces/preview`, {
      method: 'POST',
      headers: headersFor('tab1', s1),
      body: JSON.stringify({ path: dirB }),
    });
    expect(prevBRes.status).toBe(200);
    const prevB = (await prevBRes.json()) as { previewToken: string };

    const regBRes = await fetch(`${server.url}/api/workspaces`, {
      method: 'POST',
      headers: headersFor('tab1', s1),
      body: JSON.stringify({ previewToken: prevB.previewToken, requestId: 'reg-b' }),
    });
    expect(regBRes.status).toBe(201);
    const regB = (await regBRes.json()) as { workspace: { id: string; preferences: { permissionMode: string } } };
    const wsBId = regB.workspace.id;
    expect(regB.workspace.preferences.permissionMode).toBe('read-only');

    // Attached B's pre-existing brainstormic.config.json secrets/agents were NOT imported and startup secrets were NOT written to B
    expect(readFileSync(join(dirB, 'brainstormic.config.json'), 'utf-8')).toContain('sk-FOREIGN-SECRET-9999');
    expect(readFileSync(join(dirB, 'brainstormic.config.json'), 'utf-8')).not.toContain('sk-STARTUP-SECRET-1234');

    // Tab 2 selects B (explicitly selecting sharedSessionId inside B)
    const selBRes = await fetch(`${server.url}/api/workspaces/${encodeURIComponent(wsBId)}/select`, {
      method: 'POST',
      headers: headersFor('tab2', tab2.firstEvent.state),
      body: JSON.stringify({ sessionId: sharedSessionId }),
    });
    expect(selBRes.status).toBe(200);
    const bState = ((await selBRes.json()) as any).state;
    expect(bState.workspaceId).toBe(wsBId);
    expect(bState.sessionId).toBe(sharedSessionId);
    expect(bState.config.permissionMode).toBe('read-only'); // Default read-only!
    expect(bState.messages[0].content).toBe('Context only for B');
    expect(bState.projectMemory.content).toContain('Memory B');
    expect(bState.verifiers.some((v: any) => v.id === 'typecheck')).toBe(true);
    expect(bState.config.agents.some((a: any) => a.id === 'foreign')).toBe(false);

    // Explicit non-existent sessionId on select returns 404 (never silently falls back)
    const missingSessRes = await fetch(`${server.url}/api/workspaces/${encodeURIComponent(wsBId)}/select`, {
      method: 'POST',
      headers: headersFor('tab2', bState),
      body: JSON.stringify({ sessionId: 'bs-does-not-exist' }),
    });
    expect(missingSessRes.status).toBe(404);

    // 2. Concurrent execution across A and B + background continuation on switch
    const hold = adapter.armHold();
    adapter.holdNextMatching = (r) => r.cwd === dirA;
    const sendARes = await fetch(`${server.url}/api/message`, {
      method: 'POST',
      headers: headersFor('tab1', s1),
      body: JSON.stringify({ text: '@claude run in A', sessionId: sharedSessionId }),
    });
    expect(sendARes.status).toBe(202);
    await hold.started;

    // While A is running, busy remove of A fails (startup anyway) and B can execute immediately!
    const sendBRes = await fetch(`${server.url}/api/message`, {
      method: 'POST',
      headers: headersFor('tab2', bState),
      body: JSON.stringify({ text: '@claude run in B', sessionId: sharedSessionId }),
    });
    expect(sendBRes.status).toBe(202);

    // Wait for B's reply while A is still held
    for (let i = 0; i < 60; i += 1) {
      const st = await (await fetch(`${server.url}/api/state`, { headers: headersFor('tab2', bState) })).json() as any;
      if (st.messages.some((m: any) => m.content.includes('ws-b/app'))) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const bAfterReply = await (await fetch(`${server.url}/api/state`, { headers: headersFor('tab2', bState) })).json() as any;
    expect(bAfterReply.messages.some((m: any) => m.content.includes('ws-b/app'))).toBe(true);
    expect(bAfterReply.messages.some((m: any) => m.content.includes('ws-a/app'))).toBe(false);

    // Tab 1 switches to B while A is still running -> A keeps running; stale epoch from A is rejected with 409 VIEW_CHANGED
    const tab1SelB = ((await (
      await fetch(`${server.url}/api/workspaces/${encodeURIComponent(wsBId)}/select`, {
        method: 'POST',
        headers: headersFor('tab1', s1),
        body: JSON.stringify({ sessionId: sharedSessionId }),
      })
    ).json()) as any).state;
    expect(tab1SelB.epoch).toBeGreaterThan(s1.epoch);

    const staleSend = await fetch(`${server.url}/api/message`, {
      method: 'POST',
      headers: headersFor('tab1', s1), // old epoch!
      body: JSON.stringify({ text: 'stale request', sessionId: sharedSessionId }),
    });
    expect(staleSend.status).toBe(409);
    expect(((await staleSend.json()) as any).code).toBe('VIEW_CHANGED');

    // Release A, then Tab 1 switches back to A and sees A's completed message
    hold.release();
    for (let i = 0; i < 60; i += 1) {
      const list = (await (await fetch(`${server.url}/api/workspaces`)).json()) as any;
      const wsA = list.workspaces.find((w: any) => w.id === STARTUP_WORKSPACE_ID);
      if (wsA.runningCount === 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const tab1BackA = ((await (
      await fetch(`${server.url}/api/workspaces/${STARTUP_WORKSPACE_ID}/select`, {
        method: 'POST',
        headers: headersFor('tab1', tab1SelB),
        body: JSON.stringify({ sessionId: sharedSessionId }),
      })
    ).json()) as any).state;
    expect(tab1BackA.messages.some((m: any) => m.content.includes('ws-a/app'))).toBe(true);

    // 3. Git isolation: partial stage on A, commit & push on B after switching B permission to full (A stays unaffected)
    writeFileSync(join(dirA, 'index.ts'), 'export const proj = "A-staged";\n', 'utf-8');
    execFileSync('git', ['add', 'index.ts'], { cwd: dirA, windowsHide: true });
    writeFileSync(join(dirA, 'index.ts'), 'export const proj = "A-worktree";\n', 'utf-8');
    const headABefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dirA, encoding: 'utf-8' }).trim();

    // Prepare commit in A at tab1BackA.epoch, then switch Tab 1 -> B -> A and verify old A plan is invalidated!
    const stA = (await (await fetch(`${server.url}/api/git/status`, { headers: headersFor('tab1', tab1BackA) })).json()) as any;
    const prepA = (await (
      await fetch(`${server.url}/api/git/prepare-commit`, {
        method: 'POST',
        headers: headersFor('tab1', tab1BackA),
        body: JSON.stringify({ revision: stA.revision }),
      })
    ).json()) as { planId: string };
    expect(prepA.planId).toBeTruthy();

    const tab1ToB2 = ((await (
      await fetch(`${server.url}/api/workspaces/${encodeURIComponent(wsBId)}/select`, {
        method: 'POST',
        headers: headersFor('tab1', tab1BackA),
        body: JSON.stringify({ sessionId: sharedSessionId }),
      })
    ).json()) as any).state;

    // Using A's planId in B is rejected
    const useAPlanInB = await fetch(`${server.url}/api/git/commit`, {
      method: 'POST',
      headers: headersFor('tab1', tab1ToB2),
      body: JSON.stringify({ planId: prepA.planId, message: 'wrong', requestId: 'c-wrong' }),
    });
    expect([403, 409]).toContain(useAPlanInB.status);

    // Even after returning to A (new epoch), old planId is STILL invalid!
    const tab1BackA2 = ((await (
      await fetch(`${server.url}/api/workspaces/${STARTUP_WORKSPACE_ID}/select`, {
        method: 'POST',
        headers: headersFor('tab1', tab1ToB2),
        body: JSON.stringify({ sessionId: sharedSessionId }),
      })
    ).json()) as any).state;
    const useOldAPlan = await fetch(`${server.url}/api/git/commit`, {
      method: 'POST',
      headers: headersFor('tab1', tab1BackA2),
      body: JSON.stringify({ planId: prepA.planId, message: 'stale epoch', requestId: 'c-stale' }),
    });
    expect(useOldAPlan.status).toBe(409);

    // Now on Tab 2 (in B): switch B permission to full (does not overwrite startup or leak secrets), modify B, stage, commit, push to bareB!
    const patchB = await fetch(`${server.url}/api/config`, {
      method: 'PATCH',
      headers: headersFor('tab2', bAfterReply),
      body: JSON.stringify({ permissionMode: 'full' }),
    });
    expect(patchB.status).toBe(200);
    // Notice startup secret still NOT in dirB
    expect(readFileSync(join(dirB, 'brainstormic.config.json'), 'utf-8')).not.toContain('sk-STARTUP-SECRET-1234');

    writeFileSync(join(dirB, 'index.ts'), 'export const proj = "B-committed";\n', 'utf-8');
    const stB = (await (await fetch(`${server.url}/api/git/status`, { headers: headersFor('tab2', bAfterReply) })).json()) as any;
    const stageB = await fetch(`${server.url}/api/git/stage-batch`, {
      method: 'POST',
      headers: headersFor('tab2', bAfterReply),
      body: JSON.stringify({
        action: 'stage',
        fileIds: [stB.files.find((f: any) => f.path === 'index.ts').fileId],
        revision: stB.revision,
        requestId: 'stage-b-1',
      }),
    });
    expect(stageB.status).toBe(200);
    const stB2 = ((await stageB.json()) as any).status;
    const prepBCommit = (await (
      await fetch(`${server.url}/api/git/prepare-commit`, {
        method: 'POST',
        headers: headersFor('tab2', bAfterReply),
        body: JSON.stringify({ revision: stB2.revision }),
      })
    ).json()) as any;
    const commitB = await fetch(`${server.url}/api/git/commit`, {
      method: 'POST',
      headers: headersFor('tab2', bAfterReply),
      body: JSON.stringify({ planId: prepBCommit.planId, message: 'commit in B', requestId: 'commit-b-1' }),
    });
    expect(commitB.status).toBe(200);
    const stB3 = ((await commitB.json()) as any).status;
    const prepBPush = (await (
      await fetch(`${server.url}/api/git/prepare-push`, {
        method: 'POST',
        headers: headersFor('tab2', bAfterReply),
        body: JSON.stringify({ revision: stB3.revision }),
      })
    ).json()) as any;
    const pushB = await fetch(`${server.url}/api/git/push`, {
      method: 'POST',
      headers: headersFor('tab2', bAfterReply),
      body: JSON.stringify({ planId: prepBPush.planId, requestId: 'push-b-1' }),
    });
    expect(pushB.status).toBe(200);

    // Verify A's HEAD, index, and bareA remote were completely untouched while bareB updated!
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dirA, encoding: 'utf-8' }).trim()).toBe(headABefore);
    expect(execFileSync('git', ['show', ':index.ts'], { cwd: dirA, encoding: 'utf-8' })).toBe('export const proj = "A-staged";\n');
    expect(execFileSync('git', ['rev-parse', 'master'], { cwd: bareB, encoding: 'utf-8' }).trim()).toBe(
      execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dirB, encoding: 'utf-8' }).trim(),
    );

    // Switching Tab 2 away to A and back to B still allows querying accepted operation record `commit-b-1`
    const tab2ToA = ((await (
      await fetch(`${server.url}/api/workspaces/${STARTUP_WORKSPACE_ID}/select`, {
        method: 'POST',
        headers: headersFor('tab2', bAfterReply),
      })
    ).json()) as any).state;
    const tab2BackB = ((await (
      await fetch(`${server.url}/api/workspaces/${encodeURIComponent(wsBId)}/select`, {
        method: 'POST',
        headers: headersFor('tab2', tab2ToA),
        body: JSON.stringify({ sessionId: sharedSessionId }),
      })
    ).json()) as any).state;
    const opCheck = await fetch(`${server.url}/api/git/operations/commit-b-1`, {
      headers: headersFor('tab2', tab2BackB),
    });
    expect(opCheck.status).toBe(200);
    expect(((await opCheck.json()) as any).status).toBe('succeeded');

    // 4. Removing B notifies Tab 2 (`workspace_removed`), blocks stale send with 409 WORKSPACE_REMOVED, preserves B's files
    const listBeforeDel = (await (await fetch(`${server.url}/api/workspaces`)).json()) as any;
    const delBRes = await fetch(`${server.url}/api/workspaces/${encodeURIComponent(wsBId)}`, {
      method: 'DELETE',
      headers: headersFor('tab1', tab1BackA2),
      body: JSON.stringify({ registryRevision: listBeforeDel.registryRevision }),
    });
    expect(delBRes.status).toBe(200);
    expect(existsSync(join(dirB, 'index.ts'))).toBe(true);

    const blockedTab2Send = await fetch(`${server.url}/api/message`, {
      method: 'POST',
      headers: headersFor('tab2', tab2BackB),
      body: JSON.stringify({ text: 'should not route to A' }),
    });
    expect(blockedTab2Send.status).toBe(409);

    // Re-adding B reads back its session history
    const rePrevB = (await (
      await fetch(`${server.url}/api/workspaces/preview`, {
        method: 'POST',
        headers: headersFor('tab1', tab1BackA2),
        body: JSON.stringify({ path: dirB }),
      })
    ).json()) as any;
    const reRegB = (await (
      await fetch(`${server.url}/api/workspaces`, {
        method: 'POST',
        headers: headersFor('tab1', tab1BackA2),
        body: JSON.stringify({ previewToken: rePrevB.previewToken, requestId: 'reg-b-2' }),
      })
    ).json()) as any;
    expect(reRegB.workspace.id).not.toBe(wsBId);
    const reSelB = ((await (
      await fetch(`${server.url}/api/workspaces/${encodeURIComponent(reRegB.workspace.id)}/select`, {
        method: 'POST',
        headers: headersFor('tab1', tab1BackA2),
        body: JSON.stringify({ sessionId: sharedSessionId }),
      })
    ).json()) as any).state;
    expect(reSelB.messages.some((m: any) => m.content.includes('ws-b/app'))).toBe(true);
  }, 45_000);

  it('blocks workspace management and attached workspaces on non-loopback remote listeners', async () => {
    const base = makeDir('bs-ws-remote-');
    const startup = join(base, 'startup');
    const other = join(base, 'other');
    const regDir = join(base, 'reg');
    mkdirSync(startup, { recursive: true });
    mkdirSync(other, { recursive: true });

    // Pre-register `other` in registry as if a local session added it earlier
    const local = await startWebServer({
      config: DEFAULT_CONFIG,
      cwd: startup,
      port: 0,
      workspaceRegistryDir: regDir,
    });
    const prev = (await (
      await fetch(`${local.url}/api/workspaces/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: other }),
      })
    ).json()) as any;
    const reg = (await (
      await fetch(`${local.url}/api/workspaces`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ previewToken: prev.previewToken, requestId: 'r-remote-prep' }),
      })
    ).json()) as any;
    const otherId = reg.workspace.id;
    await local.close();

    // Start remote 0.0.0.0 server sharing the same registry dir
    const remote = await startWebServer({
      config: DEFAULT_CONFIG,
      cwd: startup,
      host: '0.0.0.0',
      port: 0,
      workspaceRegistryDir: regDir,
    });
    servers.push(remote);

    const code = remote.issueLoginCode!();
    const loginRes = await fetch(`http://127.0.0.1:${remote.port}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;

    const st = (await (
      await fetch(`http://127.0.0.1:${remote.port}/api/state`, { headers: { Cookie: cookie } })
    ).json()) as any;
    expect(st.capabilities.workspaces).toBe(false);

    const wsList = (await (
      await fetch(`http://127.0.0.1:${remote.port}/api/workspaces`, { headers: { Cookie: cookie } })
    ).json()) as any;
    expect(wsList.workspaces).toHaveLength(1);
    expect(wsList.workspaces[0].id).toBe(STARTUP_WORKSPACE_ID);
    expect(wsList.workspaces[0].rootPath).toBeUndefined();

    const previewBlocked = await fetch(`http://127.0.0.1:${remote.port}/api/workspaces/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ path: other }),
    });
    expect(previewBlocked.status).toBe(403);
    const pickerBlocked = await fetch(`http://127.0.0.1:${remote.port}/api/workspaces/pick-folder`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: '{}',
    });
    expect(pickerBlocked.status).toBe(403);

    const selectBlocked = await fetch(`http://127.0.0.1:${remote.port}/api/workspaces/${encodeURIComponent(otherId)}/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: '{}',
    });
    expect(selectBlocked.status).toBe(403);
  });
});
