import { expect, it } from 'vitest';
import { parseWindowTail } from '../src/adapters/codex-window.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { assembleWithinWindow, currentWindow } from '../src/core/context-capacity.js';
import { BrainstormRoom } from '../src/core/room.js';
import type { AdapterInvokeRequest, AgentAdapter, BrainstormConfig, Message, SessionRecord } from '../src/core/types.js';

const agents = ['one', 'two'].map(id => ({
  id, name: id, role: 'review', aliases: ['@' + id], adapter: 'codex' as const, enabled: true,
}));
function row(seq: number, content: string, phase?: string): Message {
  return { id: String(seq), senderId: 'user', senderName: 'You', role: 'user', seq, timestamp: seq, content, phase };
}
const sample = () => ({ windowTokens: 100000, usedTokens: 87000, sampledAt: Date.now() });

function fixture(contextPolicy?: BrainstormConfig['contextPolicy']) {
  const calls: AdapterInvokeRequest[] = [];
  const adapter: AgentAdapter = {
    kind: 'codex', async checkAvailable() { return { ok: true }; },
    async *invoke(req) {
      calls.push(req);
      yield { type: 'session_init', sessionId: req.sessionId ?? 'thread-' + calls.length };
      yield { type: 'done', finalText: 'reply ' + calls.length, windowSample: sample() };
    },
  };
  const open = (existingSession?: SessionRecord) => new BrainstormRoom({
    config: { ...DEFAULT_CONFIG, agents, contextPolicy, permissionMode: 'read-only' },
    adapters: new Map([['codex', adapter]]), cwd: process.cwd(), existingSession,
  });
  return { calls, adapter, open, room: open() };
}

it('keeps an independent temporary thread per participant and roundtable and preserves unseen asides', async () => {
  const { open, room, calls } = fixture();
  const r = open({ ...room.exportSnapshotRecord(), messages: [row(1, 'aside-only', 'roundtable:aside')] });
  await r.sendUserMessage('@one free');
  const before = r.exportSnapshotRecord().agentStates.one;
  await r.runRoundtable('topic', { strict: true });
  const first = calls.slice(1);
  expect(first.every(c => !c.prompt.includes('aside-only'))).toBe(true);
  for (const agent of agents) {
    const turns = first.filter(c => c.agent.id === agent.id);
    expect(turns[0]?.sessionId).toBeUndefined();
    expect(turns.slice(1).every(c => c.sessionId === 'thread-' + (calls.indexOf(turns[0]!) + 1))).toBe(true);
  }
  expect(r.exportSnapshotRecord().agentStates.one).toEqual(before);
  expect(r.exportSnapshotRecord().agentStates.two).toBeUndefined();
  const start = calls.length;
  await r.runRoundtable('second');
  expect(calls[start]?.sessionId).toBeUndefined();
  await r.sendUserMessage('@two free');
  expect(calls.at(-1)?.prompt).toContain('aside-only');
});

it('retains permission to recall a missing source across ordinary summaries', async () => {
  const { open, room, calls } = fixture();
  const messages = Array.from({ length: 12 }, (_, i) => row(i + 1, i + 'x'.repeat(5000)));
  const r = open({ ...room.exportSnapshotRecord(), messages });
  await r.sendUserMessage('@one review');
  const seq = Number(Object.keys(r.exportSnapshotRecord().agentStates.one!.coverage!.versions!)[0]);
  await r.summarize('one');
  await r.dispatchUserMessage('/recall @one #' + seq);
  expect(calls.at(-1)?.prompt).toContain(messages[seq - 1]!.content);
});

it('samples the last request only, ignores stale data and invalidates on native compaction', () => {
  const now = Date.now();
  const token = JSON.stringify({ timestamp: new Date(now), type: 'event_msg', payload: { type: 'token_count',
    info: { model_context_window: 100, last_token_usage: { total_tokens: 80 }, total_token_usage: { total_tokens: 800 } } } });
  const compact = JSON.stringify({ timestamp: new Date(now), type: 'compacted' });
  expect(parseWindowTail(token, now).windowSample?.usedTokens).toBe(80);
  expect(parseWindowTail(token, now + 1)).toEqual({});
  expect(parseWindowTail(token + '\n' + compact, now)).toEqual({ contextCompacted: true });
  expect(parseWindowTail(compact + '\n' + token, now).windowSample?.usedTokens).toBe(80);
  expect(currentWindow(sample(), now + 31 * 60000)).toBeUndefined();
});

it('never rotates from cumulative billing, stale samples or invalidated native telemetry', async () => {
  const { room, adapter, calls } = fixture({ autoHandoff: true, dynamicBudget: true });
  adapter.invoke = async function* (req) {
    calls.push(req);
    yield { type: 'session_init', sessionId: req.sessionId ?? 'original' };
    yield { type: 'done', finalText: 'ok', usage: { totalTokens: 900000, cumulative: true },
      contextCompacted: calls.length === 2,
      windowSample: calls.length === 1 ? { ...sample(), sampledAt: 1 } : undefined };
  };
  for (let i = 0; i < 3; i++) await room.sendUserMessage('@one task');
  expect(calls.map(c => c.sessionId)).toEqual([undefined, 'original', 'original']);
  expect(room.exportSnapshotRecord().agentStates.one?.windowSample).toBeUndefined();
});

