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
  AgentConfig,
  AgentEvent,
  BrainstormConfig,
  RoomEvent,
  VoteResult,
} from '../src/core/types.js';

interface ScriptStep {
  readonly sessionId?: string;
  readonly reply?: string;
  readonly partialBeforeFail?: string;
  readonly fail?: string;
  readonly tools?: readonly string[];
  readonly throwErr?: string;
}

class ScriptedPhase2BAdapter implements AgentAdapter {
  readonly requests: AdapterInvokeRequest[] = [];
  private idx = 0;

  constructor(
    readonly kind: AdapterKind,
    private readonly script: (req: AdapterInvokeRequest, callIndex: number) => ScriptStep,
  ) {}

  async checkAvailable(): Promise<AdapterHealth> {
    return { ok: true };
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    this.requests.push(req);
    const step = this.script(req, ++this.idx);
    if (step.sessionId) {
      yield { type: 'session_init', sessionId: step.sessionId };
    }
    for (const toolName of step.tools ?? []) {
      yield { type: 'tool_use', toolName };
    }
    if (step.partialBeforeFail) {
      yield { type: 'text_delta', text: step.partialBeforeFail };
    }
    if (step.throwErr) {
      throw new Error(step.throwErr);
    }
    if (step.fail) {
      yield { type: 'error', message: step.fail };
      return;
    }
    yield { type: 'text_delta', text: step.reply ?? 'ok' };
    yield { type: 'done', finalText: step.reply ?? 'ok' };
  }
}

function makeAgents(ids: readonly string[], overrides?: Partial<AgentConfig>): AgentConfig[] {
  return DEFAULT_CONFIG.agents
    .filter((a) => ids.includes(a.id))
    .map((a) => ({ ...a, enabled: true, aliases: [...a.aliases], ...overrides }));
}

function withTempStore(fn: (cwd: string, store: SessionStore) => Promise<void>): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), 'brainstormic-p2b-'));
  return fn(cwd, new SessionStore(cwd)).finally(() => {
    rmSync(cwd, { recursive: true, force: true });
  });
}

