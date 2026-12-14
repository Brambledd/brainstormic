import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { AnthropicApiAdapter } from '../src/adapters/anthropic-api.js';
import { OpenAiApiAdapter } from '../src/adapters/openai-api.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { assembleStructuredPrompt } from '../src/core/context.js';
import { assignPresetRoles, TEAM_PRESETS } from '../src/core/presets.js';
import { BrainstormRoom } from '../src/core/room.js';
import type { AdapterKind, AgentAdapter, AgentConfig, BrainstormConfig, Message } from '../src/core/types.js';

const servers: Server[] = [];

afterEach(async () => {
  for (const srv of servers.splice(0)) {
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

async function captureHttpApiServer(
  mode: 'openai' | 'anthropic',
  replyForCall: (callIndex: number, payload: Record<string, unknown>) => string,
): Promise<{ url: string; payloads: Array<Record<string, unknown>> }> {
  const payloads: Array<Record<string, unknown>> = [];
  let callIndex = 0;

  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>;
      payloads.push(body);
      const reply = replyForCall(++callIndex, body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (mode === 'openai') {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
      } else {
        res.write(`data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10 } } })}\n\n`);
        res.write(
          `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } })}\n\n`,
        );
        res.write(`data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 5 } })}\n\n`);
      }
      res.end();
    });
  });
  servers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, payloads };
}

describe('Phase 3A-1: multi-node preset role differentiation', () => {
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

  it('gives enabled agents priority over disabled agents and differentiates >4 nodes or API adapters', () => {
    const agents: AgentConfig[] = [
      { id: 'gemini', name: 'DisabledGemini', adapter: 'gemini', aliases: ['@g'], role: 'old', enabled: false },
      { id: 'oai-1', name: 'GPT-A', adapter: 'openai-api', aliases: ['@ga'], role: 'old', enabled: true },
      { id: 'oai-2', name: 'GPT-B', adapter: 'openai-api', aliases: ['@gb'], role: 'old', enabled: true },
      { id: 'ant-1', name: 'Claude-API', adapter: 'anthropic-api', aliases: ['@ca'], role: 'old', enabled: true },
      { id: 'cli-1', name: 'Custom', adapter: 'custom-cli', aliases: ['@cu'], role: 'old', enabled: true },
      { id: 'extra', name: 'Extra', adapter: 'openai-api', aliases: ['@ex'], role: 'old', enabled: true },
    ];

    const room = new BrainstormRoom({
      config: { ...DEFAULT_CONFIG, agents },
      adapters: new Map(),
      cwd: process.cwd(),
    });
    expect(room.applyPreset('arch-review')).toBe(true);

    const enabledRoles = agents.filter((a) => a.enabled).map((a) => a.role);
    expect(new Set(enabledRoles).size).toBe(5);
    expect(enabledRoles.every((r) => r !== 'old')).toBe(true);
  });
});

describe('Phase 3A-2: structured multi-turn role mapping for HTTP API adapters', () => {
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

  it('sends system + user/assistant role-mapped messages in OpenAiApiAdapter and AnthropicApiAdapter', async () => {
    const oaiMock = await captureHttpApiServer('openai', (idx) => (idx === 1 ? 'OAI_FIRST' : 'OAI_SECOND'));
    const antMock = await captureHttpApiServer('anthropic', (idx) => (idx === 1 ? 'ANT_FIRST' : 'ANT_SECOND'));

    const cfg: BrainstormConfig = {
      ...DEFAULT_CONFIG,
      agents: [
        {
          id: 'oai',
          name: 'OpenAI',
          adapter: 'openai-api',
          apiBaseUrl: `${oaiMock.url}/v1`,
          apiKey: 'test-key',
          model: 'gpt-4o-mini',
          aliases: ['@oai'],
          role: '分析者',
          enabled: true,
        },
        {
          id: 'ant',
          name: 'Anthropic',
          adapter: 'anthropic-api',
          apiBaseUrl: antMock.url,
          apiKey: 'test-key',
          model: 'claude-sonnet-4-5',
          aliases: ['@ant'],
          role: '审查者',
          enabled: true,
        },
      ],
    };

    const room = new BrainstormRoom({
      config: cfg,
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['openai-api', new OpenAiApiAdapter()],
        ['anthropic-api', new AnthropicApiAdapter()],
      ]),
      cwd: process.cwd(),
    });
    room.setPinnedBrief('核心目标：验证结构化消息');

    await room.sendUserMessage('@oai @ant 第一轮');
    await room.sendUserMessage('@oai @ant 第二轮');

    const oaiSecond = oaiMock.payloads[1] as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(oaiSecond.messages[0]?.role).toBe('system');
    expect(oaiSecond.messages[0]?.content).toContain('核心目标：验证结构化消息');
    expect(oaiSecond.messages.some((m) => m.role === 'assistant' && m.content === 'OAI_FIRST')).toBe(true);
    expect(oaiSecond.messages.at(-1)?.role).toBe('user');
    expect(oaiSecond.messages.at(-1)?.content).toContain('ANT_FIRST');
    expect(oaiSecond.messages.at(-1)?.content).toContain('第二轮');

    const antSecond = antMock.payloads[1] as {
      system?: string;
      messages: Array<{ role: string; content: string }>;
    };
    expect(antSecond.system).toContain('你的身份：Anthropic');
    expect(antSecond.system).toContain('核心目标：验证结构化消息');
    expect(antSecond.messages[0]?.role).toBe('user');
    expect(antSecond.messages[0]?.content).toContain('OAI_FIRST');
    expect(antSecond.messages.some((m) => m.role === 'assistant' && m.content === 'ANT_FIRST')).toBe(true);
    expect(antSecond.messages.at(-1)?.role).toBe('user');
    expect(antSecond.messages.at(-1)?.content).toContain('第二轮');
  });
});
