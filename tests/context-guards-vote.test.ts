import { describe, expect, it } from 'vitest';
import { assemblePrompt, truncateHeadTail } from '../src/core/context.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { PingPongTracker } from '../src/core/guards.js';
import type { Message } from '../src/core/types.js';
import { extractVoteTag, formatVoteResultMarkdown, tallyVotes } from '../src/core/vote.js';

describe('context assembler & truncation', () => {
  it('truncates long messages using 40% head + 60% tail strategy', () => {
    const head = 'HEAD_START_' + 'A'.repeat(200);
    const tail = 'B'.repeat(200) + '_TAIL_CONCLUSION';
    const out = truncateHeadTail(head + tail, 150);
    expect(out.startsWith('HEAD_START_')).toBe(true);
    expect(out.endsWith('_TAIL_CONCLUSION')).toBe(true);
    expect(out).toContain('已按预算省略');
  });

  it('only includes unseen messages when resuming a native CLI session', () => {
    const agents = DEFAULT_CONFIG.agents;
    const messages: Message[] = [
      { id: '1', seq: 1, role: 'user', senderId: 'user', senderName: 'You', content: '旧消息1', timestamp: 1 },
      { id: '2', seq: 2, role: 'agent', senderId: 'claude', senderName: 'Claude', content: '我自己的旧回复', timestamp: 2 },
      { id: '3', seq: 3, role: 'agent', senderId: 'codex', senderName: 'Codex', content: '新增的反驳观点', timestamp: 3 },
    ];

    const prompt = assemblePrompt({
      agent: agents[0]!,
      allAgents: agents,
      messages,
      lastSeenSeq: 2,
      hasNativeSession: true,
      permissionMode: 'read-only',
      scenario: 'free-pass',
      directMessageFrom: 'Codex',
      budgetChars: 10_000,
    });

    expect(prompt).not.toContain('旧消息1');
    expect(prompt).not.toContain('我自己的旧回复');
    expect(prompt).toContain('新增的反驳观点');
    expect(prompt).toContain('队友 Codex 专门将讨论传球给你');
  });

  it('keeps gaps before a Hook receipt and includes self replies from the other session slot', () => {
    const agents = DEFAULT_CONFIG.agents;
    const prompt = assemblePrompt({
      agent: agents[0]!, allAgents: agents, hasNativeSession: true, lastSeenSeq: 1,
      sessionSlot: 'primary', deliveredSeqs: [3], permissionMode: 'full', scenario: 'free-pass', budgetChars: 10000,
      messages: [
        {id:'2', seq:2, role:'user', senderId:'user', senderName:'You', content:'KEEP_GAP', timestamp:2},
        {id:'3', seq:3, role:'user', senderId:'user', senderName:'You', content:'SKIP_RECEIPT', timestamp:3},
        {id:'4', seq:4, role:'agent', senderId:agents[0]!.id, senderName:'A', content:'OBSERVER_REPLY', timestamp:4, meta:{sessionSlot:'observer'}},
      ],
    });
    expect(prompt).toContain('KEEP_GAP');
    expect(prompt).not.toContain('SKIP_RECEIPT');
    expect(prompt).toContain('OBSERVER_REPLY');
  });

  it('forbids line-start @ handoffs during roundtable phase 2 instead of inviting them', () => {
    const agents = DEFAULT_CONFIG.agents;
    for (const scenario of ['roundtable-cross', 'roundtable-cross-strict'] as const) {
      const prompt = assemblePrompt({
        agent: agents[0]!,
        allAgents: agents,
        messages: [],
        lastSeenSeq: 0,
        hasNativeSession: false,
        permissionMode: 'read-only',
        scenario,
        budgetChars: 10_000,
      });

      // Phase 2 runs on a shared snapshot; the engine does not relay passes there, so the
      // prompt must not promise that a line-start @ will wake the addressed teammate.
      expect(prompt).not.toContain('可在行首');
      expect(prompt).toContain('**禁止**在行首 `@`');
    }
  });
});

describe('ping-pong guard & voting', () => {
  it('triggers warning after consecutive passes between the same pair', () => {
    const tracker = new PingPongTracker(2);
    const agents = DEFAULT_CONFIG.agents;

    expect(tracker.recordPass('claude', 'codex', agents)).toBeUndefined();
    const warn = tracker.recordPass('codex', 'claude', agents);
    expect(warn).toBeDefined();
    expect(warn?.streak).toBe(2);
    expect(warn?.pairedWithId).toBe('codex');

    // Passing to a third agent breaks the pair streak
    expect(tracker.recordPass('claude', 'gemini', agents)).toBeUndefined();
  });

  it('extracts and tallies [VOTE:xxx] tags accurately', () => {
    expect(extractVoteTag('我选方案A，因为更简单。\n[VOTE: 方案A ]')).toBe('方案A');
    const result = tallyVotes(
      '架构选型',
      ['单包 TS', '重型 Monorepo'],
      [
        { agentName: 'Claude', content: '推荐轻量方案 [VOTE:单包 TS]' },
        { agentName: 'Codex', content: '同意，选 1 [VOTE:1]' },
        { agentName: 'Gemini', content: '我看好后者 [VOTE:重型 Monorepo]' },
      ],
    );

    expect(result.tally['单包 TS']).toBe(2);
    expect(result.tally['重型 Monorepo']).toBe(1);
    expect(result.invalidVoters).toEqual([]);
  });

  it('disambiguates duplicate agent names in votes and discloses failed voters in markdown', () => {
    const result = tallyVotes(
      '发布方案',
      ['A', 'B'],
      [
        { agentId: 'alex-1', agentName: 'Alex', content: '选 A [VOTE:A]' },
        { agentId: 'alex-2', agentName: 'Alex', content: '选 B [VOTE:B]' },
      ],
      {
        totalParticipants: 4,
        failedVoters: [
          { agentId: 'claude', agentName: 'Claude', reason: 'Upstream 502' },
          { agentId: 'codex', agentName: 'Codex', reason: '已中止' },
        ],
      },
    );

    expect(result.tally['A']).toBe(1);
    expect(result.tally['B']).toBe(1);
    const votersForA = Object.entries(result.votes).filter(([, v]) => v.option === 'A').map(([k]) => k);
    const votersForB = Object.entries(result.votes).filter(([, v]) => v.option === 'B').map(([k]) => k);
    expect(votersForA).toHaveLength(1);
    expect(votersForB).toHaveLength(1);
    expect(votersForA[0]).not.toBe(votersForB[0]);

    const md = formatVoteResultMarkdown(result);
    expect(md).toContain('参与成员：4');
    expect(md).toContain('有效投票：2');
    expect(md).toContain('执行失败：2');
    expect(md).toContain('有效票支持率 50%');
    expect(md).toContain('全体成员支持率 25%');
    expect(md).toContain('Claude');
    expect(md).toContain('Codex');
  });
});
