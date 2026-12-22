import { dispatchLimit, matchingTargets, type Decision, type Workflow, type WorkflowNode } from './workflow.js';

export type StepStatus = 'waiting' | 'ready' | 'running' | 'approval' | 'completed' | 'failed' | 'canceled' | 'skipped';

export interface StepProgress {
  id: string;
  status: StepStatus;
  inputs: string[];
  reason?: string;
  inactive?: boolean;
  attempt?: number;
  decision?: Decision;
  approved?: boolean;
  targets?: string[];
}

export interface WorkflowProgress {
  runId: string;
  steps: StepProgress[];
  round?: number;
  evaluating?: boolean;
  bestRound?: number;
  calls?: number;
}

interface StepResult<T> {
  content?: string;
  fields?: Record<string, unknown>;
  status: 'completed' | 'failed' | 'canceled';
  value?: T;
  reason?: string;
  decision?: Decision;
  feedback?: string;
  targets?: string[];
}

interface Attempt<T> {
  attempt: number;
  retry?: { previous: T; feedback: string };
}

interface ScheduleOptions<T> {
  signal: AbortSignal;
  onChange: (steps: StepProgress[]) => void;
  execute: (node: WorkflowNode, inputs: T[], signal: AbortSignal, context: Attempt<T>) => Promise<StepResult<T>>;
  approve?: (node: WorkflowNode, attempt: number, signal: AbortSignal) => Promise<boolean>;
}

