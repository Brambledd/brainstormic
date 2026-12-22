import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { CheckpointManager } from '../src/core/checkpoint.js';
import { BrainstormRoom } from '../src/core/room.js';
import { SessionStore } from '../src/core/store.js';
import type {
  AdapterHealth,
  AdapterInvokeRequest,
  AdapterKind,
  AgentAdapter,
  AgentEvent,
  BrainstormConfig,
  PermissionMode,
} from '../src/core/types.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface TurnScript {
  readonly reply?: string;
  readonly fail?: string;
  /** Wait until the wave is aborted, then settle `settleDelayMs` later. */
  readonly hang?: boolean;
  readonly settleDelayMs?: number;
  readonly delayMs?: number;
}

interface Concurrency {
  active: number;
  max: number;
}

class ScriptedAdapter implements AgentAdapter {
  readonly prompts: string[] = [];
  readonly requests: AdapterInvokeRequest[] = [];
  private callIndex = 0;

  constructor(
    readonly kind: AdapterKind,
    private readonly script: (req: AdapterInvokeRequest, callIndex: number) => TurnScript,
    private readonly concurrency: Concurrency = { active: 0, max: 0 },
    readonly capabilities?: AgentAdapter['capabilities'],
  ) {}

  async checkAvailable(): Promise<AdapterHealth> {
    return { ok: true };
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    const idx = ++this.callIndex;
    const step = this.script(req, idx);
    this.prompts.push(req.prompt);
    this.requests.push(req);
    this.concurrency.active += 1;
    this.concurrency.max = Math.max(this.concurrency.max, this.concurrency.active);
    try {
      if (step.hang) {
        await new Promise<void>((resolve) => {
          req.signal.addEventListener('abort', () => setTimeout(resolve, step.settleDelayMs ?? 0), { once: true });
        });
      } else if (step.delayMs) {
        await sleep(step.delayMs);
      }
      if (req.signal.aborted) return;
      if (step.fail) {
        yield { type: 'error', message: step.fail };
        return;
      }
      yield { type: 'session_init', sessionId: `${req.agent.id}-sess-${idx}` };
      yield { type: 'text_delta', text: step.reply ?? 'ok' };
      yield { type: 'done', finalText: step.reply ?? 'ok' };
    } finally {
      this.concurrency.active -= 1;
    }
  }
}

function configWith(permissionMode: PermissionMode, ids: readonly string[]): BrainstormConfig {
  return {
    ...DEFAULT_CONFIG,
    permissionMode,
    allowEdit: permissionMode !== 'read-only',
    fallbackTarget: 'first',
    agents: DEFAULT_CONFIG.agents
      .filter((a) => ids.includes(a.id))
      .map((a) => ({ ...a, aliases: [...a.aliases] })),
  };
}

