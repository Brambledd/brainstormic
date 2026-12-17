import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { deriveSessionTitle, deriveTitleFromMessages, SessionStore, summarizeTokenBreakdown } from '../src/core/store.js';
import type { AdapterHealth, AdapterInvokeRequest, AdapterKind, AgentAdapter, AgentEvent } from '../src/core/types.js';
import { renderMarkdown } from '../src/web/public/markdown.js';
import { startWebServer } from '../src/web/server.js';

class StaticMockAdapter implements AgentAdapter {
  constructor(
    readonly kind: AdapterKind,
    private readonly reply: string,
  ) {}

  async checkAvailable(): Promise<AdapterHealth> {
    return { ok: true, version: 'mock-2.0' };
  }

  async *invoke(_req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    yield { type: 'session_init', sessionId: `${this.kind}-web-sess` };
    yield { type: 'text_delta', text: this.reply };
    yield { type: 'done', finalText: this.reply };
  }
}

describe('Brainstormic Web Server (HTTP + SSE)', () => {
  it('serves static industrial UI, handles API mutations, and exports Markdown', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-web-'));
    const adapters = new Map<AdapterKind, AgentAdapter>([
      ['claude', new StaticMockAdapter('claude', 'Claude 架构回复')],
      ['codex', new StaticMockAdapter('codex', 'Codex 风险评估')],
    ]);

    const handle = await startWebServer({
      config: { ...DEFAULT_CONFIG, agents: DEFAULT_CONFIG.agents.map((a) => ({ ...a })) },
      cwd: tempDir,
      port: 0,
      adapters,
      store: new SessionStore(tempDir),
    });

    try {
      // 1. Static UI served
      const htmlRes = await fetch(`${handle.url}/`);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain('BRAINSTORMIC');
      expect(html).toContain('/styles.css');

      const cssRes = await fetch(`${handle.url}/styles.css`);
      expect(cssRes.status).toBe(200);

      // 2. State endpoint
      const stateRes = await fetch(`${handle.url}/api/state`);
      expect(stateRes.status).toBe(200);
      const state = (await stateRes.json()) as { sessionId: string; config: { maxAutoHops: number } };
      expect(state.sessionId).toMatch(/^bs-/);

      // 3. Patch config
      const patchRes = await fetch(`${handle.url}/api/config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fallbackTarget: 'all', maxAutoHops: 4 }),
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as { config: { fallbackTarget: string; maxAutoHops: number } };
      expect(patched.config.fallbackTarget).toBe('all');
      expect(patched.config.maxAutoHops).toBe(4);

      // 4. Send message & verify persisted message + export
      const msgRes = await fetch(`${handle.url}/api/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '@claude 测试 Web 引擎' }),
      });
      expect(msgRes.status).toBe(202);

      // Wait briefly for mock turn to finish
      for (let i = 0; i < 20; i += 1) {
        const s = (await (await fetch(`${handle.url}/api/state`)).json()) as {
          isBusy: boolean;
          messages: Array<{ content: string }>;
        };
        if (!s.isBusy && s.messages.some((m) => m.content.includes('Claude 架构回复'))) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      const expRes = await fetch(`${handle.url}/api/export`);
      expect(expRes.status).toBe(200);
      const md = await expRes.text();
      expect(md).toContain('Claude 架构回复');

      // 5. Auto-derived session title + manual rename + delete
      const afterState = (await (await fetch(`${handle.url}/api/state`)).json()) as {
        sessionId: string;
        sessionTitle: string;
        sessions: Array<{ id: string; displayTitle: string; messageCount: number; participants: string[] }>;
      };
      expect(afterState.sessionTitle).toBe('测试 Web 引擎');
      expect(afterState.sessions[0]?.participants).toContain('claude');

      const renameRes = await fetch(`${handle.url}/api/sessions/${encodeURIComponent(afterState.sessionId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Web 架构联调' }),
      });
      expect(renameRes.status).toBe(200);
      const renamedState = (await renameRes.json()) as { state: { sessionTitle: string } };
      expect(renamedState.state.sessionTitle).toBe('Web 架构联调');

      const delRes = await fetch(`${handle.url}/api/sessions/${encodeURIComponent(afterState.sessionId)}`, {
        method: 'DELETE',
      });
      expect(delRes.status).toBe(200);
      const afterDel = (await delRes.json()) as { state: { sessionId: string } };
      expect(afterDel.state.sessionId).not.toBe(afterState.sessionId);
    } finally {
      await handle.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('auto-resumes the latest non-empty session on restart and avoids persisting empty sessions', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-resume-'));
    const store = new SessionStore(tempDir);
    const adapters = new Map<AdapterKind, AgentAdapter>([
      ['claude', new StaticMockAdapter('claude', '持久记忆回复')],
    ]);

    try {
      // First server boot: send a message so the session persists
      const first = await startWebServer({
        config: { ...DEFAULT_CONFIG, agents: DEFAULT_CONFIG.agents.map((a) => ({ ...a })) },
        cwd: tempDir,
        port: 0,
        adapters,
        store,
      });

      let firstSessionId = '';
      try {
        await fetch(`${first.url}/api/message`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: '@claude 讨论重启恢复' }),
        });
        for (let i = 0; i < 20; i += 1) {
          const s = (await (await fetch(`${first.url}/api/state`)).json()) as {
            sessionId: string;
            isBusy: boolean;
            messages: Array<{ content: string }>;
          };
          firstSessionId = s.sessionId;
          if (!s.isBusy && s.messages.some((m) => m.content.includes('持久记忆回复'))) break;
          await new Promise((r) => setTimeout(r, 20));
        }
        // Create a blank new session without sending anything — should NOT leave an empty file
        await fetch(`${first.url}/api/sessions/new`, { method: 'POST' });
      } finally {
        await first.close();
      }

      // Second server boot: should automatically resume `firstSessionId`, not create a blank room
      const second = await startWebServer({
        config: { ...DEFAULT_CONFIG, agents: DEFAULT_CONFIG.agents.map((a) => ({ ...a })) },
        cwd: tempDir,
        port: 0,
        adapters,
        store,
      });
      try {
        const state = (await (await fetch(`${second.url}/api/state`)).json()) as {
          sessionId: string;
          messages: Array<{ content: string }>;
        };
        expect(state.sessionId).toBe(firstSessionId);
        expect(state.messages.some((m) => m.content.includes('持久记忆回复'))).toBe(true);
        expect(store.listSessions().length).toBe(1);
      } finally {
        await second.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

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

  it('supports manual CLI/API node CRUD, masks API keys, and persists brainstormic.config.json', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-nodes-'));
    const adapters = new Map<AdapterKind, AgentAdapter>([
      ['claude', new StaticMockAdapter('claude', 'ok')],
      ['openai-api', new StaticMockAdapter('openai-api', 'ok')],
    ]);

    const handle = await startWebServer({
      config: { ...DEFAULT_CONFIG, agents: DEFAULT_CONFIG.agents.map((a) => ({ ...a, aliases: [...a.aliases] })) },
      cwd: tempDir,
      port: 0,
      adapters,
      store: new SessionStore(tempDir),
    });

    try {
      // 1. Create a new OpenAI-compatible API node
      const createRes = await fetch(`${handle.url}/api/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'DeepSeek R1',
          avatar: '🐋',
          adapter: 'openai-api',
          apiBaseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-reasoner',
          reasoningEffort: 'high',
          apiKey: 'sk-1234567890abcdef',
          aliases: '@ds @deepseek',
          role: '逻辑反证专家',
        }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        agent: { id: string; avatar: string; model: string; reasoningEffort: string; apiKey: string; aliases: string[] };
      };
      expect(created.agent.id).toBe('deepseek-r1');
      expect(created.agent.avatar).toBe('🐋');
      expect(created.agent.model).toBe('deepseek-reasoner');
      expect(created.agent.reasoningEffort).toBe('high');
      expect(created.agent.aliases).toEqual(['@ds', '@deepseek']);
      // Secret key must be masked in HTTP responses
      expect(created.agent.apiKey).toBe('sk-1••••cdef');

      // 2. Patch node while trying to mutate locked model/adapter — must stay locked
      const patchRes = await fetch(`${handle.url}/api/agents/${created.agent.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: '深度逻辑审计',
          adapter: 'claude',
          model: 'hacked-model',
          apiKey: created.agent.apiKey,
        }),
      });
      expect(patchRes.status).toBe(200);

      // 2b. Live-adjust reasoningEffort via dedicated endpoint
      const effortRes = await fetch(`${handle.url}/api/agents/${created.agent.id}/effort`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reasoningEffort: 'low' }),
      });
      expect(effortRes.status).toBe(200);
      const effortData = (await effortRes.json()) as { agent: { reasoningEffort: string } };
      expect(effortData.agent.reasoningEffort).toBe('low');

      const cfgPath = join(tempDir, 'brainstormic.config.json');
      expect(existsSync(cfgPath)).toBe(true);
      const persisted = JSON.parse(readFileSync(cfgPath, 'utf-8')) as {
        agents: Array<{
          id: string;
          adapter: string;
          model?: string;
          reasoningEffort?: string;
          avatar?: string;
          role: string;
          apiKey?: string;
        }>;
      };
      const savedNode = persisted.agents.find((a) => a.id === 'deepseek-r1');
      expect(savedNode?.role).toBe('深度逻辑审计');
      expect(savedNode?.adapter).toBe('openai-api');
      expect(savedNode?.model).toBe('deepseek-reasoner');
      expect(savedNode?.reasoningEffort).toBe('low');
      expect(savedNode?.avatar).toBe('🐋');
      expect(savedNode?.apiKey).toBe('sk-1234567890abcdef');

      // 3. Test connectivity endpoint
      const testRes = await fetch(`${handle.url}/api/agents/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ adapter: 'openai-api', existingId: 'deepseek-r1' }),
      });
      expect(testRes.status).toBe(200);
      const testData = (await testRes.json()) as { health: { ok: boolean } };
      expect(testData.health.ok).toBe(true);

      // 4. Delete node
      const delRes = await fetch(`${handle.url}/api/agents/${created.agent.id}`, { method: 'DELETE' });
      expect(delRes.status).toBe(200);
    } finally {
      await handle.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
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

  it('exposes activeTurns snapshot during streaming and supports POST /api/continue for failed/missing targets', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-continue-'));
    let releaseStreaming: (() => void) | null = null;
    let claudeCalls = 0;

    const streamingClaude: AgentAdapter = {
      kind: 'claude',
      async checkAvailable() {
        return { ok: true };
      },
      async *invoke() {
        claudeCalls += 1;
        if (claudeCalls === 1) {
          yield { type: 'thinking_delta', text: '流式思考中...', channel: 'reasoning' };
          await new Promise<void>((resolve) => {
            releaseStreaming = resolve;
          });
          yield { type: 'error', message: '连接被重置' };
          return;
        }
        yield { type: 'text_delta', text: 'CLAUDE_CONTINUED_OK' };
        yield { type: 'done', finalText: 'CLAUDE_CONTINUED_OK' };
      },
    };

    const adapters = new Map<AdapterKind, AgentAdapter>([
      ['claude', streamingClaude],
      ['codex', new StaticMockAdapter('codex', 'CODEX_OK')],
    ]);

    const handle = await startWebServer({
      config: { ...DEFAULT_CONFIG, agents: DEFAULT_CONFIG.agents.map((a) => ({ ...a })) },
      cwd: tempDir,
      port: 0,
      adapters,
      store: new SessionStore(tempDir),
    });

    try {
      await fetch(`${handle.url}/api/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '@claude @codex 请评价方案' }),
      });

      // Poll until Claude's active turn appears in /api/state snapshot
      let sawActiveTurn = false;
      for (let i = 0; i < 30; i += 1) {
        const snap = (await (await fetch(`${handle.url}/api/state`)).json()) as {
          activeTurns: Array<{ agentId: string; thinking: string }>;
        };
        const claudeTurn = snap.activeTurns.find((t) => t.agentId === 'claude');
        if (claudeTurn?.thinking.includes('流式思考中')) {
          sawActiveTurn = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(sawActiveTurn).toBe(true);

      // Release Claude so it ends with failure; Codex already completed
      releaseStreaming?.();
      let afterFail: { isBusy: boolean; pendingTargets: string[]; messages: Array<{ senderId: string; meta?: { status?: string } }> } | null = null;
      for (let i = 0; i < 30; i += 1) {
        const snap = (await (await fetch(`${handle.url}/api/state`)).json()) as NonNullable<typeof afterFail>;
        if (!snap.isBusy && snap.messages.some((m) => m.senderId === 'claude')) {
          afterFail = snap;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(afterFail?.pendingTargets).toEqual(['claude']);
      expect(afterFail?.messages.find((m) => m.senderId === 'claude')?.meta?.status).toBe('failed');

      // Continue via POST /api/continue
      const contRes = await fetch(`${handle.url}/api/continue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentIds: ['claude'] }),
      });
      expect(contRes.status).toBe(202);

      let recovered = false;
      let finalPending: string[] = ['claude'];
      for (let i = 0; i < 30; i += 1) {
        const snap = (await (await fetch(`${handle.url}/api/state`)).json()) as {
          isBusy: boolean;
          pendingTargets: string[];
          messages: Array<{ content: string }>;
        };
        if (!snap.isBusy && snap.messages.some((m) => m.content === 'CLAUDE_CONTINUED_OK')) {
          recovered = true;
          finalPending = snap.pendingTargets;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(recovered).toBe(true);
      expect(finalPending).toEqual([]);
    } finally {
      await handle.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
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

  it('wraps markdown tables in .md-table-wrap and isolates quote @all/@mentions from routing', async () => {
    const html = renderMarkdown('| Col1 | Col2 |\n| --- | --- |\n| A | B |');
    expect(html).toContain('<div class="md-table-wrap"><table>');

    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-quote-'));
    const seenPrompts = new Map<string, string>();
    const makeSpyAdapter = (kind: AdapterKind, reply: string): AgentAdapter => ({
      kind,
      async checkAvailable() {
        return { ok: true };
      },
      async *invoke(req) {
        seenPrompts.set(req.agent.id, req.prompt);
        yield { type: 'text_delta', text: reply };
        yield { type: 'done', finalText: reply };
      },
    });
    const adapters = new Map<AdapterKind, AgentAdapter>([
      ['claude', makeSpyAdapter('claude', 'Claude 收到引用' + '长'.repeat(480) + '末尾证据')],
      ['codex', makeSpyAdapter('codex', 'Codex 不应被引用中的 @all 唤醒')],
    ]);

    const handle = await startWebServer({
      config: { ...DEFAULT_CONFIG, agents: DEFAULT_CONFIG.agents.map((a) => ({ ...a })) },
      cwd: tempDir,
      port: 0,
      adapters,
      store: new SessionStore(tempDir),
    });

    try {
      const res = await fetch(`${handle.url}/api/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '@claude 请分析这段观点',
          quote: {
            seq: 1,
            senderId: 'codex',
            senderName: 'Codex',
            excerpt: '@all @codex 这句话里包含误导性点名',
          },
        }),
      });
      expect(res.status).toBe(202);

      let snap: { isBusy: boolean; messages: Array<{ id: string; role: string; senderId: string; meta?: { quote?: { excerpt: string } } }> } | null = null;
      for (let i = 0; i < 30; i += 1) {
        const cur = (await (await fetch(`${handle.url}/api/state`)).json()) as NonNullable<typeof snap>;
        if (!cur.isBusy && cur.messages.some((m) => m.senderId === 'claude')) {
          snap = cur;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }

      expect(snap).not.toBeNull();
      expect(snap!.messages.some((m) => m.senderId === 'codex')).toBe(false);
      expect(seenPrompts.get('claude')).toContain('这句话里包含误导性点名');
      expect(snap!.messages.find((m) => m.role === 'user')?.meta?.quote?.excerpt).toContain('@all');
      const messageId = snap!.messages.find(m => m.role === 'agent')!.id;
      const submit = (ref: object, extra = {}) => fetch(handle.url + '/api/message', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '@claude 核对', expectedAgentId: 'claude', quote: ref, ...extra }),
      });
      const ref = { kind: 'full', messageId, senderName: '伪造姓名', excerpt: '伪造正文' };
      expect((await submit({ ...ref, messageId: 'unavailable' })).status).toBe(409);
      expect((await submit(ref, { expectedTurnId: 'stale' })).ok).toBe(false);
      expect((await submit(ref, { text: '@claude @codex 多人' })).ok).toBe(false);
      expect((await submit(ref, { clientRequestId: 'full' })).status).toBe(202);
      expect((await submit(ref, { clientRequestId: 'full' })).status).toBe(202);
      await expect.poll(() => seenPrompts.get('claude')).toContain('末尾证据');
      expect(seenPrompts.get('claude')).not.toContain('伪造');
      const latest = await (await fetch(handle.url + '/api/state')).json();
      const sent = latest.messages.filter((m: { role: string }) => m.role === 'user');
      expect(sent).toHaveLength(2);
      expect(sent[1].meta.quote.excerpt.length).toBeGreaterThan(300);
      expect(sent[1].meta.quote.senderName).not.toBe('伪造姓名');
      const long = await submit({ kind: 'selection', messageId, excerpt: '开头' + '测'.repeat(25000) + '最后证据' });
      expect(await long.json()).toMatchObject({ quoteTruncated: true });
      await expect.poll(() => seenPrompts.get('claude')).toContain('最后证据');
      expect(seenPrompts.get('claude')).toContain('中间内容已按预算省略');
      expect(seenPrompts.get('claude')).toContain('开头');
      expect(seenPrompts.get('claude')).toContain('@claude 核对');
    } finally {
      await handle.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
