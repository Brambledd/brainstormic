import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { startWebServer, type WebServerHandle, type WebServerOptions } from '../src/web/server.js';
import { WslSession, type WslLauncher } from '../src/web/wsl-session.js';

const servers: WebServerHandle[] = [];
const directories: string[] = [];
const signals: AbortController[] = [];
afterEach(async () => {
  for (const signal of signals.splice(0)) signal.abort();
  for (const server of servers.splice(0).reverse()) await server.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function start(options: Partial<WebServerOptions>) {
  const cwd = mkdtempSync(join(realpathSync.native(tmpdir()), 'bs-web-wsl-'));
  directories.push(cwd);
  const server = await startWebServer({
    cwd, port: 0, workspaceRegistryDir: join(cwd, 'registry'), configPath: join(cwd, 'config.json'),
    config: structuredClone(DEFAULT_CONFIG), ...options,
  });
  servers.push(server);
  return { cwd, url: server.url.replace('0.0.0.0', '127.0.0.1'), server };
}

async function openView(url: string, query = '') {
  const signal = new AbortController();
  signals.push(signal);
  const stream = await fetch(url + '/api/events?view=browser&compact=1' + query, { signal: signal.signal });
  expect(stream.status).toBe(200);
  const first = new TextDecoder().decode((await stream.body!.getReader().read()).value);
  const { state } = JSON.parse(first.split('\n').find(line => line.startsWith('data: '))!.slice(6));
  const headers = {
    'Content-Type': 'application/json', 'X-Brainstorm-View': 'browser',
    'X-Brainstorm-Workspace': state.workspaceId, 'X-Brainstorm-Session': state.sessionId,
    'X-Brainstorm-Epoch': String(state.epoch),
  };
  return { state, headers };
}

it('routes only scoped local requests to the private WSL service and rejects stale connections', async () => {
  const token = 'private-worker-token';
  const worker = await start({ desktopToken: token });
  let busy = true;
  const startWsl = vi.fn<WslLauncher['startWsl']>(async (_name, _entry, onBusy, onExit) => ({
    url: worker.url, token, close: () => busy ? onBusy() : onExit(0), stop: vi.fn(),
  }));
  const host = await start({ wslLauncher: { listDistros: async () => ['Ubuntu'], startWsl } });
  const { headers } = await openView(host.url);
  const post = (action: string, body = {}, extra = {}) => fetch(host.url + '/api/wsl/' + action, {
    method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body),
  });
  expect((await post('connect', { name: 'Ubuntu' }, { Origin: 'https://example.org' })).status).toBe(403);
  expect((await post('connect', { name: 'Ubuntu' }, { 'X-Brainstorm-View': '' })).status).toBe(400);
  expect(startWsl).not.toHaveBeenCalled();
  expect(await (await post('list')).json()).toEqual({ names: ['Ubuntu'] });
  const result = await (await post('connect', { name: 'Ubuntu' })).json();
  expect(JSON.stringify(result)).not.toContain(token);
  const id = result.active.id;
  expect((await (await post('connect', { name: 'Ubuntu' })).json()).active.id).toBe(id);
  expect((await post('connect', { name: 'Debian' })).status).toBe(409);
  expect(startWsl).toHaveBeenCalledTimes(1);
  expect((await fetch(worker.url + '/api/state')).status).toBe(403);
  const linux = await openView(host.url, '&wsl=' + id);
  expect(linux.state.cwd).toBe(worker.cwd);
  const workerHeaders = { ...linux.headers, 'X-Brainstorm-Wsl': id };
  const state = await fetch(host.url + '/api/state', { headers: workerHeaders });
  expect((await state.json()).cwd).toBe(worker.cwd);
  const markdown = await fetch(host.url + '/api/export?wsl=' + id, { headers: linux.headers });
  expect(markdown.headers.get('content-disposition')).toContain(linux.state.sessionId + '.md');
  await markdown.text();
  const created = await fetch(host.url + '/api/sessions/new', {
    method: 'POST', headers: workerHeaders, body: JSON.stringify({ memberIds: [] }),
  });
  expect(created.status).toBe(200);
  const next = (await created.json()).state;
  expect(next.cwd).toBe(worker.cwd);
  expect(next.sessionId).not.toBe(linux.state.sessionId);
  expect((await (await fetch(host.url + '/api/state')).json()).cwd).toBe(host.cwd);
  expect((await post('list', {}, workerHeaders)).status).toBe(403);
  expect((await post('disconnect', { id })).status).toBe(409);
  busy = false;
  expect((await post('disconnect', { id })).status).toBe(200);
  expect((await fetch(host.url + '/api/state?wsl=' + id)).status).toBe(410);
  expect((await fetch(host.url + '/api/state?wsl=')).status).toBe(410);
  expect((await fetch(host.url + '/api/state', { headers: workerHeaders })).status).toBe(410);
});

it('disables WSL controls and proxy on remote listeners even after login', async () => {
  const listDistros = vi.fn();
  const { url, server } = await start({ host: '0.0.0.0', wslLauncher: { listDistros, startWsl: vi.fn() } });
  const login = await fetch(url + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: server.issueLoginCode!() }),
  });
  const headers = { Cookie: login.headers.get('set-cookie')!.split(';')[0]! };
  expect(await (await fetch(url + '/api/wsl', { headers })).json()).toEqual({ available: false });
  expect((await fetch(url + '/api/wsl/list', { method: 'POST', headers })).status).toBe(403);
  expect((await fetch(url + '/api/state?wsl=test', { headers })).status).toBe(403);
  expect(listDistros).not.toHaveBeenCalled();
});

it('releases a late worker when the Windows service shuts down during startup', async () => {
  const stop = vi.fn();
  const session = new WslSession({
    listDistros: async () => ['Ubuntu'],
    startWsl: async () => ({ url: '', token: '', stop, close: () => true }),
  });
  const pending = session.connect('Ubuntu');
  const duplicate = session.connect('Ubuntu');
  session.dispose();
  await expect(duplicate).rejects.toMatchObject({ status: 409 });
  await expect(pending).rejects.toMatchObject({ status: 409 });
  expect(stop).toHaveBeenCalledOnce();
});
