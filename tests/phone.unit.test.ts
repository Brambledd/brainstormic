import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID, X509Certificate } from 'node:crypto';
import { request } from 'node:https';
import { createConnection, createServer as createNetServer, type Server as NetServer } from 'node:net';
import { tmpdir, type NetworkInterfaceInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import * as phone from '../src/web/phone.js';
import * as certificates from '../src/web/phone-certificate.js';
import type { PhoneTailnetController, TailnetStatus } from '../src/web/phone-tailnet.js';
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

async function nativeSetup(control: boolean) {
  const cert = vi.spyOn(certificates, 'phoneCertificate');
  vi.spyOn(phone, 'phoneHost').mockReturnValue('127.0.0.1');
  cwd = mkdtempSync(join(tmpdir(), 'brain-native-'));
  const config = structuredClone(DEFAULT_CONFIG);
  config.agents = [{ ...config.agents[0]!, enabled: true, apiKey: 'private-config' }];
  handle = await startWebServer({
    cwd, config, port: 0, desktopToken: 'desktop-only',
    adapters: new Map([['claude', {
      kind: 'claude', async checkAvailable() { return { ok: true }; },
      async *invoke() { yield { type: 'text_delta' as const, text: 'reply' }; yield { type: 'done' as const }; },
    }]]),
  });
  const base = handle.url;
  const view = randomUUID();
  const desktop = { 'X-Brainstormic-Desktop': 'desktop-only' };
  const stream = await fetch(base + '/api/events?view=' + view, { headers: desktop });
  const reader = stream.body!.getReader();
  const { state } = JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6));
  const headers = { ...desktop, origin: base, 'content-type': 'application/json', 'X-Brainstorm-View': view,
    'X-Brainstorm-Workspace': state.workspaceId, 'X-Brainstorm-Session': state.sessionId, 'X-Brainstorm-Epoch': String(state.epoch) };
  const manage = (action: string, origin = base) => fetch(base + '/api/phone/room', {
    method: 'POST', headers: { ...headers, origin }, body: JSON.stringify({ action, ip: '127.0.0.1', control }),
  });
  expect((await manage('pair', 'https://other.example')).status).toBe(403);
  const data = await (await manage('pair')).json();
  const [protocol, address, code, pin] = data.payload.split('|');
  expect(protocol).toBe('BS2');
  expect((await (await manage('status')).json()).payload).toBeUndefined();
  const ca = cert.mock.results[0]!.value.cert;
  expect(new X509Certificate(ca).fingerprint256.replaceAll(':', '').toLowerCase()).toBe(pin);
  const call = (path: string, credential: string, body?: object) =>
    new Promise<{ status: number; json: any }>((resolve, reject) => {
      const req = request('https://' + address + path, { ca, agent: false,
        headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' },
        method: body ? 'POST' : 'GET',
      }, res => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => resolve({ status: res.statusCode!, json: JSON.parse(raw) }));
      });
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  const pair = await call('/pair', code, {});
  expect(pair.status).toBe(200);
  expect((await call('/pair', code, {})).status).toBe(401);
  const token = pair.json.token;
  return { manage, call: (path: string, body?: object) => call(path, token, body), reader, base, headers };
}

it('pairs a native phone with workspace scope, denies mutations in read-only mode and closes on revoke', async () => {
  const { manage, call, reader } = await nativeSetup(false);
  try {
    const state = await call('/room?after=0');
    expect(state.json.control).toBe(false);
    expect(JSON.stringify(state.json)).not.toContain('private-config');
    expect(state.json.memberDetails).toMatchObject([{ id: 'claude', handle: expect.stringMatching(/^@/) }]);
    const ws = await call('/workspaces');
    expect(ws.status).toBe(200);
    expect(ws.json.workspaces).toHaveLength(1);
    expect(JSON.stringify(ws.json)).not.toContain('rootPath');
    const sess = await call('/sessions');
    expect(sess.status).toBe(200);
    expect(sess.json.sessions.length).toBeGreaterThanOrEqual(1);
    expect((await call('/send', { text: 'blocked', id: randomUUID() })).status).toBe(403);
    expect((await call('/stop', { turn: 'blocked' })).status).toBe(403);
    expect((await call('/sessions/new', { requestId: randomUUID() })).status).toBe(403);
    expect((await call('/api/config')).status).toBe(403);
    await manage('revoke');
    await expect(call('/room?after=0')).rejects.toThrow();
  } finally { await reader.cancel(); }
});