describe('BrainstormRoom execution reliability', () => {
  it('serializes back-to-back steers so neither is rejected or dropped', async () => {
    const claude = new ScriptedAdapter('claude', (_req, idx) =>
      idx === 1 ? { hang: true, settleDelayMs: 150 } : { reply: `回复#${idx}` },
    );
    const room = new BrainstormRoom({
      config: configWith('read-only', ['claude']),
      adapters: new Map<AdapterKind, AgentAdapter>([['claude', claude]]),
      cwd: process.cwd(),
    });

    const firstWave = room.sendUserMessage('首轮').catch(() => undefined);
    await sleep(20);
    const steer1 = room.steerUserMessage('纠偏一');
    const steer2 = room.steerUserMessage('纠偏二');

    await expect(Promise.all([steer1, steer2])).resolves.toEqual([undefined, undefined]);
    await firstWave;

    expect(room.getMessages().filter((m) => m.role === 'user').map((m) => m.content)).toEqual(['首轮', '纠偏一', '纠偏二']);
    expect(claude.prompts.some((p) => p.includes('纠偏二'))).toBe(true);
    expect(room.isBusy).toBe(false);
  });

  it('does not record a user message that the busy room rejects', async () => {
    const claude = new ScriptedAdapter('claude', () => ({ hang: true }));
    const room = new BrainstormRoom({
      config: configWith('read-only', ['claude']),
      adapters: new Map<AdapterKind, AgentAdapter>([['claude', claude]]),
      cwd: process.cwd(),
    });

    const wave = room.sendUserMessage('占用中');
    await sleep(20);

    await expect(room.sendUserMessage('孤儿消息')).rejects.toThrow(/active turn wave/);
    expect(room.getMessages().some((m) => m.content === '孤儿消息')).toBe(false);

    room.abortCurrentWave();
    await wave;
  });

  it('runs a member at most once per continue request, even when listed twice', async () => {
    const concurrency: Concurrency = { active: 0, max: 0 };
    const codex = new ScriptedAdapter('codex', (_, i) => i === 1 ? { fail: 'offline' } : { reply: 'ok', delayMs: 30 }, concurrency);
    const room = new BrainstormRoom({
      config: configWith('read-only', ['claude', 'codex']),
      adapters: new Map<AdapterKind, AgentAdapter>([['codex', codex]]),
      cwd: process.cwd(),
    });

    await room.sendUserMessage('@codex 请回复');
    await room.continuePendingTargets(['codex', 'codex']);

    expect(codex.prompts).toHaveLength(2);
    expect(concurrency.max).toBe(1);
  });

  it('flags a member as pending when their latest turn failed after an earlier success', async () => {
    const claude = new ScriptedAdapter('claude', (_req, idx) =>
      idx === 1 ? { reply: '初稿\n@codex 请评审' } : { fail: '上游 502' },
    );
    const codex = new ScriptedAdapter('codex', () => ({ reply: '评审意见\n@claude 请回应' }));
    const room = new BrainstormRoom({
      config: configWith('read-only', ['claude', 'codex']),
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['claude', claude],
        ['codex', codex],
      ]),
      cwd: process.cwd(),
    });

    await room.sendUserMessage('@claude 开始');

    expect(claude.prompts).toHaveLength(2);
    expect(room.getPendingTargets().map((a) => a.id)).toEqual(['claude']);
  });

  it.each(['edit', 'full'] as const)(
    'runs turns one at a time when the workspace is writable (%s)',
    async (permissionMode) => {
      const concurrency: Concurrency = { active: 0, max: 0 };
      const startOrder: string[] = [];
      const adapters = new Map<AdapterKind, AgentAdapter>();
      for (const id of ['claude', 'codex', 'gemini'] as const) {
        adapters.set(
          id,
          new ScriptedAdapter(
            id,
            (req) => {
              startOrder.push(req.agent.id);
              return { reply: 'ok', delayMs: 25 };
            },
            concurrency,
          ),
        );
      }
      const room = new BrainstormRoom({
        config: configWith(permissionMode, ['claude', 'codex', 'gemini']),
        adapters,
        cwd: process.cwd(),
      });

      await room.sendUserMessage('@all 请评审');

      expect(startOrder).toEqual(['claude', 'codex', 'gemini']);
      expect(concurrency.max).toBe(1);
    },
  );

  it('keeps running read-only turns in parallel', async () => {
    const concurrency: Concurrency = { active: 0, max: 0 };
    const adapters = new Map<AdapterKind, AgentAdapter>();
    for (const id of ['claude', 'codex', 'gemini'] as const) {
      adapters.set(id, new ScriptedAdapter(id, () => ({ reply: 'ok', delayMs: 25 }), concurrency));
    }
    const room = new BrainstormRoom({
      config: configWith('read-only', ['claude', 'codex', 'gemini']),
      adapters,
      cwd: process.cwd(),
    });

    await room.sendUserMessage('@all 请评审');

    expect(concurrency.max).toBe(3);
  });

  it('does not invoke an adapter after abort during baseline capture', async () => {
    const adapter = new ScriptedAdapter('claude', () => ({ reply: 'unexpected' }));
    const room = new BrainstormRoom({ config: configWith('full', ['claude']),
      adapters: new Map([['claude', adapter]]), cwd: process.cwd() });
    const scan = vi.spyOn(CheckpointManager.prototype, 'scanWorkspaceAsync').mockImplementationOnce(async () => {
      room.abortCurrentWave();
      return { entries: new Map(), skipped: [] };
    });
    try {
      await room.sendUserMessage('@claude 开始');
      expect(scan).toHaveBeenCalledOnce();
      expect(adapter.requests).toHaveLength(0);
      expect(room.isBusy).toBe(false);
    } finally {
      scan.mockRestore();
    }
  });

  it('skips the queued members when a serialized wave is aborted', async () => {
    const started: string[] = [];
    const adapters = new Map<AdapterKind, AgentAdapter>();
    for (const id of ['claude', 'codex', 'gemini'] as const) {
      adapters.set(
        id,
        new ScriptedAdapter(id, (req) => {
          started.push(req.agent.id);
          return { hang: true };
        }),
      );
    }
    const room = new BrainstormRoom({
      config: configWith('full', ['claude', 'codex', 'gemini']),
      adapters,
      cwd: process.cwd(),
    });

    const wave = room.sendUserMessage('@all 开始');
    await expect.poll(() => started.length).toBe(1);
    room.abortCurrentWave();
    await wave;

    expect(started).toEqual(['claude']);
  });

  it('runs roundtable phases in read-only parallel under writable mode while keeping phase 1 blind and preserving primary session', async () => {
    const concurrency: Concurrency = { active: 0, max: 0 };
    const ideas: Record<string, string> = { claude: 'CLAUDE_IDEA', codex: 'CODEX_IDEA', gemini: 'GEMINI_IDEA' };
    const adapters = new Map<AdapterKind, AgentAdapter>();
    for (const id of ['claude', 'codex', 'gemini'] as const) {
      adapters.set(
        id,
        new ScriptedAdapter(
          id,
          (req) => ({
            reply:
              req.prompt.includes('主写会话初始化') && !req.prompt.includes('圆桌脑暴')
                ? 'PRIMARY_INIT'
                : (ideas[req.agent.id] ?? 'ok'),
            delayMs: 25,
          }),
          concurrency,
        ),
      );
    }
    const claude = adapters.get('claude') as ScriptedAdapter;
    const codex = adapters.get('codex') as ScriptedAdapter;
    const gemini = adapters.get('gemini') as ScriptedAdapter;
    const room = new BrainstormRoom({
      config: configWith('full', ['claude', 'codex', 'gemini']),
      adapters,
      cwd: process.cwd(),
    });

    // Establish primary writable session for claude before roundtable
    await room.sendUserMessage('@claude 主写会话初始化');
    expect(claude.requests[0]).toMatchObject({ permissionMode: 'full', allowEdit: true, sessionId: undefined });
    concurrency.max = 0;

    await room.runRoundtable('议题');

    // All 3 participants ran concurrently in Phase 1 and Phase 2
    expect(concurrency.max).toBe(3);
    // Every roundtable turn (blind, cross, synthesis) runs in read-only observer mode
    expect(claude.requests.slice(1).every((r) => r.permissionMode === 'read-only' && !r.allowEdit)).toBe(true);
    expect(codex.requests.every((r) => r.permissionMode === 'read-only' && !r.allowEdit)).toBe(true);
    expect(gemini.requests.every((r) => r.permissionMode === 'read-only' && !r.allowEdit)).toBe(true);
    // Roundtable Phase 1 did not consume or overwrite claude's primary session
    expect(claude.requests[1]?.sessionId).toBeUndefined();
    expect(claude.requests[2]?.sessionId).toBe('claude-sess-2');
    // Phase 1 stayed blind while parallel, and Phase 2 saw Phase 1 outputs
    expect(codex.prompts[0]).not.toContain('CLAUDE_IDEA');
    expect(codex.prompts[1]).toContain('CLAUDE_IDEA');

    // Subsequent writable turn still resumes claude's original primary session
    await room.sendUserMessage('@claude 回到主写会话');
    expect(claude.requests.at(-1)).toMatchObject({ permissionMode: 'full', allowEdit: true, sessionId: 'claude-sess-1' });
  });

  it('excludes unsupported members from read-only protocols and discloses absence', async () => {
    const concurrency: Concurrency = { active: 0, max: 0 };
    const ideas: Record<string, string> = { claude: 'CLAUDE_IDEA', codex: 'CODEX_IDEA', gemini: 'GEMINI_IDEA' };
    const adapters = new Map<AdapterKind, AgentAdapter>();
    for (const id of ['claude', 'codex', 'gemini'] as const) {
      adapters.set(
        id,
        new ScriptedAdapter(
          id,
          (req) => ({ reply: ideas[req.agent.id] ?? 'ok', delayMs: 10 }),
          concurrency,
          { supportsReadOnly: id !== 'gemini' },
        ),
      );
    }
    const codex = adapters.get('codex') as ScriptedAdapter;
    const room = new BrainstormRoom({
      config: configWith('edit', ['claude', 'codex', 'gemini']),
      adapters,
      cwd: process.cwd(),
    });

    await room.runRoundtable('议题');

    expect((adapters.get('gemini') as ScriptedAdapter).requests).toHaveLength(0);
    expect(room.getMessages().some(m => m.content.includes('不支持只读'))).toBe(true);
    expect((await room.runVote('test', ['a','b']))?.failedVoters?.[0]?.agentId).toBe('gemini');
    expect((adapters.get('gemini') as ScriptedAdapter).requests).toHaveLength(0);
    expect(codex.prompts[0]).not.toContain('CLAUDE_IDEA');
    expect(codex.prompts[1]).toContain('CLAUDE_IDEA');
  });

  it('runs vote in read-only parallel under writable mode', async () => {
    const concurrency: Concurrency = { active: 0, max: 0 };
    const adapters = new Map<AdapterKind, AgentAdapter>();
    for (const id of ['claude', 'codex', 'gemini'] as const) {
      adapters.set(id, new ScriptedAdapter(id, () => ({ reply: '赞成 [VOTE:A]', delayMs: 25 }), concurrency));
    }
    const room = new BrainstormRoom({
      config: configWith('full', ['claude', 'codex', 'gemini']),
      adapters,
      cwd: process.cwd(),
    });

    const vote = await room.runVote('并行投票测试', ['A', 'B']);

    expect(vote?.tally['A']).toBe(3);
    expect(concurrency.max).toBe(3);
    for (const adapter of adapters.values()) {
      const scripted = adapter as ScriptedAdapter;
      expect(scripted.requests[0]).toMatchObject({ permissionMode: 'read-only', allowEdit: false });
    }
  });

  it('roundtable phase 2 keeps its fixed schedule even when a reply starts with @', async () => {
    const claude = new ScriptedAdapter('claude', (_req, idx) =>
      idx === 1 ? 'CLAUDE_IDEA' : '@codex 阶段2 行首点名也不该触发传球',
    );
    const codex = new ScriptedAdapter('codex', () => 'CODEX_REPLY');
    const events: string[] = [];
    const room = new BrainstormRoom({
      config: configWith('read-only', ['claude', 'codex']),
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['claude', claude],
        ['codex', codex],
      ]),
      cwd: process.cwd(),
    });
    room.onEvent((e) => events.push(e.type));

    await room.runRoundtable('议题');

    expect(events).not.toContain('pass_ball');
    // claude: blind + cross + synthesis; codex: blind + cross
    expect(claude.prompts).toHaveLength(3);
    expect(codex.prompts).toHaveLength(2);
  });

  it('a roundtable or vote rejected by the busy room leaves no topic message behind', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-orphan-'));
    try {
      const store = new SessionStore(tempDir);
      const claude = new ScriptedAdapter('claude', () => ({ hang: true }));
      const codex = new ScriptedAdapter('codex', () => ({ reply: 'ok' }));
      const room = new BrainstormRoom({
        config: configWith('read-only', ['claude', 'codex']),
        adapters: new Map<AdapterKind, AgentAdapter>([
          ['claude', claude],
          ['codex', codex],
        ]),
        cwd: tempDir,
        store,
      });

      const wave = room.sendUserMessage('@claude 占用中');
      await sleep(20);
      const messagesBefore = room.getMessages().length;
      const pendingBefore = room.getPendingTargets().map((a) => a.id);

      await expect(room.runRoundtable('被拒绝的议题')).rejects.toThrow(/active turn wave/);
      await expect(room.runVote('被拒绝的问题', ['A', 'B'])).rejects.toThrow(/active turn wave/);

      expect(room.getMessages().length).toBe(messagesBefore);
      expect(room.getMessages().map((m) => m.phase)).not.toContain('roundtable:topic');
      expect(room.getMessages().map((m) => m.phase)).not.toContain('vote:call');
      expect(room.getPendingTargets().map((a) => a.id)).toEqual(pendingBefore);
      // …on disk as well as in memory
      expect(store.loadSession(room.sessionId)?.messages).toHaveLength(messagesBefore);

      room.abortCurrentWave();
      await wave;
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('a message the busy room rejects does not reset the ping-pong streak', async () => {
    let release: (() => void) | null = null;
    let codexCalls = 0;
    const claude = new ScriptedAdapter('claude', (_req, idx) =>
      idx === 1 ? { reply: '@codex 请接' } : idx === 2 ? { reply: '@codex 再接一次' } : { reply: '收束' },
    );
    const codex: AgentAdapter = {
      kind: 'codex',
      async checkAvailable() {
        return { ok: true };
      },
      async *invoke() {
        codexCalls += 1;
        if (codexCalls === 2) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        yield { type: 'text_delta', text: '@claude 请回' };
        yield { type: 'done' };
      },
    };
    const room = new BrainstormRoom({
      config: configWith('read-only', ['claude', 'codex']),
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['claude', claude],
        ['codex', codex],
      ]),
      cwd: process.cwd(),
    });
    const warnings: number[] = [];
    room.onEvent((e) => {
      if (e.type === 'ping_pong_warning') warnings.push(e.warning.streak);
    });

    // claude → codex → claude → codex → claude: the pair's streak keeps growing across the rejected message
    const wave = room.sendUserMessage('@claude 开始');
    for (let i = 0; i < 300 && !release; i += 1) await sleep(5);
    expect(release).not.toBeNull(); // codex's second turn is running

    await expect(room.sendUserMessage('被拒绝的消息')).rejects.toThrow(/active turn wave/);
    release!();
    await wave;

    // Had the rejected message reset the tracker, the last pass would have been a fresh streak of 1
    expect(warnings).toEqual([2, 3, 4]);
  });

  it('a close attempt cancels the steers queued before it — even when the close times out', async () => {
    const claude = new ScriptedAdapter('claude', (_req, idx) => ({ reply: `回复#${idx}`, delayMs: idx === 1 ? 110 : 0 }));
    const room = new BrainstormRoom({
      config: configWith('read-only', ['claude']),
      adapters: new Map<AdapterKind, AgentAdapter>([['claude', claude]]),
      cwd: process.cwd(),
    });

    const firstWave = room.sendUserMessage('A');
    await sleep(10);
    const queuedSteer = room.steerUserMessage('B'); // aborts A, then waits for it to settle
    await sleep(10);

    await expect(room.close(20)).rejects.toThrow(/未能停止/); // A outlives the close timeout
    await expect(queuedSteer).rejects.toThrow(/取消/); // …so B is stale, not pending
    await firstWave;

    expect(claude.prompts).toHaveLength(1);
    expect(room.getMessages().filter((m) => m.role === 'user').map((m) => m.content)).toEqual(['A']);

    // The room is still the current one, so a freshly sent message works as usual
    await room.sendUserMessage('C');
    expect(claude.prompts).toHaveLength(2);
  });

  it('a sealed room starts nothing new: not waves, not queued steers', async () => {
    const claude = new ScriptedAdapter('claude', (_req, idx) =>
      idx === 1 ? { hang: true, settleDelayMs: 120 } : { reply: `回复#${idx}` },
    );
    const codex = new ScriptedAdapter('codex', () => ({ reply: 'ok' }));
    const room = new BrainstormRoom({
      config: configWith('read-only', ['claude', 'codex']),
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['claude', claude],
        ['codex', codex],
      ]),
      cwd: process.cwd(),
    });

    const firstWave = room.sendUserMessage('A').catch(() => undefined);
    await sleep(20);
    const queuedSteer = room.steerUserMessage('B'); // aborts A, then waits for it to settle
    await sleep(20);

    const closed = room.close(2000);
    await expect(queuedSteer).rejects.toThrow(/关闭/);
    await expect(room.steerUserMessage('关闭期间的新纠偏')).rejects.toThrow(/关闭/);
    await expect(room.sendUserMessage('关闭期间的新消息')).rejects.toThrow(/关闭/);
    await expect(room.runRoundtable('议题')).rejects.toThrow(/关闭/);
    await expect(room.runVote('问题', ['A', 'B'])).rejects.toThrow(/关闭/);
    await expect(room.summarize()).rejects.toThrow(/关闭/);
    await expect(room.continuePendingTargets(['claude'])).rejects.toThrow(/关闭/);
    await closed;
    await firstWave;

    expect(claude.prompts).toHaveLength(1);
    expect(room.getMessages().filter((m) => m.role === 'user').map((m) => m.content)).toEqual(['A']);
    expect(codex.prompts).toHaveLength(0);
    expect(room.isBusy).toBe(false);

    // …and a closed room stays closed
    await expect(room.sendUserMessage('关闭之后')).rejects.toThrow(/关闭/);
  });

  it('close() fails explicitly when a turn refuses to stop, and the room stays usable until it does', async () => {
    let release: (() => void) | null = null;
    let calls = 0;
    const stubborn: AgentAdapter = {
      kind: 'claude',
      async checkAvailable() {
        return { ok: true };
      },
      async *invoke(req) {
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          if (req.signal.aborted) return;
        }
        yield { type: 'text_delta', text: 'STUBBORN_REPLY' };
        yield { type: 'done', finalText: 'STUBBORN_REPLY' };
      },
    };
    const room = new BrainstormRoom({
      config: configWith('read-only', ['claude']),
      adapters: new Map<AdapterKind, AgentAdapter>([['claude', stubborn]]),
      cwd: process.cwd(),
    });

    const wave = room.sendUserMessage('卡住的回合');
    await sleep(20);

    await expect(room.close(30)).rejects.toThrow(/未能停止|未停止/);
    expect(room.isBusy).toBe(true);

    release!();
    await wave;
    // The switch was abandoned, so this is still the current room and must keep working
    await room.sendUserMessage('失败后继续使用');
    expect(room.getMessages().some((m) => m.content === 'STUBBORN_REPLY')).toBe(true);

    await expect(room.close(30)).resolves.toBeUndefined();
    expect(room.isBusy).toBe(false);
    await expect(room.sendUserMessage('关闭之后')).rejects.toThrow(/关闭/);
  });
});

