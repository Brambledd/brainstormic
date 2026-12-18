import { expect, it } from 'vitest';
import { assembleTurnPrompts } from '../src/core/context.js';
import type { AdapterKind, AgentConfig, Message, StaticDeliveryRecord } from '../src/core/types.js';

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
