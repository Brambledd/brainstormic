import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { BrainstormRoom } from '../src/core/room.js';
import { compileWorkflow, WorkflowLibrary, type Iteration, type SavedWorkflow } from '../src/core/workflow.js';
import { workflowPresets } from '../src/core/workflow-presets.js';
import type { AgentAdapter, AdapterInvokeRequest } from '../src/core/types.js';
import { startWebServer } from '../src/web/server.js';

const dirs: string[] = [];
function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'bs-iteration-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const node = (id: string) => ({ id, agentId: 'codex', task: 'task-' + id, x: 1, y: 2 });
const edge = (from: string, to: string) => ({ from, to, includeTopic: false });
const review: Iteration = { evaluation: 'review', maxRounds: 3 };
const metric: Iteration = { evaluation: 'metric', field: 'score', direction: 'max', maxRounds: 3 };
const flow: SavedWorkflow = { id: 'f', name: 'test', revision: 1, nodes: [node('a')], edges: [], iteration: review };
const scored: SavedWorkflow = { ...flow, nodes: [{ ...node('a'), output: 'json' }], iteration: metric };
const result = (improved = true, reached = false) => JSON.stringify({ improved, reached, feedback: '需要补充风险' });
const scores = (...values: unknown[]) => values.map(score => JSON.stringify({ score }));

function fixture(answers: string[], maxTurnsPerWave = 24) {
  const calls: AdapterInvokeRequest[] = [];
  const adapter: AgentAdapter = {
    kind: 'codex',
    async checkAvailable() { return { ok: true }; },
    async *invoke(req) {
      calls.push(req);
      const text = answers[calls.length - 1];
      if (!text) throw Error('no fixture');
      yield { type: 'text_delta', text };
      yield { type: 'done' };
    },
  };
  const options = { cwd: temp(), adapters: new Map([['codex' as const, adapter]]),
    config: { ...DEFAULT_CONFIG, maxTurnsPerWave, permissionMode: 'full' as const, allowEdit: true } };
  const room = new BrainstormRoom(options);
  return { options, room, calls, end: () => room.getMessages().at(-1)! };
}

it('任何已有预设和满 24 节点图都可直接迭代，保留原拓扑', () => {
  for (const p of workflowPresets()) {
    const graph = { ...p.flow, nodes: p.flow.nodes.map(n => ({ ...n, agentId: 'codex' })) };
    expect(compileWorkflow({ ...graph, iteration: review })).toEqual({ ...compileWorkflow(graph), iteration: review });
  }
  const nodes = Array.from({ length: 24 }, (_, i) => node(String(i)));
  const edges = nodes.slice(1).map((n, i) => edge(String(i), n.id));
  expect(compileWorkflow({ ...flow, nodes, edges }).nodes).toHaveLength(24);
});

it('拒绝无界轮数、错误指标、无效接收者和非法策略', () => {
  for (const setting of [{ maxRounds: 0 }, { maxRounds: 101 }, { minutes: -1 }, { plateau: 1.1 },
    { evaluation: 'unknown' }, { feedbackTargets: ['missing'] }, { evaluation: 'decision' }, metric]) {
    expect(() => compileWorkflow({ ...flow, iteration: { ...review, ...setting } })).toThrow();
  }
});

it('图外评审收到实际交付，反馈和最佳稿传给下一轮，退步不覆盖最佳', async () => {
  const { room, calls, end } = fixture(['第一版', result(), '第二版', result(), '第三版', result(false), '独立运行']);
  await room.runWorkflow(flow, '目标');
  expect(calls).toHaveLength(6);
  expect(calls[2]!.prompt).toContain('需要补充风险');
  expect(calls[4]!.prompt).toContain('第二版');
  expect(calls[4]!.prompt).not.toContain('第一版');
  expect(calls.every(c => c.permissionMode === 'read-only' && !c.sessionId)).toBe(true);
  expect(end().meta).toMatchObject({ bestRound: 2, reached: false, workflowStatus: 'completed' });
  expect(room.getMessages().filter(m => m.phase === 'workflow:round')).toHaveLength(3);
  await room.runWorkflow({ ...flow, iteration: undefined }, '重新开始');
  expect(calls).toHaveLength(7);
  expect(calls[6]!.prompt).not.toMatch(/第二版|需要补充风险/);
});