describe('live admission', () => {
  function pair(mode: PermissionMode) {
    const a = new ScriptedAdapter('claude', () => ({ delayMs: 45, reply: 'FIRST_RESULT' }));
    const b = new ScriptedAdapter('codex', () => ({ reply: 'SECOND_RESULT' }));
    const room = new BrainstormRoom({ cwd: process.cwd(), config: { ...configWith(mode, ['claude','codex']), fallbackTarget: 'last-responder' },
      adapters: new Map([['claude', a], ['codex', b]]) });
    return { room, a, b };
  }
  it('shares previous results and intervening constraints when serialized', async () => {
    const {room,b} = pair('full');
    const run = room.sendUserMessage('@claude @codex task');
    await room.dispatchUserMessage('@codex NODE18_REQUIRED');
    await run;
    expect(b.prompts.at(-1)).toContain('FIRST_RESULT');
    expect(b.prompts.at(-1)).toContain('NODE18_REQUIRED');
  });
  it('uses completion order for fallback', async () => {
    const {room,a} = pair('read-only');
    await room.sendUserMessage('@claude @codex task');
    await room.sendUserMessage('next');
    expect(a.requests).toHaveLength(2);
  });
  it('refuses steer before abort and prevents protocol retry', async () => {
    const {room,a} = pair('full');
    const vote = room.runVote('topic',['one','two']);
    await expect(room.dispatchUserMessage('@claude override',{mode:'steer'})).rejects.toThrow();
    await vote;
    expect(a.requests[0]?.signal.aborted).toBe(false);
    await expect(room.continuePendingTargets(['claude'])).rejects.toThrow();
  });
});

