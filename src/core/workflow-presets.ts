import { callLimit, type Workflow, type WorkflowNode } from './workflow.js';

// Unassigned drafts are validated as executable graphs only after the user binds members.
export function workflowPresets() {
  const agent = (id: string, task: string, extras: Pick<WorkflowNode, 'output' | 'revisions'> = {}): WorkflowNode => ({
    id, agentId: '', task, x: 0, y: 0, ...extras,
  });
  const collect = (): WorkflowNode => ({ ...agent('result', '汇集各分支的回答'), kind: 'collect' });
  function preset(key: string, name: string, description: string, nodes: WorkflowNode[], links: [string, string][]) {
    const edges = links.map(([from, to]) => ({ from, to, includeTopic: to !== 'result' }));
    const flow: Workflow = { name, nodes, edges };
    return { key, description, flow, calls: callLimit(flow) };
  }
  return [
    preset('route', '智能路由', '按问题选择一位专家，其他候选人不调用。', [
      agent('router', '识别用户真正要解决的问题，结合成员专长和候选任务，选出最合适的一位专家并说明重点。', { output: 'route' }),
      agent('strategy', '从需求、体验与策略角度直接回答，给出可执行的建议。'),
      agent('technical', '从实现、成本与风险角度直接回答，说明关键边界。'),
      collect(),
    ], [['router','strategy'], ['router','technical'], ['strategy','result'], ['technical','result']]),
    preset('parallel', '并行探索', '两路独立探索，再由一位成员综合取舍。', [
      agent('explore', '独立提出两种不同的可行思路，说明预期收益与关键假设。'),
      agent('challenge', '独立寻找反例、约束和容易遗漏的风险，给出验证方式。'),
      agent('synthesis', '对照独立回答，去重并指出分歧，给出推荐方案、理由和下一步。'),
    ], [['explore','synthesis'], ['challenge','synthesis']]),
    preset('pipeline', '顺序流水线', '依次澄清需求、设计方案、检查交付。', [
      agent('brief', '整理用户目标、约束和验收标准。标注缺失信息及必要假设。'),
      agent('design', '基于需求和验收标准设计可落地的方案，保留关键约束，列出执行步骤。'),
      agent('delivery', '对照原题逐项核验方案，修正遗漏，交付可直接使用的最终版本。'),
    ], [['brief','design'], ['design','delivery']]),
    preset('assign', '主从调度', '主管按需拆分并分派子任务，最后由主管汇总。', [
      agent('manager', '判断哪些子问题值得单独研究，只分派必要工作。每份任务写清范围、依赖和交付要求，避免重叠。', { output: 'assign' }),
      agent('research', '根据主管分派，调查相关背景、事实与可选方案，标明证据缺口。'),
      agent('analysis', '根据主管分派，分析技术可行性、代价与落地条件，标明不确定性。'),
      agent('summary', '将收到的子任务交付汇成对原题的完整回答。解决冲突，披露未覆盖的部分。'),
    ], [['manager','research'], ['manager','analysis'], ['research','summary'], ['analysis','summary']]),
    preset('review', '评审优化', '独立评审，携带意见返工，最多修改两次。', [
      agent('writer', '产出完整、可直接交付的答案。如收到修改意见，逐条核对后提交完整新版。'),
      agent('reviewer', '按原题检查正确性、完整性与可执行性。存在实质缺陷时提出具体修改意见，否则通过。', { output: 'decision', revisions: 2 }),
    ], [['writer','reviewer']]),
    preset('handoff', '专家交接', '首位成员可以自行作答，或将问题交给专家。', [
      agent('intake', '先判断能否可靠地解决问题。能解决则直接给出完整回答，只有需要专业判断时才将已知背景和待解决事项交接。', { output: 'handoff' }),
      agent('expert', '接管问题，核对交接背景中的假设，直接向用户交付专业结论。'),
      collect(),
    ], [['intake','expert'], ['intake','result'], ['expert','result']]),
    preset('swarm', '自由协作', '成员自主收尾或传球，最多两次交接，可并行。', [
      agent('start', '探索问题。有完整答案就直接交付，否则发现尚缺的视角，将已有发现和待验证问题传给合适的伙伴。', { output: 'swarm' }),
      agent('ideas', '从使用者视角补充不同思路。能给出完整结论就交付，否则将发现与尚存的关键问题传给伙伴。', { output: 'swarm' }),
      agent('risks', '寻找反例并评估可行性。能给出完整结论就交付，否则将发现和需要裁决的分歧传给伙伴。', { output: 'swarm' }),
      agent('resolve', '这是最后一次交接。整合收到的发现，解决遗留问题，明确仍无法判断的部分并交付。'),
      collect(),
    ], [['start','ideas'], ['start','risks'], ['start','result'], ['ideas','resolve'], ['risks','resolve'],
      ['ideas','result'], ['risks','result'], ['resolve','result']]),
  ];
}
