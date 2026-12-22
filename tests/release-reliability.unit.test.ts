import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CheckpointManager } from '../src/core/checkpoint.js';
import { DEFAULT_CONFIG, loadConfig, saveConfig } from '../src/core/config.js';
import { WorkspaceHub } from '../src/web/workspace-hub.js';
import { WorkspaceRuntime } from '../src/web/workspace-runtime.js';

let cwd: string;
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), 'brainstormic-release-')); });
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
});

it('recovers corrupt JSON from the previous version without restoring elevated permissions', () => {
  const path = saveConfig(cwd, { ...DEFAULT_CONFIG, permissionMode: 'full', autoStartGoals: true, maxAutoHops: 4 });
  saveConfig(cwd, DEFAULT_CONFIG);
  writeFileSync(path, '{');
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { config } = loadConfig(cwd);
  expect(config).toMatchObject({ permissionMode: 'read-only', allowEdit: false, autoStartGoals: false, maxAutoHops: 4 });
  expect(warning).toHaveBeenCalled();
  saveConfig(cwd, config);
  expect(loadConfig(cwd).config).toEqual(config);
});

it('rechecks bytes with identical size and timestamp and releases deleted content', async () => {
  const manager = new CheckpointManager(cwd);
  const path = join(cwd, 'a.txt');
  writeFileSync(path, 'first');
  utimesSync(path, 123456789, 123456789);
  const before = manager.capturePreTurn();
  writeFileSync(path, 'other');
  utimesSync(path, 123456789, 123456789);
  const post = await manager.scanWorkspaceAsync();
  expect(post.entries.get('a.txt')?.content.toString()).toBe('other');
  expect(manager.capturePostTurn('s', 't', before, { post })?.modified).toEqual(['a.txt']);
  expect((await manager.scanWorkspaceAsync({ maxBytes: 4 })).skippedReason).toContain('体积');
  writeFileSync(path, Buffer.from([0, 1, 2]));
  expect(manager.capturePostTurn('s', 'binary', before)).toBeUndefined();
  rmSync(path);
  expect((await manager.scanWorkspaceAsync()).entries.size).toBe(0);
  expect(before.entries.get('a.txt')?.content.toString()).toBe('first');
  expect(Object.values(manager).some(value => value instanceof Map && value.size)).toBe(false);
});

it('expires disconnected views on heartbeat while preserving a replacement stream', async () => {
  const hub = new WorkspaceHub({ cwd, workspaceRegistryDir: join(cwd, '.brainstormic'), isRemote: false,
    config: structuredClone(DEFAULT_CONFIG) });
  const connect = () => {
    const client = Object.assign(new EventEmitter(), { writeHead() {}, write() {}, end() {} });
    hub.addSseClient(client as unknown as ServerResponse, true, 'page', '', '');
    return client;
  };
  try {
    const first = connect();
    first.emit('close');
    const second = connect();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 90000);
    hub.heartbeat();
    expect(hub.resolveScope({ view: 'page' }).epoch).toBe(2);
    second.emit('close');
    clock.mockReturnValue(now + 180000);
    hub.heartbeat();
    expect(() => hub.resolveScope({ view: 'page' })).toThrow(/重置/);
  } finally {
    await hub.dispose();
  }
});

it('stops Git polling independently on the last departure per execution root', () => {
  const root = () => ({ gitVisibleViews: new Set<string>(), git: { setPollingActive: vi.fn() } });
  const main = root(), tree = root();
  const runtime = Object.assign(Object.create(WorkspaceRuntime.prototype),
    { executionRoots: new Map([['primary', main], ['tree', tree]]) });
  runtime.syncGitPresence(new Map([['one', 'primary'], ['two', 'tree']]));
  expect(tree.git.setPollingActive).toHaveBeenLastCalledWith(true);
  runtime.syncGitPresence(new Map([['one', 'primary']]));
  expect(main.git.setPollingActive).toHaveBeenLastCalledWith(true);
  expect(tree.git.setPollingActive).toHaveBeenLastCalledWith(false);
  expect(tree.gitVisibleViews.size).toBe(0);
});