it('blocks at a full native window before invocation and still permits a deliberate fresh handoff', async () => {
  const { room, open, calls } = fixture({ dynamicBudget: true, autoHandoff: false });
  await room.sendUserMessage('@one first');
  const saved = room.exportSnapshotRecord();
  saved.agentStates.one!.windowSample = { ...sample(), usedTokens: 99999 };
  const r = open(saved);
  await r.sendUserMessage('@one second');
  expect(calls).toHaveLength(1);
  expect(r.getMessages().at(-1)?.content).toContain('窗口');
  expect(r.exportSnapshotRecord().agentStates.one?.windowSample?.usedTokens).toBe(99999);
  await r.dispatchUserMessage('/handoff @one proceed');
  expect(calls[1]?.sessionId).toBeUndefined();
  expect(r.exportSnapshotRecord().agentStates.one?.sessionId).toBe('thread-2');
});

it('rejects a provider returning another member’s thread during handoff', async () => {
  const { room, adapter } = fixture();
  await room.sendUserMessage('@one first');
  await room.sendUserMessage('@two second');
  adapter.invoke = async function* () {
    yield { type: 'session_init', sessionId: 'thread-2' };
    yield { type: 'done', finalText: 'wrong conversation' };
  };
  await room.dispatchUserMessage('/handoff @one go');
  expect(room.exportSnapshotRecord().agentStates.one?.sessionId).toBe('thread-1');
  expect(room.getMessages().at(-1)?.meta?.status).toBe('failed');
});

it('shrinks only optional history, counts request notes and rejects an oversized mandatory task', () => {
  const input = { agent: { ...agents[0]!, adapter: 'openai-api' as const, contextWindowTokens: 14000 },
    allAgents: agents, includeStructured: true, lastSeenSeq: 0, hasNativeSession: false, sessionState: 'fresh' as const,
    scenario: 'free-pass' as const, permissionMode: 'read-only' as const, budgetChars: 24000, requiredSeqs: [2],
    messages: [row(1, '老'.repeat(10000)), row(2, 'must keep')] };
  const policy = { dynamicBudget: true };
  const normal = assembleWithinWindow(input, 'notes', { dynamicBudget: false });
  const reduced = assembleWithinWindow(input, 'notes', undefined);
  expect(normal.summary.estimatedInputBytes!).toBeGreaterThan(5808);
  expect(reduced.summary.estimatedInputBytes!).toBeLessThanOrEqual(5808);
  expect(reduced.structuredPrompt!.system).toContain('notes');
  expect(reduced.prompt).toContain('must keep');
  expect(() => assembleWithinWindow(input, 'x'.repeat(6000), policy)).toThrow(/窗口/);
  const unknown = { ...input, agent: agents[0]!, includeStructured: false, hasNativeSession: true };
  expect(assembleWithinWindow(unknown, '', policy)).toEqual(assembleWithinWindow(unknown, '', undefined));
});

it.each([false, true])('switches one slot on its next real turn without a handshake (automatic=%s)', async automatic => {
  const { calls, room, open } = fixture({ autoHandoff: automatic });
  await room.sendUserMessage('@one first');
  await room.sendUserMessage('@two other');
  const before = room.exportSnapshotRecord();
  expect(before.agentStates.one?.windowSample?.usedTokens).toBe(87000);
  const r = open(before);
  await r.dispatchUserMessage((automatic ? '' : '/handoff ') + '@one next');
  expect(calls).toHaveLength(3);
  expect(calls[2]?.sessionId).toBeUndefined();
  expect(calls[2]?.prompt).toContain('reply 1');
  expect(r.exportSnapshotRecord().agentStates.one!.sessionId).toBe('thread-3');
  expect(r.exportSnapshotRecord().agentStates.two).toEqual(before.agentStates.two);
  expect(r.getCompaction()).toBeUndefined();
});

it('does not replace an existing binding on early init, failure or concurrent invalidation', async () => {
  const { room, calls, adapter } = fixture({ autoHandoff: false });
  await room.sendUserMessage('@one before');
  await room.sendUserMessage('@one no automatic rotation');
  expect(calls[1]?.sessionId).toBe('thread-1');
  const previous = room.exportSnapshotRecord().agentStates.one!;
  let observed: string | undefined;
  adapter.invoke = async function* () {
    yield { type: 'session_init', sessionId: 'new' };
    observed = room.exportSnapshotRecord().agentStates.one?.sessionId;
    yield { type: 'error', message: 'failed' };
  };
  await room.dispatchUserMessage('/handoff @one try');
  expect(observed).toBe(previous.sessionId);
  expect(room.exportSnapshotRecord().agentStates.one?.lastSeenSeq).toBe(previous.lastSeenSeq);
  adapter.invoke = async function* () {
    yield { type: 'session_init', sessionId: 'newer' };
    room.setPermissionMode('edit');
    yield { type: 'done', finalText: 'finished' };
  };
  await room.dispatchUserMessage('/handoff @one try again');
  expect(room.exportSnapshotRecord().agentStates.one?.sessionId).toBeUndefined();
});
