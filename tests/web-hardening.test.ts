import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, saveConfig } from '../src/core/config.js';
import { SessionStore } from '../src/core/store.js';
import { startWebServer, type WebServerHandle } from '../src/web/server.js';
import type {
  AdapterHealth,
  AdapterInvokeRequest,
  AdapterKind,
  AgentAdapter,
  AgentEvent,
  BrainstormConfig,
} from '../src/core/types.js';

const RAW_KEY = 'sk-TEST-secret-1234567890abcdef';
const REPLY = 'MOCK_REPLY';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class EchoAdapter implements AgentAdapter {
  readonly prompts: string[] = [];

  constructor(
    readonly kind: AdapterKind,
    private readonly reply: string,
  ) {}

  async checkAvailable(): Promise<AdapterHealth> {
    return { ok: true };
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    this.prompts.push(req.prompt);
    yield { type: 'text_delta', text: this.reply };
    yield { type: 'done', finalText: this.reply };
  }
}

/** Hangs until aborted, then settles `settleDelayMs` later — like a CLI whose process tree is being killed. */
class HangingAdapter implements AgentAdapter {
  started = false;
  settled = false;

  constructor(
    readonly kind: AdapterKind,
    private readonly settleDelayMs = 0,
  ) {}

  async checkAvailable(): Promise<AdapterHealth> {
    return { ok: true };
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    this.started = true;
    await new Promise<void>((resolve) => {
      req.signal.addEventListener('abort', () => setTimeout(resolve, this.settleDelayMs), { once: true });
    });
    this.settled = true;
    yield { type: 'text_delta', text: 'LATE_PARTIAL' };
    yield { type: 'done' };
  }
}

/** The text of the last user message in an assembled prompt, e.g. `@claude first`. */
function lastUserText(prompt: string): string {
  const userBlocks = prompt.split('\n### ').filter((block) => block.startsWith('You\n'));
  return userBlocks.at(-1)?.slice(4).split('\n')[0] ?? '';
}

/** Like a CLI that only exits about `lifetimeMs` after it was spawned, whether or not it was aborted. */
class SlowCliAdapter implements AgentAdapter {
  readonly started: string[] = [];
  active = 0;
  peak = 0;
  abortRequested = false;

  constructor(private readonly lifetimeMs: number) {}

  async checkAvailable(): Promise<AdapterHealth> {
    return { ok: true };
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    this.started.push(lastUserText(req.prompt));
    req.signal.addEventListener(
      'abort',
      () => {
        this.abortRequested = true;
      },
      { once: true },
    );
    this.active += 1;
    this.peak = Math.max(this.peak, this.active);
    try {
      await sleep(this.lifetimeMs);
      if (req.signal.aborted) return;
      yield { type: 'text_delta', text: 'SLOW_REPLY' };
      yield { type: 'done', finalText: 'SLOW_REPLY' };
    } finally {
      this.active -= 1;
    }
  }
}

/** A first turn that ignores the abort signal until `stop()` is called. */
class StubbornAdapter implements AgentAdapter {
  started = false;
  invocations = 0;
  private release: (() => void) | null = null;

  async checkAvailable(): Promise<AdapterHealth> {
    return { ok: true };
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    this.invocations += 1;
    if (this.invocations === 1) {
      this.started = true;
      await new Promise<void>((resolve) => {
        this.release = resolve;
      });
      if (req.signal.aborted) return;
    }
    yield { type: 'text_delta', text: 'STUBBORN_REPLY' };
    yield { type: 'done', finalText: 'STUBBORN_REPLY' };
  }

  stop(): void {
    this.release?.();
  }
}

