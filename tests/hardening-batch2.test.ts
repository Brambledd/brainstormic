import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { BrainstormRoom } from '../src/core/room.js';
import { SessionStore } from '../src/core/store.js';
import {
  clipVerificationOutput,
  discoverDefaultVerifiers,
  resolveAvailableVerifiers,
  runVerifierCommand,
} from '../src/core/verifier.js';
import type {
  AdapterInvokeRequest,
  AdapterKind,
  AgentAdapter,
  BrainstormConfig,
  RoomEvent,
} from '../src/core/types.js';
import { startWebServer } from '../src/web/server.js';

function makeConfig(verifiers?: BrainstormConfig['verifiers']): BrainstormConfig {
  return {
    ...DEFAULT_CONFIG,
    permissionMode: 'read-only',
    allowEdit: false,
    ...(verifiers ? { verifiers } : {}),
    agents: DEFAULT_CONFIG.agents.slice(0, 2).map((a) => ({ ...a, enabled: true })),
  };
}

async function cleanupDir(dir: string): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

describe('Batch 2: Objective Verifier Runner & Grounded Roundtable', () => {
  it('discovers default verifiers from package.json & merges explicit config safely', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-verifiers-disc-'));
    try {
      writeFileSync(
        join(tempDir, 'package.json'),
        JSON.stringify({
          name: 'sample',
          scripts: {
            typecheck: 'tsc --noEmit',
            test: 'vitest run',
            build: 'tsc -b',
          },
        }),
        'utf-8',
      );
      writeFileSync(join(tempDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf-8');

      const auto = discoverDefaultVerifiers(tempDir);
      expect(auto.map((v) => v.id)).toEqual(['typecheck', 'test', 'build']);
      expect(auto[0]?.command).toBe('pnpm typecheck');

      const merged = resolveAvailableVerifiers(tempDir, [
        { id: 'test', name: '自定义单测', command: 'node -e "process.exit(0)"', autoInRoundtable: true },
        { id: 'lint', name: '代码检查', command: 'node -e "process.exit(0)"' },
      ]);
      expect(merged.find((v) => v.id === 'test')).toMatchObject({
        name: '自定义单测',
        source: 'config',
        autoInRoundtable: true,
      });
      expect(merged.some((v) => v.id === 'lint' && v.source === 'config')).toBe(true);
      expect(merged.some((v) => v.id === 'typecheck' && v.source === 'auto')).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('executes verifier commands cleanly across pass, fail, timeout, and head+tail clipping', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-verifiers-exec-'));
    try {
      const clipped = clipVerificationOutput(`${'A'.repeat(2000)}${'Z'.repeat(3000)}`, 3000);
      expect(clipped.length).toBeLessThanOrEqual(3000);
      expect(clipped.startsWith('AAA')).toBe(true);
      expect(clipped.endsWith('ZZZ')).toBe(true);
      expect(clipped).toContain('省略');

      const passReport = await runVerifierCommand(tempDir, {
        id: 'ok',
        name: 'Smoke OK',
        command: `${JSON.stringify(process.execPath)} -e "console.log('ALL_GOOD')"`,
      });
      expect(passReport.ok).toBe(true);
      expect(passReport.exitCode).toBe(0);
      expect(passReport.outputExcerpt).toContain('ALL_GOOD');

      const failReport = await runVerifierCommand(tempDir, {
        id: 'fail',
        name: 'Expected Fail',
        command: `${JSON.stringify(process.execPath)} -e "console.error('E_BOOM'); process.exit(2)"`,
      });
      expect(failReport.ok).toBe(false);
      expect(failReport.exitCode).toBe(2);
      expect(failReport.summary).toContain('exit 2');
      expect(failReport.outputExcerpt).toContain('E_BOOM');

      const timeoutReport = await runVerifierCommand(tempDir, {
        id: 'slow',
        name: 'Timeout Check',
        command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 800)"`,
        timeoutMs: 150,
      });
      expect(timeoutReport.ok).toBe(false);
      expect(timeoutReport.timedOut).toBe(true);
      expect(timeoutReport.summary).toContain('超时');
    } finally {
      await cleanupDir(tempDir);
    }
  });

  it('persists verify:report, persists stale flag, and injects ground-truth constraint into roundtable prompts', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-verifiers-rt-'));
    try {
      const store = new SessionStore(tempDir);
      const capturedPrompts: AdapterInvokeRequest[] = [];
      const mockAdapter = (kind: AdapterKind, label: string): AgentAdapter => ({
        kind,
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke(req) {
          capturedPrompts.push(req);
          const text =
            req.prompt.includes('阶段3') || req.prompt.includes('扇入综合')
              ? '## 核心共识\n- 依据验证输出定位 E_TYPE\n## 推翻条件\n- 重跑验证通过'
              : `${label} 已核查验证报错`;
          yield { type: 'text_delta', text };
          yield { type: 'done', finalText: text };
        },
      });

      const cfg = makeConfig([
        {
          id: 'check-fail',
          name: 'TypeCheck',
          command: `${JSON.stringify(process.execPath)} -e "console.error('TS2322 E_TYPE'); process.exit(1)"`,
        },
      ]);

      const room = new BrainstormRoom({
        config: cfg,
        adapters: new Map<AdapterKind, AgentAdapter>([
          ['claude', mockAdapter('claude', 'Claude')],
          ['codex', mockAdapter('codex', 'Codex')],
        ]),
        cwd: tempDir,
        store,
      });

      const events: RoomEvent[] = [];
      room.onEvent((e) => events.push(e));

      await room.runRoundtable('定位并讨论构建报错', { crossRounds: 1, verifierId: 'check-fail' });

      expect(events.some((e) => e.type === 'verify_result' && !e.report.ok)).toBe(true);
      const reportMsg = room.getMessages().find((m) => m.phase === 'verify:report');
      expect(reportMsg).toBeDefined();

      // Phase 1 blind prompts must include both the report excerpt and the ground-truth directive
      expect(capturedPrompts.length).toBeGreaterThanOrEqual(2);
      expect(capturedPrompts[0]?.prompt).toContain('TS2322 E_TYPE');
      expect(capturedPrompts[0]?.prompt).toContain('[客观验证约束]');

      // Marking stale persists in JSONL reload
      const changed = room.markVerificationsStale('工作区文件已更新');
      expect(changed).toBe(1);
      const reloaded = store.loadSession(room.sessionId);
      const reloadedReport = reloaded?.messages.find((m) => m.phase === 'verify:report');
      expect((reloadedReport?.meta?.verification as { stale?: boolean } | undefined)?.stale).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('serves /api/verifiers and enforces registered verifierId whitelist on /api/verify', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-verifiers-http-'));
    let handle: Awaited<ReturnType<typeof startWebServer>> | undefined;
    try {
      const cfg = makeConfig([
        {
          id: 'unit-ok',
          name: 'Unit Smoke',
          command: `${JSON.stringify(process.execPath)} -e "console.log('HTTP_VERIFY_OK')"`,
        },
      ]);
      handle = await startWebServer({
        config: cfg,
        cwd: tempDir,
        host: '127.0.0.1',
        port: 0,
        newSession: true,
        adapters: new Map<AdapterKind, AgentAdapter>(),
      });

      const listRes = await fetch(`${handle.url}/api/verifiers`);
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { verifiers: Array<{ id: string }> };
      expect(listJson.verifiers.some((v) => v.id === 'unit-ok')).toBe(true);

      // Arbitrary raw command without valid registered verifierId must be rejected
      const badRes = await fetch(`${handle.url}/api/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ verifierId: 'rm-rf-arbitrary', command: 'echo pwned' }),
      });
      expect(badRes.status).toBe(400);

      // Registered verifierId executes asynchronously (202) and writes verify:report
      const okRes = await fetch(`${handle.url}/api/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ verifierId: 'unit-ok' }),
      });
      expect(okRes.status).toBe(202);

      // Wait briefly for child process verification report to land in snapshot
      let foundReport = false;
      for (let i = 0; i < 30; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        const snap = (await (await fetch(`${handle.url}/api/state`)).json()) as {
          isBusy: boolean;
          messages: Array<{ phase?: string; meta?: { verification?: { ok?: boolean } } }>;
        };
        if (!snap.isBusy && snap.messages.some((m) => m.phase === 'verify:report')) {
          foundReport = true;
          break;
        }
      }
      expect(foundReport).toBe(true);
    } finally {
      await handle?.close().catch(() => undefined);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
