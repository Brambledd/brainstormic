import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { BrainstormRoom } from '../src/core/room.js';
import { compileWorkflow, previewBranches, WorkflowLibrary, type WorkflowNode } from '../src/core/workflow.js';
import { scheduleWorkflow } from '../src/core/workflow-runner.js';
import { workflowPresets } from '../src/core/workflow-presets.js';
import type { AdapterInvokeRequest, AgentAdapter } from '../src/core/types.js';
import { startWebServer } from '../src/web/server.js';

const dirs: string[] = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'bs-workflow-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const node = (id: string) => ({ id, agentId: 'codex', task: 'task-' + id, x: 50, y: 50 });
const edge = (from: string, to: string) => ({ from, to, includeTopic: false });
const chain = {
  name: '方案评审', nodes: [node('C'), node('A'), node('B')],
  edges: [edge('B', 'C'), { ...edge('A', 'B'), includeTopic: true }],
};
const saved = { ...chain, id: 'flow', revision: 1 };

function setup(fail = false, answers: string[] = []) {
  const calls: AdapterInvokeRequest[] = [];
  const adapter: AgentAdapter = {
    kind: 'codex',
    async checkAvailable() { return { ok: true }; },
    async *invoke(req) {
      calls.push(req);
      const index = calls.length;
      if (fail && index === 2) throw new Error('mock error');
      yield { type: 'session_init', sessionId: 'private-' + index };
      yield { type: 'text_delta', text: answers[index - 1] ?? ('delivery-' + index + '\n@codex unexpected') };
      yield { type: 'done' };
    },
  };
  const options = {
    cwd: fixture(), adapters: new Map([['codex' as const, adapter]]),
    config: { ...DEFAULT_CONFIG, agents: DEFAULT_CONFIG.agents.map(a => ({ ...a })), permissionMode: 'full' as const, allowEdit: true },
  };
  return { calls, options, room: new BrainstormRoom(options) };
}

