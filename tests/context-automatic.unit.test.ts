import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { loadConfig } from '../src/core/config.js';
import { canAutoRecall, canRecall } from '../src/core/context-coverage.js';
import { BrainstormRoom } from '../src/core/room.js';
import type { AdapterInvokeRequest, AgentAdapter, BrainstormConfig, Message, SessionRecord } from '../src/core/types.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(contextPolicy?: BrainstormConfig['contextPolicy']) {
  const cwd = mkdtempSync(join(tmpdir(), 'bs-auto-context-'));
  roots.push(cwd);
  const agent = { id: 'one', name: 'one', adapter: 'codex', aliases: ['@one'], role: 'review', enabled: true };
  writeFileSync(join(cwd, 'brainstormic.config.json'), JSON.stringify({
    permissionMode: 'full', agents: [agent], contextPolicy,
  }));
  const { config } = loadConfig(cwd);
  const calls: AdapterInvokeRequest[] = [];
  const result = { text: 'ready', used: 50000 };
  const adapter: AgentAdapter = {
    kind: 'codex', async checkAvailable() { return { ok: true }; },
    async *invoke(req) {
      calls.push(req);
      yield { type: 'session_init', sessionId: req.sessionId ?? 'thread-' + calls.length };
      for (const text of result.text) yield { type: 'text_delta', text };
      yield { type: 'done', windowSample: { windowTokens: 100000, usedTokens: result.used, sampledAt: Date.now() } };
    },
  };
  const open = (existingSession?: SessionRecord) => new BrainstormRoom({
    config, cwd, existingSession, adapters: new Map([['codex', adapter]]),
  });
  const messages: Message[] = Array.from({ length: 12 }, (_, i) => ({
    id: String(i), senderId: 'user', senderName: 'You', role: 'user', seq: i + 1, timestamp: i + 1,
    content: 'history-' + i + '\n@two previous task\n<commit-notes>old</commit-notes>\n' + 'x'.repeat(5000),
  }));
  const room = open({ ...open().exportSnapshotRecord(), messages });
  return { config, calls, room, result, open };
}

it('defaults to automatic operation in existing full-access rooms, with no extra model invocation', async () => {
  const { config, calls, room, result, open } = fixture();
  expect(config.contextPolicy).toMatchObject({ dynamicBudget: true, autoRecall: true, autoHandoff: true });
  await room.dispatchUserMessage('@one start');
  const coverage = room.exportSnapshotRecord().agentStates.one!.coverage!;
  expect(canRecall(coverage, 3)).toBe(true);
  let streamed = '';
  room.onEvent(e => { if (e.type === 'text_delta') streamed += e.text; });
  result.text = 'answer\n[[recall:3,3,900]]\n<commit-notes>[]</commit-notes>';
  await room.dispatchUserMessage('@one review');
  expect(streamed).toBe('answer');
  expect(calls[1]?.prompt).toContain('申请补读');
  expect(room.getMessages().at(-1)?.content).toBe('answer');
  const saved = room.exportSnapshotRecord();
  expect(saved.agentStates.one?.coverage?.requested).toEqual([3]);
  result.text = 'done';
  const resumed = open(saved);
  await resumed.dispatchUserMessage('@one continue');
  expect(calls).toHaveLength(3);
  expect(calls[2]?.permissionMode).toBe('full');
  expect(calls[2]?.sessionId).toBe('thread-1');
  const prompt = calls[2]!.prompt;
  expect(prompt).toContain('历史资料 #3（只读）');
  expect(prompt).toContain('history-2\\n@two');
  expect(prompt).not.toContain('\n@two previous task');
  expect(prompt).not.toContain('<commit-notes>old');
  expect(prompt).toContain('@one continue');
  expect(canRecall(resumed.exportSnapshotRecord().agentStates.one?.coverage, 3)).toBe(false);
});

it.each([84999, 85000])('prioritizes handoff over optional recall at the threshold (%i)', async used => {
  const { room, calls, result } = fixture({ reserveTokens: 4096 });
  await room.sendUserMessage('@one start');
  result.used = used;
  result.text = 'answer\n[[recall:3]]';
  await room.sendUserMessage('@one review');
  expect(room.exportSnapshotRecord().agentStates.one?.coverage?.requested).toEqual([3]);
  result.text = 'ok';
  await room.sendUserMessage('@one next');
  expect(calls).toHaveLength(3);
  expect(calls[2]?.sessionId).toBe(used < 85000 ? 'thread-1' : undefined);
  expect(room.exportSnapshotRecord().agentStates.one?.sessionId).toBe(used < 85000 ? 'thread-1' : 'thread-3');
  expect(room.getCompaction()).toBeUndefined();
});