it('两场历史分派各回收一次，纯汇集比较实际回答，各起点只回看自己的稿件', async () => {
  const graph: SavedWorkflow = { ...flow, nodes: [node('a'), node('b'), { ...node('out'), kind: 'collect' }],
    edges: [edge('a', 'out'), edge('b', 'out')] };
  // Anonymized parent sequences and which direct children explicitly returned to the owner.
  const samples = { '18-27': 2, '18-36': 2, '18-65': 1, '18-91': 2, '18-96': 0, '18-102': 0,
    '18-106': 0, '21-2': 0, '21-6': 0, '21-14': 0, '21-28': 0, '21-32': 3 };
  for (const [sample, mask] of Object.entries(samples)) {
    const replies = ['分支甲', '分支乙'].map((text, i) => text + (mask & (1 << i) ? '\n@codex 回传' : ''));
    const { room, calls, end } = fixture([...replies, result(), '新版甲', '新版乙', result(true, true)]);
    await room.runWorkflow(graph, sample);
    expect(calls).toHaveLength(6);
    expect(calls[2]!.prompt).toMatch(/分支甲[\s\S]*分支乙/);
    expect(calls[3]!.prompt).not.toContain('分支乙');
    expect(end().meta?.bestSeqs).toHaveLength(2);
    expect(end().meta?.reached).toBe(true);
  }
});

it('每轮重新选路，交接直接回答不会误用首次分派', async () => {
  const { room, calls } = fixture(['{"tasks":[{"to":"b","task":"验证"}]}','原稿',result(),
    '{"answer":"直接终稿"}',result(true,true)]);
  await room.runWorkflow({ ...flow, nodes: [{ ...node('a'), output: 'handoff' }, node('b'), { ...node('c'), kind: 'collect' }],
    edges: [edge('a','b'), edge('a','c'), edge('b','c')] }, '目标');
  expect(calls).toHaveLength(5);
  expect(calls[4]!.prompt).toContain('直接终稿');
});

it('指标按指定方向比较，达标即停，停滞与无效字段分别处理', async () => {
  const a = fixture(scores(3, 0, 1));
  await a.room.runWorkflow({ ...scored, iteration: { ...metric, direction: 'min', target: 0 } }, '优化');
  expect(a.calls).toHaveLength(2);
  expect(a.end().meta).toMatchObject({ bestRound: 2, reached: true });
  const b = fixture(scores(-1, -2, -3));
  await b.room.runWorkflow({ ...scored, iteration: { ...metric, plateau: 1 } }, '优化');
  expect(b.end().meta?.bestRound).toBe(1);
  expect(b.calls).toHaveLength(2);
  const c = fixture(scores(1, '100'));
  await c.room.runWorkflow(scored, '优化');
  expect(c.end().meta).toMatchObject({ bestRound: 1, workflowStatus: 'failed' });
});

it('审批轮次不可重放，拒绝后不再评审和启动新轮', async () => {
  const { room, calls, end } = fixture(['初稿', result(), '修改稿']);
  const run = room.runWorkflow({ ...flow, nodes: [{ ...node('a'), approval: true }] }, '审批');
  const pending = () => room.getWorkflowProgress()?.steps[0]?.status === 'approval' && room.getWorkflowProgress()?.round;
  await expect.poll(pending).toBe(1);
  const vote = { runId: room.getWorkflowProgress()!.runId, nodeId: 'a', attempt: 1, approved: true, round: 1 };
  room.decideWorkflow(vote);
  await expect.poll(pending).toBe(2);
  expect(() => room.decideWorkflow(vote)).toThrow();
  room.decideWorkflow({ ...vote, round: 2, approved: false });
  await run;
  expect(end().meta?.workflowStatus).toBe('canceled');
  expect(calls).toHaveLength(3);
});

