import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { BrainstormRoom } from '../src/core/room.js';
import { SessionStore } from '../src/core/store.js';
import { formatUserMessagePayload, buildBranchSnapshots, uniqueBranchDeltas } from '../src/core/lineage.js';
import { changeMemory, readMemories, recallMemories } from '../src/core/memory-store.js';
import type { AdapterInvokeRequest, AgentAdapter, BrainstormConfig } from '../src/core/types.js';
import { startWebServer } from '../src/web/server.js';

const dirs: string[] = [];
function setup(reply = () => 'ok') {
  const cwd = mkdtempSync(join(tmpdir(), 'bs-p2-'));
  dirs.push(cwd);
  const calls: AdapterInvokeRequest[] = [];
  const adapter: AgentAdapter = {
    kind: 'codex', capabilities: { supportsReadOnly: true },
    async checkAvailable() { return { ok: true }; },
    async *invoke(req) {
      calls.push(req);
      yield { type: 'text_delta', text: reply() };
      yield { type: 'done' };
    },
  };
  const config: BrainstormConfig = { ...DEFAULT_CONFIG, permissionMode: 'full', allowEdit: true,
    agents: ['alpha','beta'].map(id => ({ id, name: id, aliases:['@' + id], adapter:'codex', role:'test', enabled:true })) };
  return { cwd, store: new SessionStore(cwd), calls, config, adapters: new Map([['codex', adapter]]) };
}
afterEach(() => { for (const cwd of dirs.splice(0)) rmSync(cwd, { recursive:true, force:true }); });

function branches() {
  const env = setup();
  const { store, cwd } = env;
  const add = (id: string, seq: number, content: string) => store.appendMessage(id, {
    id: id + seq, seq, content, role:'user', senderId:'user', senderName:'You', timestamp:seq,
  });
  store.createSession({ id:'main', cwd, title:'main', createdAt:1, updatedAt:1 });
  add('main',1,'common');
  for (const id of ['a','b','c','d']) {
    store.forkSession(id === 'b' ? 'a' : 'main', id === 'b' ? 2 : 1, {sessionId:id, title:id});
    add(id, id === 'b' ? 3 : 2, id === 'a' ? 'shared-design' : 'private-' + id);
  }
  return { ...env, add, existingSession:store.loadSession('main')! };
}

it('deduplicates nested deltas, returns short shares and folds every source', () => {
  const { store, add, existingSession } = branches();
  add('d', 3, 'long-'.repeat(5000));
  const group = (ids: string[]) => uniqueBranchDeltas(existingSession, store.listSessions(),
    ids.map(id => ({source:store.loadSession(id)!})));
  const refs = buildBranchSnapshots('main', group(['a','b','c','d']), 'ask', 24000);
  expect(refs[1]?.dedupedCount).toBe(1);
  expect(refs[3]!.snapshot.length).toBeGreaterThan(8000);
  expect(refs[3]?.truncated).toBe(true);
  const full = formatUserMessagePayload('ask',{branchRefs:refs});
  expect(full.length).toBeLessThanOrEqual(10800);
  expect(full.match(/shared-design/g)).toHaveLength(1);
  const compact = formatUserMessagePayload('ask',{branchRefs:refs, branchRefMode:'compact'});
  expect(compact.match(/跨分支参考/g)).toHaveLength(4);
  expect(compact).not.toContain('private-c');
  expect(buildBranchSnapshots('main',group(['b','a']),'ask',24000)[1]?.messageCount).toBe(0);
  expect(() => buildBranchSnapshots('main',group(['a','b']),'ask',1000)).toThrow(/不足/);
});