it('blocks stale card retries and unsupported protocol rosters before recording a topic', async () => {
  const a = new ScriptedAdapter('claude', (_, i) => i === 1 ? { fail: 'first' } : { reply: 'ok' },
    undefined, { supportsReadOnly: false });
  const room = new BrainstormRoom({cwd:process.cwd(), config:configWith('full',['claude']), adapters:new Map([['claude',a]])});
  await expect(room.runRoundtable('topic')).rejects.toThrow(/只读/);
  await expect(room.runVote('topic',['a','b'])).rejects.toThrow(/只读/);
  expect(room.getMessages()).toHaveLength(0);
  await room.sendUserMessage('first');
  const old = room.getMessages().at(-1)!;
  await room.sendUserMessage('next');
  expect(() => room.validateContinue(['claude'], undefined, old.id)).toThrow();
  await expect(room.continuePendingTargets(['claude'])).rejects.toThrow();
  expect(a.requests).toHaveLength(2);
});

describe('blind phase boundaries', () => {
  function setup() {
    const a = new ScriptedAdapter('claude', () => ({ reply: 'first' }));
    const b = new ScriptedAdapter('codex', (_, n) => n === 1 ? { delayMs: 100 } : {});
    const c = new ScriptedAdapter('gemini', () => ({}), undefined, { supportsReadOnly: false });
    const config = configWith('full', ['claude', 'codex', 'gemini']);
    config.agents.forEach(agent => agent.enabled = true);
    const room = new BrainstormRoom({cwd:process.cwd(), config, adapters:new Map([a,b,c].map(x=>[x.kind,x]))});
    return {room,a,b,c};
  }
  it('binds a quoted note to one live turn and rejects stale or retargeted drafts atomically', async () => {
    const { room } = setup();
    const running = room.sendUserMessage('@codex task');
    await sleep(20);
    const expectedTurnId = room.getActiveTurns().find(t => t.agentId === 'codex')!.turnId;
    const opts = { expectedAgentId: 'codex', expectedTurnId, quote: { excerpt: '@all quoted text' } };
    const count = room.getMessages().length;
    expect(() => room.acceptUserMessage('@codex note', { ...opts, expectedTurnId: 'old' })).toThrow(/状态/);
    expect(() => room.acceptUserMessage('@claude note', opts)).toThrow(/成员/);
    expect(() => room.acceptUserMessage('@codex note', { ...opts, mode: 'steer' })).toThrow();
    expect(room.getMessages()).toHaveLength(count);
    const note = room.acceptUserMessage('@codex note', opts);
    expect(note.inboxTargets).toEqual(['codex']);
    await note.completion;
    await running;
    expect(() => room.acceptUserMessage('@codex late', opts)).toThrow(/状态/);
  });
  it('blocks strict asides and quotes before admission and discloses direct human notes', async () => {
    const {room,a} = setup();
    const rt = room.runRoundtable('topic',{strict:true});
    await sleep(20);
    try {
      expect(() => room.acceptUserMessage('@claude report')).toThrow(/严格/);
      expect(() => room.acceptUserMessage('@codex read', {quote:{excerpt:'first'}})).toThrow(/严格/);
      await room.dispatchUserMessage('@codex note');
    } finally { await rt; }
    expect(a.prompts.join('')).not.toContain('report');
    expect(room.getMessages().some(m => m.role === 'system' && m.content.includes('介入'))).toBe(true);
  });
  it('rejects incapable asides before mutation and persists the aside slot', async () => {
    const {room,c} = setup();
    const rt = room.runRoundtable('topic');
    await sleep(20);
    try {
      expect(() => room.acceptUserMessage('@gemini unsafe')).toThrow(/只读/);
      await room.dispatchUserMessage('@claude side');
    } finally { await rt; }
    expect(c.requests).toHaveLength(0);
    expect(room.getMessages().find(m => m.phase === 'roundtable:aside' && m.role === 'agent')?.meta?.sessionSlot).toBe('aside');
  });
  it('rejects invalid round counts before recording a topic', async () => {
    const {room} = setup();
    for (const crossRounds of [NaN, 1.5, 0, 3]) await expect(room.runRoundtable('x',{crossRounds})).rejects.toThrow();
    expect(room.getMessages()).toHaveLength(0);
  });
});

