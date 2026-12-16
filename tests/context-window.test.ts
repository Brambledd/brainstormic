import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import {
  assemblePrompt,
  assembleStructuredPrompt,
  assembleTurnPrompts,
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
  Message,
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

const AGENTS: readonly AgentConfig[] = [
  {
    id: 'codex',
    name: 'astra',
    avatar: '🤖',
    adapter: 'codex',
    aliases: ['@codex'],
    role: '工程审查',
    enabled: true,
  },
  {
    id: 'agy',
    name: '氖基米',
    avatar: '🦉',
    adapter: 'agy',
    aliases: ['@氖基米'],
    role: '协同收敛',
    enabled: true,
  },
];

function extractTimelineSection(prompt: string): string {
  const markers = ['[讨论室当前对话记录]\n\n', '[自你上次发言以来，讨论室新增的对话]\n\n'];
  for (const m of markers) {
    const idx = prompt.indexOf(m);
    if (idx === -1) continue;
    const after = prompt.slice(idx + m.length);
    const nextSep = after.indexOf('\n\n---\n\n');
    return nextSep === -1 ? after : after.slice(0, nextSep);
  }
  return '';
}

describe('Phase C: smart windowing for large deltas', () => {
  it('leaves non-overflowing windows unchanged with zero omission notices', () => {
    const messages: Message[] = [
      { id: '1', seq: 1, role: 'user', senderId: 'user', senderName: 'You', content: '开题需求', timestamp: 1 },
      { id: '2', seq: 2, role: 'agent', senderId: 'agy', senderName: '氖基米', content: '初步分析', timestamp: 2 },
      { id: '3', seq: 3, role: 'user', senderId: 'user', senderName: 'You', content: '补充确认', timestamp: 3 },
    ];

    const res = assembleTurnPrompts({
      agent: AGENTS[0]!,
      allAgents: AGENTS,
      messages,
      lastSeenSeq: 0,
      hasNativeSession: false,
      permissionMode: 'read-only',
      scenario: 'free-pass',
      budgetChars: 24_000,
      sessionState: 'fresh',
    });

    expect(res.summary.includedMessages).toBe(3);
    expect(res.summary.droppedMessages).toBe(0);
    expect(res.prompt).not.toContain('已按预算省略');
    expect(res.prompt).toContain('开题需求');
    expect(res.prompt).toContain('初步分析');
    expect(res.prompt).toContain('补充确认');
  });

  it('prioritizes latest message, latest user request, opening prompt, and recent burst in chronological order with exact non-contiguous gap notices', () => {
    const messages: Message[] = [];
    // #1: opening user message
    messages.push({
      id: 'm1',
      seq: 1,
      role: 'user',
      senderId: 'user',
      senderName: 'You',
      content: 'OPENING_TASK_CONSTRAINT_ALPHA',
      timestamp: 1,
    });
    // #2..#10: early agent chatter (will be gap 1)
    for (let s = 2; s <= 10; s += 1) {
      messages.push({
        id: `m${s}`,
        seq: s,
        role: 'agent',
        senderId: 'agy',
        senderName: '氖基米',
        content: `EARLY_MSG_${s}_` + '乙'.repeat(380),
        timestamp: s,
      });
    }
    // #11: latest user instruction in the middle
    messages.push({
      id: 'm11',
      seq: 11,
      role: 'user',
      senderId: 'user',
      senderName: 'You',
      content: 'LATEST_USER_DIRECTIVE_BETA',
      timestamp: 11,
    });
    // #12..#20: later agent replies with long code so #12..#17 are omitted (gap 2) while #18..#20 remain
    for (let s = 12; s <= 20; s += 1) {
      messages.push({
        id: `m${s}`,
        seq: s,
        role: 'agent',
        senderId: 'agy',
        senderName: '氖基米',
        content: `LATER_MSG_${s}_` + '```ts\nconst x = 1;\n```\n' + '丙'.repeat(700),
        timestamp: s,
      });
    }

    const budgetChars = 4000;
    const res = assembleTurnPrompts({
      agent: AGENTS[0]!,
      allAgents: AGENTS,
      messages,
      lastSeenSeq: 0,
      hasNativeSession: false,
      permissionMode: 'read-only',
      scenario: 'free-pass',
      budgetChars,
      sessionState: 'fresh',
    });

    const timeline = extractTimelineSection(res.prompt);
    expect(timeline.length).toBeLessThanOrEqual(budgetChars);
    expect(timeline).toContain('OPENING_TASK_CONSTRAINT_ALPHA');
    expect(timeline).toContain('LATEST_USER_DIRECTIVE_BETA');
    expect(timeline).toContain('LATER_MSG_20_');

    // Chronological ordering: opening -> gap 1 -> latest user -> gap 2 -> latest
    const posOpen = timeline.indexOf('OPENING_TASK_CONSTRAINT_ALPHA');
    const posLatestUser = timeline.indexOf('LATEST_USER_DIRECTIVE_BETA');
    const posLatest = timeline.indexOf('LATER_MSG_20_');
    expect(posOpen).toBeLessThan(posLatestUser);
    expect(posLatestUser).toBeLessThan(posLatest);

    // Two distinct, accurate non-contiguous omission notices
    expect(timeline).toContain('[已按预算省略 9 条记录：#002–#010]');
    const gap2Match = timeline.match(/\[已按预算省略 (\d+) 条记录：#012–#(\d+)\]/);
    expect(gap2Match).not.toBeNull();
    const gap2Count = Number(gap2Match![1]);
    expect(res.summary.droppedMessages).toBe(9 + gap2Count);
    expect(res.summary.includedMessages + res.summary.droppedMessages).toBe(20);
  });

  it('drops opening prompt first when budget is tight, fixes 800-char floor conflict on tiny budgets, and omits notices when they cannot fit', () => {
    const messages: Message[] = [
      {
        id: 'm1',
        seq: 1,
        role: 'user',
        senderId: 'user',
        senderName: 'You',
        content: 'OPENING_SHOULD_DROP_' + '甲'.repeat(600),
        timestamp: 1,
      },
      {
        id: 'm2',
        seq: 2,
        role: 'agent',
        senderId: 'agy',
        senderName: '氖基米',
        content: 'MIDDLE_FILLER_' + '乙'.repeat(600),
        timestamp: 2,
      },
      {
        id: 'm3',
        seq: 3,
        role: 'user',
        senderId: 'user',
        senderName: 'You',
        content: 'LATEST_USER_HEAD_' + '丙'.repeat(200) + '_LATEST_USER_TAIL',
        timestamp: 3,
      },
      {
        id: 'm4',
        seq: 4,
        role: 'agent',
        senderId: 'agy',
        senderName: '氖基米',
        content: 'LATEST_REPLY_HEAD_' + '丁'.repeat(500) + '_LATEST_REPLY_TAIL',
        timestamp: 4,
      },
    ];

    // Tight budget (700 < old 800 floor): must never exceed 700, keeps latest reply & user, drops opening first
    const tightPrompt = assemblePrompt({
      agent: AGENTS[0]!,
      allAgents: AGENTS,
      messages,
      lastSeenSeq: 0,
      hasNativeSession: false,
      permissionMode: 'read-only',
      scenario: 'free-pass',
      budgetChars: 700,
    });
    const tightTimeline = extractTimelineSection(tightPrompt);
    expect(tightTimeline.length).toBeLessThanOrEqual(700);
    expect(tightTimeline).not.toContain('OPENING_SHOULD_DROP_');
    expect(tightTimeline).toContain('LATEST_REPLY_HEAD_');
    expect(tightTimeline).toContain('LATEST_REPLY_TAIL');

    // Ultra-tiny budget (100 chars): prioritizes latest body, fits <= 100 chars, omits notice from prompt, keeps droppedMessages accurate
    const tinyRes = assembleTurnPrompts({
      agent: AGENTS[0]!,
      allAgents: AGENTS,
      messages,
      lastSeenSeq: 0,
      hasNativeSession: false,
      permissionMode: 'read-only',
      scenario: 'free-pass',
      budgetChars: 100,
      sessionState: 'fresh',
    });
    const tinyTimeline = extractTimelineSection(tinyRes.prompt);
    expect(tinyTimeline.length).toBeLessThanOrEqual(100);
    expect(tinyTimeline).toContain('LATEST_REPLY_HEAD_');
    expect(tinyTimeline).not.toContain('[已按预算省略 ');
    expect(tinyRes.summary.includedMessages).toBe(1);
    expect(tinyRes.summary.droppedMessages).toBe(3);
  });

  it('never resurrects blind-isolated, failed, canceled, compacted, or already-delivered messages during overflow', () => {
    const messages: Message[] = [
      { id: '1', seq: 1, role: 'user', senderId: 'user', senderName: 'You', content: 'COMPACTED_OPENING_SECRET', timestamp: 1 },
      { id: '2', seq: 2, role: 'agent', senderId: 'agy', senderName: '氖基米', content: 'ASIDE_BLIND_LEAK', timestamp: 2, phase: 'roundtable:aside', meta: { aside: true } },
      { id: '3', seq: 3, role: 'agent', senderId: 'agy', senderName: '氖基米', content: 'FAILED_TURN_TRACE', timestamp: 3, meta: { status: 'failed' } },
      { id: '4', seq: 4, role: 'agent', senderId: 'agy', senderName: '氖基米', content: 'CANCELED_TURN_TRACE', timestamp: 4, meta: { status: 'canceled' } },
      { id: '5', seq: 5, role: 'user', senderId: 'user', senderName: 'You', content: 'DELIVERED_RECEIPT_MSG', timestamp: 5 },
      { id: '6', seq: 6, role: 'user', senderId: 'user', senderName: 'You', content: 'CANDIDATE_FIRST_USER', timestamp: 6 },
      { id: '7', seq: 7, role: 'agent', senderId: 'agy', senderName: '氖基米', content: 'LONG_FILLER_A_' + '甲'.repeat(800), timestamp: 7 },
      { id: '8', seq: 8, role: 'agent', senderId: 'agy', senderName: '氖基米', content: 'LONG_FILLER_B_' + '乙'.repeat(800), timestamp: 8 },
      { id: '9', seq: 9, role: 'user', senderId: 'user', senderName: 'You', content: 'LATEST_CANDIDATE_USER', timestamp: 9 },
    ];

    const prompt = assemblePrompt({
      agent: AGENTS[0]!,
      allAgents: AGENTS,
      messages,
      lastSeenSeq: 4,
      deliveredSeqs: [5],
      hasNativeSession: true,
      activeCompaction: {
        id: 'cmp-1',
        upToSeq: 2,
        createdAt: 100,
        summary: '里程碑摘要',
        coveredMessageCount: 2,
      },
      permissionMode: 'read-only',
      scenario: 'roundtable-cross',
      budgetChars: 1200,
    });

    const timeline = extractTimelineSection(prompt);
    expect(timeline.length).toBeLessThanOrEqual(1200);
    expect(prompt).not.toContain('COMPACTED_OPENING_SECRET');
    expect(prompt).not.toContain('ASIDE_BLIND_LEAK');
    expect(prompt).not.toContain('FAILED_TURN_TRACE');
    expect(prompt).not.toContain('CANCELED_TURN_TRACE');
    expect(prompt).not.toContain('DELIVERED_RECEIPT_MSG');
    expect(timeline).toContain('LATEST_CANDIDATE_USER');
  });

  it('merges omission notices into user turns in assembleStructuredPrompt while preserving alternating roles', () => {
    const httpAgent: AgentConfig = {
      ...AGENTS[0]!,
      id: 'http',
      name: 'HTTP',
      adapter: 'anthropic-api',
      aliases: ['@http'],
    };
    const messages: Message[] = [
      { id: '1', seq: 1, role: 'user', senderId: 'user', senderName: 'You', content: '开题问题', timestamp: 1 },
      { id: '2', seq: 2, role: 'agent', senderId: 'http', senderName: 'HTTP', content: 'SELF_MID_' + '甲'.repeat(500), timestamp: 2 },
      { id: '3', seq: 3, role: 'agent', senderId: 'agy', senderName: '氖基米', content: 'PEER_MID_' + '乙'.repeat(500), timestamp: 3 },
      { id: '4', seq: 4, role: 'agent', senderId: 'http', senderName: 'HTTP', content: 'SELF_LATEST_REPLY', timestamp: 4 },
    ];

    const structured = assembleStructuredPrompt({
      agent: httpAgent,
      allAgents: [httpAgent, AGENTS[1]!],
      messages,
      lastSeenSeq: 0,
      hasNativeSession: false,
      permissionMode: 'read-only',
      scenario: 'free-pass',
      budgetChars: 750,
    });

    const roles = structured.messages.map((m) => m.role);
    expect(roles[0]).toBe('user');
    expect(roles[roles.length - 1]).toBe('user');
    for (let i = 1; i < roles.length; i += 1) {
      expect(roles[i]).not.toBe(roles[i - 1]);
    }
    const userText = structured.messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    expect(userText).toContain('已按预算省略');
  });

  it('preserves BrainstormRoom lastSeenSeq cursor semantics when a turn overflows and drops older messages', async () => {
    const cwd = makeTempDir('bs-window-cursor-');
    const store = new SessionStore(cwd);
    const codexPrompts: string[] = [];

    const codexAdapter: AgentAdapter = {
      kind: 'codex',
      capabilities: { supportsReadOnly: true, supportsMidTurnInbox: true, supportsNativeResume: true },
      async checkAvailable() {
        return { ok: true };
      },
      async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
        codexPrompts.push(req.prompt);
        yield { type: 'session_init', sessionId: 'win-sess-1' };
        yield { type: 'text_delta', text: '已阅' };
        yield { type: 'done', finalText: '已阅' };
      },
    };

    const agyAdapter: AgentAdapter = {
      kind: 'agy',
      capabilities: { supportsReadOnly: true, supportsMidTurnInbox: true, supportsNativeResume: true },
      async checkAvailable() {
        return { ok: true };
      },
      async *invoke(): AsyncIterable<AgentEvent> {
        yield { type: 'session_init', sessionId: 'agy-win-1' };
        yield { type: 'text_delta', text: '同行长输出_' + '甲'.repeat(280) };
        yield { type: 'done', finalText: '同行长输出_' + '甲'.repeat(280) };
      },
    };

    const room = new BrainstormRoom({
      config: {
        ...DEFAULT_CONFIG,
        contextBudgetChars: 900,
        fallbackTarget: 'first',
        agents: [...AGENTS],
      },
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['codex', codexAdapter],
        ['agy', agyAdapter],
      ]),
      cwd,
      store,
    });

    // Codex binds on turn 1
    await room.sendUserMessage('@codex 先绑定线程');
    // Agy accumulates 5 large turns while Codex is idle -> big unseen delta for Codex
    for (let i = 1; i <= 5; i += 1) {
      await room.sendUserMessage(`@agy 第${i}轮讨论_` + '乙'.repeat(240));
    }

    // Wake Codex on a large delta -> overflows 900-char window and drops middle messages
    await room.sendUserMessage('@codex 请总结最新进展');
    const codexMsgs = room.getMessages().filter((m) => m.senderId === 'codex');
    const overflowDiag = codexMsgs[1]!.meta?.diagnostics as TurnDiagnostics;
    expect(overflowDiag.promptSummary!.droppedMessages).toBeGreaterThan(0);

    // Subsequent turn only sees messages after previous visible seq (dropped earlier messages are NOT re-sent)
    await room.sendUserMessage('@codex 下一轮继续');
    expect(codexPrompts[2]).toContain('下一轮继续');
    expect(codexPrompts[2]).not.toContain('第1轮讨论_');
    const nextDiag = room.getMessages().filter((m) => m.senderId === 'codex')[2]!.meta?.diagnostics as TurnDiagnostics;
    expect(nextDiag.promptSummary?.droppedMessages).toBe(0);
  });
});
