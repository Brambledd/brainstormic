import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AnthropicApiAdapter } from '../src/adapters/anthropic-api.js';
import { CustomCliAdapter } from '../src/adapters/custom-cli.js';
import { ClaudeAdapter } from '../src/adapters/claude.js';
import { OpenAiApiAdapter } from '../src/adapters/openai-api.js';
import { spawnNdjsonCli } from '../src/adapters/process.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { PassLoopTracker } from '../src/core/guards.js';
import { BrainstormRoom } from '../src/core/room.js';
import { SessionStore } from '../src/core/store.js';
import type {
  AdapterHealth,
  AdapterInvokeRequest,
  AdapterKind,
  AgentAdapter,
  AgentConfig,
  AgentEvent,
  BrainstormConfig,
  Message,
  RoomEvent,
  TokenUsage,
} from '../src/core/types.js';
import { startWebServer } from '../src/web/server.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const tempDirs: string[] = [];
const servers: Server[] = [];

function newTempDir(prefix = 'brainstormic-p2c-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const srv of servers.splice(0)) {
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeAgents(ids: readonly string[]): AgentConfig[] {
  return DEFAULT_CONFIG.agents
    .filter((a) => ids.includes(a.id))
    .map((a) => ({ ...a, enabled: true, aliases: [...a.aliases] }));
}

interface MockTurnPlan {
  readonly reply?: string;
  readonly delayMs?: number;
  readonly hang?: boolean;
  readonly usage?: TokenUsage;
}

class BudgetScriptAdapter implements AgentAdapter {
  readonly prompts: string[] = [];
  private idx = 0;

  constructor(
    readonly kind: AdapterKind,
    private readonly plan: (req: AdapterInvokeRequest, callIndex: number) => MockTurnPlan,
  ) {}

  async checkAvailable(): Promise<AdapterHealth> {
    return { ok: true };
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    const step = this.plan(req, ++this.idx);
    this.prompts.push(req.prompt);
    if (step.hang) {
      await new Promise<void>((resolve) => {
        if (req.signal.aborted) return resolve();
        req.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return;
    }
    if (step.delayMs) {
      await sleep(step.delayMs);
      if (req.signal.aborted) return;
    }
    const text = step.reply ?? 'ok';
    yield { type: 'text_delta', text };
    yield { type: 'done', finalText: text, usage: step.usage, exitCode: 0 };
  }
}

async function startStreamServer(
  handler: (res: ServerResponse) => void,
): Promise<string> {
  const srv = createServer((req, res) => {
    req.resume();
    req.on('end', () => handler(res));
  });
  servers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as AddressInfo).port;
  return `http://127.0.0.1:${port}`;
}

async function collectEvents(
  adapter: AgentAdapter,
  agent: Partial<AgentConfig>,
  timeoutMs: number,
  signal = new AbortController().signal,
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const ev of adapter.invoke({
    agent: agent as AgentConfig,
    prompt: 'hello',
    cwd: process.cwd(),
    permissionMode: 'read-only',
    allowEdit: false,
    timeoutMs,
    signal,
  })) {
    events.push(ev);
  }
  return events;
}

describe('Phase 2C-1: SessionStore incremental index cache', () => {
  it('caches session summaries across reloads and incrementally indexes only appended bytes', async () => {
    const cwd = newTempDir();
    const store1 = new SessionStore(cwd);

    store1.createSession({ id: 'sess-1', createdAt: 1000, updatedAt: 1000, cwd });
    const msg1: Message = {
      id: 'm1',
      seq: 1,
      role: 'user',
      senderId: 'user',
      senderName: 'You',
      content: '@claude 你好',
      timestamp: 1100,
    };
    const msg2: Message = {
      id: 'm2',
      seq: 2,
      role: 'agent',
      senderId: 'claude',
      senderName: 'Claude',
      content: '你好，请讲议题',
      timestamp: 1200,
    };
    store1.appendMessage('sess-1', msg1);
    store1.appendMessage('sess-1', msg2);

    const list1 = store1.listSessions();
    expect(list1).toHaveLength(1);
    expect(list1[0]).toMatchObject({
      id: 'sess-1',
      messageCount: 2,
      participants: ['claude'],
      updatedAt: 1200,
    });
    expect(store1.getIndexStats().fullReads).toBe(1);
    expect(store1.getIndexStats().cacheHits).toBe(0);

    // Warm hit in the same store
    const list2 = store1.listSessions();
    expect(list2).toEqual(list1);
    expect(store1.getIndexStats().cacheHits).toBe(1);
    expect(store1.getIndexStats().fullReads).toBe(1);

    // Persisted index survives a brand-new SessionStore instance (server restart)
    const store2 = new SessionStore(cwd);
    const list3 = store2.listSessions();
    expect(list3).toEqual(list1);
    expect(store2.getIndexStats().cacheHits).toBe(1);
    expect(store2.getIndexStats().fullReads).toBe(0);

    // Append substantive user + agent messages -> incremental read only, title upgrades cleanly
    const msg3: Message = {
      id: 'm3',
      seq: 3,
      role: 'user',
      senderId: 'user',
      senderName: 'You',
      content: '@codex 请评审增量索引缓存的设计边界',
      timestamp: 2000,
    };
    const msg4: Message = {
      id: 'm4',
      seq: 4,
      role: 'agent',
      senderId: 'codex',
      senderName: 'Codex',
      content: '边界清晰，建议加截断回退测试。',
      timestamp: 2100,
    };
    store2.appendMessage('sess-1', msg3);
    store2.appendMessage('sess-1', msg4);

    const list4 = store2.listSessions();
    expect(store2.getIndexStats().incrementalReads).toBe(1);
    expect(store2.getIndexStats().fullReads).toBe(0);
    expect(list4[0]).toMatchObject({
      id: 'sess-1',
      displayTitle: '请评审增量索引缓存的设计边界',
      preview: 'Codex: 边界清晰，建议加截断回退测试。',
      messageCount: 4,
      participants: ['claude', 'codex'],
      updatedAt: 2100,
    });

    // Incomplete trailing line written mid-crash is ignored until flushed, then picked up incrementally
    const filePath = store2.getSessionPath('sess-1');
    appendFileSync(filePath, '{"type":"message","message":{"id":"m5"', 'utf-8');
    const listPartial = store2.listSessions();
    expect(listPartial[0]?.messageCount).toBe(4);

    appendFileSync(
      filePath,
      ',"seq":5,"role":"user","senderId":"user","senderName":"You","content":"补全尾行","timestamp":2500}}\n',
      'utf-8',
    );
    const listCompleted = store2.listSessions();
    expect(listCompleted[0]?.messageCount).toBe(5);
    expect(listCompleted[0]?.preview).toBe('You: 补全尾行');
    expect(listCompleted[0]?.updatedAt).toBe(2500);

    // File rewrite/truncation falls back to full re-index
    writeFileSync(
      filePath,
      `${JSON.stringify({ type: 'meta', meta: { id: 'sess-1', createdAt: 1000, updatedAt: 1000, cwd } })}\n`,
      'utf-8',
    );
    const listTruncated = store2.listSessions();
    expect(listTruncated[0]?.messageCount).toBe(0);
    expect(listTruncated[0]?.participants).toEqual([]);
    expect(store2.getIndexStats().fullReads).toBe(1);

    // Equal-length rewrite (same byte size, newer mtime) must force full rebuild instead of stale cache
    writeFileSync(
      filePath,
      [
        JSON.stringify({ type: 'meta', meta: { id: 'sess-1', createdAt: 1000, updatedAt: 1000, cwd } }),
        JSON.stringify({
          type: 'message',
          message: { id: 'm10', seq: 1, role: 'user', senderId: 'user', senderName: 'You', content: 'apple', timestamp: 3000 },
        }),
      ].join('\n') + '\n',
      'utf-8',
    );
    const listApple = store2.listSessions();
    expect(listApple[0]?.displayTitle).toBe('apple');

    const beforeRewriteReads = store2.getIndexStats().fullReads;
    await sleep(25);
    writeFileSync(
      filePath,
      [
        JSON.stringify({ type: 'meta', meta: { id: 'sess-1', createdAt: 1000, updatedAt: 1000, cwd } }),
        JSON.stringify({
          type: 'message',
          message: { id: 'm10', seq: 1, role: 'user', senderId: 'user', senderName: 'You', content: 'peach', timestamp: 3000 },
        }),
      ].join('\n') + '\n',
      'utf-8',
    );
    const listPeach = store2.listSessions();
    expect(listPeach[0]?.displayTitle).toBe('peach');
    expect(listPeach[0]?.preview).toBe('You: peach');
    expect(store2.getIndexStats().fullReads).toBe(beforeRewriteReads + 1);

    // Larger in-place rewrite (content changed before previous offset, size grew) must also invalidate
    await sleep(25);
    writeFileSync(
      filePath,
      [
        JSON.stringify({ type: 'meta', meta: { id: 'sess-1', createdAt: 1000, updatedAt: 1000, cwd } }),
        JSON.stringify({
          type: 'message',
          message: {
            id: 'm11',
            seq: 1,
            role: 'user',
            senderId: 'user',
            senderName: 'You',
            content: 'pineapple-replaced',
            timestamp: 4000,
          },
        }),
      ].join('\n') + '\n',
      'utf-8',
    );
    const listPineapple = store2.listSessions();
    expect(listPineapple[0]?.displayTitle).toBe('pineapple-replaced');
    expect(listPineapple[0]?.preview).toBe('You: pineapple-replaced');
    expect(store2.getIndexStats().fullReads).toBe(beforeRewriteReads + 2);

    // Delete removes it from index and list
    expect(store2.deleteSession('sess-1')).toBe(true);
    expect(store2.listSessions()).toEqual([]);
    const indexPath = join(cwd, '.brainstormic', 'sessions', '.session-index.json');
    expect(existsSync(indexPath)).toBe(true);
    const rawIdx = JSON.parse(readFileSync(indexPath, 'utf-8')) as { entries: Record<string, unknown> };
    expect(rawIdx.entries['sess-1']).toBeUndefined();
  });
});

describe('Phase 2C-2: multi-agent pass-the-ball loop detection & circuit breaking', () => {
  it('warns on first multi-agent cycle closure and circuit-breaks when the cycle repeats', async () => {
    const claude = new BudgetScriptAdapter('claude', () => ({ reply: 'Claude 观点\n@codex 请看' }));
    const codex = new BudgetScriptAdapter('codex', () => ({ reply: 'Codex 观点\n@gemini 请看' }));
    const gemini = new BudgetScriptAdapter('gemini', () => ({ reply: 'Gemini 观点\n@claude 请看' }));

    const cfg: BrainstormConfig = {
      ...DEFAULT_CONFIG,
      maxAutoHops: 12,
      maxTurnsPerWave: 24,
      pingPongThreshold: 2,
      agents: makeAgents(['claude', 'codex', 'gemini']),
    };

    const room = new BrainstormRoom({
      config: cfg,
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['claude', claude],
        ['codex', codex],
        ['gemini', gemini],
      ]),
      cwd: process.cwd(),
    });
    const events: RoomEvent[] = [];
    room.onEvent((ev) => events.push(ev));

    await room.sendUserMessage('@claude 启动三方接力');

    const speakers = room
      .getMessages()
      .filter((m) => m.role === 'agent')
      .map((m) => m.senderId);
    // Claude(0) -> Codex(1) -> Gemini(2) -> Claude(3, loop warning!) -> Codex(4, grace) -> breaks before Gemini(5)
    expect(speakers).toEqual(['claude', 'codex', 'gemini', 'claude', 'codex']);
    expect(claude.prompts[1]).toContain('环路');
    expect(events.some((e) => e.type === 'ping_pong_warning' && (e.warning.cycleIds?.length ?? 0) >= 3)).toBe(true);
    expect(events.some((e) => e.type === 'notice' && e.level === 'warn' && e.text.includes('熔断'))).toBe(true);
  });

  it('circuit-breaks a 2-agent ping-pong loop when it keeps repeating after the warning', async () => {
    const claude = new BudgetScriptAdapter('claude', () => ({ reply: 'Ping\n@codex 回球' }));
    const codex = new BudgetScriptAdapter('codex', () => ({ reply: 'Pong\n@claude 回球' }));

    const room = new BrainstormRoom({
      config: {
        ...DEFAULT_CONFIG,
        maxAutoHops: 10,
        maxTurnsPerWave: 24,
        pingPongThreshold: 2,
        agents: makeAgents(['claude', 'codex']),
      },
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['claude', claude],
        ['codex', codex],
      ]),
      cwd: process.cwd(),
    });
    const events: RoomEvent[] = [];
    room.onEvent((ev) => events.push(ev));

    await room.sendUserMessage('@claude 无限互传');

    const speakers = room
      .getMessages()
      .filter((m) => m.role === 'agent')
      .map((m) => m.senderId);
    // Claude -> Codex -> Claude (warn 2) -> Codex (warn 3) -> Claude (warn 4) -> breaks before Codex runs 3rd time
    expect(speakers).toEqual(['claude', 'codex', 'claude', 'codex', 'claude']);
    expect(events.some((e) => e.type === 'notice' && e.level === 'warn' && e.text.includes('熔断'))).toBe(true);
  });

  it('does not falsely circuit-break a coordinator hub-and-spoke pattern (A -> B -> A -> C -> A)', () => {
    const agents = makeAgents(['claude', 'codex', 'gemini']);
    const tracker = new PassLoopTracker(2);

    expect(tracker.evaluatePass(['claude'], 'claude', 'codex', agents).action).toBe('allow');
    expect(tracker.evaluatePass(['claude', 'codex'], 'codex', 'claude', agents).action).toBe('warn');
    expect(tracker.evaluatePass(['claude', 'codex', 'claude'], 'claude', 'gemini', agents).action).toBe('allow');
    const backToHub = tracker.evaluatePass(['claude', 'codex', 'claude', 'gemini'], 'gemini', 'claude', agents);
    expect(backToHub.action).not.toBe('break');
  });
});

