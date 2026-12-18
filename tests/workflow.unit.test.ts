import { expect, it } from 'vitest';
import { compileWorkflow, previewBranches, type WorkflowNode } from '../src/core/workflow.js';
import { scheduleWorkflow } from '../src/core/workflow-runner.js';

const node = (id: string) => ({ id, agentId: 'codex', task: 'task-' + id, x: 50, y: 50 });

const edge = (from: string, to: string) => ({ from, to, includeTopic: false });

const chain = {
  name: '方案评审', nodes: [node('C'), node('A'), node('B')],
  edges: [edge('B', 'C'), { ...edge('A', 'B'), includeTopic: true }],
};

const saved = { ...chain, id: 'flow', revision: 1 };

it('按边排序，禁止多个终点、环、重复 ID 和缺失任务', () => {
  expect(compileWorkflow(chain).nodes.map(n => n.id)).toEqual(['A', 'B', 'C']);
  for (const edges of [[], [edge('A', 'B'), edge('A', 'C')], [edge('A', 'B'), edge('A', 'B')],
    [edge('A', 'B'), edge('B', 'A')], [edge('A', 'A'), edge('B', 'X')]]) {
    expect(() => compileWorkflow({ ...chain, edges })).toThrow();
  }
  expect(() => compileWorkflow({ ...chain, nodes: [node('A'), node('A'), node('C')] })).toThrow();
  expect(() => compileWorkflow({ ...chain, nodes: [{ ...node('A'), task: ' ' }] })).toThrow();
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

const review = { ...node('B'), output: 'decision' as const, revisions: 1 };

const reviewed = { ...saved, nodes: [node('A'), review, node('C')] };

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
