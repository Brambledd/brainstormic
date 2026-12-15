import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { SessionStore } from '../src/core/store.js';
import type { AdapterHealth, AdapterInvokeRequest, AdapterKind, AgentAdapter, AgentEvent, BrainstormConfig } from '../src/core/types.js';
import { startWebServer, type WebServerHandle } from '../src/web/server.js';

class HoldableAdapter implements AgentAdapter {
  release?: () => void;
  started?: () => void;
  constructor(readonly kind: AdapterKind) {}

  async checkAvailable(): Promise<AdapterHealth> {
    return { ok: true, version: '1.0' };
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    yield { type: 'session_init', sessionId: `${this.kind}-1` };
    if (req.prompt.includes('HOLD')) {
      this.started?.();
      await new Promise<void>((r) => {
        this.release = r;
      });
    }
    yield { type: 'text_delta', text: 'done' };
    yield { type: 'done', finalText: 'done' };
  }
}

const tempDirs: string[] = [];
const servers: WebServerHandle[] = [];
const sseAborts: AbortController[] = [];
const sseResponses: Response[] = [];

async function subscribeView(baseUrl: string, view: string, sessionId?: string, extraHeaders: Record<string, string> = {}) {
  const ac = new AbortController();
  sseAborts.push(ac);
  const qs = new URLSearchParams({ view, ...(sessionId ? { session: sessionId } : {}), compact: '1' });
  const res = await fetch(`${baseUrl}/api/events?${qs}`, { signal: ac.signal, headers: extraHeaders });
  expect(res.status).toBe(200);
  sseResponses.push(res);
  const reader = res.body?.getReader();
  if (reader) {
    void (async () => {
      try {
        while (!(await reader.read()).done) {
          // Drain SSE stream so Undici never GCs or half-closes the connection mid-test.
        }
      } catch {
        // Expected on abort/close
      }
    })();
  }
  return { res, abort: () => ac.abort() };
}

function newTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bs-web-git-'));
  tempDirs.push(dir);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Web Tester',
    GIT_AUTHOR_EMAIL: 'web@example.com',
    GIT_COMMITTER_NAME: 'Web Tester',
    GIT_COMMITTER_EMAIL: 'web@example.com',
  };
  execFileSync('git', ['init', '-b', 'master'], { cwd: dir, env, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Web Tester'], { cwd: dir, env, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'web@example.com'], { cwd: dir, env, windowsHide: true });
  writeFileSync(join(dir, 'index.ts'), 'export const a = 1;\n', 'utf-8');
  execFileSync('git', ['add', 'index.ts'], { cwd: dir, env, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env, windowsHide: true });
  return dir;
}

function makeConfig(permissionMode: 'read-only' | 'edit' | 'full' = 'full'): BrainstormConfig {
  return {
    ...DEFAULT_CONFIG,
    permissionMode,
    allowEdit: permissionMode !== 'read-only',
    agents: DEFAULT_CONFIG.agents.slice(0, 2).map((a) => ({ ...a, aliases: [...a.aliases] })),
  };
}

afterEach(async () => {
  sseResponses.length = 0;
  while (sseAborts.length > 0) {
    sseAborts.pop()!.abort();
  }
  while (servers.length > 0) {
    await servers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 4 });
  }
});

