import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { extractDecisionLedger } from '../src/core/ledger.js';
import { BrainstormRoom } from '../src/core/room.js';
import { SessionStore, summarizeTokenBreakdown } from '../src/core/store.js';
import type {
  AdapterHealth,
  AdapterInvokeRequest,
  AdapterKind,
  AgentAdapter,
  AgentConfig,
  AgentEvent,
  BrainstormConfig,
  RoomEvent,
  TurnDiagnostics,
} from '../src/core/types.js';
import { startWebServer } from '../src/web/server.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tempDirs: string[] = [];

function newTempDir(prefix = 'brainstormic-p3b-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeAgents(ids: readonly string[], overrides?: Partial<AgentConfig>): AgentConfig[] {
  return DEFAULT_CONFIG.agents
    .filter((a) => ids.includes(a.id))
    .map((a) => ({ ...a, enabled: true, aliases: [...a.aliases], ...overrides }));
}

class DelayedReplyAdapter implements AgentAdapter {
  private call = 0;

  constructor(
    readonly kind: AdapterKind,
    private readonly handler: (
      req: AdapterInvokeRequest,
      callIndex: number,
    ) => {
      readonly sessionId?: string;
      readonly firstDelayMs?: number;
      readonly reply?: string;
      readonly error?: string;
      readonly stderr?: string;
      readonly args?: readonly string[];
    },
  ) {}

  async checkAvailable(): Promise<AdapterHealth> {
    return { ok: true };
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    const plan = this.handler(req, ++this.call);
    if (plan.sessionId) {
      yield { type: 'session_init', sessionId: plan.sessionId };
    }
    if (plan.firstDelayMs) {
      await sleep(plan.firstDelayMs);
    }
    if (plan.error) {
      yield { type: 'error', message: plan.error };
      yield {
        type: 'done',
        stderr: plan.stderr,
        exitCode: 1,
        command: req.agent.command ?? req.agent.adapter,
        args: plan.args ?? ['--mock'],
      };
      return;
    }
    const text = plan.reply ?? 'ok';
    yield { type: 'text_delta', text };
    yield {
      type: 'done',
      finalText: text,
      usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
      stderr: plan.stderr,
      exitCode: 0,
      command: req.agent.command ?? req.agent.adapter,
      args: plan.args ?? ['--mock'],
    };
  }
}

describe('Phase 3B-1: execution observability & redacted Prompt Inspector summaries', () => {
  it('records promptChars, truncation/drop counts, TTFT, session binding state, and redacts secrets/raw prompts', async () => {
    const cwd = newTempDir();
    const store = new SessionStore(cwd);
    let idx = 0;
    const claude = new DelayedReplyAdapter('claude', (_req, call) => {
      idx = call;
      if (call === 1) {
        return {
          sessionId: 'claude-native-sess-001',
          firstDelayMs: 35,
          reply: '首轮回应',
          stderr: 'Authorization: Bearer super-secret-bearer-token sk-secret1234567890abcdef',
          args: ['-p', '--api-key=sk-secret1234567890abcdef'],
        };
      }
      if (call === 2) {
        return { error: 'Session expired' };
      }
      return {
        sessionId: 'claude-native-sess-002',
        firstDelayMs: 25,
        reply: '自愈后回应',
      };
    });

    const cfg: BrainstormConfig = {
      ...DEFAULT_CONFIG,
      contextBudgetChars: 1400,
      agents: makeAgents(['claude'], {
        apiKey: 'sk-agent-secret-999999999',
        env: { TOP_SECRET_ENV: 'env-secret-value-12345' },
      }),
    };

    const room = new BrainstormRoom({
      config: cfg,
      adapters: new Map<AdapterKind, AgentAdapter>([['claude', claude]]),
      cwd,
      store,
    });
    room.setPinnedBrief('绝密约束：不要泄漏 SECRET_UNIQUE_PROMPT_MARKER');

    await room.sendUserMessage(`@claude ${'长背景 '.repeat(350)}`);
    await room.sendUserMessage('@claude 第二轮继续');

    // Also run a normal resumed turn
    await room.sendUserMessage('@claude 第三轮续聊');

    const agentMsgs = room.getMessages().filter((m) => m.role === 'agent');
    expect(agentMsgs).toHaveLength(3);

    const d1 = agentMsgs[0]?.meta?.diagnostics as TurnDiagnostics | undefined;
    expect(d1).toBeDefined();
    expect(d1?.ttftMs).toBeGreaterThanOrEqual(20);
    expect(d1?.durationMs).toBeGreaterThanOrEqual(d1!.ttftMs!);
    expect(d1?.promptSummary).toMatchObject({
      scenario: 'free-pass',
      hasPinnedBrief: true,
      sessionState: 'fresh',
      contextMode: 'full-window',
      budgetChars: 1400,
    });
    expect(d1?.promptSummary?.promptChars).toBeGreaterThan(0);
    expect(d1?.promptSummary?.truncatedMessages).toBeGreaterThanOrEqual(1);

    // Self-healed turn records sessionState === 'unbound'
    const d2 = agentMsgs[1]?.meta?.diagnostics as TurnDiagnostics | undefined;
    expect(d2?.promptSummary?.sessionState).toBe('unbound');

    // Third turn records resumed native session
    const d3 = agentMsgs[2]?.meta?.diagnostics as TurnDiagnostics | undefined;
    expect(d3?.promptSummary?.sessionState).toBe('resumed');
    expect(d3?.promptSummary?.contextMode).toBe('native-delta');

    // Secrets, env vars, and raw system prompt must NEVER leak into diagnostics or stderr
    const serializedDiags = JSON.stringify(agentMsgs.map((m) => m.meta?.diagnostics));
    expect(serializedDiags).not.toContain('sk-secret1234567890abcdef');
    expect(serializedDiags).not.toContain('super-secret-bearer-token');
    expect(serializedDiags).not.toContain('sk-agent-secret-999999999');
    expect(serializedDiags).not.toContain('env-secret-value-12345');
    expect(serializedDiags).not.toContain('SECRET_UNIQUE_PROMPT_MARKER');
    expect(idx).toBe(4);

    // summarizeTokenBreakdown computes avgTtftMs
    const breakdown = summarizeTokenBreakdown(room.getMessages());
    expect(breakdown.byModel[0]?.avgTtftMs).toBeGreaterThan(0);
  });
});