describe('Phase 2C-3: execution budgets (turns, tokens, duration)', () => {
  it('trips maxTurnsPerWave without aborting already-started turns and halts subsequent hops/phases', async () => {
    const claude = new BudgetScriptAdapter('claude', () => ({ reply: 'C1\n@codex 继续' }));
    const codex = new BudgetScriptAdapter('codex', () => ({ reply: 'X1\n@gemini 继续' }));
    const gemini = new BudgetScriptAdapter('gemini', () => ({ reply: 'G1' }));

    const room = new BrainstormRoom({
      config: {
        ...DEFAULT_CONFIG,
        maxTurnsPerWave: 2,
        maxWaveTokens: 0,
        maxWaveDurationMs: 0,
        agents: makeAgents(['claude', 'codex', 'gemini']),
      },
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['claude', claude],
        ['codex', codex],
        ['gemini', gemini],
      ]),
      cwd: process.cwd(),
    });
    const notices: string[] = [];
    room.onEvent((ev) => {
      if (ev.type === 'notice') notices.push(ev.text);
    });

    await room.sendUserMessage('@claude 预算测试');

    expect(claude.prompts).toHaveLength(1);
    expect(codex.prompts).toHaveLength(1);
    expect(gemini.prompts).toHaveLength(0);
    expect(notices.some((t) => t.includes('调用次数预算'))).toBe(true);
  });

  it('trips maxWaveTokens once cumulative wave tokens reach the budget', async () => {
    const claude = new BudgetScriptAdapter('claude', () => ({
      reply: 'C1\n@codex 请继续',
      usage: { inputTokens: 80, outputTokens: 40, totalTokens: 120 },
    }));
    const codex = new BudgetScriptAdapter('codex', () => ({
      reply: 'X1\n@gemini 请继续',
      usage: { inputTokens: 80, outputTokens: 40, totalTokens: 120 },
    }));
    const gemini = new BudgetScriptAdapter('gemini', () => ({
      reply: 'G1',
      usage: { inputTokens: 80, outputTokens: 40, totalTokens: 120 },
    }));

    const room = new BrainstormRoom({
      config: {
        ...DEFAULT_CONFIG,
        maxTurnsPerWave: 24,
        maxWaveTokens: 200,
        maxWaveDurationMs: 0,
        agents: makeAgents(['claude', 'codex', 'gemini']),
      },
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['claude', claude],
        ['codex', codex],
        ['gemini', gemini],
      ]),
      cwd: process.cwd(),
    });
    const notices: string[] = [];
    room.onEvent((ev) => {
      if (ev.type === 'notice') notices.push(ev.text);
    });

    await room.sendUserMessage('@claude Token 预算测试');

    expect(claude.prompts).toHaveLength(1);
    expect(codex.prompts).toHaveLength(1);
    expect(gemini.prompts).toHaveLength(0);
    expect(notices.some((t) => t.includes('Token 预算'))).toBe(true);
  });

  it('trips maxWaveDurationMs mid-flight and stops the wave cleanly with explicit cancel reason', async () => {
    expect(DEFAULT_CONFIG.maxWaveDurationMs).toBe(0);
    expect(DEFAULT_CONFIG.turnTimeoutMs).toBeGreaterThanOrEqual(900_000);

    const claude = new BudgetScriptAdapter('claude', () => ({ hang: true }));

    const room = new BrainstormRoom({
      config: {
        ...DEFAULT_CONFIG,
        maxTurnsPerWave: 24,
        maxWaveTokens: 0,
        maxWaveDurationMs: 80,
        agents: makeAgents(['claude']),
      },
      adapters: new Map<AdapterKind, AgentAdapter>([['claude', claude]]),
      cwd: process.cwd(),
    });
    const notices: string[] = [];
    room.onEvent((ev) => {
      if (ev.type === 'notice') notices.push(ev.text);
    });

    await room.sendUserMessage('@claude 时长熔断测试');

    expect(room.isBusy).toBe(false);
    expect(notices.some((t) => t.includes('总时长预算'))).toBe(true);
    expect(room.getTurns()[0]?.status).toBe('canceled');
    expect(room.getTurns()[0]?.error).toContain('总时长预算上限');
    const canceledMsg = room.getMessages().find((m) => m.meta?.status === 'canceled');
    expect(canceledMsg?.content).toContain('总时长预算上限');
    expect(canceledMsg?.meta?.error).toContain('总时长预算上限');
  });

  it('records explicit manual stop reason on canceled turn cards', async () => {
    const claude = new BudgetScriptAdapter('claude', () => ({ hang: true }));
    const room = new BrainstormRoom({
      config: { ...DEFAULT_CONFIG, agents: makeAgents(['claude']) },
      adapters: new Map<AdapterKind, AgentAdapter>([['claude', claude]]),
      cwd: process.cwd(),
    });

    const wave = room.sendUserMessage('@claude 等待手动停止');
    await new Promise((r) => setTimeout(r, 30));
    expect(room.abortCurrentWave()).toBe(true);
    await wave;

    const canceledMsg = room.getMessages().find((m) => m.meta?.status === 'canceled');
    expect(canceledMsg?.content).toContain('手动停止');
    expect(canceledMsg?.meta?.error).toContain('手动停止');
    expect(room.getTurns()[0]?.error).toContain('手动停止');
  });

  it('stops roundtable before phase 2 when phase 1 hits maxTurnsPerWave', async () => {
    const claude = new BudgetScriptAdapter('claude', () => ({ reply: 'C1' }));
    const codex = new BudgetScriptAdapter('codex', () => ({ reply: 'X1' }));
    const gemini = new BudgetScriptAdapter('gemini', () => ({ reply: 'G1' }));

    const room = new BrainstormRoom({
      config: {
        ...DEFAULT_CONFIG,
        permissionMode: 'read-only',
        maxTurnsPerWave: 2,
        agents: makeAgents(['claude', 'codex', 'gemini']),
      },
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['claude', claude],
        ['codex', codex],
        ['gemini', gemini],
      ]),
      cwd: process.cwd(),
    });

    await room.runRoundtable('圆桌预算熔断');

    expect(claude.prompts.length + codex.prompts.length + gemini.prompts.length).toBe(2);
    expect(room.getTurns().some((t) => t.phase?.includes('阶段2'))).toBe(false);
  });

  it('PATCH /api/config validates and persists wave budget fields', async () => {
    const cwd = newTempDir();
    const store = new SessionStore(cwd);
    const handle = await startWebServer({
      config: { ...DEFAULT_CONFIG, agents: makeAgents(['claude']) },
      cwd,
      store,
      port: 0,
    });
    try {
      const res = await fetch(`${handle.url}/api/config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          maxTurnsPerWave: 12,
          maxWaveTokens: 50000,
          maxWaveDurationMs: 120000,
        }),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { config: BrainstormConfig };
      expect(data.config).toMatchObject({
        maxTurnsPerWave: 12,
        maxWaveTokens: 50000,
        maxWaveDurationMs: 120000,
      });
    } finally {
      await handle.close();
    }
  });

  it('counts self-heal retries against maxTurnsPerWave and accounts attempt-0 tokens before retrying', async () => {
    // 1. maxTurnsPerWave = 1 must block the internal self-heal retry
    let claudeCalls1 = 0;
    const claudeTurnCap: AgentAdapter = {
      kind: 'claude',
      async checkAvailable() {
        return { ok: true };
      },
      async *invoke() {
        claudeCalls1 += 1;
        if (claudeCalls1 === 1) {
          yield { type: 'session_init', sessionId: 'sess-stale' };
          yield { type: 'text_delta', text: 'ready' };
          yield { type: 'done', finalText: 'ready', exitCode: 0 };
          return;
        }
        yield { type: 'error', message: 'Session expired' };
        yield { type: 'done', usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 }, exitCode: 1 };
      },
    };
    const roomTurnCap = new BrainstormRoom({
      config: { ...DEFAULT_CONFIG, maxTurnsPerWave: 1, agents: makeAgents(['claude']) },
      adapters: new Map<AdapterKind, AgentAdapter>([['claude', claudeTurnCap]]),
      cwd: process.cwd(),
    });
    await roomTurnCap.sendUserMessage('@claude 建立会话');
    await roomTurnCap.sendUserMessage('@claude 触发自愈');
    expect(claudeCalls1).toBe(2);
    expect(roomTurnCap.getTurns()[1]?.status).toBe('failed');

    // 2. Attempt-0 tokens are counted before retry and preserved toward wave token budget
    const runTokenScenario = async (maxWaveTokens: number) => {
      let claudeCalls = 0;
      let codexCalls = 0;
      const claude: AgentAdapter = {
        kind: 'claude',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke() {
          claudeCalls += 1;
          if (claudeCalls === 1) {
            yield { type: 'session_init', sessionId: 'sess-stale' };
            yield { type: 'text_delta', text: 'ready' };
            yield { type: 'done', finalText: 'ready', exitCode: 0 };
            return;
          }
          if (claudeCalls === 2) {
            yield { type: 'error', message: 'Session expired' };
            yield { type: 'done', usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 }, exitCode: 1 };
            return;
          }
          yield { type: 'text_delta', text: 'recovered\n@codex 请接' };
          yield { type: 'done', finalText: 'recovered\n@codex 请接', usage: { inputTokens: 2, outputTokens: 0, totalTokens: 2 }, exitCode: 0 };
        },
      };
      const codex: AgentAdapter = {
        kind: 'codex',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke() {
          codexCalls += 1;
          yield { type: 'text_delta', text: 'codex ok' };
          yield { type: 'done', finalText: 'codex ok', exitCode: 0 };
        },
      };
      const room = new BrainstormRoom({
        config: { ...DEFAULT_CONFIG, maxTurnsPerWave: 24, maxWaveTokens: 0, agents: makeAgents(['claude', 'codex']) },
        adapters: new Map<AdapterKind, AgentAdapter>([
          ['claude', claude],
          ['codex', codex],
        ]),
        cwd: process.cwd(),
      });
      await room.sendUserMessage('@claude 建立会话');
      room.getConfig().maxWaveTokens = maxWaveTokens;
      await room.sendUserMessage('@claude 触发自愈');
      return { wave2Claude: claudeCalls - 1, codexCalls };
    };

    expect(await runTokenScenario(10)).toEqual({ wave2Claude: 1, codexCalls: 0 });
    expect(await runTokenScenario(11)).toEqual({ wave2Claude: 2, codexCalls: 0 });
    expect(await runTokenScenario(13)).toEqual({ wave2Claude: 2, codexCalls: 1 });
  });

  it('preserves completed vote tally when wave token budget hits on the final vote', async () => {
    const claude = new BudgetScriptAdapter('claude', () => ({
      reply: '选 A [VOTE:A]',
      usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 },
    }));
    const codex = new BudgetScriptAdapter('codex', () => ({
      reply: '选 B [VOTE:B]',
      usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 },
    }));

    const room = new BrainstormRoom({
      config: {
        ...DEFAULT_CONFIG,
        permissionMode: 'read-only',
        maxWaveTokens: 20,
        agents: makeAgents(['claude', 'codex']),
      },
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['claude', claude],
        ['codex', codex],
      ]),
      cwd: process.cwd(),
    });

    const result = await room.runVote('方案选择', ['A', 'B']);
    expect(result).not.toBeNull();
    expect(result?.validVoteCount).toBe(2);
    expect(result?.tally['A']).toBe(1);
    expect(result?.tally['B']).toBe(1);
    expect(room.getMessages().some((m) => m.phase === 'vote:result')).toBe(true);
  });
});

describe('Phase 2C-4: unified CLI & HTTP adapter timeout/abort semantics', () => {
  it('openai-api resets inactivity timeout while streaming SSE data and emits unified error on stall', async () => {
    // 1. Streaming data faster than timeoutMs must NOT time out even when total duration > timeoutMs
    const activeUrl = await startStreamServer((res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'A' } }] })}\n\n`);
      setTimeout(() => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'B' } }] })}\n\n`), 70);
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'C' } }] })}\n\n`);
        res.end();
      }, 140);
    });
    const activeEvents = await collectEvents(
      new OpenAiApiAdapter(),
      { apiBaseUrl: `${activeUrl}/v1`, apiKey: 'k', model: 'm' },
      110,
    );
    expect(activeEvents.some((e) => e.type === 'error')).toBe(false);
    expect(activeEvents.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text).join('')).toBe('ABC');

    // 2. Stalled stream (only SSE comments or silence) triggers unified timeout error + done
    const stallUrl = await startStreamServer((res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': keepalive\n\n');
      // Leave open without data frames
    });
    const stallEvents = await collectEvents(
      new OpenAiApiAdapter(),
      { apiBaseUrl: `${stallUrl}/v1`, apiKey: 'k', model: 'm' },
      90,
    );
    const errEv = stallEvents.find((e) => e.type === 'error') as { message: string } | undefined;
    expect(errEv?.message).toMatch(/响应超时.*无有效输出/);
    expect(stallEvents.some((e) => e.type === 'done')).toBe(true);
  });

  it('anthropic-api resets inactivity timeout while streaming and exits cleanly on external abort', async () => {
    const stallUrl = await startStreamServer((res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial' } })}\n\n`);
      // Stall after partial chunk
    });
    const timeoutEvents = await collectEvents(
      new AnthropicApiAdapter(),
      { apiBaseUrl: stallUrl, apiKey: 'k', model: 'claude-sonnet' },
      90,
    );
    const errEv = timeoutEvents.find((e) => e.type === 'error') as { message: string } | undefined;
    expect(errEv?.message).toMatch(/响应超时.*无有效输出/);
    expect(timeoutEvents.some((e) => e.type === 'done')).toBe(true);

    // External abort does not reject with AbortError and does not emit timeout/exit error
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const abortEvents = await collectEvents(
      new AnthropicApiAdapter(),
      { apiBaseUrl: stallUrl, apiKey: 'k', model: 'claude-sonnet' },
      5000,
      ac.signal,
    );
    expect(abortEvents.some((e) => e.type === 'error')).toBe(false);
    expect(abortEvents.some((e) => e.type === 'done')).toBe(true);
  });

  it('CLI adapters (spawnNdjsonCli, claude & custom-cli) emit unified timeout error + done and stay quiet on external abort', async () => {
    // 1. spawnNdjsonCli: noisy stderr must NOT reset inactivity timer -> timedOut: true
    const rawEvents: Array<{ kind: string; timedOut?: boolean }> = [];
    for await (const ev of spawnNdjsonCli({
      command: process.execPath,
      args: ['-e', 'process.stderr.write("noisy stderr"); setInterval(() => process.stderr.write("."), 25);'],
      cwd: process.cwd(),
      timeoutMs: 90,
    })) {
      rawEvents.push(ev);
    }
    expect(rawEvents.find((e) => e.kind === 'exit')?.timedOut).toBe(true);

    // 2. ClaudeAdapter end-to-end with a wrapper script ignores CLI flags and stalls
    const scriptDir = newTempDir('brainstormic-cli-');
    const wrapperScript = join(scriptDir, process.platform === 'win32' ? 'fake-claude.cmd' : 'fake-claude.sh');
    if (process.platform === 'win32') {
      writeFileSync(
        wrapperScript,
        `@echo off\r\n"${process.execPath}" -e "process.stderr.write('stderr'); setTimeout(() => {}, 5000)"\r\n`,
        'utf-8',
      );
    } else {
      writeFileSync(
        wrapperScript,
        `#!/bin/sh\nexec "${process.execPath}" -e "process.stderr.write('stderr'); setTimeout(() => {}, 5000)"\n`,
        { mode: 0o755 },
      );
    }
    const claudeEvents = await collectEvents(
      new ClaudeAdapter(),
      { command: wrapperScript },
      110,
    );
    const claudeErr = claudeEvents.find((e) => e.type === 'error') as { message: string } | undefined;
    expect(claudeErr?.message).toMatch(/响应超时.*无有效输出/);
    expect(claudeEvents.some((e) => e.type === 'done')).toBe(true);

    // 3. CustomCliAdapter: active stdout keeps it alive, silence triggers timeout error + done
    // Allow Windows process startup under parallel Vitest load. Total stream duration
    // must exceed the timeout, while every inter-chunk gap stays below it.
    const customActive = await collectEvents(
      new CustomCliAdapter(),
      {
        command: process.execPath,
        extraArgs: [
          '-e',
          'process.stdout.write("1"); setTimeout(() => process.stdout.write("2"), 300); setTimeout(() => process.stdout.write("3"), 600);',
        ],
      },
      500,
    );
    expect(customActive.some((e) => e.type === 'error')).toBe(false);
    expect(customActive.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text).join('')).toBe('123');

    // 3. External abort on CustomCliAdapter emits done without spurious error
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 40);
    const customAborted = await collectEvents(
      new CustomCliAdapter(),
      {
        command: process.execPath,
        extraArgs: ['-e', 'setTimeout(() => {}, 5000);'],
      },
      5000,
      ac.signal,
    );
    expect(customAborted.some((e) => e.type === 'error')).toBe(false);
    expect(customAborted.some((e) => e.type === 'done')).toBe(true);
  });
});