/** Collects the server's SSE events in the background so a test can wait for a specific one. */
function openEventLog(port: number): { events: Array<Record<string, unknown>>; close: () => void } {
  const events: Array<Record<string, unknown>> = [];
  const abort = new AbortController();
  void (async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/events`, { signal: abort.signal });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let end = buffer.indexOf('\n\n');
      while (end !== -1) {
        const line = buffer.slice(0, end).split('\n').find((l) => l.startsWith('data:'));
        buffer = buffer.slice(end + 2);
        end = buffer.indexOf('\n\n');
        if (!line) continue;
        try {
          events.push(JSON.parse(line.slice(5)) as Record<string, unknown>);
        } catch {
          // keep-alive comment or partial frame
        }
      }
    }
  })().catch(() => undefined);
  return { events, close: () => abort.abort() };
}

function testConfig(): BrainstormConfig {
  const [claude, codex] = DEFAULT_CONFIG.agents;
  return {
    ...DEFAULT_CONFIG,
    fallbackTarget: 'first',
    agents: [
      { ...claude!, aliases: [...claude!.aliases] },
      { ...codex!, aliases: [...codex!.aliases] },
      {
        id: 'api',
        name: 'API 节点',
        adapter: 'openai-api',
        model: 'test-model',
        apiBaseUrl: 'http://127.0.0.1:9/v1',
        apiKey: RAW_KEY,
        aliases: ['@api'],
        role: 'api',
        enabled: true,
        reasoningEffort: 'auto',
      },
    ],
  };
}

function testAdapters(claude?: AgentAdapter): Map<AdapterKind, AgentAdapter> {
  return new Map<AdapterKind, AgentAdapter>([
    ['claude', claude ?? new EchoAdapter('claude', REPLY)],
    ['codex', new EchoAdapter('codex', REPLY)],
    ['openai-api', new EchoAdapter('openai-api', REPLY)],
  ]);
}

function rawRequest(
  port: number,
  path: string,
  method: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; text: string }> {
  return new Promise((resolveRequest, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () => resolveRequest({ status: res.statusCode ?? 0, text }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe('Web hardening: config boundary, request guard, room switching', () => {
  const handles: WebServerHandle[] = [];
  const tempDirs: string[] = [];

  const newDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'brainstormic-hardening-'));
    tempDirs.push(dir);
    return dir;
  };

  const open = async (
    cwd: string,
    config: BrainstormConfig,
    adapters: Map<AdapterKind, AgentAdapter>,
    extra: {
      configPath?: string;
      cliOverrides?: readonly (keyof BrainstormConfig)[];
      roomCloseTimeoutMs?: number;
    } = {},
  ): Promise<WebServerHandle> => {
    const handle = await startWebServer({
      config,
      cwd,
      port: 0,
      adapters,
      store: new SessionStore(cwd),
      newSession: true,
      ...extra,
    });
    handles.push(handle);
    return handle;
  };

  const json = (url: string, method: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const waitIdle = async (url: string) => {
    for (let i = 0; i < 300; i += 1) {
      const state = (await (await fetch(`${url}/api/state`)).json()) as { isBusy: boolean };
      if (!state.isBusy) return state;
      await sleep(10);
    }
    throw new Error('room never became idle');
  };

  afterEach(async () => {
    for (const handle of handles.splice(0)) await handle.close();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('rejects failed saves without retaining edits or granting extra permissions', async () => {
    const cwd = newDir();
    const config = { ...testConfig(), permissionMode: 'full' as const, allowEdit: true };
    const path = saveConfig(cwd, config);
    const { url } = await open(cwd, config, testAdapters(), { configPath: path });
    const role = config.agents[0]!.role;
    chmodSync(path, 0o444);
    try {
      const downgrade = await json(url + '/api/config', 'PATCH', { permissionMode: 'read-only', autoStartGoals: true });
      expect(downgrade.status).toBe(500);
      expect(await downgrade.text()).toContain('重启');
      expect(config.permissionMode).toBe('read-only');
      expect(config.autoStartGoals).toBeFalsy();
      expect((await json(url + '/api/config', 'PATCH', { permissionMode: 'full' })).status).toBe(500);
      expect(config.permissionMode).toBe('read-only');
      expect((await json(url + '/api/agents/claude', 'PATCH', { role: 'unsaved' })).status).toBe(500);
      expect(config.agents[0]!.role).toBe(role);
      expect(JSON.parse(readFileSync(path, 'utf8')).permissionMode).toBe('full');
    } finally {
      chmodSync(path, 0o600);
    }
    expect((await json(url + '/api/config', 'PATCH', { permissionMode: 'read-only' })).status).toBe(200);
    expect(JSON.parse(readFileSync(path, 'utf8')).permissionMode).toBe('read-only');
  });

  it('only returns a compact navigation receipt when an SSE view opted in', async () => {
    const { url } = await open(newDir(), testConfig(), testAdapters());
    const headers = { 'X-Brainstorm-View': 'compact', 'X-Brainstorm-Navigation': 'sse' };
    const create = async () => (await json(url + '/api/sessions/new', 'POST', {}, headers)).json();
    const initial = await create();
    expect(initial.state.messages).toEqual([]);
    const controller = new AbortController();
    const stream = await fetch(url + '/api/events?view=compact', { signal: controller.signal });
    try {
      const receipt = await create();
      expect(receipt.sessionId).toBeTruthy();
      expect(receipt.state).toBeUndefined();
      expect(JSON.stringify(receipt).length).toBeLessThan(256);
      const reader = stream.body!.getReader();
      let data = '';
      while (!data.includes(receipt.sessionId)) {
        const chunk = await reader.read();
        if (chunk.done) break;
        data += new TextDecoder().decode(chunk.value);
      }
      expect(data).toContain(receipt.sessionId);
      expect(data).toContain('state_sync');
    } finally {
      controller.abort();
    }
  });

  it('requires one-time login on remote bindings, including SSE, and rejects replay', async () => {
    const handle = await startWebServer({ config:testConfig(), adapters:testAdapters(), cwd:newDir(), host:'0.0.0.0', port:0 });
    handles.push(handle);
    const base = 'http://127.0.0.1:' + handle.port;
    expect(await (await fetch(base)).text()).toContain('一次性登录码');
    for (const path of ['/api/state', '/api/events', '/api/events?compact=1']) {
      expect((await fetch(base + path)).status).toBe(401);
    }
    expect((await json(base + '/api/message','POST',{text:'test'})).status).toBe(401);
    const code = handle.issueLoginCode!();
    const login = () => json(base+'/api/login','POST',{code});
    const results = await Promise.all([login(),login()]);
    expect(results.map(r=>r.status).sort()).toEqual([200,401]);
    const cookie = results.find(r=>r.ok)!.headers.get('set-cookie')!;
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    const headers = {cookie:cookie.split(';')[0]!};
    expect((await fetch(base+'/api/state',{headers})).status).toBe(200);
    expect((await json(base+'/api/message','POST',{text:'test'},{...headers,Origin:'https://foreign.example'})).status).toBe(403);
  });

  it('keeps an unsaved room open after failed deletion, rejects malformed requests and honors ETags', async () => {
    const {url} = await open(newDir(),testConfig(),testAdapters());
    const {sessionId} = await (await fetch(url+'/api/state')).json();
    expect((await json(url+'/api/sessions/'+sessionId,'DELETE')).status).toBe(404);
    expect((await json(url+'/api/roundtable','POST',{topic:'topic',crossRounds:1.5})).status).toBe(400);
    for (const [body, status] of [['{',400],['[]',400],['x'.repeat(1048577),413]] as const) {
      const res = await fetch(url+'/api/message',{method:'POST',body,headers:{'Content-Type':'application/json'}});
      expect(res.status).toBe(status);
    }
    expect((await json(url+'/api/message','POST',{text:'@claude test'})).status).toBe(202);
    await waitIdle(url);
    const etag = (await fetch(url)).headers.get('etag')!;
    expect(etag).toBeTruthy();
    expect((await fetch(url,{headers:{'If-None-Match':etag}})).status).toBe(304);
  });

  it('keeps the current room usable when a session disappears during loading', async () => {
    const cwd = newDir();
    const store = new SessionStore(cwd);
    store.createSession({id:'target',createdAt:1,updatedAt:1,cwd});
    const handle = await startWebServer({cwd,store,config:testConfig(),adapters:testAdapters(),newSession:true,port:0});
    handles.push(handle);
    const load = store.loadSession.bind(store);
    store.loadSession = id => {
      const data = load(id);
      if (id === 'target' && data) store.deleteSession(id);
      return data;
    };
    expect((await json(handle.url+'/api/sessions/target/load','POST')).status).toBe(404);
    expect((await json(handle.url+'/api/message','POST',{text:'@claude welcome'})).status).toBe(202);
    await waitIdle(handle.url);
  });

  it('PATCH /api/config never echoes raw API keys', async () => {
    const { url } = await open(newDir(), testConfig(), testAdapters());

    const res = await json(`${url}/api/config`, 'PATCH', {});
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(RAW_KEY);
    expect(text).toContain('••••');
  });

  it('PATCH /api/config persists config-file settings to disk', async () => {
    const cwd = newDir();
    const configPath = join(cwd, 'brainstormic.config.json');
    saveConfig(cwd, testConfig(), configPath);
    const disk = () => JSON.parse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
    const { url } = await open(cwd, testConfig(), testAdapters(), { configPath });

    expect((await json(`${url}/api/config`, 'PATCH', { maxAutoHops: 3, fallbackTarget: 'all' })).status).toBe(200);
    expect(disk()).toMatchObject({ maxAutoHops: 3, fallbackTarget: 'all' });

    expect((await json(`${url}/api/config`, 'PATCH', { permissionMode: 'edit' })).status).toBe(200);
    expect(disk()).toMatchObject({ permissionMode: 'edit', allowEdit: true });

    // The pinned brief belongs to the session journal, not to the config file
    expect((await json(`${url}/api/config`, 'PATCH', { pinnedBrief: '只属于当前会话的背景' })).status).toBe(200);
    expect(JSON.stringify(disk())).not.toContain('只属于当前会话的背景');
  });

  it('PATCH /api/config rejects a busy room before touching any setting', async () => {
    const claude = new HangingAdapter('claude');
    const { url } = await open(newDir(), testConfig(), testAdapters(claude));

    expect((await json(`${url}/api/message`, 'POST', { text: '@claude 慢任务' })).status).toBe(202);
    for (let i = 0; i < 300 && !claude.started; i += 1) await sleep(10);
    expect(claude.started).toBe(true);

    const res = await json(`${url}/api/config`, 'PATCH', { fallbackTarget: 'all', permissionMode: 'full' });
    expect(res.status).toBe(409);

    const state = (await (await fetch(`${url}/api/state`)).json()) as { config: { fallbackTarget: string; permissionMode: string } };
    expect(state.config.fallbackTarget).toBe('first');
    expect(state.config.permissionMode).toBe('read-only');

    await fetch(`${url}/api/stop`, { method: 'POST' });
    await waitIdle(url);
  });

  it('one-shot CLI overrides are not written back to the config file by unrelated UI actions', async () => {
    const cwd = newDir();
    const configPath = join(cwd, 'brainstormic.config.json');
    saveConfig(cwd, testConfig(), configPath);
    // What `brainstormic web --permission full --hops 9 --fallback all` leaves in memory
    const runtime: BrainstormConfig = {
      ...testConfig(),
      permissionMode: 'full',
      allowEdit: true,
      maxAutoHops: 9,
      fallbackTarget: 'all',
    };
    const disk = () => JSON.parse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
    const { url } = await open(cwd, runtime, testAdapters(), {
      configPath,
      cliOverrides: ['permissionMode', 'allowEdit', 'maxAutoHops', 'fallbackTarget'],
    });

    await fetch(`${url}/api/agents/codex/toggle`, { method: 'POST' });
    await fetch(`${url}/api/agents/codex/toggle`, { method: 'POST' });
    expect(disk()).toMatchObject({ permissionMode: 'read-only', allowEdit: false, maxAutoHops: 6, fallbackTarget: 'first' });

    // Once the user picks the setting in the UI, that explicit choice is what gets persisted
    expect((await json(`${url}/api/config`, 'PATCH', { permissionMode: 'edit' })).status).toBe(200);
    expect(disk()).toMatchObject({
      permissionMode: 'edit',
      allowEdit: true,
      maxAutoHops: 6,
      fallbackTarget: 'first',
    });
  });

  it('`brainstormic web --permission full` keeps the one-shot override out of the config file', async () => {
    const cwd = newDir();
    const configPath = join(cwd, 'brainstormic.config.json');
    saveConfig(cwd, testConfig(), configPath);
    const port = 39000 + Math.floor(Math.random() * 2000);

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'src/cli/index.ts', 'web', '--cwd', cwd, '--port', String(port), '--permission', 'full', '--new'],
      { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const exited = new Promise<void>((resolveExited) => {
      child.once('exit', () => resolveExited());
      child.once('error', () => resolveExited());
    });

    try {
      const url = `http://127.0.0.1:${port}`;
      let up = false;
      for (let i = 0; i < 300 && !up; i += 1) {
        try {
          up = (await fetch(`${url}/api/state`)).ok;
        } catch {
          // not listening yet
        }
        if (!up) await sleep(50);
      }
      if (!up) throw new Error(`CLI server did not start:\n${output.slice(0, 800)}`);

      const state = (await (await fetch(`${url}/api/state`)).json()) as { config: { permissionMode: string } };
      expect(state.config.permissionMode).toBe('full');

      await fetch(`${url}/api/agents/codex/toggle`, { method: 'POST' });
      await fetch(`${url}/api/agents/codex/toggle`, { method: 'POST' });
      expect(JSON.parse(readFileSync(configPath, 'utf-8')).permissionMode).toBe('read-only');
    } finally {
      child.kill();
      await exited;
    }
  }, 30_000);

  it('rejects cross-site state-changing requests', async () => {
    const claude = new EchoAdapter('claude', REPLY);
    const { url } = await open(newDir(), testConfig(), testAdapters(claude));

    const res = await json(`${url}/api/message`, 'POST', { text: '@claude 来自别的网站' }, { Origin: 'https://evil.example' });
    expect(res.status).toBe(403);
    expect(claude.prompts).toHaveLength(0);
  });

  it('rejects API requests whose Host is a foreign hostname (DNS rebinding)', async () => {
    const claude = new EchoAdapter('claude', REPLY);
    const handle = await open(newDir(), testConfig(), testAdapters(claude));

    // The attacker's page is same-origin with itself: Origin and Host agree, but the host is not local
    const rebound = await rawRequest(
      handle.port,
      '/api/message',
      'POST',
      { Host: 'evil.example', Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      JSON.stringify({ text: '@claude 重绑定' }),
    );
    expect(rebound.status).toBe(403);
    expect(claude.prompts).toHaveLength(0);

    const read = await rawRequest(handle.port, '/api/state', 'GET', { Host: 'evil.example' });
    expect(read.status).toBe(403);

    expect((await rawRequest(handle.port, '/api/state', 'GET', { Host: `127.0.0.1:${handle.port}` })).status).toBe(200);
    expect((await rawRequest(handle.port, '/api/state', 'GET', { Host: `localhost:${handle.port}` })).status).toBe(200);
  });

  it('rejects non-JSON request bodies (cross-site "simple request" smuggling)', async () => {
    const claude = new EchoAdapter('claude', REPLY);
    const { url } = await open(newDir(), testConfig(), testAdapters(claude));

    for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
      const res = await fetch(`${url}/api/message`, {
        method: 'POST',
        headers: { 'Content-Type': contentType },
        body: JSON.stringify({ text: '@claude 走私请求' }),
      });
      expect(res.status).toBe(415);
    }
    expect(claude.prompts).toHaveLength(0);
  });

  it('accepts same-origin JSON requests exactly as the bundled UI sends them', async () => {
    const { url } = await open(newDir(), testConfig(), testAdapters());

    const res = await json(`${url}/api/message`, 'POST', { text: '@claude 正常请求' }, {
      Origin: new URL(url).origin,
      'Sec-Fetch-Site': 'same-origin',
    });
    expect(res.status).toBe(202);

    const state = (await waitIdle(url)) as { messages: Array<{ content: string }> };
    expect(state.messages.some((m) => m.content === REPLY)).toBe(true);
  });

  it('keeps accepting bodyless requests from non-browser clients', async () => {
    const { url } = await open(newDir(), testConfig(), testAdapters());

    expect((await fetch(`${url}/api/stop`, { method: 'POST' })).status).toBe(200);
    expect((await fetch(`${url}/api/sessions/new`, { method: 'POST' })).status).toBe(200);
  });

  it('rejects session ids that try to escape the sessions directory', async () => {
    const cwd = newDir();
    const { url } = await open(cwd, testConfig(), testAdapters());
    const outside = join(cwd, '.brainstormic', 'outside.jsonl');
    mkdirSync(join(cwd, '.brainstormic'), { recursive: true });
    writeFileSync(
      outside,
      `${JSON.stringify({ type: 'meta', meta: { id: 'outside', createdAt: 1, updatedAt: 1, cwd } })}\n`,
    );
    const store = new SessionStore(cwd);

    // `..%2Foutside` decodes to `../outside`, i.e. the journal that lives next to `sessions/`
    expect((await fetch(`${url}/api/sessions/..%2Foutside/load`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${url}/api/sessions/..%2Foutside`, { method: 'DELETE' })).status).toBe(404);
    expect(existsSync(outside)).toBe(true);

    expect(store.loadSession('../outside')).toBeNull();
    expect(store.deleteSession('../outside')).toBe(false);
    expect(store.renameSession('../outside', 'x')).toBeNull();
    expect(existsSync(outside)).toBe(true);
  });

  it('room-action endpoints no longer apply a stray pinnedBrief after the wave', async () => {
    const claude = new EchoAdapter('claude', REPLY);
    const { url } = await open(newDir(), testConfig(), testAdapters(claude));

    await json(`${url}/api/message`, 'POST', { text: '@claude 你好', pinnedBrief: 'STRAY_BRIEF' });
    await waitIdle(url);
    await json(`${url}/api/roundtable`, 'POST', { topic: '议题', pinnedBrief: 'STRAY_BRIEF' });
    await waitIdle(url);

    const state = (await (await fetch(`${url}/api/state`)).json()) as { pinnedBrief: string };
    expect(state.pinnedBrief).toBe('');
    expect(claude.prompts.some((p) => p.includes('STRAY_BRIEF'))).toBe(false);
  });

  it('switching leaves a running wave live and restores the same turn', async () => {
    const claude = new HangingAdapter('claude', 80);
    const { url } = await open(newDir(), testConfig(), testAdapters(claude));

    await json(`${url}/api/message`, 'POST', { text: '@claude 慢任务' });
    for (let i = 0; i < 300 && !claude.started; i += 1) await sleep(10);

    const before = await (await fetch(url + '/api/state')).json();
    const res = await fetch(`${url}/api/sessions/new`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(claude.settled).toBe(false);
    expect(await res.json()).toMatchObject({ state: { isBusy: false, sessions: [
      expect.objectContaining({ id: before.sessionId, activity: 'running' }),
    ] } });
    const restored = await json(url + '/api/sessions/' + before.sessionId + '/load', 'POST');
    expect((await restored.json()).state.activeTurns[0].turnId).toBe(before.activeTurns[0].turnId);
    await json(url + '/api/stop', 'POST', {});
    await waitIdle(url);
    expect(claude.settled).toBe(true);
  });

  it('deleting the busy current session leaves no ghost journal behind', async () => {
    const cwd = newDir();
    const claude = new HangingAdapter('claude', 80);
    const { url } = await open(cwd, testConfig(), testAdapters(claude));
    const { sessionId } = (await (await fetch(`${url}/api/state`)).json()) as { sessionId: string };
    const journal = join(cwd, '.brainstormic', 'sessions', `${sessionId}.jsonl`);

    await json(`${url}/api/message`, 'POST', { text: '@claude 慢任务' });
    for (let i = 0; i < 300 && !claude.started; i += 1) await sleep(10);
    expect(existsSync(journal)).toBe(true);

    expect((await fetch(`${url}/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' })).status).toBe(200);

    // The aborted turn settles after the delete: it must not recreate the removed journal
    await sleep(300);
    expect(claude.settled).toBe(true);
    expect(existsSync(journal)).toBe(false);
  });

  // ── Room lifecycle (review findings P0-1 / P0-2 / P1-1) ───────────────────

  const currentSession = async (url: string) =>
    ((await (await fetch(`${url}/api/state`)).json()) as { sessionId: string }).sessionId;

  it('deduplicates admission and refuses a whole batch when one inbox is full', async () => {
    const { url } = await open(newDir(), testConfig(), testAdapters(new SlowCliAdapter(500)));
    const post = (text: string, clientRequestId: string) => json(url + '/api/message', 'POST', { text, clientRequestId });
    await post('@claude first', 'first');
    const note = await post('@claude note', 'note');
    expect(await note.json()).toMatchObject({ mode:'auto', inboxTargets:['claude'] });
    expect((await post('@claude note','note')).status).toBe(202);
    expect((await post('@claude changed','note')).status).toBe(409);
    for (let i=1;i<8;i++) expect((await post('@claude note', String(i))).status).toBe(202);
    expect((await post('@claude @codex OVERFLOW','last')).status).toBe(409);
    expect(await (await fetch(url+'/api/state')).text()).not.toContain('OVERFLOW');
    await json(url+'/api/stop','POST',{});
  });

  it('switching rooms with a steer pending never lets two write-mode turns overlap in serial mode', async () => {
    const claude = new SlowCliAdapter(180);
    const config: BrainstormConfig = {
      ...testConfig(),
      permissionMode: 'full',
      allowEdit: true,
      workspaceConcurrency: 'serial',
    };
    const { url } = await open(newDir(), config, testAdapters(claude));
    const post = (path: string, body?: unknown) => json(`${url}/api/${path}`, 'POST', body);

    await post('message', { text: '@claude first' });
    await post('message', { text: '@claude steer', mode: 'steer' }); // aborts "first", then waits for it to settle
    const first = await currentSession(url);
    await post('sessions/new');
    await post('message', { text: '@claude second' });
    await waitIdle(url);

    await post('sessions/' + first + '/load');
    await waitIdle(url);
    expect(claude.started.sort()).toEqual(['@claude first', '@claude second', '@claude steer']);
    expect(claude.peak).toBe(1);
  });

  it('stops a waiting writer in serial mode without interrupting the other session or starting it later', async () => {
    const claude = new StubbornAdapter();
    const config: BrainstormConfig = {
      ...testConfig(),
      permissionMode: 'full',
      allowEdit: true,
      workspaceConcurrency: 'serial',
    };
    const { url } = await open(newDir(), config, testAdapters(claude));
    const first = await currentSession(url);
    await json(url + '/api/message', 'POST', { text: '@claude first' });
    await json(url + '/api/sessions/new', 'POST');
    const waiting = await currentSession(url);
    await json(url + '/api/message', 'POST', { text: '@claude second' });
    expect(await (await fetch(url + '/api/state')).json()).toMatchObject({
      isBusy: true, waitingForWorkspace: true, activeTurns: [],
    });
    expect(await (await json(url + '/api/stop', 'POST', {})).json()).toMatchObject({ aborted: true });
    await waitIdle(url);
    const snapshot = await (await fetch(url + '/api/state')).json();
    expect(snapshot.sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first, activity: 'running' }),
      expect.objectContaining({ id: waiting, activity: 'canceled' }),
    ]));
    claude.stop();
    await json(url + '/api/sessions/' + first + '/load', 'POST');
    await waitIdle(url);
    expect(claude.invocations).toBe(1);
  });

  it('allows two rooms in shared mode to execute writable turns concurrently without waitingForWorkspace', async () => {
    const claude = new SlowCliAdapter(260);
    const config: BrainstormConfig = {
      ...testConfig(),
      permissionMode: 'full',
      allowEdit: true,
      workspaceConcurrency: 'shared',
    };
    const { url } = await open(newDir(), config, testAdapters(claude));
    const first = await currentSession(url);
    await json(url + '/api/message', 'POST', { text: '@claude first' });
    await json(url + '/api/sessions/new', 'POST');
    const second = await currentSession(url);
    await json(url + '/api/message', 'POST', { text: '@claude second' });

    const snapSecond = await (await fetch(url + '/api/state')).json();
    expect(snapSecond).toMatchObject({
      sessionId: second,
      isBusy: true,
      waitingForWorkspace: false,
    });
    await waitIdle(url);
    await json(url + '/api/sessions/' + first + '/load', 'POST');
    await waitIdle(url);
    expect(claude.started.sort()).toEqual(['@claude first', '@claude second']);
    expect(claude.peak).toBe(2);
  });

  it('deletes a live background session without redirecting the foreground or recreating the journal', async () => {
    const cwd = newDir();
    const claude = new HangingAdapter('claude', 40);
    const { url } = await open(cwd, testConfig(), testAdapters(claude));
    const background = await currentSession(url);
    await json(url + '/api/message', 'POST', { text: '@claude background' });
    await json(url + '/api/sessions/new', 'POST');
    const foreground = await currentSession(url);
    expect((await fetch(url + '/api/sessions/' + background, { method: 'DELETE' })).status).toBe(200);
    expect(claude.settled).toBe(true);
    expect(await currentSession(url)).toBe(foreground);
    expect(new SessionStore(cwd).loadSession(background)).toBeNull();
  });

  it('rejects stale sends and controls while two read-only sessions run independently', async () => {
    const claude = new SlowCliAdapter(450);
    const cwd = newDir();
    const { url } = await open(cwd, testConfig(), testAdapters(claude));
    const first = await currentSession(url);
    await json(url + '/api/message', 'POST', { text: '@claude first' });
    await json(url + '/api/sessions/new', 'POST');
    const second = await currentSession(url);
    const stale = { 'X-Brainstorm-Session': first };
    for (const path of ['message', 'stop', 'vote', 'continue', 'summarize', 'roundtable']) {
      const res = await json(url + '/api/' + path, 'POST', { text: '@claude stale' }, stale);
      expect(res.status, path).toBe(409);
    }
    expect((await json(url + '/api/config', 'PATCH', { permissionMode: 'full' })).status).toBe(409);
    await json(url + '/api/message', 'POST', { text: '@claude second' });
    expect(claude.peak).toBe(2);
    await json(url + '/api/stop', 'POST', {});
    await waitIdle(url);
    await json(url + '/api/sessions/' + first + '/load', 'POST');
    await waitIdle(url);
    const store = new SessionStore(cwd);
    expect(store.loadSession(first)?.messages.map(m => m.content)).toEqual(['@claude first', 'SLOW_REPLY']);
    expect(store.loadSession(second)?.turns?.at(-1)?.status).toBe('canceled');
  });

  it('forking a running session takes a prefix without cloning its live turn', async () => {
    const claude = new StubbornAdapter();
    const cwd = newDir();
    const { url } = await open(cwd, testConfig(), testAdapters(claude));
    const first = await currentSession(url);
    await json(url + '/api/message', 'POST', { text: '@claude original' });
    const fork = await json(url + '/api/sessions/' + first + '/fork', 'POST', { upToSeq: 1 });
    const { forkedSessionId, state } = await fork.json();
    expect(state).toMatchObject({ isBusy: false, activeTurns: [], sessionId: forkedSessionId });
    expect(new SessionStore(cwd).loadSession(forkedSessionId)?.turns ?? []).toEqual([]);
    claude.stop();
    await json(url + '/api/sessions/' + first + '/load', 'POST');
    await waitIdle(url);
    const store = new SessionStore(cwd);
    expect(store.loadSession(first)?.messages.at(-1)?.content).toBe('STUBBORN_REPLY');
    expect(store.loadSession(forkedSessionId)?.messages).toHaveLength(1);
  });

  it('a queued steer cancelled by deletion is reported back with its text', async () => {
    const claude = new StubbornAdapter();
    const handle = await open(newDir(), testConfig(), testAdapters(claude), { roomCloseTimeoutMs: 60 });
    const log = openEventLog(handle.port);
    try {
      await json(`${handle.url}/api/message`, 'POST', { text: '@claude first' });
      for (let i = 0; i < 300 && !claude.started; i += 1) await sleep(5);
      // Accepted while the room is active: the steer queues up behind the running turn
      const steerText = '@claude 请记住这条纠偏';
      expect((await json(`${handle.url}/api/message`, 'POST', { text: steerText, steer: true })).status).toBe(202);

      // Deletion gives up because the running turn refuses to stop…
      expect((await fetch(`${handle.url}/api/sessions/${await currentSession(handle.url)}`, { method: 'DELETE' })).status).toBe(409);
      // …so the queued steer must be cancelled for good, not revived once the turn ends
      claude.stop();
      await waitIdle(handle.url);

      for (let i = 0; i < 300 && !log.events.some((ev) => ev.type === 'notice' && String(ev.text).includes(steerText)); i += 1) {
        await sleep(10);
      }
      const notice = log.events.find((ev) => ev.type === 'notice' && String(ev.text).includes(steerText));
      expect(notice?.level).toBe('error');
      expect(String(notice?.text)).toMatch(/重新发送/);
      expect(claude.invocations).toBe(1);
    } finally {
      log.close();
    }
  });

  it('reloading the busy current session keeps message sequence numbers unique', async () => {
    const cwd = newDir();
    const claude = new SlowCliAdapter(180);
    const { url } = await open(cwd, testConfig(), testAdapters(claude));
    const post = (path: string, body?: unknown) => json(`${url}/api/${path}`, 'POST', body);
    const sessionId = await currentSession(url);

    await post('message', { text: '@claude reload' });
    // Reload must reuse the live room, including its next sequence number.
    expect((await post(`sessions/${sessionId}/load`)).status).toBe(200);
    await post('message', { text: '@claude after' });
    await waitIdle(url);

    const onDisk = new SessionStore(cwd).loadSession(sessionId)?.messages.map((m) => m.seq) ?? [];
    const inMemory = ((await (await fetch(`${url}/api/state`)).json()) as { messages: Array<{ seq: number }> })
      .messages.map((m) => m.seq);
    expect(onDisk.length).toBeGreaterThanOrEqual(4);
    expect(new Set(onDisk).size).toBe(onDisk.length);
    expect([...onDisk].sort((a, b) => a - b)).toEqual(onDisk);
    expect(inMemory).toEqual(onDisk);
  });

  it('a stubborn background turn prevents its deletion without blocking navigation', async () => {
    const claude = new StubbornAdapter();
    const { url } = await open(newDir(), testConfig(), testAdapters(claude), { roomCloseTimeoutMs: 60 });
    const before = await currentSession(url);

    await json(`${url}/api/message`, 'POST', { text: '@claude 卡住' });
    for (let i = 0; i < 300 && !claude.started; i += 1) await sleep(5);

    expect((await json(url + '/api/sessions/new', 'POST')).status).toBe(200);
    const after = await currentSession(url);
    const res = await fetch(url + '/api/sessions/' + before, { method: 'DELETE' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/未能停止|未停止/);
    expect(await currentSession(url)).toBe(after);
    claude.stop();
    expect((await json(url + '/api/sessions/' + before + '/load', 'POST')).status).toBe(200);
    await waitIdle(url);
  });

  it('consecutive session switches each land on a consistent state', async () => {
    const cwd = newDir();
    const claude = new SlowCliAdapter(120);
    const { url } = await open(cwd, testConfig(), testAdapters(claude));
    const first = await currentSession(url);
    await json(`${url}/api/message`, 'POST', { text: '@claude s1' });

    // Three switches fired while the room is busy; each response must reflect its own selection
    const select = async (path: string) => {
      const res = await fetch(url + path, { method: 'POST', headers: { 'X-Brainstorm-View': 'switches' } });
      expect(res.status).toBe(200);
      return ((await res.json()) as { state: { sessionId: string; epoch: number } }).state;
    };
    const results = await Promise.all([
      select('/api/sessions/new'),
      select('/api/sessions/' + first + '/load'),
      select('/api/sessions/new'),
    ]);
    await waitIdle(url);
    expect(results[1]!.sessionId).toBe(first);
    expect(new Set(results.map(r => r.sessionId)).size).toBe(3);
    // HTTP completion order can differ from the serialized navigation order.
    const ordered = results.sort((a, b) => a.epoch - b.epoch);
    expect(ordered.map(r => r.epoch)).toEqual([1, 2, 3]);
    expect(await currentSession(url)).toBe(ordered.at(-1)!.sessionId);
    const store = new SessionStore(cwd);
    for (const summary of store.listSessions()) {
      const seqs = store.loadSession(summary.id)?.messages.map((m) => m.seq) ?? [];
      expect(new Set(seqs).size).toBe(seqs.length);
    }
  });

  it('back-to-back switches (new, then reload) never rebuild a room from a stale journal snapshot', async () => {
    const cwd = newDir();
    const claude = new SlowCliAdapter(180);
    const { url } = await open(cwd, testConfig(), testAdapters(claude));
    const first = await currentSession(url);

    await json(`${url}/api/message`, 'POST', { text: '@claude s1' });
    await json(`${url}/api/message`, 'POST', { text: '@claude steer', mode: 'steer' }); // queued behind the running turn
    // Both fired while the room is busy and a steer is pending
    const switching = fetch(`${url}/api/sessions/new`, { method: 'POST' });
    const reloading = json(`${url}/api/sessions/${first}/load`, 'POST');
    expect((await switching).status).toBe(200);
    expect((await reloading).status).toBe(200);

    await json(`${url}/api/message`, 'POST', { text: '@claude after' });
    await waitIdle(url);

    const seqs = new SessionStore(cwd).loadSession(first)?.messages.map((m) => m.seq) ?? [];
    expect(seqs.length).toBeGreaterThanOrEqual(4); // s1, canceled trace, after, reply
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(claude.started).toContain('@claude steer');
    expect(claude.peak).toBe(1);
  });

  it('shutting the server down does not let a queued steer start a wave afterwards', async () => {
    const claude = new SlowCliAdapter(120);
    const handle = await open(newDir(), testConfig(), testAdapters(claude));
    await json(`${handle.url}/api/message`, 'POST', { text: '@claude first' });
    await json(`${handle.url}/api/message`, 'POST', { text: '@claude steer', mode: 'steer' }); // queued behind "first"
    for (let i = 0; i < 300 && !claude.abortRequested; i += 1) await sleep(5);

    await handle.close(); // server shutdown while the steer is still queued
    handles.splice(handles.indexOf(handle), 1);
    await sleep(250); // long enough for a wrongly queued steer to have started

    expect(claude.started).toEqual(['@claude first']);
  });

  it('slow request bodies on roundtable/vote/summarize/continue never return a false 202 when room becomes busy or closing', async () => {
    const claude = new SlowCliAdapter(120);
    const { port, url } = await open(newDir(), testConfig(), testAdapters(claude));

    const sendChunkedWhileRacing = (path: string, bodyJson: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const idx = Math.floor(bodyJson.length / 2);
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            path,
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(Buffer.from(c)));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf-8') }));
          },
        );
        req.on('error', reject);
        req.write(bodyJson.slice(0, idx));
        setTimeout(() => {
          void json(`${url}/api/message`, 'POST', { text: '@claude 抢占房间' }).then(() => {
            req.end(bodyJson.slice(idx));
          });
        }, 20);
      });

    for (const [path, payload] of [
      ['/api/roundtable', JSON.stringify({ topic: 'TOCTOU_RT' })],
      ['/api/vote', JSON.stringify({ question: 'TOCTOU_VOTE', options: ['A', 'B'] })],
      ['/api/summarize', JSON.stringify({})],
      ['/api/continue', JSON.stringify({})],
    ] as const) {
      await waitIdle(url);
      const res = await sendChunkedWhileRacing(path, payload);
      expect(res.status, path).toBe(409);
      await waitIdle(url);
    }

    expect(claude.started.every((s) => s === '@claude 抢占房间')).toBe(true);
  });
});
