import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildClaudeArgs } from '../src/adapters/claude.js';
import { buildCodexArgs } from '../src/adapters/codex.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { BrainstormRoom } from '../src/core/room.js';
import { SessionStore } from '../src/core/store.js';
import type {
  AdapterHealth,
  AdapterInvokeRequest,
  AdapterKind,
  AgentAdapter,
  AgentEvent,
  BrainstormConfig,
  RoomEvent,
} from '../src/core/types.js';
import { startWebServer } from '../src/web/server.js';

const HOOK_SCRIPT = resolve(process.cwd(), 'scripts', 'inbox-hook.mjs');

function makeConfig(overrides?: Partial<BrainstormConfig>): BrainstormConfig {
  return {
    ...DEFAULT_CONFIG,
    maxAutoHops: 4,
    pingPongThreshold: 2,
    agents: DEFAULT_CONFIG.agents.map((a) => ({ ...a })),
    ...overrides,
  };
}

function runHookScript(args: string[], env: Record<string, string | undefined>, stdinJson = '{}'): unknown {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  delete cleanEnv.BRAINSTORMIC_INBOX_FILE;
  delete cleanEnv.BRAINSTORMIC_HOOK_DIALECT;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete cleanEnv[k];
    else cleanEnv[k] = v;
  }
  const stdout = execFileSync(process.execPath, [HOOK_SCRIPT, ...args], {
    input: stdinJson,
    encoding: 'utf-8',
    env: cleanEnv,
  });
  return JSON.parse(stdout || '{}');
}

