import { expect, it } from 'vitest';
import { deriveSessionTitle, deriveTitleFromMessages, summarizeTokenBreakdown } from '../src/core/store.js';
import { renderMarkdown } from '../src/web/public/markdown.js';

it('derives clean titles while skipping bare greetings and stripping @mentions', () => {
  expect(deriveSessionTitle('@claude @codex 聊聊轻量级多 agent 架构怎么设计？顺便看下性能')).toBe(
    '聊聊轻量级多 agent 架构怎么设计',
  );
  expect(deriveSessionTitle('[圆桌脑暴议题] 状态存储选型')).toBe('状态存储选型');

  const title = deriveTitleFromMessages([
    { id: '1', seq: 1, role: 'user', senderId: 'user', senderName: 'You', content: '@claude 你好', timestamp: 1 },
    { id: '2', seq: 2, role: 'user', senderId: 'user', senderName: 'You', content: '帮我查一下当前东京实时天气', timestamp: 2 },
  ]);
  expect(title).toBe('帮我查一下当前东京实时天气');
});

it('renders tricky markdown lines (***bold***, --- prefix, ##### heading) without hanging', () => {
  const tricky = [
    '***重要结论***',
    '--- 非分隔线开头的普通段落',
    '##### 五级标题',
    '##',
    '通知 @氖基米 和 @claude 看一下',
  ].join('\n');
  const html = renderMarkdown(tricky);
  expect(html).toContain('重要结论');
  expect(html).toContain('非分隔线开头的普通段落');
  expect(html).toContain('md-mention');
  expect(html).toContain('@氖基米');
});

it('summarizes per-model token breakdown accurately across turns', () => {
  const summary = summarizeTokenBreakdown([
    {
      id: 'u1',
      seq: 1,
      timestamp: 1000,
      role: 'user',
      senderId: 'user',
      senderName: 'You',
      content: 'test',
    },
    {
      id: 'a1',
      seq: 2,
      timestamp: 2000,
      role: 'agent',
      senderId: 'agy-2',
      senderName: '氖基米',
      content: 'r1',
      meta: {
        model: 'gemini-4-neon',
        durationMs: 1200,
        usage: { inputTokens: 1000, outputTokens: 200, thinkingTokens: 300, totalTokens: 1200 },
      },
    },
    {
      id: 'a2',
      seq: 3,
      timestamp: 3000,
      role: 'agent',
      senderId: 'agy-2',
      senderName: '氖基米',
      content: 'r2',
      meta: {
        model: 'gemini-4-neon',
        durationMs: 800,
        usage: { inputTokens: 500, outputTokens: 100, thinkingTokens: 50, totalTokens: 600 },
      },
    },
    {
      id: 'a3',
      seq: 4,
      timestamp: 4000,
      role: 'agent',
      senderId: 'codex',
      senderName: 'Codex',
      content: 'r3',
      meta: {
        model: 'gpt-6.3-astra',
        durationMs: 2500,
        usage: { inputTokens: 3000, outputTokens: 500, totalTokens: 3500 },
      },
    },
    {
      id: 'a4',
      seq: 5,
      timestamp: 5000,
      role: 'agent',
      senderId: 'claude-2',
      senderName: '旮旯吗',
      content: 'r4',
      meta: {
        model: 'GLM-5.4',
        durationMs: 900,
      },
    },
  ]);

  expect(summary.totalTokens).toBe(5300);
  expect(summary.byModel.map((r) => r.senderId)).toEqual(['codex', 'agy-2', 'claude-2']);
  expect(summary.byModel[0]).toMatchObject({
    model: 'gpt-6.3-astra',
    turns: 1,
    totalTokens: 3500,
    hasUsage: true,
  });
  expect(summary.byModel[1]).toMatchObject({
    model: 'gemini-4-neon',
    turns: 2,
    inputTokens: 1500,
    outputTokens: 300,
    thinkingTokens: 350,
    totalTokens: 1800,
    durationMs: 2000,
    hasUsage: true,
  });
  expect(summary.byModel[2]).toMatchObject({
    model: 'GLM-5.4',
    turns: 1,
    totalTokens: 0,
    hasUsage: false,
  });
});
