import type { Message, MessageQuote, TurnRecord } from './types.js';

// Only explicit dependencies and protocol stages count. Completion order alone is not a handoff.
export function workflowOutline(messages: readonly Message[], turns: readonly TurnRecord[]) {
  const byMessage = new Map(turns.filter(t => t.messageId).map(t => [t.messageId, t]));
  const byTurn = new Map<string, number>();
  const stages = new Map<string, { rank: number; current: number[]; previous: number[] }>();
  const available = new Set<number>();
  const seqByMessage = new Map<string, number>();
  const quotes = new Map(messages.filter(m => m.role === 'user' && m.meta?.quote)
    .map(m => [m.seq, m.meta!.quote as MessageQuote]));
  const steps = [];
  for (const msg of messages) {
    if (msg.role !== 'agent' || !msg.content.trim() || msg.meta?.roomMessageId ||
        msg.meta?.status === 'failed' || msg.meta?.status === 'canceled') continue;
    const turn = byMessage.get(msg.id);
    if (turn && turn.status !== 'completed') continue;
    const phase = turn?.phase || msg.phase || '';
    const parents = new Set<number>();
    const add = (seq?: number) => { if (seq && available.has(seq)) parents.add(seq); };
    if (turn?.parentTurnId) add(byTurn.get(turn.parentTurnId));
    const requests = [...(turn?.consumedMessageSeqs ?? [])];
    if (turn?.replyToSeq && !turn.parentTurnId) requests.push(turn.replyToSeq);
    for (const seq of requests) {
      const quote = quotes.get(seq);
      if (quote?.messageId && quote.kind !== 'receipt') add(seqByMessage.get(quote.messageId));
      if (Array.isArray(quote?.sourceIds)) for (const id of quote.sourceIds) add(seqByMessage.get(id));
    }
    if (Array.isArray(msg.meta?.parentSeqs)) msg.meta.parentSeqs.forEach(add);
    const cross = /^阶段2·交叉质询#(\d+)/.exec(phase);
    const rank = phase.startsWith('阶段1·') ? 0 : cross ? Number(cross[1]) :
      phase.startsWith('阶段3·扇入综合') ? Infinity : undefined;
    if (rank !== undefined && turn?.waveId) {
      const last = stages.get(turn.waveId);
      const stage = last?.rank === rank ? last : { rank, previous: last?.current ?? [], current: [] as number[] };
      stage.previous.forEach(add);
      stage.current.push(msg.seq);
      stages.set(turn.waveId, stage);
    }
    const task = rank === 0 ? '独立分析任务，提出方案并说明依据。' : cross ?
      '交叉审阅上游方案，找出反例、限制和可合并的建议。' : rank === Infinity ?
      '综合上游结论，说明取舍、风险和验证计划。' : parents.size ?
      '接续上游观点，核对依据并提出修正建议。' : '分析任务，给出有依据的建议和可验证的结果。';
    steps.push({ seq: msg.seq, messageId: msg.id, parents: [...parents], task, phase, replyToSeq: turn?.replyToSeq });
    if (turn) byTurn.set(turn.id, msg.seq);
    available.add(msg.seq);
    seqByMessage.set(msg.id, msg.seq);
  }
  return steps;
}