describe('顺序工作流', () => {
  it('按边排序，禁止多个终点、环、重复 ID 和缺失任务', () => {
    expect(compileWorkflow(chain).nodes.map(n => n.id)).toEqual(['A', 'B', 'C']);
    for (const edges of [[], [edge('A', 'B'), edge('A', 'C')], [edge('A', 'B'), edge('A', 'B')],
      [edge('A', 'B'), edge('B', 'A')], [edge('A', 'A'), edge('B', 'X')]]) {
      expect(() => compileWorkflow({ ...chain, edges })).toThrow();
    }
    expect(() => compileWorkflow({ ...chain, nodes: [node('A'), node('A'), node('C')] })).toThrow();
    expect(() => compileWorkflow({ ...chain, nodes: [{ ...node('A'), task: ' ' }] })).toThrow();
  });

  it('跨实例读取工作区库，拒绝过期写入，删除不影响其他工作区', () => {
    const cwd = fixture();
    const store = new WorkflowLibrary(cwd);
    const item = store.save(chain);
    expect(new WorkflowLibrary(cwd).list()).toEqual([item]);
    expect(new WorkflowLibrary(fixture()).list()).toEqual([]);
    const updated = store.save({ ...item, name: '新版' });
    expect(updated.revision).toBe(2);
    expect(() => store.save({ ...item })).toThrow(/更新/);
    expect(() => store.remove(item.id, 1)).toThrow(/更新/);
    store.remove(item.id, 2);
    expect(store.list()).toEqual([]);
  });

  it('同一成员重复执行不续接会话，按连线传原题和直接上游，不解析传球', async () => {
    const { room, calls } = setup();
    await room.runWorkflow(saved, 'topic-only');
    expect(calls).toHaveLength(3);
    expect(calls.every(c => c.permissionMode === 'read-only' && !c.allowEdit && !c.sessionId && !c.inbox)).toBe(true);
    expect(calls[0]!.prompt).toContain('task-A');
    expect(calls[1]!.prompt).toContain('delivery-1');
    expect(calls[1]!.prompt).toContain('topic-only');
    expect(calls[2]!.prompt).toContain('delivery-2');
    expect(calls[2]!.prompt).not.toMatch(/topic-only|delivery-1|task-A/);
    expect(room.getMessages().at(-1)?.content).toContain('已完成');
    expect(room.getActiveProtocol()).toBeNull();
    await room.sendUserMessage('@codex 下一题');
    expect(calls[3]!.sessionId).toBeUndefined();
  });

  it('上游执行失败时不再调用后续步骤', async () => {
    const { room, calls } = setup(true);
    await room.runWorkflow(saved, 'foo');
    expect(calls).toHaveLength(2);
    expect(room.getMessages().at(-1)?.content).toContain('失败');
    expect(room.isBusy).toBe(false);
  });

  it('中止、重复启动及无效成员不会误触发后续步骤', async () => {
    const { room, calls } = setup();
    expect(() => room.runWorkflow({ ...saved, nodes: [{ ...node('C'), agentId: 'absent' }, node('A'), node('B')] }, 'foo')).toThrow();
    expect(room.getMessages()).toHaveLength(0);
    const task = room.runWorkflow(saved, 'foo');
    const duplicate = room.runWorkflow(saved, 'bar');
    expect(room.abortCurrentWave()).toBe(true);
    await expect(duplicate).rejects.toThrow();
    await task;
    expect(calls.length).toBeLessThanOrEqual(1);
    expect(room.getMessages().at(-1)?.content).toContain('中止');
  });

  it('Web 保存与启动分离，运行只接受已保存版本', async () => {
    const { options, calls } = setup();
    const web = await startWebServer({ ...options, port: 0, workspaceRegistryDir: fixture() });
    try {
      const endpoint = web.url + '/api/workflows';
      const post = (body: unknown) => fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      expect((await post({ action: 'save', ...chain, edges: [] })).status).toBe(400);
      const { item } = await (await post({ action: 'save', ...chain })).json();
      expect((await (await fetch(endpoint)).json()).items).toEqual([item]);
      const run = { action: 'run', id: item.id, revision: 1, topic: 'topic' };
      expect((await post({ ...run, revision: 0 })).status).toBe(409);
      expect((await post({ ...run, topic: '' })).status).toBe(400);
      expect(calls).toHaveLength(0);
      expect((await post(run)).status).toBe(202);
      await expect.poll(() => calls.length).toBe(3);
      expect((await fetch(web.url + '/api/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: 'old' }) })).status).toBe(409);
    } finally { await web.close(); }
  });
});

const branch = (id: string) => ({ ...node(id), agentId: id });
const parallel = (join: WorkflowNode['join'] = 'all', minimum?: number) => ({
  ...saved, nodes: [branch('A'), branch('B'), { ...branch('C'), join, minimum }],
  edges: [edge('A', 'C'), edge('B', 'C')],
});
function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

describe('并行工作流', () => {
  it('同时至多四个分支，全局中止不会继续拉起排队或汇聚任务', async () => {
    const ids = ['A', 'B', 'C', 'D', 'E', 'F'];
    const graph = compileWorkflow({ name: 'cap', nodes: [...ids.map(branch), branch('G')], edges: ids.map(id => edge(id, 'G')) });
    const controller = new AbortController();
    const started: string[] = [];
    const task = scheduleWorkflow<string>(graph, {
      signal: controller.signal, onChange() {},
      async execute(n, _, signal) {
        started.push(n.id);
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve()));
        return { status: 'canceled' };
      },
    });
    await Promise.resolve();
    controller.abort();
    const steps = await task;
    expect(started).toEqual(ids.slice(0, 4));
    expect(steps.filter(s => s.status === 'canceled')).toHaveLength(4);
    expect(steps.filter(s => s.status === 'skipped')).toHaveLength(3);
  });

  it('同时成功只取最早的 N 份，后续结果不会改变已冻结输入', async () => {
    const graph = compileWorkflow({ name: 'quorum', nodes: [branch('A'), branch('B'), branch('C'),
      { ...branch('D'), join: 'quorum', minimum: 2 }], edges: ['A','B','C'].map(id => edge(id, 'D')) });
    const steps = await scheduleWorkflow<string>(graph, {
      signal: new AbortController().signal, onChange() {},
      async execute(n) {
        if (n.id === 'A') await Promise.resolve();
        return { status: 'completed', value: n.id };
      },
    });
    expect(steps.at(-1)?.inputs).toEqual(['B', 'C']);
  });
  it('校验汇聚参数、单一出口与无环，保留旧版单链', () => {
    expect(compileWorkflow(parallel()).nodes.map(n => n.id)).toEqual(['A', 'B', 'C']);
    for (const minimum of [0, 1.1, 3, NaN, undefined]) {
      expect(() => compileWorkflow(parallel('quorum', minimum))).toThrow(/成功数/);
    }
    expect(() => compileWorkflow({ ...parallel(), edges: [edge('A','C'), { ...edge('B','C'), includeTopic: true }] })).toThrow(/原题/);
    expect(() => compileWorkflow({ ...parallel(), edges: [edge('A','B'), edge('B','A'), edge('A','C')] })).toThrow(/循环/);
    expect(() => compileWorkflow({ ...chain, nodes: [node('A'), { ...node('B'), kind: 'collect' }, node('C')] })).toThrow(/汇集/);
  });

  it('不同成员同时启动，逆序完成仍按拓扑序传递直接上游，屏蔽原题与旁支', async () => {
    const pending = gate();
    const calls: AdapterInvokeRequest[] = [];
    const adapter: AgentAdapter = {
      kind: 'codex', async checkAvailable() { return { ok: true }; },
      async *invoke(req) {
        calls.push(req);
        if (req.agent.id === 'A') await pending.wait;
        yield { type: 'text_delta', text: 'private-' + req.agent.id };
        yield { type: 'done' };
      },
    };
    const config = { ...DEFAULT_CONFIG, agents: ['A','B','C'].map(id => ({ ...DEFAULT_CONFIG.agents[1]!, id, name: id })) };
    const room = new BrainstormRoom({ cwd: fixture(), config, adapters: new Map([['codex', adapter]]) });
    const task = room.runWorkflow(parallel(), 'private-topic');
    await expect.poll(() => room.getWorkflowProgress()?.steps.map(s => s.status)).toEqual(['running','completed','waiting']);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.prompt).not.toContain('task-A');
    pending.release();
    await task;
    expect(calls).toHaveLength(3);
    expect(calls[2]!.prompt).toMatch(/private-A[\s\S]*private-B/);
    expect(calls[2]!.prompt).not.toContain('private-topic');
    expect(room.getWorkflowProgress()).toBeUndefined();
    expect(room.getMessages().at(-1)?.meta?.progress).toMatchObject({steps: [{}, {}, { inputs: ['A','B'] }]});
  });

  it('首个成功立即汇聚并释放多余分支，阻止同一成员同时执行', async () => {
    let aborted = false;
    const seen: string[] = [];
    const progress = await scheduleWorkflow<string>(compileWorkflow(parallel('any')), {
      signal: new AbortController().signal, onChange() {},
      async execute(n, inputs, signal) {
        seen.push(n.id);
        if (n.id === 'B') await new Promise<void>(resolve => signal.addEventListener('abort', () => { aborted = true; resolve(); }));
        if (n.id === 'C') expect(inputs).toEqual(['A']);
        return { status: 'completed', value: n.id };
      },
    });
    expect(aborted).toBe(true);
    expect(progress.map(x => x.status)).toEqual(['completed','canceled','completed']);
    expect(seen).toEqual(['A','B','C']);
    const { room, calls } = setup();
    const flow = parallel('any');
    await room.runWorkflow({ ...flow, nodes: flow.nodes.map(n => ({ ...n, agentId: 'codex' })) }, 'question');
    expect(calls).toHaveLength(2);
    expect(calls[1]!.prompt).toContain('task-C');
  });

  it('任一汇聚不能中止另一条严格路径所需的共享上游', async () => {
    const flow = parallel('any');
    const graph = compileWorkflow({ ...flow, nodes: [...flow.nodes, branch('D')],
      edges: [...flow.edges, edge('B','D'), edge('C','D')] });
    const pending = gate();
    const steps = await scheduleWorkflow<string>(graph, {
      signal: new AbortController().signal, onChange() {},
      async execute(n, inputs, signal) {
        if (n.id === 'B') { await pending.wait; expect(signal.aborted).toBe(false); }
        if (n.id === 'C') pending.release();
        if (n.id === 'D') expect(inputs).toEqual(['B','C']);
        return { status: 'completed', value: n.id };
      },
    });
    expect(steps.map(s => s.status)).toEqual(Array(4).fill('completed'));
  });

  it.each([['all', 'skipped'], ['settled', 'completed'], ['quorum','completed']] as const)(
    '%s 汇聚正确处理失败分支，不泄漏错误输出', async (join, expected) => {
      const steps = await scheduleWorkflow<string>(compileWorkflow(parallel(join, 1)), {
        signal: new AbortController().signal, onChange() {},
        async execute(n, inputs) {
          if (n.id === 'C') expect(inputs).toEqual(['B']);
          return { status: n.id === 'A' ? 'failed' : 'completed', value: n.id };
        },
      });
      expect(steps.at(-1)?.status).toBe(expected);
    });

  it('无模型汇集只调用分支，预算不足在首次调用前拒绝', async () => {
    const { room, calls, options } = setup();
    const flow = { ...saved, nodes: [node('A'), node('B'), { ...node('C'), kind: 'collect' as const }], edges: parallel().edges };
    await room.runWorkflow(flow, 'collect');
    expect(calls).toHaveLength(2);
    expect(room.getMessages().at(-2)?.meta?.parentSeqs).toEqual([2,3]);
    const limited = new BrainstormRoom({ ...options, config: { ...options.config, maxTurnsPerWave: 1 } });
    expect(() => limited.runWorkflow(flow, 'collect')).toThrow(/上限/);
  });
});

