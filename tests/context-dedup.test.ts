import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import {
  assemblePrompt,
  assembleStructuredPrompt,
  assembleTurnPrompts,
  computeStaticContextDigest,
} from '../src/core/context.js';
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
  StaticDeliveryRecord,
  TokenUsage,
  TurnDiagnostics,
} from '../src/core/types.js';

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

function makeAgent(overrides: Partial<AgentConfig> & { id: string; adapter: AdapterKind }): AgentConfig {
  return {
    name: overrides.id.toUpperCase(),
    avatar: '🤖',
    aliases: [`@${overrides.id}`],
    role: '工程落地、边界条件与风险审查，擅长挑刺、找反例、评估实现复杂度与安全隐患',
    enabled: true,
    ...overrides,
  };
}

interface TurnPlan {
  readonly sessionId?: string;
  readonly reply?: string;
  readonly fail?: string;
  readonly usage?: TokenUsage;
  readonly emitSessionInit?: boolean;
  readonly empty?: boolean;
  readonly hangUntilAbort?: boolean;
}

class ControlledAdapter implements AgentAdapter {
  readonly requests: AdapterInvokeRequest[] = [];
  private index = 0;

  constructor(
    readonly kind: AdapterKind,
    private readonly planner: (req: AdapterInvokeRequest, callIndex: number) => TurnPlan,
    readonly capabilities?: AgentAdapter['capabilities'],
  ) {}