describe('Phase 2B: NativeSessionBinding, conditional self-healing, roundtable gate & vote integrity', () => {
  it('stores NativeSessionBinding and invalidates stale session across model/permission/cwd changes or missing binding', async () => {
    await withTempStore(async (cwd, store) => {
      const claude = new ScriptedPhase2BAdapter('claude', (_req, idx) => ({
        sessionId: `claude-sess-${idx}`,
        reply: `REPLY_${idx}`,
      }));
      const cfg: BrainstormConfig = {
        ...DEFAULT_CONFIG,
        permissionMode: 'read-only',
        allowEdit: false,
        agents: makeAgents(['claude'], { model: 'claude-sonnet-4-6' }),
      };

      const room1 = new BrainstormRoom({
        config: cfg,
        adapters: new Map([['claude', claude]]),
        cwd,
        store,
      });
      await room1.sendUserMessage('@claude 第一轮');

      const saved1 = store.loadSession(room1.sessionId)!;
      expect(saved1.agentStates['claude']?.binding).toMatchObject({
        sessionId: 'claude-sess-1',
        adapter: 'claude',
        model: 'claude-sonnet-4-6',
        cwd,
        permissionMode: 'read-only',
      });

      // Reload with changed model -> binding mismatch must drop sessionId and resend full context
      const cfgModelChanged: BrainstormConfig = {
        ...cfg,
        agents: makeAgents(['claude'], { model: 'claude-opus-4-6' }),
      };
      const room2 = new BrainstormRoom({
        config: cfgModelChanged,
        adapters: new Map([['claude', claude]]),
        cwd,
        store,
        existingSession: saved1,
      });
      await room2.sendUserMessage('@claude 换模型了');

      expect(claude.requests[1]?.sessionId).toBeUndefined();
      expect(claude.requests[1]?.prompt).toContain('第一轮');
      expect(claude.requests[1]?.prompt).toContain('REPLY_1');

      // Reload with changed permissionMode (e.g. CLI --permission full override) -> must reset binding
      const saved2 = store.loadSession(room1.sessionId)!;
      const room3 = new BrainstormRoom({
        config: { ...cfgModelChanged, permissionMode: 'full', allowEdit: true },
        adapters: new Map([['claude', claude]]),
        cwd,
        store,
        existingSession: saved2,
      });
      await room3.sendUserMessage('@claude 提权后');
      expect(claude.requests[2]?.sessionId).toBeUndefined();
      expect(claude.requests[2]?.prompt).toContain('换模型了');

      // Legacy agentState without binding -> must reset rather than blindly resume
      const legacyRecord = store.loadSession(room1.sessionId)!;
      legacyRecord.agentStates['claude'] = { sessionId: 'legacy-unverified-sess', lastSeenSeq: 99 };
      const room4 = new BrainstormRoom({
        config: { ...cfgModelChanged, permissionMode: 'full', allowEdit: true },
        adapters: new Map([['claude', claude]]),
        cwd,
        store,
        existingSession: legacyRecord,
      });
      await room4.sendUserMessage('@claude 旧日志会话');
      expect(claude.requests[3]?.sessionId).toBeUndefined();
      expect(claude.requests[3]?.prompt).toContain('第一轮');
    });
  });

  it('auto-heals expired session once with full context when zero tools and zero output occurred', async () => {
    await withTempStore(async (cwd, store) => {
      const claude = new ScriptedPhase2BAdapter('claude', (_req, idx) => {
        if (idx === 1) return { sessionId: 'stale-sess', reply: 'FIRST_OK' };
        if (idx === 2) return { fail: 'No conversation found with session ID: stale-sess' };
        return { sessionId: 'fresh-sess', reply: 'HEALED_OK' };
      });
      const room = new BrainstormRoom({
        config: { ...DEFAULT_CONFIG, agents: makeAgents(['claude']) },
        adapters: new Map([['claude', claude]]),
        cwd,
        store,
      });
      const events: RoomEvent[] = [];
      room.onEvent((e) => events.push(e));

      await room.sendUserMessage('@claude 第一句');
      await room.sendUserMessage('@claude 第二句');

      // Turn 2 failed on stale session -> healed once inside same turn with full context
      expect(claude.requests).toHaveLength(3);
      expect(claude.requests[1]?.sessionId).toBe('stale-sess');
      expect(claude.requests[2]?.sessionId).toBeUndefined();
      expect(claude.requests[2]?.prompt).toContain('第一句');
      expect(claude.requests[2]?.prompt).toContain('FIRST_OK');
      expect(room.getTurns().map((t) => t.status)).toEqual(['completed', 'completed']);
      expect(store.loadSession(room.sessionId)?.agentStates['claude']?.sessionId).toBe('fresh-sess');
      expect(events.some((e) => e.type === 'notice' && e.text.includes('自动'))).toBe(true);
    });
  });

  it('does NOT auto-retry when tools were used, partial text was emitted, or error is unrelated to session', async () => {
    await withTempStore(async (cwd, store) => {
      // Case A: tools already ran before session error -> must NOT auto-retry
      const withTools = new ScriptedPhase2BAdapter('claude', (_req, idx) =>
        idx === 1
          ? { sessionId: 's1', reply: 'OK1' }
          : { tools: ['Bash'], fail: 'Session expired after command' },
      );
      const roomA = new BrainstormRoom({
        config: { ...DEFAULT_CONFIG, permissionMode: 'full', allowEdit: true, agents: makeAgents(['claude']) },
        adapters: new Map([['claude', withTools]]),
        cwd,
        store,
      });
      await roomA.sendUserMessage('@claude init');
      await roomA.sendUserMessage('@claude risky');
      expect(withTools.requests).toHaveLength(2);
      expect(roomA.getTurns()[1]?.status).toBe('failed');

      // Case B: partial text already emitted -> must NOT auto-retry
      const withPartial = new ScriptedPhase2BAdapter('claude', (_req, idx) =>
        idx === 1
          ? { sessionId: 's2', reply: 'OK1' }
          : { partialBeforeFail: '半截内容', fail: 'Session not found' },
      );
      const roomB = new BrainstormRoom({
        config: { ...DEFAULT_CONFIG, agents: makeAgents(['claude']) },
        adapters: new Map([['claude', withPartial]]),
        cwd,
        store,
      });
      await roomB.sendUserMessage('@claude init');
      await roomB.sendUserMessage('@claude partial');
      expect(withPartial.requests).toHaveLength(2);
      expect(roomB.getTurns()[1]?.status).toBe('failed');

      // Case C: non-session errors (including messages mentioning "session" or "resume") -> must NOT auto-retry
      for (const nonSessionErr of [
        'HTTP 401 Unauthorized',
        'HTTP 401: session authentication failed',
        'resume failed: HTTP 502 Bad Gateway',
        'session request failed: timeout',
      ]) {
        const nonSession = new ScriptedPhase2BAdapter('claude', (_req, idx) =>
          idx === 1 ? { sessionId: 's3', reply: 'OK1' } : { fail: nonSessionErr },
        );
        const roomC = new BrainstormRoom({
          config: { ...DEFAULT_CONFIG, agents: makeAgents(['claude']) },
          adapters: new Map([['claude', nonSession]]),
          cwd,
          store,
        });
        await roomC.sendUserMessage('@claude init');
        await roomC.sendUserMessage('@claude auth');
        expect(nonSession.requests, nonSessionErr).toHaveLength(2);
        expect(roomC.getTurns()[1]?.status, nonSessionErr).toBe('failed');
      }
    });
  });

  it('halts roundtable before Phase 2 when fewer than 2 participants complete Phase 1, and discloses partial absences', async () => {
    // 1) 3 participants, 2 fail in Phase 1 -> must halt before Phase 2 & 3
    const claudeOk = new ScriptedPhase2BAdapter('claude', () => ({ reply: 'CLAUDE_P1' }));
    const codexFail = new ScriptedPhase2BAdapter('codex', () => ({ fail: 'codex boom' }));
    const geminiFail = new ScriptedPhase2BAdapter('gemini', () => ({ fail: 'gemini boom' }));

    const roomHalted = new BrainstormRoom({
      config: { ...DEFAULT_CONFIG, agents: makeAgents(['claude', 'codex', 'gemini']) },
      adapters: new Map([
        ['claude', claudeOk],
        ['codex', codexFail],
        ['gemini', geminiFail],
      ]),
      cwd: process.cwd(),
    });

    await roomHalted.runRoundtable('门禁测试');
    expect(claudeOk.requests).toHaveLength(1); // never enters Phase 2 or Phase 3
    expect(roomHalted.getMessages().some((m) => m.phase === 'roundtable:aborted')).toBe(true);

    // 2) 3 participants, 1 fails in Phase 1 (default synthesizer claude fails), 2 succeed -> continues with healthy synthesizer & discloses absence
    const claudeBroken = new ScriptedPhase2BAdapter('claude', () => ({ fail: 'claude down' }));
    const codexHealthy = new ScriptedPhase2BAdapter('codex', (_req, idx) => ({ reply: `CODEX_${idx}` }));
    const geminiHealthy = new ScriptedPhase2BAdapter('gemini', (_req, idx) => ({ reply: `GEMINI_${idx}` }));

    const roomPartial = new BrainstormRoom({
      config: { ...DEFAULT_CONFIG, agents: makeAgents(['claude', 'codex', 'gemini']) },
      adapters: new Map([
        ['claude', claudeBroken],
        ['codex', codexHealthy],
        ['gemini', geminiHealthy],
      ]),
      cwd: process.cwd(),
    });

    await roomPartial.runRoundtable('部分缺席测试');
    // Phase 3 should fall back to a healthy participant (codex) and disclose Claude's absence
    expect(codexHealthy.requests).toHaveLength(3);
    expect(codexHealthy.requests[2]?.prompt).toContain('Claude');
    expect(codexHealthy.requests[2]?.prompt).toContain('缺席');
    expect(roomPartial.getMessages().some((m) => m.content.includes('CODEX_3'))).toBe(true);
  });

  it('tallies duplicate-name voters by agentId and discloses failed voters in runVote', async () => {
    const alex1: AgentConfig = {
      id: 'alex-1',
      name: 'Alex',
      adapter: 'claude',
      aliases: ['@alex1'],
      role: 'r1',
      enabled: true,
    };
    const alex2: AgentConfig = {
      id: 'alex-2',
      name: 'Alex',
      adapter: 'codex',
      aliases: ['@alex2'],
      role: 'r2',
      enabled: true,
    };
    const failing: AgentConfig = {
      id: 'gemini',
      name: 'Gemini',
      adapter: 'gemini',
      aliases: ['@gemini'],
      role: 'r3',
      enabled: true,
    };

    const room = new BrainstormRoom({
      config: { ...DEFAULT_CONFIG, agents: [alex1, alex2, failing] },
      adapters: new Map([
        ['claude', new ScriptedPhase2BAdapter('claude', () => ({ reply: '选 A [VOTE:A]' }))],
        ['codex', new ScriptedPhase2BAdapter('codex', () => ({ reply: '选 B [VOTE:B]' }))],
        ['gemini', new ScriptedPhase2BAdapter('gemini', () => ({ fail: 'API 503' }))],
      ]),
      cwd: process.cwd(),
    });

    const result: VoteResult | null = await room.runVote('并发方案', ['A', 'B']);
    expect(result).not.toBeNull();
    expect(result?.tally).toEqual({ A: 1, B: 1 });
    expect(Object.keys(result?.votes ?? {})).toHaveLength(2);
    expect(result?.totalParticipants).toBe(3);
    expect(result?.completedCount).toBe(2);
    expect(result?.validVoteCount).toBe(2);
    expect(result?.failedVoters).toEqual([
      { agentId: 'gemini', agentName: 'Gemini', displayName: 'Gemini', reason: 'API 503' },
    ]);

    const summaryMsg = room.getMessages().find((m) => m.phase === 'vote:result');
    expect(summaryMsg?.content).toContain('参与成员：3');
    expect(summaryMsg?.content).toContain('执行失败：1');
    expect(summaryMsg?.content).toContain('Gemini');
    expect(summaryMsg?.content).toContain('有效票支持率 50%');
    expect(summaryMsg?.content).toContain('全体成员支持率 33%');
  });

  it('discloses earlier cross-round absences in multi-round roundtable even when final cross round succeeds', async () => {
    let claudeCall = 0;
    const claude = new ScriptedPhase2BAdapter('claude', () => {
      claudeCall += 1;
      if (claudeCall === 2) return { fail: 'round 1 transient glitch' };
      return { reply: `CLAUDE_${claudeCall}` };
    });
    const codex = new ScriptedPhase2BAdapter('codex', (_req, idx) => ({ reply: `CODEX_${idx}` }));

    const room = new BrainstormRoom({
      config: { ...DEFAULT_CONFIG, agents: makeAgents(['claude', 'codex']) },
      adapters: new Map([
        ['claude', claude],
        ['codex', codex],
      ]),
      cwd: process.cwd(),
    });

    await room.runRoundtable('多轮缺席披露', { crossRounds: 2 });

    const disclosures = room.getMessages().filter((m) => m.phase === 'roundtable:disclosure');
    expect(disclosures).toHaveLength(1);
    expect(disclosures[0]?.content).toContain('第 1 轮');
    expect(disclosures[0]?.content).toContain('Claude');
    expect(disclosures[0]?.content).toContain('后续轮次已恢复');

    const synthesisPrompt = claude.requests.at(-1)?.prompt ?? '';
    expect(synthesisPrompt).toContain('[缺席披露]');
    expect(synthesisPrompt).toContain('第 1 轮');
  });

  it('disambiguates duplicate names across both completed and failed voters in runVote', async () => {
    const alex1: AgentConfig = {
      id: 'claude',
      name: 'Alex',
      adapter: 'claude',
      aliases: ['@alex1'],
      role: 'r1',
      enabled: true,
    };
    const alex2: AgentConfig = {
      id: 'codex',
      name: 'Alex',
      adapter: 'codex',
      aliases: ['@alex2'],
      role: 'r2',
      enabled: true,
    };

    const room = new BrainstormRoom({
      config: { ...DEFAULT_CONFIG, agents: [alex1, alex2] },
      adapters: new Map([
        ['claude', new ScriptedPhase2BAdapter('claude', () => ({ reply: '支持 A [VOTE:A]' }))],
        ['codex', new ScriptedPhase2BAdapter('codex', () => ({ fail: 'offline' }))],
      ]),
      cwd: process.cwd(),
    });

    const result = await room.runVote('同名部分失败', ['A', 'B']);
    expect(Object.keys(result?.votes ?? {})).toEqual(['Alex [claude]']);
    expect(result?.failedVoters?.[0]?.displayName).toBe('Alex [codex]');

    const md = room.getMessages().find((m) => m.phase === 'vote:result')?.content ?? '';
    expect(md).toContain('(Alex [claude])');
    expect(md).toContain('执行失败缺席：Alex [codex] (offline)');
  });
});
