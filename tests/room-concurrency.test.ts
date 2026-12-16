import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CheckpointManager } from '../src/core/checkpoint.js';
import { DEFAULT_CONFIG, loadConfig, saveConfig } from '../src/core/config.js';
import { BrainstormRoom } from '../src/core/room.js';
import { SessionStore } from '../src/core/store.js';
import type {
  AdapterHealth,
  AdapterInvokeRequest,
  AdapterKind,
  AgentAdapter,
  AgentEvent,
  BrainstormConfig,
  TurnWorkspaceChangeSummary,
} from '../src/core/types.js';
import { WorkspaceCoordinator } from '../src/core/workspace-coordinator.js';
import { startWebServer, type WebServerHandle } from '../src/web/server.js';

interface DeferredGate {
  readonly req: AdapterInvokeRequest;
  readonly started: Promise<void>;
  readonly release: (reply?: string, opts?: { readonly error?: string; readonly failThrow?: boolean }) => void;
}

/** Controllable adapter: each invocation pauses at a manual gate until `release()` is called. */
class GatedAdapter implements AgentAdapter {
  readonly calls: Array<{ readonly req: AdapterInvokeRequest; readonly gate: DeferredGate }> = [];
  private readonly waiters: Array<(gate: DeferredGate) => void> = [];
  private seq = 0;

  constructor(
    readonly kind: AdapterKind,
    readonly capabilities?: AgentAdapter['capabilities'],
    private readonly onInvokeAction?: (req: AdapterInvokeRequest, index: number) => void,
  ) {}

  async checkAvailable(): Promise<AdapterHealth> {
    return { ok: true };
  }

  nextCall(): Promise<DeferredGate> {
    const idx = this.calls.length;
    return new Promise<DeferredGate>((resolve) => {
      const existing = this.calls[idx];
      if (existing) {
        resolve(existing.gate);
        return;
      }
      this.waiters.push(resolve);
    });
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    const idx = this.seq++;
    let resolveStarted!: () => void;
    const started = new Promise<void>((r) => {
      resolveStarted = r;
    });
    let resolveGate!: (v: { reply?: string; error?: string; failThrow?: boolean }) => void;
    const gatePromise = new Promise<{ reply?: string; error?: string; failThrow?: boolean }>((r) => {
      resolveGate = r;
    });
    const gate: DeferredGate = {
      req,
      started,
      release: (reply = `REPLY_${idx}`, opts = {}) => resolveGate({ reply, ...opts }),
    };
    this.calls.push({ req, gate });
    const waiter = this.waiters.shift();
    waiter?.(gate);
    resolveStarted();

    const nativeId = `${this.kind}-native-${idx}`;
    yield { type: 'session_init', sessionId: nativeId };
    this.onInvokeAction?.(req, idx);

    const onAbort = () => resolveGate({ error: 'aborted' });
    if (req.signal.aborted) {
      resolveGate({ error: 'aborted' });
    } else {
      req.signal.addEventListener('abort', onAbort, { once: true });
    }

    const res = await gatePromise;
    req.signal.removeEventListener('abort', onAbort);
    if (req.signal.aborted) {
      return;
    }
    if (res.failThrow) {
      throw new Error(res.error || 'boom');
    }
    if (res.error) {
      yield { type: 'error', message: res.error };
      yield { type: 'done', exitCode: 1 };
      return;
    }
    yield { type: 'tool_use', toolName: 'Edit', summary: `call-${idx}` };
    yield { type: 'text_delta', text: res.reply ?? 'OK' };
    yield { type: 'done', finalText: res.reply ?? 'OK' };
  }
}

function makeConfig(overrides: Partial<BrainstormConfig> = {}): BrainstormConfig {
  return {
    ...DEFAULT_CONFIG,
    permissionMode: 'full',
    allowEdit: true,
    workspaceConcurrency: 'shared',
    agents: [
      { ...DEFAULT_CONFIG.agents[0]!, id: 'claude', name: 'Claude', adapter: 'claude', enabled: true },
      { ...DEFAULT_CONFIG.agents[1]!, id: 'codex', name: 'Codex', adapter: 'codex', enabled: true },
      {
        id: 'custom',
        name: 'CustomCLI',
        adapter: 'custom-cli',
        command: 'echo',
        aliases: ['@custom'],
        role: 'CLI tool',
        enabled: true,
      },
    ],
    ...overrides,
  };
}

