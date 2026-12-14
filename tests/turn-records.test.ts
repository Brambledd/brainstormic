import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { BrainstormRoom } from '../src/core/room.js';
import { SessionStore } from '../src/core/store.js';
import type {
  AdapterHealth,
  AdapterInvokeRequest,
  AdapterKind,
  AgentAdapter,
  AgentEvent,
  AgentConfig,
  BrainstormConfig,
  RoomEvent,
  SessionRecord,
} from '../src/core/types.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Step {
  readonly reply?: string;
  readonly fail?: string;
  readonly tools?: readonly string[];
  /** Wait until the wave is aborted. */
  readonly hang?: boolean;
}

class ScriptedAdapter implements AgentAdapter {
  readonly prompts: string[] = [];
  private callIndex = 0;

  constructor(
    readonly kind: AdapterKind,
    private readonly script: (callIndex: number) => Step,
  ) {}

  async checkAvailable(): Promise<AdapterHealth> {
    return { ok: true };
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    const step = this.script(++this.callIndex);
    this.prompts.push(req.prompt);
    for (const toolName of step.tools ?? []) {
      yield { type: 'tool_use', toolName };
    }
    if (step.hang) {
      await new Promise<void>((resolve) => req.signal.addEventListener('abort', () => resolve(), { once: true }));
      return;
    }
    if (step.fail) {
      yield { type: 'error', message: step.fail };
      return;
    }
    yield { type: 'text_delta', text: step.reply ?? 'ok' };
    yield { type: 'done', finalText: step.reply ?? 'ok' };
  }
}

function configFor(ids: readonly string[]): BrainstormConfig {
  return {
    ...DEFAULT_CONFIG,
    agents: DEFAULT_CONFIG.agents.filter((a) => ids.includes(a.id)).map((a) => ({ ...a, aliases: [...a.aliases] })),
  };
}

function makeRoom(
  adapters: readonly AgentAdapter[],
  options: { cwd?: string; store?: SessionStore; existingSession?: SessionRecord } = {},
): BrainstormRoom {
  const agents = adapters[0] ? configFor(adapters.map((a) => a.kind)) : configFor(['claude', 'codex']);
  return new BrainstormRoom({
    config: agents,
    adapters: new Map<AdapterKind, AgentAdapter>(adapters.map((a) => [a.kind, a])),
    cwd: options.cwd ?? process.cwd(),
    store: options.store,
    existingSession: options.existingSession,
  });
}

