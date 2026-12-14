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
  BrainstormConfig,
  RoomEvent,
} from '../src/core/types.js';

class MockAdapter implements AgentAdapter {
  readonly receivedPrompts: Array<{
    agentId: string;
    prompt: string;
    sessionId?: string;
    permissionMode: string;
    allowEdit: boolean;
  }> = [];

  constructor(
    readonly kind: AdapterKind,
    private readonly responder: (req: AdapterInvokeRequest, callIndex: number) => string,
  ) {}

  private callCount = 0;

  async checkAvailable(): Promise<AdapterHealth> {
    return { ok: true, version: 'mock-1.0' };
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    this.callCount += 1;
    this.receivedPrompts.push({
      agentId: req.agent.id,
      prompt: req.prompt,
      sessionId: req.sessionId,
      permissionMode: req.permissionMode,
      allowEdit: req.allowEdit,
    });
    const text = this.responder(req, this.callCount);
    yield { type: 'session_init', sessionId: `${req.agent.id}-sess-1` };
    yield { type: 'text_delta', text };
    yield {
      type: 'done',
      finalText: text,
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      command: req.agent.adapter,
      args: ['--mock'],
      exitCode: 0,
    };
  }
}

function makeConfig(overrides?: Partial<BrainstormConfig>): BrainstormConfig {
  return {
    ...DEFAULT_CONFIG,
    maxAutoHops: 4,
    pingPongThreshold: 2,
    agents: DEFAULT_CONFIG.agents.map((a) => ({ ...a })),
    ...overrides,
  };
}