const tempDirs: string[] = [];
const servers: WebServerHandle[] = [];

function createTempDir(prefix = 'bs-conc-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await s.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('Room Concurrency P1-A: Coordinator, Attribution & Rollback Protection', () => {
  it('P1-01: runs three rooms concurrently in shared mode (two sharing Codex + third Claude) with isolated bindings & stop', async () => {
    const cwd = createTempDir();
    const store = new SessionStore(cwd);
    const coordinator = new WorkspaceCoordinator({ mode: 'shared' });
    const codex = new GatedAdapter('codex');
    const claude = new GatedAdapter('claude');
    const adapters = new Map<AdapterKind, AgentAdapter>([
      ['codex', codex],
      ['claude', claude],
    ]);
    const cfg = makeConfig({ workspaceConcurrency: 'shared' });

    const roomA = new BrainstormRoom({ config: cfg, adapters, cwd, store, workspaceCoordinator: coordinator });
    const roomB = new BrainstormRoom({ config: cfg, adapters, cwd, store, workspaceCoordinator: coordinator });
    const roomC = new BrainstormRoom({ config: cfg, adapters, cwd, store, workspaceCoordinator: coordinator });

    const callA = codex.nextCall();
    const pA = roomA.sendUserMessage('@codex task A');
    const gateA = await callA;
    expect(gateA.req.permissionMode).toBe('full');

    // Before releasing A, B (also Codex) and C (Claude) both enter invoke with full permission!
    const callB = codex.nextCall();
    const pB = roomB.sendUserMessage('@codex task B');
    const gateB = await callB;
    expect(gateB.req.permissionMode).toBe('full');

    const callC = claude.nextCall();
    const pC = roomC.sendUserMessage('@claude task C');
    const gateC = await callC;
    expect(gateC.req.permissionMode).toBe('full');

    expect(coordinator.getActiveWriters()).toHaveLength(3);
    expect(roomA.waitingForWorkspace).toBe(false);
    expect(roomB.waitingForWorkspace).toBe(false);
    expect(roomC.waitingForWorkspace).toBe(false);

    // Neither A, B, nor C claims workspace-exclusive lease in shared mode
    expect(roomA.getActiveTurns()[0]?.hasWriteLease).toBe(false);
    expect(roomA.getActiveTurns()[0]?.writeScope).toBe('room');

    // Stopping room B must NOT disturb A or C
    expect(roomB.abortCurrentWave()).toBe(true);
    await pB;
    expect(roomA.isBusy).toBe(true);
    expect(roomC.isBusy).toBe(true);

    gateA.release('DONE_A');
    gateC.release('DONE_C');
    await Promise.all([pA, pC]);

    expect(coordinator.hasActiveWork()).toBe(false);
    expect(roomA.getNativeSessionSummaries().codex?.bound).toBe(true);
    expect(roomB.getNativeSessionSummaries().codex?.bound).toBe(true);
    expect(roomA.getMessages().at(-1)?.content).toBe('DONE_A');
    expect(roomC.getMessages().at(-1)?.content).toBe('DONE_C');

    await Promise.all([roomA.close(), roomB.close(), roomC.close()]);
  });

  it('P1-02: preserves FIFO waiting in serial mode, cancels waiters cleanly, and keeps same-room observer/custom-cli rules', async () => {
    const cwd = createTempDir();
    const store = new SessionStore(cwd);
    const coordinator = new WorkspaceCoordinator({ mode: 'serial' });
    const claude = new GatedAdapter('claude');
    const codex = new GatedAdapter('codex');
    const custom = new GatedAdapter('custom-cli', { supportsReadOnly: false });
    const adapters = new Map<AdapterKind, AgentAdapter>([
      ['claude', claude],
      ['codex', codex],
      ['custom-cli', custom],
    ]);
    const cfg = makeConfig({ workspaceConcurrency: 'serial' });

    const roomA = new BrainstormRoom({ config: cfg, adapters, cwd, store, workspaceCoordinator: coordinator });
    const roomB = new BrainstormRoom({ config: cfg, adapters, cwd, store, workspaceCoordinator: coordinator });
    const roomC = new BrainstormRoom({ config: cfg, adapters, cwd, store, workspaceCoordinator: coordinator });

    const callA = claude.nextCall();
    const pA = roomA.sendUserMessage('@claude hold serial lock');
    const gateA = await callA;
    expect(roomA.getActiveTurns()[0]?.hasWriteLease).toBe(true);
    expect(roomA.getActiveTurns()[0]?.writeScope).toBe('workspace');

    // Same-room read-only-capable peer (codex) auto-downgrades to read-only observer without blocking
    const callAObs = codex.nextCall();
    const pAObs = roomA.dispatchUserMessage('@codex observe in same room');
    const gateAObs = await callAObs;
    expect(gateAObs.req.permissionMode).toBe('read-only');
    gateAObs.release('OBS_OK');
    await pAObs;

    // Room B and Room C enqueue behind Room A in serial mode
    const pB = roomB.sendUserMessage('@codex wait B');
    const pC = roomC.sendUserMessage('@codex wait C');
    await new Promise((r) => setTimeout(r, 20));
    expect(roomB.waitingForWorkspace).toBe(true);
    expect(roomC.waitingForWorkspace).toBe(true);
    expect(codex.calls).toHaveLength(1); // Only the same-room observer ran

    // Cancel Room B while waiting; it must NEVER run even after A finishes
    expect(roomB.abortCurrentWave()).toBe(true);
    await pB;
    expect(roomB.waitingForWorkspace).toBe(false);

    // Release Room A -> Room C wakes and runs with full permission
    const callC = codex.nextCall();
    gateA.release('A_DONE');
    await pA;
    const gateC = await callC;
    expect(gateC.req.permissionMode).toBe('full');
    expect(codex.calls.map((c) => c.req.prompt.includes('wait B'))).not.toContain(true);
    gateC.release('C_DONE');
    await pC;

    // Same-room custom-cli (supportsReadOnly: false) waits for same-room writer rather than downgrading
    const callA2 = claude.nextCall();
    const pA2 = roomA.sendUserMessage('@claude write again');
    const gateA2 = await callA2;
    const pCustom = roomA.dispatchUserMessage('@custom needs write');
    await new Promise((r) => setTimeout(r, 20));
    expect(custom.calls).toHaveLength(0);
    const callCustom = custom.nextCall();
    gateA2.release('A2_DONE');
    await pA2;
    const gateCustom = await callCustom;
    expect(gateCustom.req.permissionMode).toBe('full');
    gateCustom.release('CUSTOM_DONE');
    await pCustom;

    await Promise.all([roomA.close(), roomB.close(), roomC.close()]);
  });

  it('P1-03: reproduces Section 2 counterexample and blocks diff/rollback (even force=true) for overlapping, chained, failed, canceled, and crashed turns', async () => {
    const cwd = createTempDir();
    writeFileSync(join(cwd, 'a.ts'), 'a0\n', 'utf-8');
    writeFileSync(join(cwd, 'b.ts'), 'b0\n', 'utf-8');

    const store = new SessionStore(cwd);
    const coordinator = new WorkspaceCoordinator({ mode: 'shared' });
    const claude = new GatedAdapter('claude', undefined, (req) => {
      if (req.prompt.includes('write a.ts')) writeFileSync(join(cwd, 'a.ts'), 'a-1\n', 'utf-8');
      if (req.prompt.includes('write c.ts')) writeFileSync(join(cwd, 'c.ts'), 'c-1\n', 'utf-8');
    });
    const codex = new GatedAdapter('codex', undefined, (req) => {
      if (req.prompt.includes('write b.ts')) writeFileSync(join(cwd, 'b.ts'), 'b-1\n', 'utf-8');
    });
    const adapters = new Map<AdapterKind, AgentAdapter>([
      ['claude', claude],
      ['codex', codex],
    ]);
    const cfg = makeConfig({ workspaceConcurrency: 'shared' });

    const roomA = new BrainstormRoom({ config: cfg, adapters, cwd, store, workspaceCoordinator: coordinator });
    const roomB = new BrainstormRoom({ config: cfg, adapters, cwd, store, workspaceCoordinator: coordinator });
    const roomC = new BrainstormRoom({ config: cfg, adapters, cwd, store, workspaceCoordinator: coordinator });

    // Step 1: A starts alone, writes a.ts
    const callA = claude.nextCall();
    const pA = roomA.sendUserMessage('@claude write a.ts');
    const gateA = await callA;

    // Step 2: B overlaps A, writes b.ts, and finishes BEFORE A
    const callB = codex.nextCall();
    const pB = roomB.sendUserMessage('@codex write b.ts');
    const gateB = await callB;

    // Step 3: While B is still running (or after A finishes? Let's test A-B-C chained overlap:
    // release A ONLY AFTER C overlaps B!).
    // First test B finishing while A is running, AND C overlapping B before B finishes:
    const callC = claude.nextCall();
    const pC = roomC.sendUserMessage('@claude write c.ts');
    const gateC = await callC;

    // Now release B first, then A, then C (let C fail with error to verify failed turns also stay protected!)
    gateB.release('B_DONE');
    await pB;
    gateA.release('A_DONE');
    await pA;
    gateC.release('', { error: 'simulated failure' });
    await pC;

    const turnA = roomA.getTurns().at(-1)!;
    const turnB = roomB.getTurns().at(-1)!;
    const turnC = roomC.getTurns().at(-1)!;

    expect(turnA.attribution).toBe('shared');
    expect(turnB.attribution).toBe('shared');
    expect(turnC.attribution).toBe('shared');

    const chk = new CheckpointManager(cwd);
    expect(chk.loadManifest(roomA.sessionId, turnA.id)).toBeNull();
    expect(chk.loadManifest(roomB.sessionId, turnB.id)).toBeNull();
    expect(chk.loadManifest(roomC.sessionId, turnC.id)).toBeNull();

    for (const [room, turnId] of [
      [roomA, turnA.id],
      [roomB, turnB.id],
      [roomC, turnC.id],
    ] as const) {
      expect(room.getCheckpointDiff(turnId)).toBeNull();
      const diffRes = room.getCheckpointDiffResult(turnId);
      expect(diffRes.ok).toBe(false);
      if (!diffRes.ok) {
        expect(diffRes.status).toBe(409);
        expect(diffRes.code).toBe('CHECKPOINT_UNATTRIBUTABLE');
      }
      const rbNoForce = room.rollbackCheckpoint(turnId, false);
      expect(rbNoForce).toMatchObject({ ok: false, status: 409, code: 'CHECKPOINT_UNATTRIBUTABLE' });
      const rbForce = room.rollbackCheckpoint(turnId, true);
      expect(rbForce).toMatchObject({ ok: false, status: 409, code: 'CHECKPOINT_UNATTRIBUTABLE' });
    }

    // B's file work was NEVER rolled back!
    expect(readFileSync(join(cwd, 'a.ts'), 'utf-8')).toBe('a-1\n');
    expect(readFileSync(join(cwd, 'b.ts'), 'utf-8')).toBe('b-1\n');
    expect(readFileSync(join(cwd, 'c.ts'), 'utf-8')).toBe('c-1\n');

    // Also test a solo turn that is canceled mid-flight -> attribution = 'unknown', no rollback
    const callSoloCancel = claude.nextCall();
    const pCancel = roomA.sendUserMessage('@claude cancel mid-flight');
    await callSoloCancel;
    roomA.abortCurrentWave();
    await pCancel;
    const canceledTurn = roomA.getTurns().at(-1)!;
    expect(canceledTurn.attribution).toBe('unknown');
    expect(roomA.rollbackCheckpoint(canceledTurn.id, true)).toMatchObject({
      ok: false,
      status: 409,
      code: 'CHECKPOINT_UNATTRIBUTABLE',
    });

    // Also test a crashed v2 running turn after reload -> attribution = 'unknown', no rollback
    const crashSessionId = 'bs-crashed-v2';
    store.createSession({ id: crashSessionId, createdAt: 1, updatedAt: 1, cwd });
    store.appendTurn(crashSessionId, {
      recordVersion: 2,
      id: 'turn-crashed-1',
      waveId: 'w-1',
      agentId: 'claude',
      effectivePermissionMode: 'full',
      writeScope: 'room',
      attribution: 'exclusive',
      overlapped: false,
      startedAt: 2,
      status: 'running',
      toolsUsed: ['Edit'],
    });
    const reloadedRecord = store.loadSession(crashSessionId)!;
    const reloadedRoom = new BrainstormRoom({
      config: cfg,
      adapters,
      cwd,
      store,
      existingSession: reloadedRecord,
      workspaceCoordinator: coordinator,
    });
    expect(reloadedRoom.getTurns()[0]?.attribution).toBe('unknown');
    expect(reloadedRoom.rollbackCheckpoint('turn-crashed-1', true)).toMatchObject({
      ok: false,
      status: 409,
      code: 'CHECKPOINT_UNATTRIBUTABLE',
    });

    await Promise.all([roomA.close(), roomB.close(), roomC.close(), reloadedRoom.close()]);
  });

  it('P1-03b: refuses incoming writer if persisting overlap fails while conservatively disabling rollback on active writer', async () => {
    const cwd = createTempDir();
    const store = new SessionStore(cwd);
    const coordinator = new WorkspaceCoordinator({ mode: 'shared' });
    const claude = new GatedAdapter('claude');
    const codex = new GatedAdapter('codex');
    const adapters = new Map<AdapterKind, AgentAdapter>([
      ['claude', claude],
      ['codex', codex],
    ]);
    const cfg = makeConfig({ workspaceConcurrency: 'shared' });

    const roomA = new BrainstormRoom({ config: cfg, adapters, cwd, store, workspaceCoordinator: coordinator });
    const roomB = new BrainstormRoom({ config: cfg, adapters, cwd, store, workspaceCoordinator: coordinator });

    const callA = claude.nextCall();
    const pA = roomA.sendUserMessage('@claude solo first');
    const gateA = await callA;

    // Sabotage appendTurn during overlap persistence
    const origAppendTurn = store.appendTurn.bind(store);
    let failOnce = true;
    store.appendTurn = (id, turn) => {
      if (failOnce && turn.overlapped) {
        failOnce = false;
        throw new Error('disk full');
      }
      return origAppendTurn(id, turn);
    };

    const notices: string[] = [];
    roomB.onEvent((ev) => {
      if (ev.type === 'notice') notices.push(ev.text);
    });

    await roomB.sendUserMessage('@codex blocked by persistence failure');
    expect(codex.calls).toHaveLength(0);
    expect(roomB.getTurns()).toHaveLength(0);
    expect(notices.some((t) => t.includes('无法持久化并发重叠状态'))).toBe(true);

    gateA.release('A_FINISH');
    await pA;

    const turnA = roomA.getTurns().at(-1)!;
    expect(turnA.attribution).toBe('unknown');
    expect(roomA.rollbackCheckpoint(turnA.id, true)).toMatchObject({
      ok: false,
      status: 409,
      code: 'CHECKPOINT_UNATTRIBUTABLE',
    });

    await Promise.all([roomA.close(), roomB.close()]);
  });

  it('P1-04: allows full checkpoint diff and rollback for solo shared writer (even alongside read-only room) and legacy serial manifests', async () => {
    const cwd = createTempDir();
    writeFileSync(join(cwd, 'solo.txt'), 'v0\n', 'utf-8');
    const store = new SessionStore(cwd);
    const coordinator = new WorkspaceCoordinator({ mode: 'shared' });
    const claude = new GatedAdapter('claude', undefined, (req) => {
      if (req.prompt.includes('edit solo')) {
        writeFileSync(join(cwd, 'solo.txt'), 'v1\n', 'utf-8');
      }
    });
    const codex = new GatedAdapter('codex');
    const adapters = new Map<AdapterKind, AgentAdapter>([
      ['claude', claude],
      ['codex', codex],
    ]);

    const roomWrite = new BrainstormRoom({
      config: makeConfig({ workspaceConcurrency: 'shared', permissionMode: 'full' }),
      adapters,
      cwd,
      store,
      workspaceCoordinator: coordinator,
    });
    const roomReadOnly = new BrainstormRoom({
      config: makeConfig({ workspaceConcurrency: 'shared', permissionMode: 'read-only', allowEdit: false }),
      adapters,
      cwd,
      store,
      workspaceCoordinator: coordinator,
    });

    const callWrite = claude.nextCall();
    const pWrite = roomWrite.sendUserMessage('@claude edit solo');
    const gateWrite = await callWrite;

    // Concurrent read-only room does NOT taint write room's exclusive attribution!
    const callRO = codex.nextCall();
    const pRO = roomReadOnly.sendUserMessage('@codex analyze only');
    const gateRO = await callRO;
    expect(gateRO.req.permissionMode).toBe('read-only');
    gateRO.release('RO_OK');
    await pRO;

    gateWrite.release('WRITE_OK');
    await pWrite;

    const soloTurn = roomWrite.getTurns().at(-1)!;
    expect(soloTurn.writeScope).toBe('room');
    expect(soloTurn.attribution).toBe('exclusive');

    const msg = roomWrite.getMessages().at(-1)!;
    const ws = msg.meta?.workspaceChanges as TurnWorkspaceChangeSummary;
    expect(ws.changedFiles).toBe(1);
    expect(ws.attribution).toBe('exclusive');
    expect((msg.meta?.diagnostics as { hasWriteLease?: boolean } | undefined)?.hasWriteLease).toBe(false);

    expect(roomWrite.getCheckpointDiff(soloTurn.id)?.files[0]?.path).toBe('solo.txt');

    // Subsequent external drift still produces CHECKPOINT_CONFLICT unless force=true
    writeFileSync(join(cwd, 'solo.txt'), 'v2-drift\n', 'utf-8');
    expect(roomWrite.rollbackCheckpoint(soloTurn.id, false)).toMatchObject({
      ok: false,
      status: 409,
      code: 'CHECKPOINT_CONFLICT',
    });
    expect(roomWrite.rollbackCheckpoint(soloTurn.id, true)).toMatchObject({ ok: true });
    expect(readFileSync(join(cwd, 'solo.txt'), 'utf-8')).toBe('v0\n');

    await Promise.all([roomWrite.close(), roomReadOnly.close()]);
  });

  it('P1-05: handles HTTP diff/rollback 409, config workspaceConcurrency 400/409, verifier overlap, and Git mutex', async () => {
    const cwd = createTempDir();
    execFileSync('git', ['init'], { cwd, windowsHide: true });
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'], {
      cwd,
      windowsHide: true,
    });
    writeFileSync(join(cwd, 'work.txt'), 'init\n', 'utf-8');

    const claude = new GatedAdapter('claude', undefined, (req) => {
      if (req.prompt.includes('modify work')) {
        writeFileSync(join(cwd, 'work.txt'), 'changed\n', 'utf-8');
      }
    });
    const cfg = makeConfig({
      workspaceConcurrency: 'shared',
      verifiers: [
        {
          id: 'slow-verify',
          name: 'SlowVerify',
          command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => process.exit(0), 180)"`,
          readOnly: false,
        },
      ],
    });
    saveConfig(cwd, cfg);

    const handle = await startWebServer({
      config: cfg,
      cwd,
      port: 0,
      adapters: new Map<AdapterKind, AgentAdapter>([['claude', claude]]),
    });
    servers.push(handle);

    // Invalid workspaceConcurrency -> 400
    const badCfg = await fetch(`${handle.url}/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceConcurrency: 'invalid' }),
    });
    expect(badCfg.status).toBe(400);

    const stateA = (await (await fetch(`${handle.url}/api/state`)).json()) as { sessionId: string };
    const sessionA = stateA.sessionId;

    // Start verification in room A, and concurrently send writable turn in room B
    const verifyRes = await fetch(`${handle.url}/api/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ verifierId: 'slow-verify' }),
    });
    expect(verifyRes.status).toBe(202);

    await fetch(`${handle.url}/api/sessions/new`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const stateB = (await (await fetch(`${handle.url}/api/state`)).json()) as { sessionId: string };
    const sessionB = stateB.sessionId;

    const callB = claude.nextCall();
    await fetch(`${handle.url}/api/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '@claude modify work' }),
    });
    const gateB = await callB;

    // While B is active, switching workspaceConcurrency must fail with 409!
    const switchBusy = await fetch(`${handle.url}/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceConcurrency: 'serial' }),
    });
    expect(switchBusy.status).toBe(409);

    // Git write while shared writer is running must be rejected with 409!
    const gitHeaders = {
      'Content-Type': 'application/json',
      'X-Brainstorm-View': 'v-git-test',
      'X-Brainstorm-Session': sessionB,
    };
    const sseAbort = new AbortController();
    const sseRes = await fetch(
      `${handle.url}/api/events?${new URLSearchParams({ view: 'v-git-test', session: sessionB, compact: '1' })}`,
      { signal: sseAbort.signal },
    );
    expect(sseRes.status).toBe(200);
    const gitStatus = (await (await fetch(`${handle.url}/api/git/status`, { headers: gitHeaders })).json()) as {
      revision: string;
    };
    const gitStageBusy = await fetch(`${handle.url}/api/git/stage-batch`, {
      method: 'POST',
      headers: gitHeaders,
      body: JSON.stringify({ action: 'stage', all: true, revision: gitStatus.revision, requestId: 'g1' }),
    });
    expect(gitStageBusy.status).toBe(409);
    sseAbort.abort();

    gateB.release('B_WITH_VERIFY');
    for (let i = 0; i < 100; i += 1) {
      const s = (await (await fetch(`${handle.url}/api/state`)).json()) as { isBusy: boolean };
      if (!s.isBusy) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const snapB = (await (await fetch(`${handle.url}/api/state`)).json()) as {
      messages: Array<{ role: string; meta?: { turnId?: string; workspaceChanges?: TurnWorkspaceChangeSummary } }>;
    };
    const msgB = snapB.messages.find((m) => m.role === 'agent')!;
    const turnIdB = msgB.meta?.turnId!;
    expect(msgB.meta?.workspaceChanges?.attribution).toBe('shared');

    // Both diff and rollback (even force=true) must return 409 CHECKPOINT_UNATTRIBUTABLE
    const diffHttp = await fetch(`${handle.url}/api/checkpoints/${encodeURIComponent(turnIdB)}/diff`);
    expect(diffHttp.status).toBe(409);
    expect(await diffHttp.json()).toMatchObject({ code: 'CHECKPOINT_UNATTRIBUTABLE' });

    const rbHttp = await fetch(`${handle.url}/api/checkpoints/${encodeURIComponent(turnIdB)}/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: true }),
    });
    expect(rbHttp.status).toBe(409);
    expect(await rbHttp.json()).toMatchObject({ code: 'CHECKPOINT_UNATTRIBUTABLE' });

    // Load room A and wait for slow-verify to finish, verify it carries hadConcurrentWriters=true
    await fetch(`${handle.url}/api/sessions/${encodeURIComponent(sessionA)}/load`, { method: 'POST' });
    let verifyMsg: { phase?: string; content?: string; meta?: { verification?: { hadConcurrentWriters?: boolean } } } | undefined;
    for (let i = 0; i < 100; i += 1) {
      const snapA = (await (await fetch(`${handle.url}/api/state`)).json()) as {
        isBusy: boolean;
        messages: typeof verifyMsg[];
      };
      verifyMsg = snapA.messages.find((m) => m?.phase === 'verify:report');
      if (!snapA.isBusy && verifyMsg) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(verifyMsg?.meta?.verification?.hadConcurrentWriters).toBe(true);
    expect(verifyMsg?.content).toContain('验证时目录有并行任务');

    // Now idle: switching workspaceConcurrency succeeds and persists
    const switchOk = await fetch(`${handle.url}/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceConcurrency: 'serial' }),
    });
    expect(switchOk.status).toBe(200);
    expect(loadConfig(cwd).config.workspaceConcurrency).toBe('serial');

    // Legacy config without workspaceConcurrency field defaults to serial
    const legacyDir = createTempDir('bs-legacy-');
    writeFileSync(join(legacyDir, 'brainstormic.config.json'), JSON.stringify({ version: 1 }), 'utf-8');
    const legacyLoaded = loadConfig(legacyDir);
    expect(legacyLoaded.hasExplicitWorkspaceConcurrency).toBe(false);
    expect(legacyLoaded.config.workspaceConcurrency).toBe('serial');

    expect(sessionB).toBeTruthy();
  }, 15_000);

  it('P1-B: persists directoryChangeGen across reloads to mark historical verifications stale and keeps concurrency SSE private', async () => {
    const cwd = createTempDir('bs-p1b-');
    writeFileSync(join(cwd, 'app.ts'), 'export const x = 1;\n', 'utf-8');
    const claude = new GatedAdapter('claude', undefined, (req) => {
      if (req.prompt.includes('edit app')) {
        writeFileSync(join(cwd, 'app.ts'), 'export const x = 2;\n', 'utf-8');
      }
    });
    const cfg = makeConfig({
      workspaceConcurrency: 'shared',
      verifiers: [
        {
          id: 'fast-check',
          name: 'FastCheck',
          command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
          readOnly: true,
        },
      ],
    });
    saveConfig(cwd, cfg);

    // First server run: Room A runs verification, then Room B edits app.ts
    const handle1 = await startWebServer({
      config: cfg,
      cwd,
      port: 0,
      adapters: new Map<AdapterKind, AgentAdapter>([['claude', claude]]),
    });
    servers.push(handle1);

    const sA = (await (await fetch(`${handle1.url}/api/state`)).json()) as { sessionId: string };
    const sessionA = sA.sessionId;
    await fetch(`${handle1.url}/api/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ verifierId: 'fast-check' }),
    });
    for (let i = 0; i < 60; i += 1) {
      const s = (await (await fetch(`${handle1.url}/api/state`)).json()) as { isBusy: boolean; messages: unknown[] };
      if (!s.isBusy && s.messages.length > 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    // Create Room B, open SSE on Room A and Room B to inspect concurrency_changed payload privacy
    const sseAbort = new AbortController();
    const sseEvents: string[] = [];
    const sseRes = await fetch(
      `${handle1.url}/api/events?${new URLSearchParams({ view: 'view-privacy', session: sessionA, compact: '1' })}`,
      { signal: sseAbort.signal },
    );
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    void (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseEvents.push(decoder.decode(value, { stream: true }));
        }
      } catch {
        // expected on abort
      }
    })();

    await fetch(`${handle1.url}/api/sessions/new`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const secretPrompt = 'SECRET_CMD_ALPHA_DO_NOT_LEAK';
    const callB = claude.nextCall();
    await fetch(`${handle1.url}/api/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `@claude edit app ${secretPrompt}` }),
    });
    const gateB = await callB;
    await new Promise((r) => setTimeout(r, 40));
    gateB.release('EDITED_OK');
    for (let i = 0; i < 60; i += 1) {
      const s = (await (await fetch(`${handle1.url}/api/state`)).json()) as { isBusy: boolean };
      if (!s.isBusy) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    sseAbort.abort();

    const concPayloads = sseEvents.join('').split('\n\n').filter((p) => p.includes('concurrency_changed'));
    expect(concPayloads.length).toBeGreaterThan(0);
    for (const payload of concPayloads) {
      expect(payload).not.toContain(secretPrompt);
      expect(payload).not.toContain('EDITED_OK');
    }

    await handle1.close();
    servers.pop();

    // Second server run: reload historical Room A; its verify report must now be marked stale!
    const handle2 = await startWebServer({
      config: cfg,
      cwd,
      port: 0,
      adapters: new Map<AdapterKind, AgentAdapter>([['claude', claude]]),
    });
    servers.push(handle2);
    await fetch(`${handle2.url}/api/sessions/${encodeURIComponent(sessionA)}/load`, { method: 'POST' });
    const reloadedA = (await (await fetch(`${handle2.url}/api/state`)).json()) as {
      messages: Array<{ phase?: string; meta?: { verification?: { stale?: boolean } } }>;
    };
    const reportMsg = reloadedA.messages.find((m) => m.phase === 'verify:report');
    expect(reportMsg?.meta?.verification?.stale).toBe(true);
  }, 15_000);
});