it('预算包含轮末评审，取消与异常评审不派生新任务', async () => {
  const a = fixture(['初稿',result()], 3);
  await a.room.runWorkflow(flow,'预算');
  expect(a.calls).toHaveLength(2);
  expect(a.end().content).toContain('预算不足');
  const b = fixture(['初稿','invalid']);
  await b.room.runWorkflow(flow,'失败');
  expect(b.end().meta?.workflowStatus).toBe('failed');
  expect(b.calls).toHaveLength(2);
  const c = fixture(['初稿']);
  const run = c.room.runWorkflow(flow,'中断');
  c.room.abortCurrentWave();
  await run;
  expect(c.end().meta?.workflowStatus).toBe('canceled');
  expect(c.calls.length).toBeLessThanOrEqual(1);
});

it('临时开启不改库，保存循环设置升至 v3，显式关闭仅本次生效', async () => {
  const { options, calls } = fixture(scores(1, 3, 2, 4));
  const store = new WorkflowLibrary(options.cwd);
  const saved = store.save({ ...scored, id: undefined, iteration: undefined });
  const web = await startWebServer({ ...options, port: 0, workspaceRegistryDir: temp() });
  try {
    const url = web.url + '/api/workflows';
    const post = (body: unknown) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const run = { action: 'run', id: saved.id, topic: '优化', revision: 1, workflowVersion: 3 };
    expect((await post({ ...run, iteration: { ...metric, maxRounds: 0 } })).status).toBe(400);
    expect((await post({ ...run, iteration: metric })).status).toBe(202);
    await expect.poll(() => calls.length).toBe(3);
    expect(store.list()).toEqual([saved]);
    store.save({ ...saved, iteration: metric });
    const dir = join(options.cwd, '.brainstormic');
    const backup = readdirSync(dir).find(n => n.startsWith('workflows.json.pre-v3-'))!;
    expect(JSON.parse(readFileSync(join(dir, backup), 'utf8')).items).toEqual([saved]);
    expect(JSON.parse(readFileSync(join(options.cwd,'.brainstormic','workflows.json'),'utf8')).version).toBe(3);
    expect((await post({ ...run, revision: 2, iteration: null })).status).toBe(202);
    await expect.poll(() => calls.length).toBe(4);
    expect(store.list()[0]?.iteration).toEqual(metric);
  } finally { await web.close(); }
});

it('复用末步决策，返工意见只送给指定节点，规则评价不额外调用模型', async () => {
  const { calls, room, end } = fixture(['甲','乙','{"decision":"revise","feedback":"补成本"}',
    '新甲','新乙','{"decision":"pass","feedback":"接受"}']);
  await room.runWorkflow({ ...flow, nodes: [node('a'),node('b'),{ ...node('c'), output: 'decision' }],
    edges: [edge('a','b'),edge('b','c')], iteration: { maxRounds: 3, evaluation: 'decision', feedbackTargets: ['b'] } }, '核算');
  expect(calls).toHaveLength(6);
  expect(calls[3]!.prompt).not.toContain('补成本');
  expect(calls[4]!.prompt).toContain('补成本');
  expect(end().meta).toMatchObject({ reached: true, bestRound: 2 });
});

it('仅运行已配置的只读验证器，记录验证报告并在首轮成功后停止', async () => {
  const { options, calls } = fixture(['首稿']);
  const graph = { ...flow, iteration: { evaluation: 'verifier', maxRounds: 3, verifierId: 'local' } } as SavedWorkflow;
  const verifier = { id: 'local', command: 'node --version', name: '本地检查', timeoutMs: 10000 };
  const create = (readOnly: boolean) => new BrainstormRoom({ ...options, config: { ...options.config, verifiers: [{ ...verifier, readOnly }] } });
  expect(() => create(false).runWorkflow(graph, '检查')).toThrow(/只读验证器/);
  const room = create(true);
  await room.runWorkflow(graph, '检查');
  expect(calls).toHaveLength(1);
  expect(room.getMessages().find(m => m.phase === 'workflow:round')?.meta?.summary).toMatchObject({ verificationId: expect.any(String) });
  expect(room.getMessages().at(-1)?.meta).toMatchObject({ reached: true, bestRound: 1 });
});
