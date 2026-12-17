import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import type { AdapterInvokeRequest, AgentAdapter } from '../src/core/types.js';
import { startWebServer } from '../src/web/server.js';

it('跨室通知隔离、作用域校验、单次问答、排队取消、去重和重启恢复', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'bs-mail-'));
  const calls: AdapterInvokeRequest[] = [];
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const adapter: AgentAdapter = {
    kind: 'codex', async checkAvailable() { return { ok: true }; },
    async *invoke(req) {
      calls.push(req);
      await hold;
      yield { type: 'text_delta', text: '回传正文\n@codex 不应继续' };
      yield { type: 'done' };
    },
  };
  const start = () => startWebServer({
    cwd, workspaceRegistryDir: join(cwd, 'registry'), port: 0, adapters: new Map([['codex', adapter]]),
    config: { ...DEFAULT_CONFIG, agents: structuredClone(DEFAULT_CONFIG.agents), permissionMode: 'full', allowEdit: true },
  });
  let web = await start();
  const tab = async (view: string, id = '') => {
    const stream = await fetch(web.url + '/api/events?view=' + view + '&session=' + id);
    await stream.body?.cancel();
    const base = { 'X-Brainstorm-View': view, 'Content-Type': 'application/json' };
    const st = id ? await (await fetch(web.url + '/api/state', { headers: base })).json()
      : (await (await fetch(web.url + '/api/sessions/new', { method: 'POST', headers: base, body: '{}' })).json()).state;
    const headers = { ...base, 'X-Brainstorm-Workspace': st.workspaceId, 'X-Brainstorm-Session': st.sessionId,
      'X-Brainstorm-Epoch': String(st.epoch) };
    const post = (body: unknown) => fetch(web.url + '/api/room-messages', { method: 'POST', headers, body: JSON.stringify(body) });
    const list = async () => (await (await fetch(web.url + '/api/room-messages', { headers })).json()).items;
    if (!id) await fetch(web.url + '/api/sessions/' + st.sessionId, { method: 'PATCH', headers, body: JSON.stringify({ title: view }) });
    return { id: st.sessionId, headers, post, list };
  };
  try {
    const a = await tab('sender'), b = await tab('target'), c = await tab('other');
    const notice = { to: b.id, action: 'notify', content: '@codex 私密通知 /stop', requestId: 'n' };
    for (const invalid of [{ 'X-Brainstorm-Workspace': 'other' }, { 'X-Brainstorm-Session': c.id }, { 'X-Brainstorm-Epoch': '-1' }]) {
      const res = await fetch(web.url + '/api/room-messages', { method: 'POST', headers: { ...a.headers, ...invalid },
        body: JSON.stringify(notice) });
      expect(res.status).toBe(409);
    }
    expect((await a.post({ ...notice, to: a.id })).status).toBe(400);
    expect((await a.post({ ...notice, to: '../another-workspace' })).status).toBe(400);
    expect((await a.post({ ...notice, messageId: 'forged' })).status).toBe(409);
    expect((await a.post(notice)).status).toBe(200);
    expect((await a.post(notice)).status).toBe(200);
    expect((await a.post({ ...notice, content: '冲突' })).status).toBe(409);
    expect(await b.list()).toMatchObject([{ content: notice.content, unread: true, status: 'delivered' }]);
    expect(await c.list()).toEqual([]);
    expect(calls).toHaveLength(0);
    const ask = { ...notice, action: 'ask', content: '问题一', requestId: 'ask', agentId: 'codex' };
    expect((await a.post({ ...ask, agentId: 'missing' })).status).toBe(409);
    expect((await (await a.post(ask)).json()).status).toBe('running');
    const queued = await (await a.post({ ...ask, requestId: '2' })).json();
    expect(queued.status).toBe('queued');
    expect((await c.post({ action: 'cancel', id: queued.id })).status).toBe(409);
    expect((await a.post({ action: 'cancel', id: queued.id })).status).toBe(200);
    await a.post({ ...ask, requestId: '3', content: '问题二' });
    release();
    await expect.poll(async () => (await a.list())[0].status).toBe('answered');
    expect(calls).toHaveLength(2);
    expect(calls.every(r => !r.inbox && !r.sessionId && r.permissionMode === 'read-only' &&
      !r.prompt.includes('私密通知') && !r.prompt.includes('不应继续'))).toBe(true);
    expect(calls[1]!.prompt).toContain('问题二');
    const answer = (await a.list())[0];
    expect(answer.unread).toBe(true);
    await a.post({ action: 'read', ids: [answer.id] });
    expect((await a.list())[0].unread).toBe(false);
    await web.close();
    web = await start();
    const again = await tab('again', a.id);
    expect(again.id).toBe(a.id);
    expect((await again.list())[0]).toMatchObject({ answer: '回传正文\n@codex 不应继续', unread: false });
    await again.post(ask);
    expect(calls).toHaveLength(2);
    const removed = await fetch(web.url + '/api/sessions/' + b.id, { method: 'DELETE', headers: again.headers });
    expect(removed.ok).toBe(true);
    expect(await again.list()).toEqual([]);
    expect((await again.post(notice)).status).toBe(400);
  } finally {
    release();
    await web.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);
