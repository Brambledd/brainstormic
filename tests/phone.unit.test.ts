import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, type NetworkInterfaceInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import * as phone from '../src/web/phone.js';
import { startWebServer, type WebServerHandle } from '../src/web/server.js';

let handle: WebServerHandle | undefined;
let cwd: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await handle?.close();
  if (cwd) rmSync(cwd, { recursive: true, force: true });
  handle = undefined;
  cwd = undefined;
});

it('prefers Tailscale and rejects public, wildcard, unknown and ambiguous addresses', () => {
  const net = (address: string) => [{ address, internal: false } as NetworkInterfaceInfo];
  const lan = { WiFi: net('192.168.8.9') };
  const both = { ...lan, Tailscale: net('100.100.1.5') };
  expect(phone.phoneHost(undefined, both)).toBe('100.100.1.5');
  expect(phone.phoneHost('192.168.8.9', both)).toBe('192.168.8.9');
  expect(phone.phoneHost(undefined, lan)).toBe('192.168.8.9');
  expect(() => phone.phoneHost(undefined, { ...lan, vpn: net('10.1.1.1') })).toThrow('--host');
  for (const ip of ['0.0.0.0', '127.0.0.1', '10.1.1.2', '8.8.8.8', '100.128.1.1']) {
    expect(() => phone.phoneHost(ip, both)).toThrow('--host');
  }
});

async function setup() {
  // Bind the test listener only to loopback, while exercising remote-mode authorization.
  vi.spyOn(phone, 'phoneHost').mockReturnValue('127.0.0.2');
  cwd = mkdtempSync(join(tmpdir(), 'brain-phone-'));
  handle = await startWebServer({ cwd, port: 0, config: structuredClone(DEFAULT_CONFIG), phone: true });
  const origin = handle.pairingUrl!;
  const base = handle.url;
  const control = (path: string) => fetch(origin + path, { method: 'POST', headers: { origin } });
  const issue = async () => {
    const result = await (await control('/pair')).json();
    expect(result.payload).toMatch(/^BS1\|127\.0\.0\.2:\d+\|[0-9a-f]{64}$/);
    return result.payload.split('|')[2];
  };
  const login = (code: string, path = '/api/phone/login') => fetch(base + path, {
    method: 'POST', body: JSON.stringify({ code }), headers: { 'Content-Type': 'application/json' },
  });
  const state = (cookie: string) => fetch(base + '/api/state', { headers: { cookie } });
  return { origin, base, control, issue, login, state };
}

it('limits control to same-origin loopback requests, rejects rotated and expired codes', async () => {
  const { origin, base, issue, login, control } = await setup();
  expect((await fetch(origin + '/pair', { method: 'POST', headers: { origin: base } })).status).toBe(403);
  expect((await fetch(origin + '/pair', { method: 'POST' })).status).toBe(403);
  expect((await fetch(base + '/pair', { method: 'POST' })).status).toBe(401);
  const old = await issue();
  const code = await issue();
  expect(await (await control('/status')).json()).not.toHaveProperty('payload');
  expect((await login(old)).status).toBe(401);
  expect((await login(code, '/api/login')).status).toBe(401);
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 301_000);
  expect((await login(code)).status).toBe(401);
  now.mockRestore();
});

it('allows one redemption, replaces the previous phone and cuts off SSE on revocation', async () => {
  const { base, control, issue, login, state } = await setup();
  const desktop = await login(handle!.issueLoginCode!(), '/api/login');
  const code = await issue();
  const results = await Promise.all([login(code), login(code)]);
  expect(results.map(r => r.status).sort()).toEqual([200, 401]);
  const cookie = (r: Response) => r.headers.get('set-cookie')!.split(';')[0]!;
  const first = cookie(results.find(r => r.ok)!);
  expect((await state(first)).status).toBe(200);
  const second = cookie(await login(await issue()));
  expect((await state(first)).status).toBe(401);
  const events = await fetch(base + '/api/events', { headers: { cookie: second } });
  expect(events.status).toBe(200);
  const pending = await issue();
  await control('/revoke');
  expect(await events.text()).toContain('state_sync');
  expect((await login(pending)).status).toBe(401);
  expect((await state(second)).status).toBe(401);
  expect((await state(cookie(desktop))).status).toBe(200);
});