// A synchronous pass freezes the input set as soon as a join is satisfied.
// An already-running sibling is stopped only when no waiting consumer needs it.
export async function scheduleWorkflow<T>(flow: Workflow, options: ScheduleOptions<T>): Promise<StepProgress[]> {
  const { signal, onChange, execute } = options;
  const steps = new Map<string, StepProgress>();
  const results = new Map<string, T>();
  const drafts = new Map<string, T>();
  const retries = new Map<string, Attempt<T>['retry']>();
  const active = new Map<string, { agentId: string; controller: AbortController; done: Promise<void> }>();
  const edges = flow.edges;
  const terminal = flow.nodes.at(-1)!;
  for (const n of flow.nodes) steps.set(n.id, { id: n.id, status: 'waiting', inputs: [] });
  const snapshot = () => Array.from(steps.values(), s => ({ ...s, inputs: [...s.inputs] }));
  const stop = () => { for (const task of active.values()) task.controller.abort(); };

  function resolveDependencies(node: WorkflowNode, step: StepProgress) {
    const incoming = edges.filter(e => e.to === node.id);
    const parents = incoming.flatMap(edge => {
      const parent = steps.get(edge.from)!;
      if (parent.inactive || (parent.status === 'completed' && parent.targets && !parent.targets.includes(node.id))) return [];
      return [parent];
    });
    // A branch excluded by a decision is neutral at a later join. A failed
    // branch still counts against "all"; an empty join must never become a root.
    if (incoming.length && !parents.length) {
      step.status = 'skipped';
      step.inactive = true;
      step.reason = '未命中分支条件';
      return;
    }
    const successes = parents.filter(p => p.status === 'completed');
    const remaining = parents.filter(p => ['waiting', 'ready', 'running', 'approval'].includes(p.status)).length;
    const min = node.join === 'quorum' ? node.minimum! :
      node.join === 'any' || node.join === 'settled' ? 1 : parents.length;
    if (successes.length + remaining < min) {
      step.status = 'skipped';
      step.reason = '成功分支不足，无法满足汇聚条件';
    } else if (successes.length >= min && (node.join !== 'settled' || !remaining)) {
      step.status = 'ready';
      const first = [...results.keys()].filter(id => successes.some(s => s.id === id)).slice(0, min);
      step.inputs = successes.filter(s => node.join === 'settled' || first.includes(s.id)).map(s => s.id);
    }
  }

  function start(node: WorkflowNode, step: StepProgress) {
    const controller = new AbortController();
    const approving = step.status === 'approval';
    if (!approving) {
      step.status = 'running';
      step.attempt = (step.attempt || 0) + 1;
      step.decision = undefined;
    }
    const done = Promise.resolve().then(async () => {
      if (controller.signal.aborted || signal.aborted) {
        step.status = 'canceled';
        return;
      }
      if (approving) {
        if (!options.approve) throw new Error('当前环境不支持人工审批。');
        const approved = await options.approve(node, step.attempt!, controller.signal);
        step.approved = approved && !controller.signal.aborted;
        step.status = step.approved ? 'completed' : 'canceled';
        if (step.approved) results.set(node.id, drafts.get(node.id)!);
        drafts.delete(node.id);
        return;
      }
      const result = await execute(node, step.inputs.map(id => results.get(id)!), controller.signal,
        { attempt: step.attempt!, retry: retries.get(node.id) });
      retries.delete(node.id);
      step.status = controller.signal.aborted ? 'canceled' : result.status;
      step.reason ??= result.reason;
      if (step.status !== 'completed') return;
      if (dispatchLimit(node)) {
        if (!result.targets?.length) throw new Error('分派节点未返回有效的目标。');
        step.targets = [...result.targets];
      } else {
        step.targets = matchingTargets(edges.filter(e => e.from === node.id), result);
      }
      step.decision = result.decision;
      if (node.revisions && result.decision === 'revise') {
        if (step.attempt! > node.revisions) {
          step.status = 'failed';
          step.reason = '已达到返工上限，评审仍未通过';
          return;
        }
        // The compiler guarantees the writer has no other consumers. Reuse
        // its frozen inputs, including the winners of any early join.
        const writer = steps.get(step.inputs[0]!)!;
        retries.set(writer.id, { previous: results.get(writer.id)!, feedback: result.feedback! });
        results.delete(writer.id);
        writer.status = 'ready';
        writer.approved = undefined;
        step.status = 'waiting';
        step.inputs = [];
        return;
      }
      if (node.approval) {
        drafts.set(node.id, result.value!);
        step.status = 'approval';
      } else if (result.value !== undefined) results.set(node.id, result.value);
    }).catch(err => {
      step.status = controller.signal.aborted ? 'canceled' : 'failed';
      step.reason ??= err instanceof Error ? err.message : String(err);
    }).finally(() => active.delete(node.id));
    active.set(node.id, { agentId: approving ? '' : node.agentId, controller, done });
  }

  signal.addEventListener('abort', stop, { once: true });
  try {
    while (true) {
      for (const node of flow.nodes) {
        const step = steps.get(node.id)!;
        if (signal.aborted && (step.status === 'waiting' || step.status === 'ready' || step.status === 'approval')) {
          step.status = 'skipped';
          step.reason = '工作流已中止';
        } else if (step.status === 'waiting') {
          resolveDependencies(node, step);
        }
      }
      for (const node of [...flow.nodes].reverse()) {
        const step = steps.get(node.id)!;
        if (node === terminal || !['waiting', 'ready', 'running', 'approval'].includes(step.status)) continue;
        if (edges.some(e => e.from === node.id && steps.get(e.to)!.status === 'waiting')) continue;
        step.reason = '下游不再需要此分支';
        if (active.has(node.id)) active.get(node.id)!.controller.abort();
        else step.status = 'skipped';
      }
      for (const node of flow.nodes) {
        const step = steps.get(node.id)!;
        if (signal.aborted || active.has(node.id)) continue;
        if (step.status === 'approval') {
          start(node, step);
          continue;
        }
        if (step.status !== 'ready' || [...active.values()].filter(a => a.agentId).length >= 4) continue;
        if ([...active.values()].some(task => task.agentId === node.agentId)) continue;
        start(node, step);
      }
      const progress = snapshot();
      onChange(progress);
      if (!active.size) return progress;
      await Promise.race([...active.values()].map(task => task.done));
    }
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
    await Promise.allSettled([...active.values()].map(task => task.done));
  }
}
