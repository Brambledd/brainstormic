import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDefaultAdapters, EFFORT_OPTIONS_BY_ADAPTER, PROVIDER_TEMPLATES, runDoctor } from '../adapters/registry.js';
import { loadConfig, sanitizeAgentForClient, saveConfig } from '../core/config.js';
import { TEAM_PRESETS } from '../core/presets.js';
import { BrainstormRoom, TaskNotAcceptedError } from '../core/room.js';
import { SessionStore, createTokenSummary } from '../core/store.js';
import type {
  AdapterKind,
  AgentAdapter,
  AgentConfig,
  BrainstormConfig,
  FallbackTargetPolicy,
  PermissionMode,
  ReasoningEffort,
  RoomEvent,
  SessionRecord,
} from '../core/types.js';

export interface WebServerOptions {
  readonly config: BrainstormConfig;
  readonly cwd: string;
  readonly configPath?: string;
  readonly host?: string;
  readonly port?: number;
  readonly adapters?: ReadonlyMap<AdapterKind, AgentAdapter>;
  readonly store?: SessionStore;
  readonly existingSession?: SessionRecord;
  readonly newSession?: boolean;
  /**
   * Config keys that one-shot CLI flags overrode in memory (`--permission`,
   * `--fallback`, `--hops`). They apply for this run only and are kept out of the
   * config file until the user picks that same setting in the Web UI.
   */
  readonly cliOverrides?: readonly (keyof BrainstormConfig)[];
  /**
   * How long a room switch (new / load / delete session) waits for the outgoing room's
   * turn and steer queue to drain before it fails. Default 5000 ms.
   */
  readonly roomCloseTimeoutMs?: number;
}

export interface WebServerHandle {
  readonly server: Server;
  readonly url: string;
  readonly issueLoginCode?: () => string;
  readonly port: number;
  readonly host: string;
  close(): Promise<void>;
}

type WireEvent =
  | RoomEvent
  | { readonly type: 'state_sync'; readonly state: ReturnType<WebController['getSnapshot']> };

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function resolvePublicDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, 'public'),
    // When running compiled dist/web/server.js, also locate src/web/public if assets weren't copied
    resolve(here, '..', '..', 'src', 'web', 'public'),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.html'))) return dir;
  }
  return candidates[0]!;
}

/**
 * Map a URL pathname onto a file inside `publicDir`. Returns `null` when the path
 * escapes the directory or does not resolve to a regular file, so neither a sibling
 * whose name merely starts with `public` nor a directory can reach `readFileSync`.
 */
export function resolveStaticFile(publicDir: string, pathname: string): string | null {
  const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const safePath = resolve(publicDir, relPath);
  if (safePath !== publicDir && !safePath.startsWith(publicDir + sep)) return null;
  try {
    return statSync(safePath).isFile() ? safePath : null;
  } catch {
    return null;
  }
}

/** A request the server refuses before running any handler; carries the HTTP status to answer with. */
class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  // Browsers can submit `text/plain` and form bodies cross-site without a CORS preflight,
  // so a request that declares any non-JSON content type is refused outright.
  const contentType = req.headers['content-type'];
  if (contentType && !/^application\/json\s*(?:;|$)/i.test(contentType.trim())) {
    throw new RequestError(415, '请求体必须是 application/json');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const MAX_BYTES = 1_048_576; // 1 MB
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > MAX_BYTES) {
      throw new RequestError(413, 'Request payload too large');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf-8').trim();
  if (!text) return {};
  let body;
  try { body = JSON.parse(text); } catch { throw new RequestError(400, 'JSON 格式错误'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RequestError(400, '请求体必须是 JSON 对象');
  return body;
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const VALID_EFFORTS = new Set<ReasoningEffort>(['auto', 'none', 'low', 'medium', 'high', 'xhigh', 'max']);

function normalizeEffort(raw: unknown): ReasoningEffort | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase() as ReasoningEffort;
  return VALID_EFFORTS.has(v) ? v : undefined;
}

const VALID_ADAPTER_KINDS = new Set<AdapterKind>([
  'claude',
  'codex',
  'gemini',
  'agy',
  'custom-cli',
  'openai-api',
  'anthropic-api',
]);

function normalizeAgentId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

function normalizeAliases(raw: unknown, fallbackId: string): string[] {
  const arr = Array.isArray(raw)
    ? raw.map(String)
    : typeof raw === 'string'
      ? raw.split(/[\s,，]+/)
      : [];
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const item of arr) {
    const t = item.trim().toLowerCase();
    if (!t) continue;
    const h = t.startsWith('@') ? t : `@${t}`;
    if (!seen.has(h)) {
      seen.add(h);
      cleaned.push(h);
    }
  }
  if (cleaned.length === 0) {
    cleaned.push(`@${fallbackId}`);
  }
  return cleaned;
}

function normalizeExtraArgs(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    const list = raw.map((x) => String(x).trim()).filter(Boolean);
    return list.length > 0 ? list : undefined;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    // Split respecting simple double/single quotes
    const parts: string[] = [];
    for (const m of trimmed.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
      parts.push(m[1] ?? m[2] ?? m[3] ?? '');
    }
    return parts.filter(Boolean);
  }
  return undefined;
}

/**
 * Guard for `/api/*` requests. The console has full control over the agents, so a
 * browser request must provably come from the console page itself:
 * - When the server is bound to loopback, `Host` must be an IP literal or `localhost`.
 *   Any other hostname means a foreign domain was pointed at this machine (DNS rebinding).
 * - A request that carries `Origin` must be same-origin with `Host`, which blocks
 *   cross-site form/fetch submissions. Requests without `Origin` are non-browser
 *   clients (curl, scripts) and are allowed through.
 * Returns the rejection reason, or `null` when the request is trusted.
 */
