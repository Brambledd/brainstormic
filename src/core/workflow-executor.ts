import { truncateHeadTail } from './context.js';
import type { AgentConfig, Message, TurnRecord, TurnStatus } from './types.js';
import { checkOutput, downstream, outputInstruction, WorkflowError, type Dispatch, type Workflow, type WorkflowNode } from './workflow.js';
import { scheduleWorkflow, type StepProgress } from './workflow-runner.js';
import type { Delivery, WorkflowIteration } from './workflow-iteration.js';

interface Response {
  agent: AgentConfig;
  status: TurnStatus;
  message?: Message;
  error?: string;
  turn?: TurnRecord;
  draft?: Message;
  dispatch?: Dispatch[];
}

interface RoundHooks {
  signal: AbortSignal;
  onChange: (steps: StepProgress[]) => void;
  approve: (node: WorkflowNode, attempt: number, signal: AbortSignal) => Promise<boolean>;
  collect: (message: Omit<Message, 'seq' | 'id' | 'timestamp'>) => void;
  invoke: (agent: AgentConfig, phase: string, signal: AbortSignal, instruction: string,
    meta: Record<string, unknown>, parentTurnId?: string) => Promise<Response>;
}

export async function executeWorkflowRound(flow: Workflow, agents: Map<string, AgentConfig>, topic: string,
  contextBudget: number, meta: Record<string, unknown>, round: number, iteration: WorkflowIteration | undefined,
  hooks: RoundHooks) {
  const outputs = new Map<string, string>();
  let delivery: Delivery | undefined;
  const steps = await scheduleWorkflow<Response>(flow, {
    signal: hooks.signal, onChange: hooks.onChange, approve: hooks.approve,
    execute: async (node, parents, signal, { attempt, retry }) => {
      const index = flow.nodes.indexOf(node);
      const phase = (iteration ? '第 ' + round + ' 轮 · ' : '') + '工作流 ' + (index + 1) + '/' + flow.nodes.length + (attempt > 1 ? ' · 第 ' + attempt + ' 轮' : '');
      const parentSeqs = parents.map(p => p.message!.seq);
      const stepMeta = { ...meta, nodeId: node.id, step: index + 1, stepCount: flow.nodes.length, parentSeqs, attempt };
      const deliveries = parents.map(p => {
        if (!p.dispatch) return p.message!.content + (p.draft ? '\n[通过稿 #' + p.draft.seq + ']\n' + p.draft.content : '');
        const item = p.dispatch.find(d => d.to === node.id);
        if (!item) throw new WorkflowError('未找到本节点的分派内容。');
        return item.task;
      });
      if (node.kind === 'collect') {
        delivery = {
          seqs: parents.map(p => (p.draft ?? p.message!).seq),
          text: parents.map((p, i) => p.agent.name + '\n' + (p.draft?.content ?? deliveries[i])).join('\n\n'),
        };
        const links = parents.map((p, i) => p.agent.name + ' · #' + p.message!.seq + (p.draft ? '（通过稿 #' + p.draft.seq + '）' : '') +
          (p.dispatch ? '\n' + deliveries[i] : ''));
        hooks.collect({
          role: 'system', senderId: 'system', senderName: 'System', phase, meta: stepMeta,
          content: '汇集 ' + links.length + ' 份交付，详见上方回答。\n\n' + links.join('　'),
        });
        return { status: 'completed' };
      }
      const incoming = flow.edges.filter(e => e.to === node.id);
      const children = downstream(flow, node);
      const choices = children.filter(n => n.kind !== 'collect').map(n => {
        const agent = agents.get(n.id)!;
        return { id: n.id, name: agent.name, role: agent.role?.slice(0, 200) || '', task: n.task.slice(0, 240) };
      });
      const includeTopic = !incoming.length || incoming[0]!.includeTopic;
      const feedback = iteration?.input(node.id, !incoming.length, Math.floor(contextBudget / 3)) ?? '';
      const available = contextBudget - feedback.length;
      const retryShare = retry ? Math.floor(available / 4) : 0;
      const budget = available - 2 * retryShare;
      const original = includeTopic ? truncateHeadTail(topic, parents.length ? Math.floor(budget / 2) : budget) : '';
      const share = Math.floor((budget - original.length) / Math.max(1, parents.length));
      const taskInstruction = [
        feedback,
        original && '[用户原题]\n' + original,
        parents.length < incoming.length && '[汇聚情况] 本步采用 ' + parents.length + ' / ' + incoming.length + ' 份上游交付。',
        ...parents.map((p, i) => '[上游交付 · ' + p.agent.name + ' · #' + p.message!.seq + ']\n' +
          truncateHeadTail(deliveries[i]!, share)),
        retry && '[上一版]\n' + truncateHeadTail(retry.previous.message!.content, retryShare),
        retry && '[返工意见] 根据以下评审修改上一版，重新提交完整交付。\n' + truncateHeadTail(retry.feedback, retryShare),
        '[本步任务]\n' + node.task,
        outputInstruction(node, choices),
      ].filter(Boolean).join('\n\n');
      const outcome = await hooks.invoke(agents.get(node.id)!, phase, signal, taskInstruction, stepMeta,
        parents.length === 1 ? parents[0]!.turn?.id : undefined);
      if (outcome.status === 'completed' && outcome.message?.content.trim()) {
        const checked = checkOutput(node, outcome.message.content, children);
        if (iteration) {
          outputs.set(node.id, outcome.message.content);
          if (node === flow.nodes.at(-1)) {
            const answer = node.revisions ? parents[0]!.message! : outcome.message;
            delivery = { seqs: [answer.seq], text: answer.content, decision: checked.decision,
              feedback: checked.feedback, fields: checked.fields };
          }
        }
        return { status: 'completed', decision: checked.decision, feedback: checked.feedback,
          content: outcome.message.content, fields: checked.fields,
          targets: checked.dispatch?.map(d => d.to),
          value: { ...outcome, dispatch: checked.dispatch, draft: node.revisions ? parents[0]!.message : undefined } };
      }
      return { status: outcome.status === 'canceled' ? 'canceled' : 'failed', reason: outcome.error };
    },
  });
  // Only the scheduler knows whether the terminal draft was actually approved.
  return { steps, delivery: steps.at(-1)?.status === 'completed' ? delivery : undefined, outputs };
}