it('separates truncated tails, keeps sequence numbers and releases leases after journal errors', async () => {
  const cwd = mkdtempSync(join(tmpdir(),'bs-fault-'));
  try {
    const store = new SessionStore(cwd);
    const a = new ScriptedAdapter('claude', () => ({}));
    const room = new BrainstormRoom({cwd,store,config:configWith('full',['claude']),adapters:new Map([['claude',a]])});
    const append = store.appendMessage.bind(store);
    store.appendMessage = () => { throw Error('disk full'); };
    await expect(room.sendUserMessage('first')).rejects.toThrow('disk full');
    expect(room.getMessages()).toHaveLength(0);
    store.appendMessage = append;
    appendFileSync(store.getSessionPath(room.sessionId), '{"type":');
    const turn = store.appendTurn.bind(store);
    store.appendTurn = (id,t) => {
      if (t.status !== 'running') throw Error('terminal write');
      turn(id,t);
    };
    await expect(room.sendUserMessage('second')).rejects.toThrow('terminal write');
    expect(room.getBusyAgentIds()).toEqual([]);
    store.appendTurn = turn;
    await room.sendUserMessage('third');
    expect(store.loadSession(room.sessionId)?.messages.map(m=>m.seq)).toEqual([1,2,3,4]);
    expect(store.listSessions()[0]?.messageCount).toBe(4);
  } finally { rmSync(cwd,{recursive:true,force:true}); }
});

