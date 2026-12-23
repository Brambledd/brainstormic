import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { CustomCliAdapter } from '../src/adapters/custom-cli.js';
import { spawnNdjsonCli, type RawStreamEvent } from '../src/adapters/process.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { BrainstormRoom, type WorkspaceLease } from '../src/core/room.js';
import { WorkspaceCoordinator } from '../src/core/workspace-coordinator.js';

// Native shells can leave inherited pipe handles behind on Windows even when
// Node-to-Node spawn does not. Helpers self-terminate even on a test failure.
function borrowedPipes() {
  return process.platform === 'win32' ? {
    command: process.env.ComSpec!,
    args: ['/d', '/c', 'cd /d %SystemRoot% & start /b powershell.exe -NoProfile -NonInteractive -Command Start-Sleep -Seconds 5 & echo 42& echo diagnostic 1>&2& exit /b 7'],
  } : {
    command: '/bin/sh', args: ['-c', 'sleep 5 & echo 42; echo diagnostic >&2; exit 7'],
  };
}

async function collect(plan: { command: string; args: string[] }, signal?: AbortSignal, timeoutMs = 0) {
  const events: RawStreamEvent[] = [];
  for await (const event of spawnNdjsonCli({ ...plan, cwd: process.cwd(), signal, timeoutMs })) events.push(event);
  return events;
}

it('preserves output and real status without waiting for helper pipes', async () => {
  expect(await collect(borrowedPipes())).toEqual([
    { kind: 'json', data: 42 },
    { kind: 'exit', code: 7, stderr: 'diagnostic', timedOut: false },
  ]);
}, 3000);

it('preserves the last partial line and never mistakes stdout EOF for process exit', async () => {
  const events = await collect({
    command: process.execPath,
    args: ['-e', `process.stdout.end('{"answer":"完成"}');
      setTimeout(() => { process.stderr.write("after stdout"); process.exitCode = 9; }, 150);`],
  });
  expect(events).toEqual([
    { kind: 'json', data: { answer: '完成' } },
    { kind: 'exit', code: 9, stderr: 'after stdout', timedOut: false },
  ]);
});

it('does not launch an already canceled command and reports spawn failures', async () => {
  const plan = { command: 'missing-cli-' + process.pid, args: [] };
  const controller = new AbortController();
  controller.abort();
  expect(await collect(plan, controller.signal)).toEqual([
    { kind: 'exit', code: null, stderr: '', timedOut: false },
  ]);
  await expect(collect(plan)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('stops a live CLI before completing an abort, without reporting a timeout', async () => {
  const controller = new AbortController();
  const events: RawStreamEvent[] = [];
  let pid = 0;
  for await (const event of spawnNdjsonCli({
    command: process.execPath, cwd: process.cwd(), signal: controller.signal, timeoutMs: 5000,
    args: ['-e', 'console.log(process.pid); setTimeout(() => {}, 10000)'],
  })) {
    events.push(event);
    if (event.kind === 'json') {
      pid = Number(event.data);
      controller.abort();
    }
  }
  expect(pid).toBeGreaterThan(0);
  expect(events.map(e => e.kind)).toEqual(['json', 'exit']);
  expect(events.at(-1)).toMatchObject({ timedOut: false });
  expect(() => process.kill(pid, 0)).toThrow();
});

it('stops a writing room while a helper holds the exited CLI pipes', async () => {
  const { command, args } = borrowedPipes();
  const agent = { ...DEFAULT_CONFIG.agents[0]!, enabled: true, adapter: 'custom-cli' as const, command, extraArgs: args };
  const cwd = mkdtempSync(join(tmpdir(), 'brain-cli-'));
  const workspaceLease: WorkspaceLease = { holder: null };
  const workspaceCoordinator = new WorkspaceCoordinator({ mode: 'serial' });
  const room = new BrainstormRoom({
    cwd, workspaceLease, workspaceCoordinator,
    adapters: new Map([['custom-cli', new CustomCliAdapter()]]),
    config: { ...DEFAULT_CONFIG, agents: [agent], fallbackTarget: 'first',
      workspaceConcurrency: 'serial', permissionMode: 'full', allowEdit: true, turnTimeoutMs: 0 },
  });
  try {
    const wave = room.sendUserMessage('test');
    await expect.poll(() => room.getActiveTurns()[0]?.text.trim(), { interval: 10, timeout: 2000 }).toBe('42');
    expect(room.getActiveTurns()[0]?.hasWriteLease).toBe(true);
    expect(workspaceCoordinator.getActiveWriters()).toHaveLength(1);
    expect(room.abortCurrentWave()).toBe(true);
    await wave;
    expect(room.getActiveTurns()).toHaveLength(0);
    expect(room.getTurns().at(-1)?.status).toBe('canceled');
    expect(workspaceCoordinator.getActiveWriters()).toHaveLength(0);
    expect(workspaceLease.holder).toBeNull();
    expect(room.isBusy).toBe(false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 3500);