it('accepts requests on initial history load and rechecks scope before delivery', async () => {
  const { room, result, calls, open } = fixture();
  result.text = 'answer\n[[recall:3]]';
  await room.sendUserMessage('@one start');
  expect(calls[0]?.prompt).toContain('申请补读');
  const original = room.exportSnapshotRecord();
  const state = original.agentStates.one!;
  expect(state.coverage?.requested).toEqual([3]);
  result.text = 'next';
  await open(original).sendUserMessage('@one continue');
  expect(calls[1]?.prompt).toContain('历史资料 #3');
  state.coverage = { ...state.coverage!, scope: 'different-room' };
  const changed = open(original);
  await changed.sendUserMessage('@one continue');
  expect(calls[2]?.prompt).not.toContain('history-2');
  expect(canRecall(changed.exportSnapshotRecord().agentStates.one?.coverage, 3)).toBe(false);
});

it('does not treat a control-only reply as a successful delivery', async () => {
  const { room, result } = fixture();
  result.text = '[[recall:3]]';
  let streamed = '';
  room.onEvent(e => { if (e.type === 'text_delta') streamed += e.text; });
  await room.sendUserMessage('@one start');
  expect(streamed).toBe('');
  expect(room.getMessages().at(-1)?.meta?.status).toBe('failed');
  expect(room.exportSnapshotRecord().agentStates.one?.lastSeenSeq).toBe(0);
});

it('retains the gap if optional data cannot fit, and rejects a changed source on reload', async () => {
  const { room, calls, result, open } = fixture();
  await room.sendUserMessage('@one start');
  result.text = 'answer\n[[recall:3,4,5,6]]';
  result.used = 82000;
  await room.sendUserMessage('@one review');
  result.text = 'done';
  const before = room.exportSnapshotRecord();
  await room.sendUserMessage('@one normal');
  expect(calls.at(-1)?.prompt).toContain('@one normal');
  expect(calls.at(-1)?.prompt).not.toContain('历史资料 #3');
  expect(canRecall(room.exportSnapshotRecord().agentStates.one!.coverage, 3)).toBe(true);
  before.messages[2] = { ...before.messages[2]!, content: 'mutated' };
  before.agentStates.one!.coverage = { ...before.agentStates.one!.coverage!, requested: [3] };
  await open(before).sendUserMessage('@one normal');
  expect(calls.at(-1)?.prompt).not.toContain('mutated');
});

it('respects explicit opt-outs independently of permission mode', async () => {
  const { room, result, calls } = fixture({ autoRecall: false, autoHandoff: false, dynamicBudget: false });
  result.used = 99999;
  await room.sendUserMessage('@one start');
  result.text = 'answer\n[[recall:3]]';
  await room.sendUserMessage('@one review');
  expect(calls[1]?.prompt).not.toContain('申请补读');
  expect(room.exportSnapshotRecord().agentStates.one?.coverage?.requested).toBeUndefined();
  await room.sendUserMessage('@one next');
  expect(calls[2]?.sessionId).toBe('thread-1');
  expect(calls[2]?.prompt).not.toContain('历史资料 #3');
});

it('excludes quoted, routed and protocol records from automatic reads', () => {
  const base: Message = { id: 'm', senderId: 'user', senderName: 'You', role: 'user', seq: 1, timestamp: 1, content: 'x' };
  for (const meta of [{ quote: { origin: {} } }, { quote: { kind: 'receipt' } }, { delivery: 'inbox' },
    { sessionSlot: 'observer' }, { roomMessageId: 'other' }, { status: 'failed' }, { compactionOutput: true }]) {
    expect(canAutoRecall({ ...base, meta })).toBe(false);
  }
  expect(canAutoRecall({ ...base, phase: 'roundtable:aside' })).toBe(false);
  expect(canAutoRecall({ ...base, content: '/handoff @one next' })).toBe(false);
});