export function rejectUntrustedApiRequest(req: IncomingMessage, boundHost: string): string | null {
  const host = (req.headers.host ?? '').trim().toLowerCase();
  if (!host) return '缺少 Host 请求头';

  const loopbackBound = boundHost === '127.0.0.1' || boundHost === 'localhost' || boundHost === '::1';
  if (loopbackBound) {
    const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.replace(/:\d+$/, '');
    if (hostname !== 'localhost' && !isIP(hostname.replace(/^\[|\]$/g, ''))) {
      return 'Host 不是本机地址，已拒绝（疑似 DNS 重绑定）';
    }
  }

  const origin = req.headers.origin;
  if (origin !== undefined) {
    let sameOrigin = false;
    try {
      sameOrigin = new URL(origin).host.toLowerCase() === host;
    } catch {
      sameOrigin = false;
    }
    if (!sameOrigin) return '跨站请求已被拒绝';
  }
  return null;
}

const isFallbackTarget = (value: unknown): value is FallbackTargetPolicy =>
  value === 'last-responder' || value === 'all' || value === 'first';

const isPermissionMode = (value: unknown): value is PermissionMode =>
  value === 'read-only' || value === 'edit' || value === 'full';

class WebController {
  private tokens = createTokenSummary();
  private room: BrainstormRoom;
  private unsubscribeRoom: () => void;
  private readonly pendingSnapshot = new WeakMap<ServerResponse, number>();
  private readonly compactClients = new WeakSet<ServerResponse>();
  private readonly sseClients = new Set<ServerResponse>();
  private readonly adapters: ReadonlyMap<AdapterKind, AgentAdapter>;
  private readonly store: SessionStore;
  private readonly cwd: string;
  private readonly configPath?: string;
  private readonly config: BrainstormConfig;
  /** Config keys a one-shot CLI flag overrode; not written back until the user edits them in the UI. */
  private readonly cliOverrides: Set<keyof BrainstormConfig>;
  private readonly closeTimeoutMs: number;
  /** Tail of the chain of serialized room switches (see `withRoomSwitch`). */
  private roomSwitch: Promise<unknown> = Promise.resolve();

  constructor(options: WebServerOptions) {
    this.config = options.config;
    this.cwd = options.cwd;
    this.configPath = options.configPath;
    this.cliOverrides = new Set(options.cliOverrides ?? []);
    this.closeTimeoutMs = options.roomCloseTimeoutMs ?? 5000;
    this.adapters = options.adapters ?? createDefaultAdapters();
    this.store = options.store ?? new SessionStore(options.cwd);

    let initialSession = options.existingSession;
    if (!initialSession && !options.newSession) {
      const summaries = this.store.listSessions();
      const latest = summaries.find((s) => s.messageCount > 0) ?? summaries[0];
      if (latest) {
        initialSession = this.store.loadSession(latest.id) ?? undefined;
      }
    }

    this.room = new BrainstormRoom({
      config: this.config,
      adapters: this.adapters,
      cwd: this.cwd,
      store: this.store,
      existingSession: initialSession,
    });
    this.unsubscribeRoom = this.room.onEvent((ev) => this.broadcast(ev));
  }

  get currentRoom(): BrainstormRoom {
    return this.room;
  }

  getSnapshot() {
    const messages = this.room.getMessages();
    const { totalTokens, byModel } = this.tokens(messages);
    const cfg = this.room.getConfig();
    const decisionLedger = this.room.getDecisionLedger();
    return {
      sessionId: this.room.sessionId,
      sessionTitle: this.room.getTitle(),
      cwd: this.cwd,
      isBusy: this.room.isBusy,
      activeProtocol: this.room.getActiveProtocol(),
      strictBlind: this.room.strictBlind,
      pinnedBrief: this.room.getPinnedBrief(),
      ...(decisionLedger ? { decisionLedger } : {}),
      activeTurns: this.room.getActiveTurns(),
      pendingTargets: this.room.getPendingTargets().map((a) => a.id),
      totalTokens,
      tokenBreakdown: byModel,
      presets: TEAM_PRESETS.map((p) => ({ id: p.id, name: p.name, description: p.description })),
      effortOptionsByAdapter: EFFORT_OPTIONS_BY_ADAPTER,
      config: {
        ...cfg,
        agents: cfg.agents.map((a) => sanitizeAgentForClient(a)),
      },
      messages,
      sessions: this.store.listSessions(500),
    };
  }

  /**
   * Write the in-memory config back to disk. Keys that a one-shot CLI flag overrode
   * keep their on-disk value unless the user has since picked that very setting in
   * the UI (`userEdited`), so an unrelated save never turns a per-run flag such as
   * `--permission full` into the permanent configuration.
   */
  persistConfig(userEdited: readonly (keyof BrainstormConfig)[] = []): void {
    for (const key of userEdited) this.cliOverrides.delete(key);
    try {
      const toSave = { ...this.config } as BrainstormConfig;
      if (this.cliOverrides.size > 0) {
        const onDisk = loadConfig(this.cwd, this.configPath).config;
        for (const key of this.cliOverrides) {
          (toSave as unknown as Record<string, unknown>)[key] = onDisk[key];
        }
      }
      saveConfig(this.cwd, toSave, this.configPath);
    } catch {
      // Non-fatal in read-only workspaces
    }
  }