describe('Phase 3B-2: structured Decision Ledger extraction, persistence & compatibility', () => {
  it('extracts consensus, disagreements, falsificationConditions, and actionItems from markdown synthesis', () => {
    const synthesis = [
      '### 1. 核心共识',
      '- 坚持零外部数据库，沿用本地 JSONL 持久化',
      '- 写权限下保持同工作区串行执行',
      '',
      '### 2. 保留的分歧与推翻条件',
      '- 分歧：HTTP 适配器是否需要支持自定义重试退避（推翻条件：实测上游 429 频发且用户无感恢复收益高于成本）',
      '- 推翻条件：当单会话日志超过 50MB 时需重新评估压缩归档策略',
      '',
      '### 3. 推荐路径 / 行动项',
      '- 先补全 Prompt Inspector 与决策账本回归测试',
      '- 跑通 `pnpm verify` 后交由复验',
      '',
      '### 4. 待人类拍板的价值取舍',
      '- 是否在本周重启 3737 启用新版控制台',
    ].join('\n');

    const ledger = extractDecisionLedger(synthesis, {
      sourceTurnId: 'turn-99',
      sourceMessageId: 'msg-99',
      sourcePhase: '阶段3·扇入综合',
      topic: '存储与调度演进',
    });

    expect(ledger.parseFallback).toBeFalsy();
    expect(ledger.sourceTurnId).toBe('turn-99');
    expect(ledger.sourceMessageId).toBe('msg-99');
    expect(ledger.consensus).toHaveLength(2);
    expect(ledger.disagreements.length).toBeGreaterThanOrEqual(2);
    expect(ledger.falsificationConditions).toHaveLength(2);
    expect(ledger.actionItems).toHaveLength(2);
  });

  it('preserves rawExcerpt with parseFallback=true when synthesis is unstructured prose', () => {
    const raw = '这是一段自由格式的简短结论：目前倾向方案 A，但仍需进一步压测验证。';
    const ledger = extractDecisionLedger(raw, {
      sourceTurnId: 'turn-1',
      sourceMessageId: 'msg-1',
      sourcePhase: '讨论总结',
    });

    expect(ledger.parseFallback).toBe(true);
    expect(ledger.rawExcerpt).toContain('倾向方案 A');
    expect(ledger.consensus).toEqual([]);
    expect(ledger.actionItems).toEqual([]);
  });

  it('updates and persists decisionLedger on roundtable synthesis & summarize, and loads legacy JSONL cleanly', async () => {
    const cwd = newTempDir();
    const store = new SessionStore(cwd);

    // 1. Legacy JSONL without any ledger or promptSummary fields loads cleanly
    const legacyId = 'legacy-no-ledger';
    mkdirSync(join(cwd, '.brainstormic', 'sessions'), { recursive: true });
    writeFileSync(
      store.getSessionPath(legacyId),
      [
        JSON.stringify({ type: 'meta', meta: { id: legacyId, createdAt: 1000, updatedAt: 1000, cwd } }),
        JSON.stringify({
          type: 'message',
          message: { id: 'm1', seq: 1, role: 'user', senderId: 'user', senderName: 'You', content: '旧问题', timestamp: 1100 },
        }),
      ].join('\n') + '\n',
      'utf-8',
    );
    const legacyRecord = store.loadSession(legacyId)!;
    expect(legacyRecord.decisionLedger).toBeUndefined();
    const legacyRoom = new BrainstormRoom({
      config: { ...DEFAULT_CONFIG, agents: makeAgents(['claude']) },
      adapters: new Map(),
      cwd,
      store,
      existingSession: legacyRecord,
    });
    expect(legacyRoom.getDecisionLedger()).toBeUndefined();

    // 2. Roundtable synthesis produces & persists DecisionLedger
    const synthesisReply = [
      '1. **核心共识**：',
      '- 采用单包 TypeScript 架构',
      '2. **保留的分歧与推翻条件**：',
      '- 是否拆分前端文件存在分歧（推翻条件：单文件突破 3500 行导致维护困难）',
      '3. **推荐路径 / 行动项**：',
      '- 优先完成 Phase 3B 验收',
    ].join('\n');

    const claude = new DelayedReplyAdapter('claude', (_req, call) => ({
      reply: call <= 2 ? `CLAUDE_${call}` : synthesisReply,
    }));
    const codex = new DelayedReplyAdapter('codex', (_req, call) => ({
      reply: `CODEX_${call}`,
    }));

    const room = new BrainstormRoom({
      config: { ...DEFAULT_CONFIG, permissionMode: 'read-only', agents: makeAgents(['claude', 'codex']) },
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['claude', claude],
        ['codex', codex],
      ]),
      cwd,
      store,
    });
    const events: RoomEvent[] = [];
    room.onEvent((ev) => events.push(ev));

    await room.runRoundtable('架构演进');

    const ledger = room.getDecisionLedger();
    expect(ledger).toBeDefined();
    expect(ledger?.topic).toBe('架构演进');
    expect(ledger?.consensus).toContain('采用单包 TypeScript 架构');
    expect(ledger?.falsificationConditions.length).toBeGreaterThanOrEqual(1);
    expect(ledger?.actionItems).toContain('优先完成 Phase 3B 验收');
    expect(events.some((e) => e.type === 'ledger_update')).toBe(true);

    // Reload from JSONL preserves ledger while keeping listSessions() summaries compact
    const reloaded = store.loadSession(room.sessionId)!;
    expect(reloaded.decisionLedger).toEqual(ledger);
    const summary = store.listSessions().find((s) => s.id === room.sessionId)!;
    expect('decisionLedger' in summary).toBe(false);
    expect(readFileSync(store.getSessionPath(room.sessionId), 'utf-8')).toContain('"type":"ledger"');
  });

  it('exposes GET /api/ledger and POST /api/ledger/pin without bloating state_sync for sessions without a ledger', async () => {
    const cwd = newTempDir();
    const store = new SessionStore(cwd);
    const claude = new DelayedReplyAdapter('claude', () => ({
      reply: [
        '### 核心共识',
        '- 保持零外部数据库约束',
        '### 行动项',
        '- 完成端到端验证',
      ].join('\n'),
    }));

    const handle = await startWebServer({
      config: { ...DEFAULT_CONFIG, agents: makeAgents(['claude']) },
      adapters: new Map<AdapterKind, AgentAdapter>([['claude', claude]]),
      cwd,
      store,
      port: 0,
    });

    try {
      // Fresh room without ledger: state has no decisionLedger key
      const stateBefore = (await (await fetch(`${handle.url}/api/state`)).json()) as Record<string, unknown>;
      expect('decisionLedger' in stateBefore).toBe(false);

      const ledgerEmpty = (await (await fetch(`${handle.url}/api/ledger`)).json()) as { ledger: unknown };
      expect(ledgerEmpty.ledger).toBeNull();

      // Summarize populates the ledger
      const sumRes = await fetch(`${handle.url}/api/summarize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(sumRes.status).toBe(202);

      for (let i = 0; i < 200; i += 1) {
        const s = (await (await fetch(`${handle.url}/api/state`)).json()) as { isBusy: boolean };
        if (!s.isBusy) break;
        await sleep(10);
      }

      const ledgerRes = (await (await fetch(`${handle.url}/api/ledger`)).json()) as {
        ledger: { consensus: string[]; actionItems: string[] } | null;
      };
      expect(ledgerRes.ledger?.consensus).toContain('保持零外部数据库约束');
      expect(ledgerRes.ledger?.actionItems).toContain('完成端到端验证');

      // Pin ledger into pinnedBrief
      const pinRes = await fetch(`${handle.url}/api/ledger/pin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(pinRes.status).toBe(200);
      const pinBody = (await pinRes.json()) as { pinnedBrief: string };
      expect(pinBody.pinnedBrief).toContain('保持零外部数据库约束');
      expect(pinBody.pinnedBrief).toContain('完成端到端验证');
    } finally {
      await handle.close();
    }
  });
});

