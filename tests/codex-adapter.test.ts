import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildCodexArgs, CodexAdapter } from '../src/adapters/codex.js';
import { formatCodexFailureMessage } from '../src/adapters/codex-policy.js';
import { SessionStore } from '../src/core/store.js';
import {
  checkCodexProjectTrust,
  detectCodexHookReadiness,
  formatCodexDoctorDetail,
  isInsideGitRepository,
  normalizeCodexProjectPath,
  probeCodexDoctorHealth,
  readCodexUserConfig,
} from '../src/adapters/codex-capabilities.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { TurnInboxManager } from '../src/core/inbox.js';
import { BrainstormRoom } from '../src/core/room.js';
import type {
  AdapterHealth,
  AdapterInvokeRequest,
  AdapterKind,
  AgentAdapter,
  AgentEvent,
  BrainstormConfig,
  PermissionMode,
  RoomEvent,
} from '../src/core/types.js';

const HOOK_SCRIPT = resolve(process.cwd(), 'scripts', 'inbox-hook.mjs');

function runHookScript(args: string[], env: Record<string, string | undefined>, stdinJson = '{}'): unknown {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  delete cleanEnv.BRAINSTORMIC_INBOX_FILE;
  delete cleanEnv.BRAINSTORMIC_HOOK_DIALECT;
  delete cleanEnv.BRAINSTORMIC_MAX_STOP_HOOKS;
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

function makeCodexReq(
  cwd: string,
  permissionMode: PermissionMode,
  overrides: Partial<AdapterInvokeRequest> = {},
): AdapterInvokeRequest {
  return {
    agent: { ...DEFAULT_CONFIG.agents[1]!, model: 'gpt-5.3-codex' },
    prompt: 'hello codex',
    cwd,
    permissionMode,
    allowEdit: permissionMode !== 'read-only',
    timeoutMs: 30000,
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe('Codex CLI policy & argument construction (Codex 1.0 + 1.1)', () => {
  it('omits deprecated --full-auto, uses valid sandbox flags, and adds --skip-git-repo-check outside git repos', () => {
    const nonGitDir = mkdtempSync(join(tmpdir(), 'brainstormic-nongit-'));
    const gitDir = mkdtempSync(join(tmpdir(), 'brainstormic-git-'));
    try {
      mkdirSync(join(gitDir, '.git'));
      expect(isInsideGitRepository(nonGitDir)).toBe(false);
      expect(isInsideGitRepository(gitDir)).toBe(true);

      const roArgs = buildCodexArgs(makeCodexReq(nonGitDir, 'read-only'));
      expect(roArgs).toEqual([
        'exec',
        '--json',
        '--sandbox',
        'read-only',
        '--skip-git-repo-check',
        '-m',
        'gpt-5.3-codex',
        '-',
      ]);

      const editArgs = buildCodexArgs(makeCodexReq(nonGitDir, 'edit'));
      expect(editArgs).not.toContain('--full-auto');
      expect(editArgs).toContain('--sandbox');
      expect(editArgs).toContain('workspace-write');
      expect(editArgs).toContain('--skip-git-repo-check');

      const gitRoArgs = buildCodexArgs(makeCodexReq(gitDir, 'read-only'));
      expect(gitRoArgs).not.toContain('--skip-git-repo-check');
    } finally {
      rmSync(nonGitDir, { recursive: true, force: true });
      rmSync(gitDir, { recursive: true, force: true });
    }
  });

  it('places permission and common exec flags BEFORE resume <sessionId> and omits --trust', () => {
    const nonGitDir = mkdtempSync(join(tmpdir(), 'brainstormic-codex-resume-'));
    try {
      const roResume = buildCodexArgs(
        makeCodexReq(nonGitDir, 'read-only', {
          sessionId: 'thread-123',
          inbox: {
            inboxFile: '/tmp/inbox.json',
            dialect: 'codex',
            codexBypassHookTrust: true,
            env: { BRAINSTORMIC_INBOX_FILE: '/tmp/inbox.json', BRAINSTORMIC_HOOK_DIALECT: 'codex' },
          },
        }),
      );
      const resumeIdx = roResume.indexOf('resume');
      expect(resumeIdx).toBeGreaterThan(0);
      expect(roResume.indexOf('--sandbox')).toBeLessThan(resumeIdx);
      expect(roResume.indexOf('--skip-git-repo-check')).toBeLessThan(resumeIdx);
      expect(roResume.indexOf('--dangerously-bypass-hook-trust')).toBeLessThan(resumeIdx);
      expect(roResume[resumeIdx + 1]).toBe('thread-123');
      expect(roResume[roResume.length - 1]).toBe('-');
      expect(roResume).not.toContain('--trust');

      const fullResume = buildCodexArgs(makeCodexReq(nonGitDir, 'full', { sessionId: 'thread-999' }));
      const fullResumeIdx = fullResume.indexOf('resume');
      expect(fullResume.indexOf('--dangerously-bypass-approvals-and-sandbox')).toBeLessThan(fullResumeIdx);
      expect(fullResume[fullResumeIdx + 1]).toBe('thread-999');
    } finally {
      rmSync(nonGitDir, { recursive: true, force: true });
    }
  });

  it('separates untrusted preamble warnings from fatal errors in formatCodexFailureMessage and closes capability probe loop in invoke()', async () => {
    const rawStderr = [
      'warning: Untrusted project-local configuration is disabled. Run `codex exec --trust` to allow project configuration and MCP servers for this and future chats in the project, including MCP commands outside the sandbox. Explicitly untrusted projects must have their trust setting updated first.',
      'Not inside a trusted directory and --skip-git-repo-check was not specified.',
    ].join('\n');
    const formatted = formatCodexFailureMessage(rawStderr, 1);
    expect(formatted.startsWith('Not inside a trusted directory')).toBe(true);
    expect(formatted).toContain('codex exec --trust --skip-git-repo-check "ok"');

    // Verify CodexAdapter.invoke() uses probed capabilities from `exec --help`
    const dir = mkdtempSync(join(tmpdir(), 'brainstormic-codex-caps-'));
    try {
      const fakeBin = join(dir, process.platform === 'win32' ? 'fake-codex.cmd' : 'fake-codex.sh');
      const script = join(dir, 'fake-codex.mjs');
      writeFileSync(
        script,
        `
const args = process.argv.slice(2);
if (args[0] === 'exec' && args[1] === '--help') {
  console.log('Usage: codex exec\\n  --sandbox <MODE>\\n  --json');
  process.exit(0);
}
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ARGS:' + JSON.stringify(args) } }));
process.exit(0);
`,
        'utf-8',
      );
      if (process.platform === 'win32') {
        writeFileSync(fakeBin, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf-8');
      } else {
        writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
      }

      const adapter = new CodexAdapter();
      const events: AgentEvent[] = [];
      for await (const ev of adapter.invoke(
        makeCodexReq(dir, 'read-only', {
          agent: { ...DEFAULT_CONFIG.agents[1]!, command: fakeBin, model: 'gpt-5.3-codex' },
        }),
      )) {
        events.push(ev);
      }
      const done = events.find((e): e is Extract<AgentEvent, { type: 'done' }> => e.type === 'done');
      // Because --help output omitted --skip-git-repo-check, invoke() must NOT pass it
      expect(done?.args).not.toContain('--skip-git-repo-check');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Codex Hook protocol & Stop cap (scripts/inbox-hook.mjs)', () => {
  it('emits PreToolUse permissionDecision=deny with body, PostToolUse hookEventName, and enforces Stop loop cap', () => {
    const dir = mkdtempSync(join(tmpdir(), 'brainstormic-codex-hook-'));
    try {
      const inboxPath = join(dir, 'inbox.json');
      writeFileSync(
        inboxPath,
        JSON.stringify({
          turnId: 't-codex-1',
          agentId: 'codex',
          agentName: 'Codex',
          items: [
            {
              id: 'u1',
              fromId: 'user',
              fromName: 'You',
              content: '紧急停手：不要改 config.toml',
              priority: 'urgent',
              createdAt: Date.now(),
              status: 'pending',
            },
          ],
        }),
        'utf-8',
      );

      const urgentOut = runHookScript(['PreToolUse'], {
        BRAINSTORMIC_INBOX_FILE: inboxPath,
        BRAINSTORMIC_HOOK_DIALECT: 'codex',
      }) as {
        hookSpecificOutput?: {
          hookEventName?: string;
          permissionDecision?: string;
          permissionDecisionReason?: string;
        };
      };
      expect(urgentOut.hookSpecificOutput?.hookEventName).toBe('PreToolUse');
      expect(urgentOut.hookSpecificOutput?.permissionDecision).toBe('deny');
      expect(urgentOut.hookSpecificOutput?.permissionDecisionReason).toContain('紧急停手：不要改 config.toml');

      // Stop loop cap: allow up to BRAINSTORMIC_MAX_STOP_HOOKS=2, then yield {} leaving pending intact
      writeFileSync(
        inboxPath,
        JSON.stringify({
          turnId: 't-codex-1',
          agentId: 'codex',
          agentName: 'Codex',
          items: [
            {
              id: 's1',
              fromId: 'user',
              fromName: 'You',
              content: '第一轮补充',
              priority: 'normal',
              createdAt: Date.now(),
              status: 'pending',
            },
          ],
        }),
        'utf-8',
      );
      const stop1 = runHookScript(['Stop'], {
        BRAINSTORMIC_INBOX_FILE: inboxPath,
        BRAINSTORMIC_HOOK_DIALECT: 'codex',
        BRAINSTORMIC_MAX_STOP_HOOKS: '2',
      }) as { decision?: string; reason?: string };
      expect(stop1.decision).toBe('block');
      expect(stop1.reason).toContain('第一轮补充');

      const dataAfter1 = JSON.parse(readFileSync(inboxPath, 'utf-8')) as {
        stopCount?: number;
        items: Array<Record<string, unknown>>;
      };
      dataAfter1.items.push({
        id: 's2',
        fromId: 'user',
        fromName: 'You',
        content: '第二轮补充',
        priority: 'normal',
        createdAt: Date.now(),
        status: 'pending',
      });
      writeFileSync(inboxPath, JSON.stringify(dataAfter1), 'utf-8');
      const stop2 = runHookScript(['Stop'], {
        BRAINSTORMIC_INBOX_FILE: inboxPath,
        BRAINSTORMIC_HOOK_DIALECT: 'codex',
        BRAINSTORMIC_MAX_STOP_HOOKS: '2',
      }) as { decision?: string };
      expect(stop2.decision).toBe('block');

      const dataAfter2 = JSON.parse(readFileSync(inboxPath, 'utf-8')) as {
        stopCount?: number;
        items: Array<Record<string, unknown>>;
      };
      dataAfter2.items.push({
        id: 's3',
        fromId: 'user',
        fromName: 'You',
        content: '第三轮补充应交给收尾接力',
        priority: 'normal',
        createdAt: Date.now(),
        status: 'pending',
      });
      writeFileSync(inboxPath, JSON.stringify(dataAfter2), 'utf-8');
      const stop3 = runHookScript(['Stop'], {
        BRAINSTORMIC_INBOX_FILE: inboxPath,
        BRAINSTORMIC_HOOK_DIALECT: 'codex',
        BRAINSTORMIC_MAX_STOP_HOOKS: '2',
      });
      expect(stop3).toEqual({});
      const finalDisk = JSON.parse(readFileSync(inboxPath, 'utf-8')) as {
        items: Array<{ id: string; status: string }>;
      };
      expect(finalDisk.items.find((it) => it.id === 's3')?.status).toBe('pending');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Codex Hook trust detection, Doctor reporting, & config immutability (Codex 1.2)', () => {
  it('reads $CODEX_HOME/config.toml read-only and classifies untrusted, trusted, unsupported, and not-configured accurately', () => {
    const root = mkdtempSync(join(tmpdir(), 'brainstormic-codex-trust-'));
    const workspace = join(root, 'repo');
    const codexHome = join(root, 'codex-home');
    try {
      mkdirSync(workspace, { recursive: true });
      mkdirSync(codexHome, { recursive: true });

      // 1. Missing .codex/hooks.json -> not-configured
      expect(detectCodexHookReadiness(workspace, { CODEX_HOME: codexHome }).hookStatus).toBe('not-configured');

      // 2. .codex/hooks.json exists, but project missing from config.toml -> untrusted
      mkdirSync(join(workspace, '.codex'), { recursive: true });
      writeFileSync(join(workspace, '.codex', 'hooks.json'), '{}', 'utf-8');
      const cfgPath = join(codexHome, 'config.toml');
      const untrustedToml = `[features]\nhooks = true\n`;
      writeFileSync(cfgPath, untrustedToml, 'utf-8');

      const untrusted = detectCodexHookReadiness(workspace, { CODEX_HOME: codexHome });
      expect(untrusted.hookStatus).toBe('untrusted');
      expect(untrusted.hookUsable).toBe(false);

      // TurnInboxManager refuses Hook wiring and marks fallback_pending
      const inboxMgr = new TurnInboxManager(workspace, 'sess-untrusted');
      const openedUntrusted = inboxMgr.openTurn({
        turnId: 'turn-u1',
        agentId: 'codex',
        agentName: 'Codex',
        adapter: 'codex',
        agentEnv: { CODEX_HOME: codexHome },
      });
      expect(openedUntrusted).toBeUndefined();
      const q = inboxMgr.enqueue('turn-u1', { fromId: 'user', fromName: 'You', content: 'hi' });
      expect(q.ok).toBe(true);
      if (q.ok) {
        expect(q.hookSupported).toBe(false);
        expect(q.hookStatus).toBe('untrusted');
        expect(q.item.deliveryState).toBe('fallback_pending');
      }
      inboxMgr.disposeAll();

      // 3. Trusted workspace in config.toml -> configured & usable
      const trustedToml = `[features]\nhooks = true\n\n[projects.'${workspace}']\ntrust_level = "trusted"\n`;
      writeFileSync(cfgPath, trustedToml, 'utf-8');

      const trusted = detectCodexHookReadiness(workspace, { CODEX_HOME: codexHome });
      expect(trusted.hookStatus).toBe('configured');
      expect(trusted.hookUsable).toBe(true);

      const openedTrusted = inboxMgr.openTurn({
        turnId: 'turn-t1',
        agentId: 'codex',
        agentName: 'Codex',
        adapter: 'codex',
        agentEnv: { CODEX_HOME: codexHome },
      });
      expect(openedTrusted?.codexBypassHookTrust).toBe(true);
      expect(openedTrusted?.env.BRAINSTORMIC_HOOK_DIALECT).toBe('codex');
      inboxMgr.disposeAll();

      // 4. hooks feature explicitly disabled -> unsupported
      writeFileSync(
        cfgPath,
        `[features]\nhooks = false\n\n[projects.'${workspace}']\ntrust_level = "trusted"\n`,
        'utf-8',
      );
      expect(detectCodexHookReadiness(workspace, { CODEX_HOME: codexHome }).hookStatus).toBe('unsupported');

      // Ensure config.toml was never mutated by probes
      expect(readFileSync(cfgPath, 'utf-8')).toContain('hooks = false');

      // 5. Doctor formatting & path normalization checks
      const health = probeCodexDoctorHealth({
        cwd: workspace,
        env: { CODEX_HOME: codexHome },
        skipSpawnProbe: true,
      });
      expect(health.codexCapabilities.hookStatus).toBe('unsupported');
      expect(formatCodexDoctorDetail(health.codexCapabilities)).toContain('实时信箱');

      const cfgParsed = readCodexUserConfig(codexHome);
      expect(checkCodexProjectTrust(join(workspace, 'subdir'), cfgParsed.projectTrustMap)).toBe('trusted');
      expect(checkCodexProjectTrust(process.cwd(), new Map())).toBe('unknown');
      expect(normalizeCodexProjectPath(`\\\\?\\${workspace}`)).toBe(normalizeCodexProjectPath(workspace));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Codex honest delivery lifecycle & multi-instance inbox isolation (Scheme D)', () => {
  it('never emits false hook delivery for untrusted Codex workspaces and cleanly transitions fallback -> followup -> completed', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-codex-untrusted-room-'));
    const codexHome = join(tempDir, 'codex-home');
    try {
      mkdirSync(join(tempDir, '.codex'), { recursive: true });
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(join(tempDir, '.codex', 'hooks.json'), '{}', 'utf-8');
      // No project trust entry -> untrusted

      let releaseFirst!: () => void;
      let capturedFirstReq: AdapterInvokeRequest | undefined;
      let calls = 0;

      const codexAdapter: AgentAdapter = {
        kind: 'codex',
        async checkAvailable(): Promise<AdapterHealth> {
          return { ok: true };
        },
        async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
          calls += 1;
          if (calls === 1) {
            capturedFirstReq = req;
            await new Promise<void>((r) => {
              releaseFirst = r;
            });
            yield { type: 'text_delta', text: 'FIRST_DONE' };
            yield { type: 'done', finalText: 'FIRST_DONE' };
          } else {
            expect(req.prompt).toContain('补充需求请检查');
            yield { type: 'text_delta', text: 'FOLLOWUP_DONE' };
            yield { type: 'done', finalText: 'FOLLOWUP_DONE' };
          }
        },
      };

      const cfg: BrainstormConfig = {
        ...DEFAULT_CONFIG,
        permissionMode: 'read-only',
        allowEdit: false,
        agents: [
          {
            ...DEFAULT_CONFIG.agents[1]!,
            enabled: true,
            env: { CODEX_HOME: codexHome },
          },
        ],
      };

      const room = new BrainstormRoom({
        config: cfg,
        adapters: new Map<AdapterKind, AgentAdapter>([['codex', codexAdapter]]),
        cwd: tempDir,
      });

      const events: RoomEvent[] = [];
      room.onEvent((e) => events.push(e));

      const p1 = room.dispatchUserMessage('@codex 开始第一轮');
      await new Promise((r) => setTimeout(r, 25));

      const turnStart = events.find((e) => e.type === 'turn_start');
      expect(turnStart?.type === 'turn_start' && turnStart.hookSupported).toBe(false);
      expect(turnStart?.type === 'turn_start' && turnStart.hookStatus).toBe('untrusted');
      expect(capturedFirstReq?.inbox).toBeUndefined();

      const noteRes = await room.dispatchUserMessage('@codex 补充需求请检查');
      expect(noteRes.mode).toBe('inbox');

      const queuedEv = events.find((e) => e.type === 'inbox_queued');
      expect(queuedEv?.type === 'inbox_queued' && queuedEv.hookSupported).toBe(false);
      expect(queuedEv?.type === 'inbox_queued' && queuedEv.deliveryState).toBe('fallback_pending');

      releaseFirst();
      await p1;
      await room.close();

      expect(events.some((e) => e.type === 'inbox_delivered')).toBe(false);
      expect(
        events.some((e) => e.type === 'inbox_status' && e.deliveryState === 'followup_started'),
      ).toBe(true);
      expect(
        events.some((e) => e.type === 'inbox_status' && e.deliveryState === 'turn_completed'),
      ).toBe(true);
      expect(room.getMessages().some((m) => m.content === 'FOLLOWUP_DONE')).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('isolates inboxes across two concurrent Codex agent instances and emits hook_emitted -> turn_completed', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-codex-dual-'));
    const codexHome = join(tempDir, 'codex-home');
    try {
      mkdirSync(join(tempDir, '.codex'), { recursive: true });
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(join(tempDir, '.codex', 'hooks.json'), '{}', 'utf-8');
      writeFileSync(
        join(codexHome, 'config.toml'),
        `[features]\nhooks = true\n\n[projects.'${tempDir}']\ntrust_level = "trusted"\n`,
        'utf-8',
      );

      let releaseA!: () => void;
      let releaseB!: () => void;
      let reqA: AdapterInvokeRequest | undefined;
      let reqB: AdapterInvokeRequest | undefined;

      const codexAdapter: AgentAdapter = {
        kind: 'codex',
        async checkAvailable(): Promise<AdapterHealth> {
          return { ok: true };
        },
        async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
          if (req.agent.id === 'codex-a') {
            reqA = req;
            await new Promise<void>((r) => {
              releaseA = r;
            });
            if (req.inbox?.env) {
              runHookScript(['PostToolUse'], req.inbox.env);
            }
            yield { type: 'text_delta', text: 'A_DONE' };
            yield { type: 'done', finalText: 'A_DONE' };
          } else {
            reqB = req;
            await new Promise<void>((r) => {
              releaseB = r;
            });
            yield { type: 'text_delta', text: 'B_DONE' };
            yield { type: 'done', finalText: 'B_DONE' };
          }
        },
      };

      const cfg: BrainstormConfig = {
        ...DEFAULT_CONFIG,
        permissionMode: 'read-only',
        allowEdit: false,
        agents: [
          {
            ...DEFAULT_CONFIG.agents[1]!,
            id: 'codex-a',
            name: 'CodexA',
            aliases: ['@codex-a'],
            enabled: true,
            env: { CODEX_HOME: codexHome },
          },
          {
            ...DEFAULT_CONFIG.agents[1]!,
            id: 'codex-b',
            name: 'CodexB',
            aliases: ['@codex-b'],
            enabled: true,
            env: { CODEX_HOME: codexHome },
          },
        ],
      };

      const room = new BrainstormRoom({
        config: cfg,
        adapters: new Map<AdapterKind, AgentAdapter>([['codex', codexAdapter]]),
        cwd: tempDir,
      });

      const events: RoomEvent[] = [];
      room.onEvent((e) => events.push(e));

      const wave = room.dispatchUserMessage('@codex-a @codex-b 并行启动');
      await new Promise((r) => setTimeout(r, 30));

      expect(reqA?.inbox?.inboxFile).toBeTruthy();
      expect(reqB?.inbox?.inboxFile).toBeTruthy();
      expect(reqA!.inbox!.inboxFile).not.toBe(reqB!.inbox!.inboxFile);

      // Send inbox note ONLY to codex-a
      await room.dispatchUserMessage('@codex-a 只给A的纸条');
      const fileA = JSON.parse(readFileSync(reqA!.inbox!.inboxFile, 'utf-8')) as { items: unknown[] };
      const fileB = JSON.parse(readFileSync(reqB!.inbox!.inboxFile, 'utf-8')) as { items: unknown[] };
      expect(fileA.items.length).toBe(1);
      expect(fileB.items.length).toBe(0);

      releaseA();
      releaseB();
      await wave;
      await room.close();

      expect(
        events.some(
          (e) => e.type === 'inbox_delivered' && e.agentId === 'codex-a' && e.deliveryState === 'hook_emitted',
        ),
      ).toBe(true);
      expect(
        events.some(
          (e) => e.type === 'inbox_status' && e.agentId === 'codex-a' && e.deliveryState === 'turn_completed',
        ),
      ).toBe(true);
      expect(events.some((e) => e.agentId === 'codex-b' && e.type === 'inbox_delivered')).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('maintains separate primary (full) and observer (read-only) sessions across concurrent lease downgrades and session reloads (Codex 1.3)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainstormic-dual-slot-'));
    try {
      const store = new SessionStore(tempDir);
      let releaseClaude!: () => void;
      const claudeSlow: AgentAdapter = {
        kind: 'claude',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke() {
          yield { type: 'session_init', sessionId: 'claude-main-1' };
          await new Promise<void>((r) => {
            releaseClaude = r;
          });
          yield { type: 'text_delta', text: 'CLAUDE_DONE' };
          yield { type: 'done', finalText: 'CLAUDE_DONE' };
        },
      };

      const codexCalls: Array<{ permissionMode: PermissionMode; sessionId?: string; prompt: string }> = [];
      let obsSeq = 0;
      let mainSeq = 0;
      const codexDual: AgentAdapter = {
        kind: 'codex',
        async checkAvailable() {
          return { ok: true };
        },
        async *invoke(req) {
          codexCalls.push({ permissionMode: req.permissionMode, sessionId: req.sessionId, prompt: req.prompt });
          const sid =
            req.permissionMode === 'read-only'
              ? req.sessionId ?? `codex-obs-${++obsSeq}`
              : req.sessionId ?? `codex-main-${++mainSeq}`;
          yield { type: 'session_init', sessionId: sid };
          yield { type: 'text_delta', text: `CODEX_${req.permissionMode}_${sid}` };
          yield { type: 'done', finalText: `CODEX_${req.permissionMode}_${sid}` };
        },
      };

      const cfg: BrainstormConfig = {
        ...DEFAULT_CONFIG,
        permissionMode: 'full',
        allowEdit: true,
        agents: [
          { ...DEFAULT_CONFIG.agents[0]!, enabled: true },
          { ...DEFAULT_CONFIG.agents[1]!, enabled: true },
        ],
      };

      const room1 = new BrainstormRoom({
        config: cfg,
        adapters: new Map<AdapterKind, AgentAdapter>([
          ['claude', claudeSlow],
          ['codex', codexDual],
        ]),
        cwd: tempDir,
        store,
      });

      // 1. Codex starts a primary `full` session
      await room1.dispatchUserMessage('@codex 建立主写入会话');
      expect(codexCalls[0]).toMatchObject({ permissionMode: 'full', sessionId: undefined });

      // 2. Claude acquires write lease; Codex runs concurrently twice as read-only observer
      const claudeWave = room1.dispatchUserMessage('@claude 占用写锁中');
      await new Promise((r) => setTimeout(r, 25));

      await room1.dispatchUserMessage('@codex 第一次旁观分析');
      expect(codexCalls[1]).toMatchObject({ permissionMode: 'read-only', sessionId: undefined });

      await room1.dispatchUserMessage('@codex 第二次旁观分析');
      expect(codexCalls[2]).toMatchObject({ permissionMode: 'read-only', sessionId: 'codex-obs-1' });

      releaseClaude();
      await claudeWave;
      const sid = room1.sessionId;
      await room1.close();

      // 3. Reload session from disk: Codex primary `full` turn still resumes `codex-main-1`, not observer!
      const loaded = store.loadSession(sid);
      expect(loaded).not.toBeNull();
      const room2 = new BrainstormRoom({
        config: cfg,
        adapters: new Map<AdapterKind, AgentAdapter>([
          ['claude', claudeSlow],
          ['codex', codexDual],
        ]),
        cwd: tempDir,
        store,
        existingSession: loaded!,
      });

      await room2.dispatchUserMessage('@codex 恢复主会话');
      expect(codexCalls[3]).toMatchObject({ permissionMode: 'full', sessionId: 'codex-main-1' });
      await room2.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