it('freezes all anchors, checks idempotency and indexes one edge for each source', async () => {
  const env = branches();
  const server = await startWebServer({ ...env, host:'127.0.0.1', port:0 });
  const post = (path: string, body: unknown) => fetch(server.url + '/api/' + path, {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body),
  });
  const preview = (sourceSessionIds: string[]) => post('sessions/lineage/preview',{sourceSessionIds});
  try {
    for (const ids of [[],['main'],['a','a'],['a','b','c','d','e']]) expect((await preview(ids)).status).toBe(400);
    const data = await (await preview(['a','b','c'])).json();
    expect(data.totalCount).toBe(3);
    expect(data.previews[1].dedupedCount).toBe(1);
    env.add('a',3,'future-message');
    const body = { sessionId:'main', text:'@alpha compare', clientRequestId:'group-001', branchRefs:data.previews };
    expect((await post('message',{...body, branchRefs:[{sessionId:'a'}]})).status).toBe(400);
    expect((await post('message',{...body,branchRefs:[{...data.previews[0],throughMessageId:'wrong'}]})).status).toBe(409);
    for (let i=0; i<2; i++) expect((await post('message',body)).status).toBe(202);
    expect((await post('message',{...body,branchRefs:data.previews.slice(1)})).status).toBe(409);
    await expect.poll(() => env.calls.length).toBe(1);
    expect(env.calls[0]?.prompt).toContain('private-b');
    expect(env.calls[0]?.prompt).not.toContain('future-message');
    const {lineage} = await (await fetch(server.url + '/api/sessions/lineage')).json();
    expect(lineage.crossBranchRefs).toHaveLength(3);
  } finally { await server.close(); }
});

it('recalls scoped failures by reason or invalidation and retires the updated record', () => {
  const { cwd } = setup();
  const input = { action:'create', type:'dead_end', requestId:'memory-01', content:'一次性读取',
    reason:'溢出 overflow', invalidationCondition:'分片 sharding', deadEndRef:{branchSessionId:'a'} } as const;
  expect(changeMemory(cwd,'primary',input)).toBe(true);
  expect(changeMemory(cwd,'primary',input)).toBe(false);
  expect(recallMemories(cwd,'other','overflow')).toEqual([]);
  expect(recallMemories(cwd,'primary','sharding')[0]?.line).toMatch(/勿重走.*overflow.*sharding/);
  const entry = readMemories(cwd).list('primary')[0]!;
  const edit = { action:'edit', id:entry.id, revision:1, requestId:'memory-02' } as const;
  expect(() => changeMemory(cwd,'primary',{...edit,invalidationCondition:'password=bad'})).toThrow(/凭据/);
  changeMemory(cwd,'primary',{...edit,invalidationCondition:'segmented'});
  expect(recallMemories(cwd,'primary','sharding')).toHaveLength(0);
  expect(recallMemories(cwd,'primary','overflow')[0]?.line).toContain('segmented');
  changeMemory(cwd,'primary',{...edit,action:'retire',requestId:'memory-03',revision:2});
  expect(recallMemories(cwd,'primary','overflow')).toHaveLength(0);
});

it.each(['pass','warn','block','broken','off'])('runs the pre-mortem once before planning (%s)', async verdict => {
  let first = verdict !== 'off';
  const env = setup(() => {
    if (!first) return '<team-ops>{"tasks":[],"decision":{"action":"complete","reason":"done"}}</team-ops>';
    first = false;
    return verdict === 'broken' ? 'invalid-review' : JSON.stringify({verdict,findings:['leak'],question:'which baseline?'});
  });
  const room = new BrainstormRoom(env);
  const goal = await room.startGoal({ title:'benchmark', goal:'compare', leadId:'alpha', preMortem:verdict !== 'off', allowWrite:true });
  if (verdict === 'block') {
    expect(goal).toMatchObject({status:'paused',pauseKind:'wait_human',preMortemDone:true,round:0});
    expect(goal.waitingQuestion).toContain('leak');
    expect(env.calls).toHaveLength(1);
    await room.resumeGoal('fixed');
  }
  if (verdict !== 'off') {
    expect(env.calls[0]).toMatchObject({agent:{id:'beta'},permissionMode:'read-only'});
    expect(env.calls[1]?.prompt).toContain('实验前审意见');
    expect(env.calls[1]?.prompt).toContain(verdict === 'broken' ? 'invalid-review' : 'leak');
  }
  expect(goal.status).toBe('completed');
  expect(goal.budget.turnsUsed).toBe(verdict === 'off' ? 1 : 2);
});
