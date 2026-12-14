import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { parseA2AMentions, parseUserMentions, stripFencedCodeBlocks } from '../src/core/mention.js';
import type { AgentConfig } from '../src/core/types.js';

const agents: AgentConfig[] = DEFAULT_CONFIG.agents.map((a) => ({ ...a, enabled: true }));

describe('mention grammar', () => {
  it('strips fenced code blocks before scanning mentions', () => {
    const input = '正常正文\n```ts\n@claude 示例代码里不算\n```\n@codex 这行算';
    const stripped = stripFencedCodeBlocks(input);
    expect(stripped).not.toContain('@claude');
    expect(stripped).toContain('@codex');
  });

  it('parses user mentions anywhere in prose while ignoring emails and code', () => {
    const res = parseUserMentions(
      '联系 foo@claude.com 不用理会，让 @opus 和 @codex 一起看下：\n```\n@gemini\n```',
      agents,
    );
    expect(res.isAll).toBe(false);
    expect(res.targets).toEqual(['claude', 'codex']);
  });

  it('recognizes @all and @全体 for user messages', () => {
    const res = parseUserMentions('@全体 来聊聊轻量级多 agent 架构', agents);
    expect(res.isAll).toBe(true);
    expect(res.targets).toEqual(['claude', 'codex', 'gemini', 'agy']);
  });

  it('enforces line-start rule for A2A handoffs and ignores inline references', () => {
    const text = [
      '我基本同意 @codex 刚才提出的观点，但有一个边界风险。',
      '```',
      '@gemini 代码块里的也不算',
      '```',
      '- @gemini 请从产品交互角度补一个反向视角',
      '> @agy 顺便帮我看下综合收敛策略',
      '@codex 这第三个应该被 maxTargets=2 截断',
    ].join('\n');

    const targets = parseA2AMentions(text, agents, 'claude', 2);
    expect(targets).toEqual(['gemini', 'agy']);
  });

  it('filters self-mentions and respects token boundaries', () => {
    const customAgents: AgentConfig[] = [
      { id: 'opus', name: 'Opus', adapter: 'claude', aliases: ['@opus'], role: 'arch', enabled: true },
      { id: 'opus-45', name: 'Opus45', adapter: 'claude', aliases: ['@opus-45'], role: 'arch2', enabled: true },
    ];
    expect(parseA2AMentions('@opus 自己不该唤醒自己\n@opus-45 请看这里', customAgents, 'opus', 2)).toEqual([
      'opus-45',
    ]);
  });
});