it('supports independent phone session switching, creation, history pagination, idempotent sends, and permission ceiling', async () => {
  const { call, base, headers, reader } = await nativeSetup(true);
  try {
    const initial = await call('/room?after=0');
    const initialSessionId = initial.json.sessionId;
    const wsId = initial.json.workspaceId;
    const epoch1 = initial.json.epoch;

    const sendBody = { text: '@claude mobile', id: randomUUID(), workspaceId: wsId, sessionId: initialSessionId, epoch: epoch1 };
    expect((await call('/send', sendBody)).status).toBe(200);
    // Duplicate send with same requestId is idempotent
    expect((await call('/send', sendBody)).status).toBe(200);
    await expect.poll(async () => (await call('/room?after=0')).json.messages.length).toBe(2);
    expect((await call('/room?after=1')).json.messages).toMatchObject([{ text: 'reply' }]);

    // History pagination with before=2 returns seq 1
    const older = await call('/room?before=2&limit=1');
    expect(older.status).toBe(200);
    expect(older.json.messages).toHaveLength(1);
    expect(older.json.messages[0].seq).toBe(1);

    // Desktop creating a new session does NOT break or hijack the phone's current session
    const pcNew = await fetch(base + '/api/sessions/new', { method: 'POST', headers, body: '{}' });
    expect(pcNew.ok).toBe(true);
    const afterPcSwitch = await call('/room?after=0');
    expect(afterPcSwitch.status).toBe(200);
    expect(afterPcSwitch.json.sessionId).toBe(initialSessionId);

    // Phone can list sessions and see both rooms, then create its own new session (idempotent)
    const listed = await call('/sessions');
    expect(listed.json.sessions.length).toBeGreaterThanOrEqual(2);
    const createReqId = randomUUID();
    const created1 = await call('/sessions/new', { workspaceId: wsId, requestId: createReqId });
    expect(created1.status).toBe(200);
    const created2 = await call('/sessions/new', { workspaceId: wsId, requestId: createReqId });
    expect(created2.status).toBe(200);
    expect(created2.json.sessionId).toBe(created1.json.sessionId);

    // Stale send targeting the old session/epoch must be rejected with 409
    expect((await call('/send', {
      text: 'stale target',
      id: randomUUID(),
      workspaceId: wsId,
      sessionId: initialSessionId,
      epoch: epoch1,
    })).status).toBe(409);

    // Phone can switch back to the original session cleanly
    const switched = await call('/sessions/switch', { workspaceId: wsId, sessionId: initialSessionId });
    expect(switched.status).toBe(200);
    expect(switched.json.sessionId).toBe(initialSessionId);

    // Unauthorized workspace ID is rejected with 403
    expect((await call('/sessions?workspaceId=unlisted-ws')).status).toBe(403);
    expect((await call('/sessions/switch', { workspaceId: 'unlisted-ws', sessionId: initialSessionId })).status).toBe(403);
  } finally { await reader.cancel(); }
});

