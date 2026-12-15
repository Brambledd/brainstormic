import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { BrainstormRoom } from '../src/core/room.js';
import { SessionStore } from '../src/core/store.js';
import type { AdapterHealth, AdapterInvokeRequest, AdapterKind, AgentAdapter, AgentEvent, BrainstormConfig, RoomEvent } from '../src/core/types.js';
import { startWebServer } from '../src/web/server.js';

class ScriptedAdapter implements AgentAdapter {
  readonly requests: AdapterInvokeRequest[] = [];
  private readonly respond: (req: AdapterInvokeRequest) => AsyncIterable<AgentEvent>;

  constructor(
    readonly kind: AdapterKind,
    respond?: (req: AdapterInvokeRequest) => AsyncIterable<AgentEvent>,
  ) {
    this.respond =
      respond ??
      (async function* (req) {
        yield { type: 'session_init', sessionId: `${kind}-sess-${req.sessionId ? 'resumed' : 'fresh'}` };
        yield { type: 'text_delta', text: `${req.agent.name} 回复` };
        yield { type: 'done', finalText: `${req.agent.name} 回复` };
      });
  }

  async checkAvailable(): Promise<AdapterHealth> {
    return { ok: true, version: '1.0.0' };
  }

  invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    this.requests.push(req);
    return this.respond(req);
  }
}

function makeConfig(): BrainstormConfig {
  return {
    ...DEFAULT_CONFIG,
    agents: DEFAULT_CONFIG.agents.map((a) => ({ ...a, aliases: [...a.aliases] })),
  };
}

