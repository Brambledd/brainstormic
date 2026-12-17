import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import {
  getProjectMemoryPath,
  loadProjectMemory,
  MAX_PROJECT_MEMORY_CHARS,
  mergeLedgerIntoProjectMemory,
  saveProjectMemory,
} from '../src/core/memory.js';
import { BrainstormRoom } from '../src/core/room.js';
import { SessionStore } from '../src/core/store.js';
import type { AdapterInvokeRequest, AdapterKind, AgentAdapter, BrainstormConfig, DecisionLedger } from '../src/core/types.js';
import { startWebServer } from '../src/web/server.js';

function makeConfig(): BrainstormConfig {
  return {
    ...DEFAULT_CONFIG,
    permissionMode: 'read-only',
    allowEdit: false,
    agents: DEFAULT_CONFIG.agents.slice(0, 2).map((a) => ({ ...a, enabled: true })),
  };
}

describe('Batch 1: Session Forking & Cross-Session Project Memory', () => {
  it('forks a session at an earlier seq, truncates future turns/ledger, and resets native CLI session bindings', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-fork-'));
    try {
      const store = new SessionStore(tempDir);
      const claudeCalls: AdapterInvokeRequest[] = [];
      let callCount = 0;

      const claudeMock: AgentAdapter = {
        kind: 'claude',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke(req) {
          claudeCalls.push(req);
          callCount += 1;
          yield { type: 'session_init', sessionId: `claude-native-${callCount}` };
          const text = callCount === 1 ? '方案初稿 A' : '主线后续 B';
          yield { type: 'text_delta', text };
          yield { type: 'done', finalText: text };
        },
      };

      const room = new BrainstormRoom({
        config: makeConfig(),
        adapters: new Map<AdapterKind, AgentAdapter>([['claude', claudeMock]]),
        cwd: tempDir,
        store,
      });

      await room.sendUserMessage('@claude 第一轮');
      const forkSeq = room.getMessages().at(-1)!.seq;
      await room.sendUserMessage('@claude 第二轮（不要出现在分支里）');
      expect(room.getMessages()).toHaveLength(4);

      const forked = store.forkSession(room.sessionId, forkSeq);
      expect(forked).not.toBeNull();
      expect(forked!.messages).toHaveLength(2);
      expect(forked!.messages.map((m) => m.content)).toEqual(['@claude 第一轮', '方案初稿 A']);
      expect(forked!.agentStates).toEqual({});
      expect(forked!.meta.forkedFrom).toMatchObject({ sessionId: room.sessionId, seq: forkSeq });

      // Reload forked room and verify it does NOT resume parent native sessionId, and rebuilds full context
      const forkedRoom = new BrainstormRoom({
        config: makeConfig(),
        adapters: new Map<AdapterKind, AgentAdapter>([['claude', claudeMock]]),
        cwd: tempDir,
        store,
        existingSession: forked!,
      });
      await forkedRoom.sendUserMessage('@claude 分支新方向 C');
      expect(claudeCalls.at(-1)?.sessionId).toBeUndefined();
      expect(claudeCalls.at(-1)?.prompt).toContain('方案初稿 A');
      expect(claudeCalls.at(-1)?.prompt).not.toContain('主线后续 B');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('persists Project Memory in .brainstormic/memory.md, deduplicates ledger promotions, enforces budget, and injects into new sessions unless disabled', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-mem-'));
    try {
      const ledger: DecisionLedger = {
        updatedAt: Date.now(),
        consensus: ['所有协议回合强制只读隔离'],
        disagreements: ['custom-cli 是否准入'],
        falsificationConditions: ['若某适配器无沙盒读隔离则回退串行'],
        actionItems: ['补充端到端验证'],
      };

      const first = mergeLedgerIntoProjectMemory(tempDir, ledger, 'bs-session-1');
      expect(first.addedCount).toBe(3);
      expect(existsSync(getProjectMemoryPath(tempDir))).toBe(true);

      // Re-promoting identical items deduplicates
      const second = mergeLedgerIntoProjectMemory(tempDir, ledger, 'bs-session-1');
      expect(second.addedCount).toBe(0);

      // Oversized manual memory is truncated cleanly
      saveProjectMemory(tempDir, 'X'.repeat(MAX_PROJECT_MEMORY_CHARS + 500));
      const loaded = loadProjectMemory(tempDir);
      expect(loaded.truncated).toBe(true);
      expect(loaded.content.length).toBeLessThanOrEqual(MAX_PROJECT_MEMORY_CHARS);

      // Restore clean memory and verify prompt injection + per-session toggle
      saveProjectMemory(tempDir, '## 架构约束与已拍板决策\n- 禁止引入外部数据库');
      const prompts: string[] = [];
      const claudeMock: AgentAdapter = {
        kind: 'claude',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke(req) {
          prompts.push(req.prompt);
          yield { type: 'text_delta', text: 'OK' };
          yield { type: 'done', finalText: 'OK' };
        },
      };

      const store = new SessionStore(tempDir);
      const room = new BrainstormRoom({
        config: makeConfig(),
        adapters: new Map<AdapterKind, AgentAdapter>([['claude', claudeMock]]),
        cwd: tempDir,
        store,
      });

      await room.sendUserMessage('@claude 检验项目记忆');
      expect(prompts[0]).toContain('项目级长期记忆');
      expect(prompts[0]).toContain('禁止引入外部数据库');

      room.setProjectMemoryEnabled(false);
      await room.sendUserMessage('@claude 关闭后不注入');
      expect(prompts[1]).not.toContain('禁止引入外部数据库');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('exposes HTTP /api/sessions/:id/fork and /api/memory/* endpoints', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-web-b1-'));
    const store = new SessionStore(tempDir);
    const claudeMock: AgentAdapter = {
      kind: 'claude',
      async checkAvailable() {
        return { ok: true };
      },
      async *invoke(req) {
        const reply = req.prompt.includes('第二轮') ? 'ANS_2' : 'ANS_1';
        yield { type: 'text_delta', text: reply };
        yield { type: 'done', finalText: reply };
      },
    };

    const handle = await startWebServer({
      config: makeConfig(),
      adapters: new Map<AdapterKind, AgentAdapter>([['claude', claudeMock]]),
      cwd: tempDir,
      store,
      port: 0,
    });

    try {
      const waitIdle = async () => {
        for (let i = 0; i < 80; i += 1) {
          const st = (await (await fetch(`${handle.url}/api/state`)).json()) as {
            sessionId: string;
            isBusy: boolean;
            messages: Array<{ seq: number }>;
          };
          if (!st.isBusy) return st;
          await new Promise((r) => setTimeout(r, 15));
        }
        throw new Error('Timed out waiting for idle room');
      };

      await fetch(`${handle.url}/api/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '@claude 第一轮' }),
      });
      const after1 = await waitIdle();
      const forkSeq = after1.messages.at(-1)!.seq;
      const sourceId = after1.sessionId;

      await fetch(`${handle.url}/api/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '@claude 第二轮' }),
      });
      await waitIdle();

      const forkRes = await fetch(`${handle.url}/api/sessions/${encodeURIComponent(sourceId)}/fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ upToSeq: forkSeq, switchTo: true }),
      });
      expect(forkRes.status).toBe(200);
      const forkJson = (await forkRes.json()) as { forkedSessionId: string; state: { sessionId: string; messages: unknown[] } };
      expect(forkJson.state.messages).toHaveLength(2);
      expect(forkJson.state.sessionId).toBe(forkJson.forkedSessionId);

      const putMemRes = await fetch(`${handle.url}/api/memory`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '## 架构约束\n- 保持单进程' }),
      });
      expect(putMemRes.status).toBe(200);
      expect(readFileSync(getProjectMemoryPath(tempDir), 'utf-8')).toContain('保持单进程');

      const { workspaceId } = await (await fetch(`${handle.url}/api/state`)).json() as { workspaceId: string };
      const { memory } = await putMemRes.json() as { memory: { content: string; updatedAt: number } };
      const saveDraft = (id: string, content: string) => fetch(`${handle.url}/api/memory`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: id, baseContent: memory.content, baseUpdatedAt: memory.updatedAt, content }),
      });
      expect((await saveDraft('wrong-project', '串室')).status).toBe(409);
      expect((await saveDraft(workspaceId, '新版')).status).toBe(200);
      const stale = await saveDraft(workspaceId, '旧页覆盖');
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ code: 'MEMORY_CHANGED' });
      expect(readFileSync(getProjectMemoryPath(tempDir), 'utf-8').trim()).toBe('新版');

      const toggleRes = await fetch(`${handle.url}/api/memory/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      expect(toggleRes.status).toBe(200);
      const toggleJson = (await toggleRes.json()) as { enabled: boolean };
      expect(toggleJson.enabled).toBe(false);
    } finally {
      await handle.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