it('运行入口可在 SSE 到达前取得冻结画布，旧 runId 不会中止正在运行的新任务', async () => {
  const { options } = setup();
  const adapter: AgentAdapter = {
    kind: 'codex', async checkAvailable() { return { ok: true }; },
    async *invoke(req) {
      await new Promise<void>(resolve => {
        if (req.signal?.aborted) resolve();
        else req.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      yield { type: 'done' };
    },
  };
  const web = await startWebServer({ ...options, adapters: new Map([['codex', adapter]]), port: 0, workspaceRegistryDir: fixture() });
  const post = (path: string, value: unknown) => fetch(web.url + '/api/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
  });
  const current = async () => (await fetch(web.url + '/api/workflows')).json();
  try {
    const { item } = await (await post('workflows', { ...chain, action: 'save' })).json();
    expect((await post('workflows', { action: 'run', topic: '原题', id: item.id, revision: 1 })).status).toBe(202);
    const { progress, launch } = await current();
    expect(launch.meta.runId).toEqual(progress.runId);
    expect(launch.meta.workflow.name).toEqual(item.name);
    expect(progress.steps[0].status).toBe('running');
    expect((await post('stop', { runId: 'different-run' })).status).toBe(409);
    expect((await current()).progress.runId).toEqual(progress.runId);
    expect((await post('stop', { runId: progress.runId })).status).toBe(200);
    await expect.poll(async () => (await current()).progress).toBeUndefined();
  } finally { await web.close(); }
}, 15000);

const pass = JSON.stringify({ decision: 'pass', feedback: '符合要求' });
const revise = JSON.stringify({ decision: 'revise', feedback: '补充边界' });
const review = { ...node('B'), output: 'decision' as const, revisions: 1 };
const reviewed = { ...saved, nodes: [node('A'), review, node('C')] };

const preset = (key: string) => {
  const flow = workflowPresets().find(item => item.key === key)!.flow;
  for (const n of flow.nodes) if (n.kind !== 'collect') n.agentId = 'codex';
  return { ...flow, id: 'preset', revision: 1 };
};
const dispatch = (...ids: string[]) => JSON.stringify({ tasks: ids.map(to => ({ to, task: '仅交给-' + to })) });

describe('七种编排预设', () => {
  it('所有预设初始成员为空，未选齐不得保存或运行，已保存的分工不污染预设', () => {
    const all = workflowPresets();
    expect(all.map(p => p.key)).toEqual(['route','parallel','pipeline','assign','review','handoff','swarm']);
    expect(all.map(p => p.calls)).toEqual([2,3,3,4,6,2,4]);
    const library = new WorkflowLibrary(fixture());
    expect(library.list()).toHaveLength(0);
    const { room, calls } = setup();
    for (const { key, flow } of all) {
      expect(flow.nodes.every(n => n.agentId === '')).toBe(true);
      flow.nodes[0]!.agentId = 'codex';
      expect(() => library.save({ ...flow })).toThrow(/成员/);
      expect(() => room.runWorkflow({ ...flow, id: key, revision: 1 }, '原题')).toThrow(/成员/);
      const bound = preset(key);
      const saved = library.save({ name: bound.name, nodes: bound.nodes, edges: bound.edges });
      expect(library.get(saved.id, saved.revision)).toMatchObject(compileWorkflow(bound));
    }
    expect(calls).toHaveLength(0);
    all[0]!.flow.nodes[0]!.task = '改过了';
    expect(workflowPresets()[0]!.flow.nodes[0]).toMatchObject({ agentId: '', task: expect.not.stringContaining('改过了') });
  });

  it.each([
    ['route', [dispatch('technical')], 2],
    ['parallel', [], 3],
    ['pipeline', [], 3],
    ['assign', [dispatch('analysis')], 3],
    ['review', ['初稿', revise, '终稿', pass], 4],
    ['handoff', [dispatch('expert')], 2],
    ['swarm', [dispatch('ideas','risks'), '{"answer":"独立交付"}', dispatch('resolve')], 4],
  ] as const)('%s 可以直接运行且遵守分派决定', async (key, answers, total) => {
    const { room, calls } = setup(false, [...answers]);
    await room.runWorkflow(preset(key), '原题');
    expect(room.getMessages().at(-1)?.meta?.workflowStatus).toBe('completed');
    expect(calls).toHaveLength(total);
    if (key === 'review') expect(room.getMessages().at(-1)?.content).toContain('通过稿为回答 #4');
    if (key === 'route') {
      expect(calls[1]!.prompt).toContain('仅交给-technical');
      expect(calls[1]!.prompt).not.toContain('从需求、体验与策略');
    }
    if (key === 'swarm') {
      expect(calls[3]!.prompt).not.toContain('独立交付');
      expect(calls[3]!.prompt).toContain('仅交给-resolve');
      expect(room.getMessages().at(-2)?.content).toContain('独立交付');
    }
  });

  it.each(['handoff','swarm'])('%s 可提前交付，不空跑其他节点', async key => {
    const { room, calls } = setup(false, ['{"answer":"自行回答"}']);
    await room.runWorkflow(preset(key), '原题');
    expect(calls).toHaveLength(1);
    expect(room.getMessages().at(-2)?.content).toContain('自行回答');
    expect(room.getMessages().at(-1)?.meta?.workflowStatus).toBe('completed');
  });

  it('主管可以同时分派两个不同的任务，各分支只收到自己的内容', async () => {
    const { room, calls } = setup(false, [dispatch('research','analysis')]);
    await room.runWorkflow(preset('assign'), '原题');
    expect(calls).toHaveLength(4);
    expect(calls[1]!.prompt).toContain('仅交给-research');
    expect(calls[1]!.prompt).not.toContain('仅交给-analysis');
    expect(calls[2]!.prompt).toContain('仅交给-analysis');
    expect(calls[2]!.prompt).not.toContain('仅交给-research');
    expect(calls[3]!.prompt).toMatch(/delivery-2[\s\S]*delivery-3/);
  });

  it('拒绝未连线、重复、空任务、超出数量及绕过交接规则的输出', async () => {
    for (const [key, result] of [
      ['route', dispatch('strategy','technical')], ['route', '{"answer":"直接给答复"}'], ['assign', dispatch('summary')],
      ['assign', dispatch('research','research')], ['assign', '{"tasks":[{"to":"research","task":" "}]}'],
      ['swarm', dispatch('result')], ['swarm', dispatch('resolve')], ['handoff', '{"answer":"ok","tasks":[]}'],
    ] as const) {
      const { room, calls } = setup(false, [result]);
      await room.runWorkflow(preset(key), '原题');
      expect(calls).toHaveLength(1);
      expect(room.getMessages().at(-1)?.meta?.workflowStatus).toBe('failed');
    }
  });

  it('路由预算只计入必选的一位专家，提前交付必须直连汇集节点', async () => {
    const { options, calls } = setup(false, [dispatch('strategy')]);
    const room = new BrainstormRoom({ ...options, config: { ...options.config, maxTurnsPerWave: 2 } });
    await room.runWorkflow(preset('route'), '原题');
    expect(calls).toHaveLength(2);
    expect(() => compileWorkflow({ ...chain, nodes: [{ ...node('A'), output: 'handoff' }, node('B'), node('C')] })).toThrow(/汇集/);
    expect(() => compileWorkflow({ ...chain, nodes: [node('A'), node('B'), { ...node('C'), output: 'assign' }] })).toThrow(/候选/);
  });
});

describe('决策和返工', () => {
  it.each([
    ['text', '需要人工介入', { op: 'contains', value: '人工' }, 'B'],
    ['text', '正常交付', { op: 'contains', value: '人工' }, 'C'],
    ['json', '{"score":80}', { op: 'gte', field: 'score', value: 80 }, 'B'],
    ['json', '{"score":"80"}', { op: 'gte', field: 'score', value: 80 }, 'C'],
    ['json', '{"urgent":false}', { op: 'eq', field: 'urgent', value: false }, 'B'],
    ['json', '{}', { op: 'eq', field: 'type', value: 'bug' }, 'C'],
  ] as const)('连线规则 %s %s，试分流和真实运行结果一致', async (output, content, when, chosen) => {
    const flow = { ...saved, nodes: [{ ...node('A'), output }, node('B'), node('C'), node('D')],
      edges: [{ ...edge('A','B'), when }, { ...edge('A','C'), when: 'otherwise' as const }, edge('B','D'), edge('C','D')] };
    const { room, calls } = setup(false, [content]);
    const store = new WorkflowLibrary(fixture());
    const item = store.save({ ...flow, id: undefined });
    await room.runWorkflow(store.get(item.id, item.revision), '原题');
    expect(calls).toHaveLength(3);
    expect(calls[1]!.prompt).toContain('task-' + chosen);
    expect(calls[2]!.prompt).toContain('task-D');
    expect(previewBranches({ output, rules: [when,'otherwise'], content })).toEqual([chosen === 'B' ? '0' : '1']);
  });

  it('始终传递独立于兜底，多重匹配全部传递，错误输出不能触发兜底', () => {
    const rules = [null, { op: 'contains', value: 'A' }, { op: 'contains', value: 'B' }, 'otherwise'];
    expect(previewBranches({ output: 'text', rules, content: 'AB' })).toEqual(['0','1','2']);
    expect(previewBranches({ output: 'text', rules, content: 'C' })).toEqual(['0','3']);
    expect(() => previewBranches({ output: 'json', rules: [{ op: 'lt', field: 'x', value: 0 }, 'otherwise'], content: 'bad' })).toThrow(/JSON/);
    expect(() => previewBranches({ output: 'text', rules: [...rules,'otherwise'], content: 'A' })).toThrow(/一条/);
    for (const when of ['otherwise', { op:'contains', value:' ' }, {op:'eq', field:'a', value:'b'}, {op:'eval'}]) {
      expect(() => compileWorkflow({ ...chain, edges: [{...edge('A','B'), when}, edge('B','C')] })).toThrow();
    }
  });
  it.each([[pass, 'B'], [revise, 'C']])('条件分流 %s 只运行命中路径，未命中路径不阻塞严格汇聚', async (answer, chosen) => {
    const { room, calls } = setup(false, [answer]);
    await room.runWorkflow({ ...saved, nodes: [{ ...node('A'), output: 'decision' }, node('B'), node('C'), node('D'), node('E')],
      edges: [{ ...edge('A','B'), when: 'pass' }, { ...edge('A','C'), when: 'revise' },
        edge('C','D'), edge('B','E'), edge('D','E')] }, 'topic');
    expect(calls[1]!.prompt).toContain('task-' + chosen);
    expect(calls).toHaveLength(chosen === 'B' ? 3 : 4);
    expect(calls.at(-1)!.prompt).toContain('task-E');
    expect(room.getMessages().at(-1)?.meta?.workflowStatus).toBe('completed');
  });

  it('校验 JSON 并拒绝未命中任何出口的运行', async () => {
    for (const answer of ['[]', 'null', '无效 JSON', '{"decision":"ok"}', '{"decision":"pass","feedback":1}', pass + ' extra']) {
      const { room, calls } = setup(false, [answer]);
      await room.runWorkflow({ ...saved, nodes: [{ ...node('A'), output: 'decision' }, node('B'), node('C')] }, 'topic');
      expect(calls).toHaveLength(1);
      expect(room.getMessages().at(-1)?.meta?.workflowStatus).toBe('failed');
    }
    const { room, calls } = setup(false, [revise]);
    await room.runWorkflow({ ...saved, nodes: [{ ...node('A'), output: 'decision' }, node('B'), node('C')],
      edges: [{ ...edge('A','B'), when: 'pass' }, edge('B','C')] }, 'topic');
    expect(calls).toHaveLength(1);
    expect(room.getMessages().at(-1)?.meta?.workflowStatus).toBe('failed');
  });

  it('纯 JSON 只交付对象', async () => {
    for (const answer of ['[]', '{"value":1}']) {
      const { room, calls } = setup(false, [answer]);
      await room.runWorkflow({ ...saved, nodes: [{ ...node('A'), output: 'json' }, node('B'), node('C')] }, 'topic');
      expect(calls).toHaveLength(answer === '[]' ? 1 : 3);
    }
  });

  it('返工将意见与前稿传回写作节点，汇总只采用通过的新版', async () => {
    const { room, calls } = setup(false, ['初稿', revise, '终稿', pass]);
    await room.runWorkflow(reviewed, 'topic');
    expect(calls).toHaveLength(5);
    expect(calls[2]!.prompt).toContain('初稿');
    expect(calls[2]!.prompt).toContain('补充边界');
    expect(calls[3]!.prompt).toContain('终稿');
    expect(calls[4]!.prompt).toContain('终稿');
    expect(calls[4]!.prompt).not.toContain('初稿');
    expect(room.getMessages().at(-1)?.meta?.workflowStatus).toBe('completed');
  });

  it('预算按最坏情况计，超过返工上限禁止下游执行', async () => {
    const { room, calls, options } = setup(false, ['初稿', revise, '二稿', revise]);
    const limited = new BrainstormRoom({ ...options, config: { ...options.config, maxTurnsPerWave: 4 } });
    expect(() => limited.runWorkflow(reviewed, 'topic')).toThrow(/上限/);
    expect(calls).toHaveLength(0);
    await room.runWorkflow(reviewed, 'topic');
    expect(calls).toHaveLength(4);
    expect(room.getMessages().at(-1)?.content).toContain('返工上限');
  });

  it('拒绝任意条件表达式、非法输出格式、无界返工和共享写作节点', () => {
    for (const output of ['unknown', null, 1]) expect(() => compileWorkflow({ ...saved,
      nodes: [{ ...node('A'), output }, node('B'), node('C')] })).toThrow();
    for (const revisions of [0, 1.5, 4]) expect(() => compileWorkflow({ ...saved,
      nodes: [node('A'), { ...review, revisions }, node('C')] })).toThrow();
    for (const when of ['pass', 'foo()', null]) expect(() => compileWorkflow({ ...saved,
      edges: [{ ...edge('A','B'), when }, edge('B','C')] })).toThrow();
    expect(() => compileWorkflow({ ...reviewed, edges: [...chain.edges, edge('A','C')] })).toThrow(/返工/);
    expect(() => compileWorkflow({ ...reviewed, edges: [edge('A','B'), { ...edge('B','C'), when: 'revise' }] })).toThrow();
  });
});

describe('人工审批', () => {
  it('旧库可升级，防止旧版编译器静默丢失审批和分流规则', () => {
    const cwd = fixture();
    const library = new WorkflowLibrary(cwd);
    const version = () => JSON.parse(readFileSync(join(cwd, '.brainstormic', 'workflows.json'), 'utf8')).version;
    const simple = library.save(chain);
    expect(version()).toBe(1);
    const guarded = library.save({ ...chain, nodes: [{ ...node('A'), approval: true }, node('B'), node('C')] });
    expect(version()).toBe(2);
    expect(new WorkflowLibrary(cwd).list()).toEqual([guarded, simple]);
    const routed = library.save({ ...chain, nodes: [{ ...node('A'), output: 'decision' }, node('B'), node('C')],
      edges: [{ ...edge('A', 'B'), when: 'pass' }, edge('B', 'C')] });
    library.remove(guarded.id, guarded.revision);
    expect(version()).toBe(2);
    expect(library.get(routed.id, routed.revision).edges[0]?.when).toBe('pass');
  });

  it('同一审批的两个并发 HTTP 请求只受理一次，不会重复调度', async () => {
    const { options, calls } = setup();
    const web = await startWebServer({ ...options, port: 0, workspaceRegistryDir: fixture() });
    const endpoint = web.url + '/api/workflows';
    const post = (body: unknown) => fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const current = async () => (await (await fetch(endpoint)).json()).progress;
    try {
      const { item } = await (await post({ action: 'save', ...chain, nodes: [{ ...node('A'), approval: true }, node('B'), node('C')] })).json();
      expect((await post({ action: 'run', topic: '原题', id: item.id, revision: 1 })).status).toBe(202);
      await expect.poll(async () => (await current())?.steps[0].status).toBe('approval');
      const vote = { action: 'decide', runId: (await current()).runId, nodeId: 'A', attempt: 1, approved: true };
      expect((await post({ ...vote, approved: 'yes' })).status).toBe(400);
      expect((await post({ ...vote, attempt: 2 })).status).toBe(409);
      expect(calls).toHaveLength(1);
      expect((await Promise.all([post(vote), post(vote)])).map(res => res.status).sort()).toEqual([200, 409]);
      await expect.poll(current).toBeUndefined();
      expect(calls).toHaveLength(3);
    } finally { await web.close(); }
  });

  it('多个并行审批相互独立，全部批准才可严格汇聚', async () => {
    const { room, calls } = setup();
    const run = room.runWorkflow({ ...saved, nodes: [{ ...node('A'), approval: true }, { ...node('B'), approval: true }, node('C')],
      edges: parallel().edges }, 'topic');
    const pending = () => room.getWorkflowProgress()?.steps.filter(s => s.status === 'approval').length;
    await expect.poll(pending).toBe(2);
    const vote = { runId: room.getWorkflowProgress()!.runId, attempt: 1, approved: true };
    room.decideWorkflow({ ...vote, nodeId: 'B' });
    await expect.poll(pending).toBe(1);
    expect(calls).toHaveLength(2);
    room.decideWorkflow({ ...vote, nodeId: 'A' });
    await run;
    expect(calls).toHaveLength(3);
    expect(calls[2]!.prompt).toMatch(/delivery-1[\s\S]*delivery-2/);
  });

  it('审批仅适用于本次运行、节点和交付轮次，拒绝后停止所有后续节点', async () => {
    const { room, calls } = setup(false, ['初稿', revise, '终稿', pass]);
    const running = room.runWorkflow({ ...reviewed, nodes: [{ ...node('A'), approval: true }, review, node('C')] }, 'topic');
    const waiting = () => room.getWorkflowProgress()?.steps.find(s => s.status === 'approval')?.attempt;
    await expect.poll(waiting).toBe(1);
    const vote = { runId: room.getWorkflowProgress()!.runId, nodeId: 'A', approved: true, attempt: 1 };
    expect(() => room.decideWorkflow({ ...vote, runId: 'old' })).toThrow();
    expect(() => room.decideWorkflow({ ...vote, nodeId: 'B' })).toThrow();
    expect(() => room.decideWorkflow({ ...vote, approved: 'false' })).toThrow();
    expect(calls).toHaveLength(1);
    room.decideWorkflow(vote);
    expect(() => room.decideWorkflow(vote)).toThrow();
    await expect.poll(waiting).toBe(2);
    expect(() => room.decideWorkflow(vote)).toThrow();
    room.decideWorkflow({ ...vote, attempt: 2, approved: false });
    await running;
    expect(calls).toHaveLength(3);
    expect(room.isBusy).toBe(false);
    expect(room.getMessages().at(-1)?.content).toContain('人工审批未通过');
  });

  it('等待审批时允许全局中止并回收等待', async () => {
    const { room, calls } = setup();
    const run = room.runWorkflow({ ...saved, nodes: [{ ...node('A'), approval: true }, node('B'), node('C')] }, 'topic');
    await expect.poll(() => room.getWorkflowProgress()?.steps[0]?.status).toBe('approval');
    expect(room.abortCurrentWave()).toBe(true);
    await run;
    expect(calls).toHaveLength(1);
    expect(room.isBusy).toBe(false);
  });

  it('审批不占用同成员执行名额，首个成功可回收多余的审批', async () => {
    const { room, calls } = setup();
    await room.runWorkflow({ ...saved, nodes: [{ ...node('A'), approval: true }, node('B'), { ...node('C'), join: 'any' }],
      edges: parallel().edges }, 'topic');
    expect(calls).toHaveLength(3);
    expect(calls[2]!.prompt).toContain('delivery-2');
    expect(calls[2]!.prompt).not.toContain('delivery-1');
    expect(room.getMessages().at(-1)?.meta?.workflowStatus).toBe('completed');
  });
});
