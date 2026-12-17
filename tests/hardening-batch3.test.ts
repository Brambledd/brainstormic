import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CheckpointManager } from '../src/core/checkpoint.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { BrainstormRoom } from '../src/core/room.js';
import { SessionStore } from '../src/core/store.js';
import type {
  AdapterInvokeRequest,
  AdapterKind,
  AgentAdapter,
  BrainstormConfig,
  RoomEvent,
} from '../src/core/types.js';
import { startWebServer } from '../src/web/server.js';

function makeEditConfig(): BrainstormConfig {
  return {
    ...DEFAULT_CONFIG,
    permissionMode: 'edit',
    allowEdit: true,
    agents: DEFAULT_CONFIG.agents.slice(0, 2).map((a) => ({ ...a, enabled: true })),
  };
}

describe('Batch 3: Workspace Checkpoints (Non-Git) & Non-Destructive Compaction', () => {
  it('captures non-Git turn checkpoints, generates diff, detects 409 conflict, creates protection snapshot, and supports undo', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-chkpt-'));
    try {
      mkdirSync(join(tempDir, 'src'), { recursive: true });
      mkdirSync(join(tempDir, 'node_modules', 'dep'), { recursive: true });
      writeFileSync(join(tempDir, 'src', 'app.ts'), 'export const v = 1;\nconsole.log(v);\n', 'utf-8');
      writeFileSync(join(tempDir, 'src', 'remove-me.ts'), 'export const old = true;\n', 'utf-8');
      writeFileSync(join(tempDir, 'node_modules', 'dep', 'ignored.js'), 'module.exports = 1;\n', 'utf-8');
      writeFileSync(join(tempDir, 'asset.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));

      const store = new SessionStore(tempDir);
      const claudeMock: AgentAdapter = {
        kind: 'claude',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke() {
          // Simulate editing, creating, and deleting files in non-Git directory
          writeFileSync(join(tempDir, 'src', 'app.ts'), 'export const v = 2;\nconsole.log(v);\n', 'utf-8');
          writeFileSync(join(tempDir, 'src', 'new-feature.ts'), 'export const feat = "ok";\n', 'utf-8');
          unlinkSync(join(tempDir, 'src', 'remove-me.ts'));
          writeFileSync(join(tempDir, 'node_modules', 'dep', 'ignored.js'), 'module.exports = 2;\n', 'utf-8');
          yield { type: 'text_delta', text: '已完成修改' };
          yield { type: 'done', finalText: '已完成修改' };
        },
      };

      const cfg: BrainstormConfig = {
        ...makeEditConfig(),
        verifiers: [
          {
            id: 'ok-smoke',
            name: 'Smoke',
            command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
          },
        ],
      };

      const room = new BrainstormRoom({
        config: cfg,
        adapters: new Map<AdapterKind, AgentAdapter>([['claude', claudeMock]]),
        cwd: tempDir,
        store,
      });

      // Run verification first so we verify subsequent write-turn marks it stale
      await room.runVerification('ok-smoke');
      await room.sendUserMessage('@claude 请升级 v 并清理旧文件');

      const verifyMsg = room.getMessages().find((m) => m.phase === 'verify:report');
      expect((verifyMsg?.meta?.verification as { stale?: boolean } | undefined)?.stale).toBe(true);

      const agentMsg = [...room.getMessages()].reverse().find((m) => m.role === 'agent')!;
      const turnId = agentMsg.meta?.turnId as string;
      const ws = agentMsg.meta?.workspaceChanges as {
        changedFiles: number;
        added: string[];
        modified: string[];
        deleted: string[];
      };
      expect(turnId).toBeTruthy();
      expect(ws.changedFiles).toBe(3);
      expect(ws.added).toEqual(['src/new-feature.ts']);
      expect(ws.modified).toEqual(['src/app.ts']);
      expect(ws.deleted).toEqual(['src/remove-me.ts']);

      const diff = room.getCheckpointDiff(turnId);
      expect(diff).not.toBeNull();
      const appDiff = diff!.files.find((f) => f.path === 'src/app.ts');
      expect(appDiff?.patch).toContain('-export const v = 1;');
      expect(appDiff?.patch).toContain('+export const v = 2;');

      // External edit triggers 409 Conflict unless force = true
      writeFileSync(join(tempDir, 'src', 'app.ts'), 'export const v = 999;\n', 'utf-8');
      const blocked = room.rollbackCheckpoint(turnId, false);
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.status).toBe(409);
        expect(blocked.conflicts).toContain('src/app.ts');
      }

      // Forced rollback succeeds, saves protection checkpoint, and records rollback message
      const forced = room.rollbackCheckpoint(turnId, true);
      expect(forced.ok).toBe(true);
      if (forced.ok) {
        expect(readFileSync(join(tempDir, 'src', 'app.ts'), 'utf-8')).toContain('export const v = 1;');
        expect(readFileSync(join(tempDir, 'src', 'remove-me.ts'), 'utf-8')).toContain('old = true');
        expect(existsSync(join(tempDir, 'src', 'new-feature.ts'))).toBe(false);

        const rbMsg = room.getMessages().at(-1)!;
        expect(rbMsg.phase).toBe('checkpoint:rollback');

        // Undo the rollback using the auto-generated protection checkpoint!
        const undoRes = room.rollbackCheckpoint(forced.protectionCheckpointId, true);
        expect(undoRes.ok).toBe(true);
        expect(readFileSync(join(tempDir, 'src', 'app.ts'), 'utf-8')).toContain('export const v = 999;');
        expect(existsSync(join(tempDir, 'src', 'new-feature.ts'))).toBe(true);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('performs non-destructive milestone compaction (/compact), resets native sessions, and preserves earlier forks', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-compact-'));
    try {
      const store = new SessionStore(tempDir);
      const calls: AdapterInvokeRequest[] = [];
      let n = 0;

      const claudeMock: AgentAdapter = {
        kind: 'claude',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke(req) {
          calls.push(req);
          n += 1;
          yield { type: 'session_init', sessionId: `claude-native-${n}` };
          const text = req.prompt.includes('里程碑压缩')
            ? '## 已定结论与共识\n- 采用轻量内容寻址快照\n## 关键文件与变更\n- src/core/checkpoint.ts'
            : `第 ${n} 次回答`;
          yield { type: 'text_delta', text };
          yield { type: 'done', finalText: text };
        },
      };

      const room = new BrainstormRoom({
        config: { ...makeEditConfig(), permissionMode: 'read-only', allowEdit: false },
        adapters: new Map<AdapterKind, AgentAdapter>([['claude', claudeMock]]),
        cwd: tempDir,
        store,
      });

      const events: RoomEvent[] = [];
      room.onEvent((e) => events.push(e));

      await room.sendUserMessage('@claude 讨论历史消息一（老细节_Alpha）');
      const earlyForkSeq = room.getMessages().at(-1)!.seq;
      await room.sendUserMessage('@claude 讨论历史消息二（老细节_Beta）');

      const compaction = await room.compactSession();
      expect(compaction).not.toBeNull();
      expect(events.some((e) => e.type === 'session_compacted')).toBe(true);

      // Non-destructive: original messages remain completely intact in timeline and JSONL
      expect(room.getMessages().some((m) => m.content.includes('老细节_Alpha'))).toBe(true);
      const reloaded = store.loadSession(room.sessionId)!;
      expect(reloaded.compaction?.id).toBe(compaction!.id);
      expect(reloaded.messages.some((m) => m.phase === 'session:compaction')).toBe(true);

      // Subsequent turn starts with unbound native session, injects milestone summary, and omits old messages
      await room.sendUserMessage('@claude 压缩后新问题');
      const postCompactReq = calls.at(-1)!;
      expect(postCompactReq.sessionId).toBeUndefined();
      expect(postCompactReq.prompt).toContain('[前序阶段里程碑压缩摘要');
      expect(postCompactReq.prompt).toContain('采用轻量内容寻址快照');
      expect(postCompactReq.prompt).not.toContain('老细节_Alpha');

      // Forking before compaction omits the later compaction and restores full historical record
      const earlyFork = store.forkSession(room.sessionId, earlyForkSeq);
      expect(earlyFork).not.toBeNull();
      expect(earlyFork!.compaction).toBeUndefined();
      expect(earlyFork!.messages.some((m) => m.content.includes('老细节_Alpha'))).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('exposes checkpoint diff/rollback (including 409) and /api/compact over HTTP', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-b3-http-'));
    const generateDiff = vi.spyOn(CheckpointManager.prototype, 'generateTurnDiffResult');
    let handle: Awaited<ReturnType<typeof startWebServer>> | undefined;
    try {
      writeFileSync(join(tempDir, 'notes.txt'), 'line1\n', 'utf-8');
      const claudeMock: AgentAdapter = {
        kind: 'claude',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke() {
          writeFileSync(join(tempDir, 'notes.txt'), 'line1\nline2\n', 'utf-8');
          yield { type: 'text_delta', text: '已更新 notes' };
          yield { type: 'done', finalText: '已更新 notes' };
        },
      };

      handle = await startWebServer({
        config: makeEditConfig(),
        cwd: tempDir,
        host: '127.0.0.1',
        port: 0,
        newSession: true,
        adapters: new Map<AdapterKind, AgentAdapter>([['claude', claudeMock]]),
      });

      await fetch(`${handle.url}/api/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '@claude 修改 notes.txt' }),
      });

      let turnId = '';
      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 80));
        const snap = (await (await fetch(`${handle.url}/api/state`)).json()) as {
          isBusy: boolean;
          messages: Array<{ role: string; meta?: { turnId?: string; workspaceChanges?: { changedFiles: number } } }>;
        };
        const agentMsg = [...snap.messages].reverse().find((m) => m.role === 'agent');
        if (!snap.isBusy && agentMsg?.meta?.workspaceChanges?.changedFiles) {
          turnId = agentMsg.meta.turnId || '';
          break;
        }
      }
      expect(turnId).toBeTruthy();

      const diffRes = await fetch(`${handle.url}/api/checkpoints/${encodeURIComponent(turnId)}/diff`);
      expect(diffRes.status).toBe(200);
      const diffJson = (await diffRes.json()) as { files: Array<{ path: string; patch: string }> };
      expect(diffJson.files[0]?.path).toBe('notes.txt');
      expect(diffJson.files[0]?.patch).toContain('+line2');
      expect(generateDiff).toHaveBeenCalledTimes(1);
      generateDiff.mockClear();

      // Conflict triggers HTTP 409
      writeFileSync(join(tempDir, 'notes.txt'), 'manual override\n', 'utf-8');
      const conflictRes = await fetch(`${handle.url}/api/checkpoints/${encodeURIComponent(turnId)}/rollback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: false }),
      });
      expect(conflictRes.status).toBe(409);

      const forceRes = await fetch(`${handle.url}/api/checkpoints/${encodeURIComponent(turnId)}/rollback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      });
      expect(forceRes.status).toBe(200);
      expect(generateDiff).not.toHaveBeenCalled();
      expect(readFileSync(join(tempDir, 'notes.txt'), 'utf-8')).toBe('line1\n');

      const compactRes = await fetch(`${handle.url}/api/compact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(compactRes.status).toBe(202);
      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 80));
        const snap = (await (await fetch(`${handle.url}/api/state`)).json()) as {
          isBusy: boolean;
          compaction: { upToSeq: number } | null;
        };
        if (!snap.isBusy && snap.compaction) {
          expect(snap.compaction.upToSeq).toBeGreaterThan(0);
          break;
        }
      }
    } finally {
      generateDiff.mockRestore();
      await handle?.close().catch(() => undefined);
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
