import { expect, it } from 'vitest';
import { assembleTurnPrompts, ContextCapacityError, type AssembleTurnPromptsInput } from '../src/core/context.js';
import { RoomTimeline } from '../src/core/timeline.js';
import type { AgentConfig, Message } from '../src/core/types.js';

const agent: AgentConfig = { id: 'a', name: 'A', aliases: ['@a'], enabled: true, role: 'review', avatar: 'A', adapter: 'codex' };
const base = {
  agent, allAgents: [agent], scenario: 'free-pass', permissionMode: 'read-only',
  hasNativeSession: true, sessionState: 'resumed', lastSeenSeq: 0, budgetChars: 24_000,
} as const;
const row = (seq: number, content = 'body-' + seq): Message => ({
  id: String(seq), seq, role: 'user', senderId: 'user', senderName: 'You', timestamp: seq, content,
});

it('reads only the suffix and required earlier messages even on a sparse 100k timeline', () => {
  const timeline = new RoomTimeline();
  for (let i = 1; i <= 100_000; i++) timeline.append(row(2 * i, 'event-' + i));
  const snapshot = timeline.snapshot();
  let accesses = 0;
  const messages = new Proxy(snapshot.messages, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) accesses++;
      return Reflect.get(target, key, receiver);
    },
  });
  const result = assembleTurnPrompts({
    ...base, ...snapshot, messages, lastSeenSeq: 199994, requiredSeqs: [400, 6, 6],
    deliveredSeqs: [199996], relaySeqs: [199998],
  });
  expect(accesses).toBeLessThan(70);
  expect(result.summary).toMatchObject({ totalMessages: 100000, candidateMessages: 3, includedMessages: 3 });
  expect(result.prompt).toMatch(/event-3\b[\s\S]*event-200\b[\s\S]*event-100000/);
  expect(result.prompt).not.toMatch(/event-9999[89]/);
  expect(() => assembleTurnPrompts({ ...base, ...snapshot, lastSeenSeq: 199994, requiredSeqs: [5] }))
    .toThrow(ContextCapacityError);
});

it('holds the parallel prefix and old report version while the room advances', () => {
  const timeline = new RoomTimeline();
  timeline.append(row(1, 'topic'));
  timeline.append({ ...row(3), phase: 'verify:report', meta: { verification: { directoryChangeGen: 4 } } });
  timeline.append({ ...row(7, 'aside'), phase: 'roundtable:aside' });
  const before = timeline.snapshot(true);
  timeline.append(row(8, 'sibling'));
  expect(before.messages).toBe(timeline.messages);
  expect(before.lastSeq).toBe(3);
  expect(timeline.interventionsAfter(1).map(m => m.seq)).toEqual([7]);
  expect(timeline.markStale('change', 4)).toEqual([]);
  expect(timeline.markStale('change', 5)).toEqual(['3']);
  expect(timeline.markStale()).toEqual([]);
  const result = assembleTurnPrompts({ ...base, ...before, scenario: 'roundtable-blind' });
  expect(result.summary).toMatchObject({ totalMessages: 2, candidateMessages: 2 });
  expect(result.prompt).toContain('客观验证约束');
  expect(result.prompt).not.toMatch(/aside|sibling/);
  expect(() => assembleTurnPrompts({ ...base, ...before, requiredSeqs: [7] })).toThrow(ContextCapacityError);
  expect(() => assembleTurnPrompts({ ...base, ...before, requiredSeqs: [8] })).toThrow(ContextCapacityError);
  const current = assembleTurnPrompts({ ...base, ...timeline.snapshot() });
  expect(current.prompt).not.toContain('客观验证约束');
  expect(current.prompt).toContain('sibling');
});

it('falls back to full filtering for nonmonotonic and duplicate sequence numbers', () => {
  const timeline = new RoomTimeline();
  for (const seq of [9, 1, 8, 8, 3]) timeline.append(row(seq));
  const snapshot = timeline.snapshot();
  expect(snapshot.view.ordered).toBe(false);
  const result = assembleTurnPrompts({ ...base, ...snapshot, lastSeenSeq: 5 });
  expect(result.summary.candidateMessages).toBe(3);
});

it('formats a dense overflow suffix once and keeps the opening and recent user anchors', () => {
  const reads = new Set<number>();
  const messages = Array.from({ length: 2000 }, (_, i): Message => ({
    ...row(i + 1),
    role: i % 4 ? 'agent' : 'user',
    senderName: i % 4 ? 'Bob' : 'You',
    get content() {
      if (reads.has(i)) throw new Error('Repeated body read at index ' + i);
      reads.add(i);
      return String(i + 1).padStart(4, '0') + '甲'.repeat(28);
    },
  }));
  const result = assembleTurnPrompts({ ...base, messages, hasNativeSession: false,
    sessionState: 'fresh', requiredSeqs: [1997] });
  expect(result.summary).toMatchObject({ includedMessages: 569, droppedMessages: 1431, truncatedMessages: 0 });
  expect(result.prompt).toMatch(/0001甲[\s\S]*1997甲[\s\S]*2000甲/);
  // Each message costs 42 chars including the separator. Probe one past the
  // fitting suffix, then fetch the opening separately on overflow.
  expect(reads.size).toBeLessThanOrEqual(Math.floor((base.budgetChars + 2) / 42) + 2);
});

it('matches filtered snapshots across deterministic randomized retries, budgets, roles and receipts', () => {
  let seed = 453121;
  const rand = (n: number) => Math.floor(((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32) * n);
  const run = (input: AssembleTurnPromptsInput) => {
    try { return assembleTurnPrompts(input); }
    catch (err) {
      if (err instanceof ContextCapacityError) return err.message;
      throw err;
    }
  };
  for (let trial = 0; trial < 300; trial++) {
    const timeline = new RoomTimeline();
    let seq = 0;
    for (let i = 0; i < 45; i++) {
      seq += rand(3) + 1;
      timeline.append({
        ...row(seq, 'x'.repeat(rand(360))),
        ...(rand(3) ? { role: 'agent', senderId: rand(2) ? 'a' : 'b' } : {}),
        phase: rand(7) === 0 ? 'roundtable:aside' : undefined,
        meta: { ...(rand(10) === 0 ? { status: 'failed' } : {}), quote: { excerpt: 'Q'.repeat(rand(40)) } },
      });
    }
    const protocol = !!rand(2);
    const frozen = timeline.snapshot(protocol);
    const messages = frozen.messages.filter(m => !protocol || m.phase !== 'roundtable:aside');
    timeline.append(row(seq + 1, 'future'));
    const input: AssembleTurnPromptsInput = {
      ...base, messages, scenario: protocol ? 'roundtable-cross' : 'free-pass',
      lastSeenSeq: rand(seq), requiredSeqs: [messages[rand(messages.length)]!.seq],
      budgetChars: [20, 599, 600, 2399, 2400, 16000][rand(6)]!,
      deliveredSeqs: [rand(seq)], relaySeqs: [rand(seq)], includeStructured: !!rand(2),
      activeCompaction: { id: 'c', upToSeq: rand(seq), createdAt: 1, coveredMessageCount: 2, summary: 'summary' },
    };
    expect(run({ ...input, ...frozen })).toEqual(run(input));
  }
});