  async checkAvailable(): Promise<AdapterHealth> {
    return { ok: true };
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    const callIdx = ++this.index;
    this.requests.push(req);
    const plan = this.planner(req, callIdx);

    if (plan.sessionId !== undefined && plan.emitSessionInit !== false) {
      yield { type: 'session_init', sessionId: plan.sessionId };
    }

    if (plan.hangUntilAbort) {
      await new Promise<void>((resolve) => {
        if (req.signal.aborted) {
          resolve();
          return;
        }
        req.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return;
    }

    if (plan.fail) {
      yield { type: 'error', message: plan.fail };
      if (plan.usage) {
        yield { type: 'done', usage: plan.usage };
      }
      return;
    }

    if (plan.empty) {
      yield { type: 'done', ...(plan.usage ? { usage: plan.usage } : {}) };
      return;
    }

    const text = plan.reply ?? `ok-${callIdx}`;
    yield { type: 'text_delta', text };
    yield {
      type: 'done',
      finalText: text,
      ...(plan.usage ? { usage: plan.usage } : {}),
    };
  }
}

describe('Phase A & B: observability baseline and static context dedup', () => {
  it('runs 20-turn baseline & dedup comparison: full on turns 1/7/13/19, skip on 16 turns, saving >= 48,000 chars of 3,000-char memory', async () => {
    const cwd = makeTempDir('bs-dedup-20-');
    mkdirSync(join(cwd, '.brainstormic'), { recursive: true });
    const memoryText = '甲'.repeat(3000);
    writeFileSync(join(cwd, '.brainstormic', 'memory.md'), memoryText, 'utf-8');

    const codexAgent = makeAgent({ id: 'codex', name: 'astra', adapter: 'codex', aliases: ['@codex', '@gpt'] });
    const peerAgent = makeAgent({ id: 'agy', name: '氖基米', adapter: 'agy', aliases: ['@氖基米'] });

    const dedupPrompts: string[] = [];
    const dedupAdapter = new ControlledAdapter('codex', (req) => {
      dedupPrompts.push(req.prompt);
      return { sessionId: 'thread-fixed-001', reply: '收到' };
    });

    const fullPrompts: string[] = [];
    const fullAdapter = new ControlledAdapter('codex', (req) => {
      fullPrompts.push(req.prompt);
      return { sessionId: 'thread-fixed-001', reply: '收到' };
    });

    const dedupRoom = new BrainstormRoom({
      config: {
        ...DEFAULT_CONFIG,
        nativeContextDedup: true,
        fallbackTarget: 'first',
        agents: [codexAgent, peerAgent],
      },
      adapters: new Map<AdapterKind, AgentAdapter>([['codex', dedupAdapter]]),
      cwd,
      store: new SessionStore(cwd),
    });

    const fullCwd = makeTempDir('bs-full-20-');
    mkdirSync(join(fullCwd, '.brainstormic'), { recursive: true });
    writeFileSync(join(fullCwd, '.brainstormic', 'memory.md'), memoryText, 'utf-8');
    const fullRoom = new BrainstormRoom({
      config: {
        ...DEFAULT_CONFIG,
        nativeContextDedup: false,
        fallbackTarget: 'first',
        agents: [codexAgent, peerAgent],
      },
      adapters: new Map<AdapterKind, AgentAdapter>([['codex', fullAdapter]]),
      cwd: fullCwd,
      store: new SessionStore(fullCwd),
    });

    for (let i = 1; i <= 20; i += 1) {
      await dedupRoom.sendUserMessage(`@codex 第${i}轮继续`);
      await fullRoom.sendUserMessage(`@codex 第${i}轮继续`);
    }

    const dedupReplies = dedupRoom.getMessages().filter((m) => m.role === 'agent');
    const fullReplies = fullRoom.getMessages().filter((m) => m.role === 'agent');
    expect(dedupReplies).toHaveLength(20);
    expect(fullReplies).toHaveLength(20);

    const actions = dedupReplies.map((m) => (m.meta?.diagnostics as TurnDiagnostics).promptSummary?.staticAction);
    const fullTurns = actions
      .map((a, idx) => (a === 'full' || a === 'refresh' ? idx + 1 : -1))
      .filter((n) => n > 0);
    const skipTurns = actions
      .map((a, idx) => (a === 'skip' ? idx + 1 : -1))
      .filter((n) => n > 0);

    expect(fullTurns).toEqual([1, 7, 13, 19]);
    expect(skipTurns).toHaveLength(16);
    expect(actions[0]).toBe('full');
    expect(actions[6]).toBe('refresh');
    expect(actions[12]).toBe('refresh');
    expect(actions[18]).toBe('refresh');

    // Verify actual prompts sent to adapter match full/skip expectations
    for (let i = 0; i < 20; i += 1) {
      const turnNum = i + 1;
      if (fullTurns.includes(turnNum)) {
        expect(dedupPrompts[i]).toContain(memoryText);
        expect(dedupPrompts[i]).toContain('你的角色定位：');
        expect(dedupPrompts[i]).toContain('同场队友花名册：');
      } else {
        expect(dedupPrompts[i]).not.toContain(memoryText);
        expect(dedupPrompts[i]).not.toContain('你的角色定位：');
        expect(dedupPrompts[i]).not.toContain('同场队友花名册：');
        expect(dedupPrompts[i]).toContain(`你的身份：${codexAgent.name}`);
      }
      expect(fullPrompts[i]).toContain(memoryText);
    }

    const totalDedupChars = dedupPrompts.reduce((s, p) => s + p.length, 0);
    const totalFullChars = fullPrompts.reduce((s, p) => s + p.length, 0);
    const totalSavedBySummary = dedupReplies.reduce(
      (s, m) => s + ((m.meta?.diagnostics as TurnDiagnostics).promptSummary?.savedChars ?? 0),
      0,
    );

    expect(totalFullChars - totalDedupChars).toBeGreaterThan(48_000);
    expect(totalSavedBySummary).toBe(totalFullChars - totalDedupChars);
    expect(fullReplies.every((m) => (m.meta?.diagnostics as TurnDiagnostics).promptSummary?.staticAction === 'disabled')).toBe(true);
    expect(fullReplies.every((m) => (m.meta?.diagnostics as TurnDiagnostics).promptSummary?.savedChars === 0)).toBe(true);
  });

  it('compares 20-turn baselines across empty memory, 3000-char memory, long code, and CN/EN mix', () => {
    const codexAgent = makeAgent({ id: 'codex', name: 'astra', adapter: 'codex', aliases: ['@codex'] });
    const peer = makeAgent({ id: 'agy', name: '氖基米', adapter: 'agy', aliases: ['@氖基米'] });
    const scenarios = [
      { name: 'empty-memory', memory: '', userBody: '继续' },
      { name: '3000-memory', memory: '甲'.repeat(3000), userBody: '继续' },
      {
        name: 'long-code',
        memory: '记住代码规范：严格零外部库依赖。\n',
        userBody: '```ts\n' + 'export function check(x: number) { return x * 2; }\n'.repeat(30) + '```',
      },
      {
        name: 'cn-en-mix',
        memory: 'Project rule: always preserve JSONL compatibility 与回滚安全边界。',
        userBody: '请核查 TurnPromptSummary & StaticDeliveryRecord 的兼容性边界。',
      },
    ];

    for (const sc of scenarios) {
      let fullTotal = 0;
      let dedupTotal = 0;
      let resends = 0;
      let droppedTotal = 0;
      let truncatedTotal = 0;
      let staticDelivery: StaticDeliveryRecord | undefined;
      const msgs: Message[] = [];

      for (let i = 1; i <= 20; i += 1) {
        msgs.push({
          id: `u-${i}`,
          seq: i * 2 - 1,
          role: 'user',
          senderId: 'user',
          senderName: 'You',
          content: sc.userBody,
          timestamp: 1000 + i,
        });
        const common = {
          agent: codexAgent,
          allAgents: [codexAgent, peer],
          messages: msgs,
          lastSeenSeq: i === 1 ? 0 : (i - 1) * 2,
          hasNativeSession: i > 1,
          permissionMode: 'full' as const,
          projectMemory: sc.memory,
          scenario: 'free-pass' as const,
          budgetChars: 24_000,
          remainingHops: 3,
          supportsNativeResume: true,
          sessionState: (i === 1 ? 'fresh' : 'resumed') as 'fresh' | 'resumed',
          sessionId: i === 1 ? undefined : 'sess-bench',
          currentSessionId: i === 1 ? undefined : 'sess-bench',
        };
        const fullRes = assembleTurnPrompts({ ...common, nativeContextDedup: false });
        const dedupRes = assembleTurnPrompts({
          ...common,
          nativeContextDedup: true,
          staticDelivery,
        });
        fullTotal += fullRes.summary.promptChars;
        dedupTotal += dedupRes.summary.promptChars;
        droppedTotal += dedupRes.summary.droppedMessages;
        truncatedTotal += dedupRes.summary.truncatedMessages;
        if (dedupRes.summary.staticAction !== 'skip') resends += 1;

        staticDelivery = {
          sessionId: 'sess-bench',
          digest: dedupRes.staticDecision.digest,
          skips: dedupRes.staticDecision.nextSkipsOnSuccess,
          hadProjectMemory: dedupRes.staticDecision.hasProjectMemory,
          hadPinnedBrief: dedupRes.staticDecision.hasPinnedBrief,
          hadCompaction: dedupRes.staticDecision.hasCompaction,
        };
        msgs.push({
          id: `a-${i}`,
          seq: i * 2,
          role: 'agent',
          senderId: codexAgent.id,
          senderName: codexAgent.name,
          content: '收到',
          timestamp: 1500 + i,
        });
      }

      expect(resends).toBe(4);
      expect(dedupTotal).toBeLessThan(fullTotal);
      expect(droppedTotal).toBe(0);
      expect(truncatedTotal).toBe(0);
    }
  });

  it('keeps dynamic rules, hops, pinnedBrief, and emits explicit removal/revocation notices only when enabled', async () => {
    const cwd = makeTempDir('bs-dedup-dynamic-');
    mkdirSync(join(cwd, '.brainstormic'), { recursive: true });
    writeFileSync(join(cwd, '.brainstormic', 'memory.md'), '初始记忆：禁止引入外部数据库。', 'utf-8');

    const codexAgent = makeAgent({ id: 'codex', name: 'astra', adapter: 'codex', aliases: ['@codex'] });
    const peer = makeAgent({ id: 'agy', name: '氖基米', adapter: 'agy', aliases: ['@氖基米'] });
    const prompts: string[] = [];

    const room = new BrainstormRoom({
      config: {
        ...DEFAULT_CONFIG,
        permissionMode: 'full',
        allowEdit: true,
        nativeContextDedup: true,
        maxAutoHops: 2,
        fallbackTarget: 'first',
        agents: [codexAgent, peer],
      },
      adapters: new Map<AdapterKind, AgentAdapter>([
        [
          'codex',
          new ControlledAdapter('codex', (req) => {
            prompts.push(req.prompt);
            return { sessionId: 'dyn-thread-1', reply: '明白' };
          }),
        ],
      ]),
      cwd,
      store: new SessionStore(cwd),
    });

    room.setPinnedBrief('硬约束：必须保持只读安全。');
    await room.sendUserMessage('@codex 第一轮');
    expect(prompts[0]).toContain('初始记忆：禁止引入外部数据库。');
    expect(prompts[0]).toContain('硬约束：必须保持只读安全。');

    // Second turn: skip static, but pinnedBrief and dynamic scenario rules must still appear
    await room.sendUserMessage('@codex 第二轮');
    expect(prompts[1]).not.toContain('初始记忆：禁止引入外部数据库。');
    expect(prompts[1]).toContain('硬约束：必须保持只读安全。');
    expect(prompts[1]).toContain('协作与传球规范：');

    // Clear pinnedBrief: resumed skip turn must emit explicit revocation notice once, then stop emitting it
    room.setPinnedBrief('');
    await room.sendUserMessage('@codex 第三轮');
    expect(prompts[2]).toContain('[钉住的讨论背景与硬约束已撤销]');

    await room.sendUserMessage('@codex 第四轮');
    expect(prompts[3]).not.toContain('[钉住的讨论背景与硬约束已撤销]');

    // Modify memory -> digest changes -> immediate full resend
    writeFileSync(join(cwd, '.brainstormic', 'memory.md'), '更新记忆：新增缓存约束。', 'utf-8');
    await room.sendUserMessage('@codex 第五轮');
    expect(prompts[4]).toContain('更新记忆：新增缓存约束。');
    expect((room.getMessages().filter((m) => m.role === 'agent')[4]!.meta?.diagnostics as TurnDiagnostics).promptSummary?.staticAction).toBe('full');

    // Remove memory -> digest changes -> full + removal notice
    writeFileSync(join(cwd, '.brainstormic', 'memory.md'), '', 'utf-8');
    await room.sendUserMessage('@codex 第六轮');
    expect(prompts[5]).toContain('[项目级长期记忆已移除]');

    // Permission change resets native session -> full resend
    room.setPermissionMode('read-only');
    await room.sendUserMessage('@codex 第七轮');
    expect(prompts[6]).toContain('只读安全模式 (READ-ONLY)');
    expect(prompts[6]).toContain('你的角色定位：');

    // Verify nativeContextDedup=false preserves byte-identical output even when pinnedBrief goes from present to absent
    const baseInput = {
      agent: codexAgent,
      allAgents: [codexAgent, peer],
      messages: [{ id: 'm1', seq: 1, role: 'user', senderId: 'user', senderName: 'You', content: 'hi', timestamp: 1 } satisfies Message],
      lastSeenSeq: 0,
      hasNativeSession: true,
      permissionMode: 'full' as const,
      scenario: 'free-pass' as const,
      budgetChars: 24_000,
      supportsNativeResume: true,
      currentSessionId: 's-1',
      staticDelivery: {
        sessionId: 's-1',
        digest: 'abc',
        skips: 0,
        hadPinnedBrief: true,
        hadProjectMemory: true,
      },
    };
    const disabledWithoutBrief = assemblePrompt({ ...baseInput, nativeContextDedup: false, pinnedBrief: '' });
    const disabledBaseline = assemblePrompt({
      ...baseInput,
      nativeContextDedup: false,
      pinnedBrief: '',
      staticDelivery: undefined,
    });
    expect(disabledWithoutBrief).toBe(disabledBaseline);
    expect(disabledWithoutBrief).not.toContain('[钉住的讨论背景与硬约束已撤销]');
  });

  it('invalidates skip eligibility on failures (with and without usage), aborts, empty replies, self-heal, and unexpected session ID switches', async () => {
    const cwd = makeTempDir('bs-dedup-errors-');
    mkdirSync(join(cwd, '.brainstormic'), { recursive: true });
    writeFileSync(join(cwd, '.brainstormic', 'memory.md'), '容错记忆文本', 'utf-8');
    const store = new SessionStore(cwd);

    const codexAgent = makeAgent({ id: 'codex', name: 'astra', adapter: 'codex', aliases: ['@codex'] });
    const prompts: string[] = [];
    const plans: TurnPlan[] = [
      // 1. Cold start succeeds -> bind thread-A
      { sessionId: 'thread-A', reply: 'r1', usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100, cumulative: true } },
      // 2. Resumed turn fails WITHOUT usage -> must still clear skip eligibility!
      { sessionId: 'thread-A', fail: 'upstream error no usage' },
      // 3. Next turn must refresh full static sections (not skip!)
      { sessionId: 'thread-A', reply: 'r3', usage: { inputTokens: 2000, outputTokens: 100, totalTokens: 2100, cumulative: true } },
      // 4. Resumed turn returns empty reply WITH cumulative usage -> preserve baseline, clear skip eligibility
      { sessionId: 'thread-A', empty: true, usage: { inputTokens: 2400, outputTokens: 0, totalTokens: 2400, cumulative: true } },
      // 5. Next turn must refresh full static sections, and cumulative delta uses 2400 baseline!
      { sessionId: 'thread-A', reply: 'r5', usage: { inputTokens: 3000, outputTokens: 150, totalTokens: 3150, cumulative: true } },
      // 6. Self-heal test: invalid session on attempt 0 -> retry attempt 1 unbound -> bind thread-B
      { sessionId: 'thread-A', fail: 'Session not found' },
      { sessionId: 'thread-B', reply: 'r6-healed' },
      // 7. Unexpected session switch on resumed turn (expected thread-B, got thread-C) -> warn notice & clear staticDelivery
      { sessionId: 'thread-C', reply: 'r7-switched' },
      // 8. Next turn on thread-C must send full static sections (since staticDelivery was discarded)
      { sessionId: 'thread-C', reply: 'r8-full' },
    ];

    let planIdx = 0;
    const notices: string[] = [];
    const room = new BrainstormRoom({
      config: {
        ...DEFAULT_CONFIG,
        nativeContextDedup: true,
        fallbackTarget: 'first',
        agents: [codexAgent],
      },
      adapters: new Map<AdapterKind, AgentAdapter>([
        [
          'codex',
          new ControlledAdapter('codex', (req) => {
            prompts.push(req.prompt);
            return plans[planIdx++]!;
          }),
        ],
      ]),
      cwd,
      store,
    });
    room.onEvent((ev) => {
      if (ev.type === 'notice') notices.push(ev.text);
    });

    await room.sendUserMessage('@codex 1');
    await room.sendUserMessage('@codex 2'); // fails no usage
    await room.sendUserMessage('@codex 3'); // must refresh!
    await room.sendUserMessage('@codex 4'); // empty with usage
    await room.sendUserMessage('@codex 5'); // must refresh!
    await room.sendUserMessage('@codex 6'); // self-heal (2 attempts)
    await room.sendUserMessage('@codex 7'); // unexpected switch thread-B -> thread-C
    await room.sendUserMessage('@codex 8'); // full after switch

    const agentMsgs = room.getMessages().filter((m) => m.role === 'agent');
    const summaryAt = (i: number) => (agentMsgs[i]!.meta?.diagnostics as TurnDiagnostics).promptSummary!;

    expect(summaryAt(0).staticAction).toBe('full');
    expect(summaryAt(1).staticAction).toBe('skip'); // attempted skip on turn 2, then failed
    expect(summaryAt(2).staticAction).toBe('refresh'); // cleared skip eligibility on no-usage failure!
    expect(prompts[2]).toContain('容错记忆文本');

    expect(summaryAt(3).staticAction).toBe('skip'); // turn 4 empty
    expect(summaryAt(4).staticAction).toBe('refresh'); // cleared skip eligibility on empty reply!
    expect(prompts[4]).toContain('容错记忆文本');
    expect(agentMsgs[4]!.meta?.usage).toEqual({ inputTokens: 600, outputTokens: 150, totalTokens: 750 });

    // Turn 6 self-healed across 2 attempts: promptAttempts records both, totalPromptChars is sum
    const diag5 = agentMsgs[5]!.meta?.diagnostics as TurnDiagnostics;
    expect(summaryAt(5).sessionState).toBe('unbound');
    expect(summaryAt(5).staticAction).toBe('full');
    expect(summaryAt(5).attemptCount).toBe(2);
    expect(diag5.promptAttempts).toHaveLength(2);
    expect(summaryAt(5).totalPromptChars).toBe(
      diag5.promptAttempts![0]!.promptChars + diag5.promptAttempts![1]!.promptChars,
    );

    // Turn 7 switched thread-B -> thread-C
    expect(notices.some((n) => n.includes('线程 ID 发生意外变更'))).toBe(true);
    // Turn 8 must send full static sections (not skip)
    expect(summaryAt(7).staticAction).toBe('full');
    expect(summaryAt(7).staticReason).toBe('no_prior_delivery');
    expect(prompts[8]).toContain('容错记忆文本');

    // Never leak digest or full memory or full sessionId into diagnostics or JSONL diagnostics
    const serializedDiags = JSON.stringify(agentMsgs.map((m) => m.meta?.diagnostics));
    expect(serializedDiags).not.toContain('容错记忆文本');
    expect(serializedDiags).not.toContain(computeStaticContextDigest({
      agent: codexAgent,
      allAgents: [codexAgent],
      messages: [],
      lastSeenSeq: 0,
      hasNativeSession: false,
      permissionMode: 'full',
      projectMemory: '容错记忆文本',
      scenario: 'free-pass',
      budgetChars: 24_000,
    }));
  });

  it('keeps unverified CLIs, HTTP adapters, and stateless adapters on full send with savedChars=0, and isolates primary/observer/aside slots', async () => {
    const cwd = makeTempDir('bs-dedup-isolation-');
    mkdirSync(join(cwd, '.brainstormic'), { recursive: true });
    writeFileSync(join(cwd, '.brainstormic', 'memory.md'), '隔离测试记忆', 'utf-8');
    const store = new SessionStore(cwd);

    const claudeAgent = makeAgent({ id: 'claude', name: 'Claude', adapter: 'claude', aliases: ['@claude'] });
    const httpAgent = makeAgent({ id: 'http', name: 'HTTP', adapter: 'anthropic-api', aliases: ['@http'] });
    const codexAgent = makeAgent({ id: 'codex', name: 'Codex', adapter: 'codex', aliases: ['@codex'] });

    const claudePrompts: string[] = [];
    const httpRequests: AdapterInvokeRequest[] = [];
    const codexPrompts: string[] = [];

    const room = new BrainstormRoom({
      config: {
        ...DEFAULT_CONFIG,
        nativeContextDedup: true,
        fallbackTarget: 'first',
        agents: [claudeAgent, httpAgent, codexAgent],
      },
      adapters: new Map<AdapterKind, AgentAdapter>([
        [
          'claude',
          new ControlledAdapter('claude', (req) => {
            claudePrompts.push(req.prompt);
            return { sessionId: 'claude-1', reply: 'c-ok' };
          }),
        ],
        [
          'anthropic-api',
          new ControlledAdapter(
            'anthropic-api',
            (req) => {
              httpRequests.push(req);
              return { reply: 'h-ok' };
            },
            { supportsReadOnly: true, supportsMidTurnInbox: false, supportsNativeResume: false },
          ),
        ],
        [
          'codex',
          new ControlledAdapter('codex', (req) => {
            codexPrompts.push(req.prompt);
            return { sessionId: 'codex-1', reply: 'x-ok' };
          }),
        ],
      ]),
      cwd,
      store,
    });

    await room.sendUserMessage('@claude turn1');
    await room.sendUserMessage('@claude turn2');
    await room.sendUserMessage('@http turn1');
    await room.sendUserMessage('@http turn2');

    const claudeMsgs = room.getMessages().filter((m) => m.senderId === 'claude');
    const httpMsgs = room.getMessages().filter((m) => m.senderId === 'http');

    expect((claudeMsgs[1]!.meta?.diagnostics as TurnDiagnostics).promptSummary).toMatchObject({
      staticAction: 'disabled',
      staticReason: 'adapter_unverified',
      savedChars: 0,
    });
    expect(claudePrompts[1]).toContain('隔离测试记忆');

    expect((httpMsgs[1]!.meta?.diagnostics as TurnDiagnostics).promptSummary).toMatchObject({
      contextMode: 'structured-http',
      staticAction: 'disabled',
      staticReason: 'structured_http',
      savedChars: 0,
    });
    expect(httpRequests[1]!.structuredPrompt?.system).toContain('隔离测试记忆');
    expect(httpRequests[1]!.structuredPrompt?.messages[0]?.role).toBe('user');

    // Legacy JSONL without staticDelivery reloads cleanly, sends full on first turn after reload, then skips
    await room.sendUserMessage('@codex turn1');
    const sessionId = room.sessionId;
    const rawJsonl = readFileSync(store.getSessionPath(sessionId), 'utf-8');
    // Strip staticDelivery from persisted JSONL to simulate a legacy record
    const legacyJsonl = rawJsonl.replace(/,"staticDelivery":\{[^}]+\}/g, '');
    writeFileSync(store.getSessionPath(sessionId), legacyJsonl, 'utf-8');

    const reloadedRecord = store.loadSession(sessionId)!;
    const reloadedPrompts: string[] = [];
    const reloadedRoom = new BrainstormRoom({
      config: {
        ...DEFAULT_CONFIG,
        nativeContextDedup: true,
        fallbackTarget: 'first',
        agents: [claudeAgent, httpAgent, codexAgent],
      },
      adapters: new Map<AdapterKind, AgentAdapter>([
        [
          'codex',
          new ControlledAdapter('codex', (req) => {
            reloadedPrompts.push(req.prompt);
            return { sessionId: 'codex-1', reply: 'reloaded-ok' };
          }),
        ],
      ]),
      cwd,
      store,
      existingSession: reloadedRecord,
    });

    await reloadedRoom.sendUserMessage('@codex after-reload-1');
    await reloadedRoom.sendUserMessage('@codex after-reload-2');

    const reloadedCodexMsgs = reloadedRoom.getMessages().filter((m) => m.senderId === 'codex');
    const sReload1 = (reloadedCodexMsgs[1]!.meta?.diagnostics as TurnDiagnostics).promptSummary!;
    const sReload2 = (reloadedCodexMsgs[2]!.meta?.diagnostics as TurnDiagnostics).promptSummary!;
    expect(sReload1.staticAction).toBe('full');
    expect(sReload1.staticReason).toBe('no_prior_delivery');
    expect(sReload2.staticAction).toBe('skip');
    expect(reloadedPrompts[0]).toContain('隔离测试记忆');
    expect(reloadedPrompts[1]).not.toContain('隔离测试记忆');

    // Fork clears agentStates -> fresh full send on fork
    const forked = store.forkSession(sessionId, reloadedCodexMsgs[2]!.seq)!;
    expect(forked.agentStates).toEqual({});

    // Turning nativeContextDedup off clears staticDelivery on next turn; re-enabling sends full first
    reloadedRoom.getConfig().nativeContextDedup = false;
    await reloadedRoom.sendUserMessage('@codex dedup-off');
    expect(reloadedPrompts[2]).toContain('隔离测试记忆');
    reloadedRoom.getConfig().nativeContextDedup = true;
    await reloadedRoom.sendUserMessage('@codex dedup-re-enabled');
    expect(reloadedPrompts[3]).toContain('隔离测试记忆');
    const sReenabled = (
      reloadedRoom.getMessages().filter((m) => m.senderId === 'codex')[4]!.meta?.diagnostics as TurnDiagnostics
    ).promptSummary!;
    expect(sReenabled.staticAction).toBe('full');
    expect(sReenabled.staticReason).toBe('no_prior_delivery');

    // Pure unit check on assembleStructuredPrompt keeps alternating user/assistant turns
    const sp = assembleStructuredPrompt({
      agent: httpAgent,
      allAgents: [httpAgent, codexAgent],
      messages: [
        { id: '1', seq: 1, role: 'user', senderId: 'user', senderName: 'You', content: 'Q1', timestamp: 1 },
        { id: '2', seq: 2, role: 'agent', senderId: 'http', senderName: 'HTTP', content: 'A1', timestamp: 2 },
      ],
      lastSeenSeq: 0,
      hasNativeSession: false,
      permissionMode: 'read-only',
      scenario: 'free-pass',
      budgetChars: 10_000,
      nativeContextDedup: true,
    });
    expect(sp.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
  });

  it('isolates primary/observer/aside slots, clears skip eligibility on abort, and invalidates on compactSession and member roster changes', async () => {
    const cwd = makeTempDir('bs-dedup-slots-');
    mkdirSync(join(cwd, '.brainstormic'), { recursive: true });
    writeFileSync(join(cwd, '.brainstormic', 'memory.md'), '槽位隔离记忆', 'utf-8');
    const store = new SessionStore(cwd);

    const codexA = makeAgent({ id: 'codex-a', name: 'CodexA', adapter: 'codex', aliases: ['@codexa'] });
    const agyB = makeAgent({ id: 'agy-b', name: 'AgyB', adapter: 'agy', aliases: ['@agyb'] });

    let releaseWriter!: () => void;
    let writerCall = 0;
    const codexPrompts: string[] = [];
    const agyPrompts: string[] = [];

    const codexAdapter: AgentAdapter = {
      kind: 'codex',
      capabilities: { supportsReadOnly: true, supportsMidTurnInbox: true, supportsNativeResume: true },
      async checkAvailable() {
        return { ok: true };
      },
      async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
        codexPrompts.push(req.prompt);
        writerCall += 1;
        if (writerCall === 2) {
          // Hold write lease on turn 2 so AgyB enters observer slot concurrently
          await new Promise<void>((resolve) => {
            releaseWriter = resolve;
          });
          if (req.signal.aborted) return;
        }
        yield { type: 'session_init', sessionId: `codex-prim-${req.sessionId ?? 'new'}` };
        yield { type: 'text_delta', text: 'a-ok' };
        yield { type: 'done', finalText: 'a-ok' };
      },
    };

    const agyAdapter: AgentAdapter = {
      kind: 'agy',
      capabilities: { supportsReadOnly: true, supportsMidTurnInbox: true, supportsNativeResume: true },
      async checkAvailable() {
        return { ok: true };
      },
      async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
        agyPrompts.push(req.prompt);
        const id = req.permissionMode === 'read-only' ? 'agy-observer-1' : 'agy-primary-1';
        yield { type: 'session_init', sessionId: id };
        yield { type: 'text_delta', text: 'b-ok' };
        yield { type: 'done', finalText: 'b-ok' };
      },
    };

    const room = new BrainstormRoom({
      config: {
        ...DEFAULT_CONFIG,
        permissionMode: 'full',
        allowEdit: true,
        nativeContextDedup: true,
        fallbackTarget: 'first',
        agents: [codexA, agyB],
      },
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['codex', codexAdapter],
        ['agy', agyAdapter],
      ]),
      cwd,
      store,
    });