describe('Web Git APIs, authorization, scope isolation & bidirectional mutex', () => {
  it('enforces read-only/edit vs full authorization, headers, and cross-view scope isolation', async () => {
    const repo = newTempRepo();
    writeFileSync(join(repo, 'index.ts'), 'export const a = 2;\n', 'utf-8');

    const handle = await startWebServer({
      config: makeConfig('edit'),
      cwd: repo,
      port: 0,
      adapters: new Map<AdapterKind, AgentAdapter>([['claude', new HoldableAdapter('claude')]]),
      store: new SessionStore(repo),
    });
    servers.push(handle);

    const stateRes = await (await fetch(`${handle.url}/api/state`)).json() as {
      sessionId: string;
      capabilities: { git: boolean };
    };
    expect(stateRes.capabilities?.git).toBe(true);
    const sid = stateRes.sessionId;
    await subscribeView(handle.url, 'v1', sid);
    await subscribeView(handle.url, 'v2', sid);
    const h1 = { 'Content-Type': 'application/json', 'X-Brainstorm-View': 'v1', 'X-Brainstorm-Session': sid };
    const h2 = { 'Content-Type': 'application/json', 'X-Brainstorm-View': 'v2', 'X-Brainstorm-Session': sid };

    const stRes = await fetch(`${handle.url}/api/git/status`, { headers: h1 });
    expect(stRes.status).toBe(200);
    const st = (await stRes.json()) as { revision: string; permissions: { canRead: boolean; canWrite: boolean }; files: Array<{ fileId: string; layer: string }> };
    expect(st.permissions.canRead).toBe(true);
    expect(st.permissions.canWrite).toBe(false);

    // Edit mode refuses prepare-commit & stage
    const prepDenied = await fetch(`${handle.url}/api/git/prepare-commit`, {
      method: 'POST',
      headers: h1,
      body: JSON.stringify({ revision: st.revision }),
    });
    expect(prepDenied.status).toBe(403);

    // Switch to full permission
    expect(
      (await fetch(`${handle.url}/api/config`, { method: 'PATCH', headers: h1, body: JSON.stringify({ permissionMode: 'full' }) })).status,
    ).toBe(200);

    const stFull = (await (await fetch(`${handle.url}/api/git/status`, { headers: h1 })).json()) as typeof st;
    expect(stFull.permissions.canWrite).toBe(true);

    const diffRes = await fetch(`${handle.url}/api/git/diff`, {
      method: 'POST',
      headers: h1,
      body: JSON.stringify({ fileId: stFull.files[0]!.fileId, layer: 'unstaged', revision: stFull.revision }),
    });
    const diffBody = (await diffRes.json()) as { fileToken: string; error?: string; code?: string };
    expect(diffRes.status, JSON.stringify(diffBody)).toBe(200);
    const diff = diffBody;
    expect(diff.fileToken).toBeTruthy();

    // Missing view/session headers must be rejected
    const missingHdr = await fetch(`${handle.url}/api/git/stage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileToken: diff.fileToken, requestId: 'r-no-hdr' }),
    });
    expect(missingHdr.status).toBe(400);

    // Cross-view token reuse must be rejected (403)
    const crossView = await fetch(`${handle.url}/api/git/stage`, {
      method: 'POST',
      headers: h2,
      body: JSON.stringify({ fileToken: diff.fileToken, requestId: 'r-cross' }),
    });
    expect(crossView.status).toBe(403);

    // Valid stage -> prepare -> commit via HTTP
    const stageOk = await fetch(`${handle.url}/api/git/stage`, {
      method: 'POST',
      headers: h1,
      body: JSON.stringify({ fileToken: diff.fileToken, requestId: 'r-stage' }),
    });
    expect(stageOk.status).toBe(200);
    const stAfterStage = (await stageOk.json()) as { revision: string };

    const prepOk = await fetch(`${handle.url}/api/git/prepare-commit`, {
      method: 'POST',
      headers: h1,
      body: JSON.stringify({ revision: stAfterStage.revision }),
    });
    expect(prepOk.status, await prepOk.clone().text()).toBe(200);
    const plan = (await prepOk.json()) as { planId: string };

    const commitOk = await fetch(`${handle.url}/api/git/commit`, {
      method: 'POST',
      headers: h1,
      body: JSON.stringify({ planId: plan.planId, message: 'web api commit', requestId: 'r-commit' }),
    });
    expect(commitOk.status).toBe(200);
    const committed = (await commitOk.json()) as { commitOid: string };
    expect(committed.commitOid).toMatch(/^[0-9a-f]{40,}$/);
  }, 30_000);

  it('blocks Git writes while any room is busy and disables Git write on non-loopback host', async () => {
    const repo = newTempRepo();
    writeFileSync(join(repo, 'index.ts'), 'export const a = 3;\n', 'utf-8');
    const claude = new HoldableAdapter('claude');
    let markStarted!: () => void;
    const started = new Promise<void>((r) => {
      markStarted = r;
    });
    claude.started = markStarted;

    const handle = await startWebServer({
      config: makeConfig('full'),
      cwd: repo,
      port: 0,
      adapters: new Map<AdapterKind, AgentAdapter>([['claude', claude]]),
      store: new SessionStore(repo),
    });
    servers.push(handle);

    const roomA = ((await (await fetch(`${handle.url}/api/state`)).json()) as { sessionId: string }).sessionId;
    await subscribeView(handle.url, 'viewA', roomA);
    const hA = { 'Content-Type': 'application/json', 'X-Brainstorm-View': 'viewA', 'X-Brainstorm-Session': roomA };
    const stBefore = (await (await fetch(`${handle.url}/api/git/status`, { headers: hA })).json()) as {
      revision: string;
      files: Array<{ fileId: string }>;
    };
    const diffBefore = (await (
      await fetch(`${handle.url}/api/git/diff`, {
        method: 'POST',
        headers: hA,
        body: JSON.stringify({ fileId: stBefore.files[0]!.fileId, layer: 'unstaged', revision: stBefore.revision }),
      })
    ).json()) as { fileToken: string };

    // Start busy turn in Room A
    const msgRes = await fetch(`${handle.url}/api/message`, {
      method: 'POST',
      headers: hA,
      body: JSON.stringify({ text: '@claude HOLD' }),
    });
    expect(msgRes.status, await msgRes.clone().text()).toBe(202);
    await started;

    // Room B tries to stage while Room A is busy -> 409
    await subscribeView(handle.url, 'viewB', roomA);
    const roomB = ((await (await fetch(`${handle.url}/api/sessions/new`, { method: 'POST', headers: { 'X-Brainstorm-View': 'viewB', 'X-Brainstorm-Session': roomA } })).json()) as {
      state: { sessionId: string };
    }).state.sessionId;
    const hB = { 'Content-Type': 'application/json', 'X-Brainstorm-View': 'viewB', 'X-Brainstorm-Session': roomB };
    const blockedStage = await fetch(`${handle.url}/api/git/stage`, {
      method: 'POST',
      headers: hA,
      body: JSON.stringify({ fileToken: diffBefore.fileToken, requestId: 'r-busy-block' }),
    });
    expect(blockedStage.status).toBe(409);

    const blockedPrep = await fetch(`${handle.url}/api/git/prepare-commit`, {
      method: 'POST',
      headers: hB,
      body: JSON.stringify({ revision: stBefore.revision }),
    });
    expect(blockedPrep.status).toBe(409);

    claude.release?.();

    // Non-loopback host disables Git writes with 403
    const remoteHandle = await startWebServer({
      config: makeConfig('full'),
      cwd: repo,
      host: '0.0.0.0',
      port: 0,
      adapters: new Map<AdapterKind, AgentAdapter>([['claude', new HoldableAdapter('claude')]]),
      store: new SessionStore(repo),
    });
    servers.push(remoteHandle);
    const code = remoteHandle.issueLoginCode!();
    const loginRes = await fetch(`http://127.0.0.1:${remoteHandle.port}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
    const remoteState = (await (await fetch(`http://127.0.0.1:${remoteHandle.port}/api/state`, { headers: { Cookie: cookie } })).json()) as {
      sessionId: string;
    };
    await subscribeView(`http://127.0.0.1:${remoteHandle.port}`, 'rv', remoteState.sessionId, { Cookie: cookie });
    const rHdr = { 'Content-Type': 'application/json', Cookie: cookie, 'X-Brainstorm-View': 'rv', 'X-Brainstorm-Session': remoteState.sessionId };
    const rSt = (await (await fetch(`http://127.0.0.1:${remoteHandle.port}/api/git/status`, { headers: rHdr })).json()) as {
      revision: string;
      permissions: { canWrite: boolean };
    };
    expect(rSt.permissions.canWrite).toBe(false);
    for (const operation of ['fetch', 'incoming-diff', 'pull']) {
      const response = await fetch('http://127.0.0.1:' + remoteHandle.port + '/api/git/' + operation, {
        method: 'POST', headers: rHdr, body: '{}',
      });
      expect(response.status).toBe(403);
    }
    const rPrep = await fetch(`http://127.0.0.1:${remoteHandle.port}/api/git/prepare-commit`, {
      method: 'POST',
      headers: rHdr,
      body: JSON.stringify({ revision: rSt.revision }),
    });
    expect(rPrep.status).toBe(403);
    expect(readFileSync(join(repo, 'index.ts'), 'utf-8')).toBe('export const a = 3;\n');
  }, 30_000);

  it('blocks room message/roundtable/vote/permission mutations while Git holds the write lock (reverse mutex)', async () => {
    const repo = newTempRepo();
    writeFileSync(join(repo, 'index.ts'), 'export const a = 4;\n', 'utf-8');
    const claude = new HoldableAdapter('claude');

    const handle = await startWebServer({
      config: makeConfig('full'),
      cwd: repo,
      port: 0,
      adapters: new Map<AdapterKind, AgentAdapter>([['claude', claude]]),
      store: new SessionStore(repo),
    });
    servers.push(handle);

    const stateRes = (await (await fetch(`${handle.url}/api/state`)).json()) as { sessionId: string };
    await subscribeView(handle.url, 'v1', stateRes.sessionId);
    const hdr = { 'Content-Type': 'application/json', 'X-Brainstorm-View': 'v1', 'X-Brainstorm-Session': stateRes.sessionId };

    // Install a hook that holds the Git commit in flight while we probe room endpoints
    const hookFile = join(repo, '.git', 'hooks', 'pre-commit');
    const markerFile = join(repo, '.hook-active');
    const releaseFile = join(repo, '.hook-release');
    writeFileSync(
      hookFile,
      `#!/bin/sh\ntouch "${markerFile.replace(/\\/g, '/')}"\ni=0\nwhile [ ! -f "${releaseFile.replace(/\\/g, '/')}" ] && [ $i -lt 100 ]; do\n  sleep 0.05\n  i=$((i + 1))\ndone\nexit 0\n`,
      'utf-8',
    );

    const st = (await (await fetch(`${handle.url}/api/git/status`, { headers: hdr })).json()) as {
      revision: string;
      files: Array<{ fileId: string }>;
    };
    const diff = (await (
      await fetch(`${handle.url}/api/git/diff`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ fileId: st.files[0]!.fileId, layer: 'unstaged', revision: st.revision }),
      })
    ).json()) as { fileToken: string };
    await fetch(`${handle.url}/api/git/stage`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ fileToken: diff.fileToken, requestId: 'rev-stage' }),
    });
    const st2 = (await (await fetch(`${handle.url}/api/git/status`, { headers: hdr })).json()) as { revision: string };
    const plan = (await (
      await fetch(`${handle.url}/api/git/prepare-commit`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ revision: st2.revision }),
      })
    ).json()) as { planId: string };

    // Start commit in background; wait until hook is running
    const commitPromise = fetch(`${handle.url}/api/git/commit`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ planId: plan.planId, message: 'slow hook commit', requestId: 'rev-commit' }),
    });

    const { existsSync } = await import('node:fs');
    for (let i = 0; i < 80 && !existsSync(markerFile); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(existsSync(markerFile)).toBe(true);

    // Reverse mutex checks while Git write lock is held -> all must return 409 (never 202!)
    const [msgRes, rtRes, cfgRes, secondPrep] = await Promise.all([
      fetch(`${handle.url}/api/message`, { method: 'POST', headers: hdr, body: JSON.stringify({ text: '@claude hello' }) }),
      fetch(`${handle.url}/api/roundtable`, { method: 'POST', headers: hdr, body: JSON.stringify({ topic: 'blocked' }) }),
      fetch(`${handle.url}/api/config`, { method: 'PATCH', headers: hdr, body: JSON.stringify({ permissionMode: 'edit' }) }),
      fetch(`${handle.url}/api/git/prepare-commit`, { method: 'POST', headers: hdr, body: JSON.stringify({ revision: st2.revision }) }),
    ]);

    expect(msgRes.status).toBe(409);
    expect(rtRes.status).toBe(409);
    expect(cfgRes.status).toBe(409);
    expect(secondPrep.status).toBe(409);

    writeFileSync(releaseFile, 'go', 'utf-8');
    const commitRes = await commitPromise;
    expect(commitRes.status).toBe(200);
  }, 30_000);

  it('supports stage-batch, prepare-push, and push HTTP routes with scope isolation', async () => {
    const bareRemote = mkdtempSync(join(tmpdir(), 'bs-web-git-bare-'));
    tempDirs.push(bareRemote);
    execFileSync('git', ['init', '--bare', '-b', 'master'], { cwd: bareRemote, windowsHide: true });

    const repo = newTempRepo();
    execFileSync('git', ['remote', 'add', 'origin', bareRemote], { cwd: repo, windowsHide: true });
    writeFileSync(join(repo, 'index.ts'), 'export const a = 42;\n', 'utf-8');

    const handle = await startWebServer({
      config: makeConfig('full'),
      cwd: repo,
      port: 0,
      adapters: new Map<AdapterKind, AgentAdapter>([['claude', new HoldableAdapter('claude')]]),
      store: new SessionStore(repo),
    });
    servers.push(handle);

    const sid = ((await (await fetch(`${handle.url}/api/state`)).json()) as { sessionId: string }).sessionId;
    await subscribeView(handle.url, 'v1', sid);
    await subscribeView(handle.url, 'v2', sid);
    const h1 = { 'Content-Type': 'application/json', 'X-Brainstorm-View': 'v1', 'X-Brainstorm-Session': sid };
    const h2 = { 'Content-Type': 'application/json', 'X-Brainstorm-View': 'v2', 'X-Brainstorm-Session': sid };

    const st0 = (await (await fetch(`${handle.url}/api/git/status`, { headers: h1 })).json()) as {
      revision: string;
      remotes: string[];
    };
    expect(st0.remotes).toEqual(['origin']);

    const batchRes = await fetch(`${handle.url}/api/git/stage-batch`, {
      method: 'POST',
      headers: h1,
      body: JSON.stringify({ action: 'stage', all: true, revision: st0.revision, requestId: 'wb-stage-1' }),
    });
    expect(batchRes.status).toBe(200);
    const batchBody = (await batchRes.json()) as { revision: string; affectedCount: number };
    expect(batchBody.affectedCount).toBe(1);

    const prepCommit = (await (
      await fetch(`${handle.url}/api/git/prepare-commit`, {
        method: 'POST',
        headers: h1,
        body: JSON.stringify({ revision: batchBody.revision }),
      })
    ).json()) as { planId: string };
    const committed = (await (
      await fetch(`${handle.url}/api/git/commit`, {
        method: 'POST',
        headers: h1,
        body: JSON.stringify({ planId: prepCommit.planId, message: 'http batch commit', requestId: 'wb-commit-1' }),
      })
    ).json()) as { revision: string };

    const prepPushRes = await fetch(`${handle.url}/api/git/prepare-push`, {
      method: 'POST',
      headers: h1,
      body: JSON.stringify({ revision: committed.revision }),
    });
    expect(prepPushRes.status).toBe(200);
    const pushPlan = (await prepPushRes.json()) as { planId: string; setUpstream: boolean };
    expect(pushPlan.setUpstream).toBe(true);

    // Cross-view push plan reuse must be rejected (403)
    const crossPush = await fetch(`${handle.url}/api/git/push`, {
      method: 'POST',
      headers: h2,
      body: JSON.stringify({ planId: pushPlan.planId, requestId: 'wb-push-cross' }),
    });
    expect(crossPush.status).toBe(403);

    // Valid push succeeds and updates bare remote
    const pushOk = await fetch(`${handle.url}/api/git/push`, {
      method: 'POST',
      headers: h1,
      body: JSON.stringify({ planId: pushPlan.planId, requestId: 'wb-push-ok' }),
    });
    expect(pushOk.status).toBe(200);
    const pushed = (await pushOk.json()) as { remote: string; status: { upstream: string | null; ahead: number | null } };
    expect(pushed.remote).toBe('origin');
    expect(pushed.status.upstream).toBe('origin/master');
    expect(pushed.status.ahead).toBe(0);
    const remoteHead = execFileSync('git', ['rev-parse', 'refs/heads/master'], { cwd: bareRemote, encoding: 'utf-8', windowsHide: true }).trim();
    const localHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf-8', windowsHide: true }).trim();
    expect(remoteHead).toBe(localHead);
  }, 30_000);
});
