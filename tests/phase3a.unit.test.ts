import { expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { assembleStructuredPrompt } from '../src/core/context.js';
import { assignPresetRoles, TEAM_PRESETS } from '../src/core/presets.js';
import type { AgentConfig, Message } from '../src/core/types.js';

it('assigns distinct preset roles when multiple agents share the same adapter or use custom ids', () => {
  const agents: AgentConfig[] = [
    { id: 'agy-2', name: '氖基米', adapter: 'agy', aliases: ['@氖基米'], role: 'old-1', enabled: true },
    { id: 'claude-2', name: '旮旯吗', adapter: 'claude', aliases: ['@旮旯吗'], role: 'old-2', enabled: true },
    { id: 'agy-3', name: '氢基米', adapter: 'agy', aliases: ['@氢基米'], role: 'old-3', enabled: true },
    { id: 'astra', name: 'astra', adapter: 'codex', aliases: ['@codex'], role: 'old-4', enabled: true },
  ];

  const redBlue = TEAM_PRESETS.find((p) => p.id === 'red-blue')!;
  assignPresetRoles(redBlue, agents);

  const assignedRoles = agents.map((a) => a.role);
  expect(new Set(assignedRoles).size).toBe(4);
  expect(agents[1]?.role).toContain('蓝方主建构师');
  expect(agents[3]?.role).toContain('红方攻击手');
  // The two agy nodes must receive distinct slots instead of colliding on `agy`
  expect(agents[0]?.role).not.toBe(agents[2]?.role);
});

it('separates system rules/pinnedBrief and maps self vs others to alternating assistant/user turns', () => {
  const agents = DEFAULT_CONFIG.agents.map((a) => ({ ...a, enabled: true }));
  const claude = agents[0]!;
  const messages: Message[] = [
    { id: '1', seq: 1, role: 'user', senderId: 'user', senderName: 'You', content: '讨论存储方案', timestamp: 1 },
    { id: '2', seq: 2, role: 'agent', senderId: 'claude', senderName: 'Claude', content: '我建议先用 JSONL', timestamp: 2 },
    { id: '3', seq: 3, role: 'agent', senderId: 'codex', senderName: 'Codex', content: '要注意并发锁', timestamp: 3 },
    { id: '4', seq: 4, role: 'user', senderId: 'user', senderName: 'You', content: '@claude 继续评估', timestamp: 4 },
  ];

  const structured = assembleStructuredPrompt({
    agent: claude,
    allAgents: agents,
    messages,
    lastSeenSeq: 0,
    hasNativeSession: false,
    permissionMode: 'read-only',
    pinnedBrief: '硬约束：零外部数据库',
    scenario: 'free-pass',
    directMessageFrom: 'Codex',
    budgetChars: 10_000,
  });

  expect(structured.system).toContain('你的身份：Claude');
  expect(structured.system).toContain('硬约束：零外部数据库');
  expect(structured.system).not.toContain('要注意并发锁');

  expect(structured.messages).toHaveLength(3);
  expect(structured.messages[0]).toMatchObject({ role: 'user' });
  expect(structured.messages[0]?.content).toContain('讨论存储方案');
  expect(structured.messages[1]).toEqual({ role: 'assistant', content: '我建议先用 JSONL' });
  expect(structured.messages[2]?.role).toBe('user');
  // Consecutive non-self messages coalesce into one user turn with speaker headers and directives
  expect(structured.messages[2]?.content).toContain('### Codex\n要注意并发锁');
  expect(structured.messages[2]?.content).toContain('### You\n@claude 继续评估');
  expect(structured.messages[2]?.content).toContain('[传球来源]');
});

it('guarantees structuredPrompt starts and ends with user even when budget window begins with self assistant turn', () => {
  const agents = DEFAULT_CONFIG.agents.map((a) => ({ ...a, enabled: true }));
  const claude = agents[0]!;
  const messages: Message[] = [
    { id: '1', seq: 1, role: 'user', senderId: 'user', senderName: 'You', content: 'A'.repeat(1200), timestamp: 1 },
    { id: '2', seq: 2, role: 'agent', senderId: 'claude', senderName: 'Claude', content: '我上一轮的结论', timestamp: 2 },
  ];

  const structured = assembleStructuredPrompt({
    agent: claude,
    allAgents: agents,
    messages,
    lastSeenSeq: 0,
    hasNativeSession: false,
    permissionMode: 'read-only',
    scenario: 'free-pass',
    budgetChars: 100,
  });

  expect(structured.messages[0]?.role).toBe('user');
  expect(structured.messages.at(-1)?.role).toBe('user');
  for (let i = 1; i < structured.messages.length; i += 1) {
    expect(structured.messages[i]?.role).not.toBe(structured.messages[i - 1]?.role);
  }
});
