import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAgyParseState, parseAgyNdjsonEvent } from '../src/adapters/agy.js';
import { createCodexParseState, parseCodexNdjsonEvent } from '../src/adapters/codex.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { BrainstormRoom, TaskNotAcceptedError } from '../src/core/room.js';
import { SessionStore, createTokenSummary } from '../src/core/store.js';
import type {
  AdapterInvokeRequest,
  AgentAdapter,
  AgentEvent,
  BrainstormConfig,
  TokenUsage,
} from '../src/core/types.js';
import { startWebServer } from '../src/web/server.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Codex & AGY usage accounting, file_change steps, and native session reset', () => {
  it('parses Codex cached_input_tokens separately without double-counting and emits file_change tool events', () => {
    const state = createCodexParseState();

    const started = parseCodexNdjsonEvent(
      {
        type: 'item.started',
        item: {
          id: 'fc-1',
          type: 'file_change',
          changes: [{ path: 'src/core/room.ts' }, { path: 'src/adapters/codex.ts' }],
        },
      },
      state,
    );
    expect(started).toEqual([
      {
        type: 'tool_use',
        callId: 'fc-1',
        toolName: 'file_change',
        summary: 'src/core/room.ts, src/adapters/codex.ts',
      },
    ]);

    const ended = parseCodexNdjsonEvent(
      { type: 'item.completed', item: { id: 'fc-1', type: 'file_change' } },
      state,
    );
    expect(ended).toEqual([{ type: 'tool_end', callId: 'fc-1' }]);

    // Standalone completed file_change without item.started still surfaces a step
    const standalone = parseCodexNdjsonEvent(
      { type: 'item.completed', item: { id: 'fc-2', type: 'file_change', path: 'README.md' } },
      state,
    );
    expect(standalone).toEqual([
      { type: 'tool_use', callId: 'fc-2', toolName: 'file_change', summary: 'README.md' },
      { type: 'tool_end', callId: 'fc-2' },
    ]);

    parseCodexNdjsonEvent(
      {
        type: 'turn.completed',
        usage: {
          input_tokens: 100_000,
          cached_input_tokens: 85_000,
          output_tokens: 1_200,
        },
      },
      state,
    );
    expect(state.usage).toEqual({
      inputTokens: 100_000,
      cachedInputTokens: 85_000,
      outputTokens: 1_200,
      totalTokens: 101_200,
      cumulative: true,
    });
  });

  it('parses AGY cache_read_tokens separately so inputTokens stays consistent with totalTokens', () => {
    const state = createAgyParseState();
    const events = parseAgyNdjsonEvent(
      {
        event: 'result',
        result: {
          conversation_id: 'agy-conv-1',
          response: '完成检查',
          usage: {
            input_tokens: 18_000,
            cache_read_tokens: 4_500_000,
            output_tokens: 600,
            total_tokens: 18_600,
          },
        },
      },
      state,
    );

    const done = events.find((e) => e.type === 'done');
    expect(done).toBeDefined();
    expect(done?.type === 'done' ? done.usage : undefined).toEqual({
      inputTokens: 18_000,
      cachedInputTokens: 4_500_000,
      outputTokens: 600,
      totalTokens: 18_600,
      cumulative: true,
    });
  });

  it('converts cumulative native thread usage into per-turn deltas, handles counter resets, enforces wave budget on deltas, and resets native context', async () => {
    const cwd = makeTempDir('bs-delta-');
    const store = new SessionStore(cwd);
    const seenSessionIds: Array<string | undefined> = [];

    const script: Array<{ sessionId: string; usage: TokenUsage; text: string; delayMs?: number }> = [
      {
        sessionId: 'thread-1',
        usage: { inputTokens: 10_000, cachedInputTokens: 4_000, outputTokens: 200, totalTokens: 10_200, cumulative: true },
        text: 'turn 1 done',
      },
      {
        sessionId: 'thread-1',
        usage: { inputTokens: 25_000, cachedInputTokens: 18_000, outputTokens: 500, totalTokens: 25_500, cumulative: true },
        text: 'turn 2 done',
      },
      {
        // Simulated counter rollback (e.g., native auto-compaction inside CLI) on same thread
        sessionId: 'thread-1',
        usage: { inputTokens: 7_500, cachedInputTokens: 2_000, outputTokens: 150, totalTokens: 7_650, cumulative: true },
        text: 'turn 3 after rollback',
      },
      {
        // Fresh thread after explicit resetAgentNativeSession
        sessionId: 'thread-2',
        usage: { inputTokens: 4_000, outputTokens: 100, totalTokens: 4_100, cumulative: true },
        text: 'turn 4 fresh thread',
      },
    ];

    let idx = 0;
    const adapter: AgentAdapter = {
      kind: 'codex',
      capabilities: { supportsReadOnly: true, supportsMidTurnInbox: true, supportsNativeResume: true },
      async checkAvailable() {
        return { ok: true, detail: 'mock' };
      },
      async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
        seenSessionIds.push(req.sessionId);
        const step = script[idx++]!;
        if (step.delayMs) {
          await new Promise((r) => setTimeout(r, step.delayMs));
        }
        yield { type: 'session_init', sessionId: step.sessionId };
        yield { type: 'text_delta', text: step.text };
        yield { type: 'done', usage: step.usage };
      },
    };

    const config: BrainstormConfig = {
      ...DEFAULT_CONFIG,
      maxWaveTokens: 20_000,
      agents: [
        {
          id: 'codex',
          name: 'Astra',
          avatar: '🦊',
          adapter: 'codex',
          aliases: ['@codex'],
          role: 'tester',
          enabled: true,
        },
      ],
    };

    const room = new BrainstormRoom({
      config,
      adapters: new Map([['codex', adapter]]),
      cwd,
      store,
    });

    await room.sendUserMessage('@codex first');
    await room.sendUserMessage('@codex second');
    await room.sendUserMessage('@codex third');

    expect(seenSessionIds).toEqual([undefined, 'thread-1', 'thread-1']);

    const agentMsgs = room.getMessages().filter((m) => m.role === 'agent');
    expect(agentMsgs.map((m) => m.meta?.usage)).toEqual([
      { inputTokens: 10_000, cachedInputTokens: 4_000, outputTokens: 200, totalTokens: 10_200 },
      { inputTokens: 15_000, cachedInputTokens: 14_000, outputTokens: 300, totalTokens: 15_300 },
      { inputTokens: 7_500, cachedInputTokens: 2_000, outputTokens: 150, totalTokens: 7_650 },
    ]);

    const calc = createTokenSummary();
    const summary = calc(room.getMessages());
    expect(summary.totalTokens).toBe(10_200 + 15_300 + 7_650);
    expect(summary.byModel[0]).toMatchObject({
      inputTokens: 32_500,
      cachedInputTokens: 20_000,
      outputTokens: 650,
      totalTokens: 33_150,
    });

    // Native summary tracks latest bound cumulative count
    expect(room.getNativeSessionSummaries()).toEqual({
      codex: { bound: true, cumulativeTokens: 7_650, cumulativeInputTokens: 7_500 },
    });

    // Reset native context -> next turn starts with undefined sessionId while preserving timeline
    expect(room.resetAgentNativeSession('codex')).toBe(true);
    expect(room.getNativeSessionSummaries()).toEqual({});

    await room.sendUserMessage('@codex fourth');
    expect(seenSessionIds[3]).toBeUndefined();
    const msgsAfterReset = room.getMessages().filter((m) => m.role === 'agent');
    expect(msgsAfterReset).toHaveLength(4);
    expect(msgsAfterReset[3]?.meta?.usage).toEqual({
      inputTokens: 4_000,
      outputTokens: 100,
      totalTokens: 4_100,
    });
  });

  it('exposes POST /api/agents/:id/reset-context and blocks reset while agent turn is busy', async () => {
    const cwd = makeTempDir('bs-reset-http-');
    const regDir = makeTempDir('bs-reset-reg-');
    let releaseSlow!: () => void;
    let callCount = 0;

    const adapter: AgentAdapter = {
      kind: 'codex',
      capabilities: { supportsReadOnly: true, supportsMidTurnInbox: false, supportsNativeResume: true },
      async checkAvailable() {
        return { ok: true, detail: 'mock' };
      },
      async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
        callCount += 1;
        if (callCount === 2) {
          await new Promise<void>((r) => {
            releaseSlow = r;
          });
        }
        yield { type: 'session_init', sessionId: `t-${callCount}` };
        yield { type: 'text_delta', text: `ok ${req.sessionId ?? 'fresh'}` };
        yield {
          type: 'done',
          usage: { inputTokens: 1_000 * callCount, outputTokens: 50, totalTokens: 1_000 * callCount + 50, cumulative: true },
        };
      },
    };

    const config: BrainstormConfig = {
      ...DEFAULT_CONFIG,
      agents: [
        {
          id: 'codex',
          name: 'Astra',
          avatar: '🦊',
          adapter: 'codex',
          aliases: ['@codex'],
          role: 'tester',
          enabled: true,
        },
      ],
    };

    const h = await startWebServer({
      cwd,
      config,
      port: 0,
      workspaceRegistryDir: regDir,
      adapters: new Map([['codex', adapter]]),
    });

    try {
      const initRes = await fetch(h.url + '/api/events?view=v1&compact=1');
      await initRes.body?.cancel();
      const state = await (await fetch(h.url + '/api/state', { headers: { 'X-Brainstorm-View': 'v1' } })).json();
      const headers = {
        'Content-Type': 'application/json',
        'X-Brainstorm-View': 'v1',
        'X-Brainstorm-Workspace': state.workspaceId,
        'X-Brainstorm-Session': state.sessionId,
        'X-Brainstorm-Epoch': String(state.epoch),
      };

      const r1 = await fetch(h.url + '/api/message', {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: '@codex bind first' }),
      });
      expect(r1.status).toBe(202);
      for (let i = 0; i < 40; i += 1) {
        const cur = await (await fetch(h.url + '/api/state', { headers })).json();
        if (!cur.isBusy && cur.nativeSessions?.codex?.bound) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      const resetRes = await fetch(h.url + '/api/agents/codex/reset-context', {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      expect(resetRes.status).toBe(200);
      const resetJson = await resetRes.json();
      expect(resetJson.state.nativeSessions).toEqual({});

      // Start slow turn and ensure reset-context returns 409 while busy
      await fetch(h.url + '/api/message', {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: '@codex stay busy' }),
      });
      await new Promise((r) => setTimeout(r, 40));
      const conflictRes = await fetch(h.url + '/api/agents/codex/reset-context', {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      expect(conflictRes.status).toBe(409);
      expect(() => {
        if (releaseSlow) releaseSlow();
      }).not.toThrow();
      // Ensure TaskNotAcceptedError symbol stays referenced & valid
      expect(TaskNotAcceptedError).toBeDefined();
    } finally {
      releaseSlow?.();
      await h.close();
    }
  });
});