  async getProvidersWithStatus() {
    const cliStatus = new Map<string, Awaited<ReturnType<AgentAdapter['checkAvailable']>>>();
    const cliKinds: AdapterKind[] = ['claude', 'codex', 'gemini', 'agy'];
    await Promise.all(
      cliKinds.map(async (kind) => {
        const adapter = this.adapters.get(kind);
        if (!adapter) return;
        cliStatus.set(kind, await adapter.checkAvailable(kind, undefined, this.cwd));
      }),
    );

    return PROVIDER_TEMPLATES.map((tpl) => ({
      ...tpl,
      detected: tpl.category === 'cli' && tpl.defaultCommand ? cliStatus.get(tpl.adapter) : undefined,
    }));
  }

  createAgent(raw: Record<string, unknown>): AgentConfig {
    const adapter = typeof raw.adapter === 'string' && VALID_ADAPTER_KINDS.has(raw.adapter as AdapterKind)
      ? (raw.adapter as AdapterKind)
      : null;
    if (!adapter) {
      throw new Error('请选择有效的接入类型（CLI 或 API）');
    }

    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : adapter;
    let baseId = normalizeAgentId(typeof raw.id === 'string' && raw.id.trim() ? raw.id : name) || adapter;
    let finalId = baseId;
    let suffix = 2;
    while (this.config.agents.some((a) => a.id === finalId)) {
      finalId = `${baseId}-${suffix++}`;
    }

    const extraArgs = normalizeExtraArgs(raw.extraArgs);
    const effort = normalizeEffort(raw.reasoningEffort) ?? 'auto';
    const agent: AgentConfig = {
      id: finalId,
      name,
      ...(typeof raw.avatar === 'string' && raw.avatar.trim() ? { avatar: raw.avatar.trim().slice(0, 8) } : {}),
      adapter,
      ...(typeof raw.command === 'string' && raw.command.trim() ? { command: raw.command.trim() } : {}),
      ...(typeof raw.model === 'string' && raw.model.trim() ? { model: raw.model.trim() } : {}),
      reasoningEffort: effort,
      aliases: normalizeAliases(raw.aliases, finalId),
      role: typeof raw.role === 'string' && raw.role.trim() ? raw.role.trim() : '独立讨论视角，按需参与分析与反驳',
      enabled: raw.enabled !== false,
      ...(extraArgs ? { extraArgs } : {}),
      ...(typeof raw.apiBaseUrl === 'string' && raw.apiBaseUrl.trim() ? { apiBaseUrl: raw.apiBaseUrl.trim() } : {}),
      ...(typeof raw.apiKey === 'string' && raw.apiKey.trim() ? { apiKey: raw.apiKey.trim() } : {}),
      ...(typeof raw.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(raw.color.trim()) ? { color: raw.color.trim() } : {}),
    };

    this.config.agents.push(agent);
    this.persistConfig();
    this.broadcastStateSync();
    return agent;
  }

  updateAgent(id: string, raw: Record<string, unknown>): AgentConfig | null {
    const agent = this.config.agents.find((a) => a.id === id);
    if (!agent) return null;

    if (typeof raw.name === 'string' && raw.name.trim()) agent.name = raw.name.trim();
    if (typeof raw.avatar === 'string') {
      agent.avatar = raw.avatar.trim() ? raw.avatar.trim().slice(0, 8) : undefined;
    }
    // Note: provider (adapter) and bound model are intentionally locked once created
    // (Clowder AI pattern). To switch models, clone or create a new assistant.
    const nextEffort = normalizeEffort(raw.reasoningEffort);
    if (nextEffort) {
      agent.reasoningEffort = nextEffort;
    }
    if (typeof raw.command === 'string') {
      agent.command = raw.command.trim() || undefined;
    }
    if (raw.aliases !== undefined) {
      agent.aliases = normalizeAliases(raw.aliases, agent.id);
    }
    if (typeof raw.role === 'string' && raw.role.trim()) {
      agent.role = raw.role.trim();
    }
    if (typeof raw.enabled === 'boolean') {
      agent.enabled = raw.enabled;
    }
    if (raw.extraArgs !== undefined) {
      agent.extraArgs = normalizeExtraArgs(raw.extraArgs);
    }
    if (typeof raw.apiBaseUrl === 'string') {
      agent.apiBaseUrl = raw.apiBaseUrl.trim() || undefined;
    }
    if (typeof raw.apiKey === 'string') {
      const trimmed = raw.apiKey.trim();
      // Preserve existing secret when browser sends back masked placeholder
      if (!trimmed.includes('••••')) {
        agent.apiKey = trimmed || undefined;
      }
    }
    if (typeof raw.color === 'string') {
      agent.color = /^#[0-9a-f]{3,8}$/i.test(raw.color.trim()) ? raw.color.trim() : undefined;
    }

    // Only reset native session if command/URL/key/extraArgs changed (effort adjusts live!)
    const structuralChanged =
      raw.command !== undefined ||
      raw.apiBaseUrl !== undefined ||
      (typeof raw.apiKey === 'string' && !raw.apiKey.trim().includes('••••')) ||
      raw.extraArgs !== undefined;
    if (structuralChanged) {
      this.room.resetAgentSession(agent.id);
    }
    this.persistConfig();
    this.broadcastStateSync();
    return agent;
  }

  deleteAgent(id: string): boolean {
    const idx = this.config.agents.findIndex((a) => a.id === id);
    if (idx === -1) return false;
    this.config.agents.splice(idx, 1);
    this.persistConfig();
    this.broadcastStateSync();
    return true;
  }

