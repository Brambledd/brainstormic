import { expect, it } from 'vitest';
import { assembleTurnPrompts, ContextCapacityError } from '../src/core/context.js';
import { planCompaction, verifiedHistory } from '../src/core/compaction.js';
import type { AgentConfig, Message, SessionCompaction } from '../src/core/types.js';

const agent: AgentConfig = { id: 'a', adapter: 'codex', enabled: true, name: 'A', avatar: 'A', role: 'review', aliases: ['@a'] };
const base = { agent, allAgents: [agent], hasNativeSession: false, lastSeenSeq: 0, permissionMode: 'read-only',
  scenario: 'free-pass', budgetChars: 2000, sessionState: 'fresh' } as const;
const message = (seq: number, content: string, phase?: string): Message => ({
  seq, id: 'id' + seq, content, phase, timestamp: seq, senderId: 'user', senderName: 'You', role: 'user',
});

it('keeps the quoted request intact for CLI and HTTP even when the ordinary cap would truncate it', () => {
  const body = '甲'.repeat(700) + 'constraint' + '乙'.repeat(700);
  const current = { ...message(2, body), meta: { quote: { excerpt: 'quote-source' } } };
  const result = assembleTurnPrompts({ ...base, includeStructured: true, requiredSeqs: [2],
    messages: [message(1, 'x'.repeat(1400)), current] });
  for (const text of [result.prompt, result.structuredPrompt!.messages.map(m => m.content).join('')]) {
    expect(text).toContain(body);
    expect(text.split('quote-source')).toHaveLength(2);
  }
});

it('rejects an impossible relay, inaccessible required references and missing fresh verification', () => {
  const fresh = { ...message(1, 'v'.repeat(2100), 'verify:report'), meta: { verification: { stale: false } } };
  expect(() => assembleTurnPrompts({ ...base, messages: [fresh] })).toThrow(ContextCapacityError);
  expect(() => assembleTurnPrompts({ ...base, messages: [], requiredSeqs: [1] })).toThrow(ContextCapacityError);
  expect(() => assembleTurnPrompts({ ...base, messages: [], relaySeqs: [2],
    taskInstruction: 'a'.repeat(2001) })).toThrow(ContextCapacityError);
});

it('crosses an aside without folding it into the public summary, and rejects modified sources', () => {
  const messages = [message(1, 'begin'), message(2, 'private-aside', 'roundtable:aside'), message(3, 'end')];
  const plan = planCompaction(messages);
  expect(plan.sources.map(m => m.seq)).toEqual([1, 3]);
  expect(plan.exclusions).toEqual([{ seq: 2, reason: 'aside' }]);
  const record: SessionCompaction = { id: 'c', summary: 'summary', coveredMessageCount: 2, createdAt: 4, upToSeq: 3,
    coverage: { version: 2, digest: plan.digest, exclusions: plan.exclusions, committedSeq: 4 } };
  const output = { ...message(4, 'summary'), role: 'agent' as const, meta: { compactionOutput: true } };
  expect(verifiedHistory([...messages, output], [record])).toEqual([record]);
  expect(verifiedHistory([message(1, 'modified'), ...messages.slice(1), output], [record])).toEqual([]);
  const input = { ...base, messages, activeCompaction: record };
  expect(assembleTurnPrompts(input).prompt).toContain('private-aside');
  expect(assembleTurnPrompts({ ...input, scenario: 'roundtable-blind' }).prompt).not.toContain('private-aside');
});