describe('BrainstormRoom end-to-end orchestration', () => {
  it('supports A2A pass-the-ball and injects ping-pong warning before halting at maxAutoHops', async () => {
    const claudeMock = new MockAdapter('claude', (_req, idx) =>
      idx === 1
        ? '我觉得应该用事件总线。\n@codex 你看工程风险大吗？'
        : '收到风险点，但我们还是得权衡。\n@codex 再确认一下',
    );
    const codexMock = new MockAdapter('codex', (_req, idx) =>
      idx === 1 ? '有并发竞态风险。\n@claude 怎么解？' : '好，核心分歧已明朗，交给人类拍板。',
    );
    const geminiMock = new MockAdapter('gemini', () => 'unused');

    const adapters = new Map<AdapterKind, AgentAdapter>([
      ['claude', claudeMock],
      ['codex', codexMock],
      ['gemini', geminiMock],
    ]);

    const room = new BrainstormRoom({ config: makeConfig(), adapters, cwd: process.cwd() });
    const events: RoomEvent[] = [];
    room.onEvent((e) => events.push(e));

    await room.sendUserMessage('@claude 聊聊轻量级多 agent 怎么设计');

    const speakers = room
      .getMessages()
      .filter((m) => m.role === 'agent')
      .map((m) => m.senderId);
    // Claude -> Codex -> Claude -> Codex (stops without @)
    expect(speakers).toEqual(['claude', 'codex', 'claude', 'codex']);
    expect(events.some((e) => e.type === 'ping_pong_warning')).toBe(true);
    // Second turn of Claude should resume native session and include Codex's reply in delta context
    expect(claudeMock.receivedPrompts[1]?.sessionId).toBe('claude-sess-1');
    expect(claudeMock.receivedPrompts[1]?.prompt).toContain('有并发竞态风险');
  });

  it('runs 3-phase roundtable with strict blind isolation in Phase 1', async () => {
    const claudeMock = new MockAdapter('claude', (_req, idx) =>
      idx === 1
        ? 'CLAUDE_BLIND_IDEA'
        : idx === 2
          ? 'CLAUDE_CROSS_CRITIQUE'
          : 'CLAUDE_FINAL_SYNTHESIS',
    );
    const codexMock = new MockAdapter('codex', (_req, idx) =>
      idx === 1 ? 'CODEX_BLIND_IDEA' : 'CODEX_CROSS_CRITIQUE',
    );
    const geminiMock = new MockAdapter('gemini', (_req, idx) =>
      idx === 1 ? 'GEMINI_BLIND_IDEA' : 'GEMINI_CROSS_CRITIQUE',
    );

    const adapters = new Map<AdapterKind, AgentAdapter>([
      ['claude', claudeMock],
      ['codex', codexMock],
      ['gemini', geminiMock],
    ]);

    const room = new BrainstormRoom({ config: makeConfig(), adapters, cwd: process.cwd() });
    await room.runRoundtable('选型：CLI 优先还是 Web 优先');

    // Phase 1 blind prompts must NOT contain sibling Phase 1 outputs
    expect(codexMock.receivedPrompts[0]?.prompt).not.toContain('CLAUDE_BLIND_IDEA');
    expect(geminiMock.receivedPrompts[0]?.prompt).not.toContain('CLAUDE_BLIND_IDEA');

    // Phase 2 cross-examination prompts MUST contain other agents' Phase 1 outputs
    expect(codexMock.receivedPrompts[1]?.prompt).toContain('CLAUDE_BLIND_IDEA');
    expect(codexMock.receivedPrompts[1]?.prompt).toContain('GEMINI_BLIND_IDEA');

    // Phase 3 synthesizer prompt receives Phase 2 critiques
    expect(claudeMock.receivedPrompts[2]?.prompt).toContain('CODEX_CROSS_CRITIQUE');

    const md = room.exportMarkdown();
    expect(md).toContain('CLAUDE_FINAL_SYNTHESIS');
  });

  it('runs parallel voting and persists/reloads session JSONL', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-test-'));
    try {
      const store = new SessionStore(tempDir);
      const adapters = new Map<AdapterKind, AgentAdapter>([
        ['claude', new MockAdapter('claude', () => '更简单 [VOTE:A]')],
        ['codex', new MockAdapter('codex', () => '同意 [VOTE:A]')],
        ['gemini', new MockAdapter('gemini', () => '喜欢B [VOTE:B]')],
      ]);

      const room = new BrainstormRoom({ config: makeConfig(), adapters, cwd: tempDir, store });
      const vote = await room.runVote('架构方案', ['A', 'B']);
      expect(vote?.tally['A']).toBe(2);
      expect(vote?.tally['B']).toBe(1);

      const reloaded = store.loadSession(room.sessionId);
      expect(reloaded).not.toBeNull();
      expect(reloaded?.messages.length).toBe(room.getMessages().length);
      expect(reloaded?.agentStates['claude']?.sessionId).toBe('claude-sess-1');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('resets native CLI session bindings and takes effect immediately when permissionMode changes', async () => {
    const claudeMock = new MockAdapter('claude', (_req, idx) => `第${idx}轮回复`);
    const adapters = new Map<AdapterKind, AgentAdapter>([['claude', claudeMock]]);
    const room = new BrainstormRoom({ config: makeConfig({ permissionMode: 'read-only', allowEdit: false }), adapters, cwd: process.cwd() });

    await room.sendUserMessage('@claude 第一轮只读讨论');
    expect(claudeMock.receivedPrompts[0]?.permissionMode).toBe('read-only');
    expect(claudeMock.receivedPrompts[0]?.allowEdit).toBe(false);
    expect(claudeMock.receivedPrompts[0]?.sessionId).toBeUndefined();

    // Switch to full auto without restarting the room
    const changed = room.setPermissionMode('full');
    expect(changed).toBe(true);

    await room.sendUserMessage('@claude 现在执行 git status 并修改代码');
    expect(claudeMock.receivedPrompts[1]?.permissionMode).toBe('full');
    expect(claudeMock.receivedPrompts[1]?.allowEdit).toBe(true);
    // Native sessionId must be cleared so CLI spawns with new write/shell flags
    expect(claudeMock.receivedPrompts[1]?.sessionId).toBeUndefined();
    // Room history & live permission hint are both present in the fresh prompt
    expect(claudeMock.receivedPrompts[1]?.prompt).toContain('第一轮只读讨论');
    expect(claudeMock.receivedPrompts[1]?.prompt).toContain('FULL AUTO');
  });

  it('supports Pinned Brief, Team Presets, Strict Roundtable, and records usage/diagnostics', async () => {
    const claudeMock = new MockAdapter('claude', (_req, idx) => `C${idx}`);
    const codexMock = new MockAdapter('codex', (_req, idx) => `X${idx}`);
    const adapters = new Map<AdapterKind, AgentAdapter>([
      ['claude', claudeMock],
      ['codex', codexMock],
    ]);

    const cfg = makeConfig();
    cfg.agents = cfg.agents.filter((a) => a.id === 'claude' || a.id === 'codex');
    const room = new BrainstormRoom({ config: cfg, adapters, cwd: process.cwd() });

    room.setPinnedBrief('硬约束：零外部数据库，单进程运行');
    expect(room.applyPreset('red-blue')).toBe(true);
    await room.runRoundtable('状态存储选型', { strict: true });

    expect(claudeMock.receivedPrompts[0]?.prompt).toContain('零外部数据库，单进程运行');
    expect(claudeMock.receivedPrompts[0]?.prompt).toContain('蓝方主建构师');
    expect(claudeMock.receivedPrompts[1]?.prompt).toContain('严格反虚假共识');

    const agentMsg = room.getMessages().find((m) => m.role === 'agent');
    expect(agentMsg?.meta?.usage).toMatchObject({ totalTokens: 150 });
    expect(agentMsg?.meta?.diagnostics).toMatchObject({ command: 'claude', exitCode: 0 });
  });

  it('aborts active wave and continues immediately on mid-flight steerUserMessage', async () => {
    let abortedObserved = false;
    const slowAdapter: AgentAdapter = {
      kind: 'claude',
      async checkAvailable() {
        return { ok: true };
      },
      async *invoke(req) {
        if (!req.prompt.includes('改做快速纠偏')) {
          await new Promise<void>((resolve) => {
            req.signal.addEventListener(
              'abort',
              () => {
                abortedObserved = true;
                resolve();
              },
              { once: true },
            );
          });
          return;
        }
        yield { type: 'text_delta', text: 'STEERED_REPLY' };
        yield { type: 'done', finalText: 'STEERED_REPLY' };
      },
    };

    const cfg = makeConfig();
    cfg.agents = cfg.agents.filter((a) => a.id === 'claude');
    const room = new BrainstormRoom({
      config: cfg,
      adapters: new Map([['claude', slowAdapter]]),
      cwd: process.cwd(),
    });

    const firstWave = room.sendUserMessage('@claude 慢速任务');
    await new Promise((r) => setTimeout(r, 20));
    expect(room.isBusy).toBe(true);

    await room.steerUserMessage('@claude 改做快速纠偏');
    await firstWave;

    expect(abortedObserved).toBe(true);
    expect(room.getMessages().some((m) => m.content === 'STEERED_REPLY')).toBe(true);
  });

  it('persists thinking & tool steps in meta.process without triggering false @mention pass-the-ball', async () => {
    let codexCalled = false;
    const claudeWithThinking: AgentAdapter = {
      kind: 'claude',
      async checkAvailable() {
        return { ok: true };
      },
      async *invoke() {
        yield { type: 'thinking_delta', text: '@codex 我心里先琢磨一下要不要叫队友，但最终自己回答', channel: 'reasoning' };
        yield { type: 'tool_use', toolName: 'Read', summary: 'src/core/room.ts' };
        yield { type: 'text_delta', text: '这是最终结论，不需要传球。' };
        yield { type: 'done', finalText: '这是最终结论，不需要传球。' };
      },
    };
    const codexAdapter: AgentAdapter = {
      kind: 'codex',
      async checkAvailable() {
        return { ok: true };
      },
      async *invoke() {
        codexCalled = true;
        yield { type: 'text_delta', text: 'should not run' };
        yield { type: 'done' };
      },
    };

    const room = new BrainstormRoom({
      config: makeConfig(),
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['claude', claudeWithThinking],
        ['codex', codexAdapter],
      ]),
      cwd: process.cwd(),
    });

    await room.sendUserMessage('@claude 给我一个独立结论');

    expect(codexCalled).toBe(false);
    const reply = room.getMessages().find((m) => m.senderId === 'claude');
    expect(reply?.content).toBe('这是最终结论，不需要传球。');
    expect(reply?.meta?.process).toMatchObject({
      thinking: '@codex 我心里先琢磨一下要不要叫队友，但最终自己回答',
      thinkingChannel: 'reasoning',
      steps: [{ kind: 'tool', name: 'Read', summary: 'src/core/room.ts' }],
    });
  });

  it('persists failed & canceled turn traces, excludes them from LLM context, and supports continuePendingTargets', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-recover-'));
    try {
      const store = new SessionStore(tempDir);
      let claudeCalls = 0;
      const receivedPrompts: string[] = [];

      const flakyClaude: AgentAdapter = {
        kind: 'claude',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke(req) {
          claudeCalls += 1;
          receivedPrompts.push(req.prompt);
          if (claudeCalls === 1) {
            yield { type: 'thinking_delta', text: '正在排查第一个子模块...', channel: 'reasoning' };
            yield { type: 'tool_use', toolName: 'Read', summary: 'src/core/room.ts' };
            yield { type: 'error', message: 'Upstream 502 Bad Gateway' };
            return;
          }
          yield { type: 'text_delta', text: 'CLAUDE_RECOVERED_REPLY' };
          yield { type: 'done', finalText: 'CLAUDE_RECOVERED_REPLY' };
        },
      };

      const steadyCodex = new MockAdapter('codex', () => 'CODEX_COMPLETED_REPLY');

      const cfg = makeConfig();
      cfg.agents = cfg.agents.filter((a) => a.id === 'claude' || a.id === 'codex');
      const room = new BrainstormRoom({
        config: cfg,
        adapters: new Map<AdapterKind, AgentAdapter>([
          ['claude', flakyClaude],
          ['codex', steadyCodex],
        ]),
        cwd: tempDir,
        store,
      });

      await room.sendUserMessage('@claude @codex 并行评价架构');

      // Claude failed after thinking + tool use; trace MUST be persisted to disk
      const reloaded = store.loadSession(room.sessionId);
      const claudeFailedMsg = reloaded?.messages.find((m) => m.senderId === 'claude');
      expect(claudeFailedMsg?.meta?.status).toBe('failed');
      expect(claudeFailedMsg?.meta?.error).toBe('Upstream 502 Bad Gateway');
      expect(claudeFailedMsg?.meta?.process).toMatchObject({
        thinking: '正在排查第一个子模块...',
        steps: [{ kind: 'tool', name: 'Read', summary: 'src/core/room.ts' }],
      });

      // Only Claude should be flagged as pending
      expect(room.getPendingTargets().map((a) => a.id)).toEqual(['claude']);

      // Continue pending targets -> only Claude runs, Codex is NOT called again
      await room.continuePendingTargets();
      expect(claudeCalls).toBe(2);
      expect(steadyCodex.receivedPrompts.length).toBe(1);
      // Prompt assembled for retry must NOT include the failed placeholder error card
      expect(receivedPrompts[1]).not.toContain('Upstream 502 Bad Gateway');
      expect(room.getMessages().some((m) => m.content === 'CLAUDE_RECOVERED_REPLY')).toBe(true);
      expect(room.getPendingTargets()).toEqual([]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