it.each(['@claude @codex', '@codex @claude'])('merges a relay with pending inbox in either order %s', async mentions => {
  const a = new ScriptedAdapter('claude', () => ({reply:'@codex review',delayMs:30}));
  const b = new ScriptedAdapter('codex', (_, i) => i === 1 ? {delayMs:50} : {});
  const room = new BrainstormRoom({cwd:process.cwd(),config:configWith('read-only',['claude','codex']),
    adapters:new Map([['claude',a],['codex',b]])});
  const running = room.sendUserMessage(mentions + ' start');
  await room.dispatchUserMessage('@codex UNIQUE_NOTE');
  await running;
  expect(b.requests).toHaveLength(2);
  expect(b.prompts[1]).toContain('尚未读取的补充消息');
  expect(b.prompts[1]).toContain('UNIQUE_NOTE');
});

it('takes more lines while the terminal is waiting for a model and drains output on EOF', async () => {
  const {execFile} = await import('node:child_process');
  const code = [
    "import {startRepl} from './src/cli/repl.ts';",
    "import {BrainstormRoom} from './src/core/room.ts';",
    "import {DEFAULT_CONFIG} from './src/core/config.ts';",
    "const adapter = {async *invoke(req) { await new Promise(done=>setTimeout(done,80)); yield {type:'text_delta', text:'REPLY_'+req.agent.id}; }};",
    "const room = new BrainstormRoom({cwd:process.cwd(),config:DEFAULT_CONFIG,adapters:new Map([['claude',adapter],['codex',adapter]])});",
    "await startRepl(room,process.cwd());",
    "console.log('FINAL_COUNT',room.getMessages().filter(m=>m.role==='agent').length);",
  ].join('\n');
  const out = await new Promise<string>((resolve,reject) => {
    const child = execFile(process.execPath,['--import','tsx','--input-type=module','-e',code],
      {windowsHide:true,timeout:8000},(err,stdout)=>err?reject(err):resolve(stdout));
    child.stdin!.end('@claude start\n/urgent @claude note\n@codex concurrent\n');
  });
  expect(out).toContain('纸条已排队');
  expect(out).toContain('REPLY_codex');
  expect(out).toContain('FINAL_COUNT 3');
},10000);