    room.setPinnedBrief('核心约束XYZ');

    // AgyB turn 1 on primary -> full (binds agy-primary-1)
    await room.sendUserMessage('@agyb primary-1');
    // AgyB turn 2 on primary -> skip
    await room.sendUserMessage('@agyb primary-2');

    // CodexA turn 1 on primary -> full (binds codex-prim-new)
    await room.sendUserMessage('@codexa prim-1');

    // Start CodexA turn 2 (holds write lease) and invoke AgyB concurrently (observer slot!)
    const slowP = room.dispatchUserMessage('@codexa hold-lease');
    await new Promise((r) => setTimeout(r, 30));
    await room.dispatchUserMessage('@agyb observer-1');
    await room.dispatchUserMessage('@agyb observer-2');
    releaseWriter();
    await slowP;

    const agyMsgs = room.getMessages().filter((m) => m.senderId === 'agy-b');
    const agySum = (i: number) => (agyMsgs[i]!.meta?.diagnostics as TurnDiagnostics).promptSummary!;
    expect(agySum(0).staticAction).toBe('full');
    expect(agySum(0).pinnedBriefChars).toBe('核心约束XYZ'.length);
    expect(agySum(1).staticAction).toBe('skip');
    // Observer slot starts fresh ('full' on observer-1, 'skip' on observer-2)
    expect(agySum(2).staticAction).toBe('full');
    expect(agySum(3).staticAction).toBe('skip');
    // Primary slot was NOT overwritten by observer slot -> next primary turn still skips!
    await room.sendUserMessage('@agyb primary-3');
    expect((room.getMessages().filter((m) => m.senderId === 'agy-b')[4]!.meta?.diagnostics as TurnDiagnostics).promptSummary?.staticAction).toBe('skip');