describe('Project-local Hook bridge (scripts/inbox-hook.mjs)', () => {
  it('returns {} immediately when BRAINSTORMIC_INBOX_FILE is unset (zero impact on standalone CLIs)', () => {
    const out = runHookScript(['PreInvocation'], {});
    expect(out).toEqual({});
  });

  it('delivers inbox messages once per dialect (agy / claude / codex) and blocks PreToolUse only on urgent items', () => {
    const dir = mkdtempSync(join(tmpdir(), 'brainstormic-hook-'));
    try {
      const inboxPath = join(dir, 'inbox.json');

      // 1. AGY: normal item ignored by PreToolUse, injected by PreInvocation, never duplicated
      writeFileSync(
        inboxPath,
        JSON.stringify({
          turnId: 't1',
          agentId: 'agy',
          agentName: 'AGY',
          items: [
            {
              id: 'm1',
              fromId: 'codex',
              fromName: 'Codex',
              content: '别改 auth.ts，先检查 session.ts',
              priority: 'normal',
              createdAt: Date.now(),
              status: 'pending',
            },
          ],
        }),
        'utf-8',
      );

      expect(
        runHookScript(['PreToolUse'], { BRAINSTORMIC_INBOX_FILE: inboxPath, BRAINSTORMIC_HOOK_DIALECT: 'agy' }),
      ).toEqual({});

      const agyOut = runHookScript(['PreInvocation'], {
        BRAINSTORMIC_INBOX_FILE: inboxPath,
        BRAINSTORMIC_HOOK_DIALECT: 'agy',
      }) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };
      expect(agyOut.injectSteps?.[0]?.systemMessage?.systemMessage).toContain('别改 auth.ts，先检查 session.ts');

      // Second invocation sees already-delivered item -> returns {}
      expect(
        runHookScript(['PreInvocation'], { BRAINSTORMIC_INBOX_FILE: inboxPath, BRAINSTORMIC_HOOK_DIALECT: 'agy' }),
      ).toEqual({});

      // 2. Claude: PostToolUse injects additionalContext, PreToolUse denies urgent
      writeFileSync(
        inboxPath,
        JSON.stringify({
          turnId: 't2',
          agentId: 'claude',
          agentName: 'Claude',
          items: [
            {
              id: 'm2',
              fromId: 'user',
              fromName: 'You',
              content: '请补充边界测试',
              priority: 'normal',
              createdAt: Date.now(),
              status: 'pending',
            },
          ],
        }),
        'utf-8',
      );
      const claudePost = runHookScript(['PostToolUse'], {
        BRAINSTORMIC_INBOX_FILE: inboxPath,
        BRAINSTORMIC_HOOK_DIALECT: 'claude',
      }) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
      expect(claudePost.hookSpecificOutput?.hookEventName).toBe('PostToolUse');
      expect(claudePost.hookSpecificOutput?.additionalContext).toContain('请补充边界测试');

      writeFileSync(
        inboxPath,
        JSON.stringify({
          turnId: 't2',
          agentId: 'claude',
          agentName: 'Claude',
          items: [
            {
              id: 'm3',
              fromId: 'user',
              fromName: 'You',
              content: '停手！不要删这个文件',
              priority: 'urgent',
              createdAt: Date.now(),
              status: 'pending',
            },
          ],
        }),
        'utf-8',
      );
      const claudeUrgent = runHookScript(['PreToolUse'], {
        BRAINSTORMIC_INBOX_FILE: inboxPath,
        BRAINSTORMIC_HOOK_DIALECT: 'claude',
      }) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
      expect(claudeUrgent.hookSpecificOutput?.permissionDecision).toBe('deny');
      expect(claudeUrgent.hookSpecificOutput?.permissionDecisionReason).toContain('不要删这个文件');

      // 3. Codex: PostToolUse additionalContext & Stop block
      writeFileSync(
        inboxPath,
        JSON.stringify({
          turnId: 't3',
          agentId: 'codex',
          agentName: 'Codex',
          items: [
            {
              id: 'm4',
              fromId: 'user',
              fromName: 'You',
              content: '注意 Windows 路径分隔符',
              priority: 'normal',
              createdAt: Date.now(),
              status: 'pending',
            },
          ],
        }),
        'utf-8',
      );
      const codexPost = runHookScript(['PostToolUse'], {
        BRAINSTORMIC_INBOX_FILE: inboxPath,
        BRAINSTORMIC_HOOK_DIALECT: 'codex',
      }) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
      expect(codexPost.hookSpecificOutput?.hookEventName).toBe('PostToolUse');
      expect(codexPost.hookSpecificOutput?.additionalContext).toContain('Windows 路径分隔符');

      const savedInbox = JSON.parse(readFileSync(inboxPath, 'utf-8')) as {
        items: Array<{ status: string; deliveryState?: string }>;
      };
      expect(savedInbox.items[0]?.status).toBe('delivered');
      expect(savedInbox.items[0]?.deliveryState).toBe('hook_emitted');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Adapter Hook argument wiring', () => {
  it('passes --settings to Claude and --dangerously-bypass-hook-trust to Codex only when inbox requests it', () => {
    const baseReq: AdapterInvokeRequest = {
      agent: DEFAULT_CONFIG.agents[0]!,
      prompt: 'hi',
      cwd: process.cwd(),
      permissionMode: 'read-only',
      allowEdit: false,
      timeoutMs: 30000,
      signal: new AbortController().signal,
    };

    expect(buildClaudeArgs(baseReq)).not.toContain('--settings');
    expect(
      buildClaudeArgs({
        ...baseReq,
        inbox: {
          inboxFile: '/tmp/a.json',
          dialect: 'claude',
          claudeSettingsPath: '/tmp/claude-hooks.json',
          env: { BRAINSTORMIC_INBOX_FILE: '/tmp/a.json', BRAINSTORMIC_HOOK_DIALECT: 'claude' },
        },
      }),
    ).toContain('/tmp/claude-hooks.json');

    expect(buildCodexArgs(baseReq)).not.toContain('--dangerously-bypass-hook-trust');
    expect(
      buildCodexArgs({
        ...baseReq,
        inbox: {
          inboxFile: '/tmp/b.json',
          dialect: 'codex',
          codexBypassHookTrust: true,
          env: { BRAINSTORMIC_INBOX_FILE: '/tmp/b.json', BRAINSTORMIC_HOOK_DIALECT: 'codex' },
        },
      }),
    ).toContain('--dangerously-bypass-hook-trust');
  });
});

describe('Concurrent live collaboration: side-chat, live progress snapshot, write lease & mid-turn inbox', () => {
  it('lets B chat concurrently with live progress of A, auto-downgrades B to read-only under write lease, and delivers B -> A via mid-turn Hook inbox', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-live-'));
    try {
      let releaseClaude!: () => void;
      let claudeReqCaptured: AdapterInvokeRequest | undefined;
      let codexReqCaptured: AdapterInvokeRequest | undefined;

      const slowClaude: AgentAdapter = {
        kind: 'claude',
        async checkAvailable(): Promise<AdapterHealth> {
          return { ok: true };
        },
        async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
          claudeReqCaptured = req;
          yield { type: 'session_init', sessionId: 'claude-live-sess-1' };
          yield { type: 'thinking_delta', text: '正在分析 room.ts 的并发波次结构', channel: 'reasoning' };
          yield { type: 'tool_use', toolName: 'Read', summary: 'src/core/room.ts' };
          yield { type: 'text_delta', text: '初步重构思路：' };
          await new Promise<void>((r) => {
            releaseClaude = r;
          });
          // Simulate Hook firing mid-turn on the next PostToolUse inside Claude CLI
          if (req.inbox?.env) {
            runHookScript(['PostToolUse'], req.inbox.env);
          }
          yield { type: 'text_delta', text: '已吸收 Codex 步间建议并完成重构。' };
          yield { type: 'done' };
        },
      };

      const observerCodex: AgentAdapter = {
        kind: 'codex',
        async checkAvailable(): Promise<AdapterHealth> {
          return { ok: true };
        },
        async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
          codexReqCaptured = req;
          const reply = '看了 Claude 的实时进度，方向不错，但要补并发单测。\n@claude 请记得给 writeLease 补一个并发回归测试';
          yield { type: 'text_delta', text: reply };
          yield { type: 'done', finalText: reply };
        },
      };

      const cfg = makeConfig({ permissionMode: 'full', allowEdit: true, workspaceConcurrency: 'serial' });
      cfg.agents = cfg.agents.filter((a) => a.id === 'claude' || a.id === 'codex');

      const room = new BrainstormRoom({
        config: cfg,
        adapters: new Map<AdapterKind, AgentAdapter>([
          ['claude', slowClaude],
          ['codex', observerCodex],
        ]),
        cwd: tempDir,
        store: new SessionStore(tempDir),
      });

      const events: RoomEvent[] = [];
      room.onEvent((e) => events.push(e));

      // 1. Start A (Claude) in full mode — acquires workspace write lease
      const claudeWave = room.dispatchUserMessage('@claude 请开始重构 room.ts');
      await new Promise((r) => setTimeout(r, 30));
      expect(room.isBusy).toBe(true);
      expect(claudeReqCaptured?.permissionMode).toBe('full');
      expect(claudeReqCaptured?.inbox?.claudeSettingsPath).toBeTruthy();
      expect(existsSync(claudeReqCaptured!.inbox!.claudeSettingsPath!)).toBe(true);

      // 2. While A is running, chat concurrently with B (Codex) — A must NOT be aborted!
      const codexDispatch = await room.dispatchUserMessage('@codex 侧头看看 Claude 当前的进度和方向对不对？');
      expect(codexDispatch.mode).toBe('concurrent');
      expect(claudeReqCaptured?.signal.aborted).toBe(false);

      // B must have been auto-downgraded to read-only while A holds the write lease
      expect(codexReqCaptured?.permissionMode).toBe('read-only');
      expect(codexReqCaptured?.allowEdit).toBe(false);
      // B's prompt must contain A's live progress snapshot (tool names and public text only)
      expect(codexReqCaptured?.prompt).toContain('[队友实时工作进度快照');
      expect(codexReqCaptured?.prompt).toContain('Read');
      expect(codexReqCaptured?.prompt).not.toContain('Read(src/core/room.ts)');
      expect(codexReqCaptured?.prompt).not.toContain('正在分析 room.ts 的并发波次结构');
      expect(codexReqCaptured?.prompt).toContain('初步重构思路：');

      // Because B ended with line-start `@claude ...` while Claude is running, it must be queued into Claude's inbox
      expect(events.some((e) => e.type === 'inbox_queued' && e.agentId === 'claude' && e.fromId === 'codex')).toBe(true);

      // 3. Release Claude -> its simulated PostToolUse Hook consumes the inbox mid-turn
      releaseClaude();
      await claudeWave;

      expect(events.some((e) => e.type === 'inbox_delivered' && e.agentId === 'claude')).toBe(true);
      expect(room.getMessages().some((m) => m.senderId === 'claude' && m.content.includes('已吸收 Codex 步间建议'))).toBe(true);
      // Temp claude settings & inbox files must be cleaned up after turn finishes
      expect(existsSync(claudeReqCaptured!.inbox!.claudeSettingsPath!)).toBe(false);
      expect(existsSync(claudeReqCaptured!.inbox!.inboxFile)).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('auto-relays undelivered inbox messages after turn end when CLI does not invoke Hook', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-inbox-fallback-'));
    try {
      let releaseFirst!: () => void;
      let calls = 0;
      const prompts: string[] = [];

      const nonHookGemini: AgentAdapter = {
        kind: 'gemini',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke(req) {
          calls += 1;
          prompts.push(req.prompt);
          if (calls === 1) {
            yield { type: 'text_delta', text: 'FIRST_PASS' };
            await new Promise<void>((r) => {
              releaseFirst = r;
            });
            yield { type: 'done', finalText: 'FIRST_PASS' };
            return;
          }
          yield { type: 'text_delta', text: 'FOLLOWUP_AFTER_INBOX' };
          yield { type: 'done', finalText: 'FOLLOWUP_AFTER_INBOX' };
        },
      };

      const cfg = makeConfig({ permissionMode: 'read-only', allowEdit: false });
      cfg.agents = cfg.agents.filter((a) => a.id === 'gemini');
      const room = new BrainstormRoom({
        config: cfg,
        adapters: new Map<AdapterKind, AgentAdapter>([['gemini', nonHookGemini]]),
        cwd: tempDir,
      });

      const wave = room.dispatchUserMessage('@gemini 先分析架构');
      await new Promise((r) => setTimeout(r, 25));

      // Whisper to running Gemini (which has no Hook support)
      const whisper = await room.dispatchUserMessage('@gemini 顺便加上成本估算');
      expect(whisper.mode).toBe('inbox');
      expect(whisper.inboxTargets).toEqual(['gemini']);

      releaseFirst();
      await wave;

      expect(calls).toBe(2);
      expect(prompts[1]?.split('顺便加上成本估算')).toHaveLength(2);
      expect(room.getPendingTargets()).toEqual([]);
      expect(room.getMessages().some((m) => m.content === 'FOLLOWUP_AFTER_INBOX')).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('supports targeted single-agent stop via POST /api/stop without disturbing concurrent peers', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-web-live-'));
    let releaseCodex!: () => void;

    const hangingClaude: AgentAdapter = {
      kind: 'claude',
      async checkAvailable() {
        return { ok: true };
      },
      async *invoke(req) {
        yield { type: 'thinking_delta', text: '长时间分析中...', channel: 'reasoning' };
        await new Promise<void>((resolve) => {
          req.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    };

    const steadyCodex: AgentAdapter = {
      kind: 'codex',
      async checkAvailable() {
        return { ok: true };
      },
      async *invoke(req) {
        yield { type: 'text_delta', text: 'CODEX_SIDE_OK' };
        await new Promise<void>((resolve) => {
          releaseCodex = resolve;
          req.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        if (!req.signal.aborted) {
          yield { type: 'done', finalText: 'CODEX_SIDE_OK' };
        }
      },
    };

    const cfg = makeConfig({ permissionMode: 'read-only', allowEdit: false });
    cfg.agents = cfg.agents.filter((a) => a.id === 'claude' || a.id === 'codex');

    const handle = await startWebServer({
      config: cfg,
      cwd: tempDir,
      port: 0,
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['claude', hangingClaude],
        ['codex', steadyCodex],
      ]),
      store: new SessionStore(tempDir),
    });

    try {
      await fetch(`${handle.url}/api/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '@claude 开始长分析' }),
      });
      await new Promise((r) => setTimeout(r, 30));

      // Concurrently talk to Codex via auto live-collaboration mode
      await fetch(`${handle.url}/api/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '@codex 旁路讨论一下', mode: 'auto' }),
      });
      await new Promise((r) => setTimeout(r, 30));

      // Both should be active in snapshot
      const midSnap = (await (await fetch(`${handle.url}/api/state`)).json()) as {
        activeTurns: Array<{ agentId: string }>;
      };
      expect(midSnap.activeTurns.map((t) => t.agentId).sort()).toEqual(['claude', 'codex']);

      // Stop ONLY Claude
      const stopRes = await fetch(`${handle.url}/api/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'claude' }),
      });
      expect(stopRes.status).toBe(200);
      await new Promise((r) => setTimeout(r, 30));

      // Release Codex — it must still complete cleanly (NOT canceled!)
      releaseCodex();
      let finalSnap: {
        isBusy: boolean;
        messages: Array<{ senderId: string; content: string; meta?: { status?: string } }>;
      } | null = null;
      for (let i = 0; i < 30; i += 1) {
        const snap = (await (await fetch(`${handle.url}/api/state`)).json()) as NonNullable<typeof finalSnap>;
        if (!snap.isBusy && snap.messages.some((m) => m.senderId === 'codex' && m.content === 'CODEX_SIDE_OK')) {
          finalSnap = snap;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(finalSnap).not.toBeNull();
      expect(finalSnap?.messages.find((m) => m.senderId === 'claude')?.meta?.status).toBe('canceled');
      expect(finalSnap?.messages.find((m) => m.senderId === 'codex')?.meta?.status).toBeUndefined();
    } finally {
      await handle.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Live 1.1: single-agent mutex, adapter read-only capability, and permission consistency', () => {
  it('never runs the same agent concurrently when a queued member in a serial wave is side-invoked (and targeted stop cancels both running and queued waits)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-live11-mutex-'));
    try {
      let releaseClaude!: () => void;
      const codexReleases: Array<() => void> = [];
      let activeCodex = 0;
      let maxConcurrentCodex = 0;
      const codexModes: string[] = [];

      const slowClaude: AgentAdapter = {
        kind: 'claude',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke() {
          yield { type: 'text_delta', text: 'CLAUDE_DONE' };
          await new Promise<void>((r) => {
            releaseClaude = r;
          });
          yield { type: 'done', finalText: 'CLAUDE_DONE' };
        },
      };

      const trackedCodex: AgentAdapter = {
        kind: 'codex',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke(req) {
          activeCodex += 1;
          maxConcurrentCodex = Math.max(maxConcurrentCodex, activeCodex);
          codexModes.push(req.permissionMode);
          try {
            yield { type: 'text_delta', text: `CODEX_${codexModes.length}` };
            await new Promise<void>((resolve) => {
              codexReleases.push(resolve);
              req.signal.addEventListener('abort', () => resolve(), { once: true });
            });
            if (!req.signal.aborted) {
              yield { type: 'done', finalText: `CODEX_${codexModes.length}` };
            }
          } finally {
            activeCodex -= 1;
          }
        },
      };

      const cfg = makeConfig({ permissionMode: 'full', allowEdit: true, workspaceConcurrency: 'serial' });
      cfg.agents = cfg.agents.filter((a) => a.id === 'claude' || a.id === 'codex');

      const room = new BrainstormRoom({
        config: cfg,
        adapters: new Map<AdapterKind, AgentAdapter>([
          ['claude', slowClaude],
          ['codex', trackedCodex],
        ]),
        cwd: tempDir,
      });

      // T1: address Claude + Codex in full mode -> Claude runs, Codex is queued behind it
      const wave1 = room.dispatchUserMessage('@claude @codex 顺序协作任务');
      await new Promise((r) => setTimeout(r, 25));

      // T2: side-invoke Codex -> Codex runs concurrently as read-only observer
      const wave2 = room.dispatchUserMessage('@codex 旁路先看一下');
      await new Promise((r) => setTimeout(r, 25));
      expect(activeCodex).toBe(1);

      // T3: Claude finishes -> wave1 advances to Codex, which MUST wait for wave2's Codex rather than overlapping
      releaseClaude();
      await new Promise((r) => setTimeout(r, 40));

      expect(maxConcurrentCodex).toBe(1);
      expect(activeCodex).toBe(1);
      expect(room.getActiveTurns().filter((t) => t.agentId === 'codex')).toHaveLength(1);

      // T4: targeted stop on Codex must abort both the active wave2 turn and the queued wave1 wait cleanly
      const turnId = room.getActiveTurns().find(t => t.agentId === 'codex')!.turnId;
      expect(room.abortCurrentWave({ agentId: 'codex', turnId: 'expired' })).toBe(false);
      expect(room.abortCurrentWave({ agentId: 'codex', turnId })).toBe(true);
      await Promise.all([wave1, wave2]);

      expect(maxConcurrentCodex).toBe(1);
      expect(activeCodex).toBe(0);
      expect(room.getActiveTurns()).toHaveLength(0);
      expect(codexModes).toEqual(['read-only']);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('serializes two concurrent side-waves passing the ball to the same idle peer C without overlapping', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-live11-pass-'));
    try {
      let releaseA!: () => void;
      let releaseB!: () => void;
      let activeC = 0;
      let maxConcurrentC = 0;
      let cCalls = 0;

      const makePasser = (kind: 'claude' | 'codex', onReady: (rel: () => void) => void): AgentAdapter => ({
        kind,
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke() {
          await new Promise<void>((r) => onReady(r));
          const text = `来自 ${kind}\n@gemini 请复核`;
          yield { type: 'text_delta', text };
          yield { type: 'done', finalText: text };
        },
      });

      const targetC: AgentAdapter = {
        kind: 'gemini',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke() {
          activeC += 1;
          cCalls += 1;
          maxConcurrentC = Math.max(maxConcurrentC, activeC);
          try {
            await new Promise((r) => setTimeout(r, 35));
            const out = `GEMINI_REPLY_${cCalls}`;
            yield { type: 'text_delta', text: out };
            yield { type: 'done', finalText: out };
          } finally {
            activeC -= 1;
          }
        },
      };

      const cfg = makeConfig({ permissionMode: 'read-only', allowEdit: false });
      cfg.agents = cfg.agents.filter((a) => ['claude', 'codex', 'gemini'].includes(a.id));

      const room = new BrainstormRoom({
        config: cfg,
        adapters: new Map<AdapterKind, AgentAdapter>([
          ['claude', makePasser('claude', (r) => (releaseA = r))],
          ['codex', makePasser('codex', (r) => (releaseB = r))],
          ['gemini', targetC],
        ]),
        cwd: tempDir,
      });

      const w1 = room.dispatchUserMessage('@claude 支线1');
      await new Promise((r) => setTimeout(r, 15));
      const w2 = room.dispatchUserMessage('@codex 支线2');
      await new Promise((r) => setTimeout(r, 15));

      // Release both at the exact same tick so both pass to idle Gemini simultaneously
      releaseA();
      releaseB();
      await Promise.all([w1, w2]);

      expect(maxConcurrentC).toBe(1);
      expect(cCalls).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('queues custom-cli behind an active write lease instead of pretending it supports read-only isolation', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-live11-custom-'));
    try {
      let releaseClaude!: () => void;
      let claudeDone = false;
      let customStartedAfterClaudeDone = false;
      let customMode: string | undefined;

      const writerClaude: AgentAdapter = {
        kind: 'claude',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke() {
          yield { type: 'text_delta', text: 'CLAUDE_WRITING' };
          await new Promise<void>((r) => {
            releaseClaude = r;
          });
          claudeDone = true;
          yield { type: 'done', finalText: 'CLAUDE_WRITING' };
        },
      };

      const customCli: AgentAdapter = {
        kind: 'custom-cli',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke(req) {
          customStartedAfterClaudeDone = claudeDone;
          customMode = req.permissionMode;
          yield { type: 'text_delta', text: 'CUSTOM_DONE' };
          yield { type: 'done', finalText: 'CUSTOM_DONE' };
        },
      };

      const cfg = makeConfig({ permissionMode: 'full', allowEdit: true, workspaceConcurrency: 'serial' });
      cfg.agents = [
        cfg.agents.find((a) => a.id === 'claude')!,
        {
          id: 'custom1',
          name: 'CustomTool',
          adapter: 'custom-cli',
          command: 'custom-bin',
          aliases: ['@custom1'],
          role: '本地脚本工具',
          enabled: true,
        },
      ];

      const room = new BrainstormRoom({
        config: cfg,
        adapters: new Map<AdapterKind, AgentAdapter>([
          ['claude', writerClaude],
          ['custom-cli', customCli],
        ]),
        cwd: tempDir,
      });

      const w1 = room.dispatchUserMessage('@claude 写入文件');
      await new Promise((r) => setTimeout(r, 25));

      const w2 = room.dispatchUserMessage('@custom1 并发检查');
      await new Promise((r) => setTimeout(r, 35));

      // Custom CLI must still be waiting for Claude's write lease rather than running concurrently
      expect(customMode).toBeUndefined();
      expect(room.getActiveTurns().map((t) => t.agentId)).toEqual(['claude']);

      releaseClaude();
      await Promise.all([w1, w2]);

      expect(customStartedAfterClaudeDone).toBe(true);
      const msg = room.getMessages().find(m => m.senderId === 'custom1');
      expect(msg?.meta?.diagnostics?.timing?.queueMs).toBeGreaterThanOrEqual(25);
      expect(customMode).toBe('full');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('reports consistent effectivePermissionMode, configuredPermissionMode and hasWriteLease across turn_start events and TurnDiagnostics', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-live11-perm-'));
    try {
      let releaseClaude!: () => void;

      const writerClaude: AgentAdapter = {
        kind: 'claude',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke() {
          yield { type: 'text_delta', text: 'CLAUDE_OK' };
          await new Promise<void>((r) => {
            releaseClaude = r;
          });
          yield { type: 'done', finalText: 'CLAUDE_OK', command: 'claude', args: [] };
        },
      };

      const observerCodex: AgentAdapter = {
        kind: 'codex',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke() {
          yield { type: 'text_delta', text: 'CODEX_OK' };
          yield { type: 'done', finalText: 'CODEX_OK', command: 'codex', args: [] };
        },
      };

      const cfg = makeConfig({ permissionMode: 'full', allowEdit: true, workspaceConcurrency: 'serial' });
      cfg.agents = cfg.agents.filter((a) => a.id === 'claude' || a.id === 'codex');

      const room = new BrainstormRoom({
        config: cfg,
        adapters: new Map<AdapterKind, AgentAdapter>([
          ['claude', writerClaude],
          ['codex', observerCodex],
        ]),
        cwd: tempDir,
      });

      const turnStarts: Array<Extract<RoomEvent, { type: 'turn_start' }>> = [];
      room.onEvent((ev) => {
        if (ev.type === 'turn_start') turnStarts.push(ev);
      });

      const w1 = room.dispatchUserMessage('@claude 改代码');
      await new Promise((r) => setTimeout(r, 25));
      await room.dispatchUserMessage('@codex 只读审查');
      releaseClaude();
      await w1;

      const claudeStart = turnStarts.find((e) => e.agentId === 'claude');
      const codexStart = turnStarts.find((e) => e.agentId === 'codex');
      expect(claudeStart?.configuredPermissionMode).toBe('full');
      expect(claudeStart?.effectivePermissionMode).toBe('full');
      expect(claudeStart?.hasWriteLease).toBe(true);
      expect(codexStart?.configuredPermissionMode).toBe('full');
      expect(codexStart?.effectivePermissionMode).toBe('read-only');
      expect(codexStart?.hasWriteLease).toBe(false);

      const claudeDiag = room.getMessages().find((m) => m.senderId === 'claude')?.meta?.diagnostics as
        | { permissionMode?: string; configuredPermissionMode?: string; effectivePermissionMode?: string; hasWriteLease?: boolean }
        | undefined;
      const codexDiag = room.getMessages().find((m) => m.senderId === 'codex')?.meta?.diagnostics as
        | { permissionMode?: string; configuredPermissionMode?: string; effectivePermissionMode?: string; hasWriteLease?: boolean }
        | undefined;

      expect(claudeDiag?.permissionMode).toBe('full');
      expect(claudeDiag?.configuredPermissionMode).toBe('full');
      expect(claudeDiag?.effectivePermissionMode).toBe('full');
      expect(claudeDiag?.hasWriteLease).toBe(true);

      expect(codexDiag?.permissionMode).toBe('read-only');
      expect(codexDiag?.configuredPermissionMode).toBe('full');
      expect(codexDiag?.effectivePermissionMode).toBe('read-only');
      expect(codexDiag?.hasWriteLease).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('serializes back-to-back targeted steers on one busy agent without overlapping it or aborting a concurrent peer', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-live11-steer-'));
    try {
      let releaseClaude!: () => void;
      let activeCodex = 0;
      let maxConcurrentCodex = 0;
      const codexPrompts: string[] = [];

      const steadyClaude: AgentAdapter = {
        kind: 'claude',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke(req) {
          yield { type: 'text_delta', text: 'CLAUDE_STEADY' };
          await new Promise<void>((r) => {
            releaseClaude = r;
            req.signal.addEventListener('abort', () => r(), { once: true });
          });
          if (!req.signal.aborted) {
            yield { type: 'done', finalText: 'CLAUDE_STEADY' };
          }
        },
      };

      const steerableCodex: AgentAdapter = {
        kind: 'codex',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke(req) {
          activeCodex += 1;
          maxConcurrentCodex = Math.max(maxConcurrentCodex, activeCodex);
          codexPrompts.push(req.prompt);
          try {
            if (req.prompt.includes('纠偏2')) {
              yield { type: 'text_delta', text: 'CODEX_STEER_2_OK' };
              yield { type: 'done', finalText: 'CODEX_STEER_2_OK' };
              return;
            }
            yield { type: 'text_delta', text: 'CODEX_WAIT' };
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 400);
              req.signal.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  resolve();
                },
                { once: true },
              );
            });
            if (!req.signal.aborted) {
              yield { type: 'done', finalText: 'CODEX_UNABORTED' };
            }
          } finally {
            activeCodex -= 1;
          }
        },
      };

      const cfg = makeConfig({ permissionMode: 'full', allowEdit: true, workspaceConcurrency: 'serial' });
      cfg.agents = cfg.agents.filter((a) => a.id === 'claude' || a.id === 'codex');

      const room = new BrainstormRoom({
        config: cfg,
        adapters: new Map<AdapterKind, AgentAdapter>([
          ['claude', steadyClaude],
          ['codex', steerableCodex],
        ]),
        cwd: tempDir,
      });

      const wClaude = room.dispatchUserMessage('@claude 稳步执行');
      await new Promise((r) => setTimeout(r, 20));
      const wCodex = room.dispatchUserMessage('@codex 初始任务');
      await new Promise((r) => setTimeout(r, 20));

      const steer1 = room.dispatchUserMessage('@codex 纠偏1', { mode: 'steer' });
      const steer2 = room.dispatchUserMessage('@codex 纠偏2', { mode: 'steer' });

      await Promise.all([wCodex, steer1, steer2]);
      releaseClaude();
      await wClaude;

      expect(maxConcurrentCodex).toBe(1);
      const claudeTurns = room.getTurns().filter((t) => t.agentId === 'claude');
      expect(claudeTurns).toHaveLength(1);
      expect(claudeTurns[0]?.status).toBe('completed');
      const codexTurns = room.getTurns().filter((t) => t.agentId === 'codex');
      expect(codexTurns.some((t) => t.status === 'canceled')).toBe(true);
      expect(room.getMessages().some((m) => m.senderId === 'codex' && m.content === 'CODEX_STEER_2_OK')).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Roundtable concurrent aside collaboration & inbox relay', () => {
  it('lets an idle agent inspect running roundtable peer progress, whisper via Hook inbox, isolates aside context, and preserves primary session', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-rt-aside-'));
    try {
      let releaseClaudePhase1!: () => void;
      const claudePhasePrompts: string[] = [];
      const codexRequests: AdapterInvokeRequest[] = [];
      let claudePhase1ReceivedWhisper = '';

      const claudeAdapter: AgentAdapter = {
        kind: 'claude',
        capabilities: { supportsReadOnly: true, supportsMidTurnInbox: true, supportsNativeResume: true },
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke(req) {
          claudePhasePrompts.push(req.prompt);
          if (req.prompt.includes('圆桌脑暴 · 阶段 1')) {
            yield { type: 'thinking_delta', text: 'CLAUDE_THINKING_ON_CONCURRENCY', channel: 'reasoning' };
            yield { type: 'tool_use', toolName: 'Read', summary: 'src/core/room.ts' };
            await new Promise<void>((resolve) => {
              releaseClaudePhase1 = resolve;
            });
            if (req.inbox?.env) {
              const hookOut = runHookScript(['PostToolUse'], req.inbox.env) as {
                hookSpecificOutput?: { additionalContext?: string };
              };
              claudePhase1ReceivedWhisper = hookOut.hookSpecificOutput?.additionalContext ?? '';
            }
            yield { type: 'text_delta', text: 'CLAUDE_P1_DONE' };
            yield { type: 'done', finalText: 'CLAUDE_P1_DONE' };
            return;
          }
          yield { type: 'text_delta', text: 'CLAUDE_LATER_DONE' };
          yield { type: 'done', finalText: 'CLAUDE_LATER_DONE' };
        },
      };

      const codexAdapter: AgentAdapter = {
        kind: 'codex',
        capabilities: { supportsReadOnly: true, supportsMidTurnInbox: true, supportsNativeResume: true },
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke(req) {
          codexRequests.push(req);
          yield { type: 'session_init', sessionId: `codex-sess-${codexRequests.length}` };
          if (req.prompt.includes('帮我看看 claude')) {
            const reply = 'ASIDE_OBSERVATION\n@claude 请补充边界条件处理';
            yield { type: 'text_delta', text: reply };
            yield { type: 'done', finalText: reply };
            return;
          }
          const idx = codexRequests.length;
          const reply = `CODEX_TURN_${idx}`;
          yield { type: 'text_delta', text: reply };
          yield { type: 'done', finalText: reply };
        },
      };

      const geminiAdapter: AgentAdapter = {
        kind: 'gemini',
        capabilities: { supportsReadOnly: true, supportsMidTurnInbox: false, supportsNativeResume: true },
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke() {
          yield { type: 'text_delta', text: 'GEMINI_OK' };
          yield { type: 'done', finalText: 'GEMINI_OK' };
        },
      };

      const cfg = makeConfig({ permissionMode: 'full', allowEdit: true, workspaceConcurrency: 'serial' });
      cfg.agents = cfg.agents.filter((a) => a.id === 'claude' || a.id === 'codex' || a.id === 'gemini');

      const room = new BrainstormRoom({
        config: cfg,
        adapters: new Map<AdapterKind, AgentAdapter>([
          ['claude', claudeAdapter],
          ['codex', codexAdapter],
          ['gemini', geminiAdapter],
        ]),
        cwd: tempDir,
      });

      const events: RoomEvent[] = [];
      room.onEvent((ev) => events.push(ev));

      // Establish primary `full` session for codex first
      await room.dispatchUserMessage('@codex 初始化主会话');
      expect(codexRequests[0]).toMatchObject({ permissionMode: 'full', sessionId: undefined });

      const rtPromise = room.runRoundtable('并发协同架构');
      // Wait until codex finishes Phase 1 (idle) while claude is still busy in Phase 1
      for (let i = 0; i < 100; i += 1) {
        const busy = room.getBusyAgentIds();
        if (busy.includes('claude') && !busy.includes('codex') && !busy.includes('gemini') && releaseClaudePhase1) {
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(room.getActiveProtocol()).toBe('roundtable');
      expect(room.getBusyAgentIds()).toEqual(['claude']);

      // Global steer must be rejected during roundtable
      await expect(room.dispatchUserMessage('@claude 硬切重跑', { mode: 'steer' })).rejects.toThrow(/圆桌进行中/);

      // Idle codex can chat aside, inspect claude live phase + thinking + tools, and whisper to claude!
      const asideRes = await room.dispatchUserMessage('@codex 帮我看看 claude 现在思路有啥遗漏，提醒它一下');
      expect(asideRes.mode).toBe('concurrent');

      const asidePrompt = codexRequests.find((r) => r.prompt.includes('帮我看看 claude'))?.prompt ?? '';
      expect(asidePrompt).toContain('阶段1·独立思考');
      expect(asidePrompt).toContain('CLAUDE_THINKING_ON_CONCURRENCY');
      expect(asidePrompt).toContain('Read');
      expect(asidePrompt).toContain('圆桌并发旁路协作');
      expect(codexRequests.find((r) => r.prompt.includes('帮我看看 claude'))?.permissionMode).toBe('read-only');

      expect(events.some((e) => e.type === 'inbox_queued' && e.agentId === 'claude' && e.fromId === 'codex')).toBe(true);
      expect(events.some((e) => e.type === 'pass_ball' && e.fromId === 'codex' && e.toIds.includes('claude'))).toBe(true);

      releaseClaudePhase1();
      await rtPromise;

      expect(room.getActiveProtocol()).toBeNull();
      expect(room.getMessages().some(m => m.role === 'system' && m.content.includes('跨成员介入'))).toBe(true);
      expect(claudePhase1ReceivedWhisper).toContain('请补充边界条件处理');

      // Aside messages must be excluded from roundtable Phase 2 / Phase 3 prompts
      const phase2ClaudePrompt = claudePhasePrompts[1] ?? '';
      expect(phase2ClaudePrompt).not.toContain('ASIDE_OBSERVATION');
      expect(phase2ClaudePrompt).not.toContain('帮我看看 claude');

      const synthPrompt = claudePhasePrompts.find((p) => p.includes('阶段 3')) ?? '';
      expect(synthPrompt).not.toContain('ASIDE_OBSERVATION');
      expect(synthPrompt).not.toContain('帮我看看 claude');

      // Primary full session for codex stays intact after roundtable + aside
      await room.dispatchUserMessage('@codex 回到主写会话');
      expect(codexRequests.at(-1)).toMatchObject({ permissionMode: 'full', sessionId: 'codex-sess-1' });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('carries undelivered roundtable whispers into Phase 2, triggers Phase 3 synthesis follow-up, and keeps /vote exclusive', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-rt-fallback-'));
    try {
      let releaseCodexP1!: () => void;
      let releaseClaudeP3!: () => void;
      const codexPrompts: string[] = [];
      const claudePrompts: string[] = [];

      const claudeAdapter: AgentAdapter = {
        kind: 'claude',
        capabilities: { supportsReadOnly: true, supportsMidTurnInbox: true, supportsNativeResume: true },
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke(req) {
          claudePrompts.push(req.prompt);
          if (req.prompt.includes('圆桌脑暴 · 阶段 3') && !req.prompt.includes('补充回滚方案')) {
            yield { type: 'text_delta', text: '### 核心共识\n- 初稿方案' };
            await new Promise<void>((r) => {
              releaseClaudeP3 = r;
            });
            yield { type: 'done', finalText: '### 核心共识\n- 初稿方案' };
            return;
          }
          if (req.prompt.includes('补充回滚方案')) {
            const updated = '### 核心共识\n- 已补充回滚方案\n### 行动项\n- 验证灰度回滚';
            yield { type: 'text_delta', text: updated };
            yield { type: 'done', finalText: updated };
            return;
          }
          yield { type: 'text_delta', text: 'CLAUDE_OK' };
          yield { type: 'done', finalText: 'CLAUDE_OK' };
        },
      };

      const codexAdapter: AgentAdapter = {
        kind: 'codex',
        capabilities: { supportsReadOnly: true, supportsMidTurnInbox: true, supportsNativeResume: true },
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke(req) {
          codexPrompts.push(req.prompt);
          if (req.prompt.includes('圆桌脑暴 · 阶段 1')) {
            await new Promise<void>((r) => {
              releaseCodexP1 = r;
            });
            // Finishes WITHOUT reading Hook inbox -> undelivered!
            yield { type: 'text_delta', text: 'CODEX_P1' };
            yield { type: 'done', finalText: 'CODEX_P1' };
            return;
          }
          yield { type: 'text_delta', text: 'CODEX_P2' };
          yield { type: 'done', finalText: 'CODEX_P2' };
        },
      };

      const cfg = makeConfig({ permissionMode: 'full', allowEdit: true, workspaceConcurrency: 'serial' });
      cfg.agents = cfg.agents.filter((a) => a.id === 'claude' || a.id === 'codex');
      const room = new BrainstormRoom({
        config: cfg,
        adapters: new Map<AdapterKind, AgentAdapter>([
          ['claude', claudeAdapter],
          ['codex', codexAdapter],
        ]),
        cwd: tempDir,
      });

      const events: RoomEvent[] = [];
      room.onEvent((ev) => events.push(ev));

      const rtPromise = room.runRoundtable('回滚策略', { synthesizerId: 'claude' });
      for (let i = 0; i < 100 && !releaseCodexP1; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }

      // Send whisper directly to running codex in Phase 1 (codex won't read hook before finishing Phase 1)
      const p1Whisper = await room.dispatchUserMessage('@codex 阶段1收尾补充：考虑冷启动超时');
      expect(p1Whisper.mode).toBe('inbox');
      releaseCodexP1();

      // Wait for Phase 3 synthesis to pause on claude
      for (let i = 0; i < 150 && !releaseClaudeP3; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(releaseClaudeP3).toBeTypeOf('function');

      // Send whisper directly to synthesizer claude during Phase 3
      await room.dispatchUserMessage('@claude 请补充回滚方案');
      releaseClaudeP3();
      await rtPromise;

      // Phase 1 undelivered whisper carried into Codex Phase 2 prompt
      expect(codexPrompts[1]).toContain('考虑冷启动超时');
      expect(events.some((e) => e.type === 'inbox_status' && e.agentId === 'codex' && e.deliveryState === 'fallback_pending')).toBe(true);
      expect(events.some((e) => e.type === 'inbox_status' && e.agentId === 'codex' && e.deliveryState === 'turn_completed')).toBe(true);

      // Phase 3 undelivered whisper triggered synthesis follow-up & updated decisionLedger
      expect(claudePrompts.some((p) => p.includes('补充回滚方案'))).toBe(true);
      expect(room.getDecisionLedger()?.consensus).toContain('已补充回滚方案');

      // Meanwhile /vote remains strictly exclusive
      let releaseVote!: () => void;
      const slowVoter: AgentAdapter = {
        kind: 'claude',
        capabilities: { supportsReadOnly: true },
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke() {
          await new Promise<void>((r) => {
            releaseVote = r;
          });
          yield { type: 'text_delta', text: '[VOTE:A]' };
          yield { type: 'done', finalText: '[VOTE:A]' };
        },
      };
      const voteRoom = new BrainstormRoom({
        config: { ...cfg, agents: cfg.agents.slice(0, 1) },
        adapters: new Map<AdapterKind, AgentAdapter>([['claude', slowVoter]]),
        cwd: tempDir,
      });
      const votePromise = voteRoom.runVote('投票测试', ['A', 'B']);
      for (let i = 0; i < 50 && !releaseVote; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      await expect(voteRoom.dispatchUserMessage('@claude 投票中插话')).rejects.toThrow(/独占协议进行中/);
      releaseVote();
      await votePromise;
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

it('does not auto-replay a claimed inbox item after a Hook exits without acknowledgement', async () => {
  const { TurnInboxManager } = await import('../src/core/inbox.js');
  const cwd = mkdtempSync(join(tmpdir(), 'bs-claim-'));
  const manager = new TurnInboxManager(cwd,'session');
  try {
    const box = manager.openTurn({turnId:'turn',agentId:'a',agentName:'A',adapter:'claude'})!;
    const result = manager.enqueue('turn',{seq:2,fromId:'user',fromName:'You',content:'note'});
    if (!result.ok) throw Error(result.reason);
    writeFileSync(join(box.inboxFile+'.mail',result.item.id+'.claim'),'');
    const closed = manager.closeTurn('turn');
    expect(closed.unknown[0]?.deliveryState).toBe('delivery_unknown');
    expect(closed.undelivered).toHaveLength(0);
    expect(closed.deliveredItems).toHaveLength(0);
  } finally {
    manager.disposeAll();
    rmSync(cwd,{recursive:true,force:true});
  }
});