it('signs dual-SAN certificates and supports BS3 dual-address pairing via embedded tailnet forwarder', async () => {
  const dualCert = certificates.phoneCertificate(['127.0.0.1', '100.88.2.9']);
  const parsedLeaf = new X509Certificate(dualCert.cert);
  expect(parsedLeaf.checkIP('127.0.0.1')).toBe('127.0.0.1');
  expect(parsedLeaf.checkIP('100.88.2.9')).toBe('100.88.2.9');

  // Create a local TCP forwarder simulating the Go tsnet sidecar forwarding to RoomPhone loopback
  let proxyServer: NetServer | undefined;
  let stopForwardCalls = 0;
  let tailnetState: TailnetStatus = { available: true, state: 'stopped' };
  const fakeTailnet: PhoneTailnetController = {
    getStatus: () => tailnetState,
    async start() {
      tailnetState = { available: true, state: 'running', ip: '100.88.2.9', account: 'dev@example.com' };
      return tailnetState;
    },
    async startForward(loopbackTarget: string) {
      const [host, portStr] = loopbackTarget.split(':');
      const targetPort = Number(portStr);
      proxyServer = createNetServer(client => {
        const upstream = createConnection({ host, port: targetPort });
        client.pipe(upstream);
        upstream.pipe(client);
        client.on('error', () => upstream.destroy());
        upstream.on('error', () => client.destroy());
      });
      await new Promise<void>(resolve => proxyServer!.listen(0, '127.0.0.1', resolve));
      const addr = proxyServer.address();
      const fwdPort = typeof addr === 'object' && addr ? addr.port : 0;
      return { address: `100.88.2.9:${fwdPort}`, port: fwdPort };
    },
    stopForward() {
      stopForwardCalls += 1;
      proxyServer?.close();
      proxyServer = undefined;
    },
    async logout() {
      tailnetState = { available: true, state: 'needs_login', loginUrl: 'https://login.tailscale.com/a/test' };
      return tailnetState;
    },
    stop() {
      this.stopForward();
      tailnetState = { available: true, state: 'stopped' };
    },
    dispose() {
      this.stop();
    },
  };

  const certSpy = vi.spyOn(certificates, 'phoneCertificate');
  vi.spyOn(phone, 'phoneHost').mockReturnValue('127.0.0.1');
  cwd = mkdtempSync(join(tmpdir(), 'brain-bs3-'));
  const config = structuredClone(DEFAULT_CONFIG);
  config.agents = [{ ...config.agents[0]!, enabled: true }];
  handle = await startWebServer({
    cwd, config, port: 0, desktopToken: 'desktop-only', phoneTailnet: fakeTailnet,
  });

  const base = handle.url;
  const view = randomUUID();
  const desktop = { 'X-Brainstormic-Desktop': 'desktop-only' };
  const stream = await fetch(base + '/api/events?view=' + view, { headers: desktop });
  const reader = stream.body!.getReader();
  const { state } = JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6));
  const headers = {
    ...desktop, origin: base, 'content-type': 'application/json', 'X-Brainstorm-View': view,
    'X-Brainstorm-Workspace': state.workspaceId, 'X-Brainstorm-Session': state.sessionId,
    'X-Brainstorm-Epoch': String(state.epoch),
  };
  const manage = (body: object) => fetch(base + '/api/phone/room', {
    method: 'POST', headers, body: JSON.stringify(body),
  });

  try {
    // Pairing with useTailnet before starting tailnet must fail cleanly with 409
    expect((await manage({ action: 'pair', ip: '127.0.0.1', useTailnet: true })).status).toBe(409);

    // Start embedded tailnet
    const started = await (await manage({ action: 'tailnet_start' })).json();
    expect(started.tailnet).toMatchObject({ available: true, state: 'running', ip: '100.88.2.9' });

    // Pair with both LAN + Tailnet -> emits BS3 payload
    const paired = await (await manage({ action: 'pair', ip: '127.0.0.1', useTailnet: true, control: false })).json();
    const parts = paired.payload.split('|');
    expect(parts).toHaveLength(5);
    const [proto, lanAddr, tailnetAddr, secret, pin] = parts;
    expect(proto).toBe('BS3');
    expect(lanAddr).toMatch(/^127\.0\.0\.1:\d+$/);
    expect(tailnetAddr).toMatch(/^100\.88\.2\.9:\d+$/);
    expect(paired.link.lanAddress).toBe(lanAddr);
    expect(paired.link.tailnetAddress).toBe(tailnetAddr);

    // Verify forwarded loopback proxy serves the exact pinned TLS cert
    const ca = certSpy.mock.results.at(-1)!.value.cert;
    expect(new X509Certificate(ca).fingerprint256.replaceAll(':', '').toLowerCase()).toBe(pin);
    const fwdPort = Number(tailnetAddr.split(':')[1]);
    const pairResp = await new Promise<{ status: number; json: any }>((resolve, reject) => {
      const req = request({
        host: '127.0.0.1', port: fwdPort, path: '/pair', method: 'POST', ca, agent: false,
        checkServerIdentity: (_h, certObj) =>
          certObj.subjectaltname?.includes('IP Address:100.88.2.9') ? undefined : new Error('missing SAN'),
        headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
      }, res => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', c => { raw += c; });
        res.on('end', () => resolve({ status: res.statusCode!, json: JSON.parse(raw) }));
      });
      req.on('error', reject);
      req.end('{}');
    });
    expect(pairResp.status).toBe(200);
    expect(pairResp.json.token).toMatch(/^[0-9a-f]{64}$/);

    // Revoking must stop the tailnet forwarder
    await manage({ action: 'revoke' });
    expect(stopForwardCalls).toBeGreaterThanOrEqual(1);

    // Logout transitions to needs_login
    const loggedOut = await (await manage({ action: 'tailnet_logout' })).json();
    expect(loggedOut.tailnet.state).toBe('needs_login');
  } finally {
    proxyServer?.close();
    await reader.cancel();
  }
});