/** Runs `fn` with a session store in a throwaway directory. */
async function withStore(fn: (cwd: string, store: SessionStore, id: string) => Promise<void>): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), 'brainstormic-turns-'));
  try {
    await fn(cwd, new SessionStore(cwd), 'bs-turns-test');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe('TurnRecord: execution identity and history restore', () => {
  it('records every agent turn with its wave, parent, final status and the message it produced', async () => {
    await withStore(async (cwd, store) => {
      const claude = new ScriptedAdapter('claude', (idx) => ({ reply: idx === 1 ? '@codex 请评审' : '收束' }));
      const codex = new ScriptedAdapter('codex', () => ({ reply: '@claude 请回应' }));
      const room = makeRoom([claude, codex], { cwd, store });

      await room.sendUserMessage('@claude 开始');

      const turns = room.getTurns();
      expect(turns.map((t) => t.agentId)).toEqual(['claude', 'codex', 'claude']);
      expect(new Set(turns.map((t) => t.waveId)).size).toBe(1);
      expect(turns[0]?.parentTurnId).toBeUndefined();
      expect(turns[1]?.parentTurnId).toBe(turns[0]?.id);
      expect(turns[2]?.parentTurnId).toBe(turns[1]?.id);
      expect(turns.map((t) => t.status)).toEqual(['completed', 'completed', 'completed']);
      expect(turns.every((t) => t.finishedAt !== undefined && t.finishedAt >= t.startedAt)).toBe(true);
      expect(turns[0]?.replyToSeq).toBe(1);

      for (const turn of turns) {
        expect(room.getMessages().find((m) => m.id === turn.messageId)?.senderId).toBe(turn.agentId);
      }

      // The journal carries the same records
      expect(store.loadSession(room.sessionId)?.turns).toEqual(turns);
    });
  });

  it('records why a turn failed and which tools it had used by then', async () => {
    await withStore(async (cwd, store) => {
      const claude = new ScriptedAdapter('claude', () => ({ fail: 'Upstream 502 Bad Gateway', tools: ['Read', 'Bash'] }));
      const room = makeRoom([claude], { cwd, store });

      await room.sendUserMessage('@claude 开始');

      expect(room.getTurns()[0]).toMatchObject({ status: 'failed', error: 'Upstream 502 Bad Gateway', toolsUsed: ['Read', 'Bash'] });
      expect(store.loadSession(room.sessionId)?.turns[0]).toMatchObject({ status: 'failed', toolsUsed: ['Read', 'Bash'] });
    });
  });

  it('links a retried turn to the failed turn it re-runs', async () => {
    await withStore(async (cwd, store) => {
      const claude = new ScriptedAdapter('claude', (idx) => (idx === 1 ? { fail: '上游 502' } : { reply: '补全的回复' }));
      const room = makeRoom([claude], { cwd, store });

      await room.sendUserMessage('@claude 开始');
      const failed = room.getTurns()[0]!;
      await room.continuePendingTargets();

      const [retry] = room.getTurns().slice(1);
      expect(retry).toMatchObject({ status: 'completed', retryOf: failed.id, replyToSeq: failed.replyToSeq });
      expect(retry?.waveId).not.toBe(failed.waveId);
      expect(room.getTurns()).toHaveLength(2);
    });
  });

  it('a reloaded room routes an un-addressed message to the same member as a room that stayed live', async () => {
    await withStore(async (cwd, store) => {
      // Live reference: Claude answered, Codex failed, so the last member who actually replied is Claude
      const liveClaude = new ScriptedAdapter('claude', () => ({ reply: 'done' }));
      const liveCodex = new ScriptedAdapter('codex', () => ({ fail: '上游 502' }));
      const live = makeRoom([liveClaude, liveCodex]);
      await live.sendUserMessage('@claude 第一项');
      await live.sendUserMessage('@codex 第二项');
      await live.sendUserMessage('继续');
      expect(liveClaude.prompts).toHaveLength(2); // the first request and the follow-up
      expect(liveCodex.prompts).toHaveLength(1); // only the request that failed

      // Same history, restored from the journal
      const savedClaude = new ScriptedAdapter('claude', () => ({ reply: 'done' }));
      const savedCodex = new ScriptedAdapter('codex', () => ({ fail: '上游 502' }));
      const saved = makeRoom([savedClaude, savedCodex], { cwd, store });
      await saved.sendUserMessage('@claude 第一项');
      await saved.sendUserMessage('@codex 第二项');
      await saved.sendUserMessage('@codex 第三项'); // Codex fails again: still the last one on tape

      const reloadClaude = new ScriptedAdapter('claude', () => ({ reply: 'done' }));
      const reloadCodex = new ScriptedAdapter('codex', () => ({ reply: 'done' }));
      const reloaded = makeRoom([reloadClaude, reloadCodex], { cwd, store, existingSession: store.loadSession(saved.sessionId) });
      await reloaded.sendUserMessage('继续');

      expect(reloadClaude.prompts).toHaveLength(1);
      expect(reloadCodex.prompts).toHaveLength(0);
    });
  });

  it('rebuilds execution records for journals written before turns were recorded', async () => {
    await withStore(async (cwd, store, id) => {
      store.createSession({ id, createdAt: 1, updatedAt: 3, cwd });
      store.appendMessage(id, {
        id: 'u1', seq: 1, role: 'user', senderId: 'user', senderName: 'You', content: '@claude @codex 请评审', timestamp: 1,
        targets: ['claude', 'codex'],
      });
      store.appendMessage(id, {
        id: 'a1', seq: 2, role: 'agent', senderId: 'claude', senderName: 'Claude', content: '好的', timestamp: 2,
        meta: { diagnostics: { command: 'claude', args: [], durationMs: 5, permissionMode: 'read-only', toolsUsed: ['Read'] } },
      });
      store.appendMessage(id, {
        id: 'a2', seq: 3, role: 'agent', senderId: 'codex', senderName: 'Codex', content: '⚠️ **回合执行失败**：上游 502', timestamp: 3,
        meta: { status: 'failed', error: '上游 502' },
      });

      const reloadClaude = new ScriptedAdapter('claude', () => ({ reply: 'done' }));
      const reloadCodex = new ScriptedAdapter('codex', () => ({ reply: 'done' }));
      const room = makeRoom([reloadClaude, reloadCodex], { cwd, store, existingSession: store.loadSession(id) });

      expect(room.getTurns().map((t) => [t.agentId, t.status, t.messageId])).toEqual([
        ['claude', 'completed', 'a1'],
        ['codex', 'failed', 'a2'],
      ]);
      expect(room.getTurns()[0]?.toolsUsed).toEqual(['Read']);
      expect(room.getTurns()[1]?.error).toBe('上游 502');
      expect(room.getPendingTargets().map((a) => a.id)).toEqual(['codex']);

      await room.sendUserMessage('继续');
      expect(reloadClaude.prompts).toHaveLength(1);
      expect(reloadCodex.prompts).toHaveLength(0);
    });
  });

  it('restores a turn still marked running as canceled, and keeps it retryable', async () => {
    await withStore(async (cwd, store, id) => {
      store.createSession({ id, createdAt: 1, updatedAt: 2, cwd });
      store.appendMessage(id, {
        id: 'u1', seq: 1, role: 'user', senderId: 'user', senderName: 'You', content: '@claude 开始', timestamp: 1,
        targets: ['claude'],
      });
      // The process died after the turn started but before it finished
      store.appendTurn(id, {
        id: 'turn-1', waveId: 'wave-1', agentId: 'claude', replyToSeq: 1, startedAt: 2, status: 'running', toolsUsed: ['Bash'],
      });

      const claude = new ScriptedAdapter('claude', () => ({ reply: 'done' }));
      const room = makeRoom([claude], { cwd, store, existingSession: store.loadSession(id) });

      expect(room.getTurns()).toMatchObject([{ id: 'turn-1', status: 'canceled', toolsUsed: ['Bash'] }]);
      expect(room.isBusy).toBe(false);
      expect(room.getPendingTargets().map((a) => a.id)).toEqual(['claude']);
    });
  });

  it('the journal keeps the latest status of each turn, in start order', async () => {
    await withStore(async (_cwd, store, id) => {
      store.createSession({ id, createdAt: 1, updatedAt: 9, cwd: _cwd });
      const base = { waveId: 'wave-1', agentId: 'claude', replyToSeq: 1, toolsUsed: [] as string[] };
      store.appendTurn(id, { ...base, id: 'turn-1', startedAt: 2, status: 'running' });
      store.appendTurn(id, { ...base, id: 'turn-2', startedAt: 3, status: 'running' });
      store.appendTurn(id, { ...base, id: 'turn-1', startedAt: 2, status: 'failed', finishedAt: 8, error: 'boom' });
      store.appendTurn(id, { ...base, id: 'turn-2', startedAt: 3, status: 'completed', finishedAt: 9 });

      expect(store.loadSession(id)?.turns).toMatchObject([
        { id: 'turn-1', status: 'failed', error: 'boom' },
        { id: 'turn-2', status: 'completed' },
      ]);
    });
  });

  it('tracks live turns per turn, not per member', async () => {
    const claude = new ScriptedAdapter('claude', () => ({ hang: true }));
    const codex = new ScriptedAdapter('codex', () => ({ hang: true }));
    const room = makeRoom([claude, codex]);

    const wave = room.sendUserMessage('@claude @codex 并行');
    await sleep(20);

    const live = room.getActiveTurns();
    expect(live.map((a) => a.agentId).sort()).toEqual(['claude', 'codex']);
    for (const active of live) {
      expect(room.getTurns().find((t) => t.id === active.turnId)?.agentId).toBe(active.agentId);
    }
    expect(room.getTurns().map((t) => t.status)).toEqual(['running', 'running']);

    room.abortCurrentWave();
    await wave;

    expect(room.getActiveTurns()).toEqual([]);
    expect(room.getTurns().map((t) => t.status)).toEqual(['canceled', 'canceled']);
  });

  it('tags turn events with the turn and wave they belong to', async () => {
    const claude = new ScriptedAdapter('claude', () => ({ reply: 'done' }));
    const room = makeRoom([claude]);
    const events: RoomEvent[] = [];
    room.onEvent((e) => events.push(e));

    await room.sendUserMessage('@claude 开始');

    const [turn] = room.getTurns();
    expect(events.find((e) => e.type === 'turn_start')).toMatchObject({ turnId: turn?.id, waveId: turn?.waveId });
    expect(events.find((e) => e.type === 'turn_end')).toMatchObject({ turnId: turn?.id, waveId: turn?.waveId });
  });

  it('a summary does not settle a member whose answer to the latest request is still missing', async () => {
    const claude = new ScriptedAdapter('claude', (idx) => (idx === 1 ? { fail: '上游 502' } : { reply: '总结' }));
    const codex = new ScriptedAdapter('codex', () => ({ reply: '评审意见' }));
    const room = makeRoom([claude, codex]);

    await room.sendUserMessage('@claude @codex 请评审');
    expect(room.getPendingTargets().map((a) => a.id)).toEqual(['claude']);

    // The summarizer happens to be Claude: its summary is not the missing answer
    await room.summarize();

    expect(room.getPendingTargets().map((a) => a.id)).toEqual(['claude']);
    expect(room.getTurns().map((t) => [t.agentId, t.replyToSeq])).toEqual([
      ['claude', 1],
      ['codex', 1],
      ['claude', undefined],
    ]);
  });
});