    // compactSession resets all slots -> next turn sends full with compaction milestone
    const compaction = await room.compactSession('codex-a');
    expect(compaction).not.toBeNull();
    await room.sendUserMessage('@agyb after-compact');
    const afterCompactSum = (
      room.getMessages().filter((m) => m.senderId === 'agy-b').at(-1)!.meta?.diagnostics as TurnDiagnostics
    ).promptSummary!;
    expect(afterCompactSum.staticAction).toBe('full');
    expect(afterCompactSum.sessionState).toBe('fresh');

    // Removing CodexA from room changes AgyB's teammate roster digest -> full resend
    await room.sendUserMessage('@agyb skip-after-compact');
    expect(
      (room.getMessages().filter((m) => m.senderId === 'agy-b').at(-1)!.meta?.diagnostics as TurnDiagnostics).promptSummary?.staticAction,
    ).toBe('skip');
    room.setRoomMembers(['agy-b']);
    await room.sendUserMessage('@agyb roster-changed');
    const afterRosterSum = (
      room.getMessages().filter((m) => m.senderId === 'agy-b').at(-1)!.meta?.diagnostics as TurnDiagnostics
    ).promptSummary!;
    expect(afterRosterSum.staticAction).toBe('full');
    expect(afterRosterSum.staticReason).toBe('digest_changed');
  });

  it('clears skip eligibility when an active resumed turn is aborted', async () => {
    const cwd = makeTempDir('bs-dedup-abort-');
    mkdirSync(join(cwd, '.brainstormic'), { recursive: true });
    writeFileSync(join(cwd, '.brainstormic', 'memory.md'), '中止恢复记忆', 'utf-8');
    const store = new SessionStore(cwd);
    const codexAgent = makeAgent({ id: 'codex', name: 'Codex', adapter: 'codex', aliases: ['@codex'] });
    const prompts: string[] = [];

    let call = 0;
    const room = new BrainstormRoom({
      config: {
        ...DEFAULT_CONFIG,
        nativeContextDedup: true,
        fallbackTarget: 'first',
        agents: [codexAgent],
      },
      adapters: new Map<AdapterKind, AgentAdapter>([
        [
          'codex',
          new ControlledAdapter('codex', (req) => {
            prompts.push(req.prompt);
            call += 1;
            if (call === 2) {
              return { sessionId: 'abort-thread-1', hangUntilAbort: true };
            }
            return { sessionId: 'abort-thread-1', reply: `ok-${call}` };
          }),
        ],
      ]),
      cwd,
      store,
    });

    await room.sendUserMessage('@codex turn-1');
    const p2 = room.sendUserMessage('@codex turn-2-will-abort');
    await new Promise((r) => setTimeout(r, 30));
    room.abortCurrentWave({ agentId: 'codex' });
    await p2;

    await room.sendUserMessage('@codex turn-3-after-abort');
    const msgs = room.getMessages().filter((m) => m.senderId === 'codex');
    const sum3 = (msgs[2]!.meta?.diagnostics as TurnDiagnostics).promptSummary!;
    expect(sum3.staticAction).toBe('refresh');
    expect(sum3.staticReason).toBe('prior_turn_incomplete');
    expect(prompts[2]).toContain('中止恢复记忆');
  });
});