const tempDirs: string[] = [];
function newTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'brainstormic-members-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Room-scoped agent membership & removal edge cases', () => {
  it('scopes @all, teammate roster, and rejects explicit mentions of absent global agents', async () => {
    const cwd = newTempDir();
    const store = new SessionStore(cwd);
    const claude = new ScriptedAdapter('claude');
    const codex = new ScriptedAdapter('codex');
    const gemini = new ScriptedAdapter('gemini');
    const adapters = new Map<AdapterKind, AgentAdapter>([
      ['claude', claude],
      ['codex', codex],
      ['gemini', gemini],
    ]);

    const room = new BrainstormRoom({
      config: makeConfig(),
      adapters,
      cwd,
      store,
      initialMemberIds: ['claude', 'gemini'],
    });

    expect(room.getRoomMemberIds()).toEqual(['claude', 'gemini']);

    // Explicitly mentioning an absent global agent (@codex) must NOT fall back to @claude
    expect(() => room.acceptUserMessage('@codex 请审查这段代码')).toThrow(/不在当前讨论室/);
    expect(claude.requests).toHaveLength(0);
    expect(codex.requests).toHaveLength(0);

    // @all only wakes room members (claude & gemini), not codex
    await room.dispatchUserMessage('@all 请各自给一个意见');
    expect(claude.requests).toHaveLength(1);
    expect(gemini.requests).toHaveLength(1);
    expect(codex.requests).toHaveLength(0);
    // Teammate roster inside claude's prompt lists gemini, not codex
    expect(claude.requests[0]!.prompt).toContain('@gemini');
    expect(claude.requests[0]!.prompt).not.toContain('Codex (@codex)');
  });

  it('prevents removing a busy agent and cleanly handles A2A pass to an absent/removed agent', async () => {
    const cwd = newTempDir();
    const store = new SessionStore(cwd);
    let releaseClaude!: () => void;
    const claudeStarted = new Promise<void>((resolve) => {
      // resolved inside invoke
      void resolve;
    });
    let markStarted!: () => void;
    const startedPromise = new Promise<void>((r) => {
      markStarted = r;
    });
    void claudeStarted;

    const claude = new ScriptedAdapter('claude', async function* () {
      yield { type: 'session_init', sessionId: 'claude-1' };
      markStarted();
      await new Promise<void>((r) => {
        releaseClaude = r;
      });
      // Claude tries to pass ball to @codex who was removed while claude was running
      const text = '初步分析已完成。\n\n@codex 请从工程角度补充';
      yield { type: 'text_delta', text };
      yield { type: 'done', finalText: text };
    });
    const codex = new ScriptedAdapter('codex');
    const gemini = new ScriptedAdapter('gemini');

    const room = new BrainstormRoom({
      config: makeConfig(),
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['claude', claude],
        ['codex', codex],
        ['gemini', gemini],
      ]),
      cwd,
      store,
      initialMemberIds: ['claude', 'codex', 'gemini'],
    });

    const events: RoomEvent[] = [];
    room.onEvent((ev) => events.push(ev));

    const runPromise = room.dispatchUserMessage('@claude 请开始分析');
    await startedPromise;

    // Removing busy claude must be rejected
    expect(() => room.setRoomMembers(['codex', 'gemini'])).toThrow(/正在执行或排队中/);

    // Removing idle codex while claude runs succeeds
    const updated = room.setRoomMembers(['claude', 'gemini']);
    expect(updated.removed).toEqual(['codex']);

    releaseClaude();
    await runPromise;

    // Codex was NOT invoked despite Claude's line-start @codex, and a clear notice was emitted
    expect(codex.requests).toHaveLength(0);
    expect(events.some((e) => e.type === 'notice' && e.text.includes('不在当前讨论室中，未继续传球'))).toBe(true);
  });

  it('resets native session binding on removal & permission/compaction so re-added members rebuild clean context', async () => {
    const cwd = newTempDir();
    const store = new SessionStore(cwd);
    const claude = new ScriptedAdapter('claude');
    const codex = new ScriptedAdapter('codex');
    const adapters = new Map<AdapterKind, AgentAdapter>([
      ['claude', claude],
      ['codex', codex],
    ]);

    const room = new BrainstormRoom({
      config: makeConfig(),
      adapters,
      cwd,
      store,
      initialMemberIds: ['claude', 'codex'],
    });

    await room.dispatchUserMessage('@codex 先说一句');
    expect(codex.requests[0]!.sessionId).toBeUndefined();

    // Remove codex, then switch permission mode while codex is absent
    room.setRoomMembers(['claude']);
    room.setPermissionMode('edit');

    // Re-add codex: its native session binding must have been cleared (fresh session, not stale resume)
    room.setRoomMembers(['claude', 'codex']);
    await room.dispatchUserMessage('@codex 回来继续');
    expect(codex.requests[1]!.sessionId).toBeUndefined();
    expect(codex.requests[1]!.permissionMode).toBe('edit');
  });

  it('preserves room memberIds across fork and HTTP APIs, and isolates rooms from each other', async () => {
    const cwd = newTempDir();
    const claude = new ScriptedAdapter('claude');
    const codex = new ScriptedAdapter('codex');
    const gemini = new ScriptedAdapter('gemini');
    const handle = await startWebServer({
      config: makeConfig(),
      cwd,
      port: 0,
      adapters: new Map<AdapterKind, AgentAdapter>([
        ['claude', claude],
        ['codex', codex],
        ['gemini', gemini],
      ]),
      store: new SessionStore(cwd),
    });

    try {
      // Create room 1 with only claude and gemini
      const createRes = await fetch(`${handle.url}/api/sessions/new`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memberIds: ['claude', 'gemini'] }),
      });
      expect(createRes.status).toBe(200);
      const created = (await createRes.json()) as {
        state: { sessionId: string; roomMemberIds: string[]; hasExplicitMembers: boolean; config: { agents: unknown[] } };
      };
      expect(created.state.hasExplicitMembers).toBe(true);
      expect(created.state.roomMemberIds).toEqual(['claude', 'gemini']);
      // Global agents list stays intact for visual/studio lookup
      expect(created.state.config.agents.length).toBeGreaterThanOrEqual(3);

      // Send a message so we can fork
      const msgRes = await fetch(`${handle.url}/api/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '@claude 记录一条' }),
      });
      expect(msgRes.status).toBe(202);
      for (let i = 0; i < 30; i += 1) {
        const s = (await (await fetch(`${handle.url}/api/state`)).json()) as { isBusy: boolean; messages: unknown[] };
        if (!s.isBusy && s.messages.length >= 2) break;
        await new Promise((r) => setTimeout(r, 30));
      }

      // Fork and verify memberIds are inherited
      const forkRes = await fetch(`${handle.url}/api/sessions/${created.state.sessionId}/fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ upToSeq: 2 }),
      });
      expect(forkRes.status).toBe(200);
      const forked = (await forkRes.json()) as { state: { sessionId: string; roomMemberIds: string[] } };
      expect(forked.state.roomMemberIds).toEqual(['claude', 'gemini']);

      // Update members in forked room only; original room keeps its own roster
      const putRes = await fetch(`${handle.url}/api/sessions/${forked.state.sessionId}/members`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memberIds: ['codex'] }),
      });
      expect(putRes.status).toBe(200);
      const putData = (await putRes.json()) as { memberIds: string[] };
      expect(putData.memberIds).toEqual(['codex']);

      const loadOrig = await fetch(`${handle.url}/api/sessions/${created.state.sessionId}/load`, {
        method: 'POST',
      });
      expect(loadOrig.status).toBe(200);
      const origState = (await loadOrig.json()) as { state: { roomMemberIds: string[] } };
      expect(origState.state.roomMemberIds).toEqual(['claude', 'gemini']);
    } finally {
      await handle.close();
    }
  });
});
