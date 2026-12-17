import { expect, it } from 'vitest';
import type { Message, TurnRecord } from '../src/core/types.js';
import { workflowOutline } from '../src/core/workflow-outline.js';

function reply(seq: number, meta?: Record<string, unknown>): Message {
  return { id: 'm' + seq, seq, senderId: 'agent', senderName: 'agent', role: 'agent',
    content: '机密正文', timestamp: seq, meta };
}

function turn(seq: number, phase = '', extra: Partial<TurnRecord> = {}): TurnRecord {
  return { id: 't' + seq, messageId: 'm' + seq, agentId: 'agent', phase, waveId: 'w',
    status: 'completed', startedAt: seq, toolsUsed: [], ...extra };
}

it('keeps peers independent, follows explicit parents and omits failed, canceled and mailbox replies', () => {
  const steps = workflowOutline([
    reply(1), reply(2), reply(3), reply(4), reply(5, { parentSeqs: [2, 4, 4, 3, 999] }),
    reply(6, { roomMessageId: 'external' }), reply(7, { status: 'canceled' }), reply(8),
  ], [turn(1), turn(2), turn(3, '', { status: 'failed' }), turn(4, '', { parentTurnId: 't1', retryOf: 't3' })]);
  expect(steps.map(s => [s.seq, s.parents])).toEqual([[1, []], [2, []], [4, [1]], [5, [2, 4]], [8, []]]);
  expect(JSON.stringify(steps)).not.toMatch(/机密正文|agentId|toolsUsed/);
});

it('links only consecutive roundtable stages in the same wave including multiple cross rounds', () => {
  const records = [turn(1, '阶段1·独立思考'), turn(2, '阶段1·独立思考', { waveId: 'other' }),
    turn(3, '阶段1·独立思考'), turn(4, '阶段2·交叉质询#1 [严格]'), turn(5, '阶段2·交叉质询#1 [严格]'),
    turn(6, '阶段2·交叉质询#2'), turn(7, '阶段3·扇入综合')];
  const steps = workflowOutline(records.map((_, i) => reply(i + 1)), records);
  expect(steps.map(step => step.parents)).toEqual([[], [], [], [1, 3], [1, 3], [4, 5], [6]]);
});