  async testAgentConnection(raw: Record<string, unknown>) {
    const adapterKind =
      typeof raw.adapter === 'string' && VALID_ADAPTER_KINDS.has(raw.adapter as AdapterKind)
        ? (raw.adapter as AdapterKind)
        : null;
    if (!adapterKind) {
      return { ok: false, error: '无效的适配器类型' };
    }
    const adapter = this.adapters.get(adapterKind);
    if (!adapter) {
      return { ok: false, error: `未注册适配器：${adapterKind}` };
    }

    let apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : undefined;
    if (typeof raw.existingId === 'string' && (!apiKey || apiKey.includes('••••'))) {
      const existing = this.config.agents.find((a) => a.id === raw.existingId);
      if (existing?.apiKey) apiKey = existing.apiKey;
    }

    const draft: Partial<AgentConfig> = {
      adapter: adapterKind,
      command: typeof raw.command === 'string' && raw.command.trim() ? raw.command.trim() : undefined,
      model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined,
      apiBaseUrl: typeof raw.apiBaseUrl === 'string' && raw.apiBaseUrl.trim() ? raw.apiBaseUrl.trim() : undefined,
      apiKey,
    };

    return adapter.checkAvailable(draft.command ?? adapterKind, draft, this.cwd);
  }

  addSseClient(res: ServerResponse, compact: boolean): void {
    const initial = 'data: ' + JSON.stringify({ type: 'state_sync', state: this.getSnapshot() }) + '\n\n';
    if (compact) this.compactClients.add(res);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    this.sseClients.add(res);
    this.writeEvent(res, initial, true);
    res.on('close', () => {
      this.sseClients.delete(res);
    });
  }

  private writeEvent(client: ServerResponse, payload: string, snapshot = false): void {
    // Reconnect with a full snapshot instead of indefinitely buffering slow clients.
    const limit = 2 * 1024 * 1024;
    const size = snapshot ? Buffer.byteLength(payload) : 0;
    const large = size > limit;
    if (client.destroyed || (large && this.pendingSnapshot.has(client)) ||
        client.writableLength > limit + (this.pendingSnapshot.get(client) ?? 0)) {
      this.sseClients.delete(client);
      client.destroy();
      return;
    }
    try {
      if (large) {
        this.pendingSnapshot.set(client, size);
        client.write(payload, () => this.pendingSnapshot.delete(client));
      } else {
        client.write(payload);
      }
    } catch {
      this.sseClients.delete(client);
      client.destroy();
    }
  }

  heartbeat(): void {
    for (const client of this.sseClients) this.writeEvent(client, ': ping\n\n');
  }

  broadcast(event: WireEvent): void {
    if (!this.sseClients.size) return;
    const wire = event.type === 'message' && event.message.role === 'agent'
      ? { ...event, tokens: this.tokens(this.room.getMessages()) } : event;
    const payload = 'data: ' + JSON.stringify(wire) + '\n\n';
    for (const client of this.sseClients) this.writeEvent(client, payload);
  }

  broadcastStateSync(full = false): void {
    if (!this.sseClients.size) return;
    const snapshot = this.getSnapshot();
    const { messages, ...state } = snapshot;
    let complete, compact;
    for (const client of this.sseClients) {
      if (!full && this.compactClients.has(client)) {
        compact ??= JSON.stringify({ type: 'state_patch', state, count: messages.length, lastId: messages.at(-1)?.id });
        this.writeEvent(client, 'data: ' + compact + '\n\n');
      } else {
        complete ??= JSON.stringify({ type: 'state_sync', state: snapshot });
        this.writeEvent(client, 'data: ' + complete + '\n\n', true);
      }
    }
  }

  /**
   * Run room switches (new / load / delete session) one at a time: each drains and
   * replaces the current room before the next one may start.
   */
  private async withRoomSwitch<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.roomSwitch.then(async () => {
      const previous = this.room;
      try {
        return await fn();
      } finally {
        if (this.room === previous) previous.resumeAfterFailedSwitch();
      }
    });
    this.roomSwitch = run.catch(() => undefined);
    return run;
  }

  /**
   * Retire the current room and wait until nothing is running in it any more. Fails
   * with 409 when its turn does not stop in time: the switch is then abandoned instead
   * of letting a still-running turn overlap with the next room.
   */
  private async drainRoom(): Promise<void> {
    try {
      await this.room.close(this.closeTimeoutMs);
    } catch (err) {
      throw new RequestError(409, err instanceof Error ? err.message : String(err));
    }
  }

  /** Install a new room as the current one. The caller must have drained the previous room. */
  private swapRoom(existingSession?: SessionRecord): void {
    const next = new BrainstormRoom({
      config: this.config,
      adapters: this.adapters,
      cwd: this.cwd,
      store: this.store,
      existingSession,
    });
    this.unsubscribeRoom();
    this.tokens = createTokenSummary();
    this.room = next;
    this.unsubscribeRoom = next.onEvent((ev) => this.broadcast(ev));
    this.broadcastStateSync(true);
  }

  async replaceRoom(existingSession?: SessionRecord): Promise<void> {
    return this.withRoomSwitch(async () => {
      await this.drainRoom();
      this.swapRoom(existingSession);
    });
  }

  async loadSessionById(id: string): Promise<boolean> {
    return this.withRoomSwitch(async () => {
      const version = this.store.version(id);
      const initial = this.store.loadSession(id);
      if (!initial) return false;
      await this.drainRoom();
      // Draining a busy room may have appended cancellation records.
      const record = version && version === this.store.version(id) ? initial : this.store.loadSession(id);
      if (!record) return false;
      this.swapRoom(record);
      return true;
    });
  }

  renameSessionById(id: string, title: string): boolean {
    if (id === this.room.sessionId) {
      this.room.setTitle(title, true);
      this.broadcastStateSync();
      return true;
    }
    const updated = this.store.renameSession(id, title);
    if (!updated) return false;
    this.broadcastStateSync();
    return true;
  }

  async deleteSessionById(id: string): Promise<boolean> {
    return this.withRoomSwitch(async () => {
      if (id !== this.room.sessionId) {
        if (!this.store.deleteSession(id)) return false;
        this.broadcastStateSync();
        return true;
      }
      await this.drainRoom();
      let deleted = false;
      try {
        deleted = this.store.deleteSession(id);
        if (!deleted) return false;
        const [latest] = this.store.listSessions();
        this.swapRoom(latest ? this.store.loadSession(latest.id) ?? undefined : undefined);
        return true;
      } finally {
        if (deleted && this.room.sessionId === id) this.swapRoom();
      }
    });
  }

  async runDoctor() {
    return runDoctor(this.config, this.adapters, this.cwd);
  }

  dispose(): void {
    // No queued steer may start a wave while the server is going away.
    this.room.seal();
    this.unsubscribeRoom();
    for (const client of this.sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
  }
}

