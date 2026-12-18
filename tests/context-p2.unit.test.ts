import { expect, it } from 'vitest';
import { batchLayout, packSources, planBatches, planCompaction, verifiedHistory } from '../src/core/compaction.js';
import { canRecall, recallVersion, requestedRecall, trackCoverage, userRecall } from '../src/core/context-coverage.js';
import type { Message, SessionCompaction } from '../src/core/types.js';

function row(seq: number, content = 'text', extra: Partial<Message> = {}): Message {
  return { id: String(seq), seq, content, senderName: 'A', senderId: 'a', timestamp: 1, role: 'user', ...extra };
}

it('splits quoted sources losslessly without breaking surrogate pairs or retaining a partial suffix', () => {
  const m = row(3, '  🐾'.repeat(22) + '\n ', { meta: { quote: { excerpt: '摘录🐾', seq: 2 } } });
  const whole = packSources([m], 1000).parts[0]!.text;
  expect(whole).toContain('摘录🐾');
  for (let size = 31; size <= 55; ++size) {
    const { parts, count } = packSources([m, row(8, 'y'.repeat(300))], size);
    expect(count).toBe(1);
    expect(parts.map(p => p.text).join('')).toBe(whole);
    for (const part of parts) {
      expect(part.text.length).toBeLessThanOrEqual(size);
      expect(Buffer.from(part.text).toString()).toBe(part.text);
    }
  }
});

it('reserves the merge, caps calls and selects complete source prefixes only', () => {
  const rows = Array.from({ length: 8 }, (_, i) => row(i + 1, 'x'.repeat(20_000)));
  const plan = (maxTurns: number, maxTokens = 0) => planBatches(rows, 24_000, 'previous', { maxTurns, maxTokens }, 2000);
  expect(plan(0)?.count).toBe(4);
  expect(plan(3)?.count).toBe(2);
  expect(plan(2)?.count).toBe(1);
  expect(plan(5, 80_000)?.count).toBe(1);
  expect(plan(5, 100)).toBeUndefined();
  expect(planBatches([row(1, 'x'.repeat(100_000))], 24_000, '', { maxTurns: 0, maxTokens: 0 }, 1)).toBeUndefined();
});

it('verifies batches on replay and rejects missing, reordered or edited inputs', () => {
  const messages = [row(1), row(2, 'aside', { phase: 'roundtable:aside' }), row(4, 'x'.repeat(80))];
  const plan = planCompaction(messages);
  const layout = batchLayout(40, packSources(plan.sources, 40).parts);
  const entry: SessionCompaction = {
    id: 'commit', createdAt: 1, upToSeq: 4, sourceAgentId: 'a', coveredMessageCount: 2, summary: 'ok',
    coverage: { version: 2, committedSeq: 9, exclusions: plan.exclusions, digest: plan.digest, layout },
  };
  expect(plan.exclusions).toEqual([{ seq: 2, reason: 'aside' }]);
  expect(verifiedHistory(messages, [entry])).toEqual([]);
  messages.push(row(9, 'ok', { role: 'agent', meta: { compactionOutput: true } }));
  expect(verifiedHistory(messages, [entry])).toEqual([entry]);
  expect(verifiedHistory([row(1, 'edited'), ...messages.slice(1)], [entry])).toEqual([]);
  layout.batches.reverse();
  expect(verifiedHistory(messages, [entry])).toEqual([]);
});

it('keeps bounded evidence and splits a gap only after full delivery', () => {
  const candidates = Array.from({ length: 100 }, (_, i) => row(i + 1));
  const first = trackCoverage(undefined, 0, 100, true, candidates, [{ index: 99, message: row(100), truncated: true }]);
  expect(first.unknown).toBe(true);
  expect(Object.keys(first.versions!)).toHaveLength(64);
  expect(canRecall(first, 1)).toBe(false);
  expect(first.versions?.[88]).not.toBe(recallVersion(row(88, 'different')));
  const next = trackCoverage(first, 100, 101, true, [row(88)], [{ index: 0, message: row(88), truncated: false }]);
  expect(next.gaps.map(g => [g.start, g.end, g.kind])).toEqual([
    [1, 87, 'omitted'], [89, 99, 'omitted'], [100, 100, 'truncated'],
  ]);
  expect(requestedRecall('ok\n[[recall:88,89,89,100]]', next)).toEqual([89, 100]);
  expect(requestedRecall('[[recall:89]]\ntext', next)).toEqual([]);
  expect(trackCoverage(undefined, 14, 15, true, [], []).unknown).toBe(true);
});

it('denies cross-slot, cross-room, protocol and ineligible requests', () => {
  const sources = [row(1, 'observer', { meta: { sessionSlot: 'observer' } }),
    row(2, 'outside', { meta: { roomMessageId: 'other' } }), row(3, 'phase', { phase: 'roundtable:aside' })];
  expect(trackCoverage(undefined, 0, 3, true, sources, []).gaps.every(g => !g.recallable)).toBe(true);
  expect(canRecall(trackCoverage(undefined, 0, 1, false, [row(1)], []), 1)).toBe(false);
  expect(userRecall('/recall @one #1 #2 #1 请复核')).toEqual([1, 2]);
  expect(userRecall('/recall @one #1 #2 #3 #4 #5')).toEqual([]);
  expect(userRecall('example /recall @one #2')).toBeUndefined();
});