describe('Phase 3B.1: unrecognized headings, ledger clear persistence & idempotent pinning', () => {
  const firstSummary = '## 核心共识\n- 保留历史\n## 行动项\n- 编写文档';
  const secondSummary = '## 核心共识\n- 改用增量索引';

  /** A room whose member answers each `/summarize` with the next entry of `replies`. */
  function roomAnswering(...replies: string[]): BrainstormRoom {
    let call = 0;
    return new BrainstormRoom({
      config: { ...DEFAULT_CONFIG, agents: makeAgents(['claude']) },
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['claude', new DelayedReplyAdapter('claude', () => ({ reply: replies[call++] }))],
      ]),
      cwd: newTempDir(),
    });
  }

  async function startSummarizingServer(...replies: string[]) {
    const cwd = newTempDir();
    const store = new SessionStore(cwd);
    let call = 0;
    const handle = await startWebServer({
      config: { ...DEFAULT_CONFIG, agents: makeAgents(['claude']) },
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['claude', new DelayedReplyAdapter('claude', () => ({ reply: replies[call++] }))],
      ]),
      cwd,
      store,
      port: 0,
    });
    const get = async (path: string): Promise<Record<string, unknown>> =>
      (await fetch(`${handle.url}/api/${path}`)).json();
    const post = (path: string): Promise<Response> =>
      fetch(`${handle.url}/api/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
    const summarize = async (): Promise<void> => {
      await post('summarize');
      for (let i = 0; i < 200 && (await get('state')).isBusy; i += 1) await sleep(10);
    };
    return { handle, store, get, post, summarize };
  }

  it.each([
    ['## 风险', '- 尚未验证'],
    ['## 其他备注', '- 延期待定'],
    ['## 未决问题', '- 是否全面上线？'],
  ])('ends the section above the unrecognized heading "%s" instead of filing its lines under it', (heading, item) => {
    const ledger = extractDecisionLedger(`## 核心共识\n- 可试点\n${heading}\n${item}`);
    expect(ledger.consensus).toEqual(['可试点']);
    expect(ledger.disagreements).toEqual([]);
    expect(ledger.falsificationConditions).toEqual([]);
    expect(ledger.actionItems).toEqual([]);
    expect(ledger.parseFallback).toBeFalsy();
    expect(ledger.rawExcerpt).toBe(`${heading}\n${item}`);
  });

  it('keeps classifying the sections that follow an unrecognized one', () => {
    const ledger = extractDecisionLedger('## 核心共识\n- 可试点\n## 风险\n- 尚未验证\n## 行动项\n- 补测试');
    expect(ledger.consensus).toEqual(['可试点']);
    expect(ledger.actionItems).toEqual(['补测试']);
    expect(ledger.rawExcerpt).toBe('## 风险\n- 尚未验证');
  });

  it.each([
    '**核心共识**：\n- 可试点\n**风险**：\n- 尚未验证',
    '**核心共识**：\n- 可试点\n**风险**\n- 尚未验证',
    '1. **核心共识**：\n- 可试点\n2. **风险提示**：\n- 尚未压测',
    '**核心共识**：可试点\n**风险**：尚未验证',
    '1. **核心共识**：可试点\n2. **风险**：尚未验证',
  ])('ends the section above an unrecognized bold heading in %j', (sample) => {
    const ledger = extractDecisionLedger(sample);
    expect(ledger.consensus).toEqual(['可试点']);
    expect(ledger.disagreements).toEqual([]);
    expect(ledger.actionItems).toEqual([]);
    expect(ledger.rawExcerpt).toContain('尚未');
  });

  it.each([
    '### 行动项\n1. **补测试**：本周完成\n2. **更新文档**：下周完成',
    '### 行动项\n- **补测试**：本周完成\n- **更新文档**：下周完成',
  ])('keeps bold items under a section heading as items (%j)', (sample) => {
    expect(extractDecisionLedger(sample).actionItems).toEqual(['补测试：本周完成', '更新文档：下周完成']);
  });

  it('still recognizes a heading that carries a bracketed aside', () => {
    const ledger = extractDecisionLedger(
      '1. **核心共识**：\n- 可试点\n2. **保留的分歧**（严禁抹平！清晰列出各方立场与核心依据）\n- 上线时间',
    );
    expect(ledger.consensus).toEqual(['可试点']);
    expect(ledger.disagreements).toEqual(['上线时间']);
  });

  it('keeps a cleared ledger cleared after the session is switched away and reloaded', async () => {
    const { handle, store, get, post, summarize } = await startSummarizingServer(firstSummary);
    try {
      const { sessionId } = await get('state');
      await summarize();
      const before = (await get('ledger')) as { ledger: { consensus: string[] } };
      expect(before.ledger.consensus).toEqual(['保留历史']);

      expect((await fetch(`${handle.url}/api/ledger`, { method: 'DELETE' })).status).toBe(200);
      expect(await get('ledger')).toEqual({ ledger: null });

      await post('sessions/new');
      expect((await post(`sessions/${sessionId}/load`)).status).toBe(200);

      expect(await get('ledger')).toEqual({ ledger: null });
      expect('decisionLedger' in (await get('state'))).toBe(false);
      expect(readFileSync(store.getSessionPath(sessionId), 'utf-8')).toContain('{"type":"ledger","ledger":null}');
    } finally {
      await handle.close();
    }
  });

  it('records a summary produced after the ledger was cleared', async () => {
    const { handle, store, get, summarize } = await startSummarizingServer(firstSummary, secondSummary);
    try {
      const { sessionId } = await get('state');
      await summarize();
      await fetch(`${handle.url}/api/ledger`, { method: 'DELETE' });
      await summarize();

      const after = (await get('ledger')) as { ledger: { consensus: string[] } };
      expect(after.ledger.consensus).toEqual(['改用增量索引']);
      expect(store.loadSession(sessionId)?.decisionLedger?.consensus).toEqual(['改用增量索引']);
    } finally {
      await handle.close();
    }
  });

  it('leaves no journal behind when a room without a ledger is cleared', async () => {
    const { handle, store } = await startSummarizingServer(firstSummary);
    try {
      expect((await fetch(`${handle.url}/api/ledger`, { method: 'DELETE' })).status).toBe(200);
      expect(store.listSessions()).toHaveLength(0);
    } finally {
      await handle.close();
    }
  });

  it('leaves the pinned brief unchanged when the same ledger is pinned again', async () => {
    const room = roomAnswering(firstSummary);
    await room.summarize();

    const first = room.pinDecisionLedgerToBrief()!;
    expect(first).toContain('保留历史');
    expect(room.pinDecisionLedgerToBrief()).toBe(first);
  });

  it('replaces the ledger block pinned before and keeps the text written around it', async () => {
    const room = roomAnswering(firstSummary, secondSummary);
    room.setPinnedBrief('前置约束');
    await room.summarize();
    room.setPinnedBrief(`${room.pinDecisionLedgerToBrief()}\n\n后置约束`);

    await room.summarize();
    expect(room.pinDecisionLedgerToBrief()).toBe(
      '前置约束\n\n[决策账本]\n共识：改用增量索引\n[/决策账本]\n\n后置约束',
    );
  });

  it('replaces a pinned raw excerpt that itself quotes the block marker', async () => {
    const room = roomAnswering('本次讨论结论如下。\n[/决策账本]\n其余内容仍需跟进。', secondSummary);
    await room.summarize();
    room.pinDecisionLedgerToBrief();

    await room.summarize();
    expect(room.pinDecisionLedgerToBrief()).toBe('[决策账本]\n共识：改用增量索引\n[/决策账本]');
  });

  it('does not pin the raw text of sections that map to no bucket', async () => {
    const room = roomAnswering('## 核心共识\n- 保留历史\n## 风险\n- 尚未压测');
    await room.summarize();

    const brief = room.pinDecisionLedgerToBrief()!;
    expect(brief).toContain('保留历史');
    expect(brief).not.toContain('尚未压测');
  });
});