export async function startWebServer(options: WebServerOptions): Promise<WebServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 3737;
  const authority = isIP(host) === 6 ? '[' + host + ']' : host;
  const publicDir = resolvePublicDir();
  const remote = !['localhost', '127.0.0.1', '::1'].includes(host);
  const cookieName = 'bs_' + randomBytes(10).toString('hex');
  const sessions = new Map<string, number>();
  let loginCode: Buffer | undefined;
  const issueLoginCode = () => {
    loginCode = randomBytes(32);
    return loginCode.toString('hex');
  };
  const assets = new Map<string, { version: string; body: Buffer; etag: string }>();
  const controller = new WebController(options);
  // Bound replay state to this server and session. Never cache message plaintext.
  const admissions = new Map<string, { digest: string; receipt: object }>();

  // 202 must mean "accepted": a room that is being switched away or shut down answers
  // 409 at once, so the UI keeps the user's text instead of clearing it for a dropped task.
  const notAcceptingWork = (res: ServerResponse): boolean => {
    if (controller.currentRoom.isAcceptingWork) return false;
    sendJson(res, 409, { error: '房间正在切换或关闭，暂不接受新任务，请稍后重试。' });
    return true;
  };

  const requireIdleRoom = () => {
    if (controller.currentRoom.isBusy) throw new RequestError(409, '当前有讨论回合进行中，请先等待或中止。');
    if (!controller.currentRoom.isAcceptingWork) throw new RequestError(409, '房间正在切换或关闭，请稍后重试。');
  };

  const startProtocol = (res: ServerResponse, run: () => Promise<unknown>) => {
    sendJson(res, 202, { ok: true });
    void run().catch(err => {
      controller.broadcast({ type: 'notice', level: 'error', text: err instanceof Error ? err.message : String(err) });
    }).finally(() => controller.broadcastStateSync());
  };

  const heartbeatTimer = setInterval(() => controller.heartbeat(), 20_000);
  heartbeatTimer.unref();

  const server = createServer(async (req, res) => {
    try {
      const method = req.method ?? 'GET';
      const parsedUrl = new URL(req.url ?? '/', `http://${authority}:${port}`);
      const pathname = parsedUrl.pathname;

      // ── Request guard (cross-site requests / DNS rebinding) ───────────────
      if (pathname.startsWith('/api/')) {
        const rejected = rejectUntrustedApiRequest(req, host);
        if (rejected) {
          sendJson(res, 403, { error: rejected });
          return;
        }
      }

      if (remote) {
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Cache-Control', 'no-store');
        if (method === 'POST' && pathname === '/api/login') {
          const { code } = await readJsonBody(req);
          if (!loginCode || typeof code !== 'string' || !/^[0-9a-f]{64}$/.test(code) ||
              !timingSafeEqual(Buffer.from(code, 'hex'), loginCode)) {
            throw new RequestError(401, '登录码错误或已使用');
          }
          loginCode = undefined;
          const key = randomBytes(32).toString('hex');
          for (const [k, expiry] of sessions) if (expiry <= Date.now()) sessions.delete(k);
          sessions.set(key, Date.now() + 12 * 3600_000);
          res.setHeader('Set-Cookie', cookieName + '=' + key + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200');
          sendJson(res, 200, { ok: true });
          return;
        }
        const cookie = req.headers.cookie?.split(/;\s*/).find(v => v.startsWith(cookieName + '='));
        const expiry = sessions.get(cookie?.slice(cookieName.length + 1) ?? '') ?? 0;
        if (expiry <= Date.now()) {
          if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end(readFileSync(join(publicDir, 'login.html')));
            return;
          }
          throw new RequestError(401, '请使用启动终端中的一次性登录码登录。');
        }
        if (pathname === '/api/events') {
          const timer = setTimeout(() => res.end(), Math.max(0, expiry - Date.now()));
          res.on('close', () => clearTimeout(timer));
        }
      }

      // ── SSE Stream ────────────────────────────────────────────────────────
      if (method === 'GET' && pathname === '/api/events') {
        controller.addSseClient(res, parsedUrl.searchParams.get('compact') === '1');
        return;
      }

      // ── State & Metadata ──────────────────────────────────────────────────
      if (method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, controller.getSnapshot());
        return;
      }

      if (method === 'GET' && pathname === '/api/doctor') {
        const reports = await controller.runDoctor();
        sendJson(res, 200, {
          reports: reports.map((r) => ({ agent: sanitizeAgentForClient(r.agent), health: r.health })),
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/providers') {
        const providers = await controller.getProvidersWithStatus();
        sendJson(res, 200, { providers });
        return;
      }

      if (method === 'GET' && pathname === '/api/ledger') {
        sendJson(res, 200, { ledger: controller.currentRoom.getDecisionLedger() ?? null });
        return;
      }

      if (method === 'POST' && pathname === '/api/ledger/pin') {
        const pinnedBrief = controller.currentRoom.pinDecisionLedgerToBrief();
        if (pinnedBrief === null) {
          sendJson(res, 404, { error: '当前会话尚无结构化决策账本' });
          return;
        }
        controller.broadcastStateSync();
        sendJson(res, 200, {
          pinnedBrief,
          ledger: controller.currentRoom.getDecisionLedger() ?? null,
        });
        return;
      }

      if (method === 'DELETE' && pathname === '/api/ledger') {
        controller.currentRoom.clearDecisionLedger();
        controller.broadcastStateSync();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'GET' && pathname === '/api/export') {
        const md = controller.currentRoom.exportMarkdown();
        const filename = `${controller.currentRoom.sessionId}.md`;
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Cache-Control': 'no-store',
        });
        res.end(md);
        return;
      }

      // ── Room Actions ──────────────────────────────────────────────────────
      if (method === 'POST' && pathname === '/api/message') {
        const body = await readJsonBody(req);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text) {
          sendJson(res, 400, { error: '消息内容不能为空' });
          return;
        }
        if (notAcceptingWork(res)) return;
        const requestedMode =
          body.mode === 'auto' || body.mode === 'inbox'
            ? 'auto'
            : body.mode === 'steer' || body.steer === true
              ? 'steer'
              : 'auto';
        const priority = body.priority === 'urgent' ? 'urgent' : 'normal';
        const rawQuote = body.quote && typeof body.quote === 'object' ? (body.quote as Record<string, unknown>) : null;
        const quote =
          rawQuote && typeof rawQuote.excerpt === 'string' && rawQuote.excerpt.trim()
            ? {
                ...(typeof rawQuote.seq === 'number' && Number.isFinite(rawQuote.seq) ? { seq: rawQuote.seq } : {}),
                ...(typeof rawQuote.senderId === 'string' && rawQuote.senderId.trim()
                  ? { senderId: rawQuote.senderId.trim().slice(0, 64) }
                  : {}),
                ...(typeof rawQuote.senderName === 'string' && rawQuote.senderName.trim()
                  ? { senderName: rawQuote.senderName.trim().slice(0, 64) }
                  : {}),
                excerpt: rawQuote.excerpt.trim().slice(0, 300),
              }
            : undefined;
        const room = controller.currentRoom;
        const id = body.clientRequestId;
        if (id !== undefined && (typeof id !== 'string' || !id.trim() || id.length > 128)) {
          sendJson(res, 400, { error: 'clientRequestId 无效' });
          return;
        }
        if (body.sessionId !== undefined && body.sessionId !== room.sessionId) {
          sendJson(res, 409, { error: '会话已经切换，请检查发送目标。' });
          return;
        }
        const key = id ? JSON.stringify([room.sessionId, id]) : '';
        const digest = key ? createHash('sha256').update(JSON.stringify([text, requestedMode, priority, quote])).digest('hex') : '';
        const previous = admissions.get(key);
        if (previous) {
          if (previous.digest !== digest) throw new TaskNotAcceptedError('同一请求编号不能用于不同消息。');
          sendJson(res, 202, previous.receipt);
          return;
        }
        const { completion, ...routes } = room.acceptUserMessage(text, { mode: requestedMode, priority, quote });
        const receipt = { ok: true, mode: requestedMode, steered: requestedMode === 'steer', ...routes, clientRequestId: id };
        if (key) {
          admissions.set(key, { digest, receipt });
          if (admissions.size > 2048) admissions.delete(admissions.keys().next().value!);
        }
        sendJson(res, 202, receipt);
        void completion
          .catch((err) => {
            if (err instanceof TaskNotAcceptedError && admissions.get(key)?.receipt === receipt) admissions.delete(key);
            const reason = err instanceof Error ? err.message : String(err);
            controller.broadcast({
              type: 'notice',
              level: 'error',
              // A queued steer can be cancelled by a room switch after it was accepted.
              // The UI has already cleared the composer, so hand the text back.
              text: err instanceof TaskNotAcceptedError
                ? `这条消息没有被接受，请重新发送：「${text.length > 200 ? `${text.slice(0, 200)}…` : text}」\n原因：${reason}`
                : reason,
            });
          })
          .finally(() => {
            controller.broadcastStateSync();
          });
        return;
      }

      if (method === 'POST' && pathname === '/api/roundtable') {
        const body = await readJsonBody(req);
        const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
        if (!topic) {
          sendJson(res, 400, { error: '请输入圆桌脑暴议题' });
          return;
        }
        requireIdleRoom();
        const crossRounds = body.crossRounds === undefined ? 1 : body.crossRounds;
        if (crossRounds !== 1 && crossRounds !== 2) throw new RequestError(400, '交叉质询轮数必须为 1 或 2。');
        if (body.strict !== undefined && typeof body.strict !== 'boolean') throw new RequestError(400, 'strict 必须是布尔值');
        const synthesizerId = typeof body.synthesizerId === 'string' ? body.synthesizerId : undefined;
        const strict = body.strict === true;
        controller.currentRoom.protocolRoster('roundtable');
        startProtocol(res, () => controller.currentRoom.runRoundtable(topic, { crossRounds, synthesizerId, strict }));
        return;
      }

      if (method === 'POST' && pathname === '/api/vote') {
        const body = await readJsonBody(req);
        const question = typeof body.question === 'string' ? body.question.trim() : '';
        const optionsList = Array.isArray(body.options)
          ? body.options.map((o) => String(o).trim()).filter(Boolean)
          : [];
        if (!question || optionsList.length < 2) {
          sendJson(res, 400, { error: '投票需要问题和至少 2 个选项' });
          return;
        }
        requireIdleRoom();
        controller.currentRoom.protocolRoster('vote');
        startProtocol(res, () => controller.currentRoom.runVote(question, optionsList));
        return;
      }

      if (method === 'POST' && pathname === '/api/summarize') {
        const body = await readJsonBody(req);
        requireIdleRoom();
        const agentId = typeof body.agentId === 'string' ? body.agentId : undefined;
        startProtocol(res, () => controller.currentRoom.summarize(agentId));
        return;
      }

      if (method === 'POST' && pathname === '/api/stop') {
        const body = await readJsonBody(req);
        const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
        const turnId = typeof body.turnId === 'string' && body.turnId.trim() ? body.turnId.trim() : undefined;
        const aborted = controller.currentRoom.abortCurrentWave(agentId || turnId ? { agentId, turnId } : undefined);
        sendJson(res, 200, { aborted, ...(agentId ? { agentId } : {}), ...(turnId ? { turnId } : {}) });
        return;
      }

      if (method === 'POST' && pathname === '/api/continue') {
        const body = await readJsonBody(req);
        requireIdleRoom();
        const agentIds = Array.isArray(body.agentIds)
          ? body.agentIds.map((x) => String(x).trim()).filter(Boolean)
          : undefined;
        controller.currentRoom.validateContinue(agentIds,
          typeof body.replyToSeq === 'number' ? body.replyToSeq : undefined,
          typeof body.messageId === 'string' ? body.messageId : undefined);
        startProtocol(res, () => controller.currentRoom.continuePendingTargets(agentIds));
        return;
      }

      // ── Agent & Config Mutation ───────────────────────────────────────────
      if (method === 'POST' && pathname === '/api/agents/test') {
        const body = await readJsonBody(req);
        const health = await controller.testAgentConnection(body);
        sendJson(res, 200, { health });
        return;
      }

      if (method === 'POST' && pathname === '/api/agents') {
        const body = await readJsonBody(req);
        try {
          const created = controller.createAgent(body);
          sendJson(res, 201, { agent: sanitizeAgentForClient(created) });
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      const toggleMatch = method === 'POST' ? /^\/api\/agents\/([^/]+)\/toggle$/.exec(pathname) : null;
      if (toggleMatch?.[1]) {
        const updated = controller.currentRoom.toggleAgent(decodeURIComponent(toggleMatch[1]));
        if (!updated) {
          sendJson(res, 404, { error: '未找到指定 Agent' });
          return;
        }
        controller.persistConfig();
        controller.broadcastStateSync();
        sendJson(res, 200, { agent: sanitizeAgentForClient(updated) });
        return;
      }

      const effortMatch = method === 'PATCH' ? /^\/api\/agents\/([^/]+)\/effort$/.exec(pathname) : null;
      if (effortMatch?.[1]) {
        const body = await readJsonBody(req);
        const effort = normalizeEffort(body.reasoningEffort);
        if (!effort) {
          sendJson(res, 400, { error: '无效的思考强度档位' });
          return;
        }
        const updated = controller.currentRoom.setAgentEffort(decodeURIComponent(effortMatch[1]), effort);
        if (!updated) {
          sendJson(res, 404, { error: '未找到指定 Agent' });
          return;
        }
        controller.persistConfig();
        controller.broadcastStateSync();
        sendJson(res, 200, { agent: sanitizeAgentForClient(updated) });
        return;
      }

      const agentItemMatch = /^\/api\/agents\/([^/]+)$/.exec(pathname);
      if (method === 'PATCH' && agentItemMatch?.[1]) {
        const body = await readJsonBody(req);
        const updated = controller.updateAgent(decodeURIComponent(agentItemMatch[1]), body);
        if (!updated) {
          sendJson(res, 404, { error: '未找到指定 Agent' });
          return;
        }
        sendJson(res, 200, { agent: sanitizeAgentForClient(updated) });
        return;
      }

      if (method === 'DELETE' && agentItemMatch?.[1]) {
        if (controller.currentRoom.isBusy) {
          sendJson(res, 409, { error: '当前有模型正在运行，请先等待完成或中止后再删除节点。' });
          return;
        }
        const ok = controller.deleteAgent(decodeURIComponent(agentItemMatch[1]));
        if (!ok) {
          sendJson(res, 404, { error: '未找到指定 Agent' });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'PATCH' && pathname === '/api/config') {
        const body = await readJsonBody(req);
        const room = controller.currentRoom;
        const cfg = room.getConfig();

        // Work out the whole patch up front so a rejected request changes nothing.
        const fallbackTarget = isFallbackTarget(body.fallbackTarget) ? body.fallbackTarget : undefined;
        const maxAutoHops =
          typeof body.maxAutoHops === 'number' && Number.isInteger(body.maxAutoHops) && body.maxAutoHops >= 0 && body.maxAutoHops <= 20
            ? body.maxAutoHops
            : undefined;
        const maxTurnsPerWave =
          typeof body.maxTurnsPerWave === 'number' &&
          Number.isInteger(body.maxTurnsPerWave) &&
          body.maxTurnsPerWave >= 0 &&
          body.maxTurnsPerWave <= 200
            ? body.maxTurnsPerWave
            : undefined;
        const maxWaveTokens =
          typeof body.maxWaveTokens === 'number' &&
          Number.isInteger(body.maxWaveTokens) &&
          body.maxWaveTokens >= 0 &&
          body.maxWaveTokens <= 100_000_000
            ? body.maxWaveTokens
            : undefined;
        const maxWaveDurationMs =
          typeof body.maxWaveDurationMs === 'number' &&
          Number.isInteger(body.maxWaveDurationMs) &&
          body.maxWaveDurationMs >= 0 &&
          body.maxWaveDurationMs <= 86_400_000
            ? body.maxWaveDurationMs
            : undefined;
        const turnTimeoutMs =
          typeof body.turnTimeoutMs === 'number' &&
          Number.isInteger(body.turnTimeoutMs) &&
          body.turnTimeoutMs >= 0 &&
          body.turnTimeoutMs <= 7_200_000
            ? body.turnTimeoutMs
            : undefined;
        const permissionMode = isPermissionMode(body.permissionMode)
          ? body.permissionMode
          : typeof body.allowEdit === 'boolean'
            ? body.allowEdit
              ? 'edit'
              : 'read-only'
            : undefined;
        if (permissionMode !== undefined && room.isBusy) {
          sendJson(res, 409, { error: '当前有模型正在运行，请先等待完成或点击中止后再切换权限。' });
          return;
        }

        const edited: (keyof BrainstormConfig)[] = [];
        if (fallbackTarget) {
          cfg.fallbackTarget = fallbackTarget;
          edited.push('fallbackTarget');
        }
        if (maxAutoHops !== undefined) {
          cfg.maxAutoHops = maxAutoHops;
          edited.push('maxAutoHops');
        }
        if (maxTurnsPerWave !== undefined) {
          cfg.maxTurnsPerWave = maxTurnsPerWave;
          edited.push('maxTurnsPerWave');
        }
        if (maxWaveTokens !== undefined) {
          cfg.maxWaveTokens = maxWaveTokens;
          edited.push('maxWaveTokens');
        }
        if (maxWaveDurationMs !== undefined) {
          cfg.maxWaveDurationMs = maxWaveDurationMs;
          edited.push('maxWaveDurationMs');
        }
        if (turnTimeoutMs !== undefined) {
          cfg.turnTimeoutMs = turnTimeoutMs;
          edited.push('turnTimeoutMs');
        }
        if (permissionMode !== undefined) {
          room.setPermissionMode(permissionMode);
          edited.push('permissionMode', 'allowEdit');
        }
        // Session-scoped: the brief lives in the session journal, presets only reword roles in memory.
        if (typeof body.pinnedBrief === 'string') {
          room.setPinnedBrief(body.pinnedBrief);
        }
        if (typeof body.presetId === 'string') {
          room.applyPreset(body.presetId);
        }

        if (edited.length > 0) controller.persistConfig(edited);
        controller.broadcastStateSync();
        // Masked exactly like /api/state: the raw key never leaves the server.
        sendJson(res, 200, { config: { ...cfg, agents: cfg.agents.map((a) => sanitizeAgentForClient(a)) } });
        return;
      }

      // ── Sessions ──────────────────────────────────────────────────────────
      if (method === 'POST' && pathname === '/api/sessions/new') {
        await controller.replaceRoom(undefined);
        sendJson(res, 200, { state: controller.getSnapshot() });
        return;
      }

      const loadMatch = method === 'POST' ? /^\/api\/sessions\/([^/]+)\/load$/.exec(pathname) : null;
      if (loadMatch?.[1]) {
        const ok = await controller.loadSessionById(decodeURIComponent(loadMatch[1]));
        if (!ok) {
          sendJson(res, 404, { error: '会话不存在' });
          return;
        }
        sendJson(res, 200, { state: controller.getSnapshot() });
        return;
      }

      const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
      if (method === 'PATCH' && sessionMatch?.[1]) {
        const body = await readJsonBody(req);
        const title = typeof body.title === 'string' ? body.title : '';
        const ok = controller.renameSessionById(decodeURIComponent(sessionMatch[1]), title);
        if (!ok) {
          sendJson(res, 404, { error: '会话不存在' });
          return;
        }
        sendJson(res, 200, { state: controller.getSnapshot() });
        return;
      }

      if (method === 'DELETE' && sessionMatch?.[1]) {
        const ok = await controller.deleteSessionById(decodeURIComponent(sessionMatch[1]));
        if (!ok) {
          sendJson(res, 404, { error: '会话不存在' });
          return;
        }
        sendJson(res, 200, { state: controller.getSnapshot() });
        return;
      }

      // ── Static Web Assets ─────────────────────────────────────────────────
      if (method === 'GET') {
        const filePath = resolveStaticFile(publicDir, pathname);
        if (!filePath) {
          sendJson(res, 404, { error: 'Not Found' });
          return;
        }
        const ext = extname(filePath).toLowerCase();
        const mime = MIME_TYPES[ext] ?? 'application/octet-stream';
        const st = statSync(filePath);
        const version = [st.ino, st.size, st.mtimeMs, st.ctimeMs].join('/');
        let asset = assets.get(filePath);
        if (asset?.version !== version) {
          const body = readFileSync(filePath);
          asset = { version, body, etag: '"' + createHash('sha256').update(body).digest('hex') + '"' };
          assets.set(filePath, asset);
        }
        const cached = req.headers['if-none-match'] === asset.etag;
        res.writeHead(cached ? 304 : 200, { 'Content-Type': mime, 'Cache-Control': 'no-cache', ETag: asset.etag });
        res.end(cached ? undefined : asset.body);
        return;
      }

      sendJson(res, 405, { error: 'Method Not Allowed' });
    } catch (err) {
      sendJson(res, err instanceof RequestError ? err.status : err instanceof TaskNotAcceptedError ? 409 : err instanceof URIError ? 400 : 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const url = `http://${authority}:${actualPort}`;

  return {
    server,
    url,
    ...(remote ? { issueLoginCode } : {}),
    port: actualPort,
    host,
    async close() {
      clearInterval(heartbeatTimer);
      controller.dispose();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    },
  };
}
