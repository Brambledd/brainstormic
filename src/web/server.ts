import { dataDirName } from '../core/brand.js';
import { sanitizeEvidence } from '../core/verification-evidence.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeAgentForClient } from '../core/config.js';
import {
  normalizeBranchRefInput,
  previewBranchRef, normalizeBranchRefs, resolveBranchGroup,
  resolveBranchRef,
  resolveQuote,
} from './message-reference.js';
import { MemoryError, changeMemory, evidence, readEvidence, readMemories, withMemoryLock, type MemoryInput } from '../core/memory-store.js';
import { getProjectMemoryPath, loadProjectMemory, saveProjectMemory } from '../core/memory.js';
import { formatUserMessagePayload } from '../core/lineage.js';
import { TaskNotAcceptedError } from '../core/room.js';
import { ImageInputError, parseImages, readImage } from '../core/images.js';
import { AttachmentInputError, MAX_TOTAL_ATTACHMENT_BYTES, parseAttachments, readAttachment } from '../core/attachments.js';
import { SessionStore } from '../core/store.js';
import { compileWorkflow, WorkflowLibrary, WorkflowError, previewBranches } from '../core/workflow.js';
import { workflowOutline } from '../core/workflow-outline.js';
import { workflowPresets } from '../core/workflow-presets.js';
import type {
  AdapterKind,
  AgentAdapter,
  AgentConfig,
  BrainstormConfig,
  FallbackTargetPolicy,
  PermissionMode,
  SessionRecord,
  WorkspaceConcurrencyMode,
} from '../core/types.js';
import { handleGitRoute } from './git.js';
import { readPreviewFile, resolvePreviewFilePath, revealFileInFolder } from './file-preview.js';
import { validateCliCommandInput } from '../adapters/process.js';
import { createFolderPicker, pickCliExecutable } from './folder-picker.js';
import { WorkspaceHub } from './workspace-hub.js';
import { RequestError } from './workspace-runtime.js';
import { WslSession, type WslLauncher } from './wsl-session.js';
import { PhoneAccess, phoneHost } from './phone.js';
import { PhoneTailnet, type PhoneTailnetController } from './phone-tailnet.js';
import { RoomPhone } from './room-phone.js';

export interface WebServerOptions {
  readonly config: BrainstormConfig;
  readonly cwd: string;
  readonly configPath?: string;
  readonly workspaceConcurrencyExplicit?: boolean;
  readonly host?: string;
  readonly phone?: boolean;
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
   * How long deletion waits for the target room's
   * turn and steer queue to drain before it fails. Default 5000 ms.
   */
  readonly roomCloseTimeoutMs?: number;
  /** Override directory for multi-workspace registry files (used by tests). */
  readonly workspaceRegistryDir?: string;
  /** Desktop integration. Tests supply an isolated picker. */
  readonly pickFolder?: (signal: AbortSignal) => Promise<string | null>;
  /** Reveal a workspace file in the local OS file manager. Tests may override. */
  readonly revealFile?: (filePath: string) => Promise<void>;
  /** Desktop integration for selecting a local CLI executable. Tests supply an isolated picker. */
  readonly pickCliFile?: (signal: AbortSignal) => Promise<string | null>;
  /** Optional embedded Tailscale controller for cross-network phone pairing (tests may inject a mock). */
  readonly phoneTailnet?: PhoneTailnetController;
  /** Per-process secret injected by the desktop main process, never by the page. */
  readonly desktopToken?: string;
  /** Allow an isolated distribution launcher in integration tests. */
  readonly wslLauncher?: WslLauncher;
}

export interface WebServerHandle {
  readonly server: Server;
  readonly url: string;
  readonly issueLoginCode?: () => string;
  readonly pairingUrl?: string;
  readonly port: number;
  readonly host: string;
  readonly hasActiveWork: boolean;
  close(): Promise<void>;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.woff2': 'font/woff2',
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

async function readJsonBody(req: IncomingMessage, maxBytes = 1_048_576): Promise<Record<string, unknown>> {
  // Browsers can submit `text/plain` and form bodies cross-site without a CORS preflight,
  // so a request that declares any non-JSON content type is refused outright.
  const contentType = req.headers['content-type'];
  if (contentType && !/^application\/json\s*(?:;|$)/i.test(contentType.trim())) {
    throw new RequestError(415, '请求体必须是 application/json');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > maxBytes) {
      throw new RequestError(413, 'Request payload too large');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf-8').trim();
  if (!text) return {};
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new RequestError(400, 'JSON 格式错误');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new RequestError(400, '请求体必须是 JSON 对象');
  }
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

const VALID_ADAPTER_KINDS = new Set<AdapterKind>([
  'claude',
  'dsh',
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

const isWorkspaceConcurrency = (value: unknown): value is WorkspaceConcurrencyMode =>
  value === 'shared' || value === 'serial';

export async function startWebServer(options: WebServerOptions): Promise<WebServerHandle> {
  const host = options.phone ? phoneHost(options.host) : options.host ?? '127.0.0.1';
  const port = options.port ?? 3737;
  const authority = isIP(host) === 6 ? '[' + host + ']' : host;
  const publicDir = resolvePublicDir();
  const remote = !['localhost', '127.0.0.1', '::1'].includes(host);
  const wsl = !remote && options.desktopToken === undefined && (process.platform === 'win32' || options.wslLauncher)
    ? new WslSession(options.wslLauncher) : undefined;
  const cookieName = 'bs_' + randomBytes(10).toString('hex');
  const sessions = new Map<string, number>();
  const phone = options.phone ? new PhoneAccess(sessions) : undefined;
  let loginCode: Buffer | undefined;
  const issueLoginCode = () => {
    loginCode = randomBytes(32);
    return loginCode.toString('hex');
  };
  const assets = new Map<string, { version: string; body: Buffer; etag: string }>();
  let picker: AbortController | undefined;
  const folderPicker = createFolderPicker();
  const hub = new WorkspaceHub({
    config: options.config,
    cwd: options.cwd,
    configPath: options.configPath,
    workspaceConcurrencyExplicit: options.workspaceConcurrencyExplicit,
    adapters: options.adapters,
    store: options.store,
    existingSession: options.existingSession,
    newSession: options.newSession,
    cliOverrides: options.cliOverrides,
    roomCloseTimeoutMs: options.roomCloseTimeoutMs,
    isRemote: remote,
    workspaceRegistryDir: options.workspaceRegistryDir,
  });
  const phoneTailnet = remote
    ? undefined
    : (options.phoneTailnet ??
      new PhoneTailnet({
        stateDir: options.configPath ? join(dirname(options.configPath), dataDirName(dirname(options.configPath)), 'tsnet') : undefined,
        legacyStateDir: options.configPath ? join(dirname(options.configPath), 'tsnet') : undefined,
      }));
  const roomPhone = remote
    ? undefined
    : new RoomPhone(hub, readJsonBody, sendJson, phoneTailnet, () => {
        hub.broadcastStateSync();
      });
  if (roomPhone) {
    hub.setPhoneLinkProvider((wsId, sessionId) => roomPhone.getLinkSummary(wsId, sessionId));
    hub.setPhoneVisibleRoomProvider(() => roomPhone.getActivePhoneRoom());
  }
  // Bound replay state to this server, workspace, and session. Never cache message plaintext.
  const admissions = new Map<string, { digest: string; receipt: object }>();

  const heartbeatTimer = setInterval(() => hub.heartbeat(), 20_000);
  heartbeatTimer.unref();

  const server = createServer(async (req, res) => {
    try {
      if (options.desktopToken !== undefined) {
        if (!options.desktopToken || req.headers['x-brainstormic-desktop'] !== options.desktopToken) {
          sendJson(res, 403, { error: '请从 Stormic 桌面应用访问。' });
          return;
        }
        res.setHeader('X-Frame-Options', 'DENY');
      }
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
        const pairing = phone && pathname === '/api/phone/login';
        if (method === 'POST' && (pathname === '/api/login' || pairing)) {
          const { code } = await readJsonBody(req, 4096);
          const key = randomBytes(32).toString('hex');
          const valid = typeof code === 'string' && /^[0-9a-f]{64}$/.test(code) &&
            (pairing ? phone.redeem(code, key) : loginCode && timingSafeEqual(Buffer.from(code, 'hex'), loginCode));
          if (!valid) throw new RequestError(401, '登录码错误、过期或已使用');
          if (!pairing) loginCode = undefined;
          for (const [k, expiry] of sessions) if (expiry <= Date.now()) sessions.delete(k);
          sessions.set(key, Date.now() + 12 * 3600_000);
          res.setHeader('Set-Cookie', cookieName + '=' + key + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200');
          sendJson(res, 200, { ok: true });
          return;
        }
        const cookie = req.headers.cookie?.split(/;\s*/).find((v) => v.startsWith(cookieName + '='));
        const sessionKey = cookie?.slice(cookieName.length + 1) ?? '';
        const expiry = sessions.get(sessionKey) ?? 0;
        if (expiry <= Date.now()) {
          if (method === 'GET' && (pathname === '/' || pathname === '/index.html') &&
              !req.headers['user-agent']?.includes('BrainstormicAndroid/')) {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end(readFileSync(join(publicDir, 'login.html')));
            return;
          }
          throw new RequestError(401, '请使用启动终端中的一次性登录码登录。');
        }
        if (pathname === '/api/events') {
          phone?.track(sessionKey, res);
          const timer = setTimeout(() => res.end(), Math.max(0, expiry - Date.now()));
          res.on('close', () => clearTimeout(timer));
        }
      }

      const view = String(req.headers['x-brainstorm-view'] ?? parsedUrl.searchParams.get('view') ?? '');
      const headerWorkspace = String(
        req.headers['x-brainstorm-workspace'] ?? parsedUrl.searchParams.get('workspace') ?? '',
      );
      const expected = String(req.headers['x-brainstorm-session'] ?? parsedUrl.searchParams.get('session') ?? '');
      const rawEpoch = req.headers['x-brainstorm-epoch'] ?? parsedUrl.searchParams.get('epoch') ?? undefined;
      const headerEpoch =
        typeof rawEpoch === 'string' && rawEpoch.trim() !== '' && Number.isInteger(Number(rawEpoch))
          ? Number(rawEpoch)
          : undefined;

      if (pathname.startsWith('/api/')) {
        const connection = req.headers['x-brainstorm-wsl'] ?? parsedUrl.searchParams.get('wsl');
        if (connection !== null) {
          if (!wsl || pathname.startsWith('/api/wsl')) throw new RequestError(403, '无法从当前环境切换 WSL。');
          wsl.proxy(connection, req, res, parsedUrl);
          return;
        }
        if (method === 'GET' && pathname === '/api/wsl') {
          sendJson(res, 200, wsl?.status() ?? { available: false });
          return;
        }
        if (method === 'POST' && pathname.startsWith('/api/wsl/')) {
          if (!wsl) throw new RequestError(403, '仅 Windows 本机 Web 服务可连接 WSL。');
          if (!view || !headerWorkspace || !expected || headerEpoch === undefined) {
            throw new RequestError(400, '请选择当前讨论室后再试。');
          }
          const scope = hub.resolveScope({ view, workspaceId: headerWorkspace, sessionId: expected, epoch: headerEpoch });
          const body = await readJsonBody(req, 4096);
          hub.assertScopeMatches(scope);
          if (pathname === '/api/wsl/list') sendJson(res, 200, await wsl.list());
          else if (pathname === '/api/wsl/connect') {
            if (hub.hasActiveWork) throw new RequestError(409, '请先等待 Windows 任务结束或停止任务，再连接 WSL。');
            sendJson(res, 200, await wsl.connect(body.name));
          } else if (pathname === '/api/wsl/disconnect') sendJson(res, 200, await wsl.disconnect(body.id));
          else throw new RequestError(404, 'WSL 操作不存在。');
          return;
        }
      }

      // ── SSE Stream ────────────────────────────────────────────────────────
      if (method === 'GET' && pathname === '/api/events') {
        hub.addSseClient(
          res,
          parsedUrl.searchParams.get('compact') === '1',
          view,
          headerWorkspace,
          expected,
        );
        if (!remote && !options.pickFolder && view && parsedUrl.searchParams.get('folderPicker') === '1') {
          res.once('close', folderPicker.attach());
        }
        return;
      }

      // ── Workspace Management & Cross-Workspace Navigation ─────────────────
      if (method === 'GET' && pathname === '/api/workspaces') {
        sendJson(res, 200, hub.getWorkspaceListPayload());
        return;
      }

      if (method === 'POST' && pathname === '/api/workspaces/pick-folder') {
        if (remote) throw new RequestError(403, '只能在本机选择工作区。');
        if (!view || !headerWorkspace || !expected || headerEpoch === undefined) {
          throw new RequestError(400, '请选择当前讨论室后再试。');
        }
        const scope = hub.resolveScope({ view, workspaceId: headerWorkspace, sessionId: expected, epoch: headerEpoch });
        await readJsonBody(req);
        hub.assertScopeMatches(scope);
        if (picker) throw new RequestError(409, '已有文件夹选择窗口打开，请先完成选择。');
        const active = picker = new AbortController();
        const cancel = () => active.abort();
        res.once('close', cancel);
        let path: string | null;
        try {
          path = await (options.pickFolder ?? folderPicker.pick)(active.signal);
        } catch {
          if (active.signal.aborted) return;
          throw new RequestError(503, '无法打开系统文件夹窗口，请输入本机目录。', 'PICKER_UNAVAILABLE');
        } finally {
          res.off('close', cancel);
          picker = undefined;
        }
        if (active.signal.aborted) return;
        hub.assertScopeMatches(scope);
        if (!path) {
          sendJson(res, 200, { cancelled: true });
          return;
        }
        const preview = await hub.previewWorkspace(path, view, false);
        hub.assertScopeMatches(scope);
        sendJson(res, preview.ok ? 200 : 400, preview);
        return;
      }

      if (method === 'POST' && pathname === '/api/agents/pick-cli') {
        if (remote) throw new RequestError(403, '只能在本机选择 CLI 可执行文件。');
        if (!view || !headerWorkspace || !expected || headerEpoch === undefined) {
          throw new RequestError(400, '请选择当前讨论室后再试。');
        }
        const scope = hub.resolveScope({ view, workspaceId: headerWorkspace, sessionId: expected, epoch: headerEpoch });
        await readJsonBody(req);
        hub.assertScopeMatches(scope);
        if (picker) throw new RequestError(409, '已有文件选择窗口打开，请先完成选择。');
        const active = picker = new AbortController();
        const cancel = () => active.abort();
        res.once('close', cancel);
        let pickedPath: string | null;
        try {
          pickedPath = await (options.pickCliFile ?? pickCliExecutable)(active.signal);
        } catch {
          if (active.signal.aborted) return;
          throw new RequestError(503, '无法打开系统文件选择窗口，请手动填写可执行文件路径。', 'PICKER_UNAVAILABLE');
        } finally {
          res.off('close', cancel);
          picker = undefined;
        }
        if (active.signal.aborted) return;
        hub.assertScopeMatches(scope);
        if (!pickedPath) {
          sendJson(res, 200, { cancelled: true });
          return;
        }
        const validation = validateCliCommandInput(pickedPath);
        if (!validation.ok) {
          sendJson(res, 400, { ok: false, error: validation.error, code: validation.code });
          return;
        }
        sendJson(res, 200, { ok: true, path: validation.normalized });
        return;
      }

      if (method === 'POST' && pathname === '/api/workspaces/preview') {
        const body = await readJsonBody(req);
        const rawPath = typeof body.path === 'string' ? body.path : '';
        const preview = await hub.previewWorkspace(rawPath, view, body.includeGitDetails !== false);
        sendJson(res, preview.ok ? 200 : 400, preview);
        return;
      }

      if (method === 'POST' && pathname === '/api/workspaces') {
        const body = await readJsonBody(req);
        const previewToken = typeof body.previewToken === 'string' ? body.previewToken.trim() : '';
        const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
        if (!previewToken || !requestId || requestId.length > 128) {
          sendJson(res, 400, { error: '缺少有效的 previewToken 或 requestId' });
          return;
        }
        try {
          const reg = await hub.registerWorkspace({ previewToken, requestId, view });
          sendJson(res, reg.created ? 201 : 200, {
            workspace: reg.workspace,
            created: reg.created,
            ...hub.getWorkspaceListPayload(),
          });
        } catch (err) {
          if (err instanceof RequestError) throw err;
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      const wsSessionsMatch = method === 'GET' ? /^\/api\/workspaces\/([^/]+)\/sessions$/.exec(pathname) : null;
      if (wsSessionsMatch?.[1]) {
        sendJson(res, 200, hub.getWorkspaceSessions(decodeURIComponent(wsSessionsMatch[1])));
        return;
      }

      const sendNavigation = (snapshot: ReturnType<typeof hub.getSnapshotFor>) => {
        if (req.headers['x-brainstorm-navigation'] === 'sse' && hub.hasViewStream(view, snapshot.epoch)) {
          sendJson(res, 200, { workspaceId: snapshot.workspaceId, sessionId: snapshot.sessionId, epoch: snapshot.epoch });
        } else {
          sendJson(res, 200, { state: snapshot });
        }
      };
      const wsSelectMatch = method === 'POST' ? /^\/api\/workspaces\/([^/]+)\/select$/.exec(pathname) : null;
      if (wsSelectMatch?.[1]) {
        const body = await readJsonBody(req);
        const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
        const snapshot = await hub.selectWorkspace({
          view,
          workspaceId: decodeURIComponent(wsSelectMatch[1]),
          sessionId,
          expectedEpoch: headerEpoch,
        });
        sendNavigation(snapshot);
        return;
      }

      const wsItemMatch = /^\/api\/workspaces\/([^/]+)$/.exec(pathname);
      if (method === 'PATCH' && wsItemMatch?.[1]) {
        const body = await readJsonBody(req);
        if (typeof body.collapsed !== 'boolean') {
          sendJson(res, 400, { error: 'collapsed 必须是布尔值' });
          return;
        }
        hub.setWorkspaceCollapsed(decodeURIComponent(wsItemMatch[1]), body.collapsed);
        sendJson(res, 200, { ok: true, ...hub.getWorkspaceListPayload() });
        return;
      }

      if (method === 'DELETE' && wsItemMatch?.[1]) {
        const body = await readJsonBody(req);
        const expectedRevision =
          typeof body.registryRevision === 'number' && Number.isInteger(body.registryRevision)
            ? body.registryRevision
            : undefined;
        const removed = await hub.removeWorkspace(decodeURIComponent(wsItemMatch[1]), expectedRevision);
        sendJson(res, 200, { ok: true, removedId: removed.id, ...hub.getWorkspaceListPayload() });
        return;
      }

      if (method === 'POST' && pathname === '/api/sessions/new') {
        const body = await readJsonBody(req);
        let initialMemberIds: string[] | undefined;
        if (body.memberIds !== undefined) {
          if (!Array.isArray(body.memberIds) || body.memberIds.some((item) => typeof item !== 'string')) {
            sendJson(res, 400, { error: 'memberIds 必须是字符串数组' });
            return;
          }
          initialMemberIds = body.memberIds.map((item) => item.trim()).filter(Boolean);
        }
        let directoryMode: 'primary' | 'worktree' | undefined;
        if (body.directoryMode !== undefined) {
          if (body.directoryMode !== 'primary' && body.directoryMode !== 'worktree') {
            sendJson(res, 400, { error: 'directoryMode 必须是 primary 或 worktree' });
            return;
          }
          directoryMode = body.directoryMode;
        }
        const worktreePreviewToken =
          typeof body.worktreePreviewToken === 'string' && body.worktreePreviewToken.trim()
            ? body.worktreePreviewToken.trim()
            : undefined;
        const targetWorkspaceId =
          typeof body.targetWorkspaceId === 'string' && body.targetWorkspaceId.trim()
            ? body.targetWorkspaceId.trim()
            : undefined;
        const requestId =
          typeof body.requestId === 'string' && body.requestId.trim() ? body.requestId.trim() : undefined;
        const snapshot = await hub.createNewSession({
          view,
          targetWorkspaceId,
          memberIds: initialMemberIds,
          directoryMode,
          worktreePreviewToken,
          requestId,
          expectedEpoch: headerEpoch,
        });
        sendNavigation(snapshot);
        return;
      }

      const loadMatch = method === 'POST' ? /^\/api\/sessions\/([^/]+)\/load$/.exec(pathname) : null;
      if (loadMatch?.[1]) {
        const body = await readJsonBody(req);
        const targetWorkspaceId =
          typeof body.workspaceId === 'string' && body.workspaceId.trim() ? body.workspaceId.trim() : undefined;
        const snapshot = await hub.loadSession({
          view,
          sessionId: decodeURIComponent(loadMatch[1]),
          workspaceId: targetWorkspaceId,
          expectedEpoch: headerEpoch,
        });
        sendNavigation(snapshot);
        return;
      }

      if (method === 'POST' && pathname === '/api/phone/room') {
        if (!roomPhone || !view || !headerWorkspace || !expected || headerEpoch === undefined ||
            req.headers.origin !== 'http://' + req.headers.host) {
          throw new RequestError(403, '请在本机讨论室管理手机连接。');
        }
        const scope = hub.resolveScope({ view, workspaceId: headerWorkspace, sessionId: expected, epoch: headerEpoch });
        const body = await readJsonBody(req, 2048);
        hub.assertScopeMatches(scope);
        sendJson(res, 200, await roomPhone.manage(scope, body));
        return;
      }

      // ── Scoped Workspace & Room Resolution ────────────────────────────────
      const capturedScope = hub.resolveScope({
        view,
        workspaceId: headerWorkspace,
        sessionId: expected,
        epoch: headerEpoch,
      });
      const { runtime, room } = capturedScope;
      const checkRoom = (requireWritableRoot = false) => {
        hub.assertScopeMatches(capturedScope, requireWritableRoot);
      };
      const readBody = async (requireWritableRoot = false) => {
        const body = await readJsonBody(req);
        checkRoom(requireWritableRoot);
        return body;
      };
      const requireIdleRoom = () => {
        if (room.isBusy) throw new RequestError(409, '当前有讨论回合进行中，请先等待或中止。');
        const rootState = runtime.getRoomExecutionRootState(room, true);
        if (rootState.git.isWriteBusy || rootState.coordinator.isExclusiveBusy()) {
          throw new RequestError(409, 'Git 正在执行写入操作（暂存或提交），请稍后再发起讨论或验证。');
        }
      };
      const startProtocol = (res: ServerResponse, run: () => Promise<unknown>) => {
        const completion = run();
        runtime.track(room, completion, (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          // Broadcast error notice directly through room event stream
          room.emitExternalNotice?.(msg, 'error');
        });
        sendJson(res, 202, { ok: true });
      };
      const gitRead = ['/api/git/diff','/api/git/presence','/api/git/fetch','/api/git/incoming-diff'].includes(pathname);
      if (method !== 'GET') {
        const isSafePost =
          pathname === '/api/stop' ||
          gitRead ||
          pathname === '/api/sessions/lineage/preview' ||
          pathname === '/api/files/preview' ||
          pathname === '/api/files/reveal' ||
          pathname === '/api/agents/test' ||
          pathname === '/api/agents/discover-cli';
        checkRoom(!isSafePost);
      }

      if (method === 'POST' && pathname === '/api/files/preview') {
        const { messageId, reference } = await readBody(false);
        const message = room.getMessages().find(m => m.id === messageId && m.role === 'agent');
        if (!message || typeof reference !== 'string' || !reference || reference.length > 4096 ||
            // Visualization metadata quotes paths as JSON, escaping Windows separators.
            (!message.content.includes(reference) && !message.content.includes(JSON.stringify(reference)))) {
          throw new RequestError(403, '请从当前讨论室的智能体回复中选择文件。');
        }
        const targetRoot = runtime.getRoomExecutionRootState(room, true);
        const data = await readPreviewFile(targetRoot.cwd, reference);
        checkRoom(false);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        });
        res.end(data);
        return;
      }

      if (method === 'POST' && pathname === '/api/files/reveal') {
        if (remote) {
          throw new RequestError(403, '远程访问模式下不支持打开本机目录。');
        }
        const { messageId, reference } = await readBody(false);
        const message = room.getMessages().find(m => m.id === messageId && m.role === 'agent');
        if (!message || typeof reference !== 'string' || !reference || reference.length > 4096 ||
            (!message.content.includes(reference) && !message.content.includes(JSON.stringify(reference)))) {
          throw new RequestError(403, '请从当前讨论室的智能体回复中选择文件。');
        }
        const targetRoot = runtime.getRoomExecutionRootState(room, true);
        const absPath = await resolvePreviewFilePath(targetRoot.cwd, reference);
        checkRoom(false);
        await (options.revealFile ?? revealFileInFolder)(absPath);
        sendJson(res, 200, { ok: true });
        return;
      }

      // ── Managed Worktrees (P2) ────────────────────────────────────────────
      if (method === 'GET' && pathname === '/api/worktrees') {
        await runtime.reconcileWorktrees();
        sendJson(res, 200, {
          worktrees: hub.isRemote ? [] : runtime.worktrees.listSummaries(),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/worktrees/preview') {
        const body = await readBody(false);
        const sourceSessionId =
          typeof body.sourceSessionId === 'string' && body.sourceSessionId.trim()
            ? body.sourceSessionId.trim()
            : undefined;
        const preview = await hub.previewWorktree({
          scope: capturedScope,
          sourceSessionId,
        });
        sendJson(res, 200, preview);
        return;
      }

      const wtClaimMatch = method === 'POST' ? /^\/api\/worktrees\/([^/]+)\/claim$/.exec(pathname) : null;
      if (wtClaimMatch?.[1]) {
        await readBody(false);
        const out = await hub.claimWorktree({
          scope: capturedScope,
          worktreeId: decodeURIComponent(wtClaimMatch[1]),
        });
        sendJson(res, 200, out);
        return;
      }

      if (method === 'POST' && pathname === '/api/worktrees/prepare-merge') {
        const body = await readBody(false);
        const worktreeId = typeof body.worktreeId === 'string' ? body.worktreeId.trim() : '';
        if (!worktreeId) {
          sendJson(res, 400, { error: '请指定 worktreeId' });
          return;
        }
        const plan = await hub.prepareWorktreeMerge({ scope: capturedScope, worktreeId });
        sendJson(res, 200, plan);
        return;
      }

      if (method === 'POST' && pathname === '/api/worktrees/merge') {
        const body = await readBody(false);
        const planId = typeof body.planId === 'string' ? body.planId.trim() : '';
        const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
        if (!planId || !requestId) {
          sendJson(res, 400, { error: '请提供 planId 和 requestId' });
          return;
        }
        const out = await hub.executeWorktreeMerge({ scope: capturedScope, planId, requestId });
        sendJson(res, 200, out);
        return;
      }

      if (method === 'POST' && pathname === '/api/worktrees/prepare-remove') {
        const body = await readBody(false);
        const worktreeId = typeof body.worktreeId === 'string' ? body.worktreeId.trim() : '';
        if (!worktreeId) {
          sendJson(res, 400, { error: '请指定 worktreeId' });
          return;
        }
        const plan = await hub.prepareWorktreeRemove({ scope: capturedScope, worktreeId });
        sendJson(res, 200, plan);
        return;
      }

      if (method === 'POST' && pathname === '/api/worktrees/remove') {
        const body = await readBody(false);
        const planId = typeof body.planId === 'string' ? body.planId.trim() : '';
        const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
        if (!planId || !requestId) {
          sendJson(res, 400, { error: '请提供 planId 和 requestId' });
          return;
        }
        const out = await hub.executeWorktreeRemove({ scope: capturedScope, planId, requestId });
        sendJson(res, 200, out);
        return;
      }

      // ── Git Review & Commit ───────────────────────────────────────────────
      if (pathname === '/api/git/presence' && method === 'POST' && !room.isExecutionAvailable()) {
        await readBody(false);
        hub.setGitPanelVisible(view, false);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (pathname.startsWith('/api/git/')) {
        const targetRoot = runtime.getRoomExecutionRootState(room, true);
        const reviewer = room.getCommitReviewer();
        if (
          await handleGitRoute(
            targetRoot.git,
            {
              method,
              pathname,
              searchParams: parsedUrl.searchParams,
              view,
              sessionId: expected || capturedScope.sessionId,
              epoch: capturedScope.epoch,
              reviewer: reviewer && { id: reviewer.id, name: reviewer.name },
              refine: (id, patch) => hub.refineCommit(room, id, patch),
              readBody: () => readBody(!gitRead),
              checkRoom: () => checkRoom(!gitRead),
              setPanelVisible: (v, visible) => hub.setGitPanelVisible(v, visible, runtime.id, targetRoot.id),
              sendJson,
            },
            res,
          )
        ) {
          return;
        }
      }

      // ── State & Metadata ──────────────────────────────────────────────────
      if (method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, hub.getSnapshotFor(runtime, room, capturedScope.epoch));
        return;
      }

      if (method === 'GET' && pathname === '/api/doctor') {
        const reports = await runtime.runDoctor(room);
        sendJson(res, 200, {
          reports: reports.map((r) => ({ agent: sanitizeAgentForClient(r.agent), health: r.health })),
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/providers') {
        const provCwd = room.isExecutionAvailable() ? runtime.getRoomExecutionRootState(room, false).cwd : runtime.cwd;
        const fresh = parsedUrl.searchParams.get('fresh') === '1';
        const providers = await hub.getProvidersWithStatus(runtime, provCwd, { fresh });
        sendJson(res, 200, { providers, localToolsAvailable: !remote });
        return;
      }

      if (method === 'GET' && pathname === '/api/ledger') {
        sendJson(res, 200, { ledger: room.getDecisionLedger() ?? null });
        return;
      }

      if (method === 'POST' && pathname === '/api/ledger/pin') {
        const pinnedBrief = room.pinDecisionLedgerToBrief();
        if (pinnedBrief === null) {
          sendJson(res, 404, { error: '当前会话尚无结构化决策账本' });
          return;
        }
        hub.broadcastStateSync(runtime, false, room);
        sendJson(res, 200, {
          pinnedBrief,
          ledger: room.getDecisionLedger() ?? null,
        });
        return;
      }

      if (method === 'DELETE' && pathname === '/api/ledger') {
        room.clearDecisionLedger();
        hub.broadcastStateSync(runtime, false, room);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === '/api/memory/entries' && (method === 'GET' || method === 'POST')) {
        const root = room.getExecutionRootId();
        if (room.strictBlind) throw new RequestError(409, '严格盲发期间暂停记忆管理');
        if (method === 'POST') {
          const body = await readBody(true);
          if (body.workspaceId !== runtime.id || body.root !== root || body.sessionId !== room.sessionId ||
              room.strictBlind || body.action === 'propose') throw new RequestError(409, '讨论室或工作区已变化');
          const msg = typeof body.messageId === 'string' ? room.getMessages().find(m => m.id === body.messageId) : undefined;
          if (body.messageId !== undefined && (!msg || !['user','agent'].includes(msg.role) ||
              msg.meta?.status || (msg.meta?.quote as { origin?: unknown } | undefined)?.origin || msg.phase === 'roundtable:aside' ||
              msg.meta?.compactionOutput || body.action !== 'create')) throw new RequestError(409, '消息不可用');
          const changed = changeMemory(runtime.cwd, root, body as unknown as MemoryInput,
            msg ? evidence(room.sessionId, msg) : undefined);
          let entry;
          if (changed && body.action === 'create') {
            const latest = readMemories(runtime.cwd)
              .list(root)
              .filter(e => e.status === 'active')
              .sort((a, b) => b.updatedAt - a.updatedAt)[0];
            if (latest) entry = latest;
          }
          if (changed) hub.broadcastStateSync(runtime);
          sendJson(res, 200, entry ? { changed, entry } : { changed });
          return;
        }
        const store = readMemories(runtime.cwd);
        const id = parsedUrl.searchParams.get('source');
        if (id) {
          const item = store.entries.get(id);
          const record = item?.root === root && item.source && readEvidence(runtime.cwd, { ...item.source }, true);
          if (!record) throw new RequestError(409, '来源已删除或变更');
          sendJson(res, 200, { text: record.content, author: record.senderName });
          return;
        }
        const q = parsedUrl.searchParams.get('q')?.toLowerCase().trim();
        const offset = Math.max(0, Number(parsedUrl.searchParams.get('offset')) || 0);
        const entries = store.list(root).filter(e => e.status !== 'rejected' &&
          (!q || [e.id,e.content,e.reason,e.invalidationCondition,...e.topics,...e.files].join(' ').toLowerCase().includes(q)));
        entries.sort((a,b) => Number(b.status === 'candidate') - Number(a.status === 'candidate') ||
          b.updatedAt - a.updatedAt);
        sendJson(res, 200, { entries: entries.slice(offset, offset + 30).map(e => ({
          ...e, stale: !!e.source && e.status === 'active' && !readEvidence(runtime.cwd, e.source),
        })), total: entries.length, root });
        return;
      }

      if (method === 'GET' && pathname === '/api/memory') {
        sendJson(res, 200, {
          memory: loadProjectMemory(runtime.cwd, parsedUrl.searchParams.has('full') ? { fresh: true, full: true } : {}),
          enabled: room.isProjectMemoryEnabled(),
        });
        return;
      }

      if (method === 'PUT' && pathname === '/api/memory') {
        const body = await readBody(true);
        if (typeof body.content !== 'string') {
          sendJson(res, 400, { error: 'content 必须是字符串' });
          return;
        }
        const content = body.content;
        const memory = withMemoryLock(getProjectMemoryPath(runtime.cwd), () => {
          if (view || body.baseContent !== undefined || body.workspaceId !== undefined || body.baseRevision !== undefined) {
            if (body.workspaceId !== runtime.id) throw new RequestError(409, '项目已切换，请回到原项目保存记忆。');
            const current = loadProjectMemory(runtime.cwd, { fresh: true });
            const changed = body.baseRevision !== undefined ? body.baseRevision !== (current.revision ?? null)
              : current.truncated || current.content !== body.baseContent || (current.updatedAt ?? null) !== body.baseUpdatedAt;
            if (changed) throw new RequestError(409, '项目记忆已变化，草稿已保留。请核对最新内容后再编辑。', 'MEMORY_CHANGED');
          }
          return saveProjectMemory(runtime.cwd, content);
        });
        hub.broadcastStateSync(runtime);
        sendJson(res, 200, { memory, enabled: room.isProjectMemoryEnabled() });
        return;
      }

      if (method === 'POST' && pathname === '/api/memory/promote') {
        const promoted = room.promoteLedgerToProjectMemory();
        if (!promoted) {
          sendJson(res, 404, { error: '当前会话尚无结构化决策账本' });
          return;
        }
        hub.broadcastStateSync(runtime);
        sendJson(res, 200, {
          memory: promoted.snapshot,
          addedCount: promoted.addedCount,
          enabled: room.isProjectMemoryEnabled(),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/memory/toggle') {
        const body = await readBody(true);
        if (typeof body.enabled !== 'boolean') {
          sendJson(res, 400, { error: 'enabled 必须是布尔值' });
          return;
        }
        room.setProjectMemoryEnabled(body.enabled);
        hub.broadcastStateSync(runtime, false, room);
        sendJson(res, 200, { enabled: room.isProjectMemoryEnabled() });
        return;
      }

      if (method === 'GET' && pathname === '/api/export') {
        const md = room.exportMarkdown();
        const filename = `${room.sessionId}.md`;
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Cache-Control': 'no-store',
        });
        res.end(md);
        return;
      }

      // ── Room Actions ──────────────────────────────────────────────────────
      if (pathname === '/api/room-messages' && (method === 'GET' || method === 'POST')) {
        if (!view || !headerWorkspace || !expected || headerEpoch === undefined) {
          throw new RequestError(409, '请刷新页面后从当前讨论室操作。');
        }
        if (method === 'GET') {
          sendJson(res, 200, parsedUrl.searchParams.get('receipts') === '1' ?
            runtime.messenger.receipts(room) : runtime.messenger.list(room));
        } else {
          const body = await readBody(true);
          try {
            sendJson(res, 200, runtime.messenger.handle(room, body));
          } finally {
            runtime.releaseIdle();
          }
        }
        return;
      }

      const imageRoute = /^\/api\/images\/([a-f0-9-]+)\/([0-3])$/.exec(pathname);
      if (method === 'GET' && imageRoute) {
        checkRoom();
        const message = room.getMessages().find(m => m.id === imageRoute[1] && (m.role === 'user' || m.phase === 'verify:report'));
        const image = message?.images?.[Number(imageRoute[2])];
        if (!image) throw new RequestError(404, '图片不存在。');
        let bytes;
        try { bytes = readImage(runtime.cwd, image).bytes; }
        catch { throw new RequestError(404, '图片不可用。'); }
        res.writeHead(200, {
          'Content-Type': image.mime, 'Content-Length': bytes.length, 'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
        });
        res.end(bytes);
        return;
      }

      const attachRoute = /^\/api\/attachments\/([a-f0-9-]+)\/([0-5])$/.exec(pathname);
      if (method === 'GET' && attachRoute) {
        checkRoom();
        const message = room.getMessages().find(m => m.id === attachRoute[1] && m.role === 'user');
        const attachment = message?.attachments?.[Number(attachRoute[2])];
        if (!attachment) throw new RequestError(404, '附件不存在。');
        let bytes;
        try { bytes = readAttachment(runtime.cwd, attachment).bytes; }
        catch { throw new RequestError(404, '附件不可用。'); }
        const encodedName = encodeURIComponent(attachment.name);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodedName}`,
          'Content-Length': bytes.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Cross-Origin-Resource-Policy': 'same-origin',
        });
        res.end(bytes);
        return;
      }

      const imagePost = pathname === '/api/message/images';
      const attachPost = pathname === '/api/message/attachments';
      const uploadPost = imagePost || attachPost;
      if (method === 'POST' && (pathname === '/api/message' || uploadPost)) {
        // Upload endpoints need room for base64 expansion (12 MiB for images, 30 MiB for arbitrary attachments).
        const maxBody = attachPost ? 30 * 1024 * 1024 : imagePost ? 12 * 1024 * 1024 : undefined;
        const { images: uploads, attachments: rawAttachments, ...body } = await readJsonBody(req, maxBody);
        checkRoom(true);
        if (uploadPost && Buffer.byteLength(JSON.stringify(body)) > 1_048_576) {
          throw new RequestError(413, '消息正文过长。');
        }
        const images = imagePost || (uploads !== undefined && (!Array.isArray(uploads) || uploads.length > 0))
          ? parseImages(uploads)
          : undefined;
        const attachments = rawAttachments !== undefined && (!Array.isArray(rawAttachments) || rawAttachments.length > 0)
          ? parseAttachments(rawAttachments)
          : undefined;
        if (attachPost && !images?.length && !attachments?.length) {
          throw new AttachmentInputError('请至少添加一个文件或图片。');
        }
        const combinedBytes =
          (images?.reduce((n, i) => n + i.size, 0) ?? 0) +
          (attachments?.reduce((n, a) => n + a.size, 0) ?? 0);
        if (combinedBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
          throw new AttachmentInputError('单条消息所有附件合计不能超过 20 MB。');
        }
        const text =
          (typeof body.text === 'string' ? body.text.trim() : '') ||
          (attachments?.length ? '请查看附件。' : images?.length ? '请查看附图。' : '');
        if (!text) {
          sendJson(res, 400, { error: '消息内容不能为空' });
          return;
        }
        const requestedMode =
          body.mode === 'auto' || body.mode === 'inbox'
            ? 'auto'
            : body.mode === 'steer' || body.steer === true
              ? 'steer'
              : 'auto';
        const priority = body.priority === 'urgent' ? 'urgent' : 'normal';
        const { expectedAgentId, expectedTurnId } = body;
        for (const value of [expectedAgentId, expectedTurnId]) {
          if (value !== undefined && (typeof value !== 'string' || !value)) throw new RequestError(400, '接收对象无效');
        }
        const id = body.clientRequestId;
        if (id !== undefined && (typeof id !== 'string' || !id.trim() || id.length > 128)) {
          sendJson(res, 400, { error: 'clientRequestId 无效' });
          return;
        }
        if (body.sessionId !== undefined && body.sessionId !== room.sessionId) {
          sendJson(res, 409, { error: '会话已经切换，请检查发送目标。', code: 'VIEW_CHANGED' });
          return;
        }
        const branchRefInput = normalizeBranchRefInput(body.branchRef);
        const group = body.branchRefs === undefined ? undefined : normalizeBranchRefs(body.branchRefs);
        if (group && branchRefInput) throw new RequestError(400, '请仅指定一种分支引用。');
        const key = id ? JSON.stringify([runtime.id, room.sessionId, id]) : '';
        const digest = key
          ? createHash('sha256').update(JSON.stringify([text, requestedMode, priority, body.quote, group ?? branchRefInput, expectedAgentId, expectedTurnId,
              images?.map(image => image.hash), attachments?.map(a => a.hash)])).digest('hex')
          : '';
        const previous = admissions.get(key);
        if (previous) {
          if (previous.digest !== digest) throw new TaskNotAcceptedError('同一请求编号不能用于不同消息。');
          sendJson(res, 202, previous.receipt);
          return;
        }
        const quote = resolveQuote(room, body.quote, text, runtime.messenger,
          (workspaceId, sessionId) => hub.resolveQuoteRoom(capturedScope, workspaceId, sessionId));
        const refPrompt = formatUserMessagePayload(text, { quote });
        const groupRefs = group && resolveBranchGroup(room, group, sid => runtime.loadCommittedSessionRecord(sid),
          runtime.listSessionSummariesForLineage(), refPrompt).refs;
        const branchRef = resolveBranchRef(room, branchRefInput, refPrompt, {
          loadSourceRecord: (sid) => runtime.loadCommittedSessionRecord(sid),
          listSummaries: () => runtime.listSessionSummariesForLineage(),
        });
        const { completion, ...routes } = room.acceptUserMessage(text, {
          mode: requestedMode, priority, quote, branchRef: groupRefs ?? branchRef, images, attachments,
          expectedAgentId: expectedAgentId as string | undefined,
          expectedTurnId: expectedTurnId as string | undefined,
        });
        const receipt = {
          ok: true,
          mode: requestedMode,
          ...(quote?.truncated && { quoteTruncated: true }),
          ...((branchRef?.truncated || groupRefs?.some(ref => ref.truncated)) && { branchRefTruncated: true }),
          steered: requestedMode === 'steer',
          ...routes,
          clientRequestId: id,
        };
        if (key) {
          admissions.set(key, { digest, receipt });
          if (admissions.size > 2048) admissions.delete(admissions.keys().next().value!);
        }
        sendJson(res, 202, receipt);
        runtime.track(room, completion, (err) => {
          if (err instanceof TaskNotAcceptedError && admissions.get(key)?.receipt === receipt) admissions.delete(key);
          const reason = err instanceof Error ? err.message : String(err);
          const display = err instanceof TaskNotAcceptedError
            ? `这条消息没有被接受，请重新发送：「${text.length > 200 ? `${text.slice(0, 200)}…` : text}」\n原因：${reason}`
            : reason;
          room.emitExternalNotice?.(display, 'error');
        });
        return;
      }

      if (pathname === '/api/workflows/sources' && method === 'GET') {
        if (room.strictBlind) throw new RequestError(409, '严格盲发期间暂不提取讨论。');
        sendJson(res, 200, { sessionId: room.sessionId, steps: workflowOutline(room.getMessages(), room.getTurns()) });
        return;
      }
      if (pathname === '/api/workflows' && method === 'GET') {
        const progress = room.getWorkflowProgress();
        const members = room.workflowMembers().map(({ id, name }) => ({ id, name }));
        sendJson(res, 200, {
          ...(progress ? {
            progress,
            launch: room.getMessages().findLast(m => m.phase === 'workflow:call' && m.meta?.runId === progress.runId),
          } : {}),
          workflowVersion: 3,
          callBudget: room.getConfig().maxTurnsPerWave ?? 0,
          verifiers: room.getAvailableVerifiers().filter(v => v.readOnly).map(({ id, name, command }) => ({ id, name, command })),
          edgeRules: true,
          items: new WorkflowLibrary(runtime.cwd).list(),
          members, presets: workflowPresets(),
        });
        return;
      }
      if (pathname === '/api/workflows' && method === 'POST') {
        const body = await readBody(true);
        const library = new WorkflowLibrary(runtime.cwd);
        if (body.action === 'preview') {
          sendJson(res, 200, { targets: previewBranches(body) });
        } else if (body.action === 'decide') {
          room.decideWorkflow(body);
          sendJson(res, 200, { ok: true });
        } else if (body.action === 'run') {
          requireIdleRoom();
          const flow = library.get(body.id, body.revision);
          if (flow.iteration && body.workflowVersion !== 3) throw new WorkflowError('工作流包含循环设置，请刷新页面。', 409);
          const iteration = body.iteration === undefined ? flow.iteration : body.iteration === null ? undefined
            : compileWorkflow({ ...flow, iteration: body.iteration }).iteration;
          if (iteration?.evaluation === 'verifier' && body.confirmVerifier !== iteration.verifierId) {
            throw new WorkflowError('请核对本次运行的工作区验证器。');
          }
          startProtocol(res, () => room.runWorkflow({ ...flow, iteration }, typeof body.topic === 'string' ? body.topic : ''));
        } else if (body.action === 'save') {
          if (body.id !== undefined && body.workflowVersion !== 3 && library.get(body.id, body.revision).iteration) {
            throw new WorkflowError('请刷新页面以保留循环设置。', 409);
          }
          sendJson(res, 200, { item: library.save(body) });
        } else if (body.action === 'remove') {
          library.remove(body.id, body.revision);
          sendJson(res, 200, { ok: true });
        } else throw new RequestError(400, '未知工作流操作。');
        return;
      }

      if (method === 'POST' && pathname === '/api/goal/accept') {
        const body = await readBody(true);
        const proposalId = typeof body.proposalId === 'string' ? body.proposalId.trim() : '';
        if (!proposalId) {
          sendJson(res, 400, { error: '缺少 proposalId' });
          return;
        }
        requireIdleRoom();
        const overrides = {
          ...(typeof body.title === 'string' && body.title.trim() ? { title: body.title.trim() } : {}),
          ...(typeof body.goal === 'string' && body.goal.trim() ? { goal: body.goal.trim() } : {}),
          ...(typeof body.leadId === 'string' && body.leadId.trim() ? { leadId: body.leadId.trim() } : {}),
          ...(Array.isArray(body.memberIds) ? { memberIds: body.memberIds.map(String) } : {}),
          preMortem: body.preMortem === true,
          ...(typeof body.allowWrite === 'boolean' ? { allowWrite: body.allowWrite } : {}),
          ...(typeof body.verifierId === 'string' ? { verifierId: body.verifierId.trim() || undefined } : {}),
          ...(typeof body.maxTurns === 'number' ? { maxTurns: body.maxTurns } : {}),
          ...(typeof body.maxDurationMinutes === 'number' ? { maxDurationMinutes: body.maxDurationMinutes } : {}),
          ...(typeof body.initialNote === 'string' && body.initialNote.trim() ? { initialNote: body.initialNote.trim() } : {}),
        };
        startProtocol(res, () => room.acceptGoalProposal(proposalId, overrides));
        return;
      }

      if (method === 'POST' && pathname === '/api/goal/dismiss') {
        const body = await readBody(false);
        const proposalId = typeof body.proposalId === 'string' ? body.proposalId.trim() : undefined;
        room.dismissGoalProposal(proposalId);
        sendJson(res, 200, { ok: true, goal: room.getGoalSnapshot() });
        return;
      }

      if (method === 'POST' && pathname === '/api/goal/start') {
        const body = await readBody(true);
        const goalText = typeof body.goal === 'string' ? body.goal.trim() : '';
        if (body.sessionId !== undefined && body.sessionId !== room.sessionId) throw new RequestError(409, '讨论室已切换');
        if (['paused', 'running'].includes(room.getGoalSnapshot().activeGoal?.status ?? ''))
          throw new RequestError(409, '请先结束当前目标。');
        if (!goalText) {
          sendJson(res, 400, { error: '请填写自主推进目标' });
          return;
        }
        requireIdleRoom();
        startProtocol(res, () =>
          room.startGoal({
            title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : goalText.slice(0, 40),
            goal: goalText,
            leadId: typeof body.leadId === 'string' ? body.leadId.trim() : '',
            memberIds: Array.isArray(body.memberIds) ? body.memberIds.map(String) : undefined,
            preMortem: body.preMortem === true,
            allowWrite: body.allowWrite === true,
            verifierId: typeof body.verifierId === 'string' && body.verifierId.trim() ? body.verifierId.trim() : undefined,
            maxTurns: typeof body.maxTurns === 'number' ? body.maxTurns : undefined,
            maxDurationMinutes: typeof body.maxDurationMinutes === 'number' ? body.maxDurationMinutes : undefined,
            metricName: typeof body.metricName === 'string' && body.metricName.trim() ? body.metricName.trim() : undefined,
            metricDirection: body.metricDirection === 'min' ? 'min' : body.metricDirection === 'max' ? 'max' : undefined,
            targetScore: typeof body.targetScore === 'number' ? body.targetScore : undefined,
            baselineLocalScore: typeof body.baselineLocalScore === 'number' ? body.baselineLocalScore : undefined,
            baselineExternalScore: typeof body.baselineExternalScore === 'number' ? body.baselineExternalScore : undefined,
            initialNote: typeof body.initialNote === 'string' ? body.initialNote : undefined,
          }),
        );
        return;
      }

      if (method === 'POST' && pathname === '/api/goal/receipt') {
        const body = await readBody(true);
        const expId = typeof body.expId === 'string' ? body.expId.trim() : '';
        const score = typeof body.score === 'string' && body.score.trim() ? Number(body.score) : body.score;
        const auto = body.autoResume === true;
        const manual = body.resume === true;
        if (!expId || typeof score !== 'number' || !Number.isFinite(score) || (auto && manual)) {
          throw new RequestError(400, '请指定有效的实验 ID、分数和唯一续跑方式。');
        }
        if ((auto || body.goalId !== undefined) && (typeof body.goalId !== 'string' || !body.goalId.trim())) {
          throw new RequestError(400, '自动续跑须提供目标 ID。');
        }
        if (body.sessionId !== undefined && body.sessionId !== room.sessionId) throw new RequestError(409, '讨论室已切换。');
        const root = runtime.getRoomExecutionRootState(room, true);
        const input = {
          expId, score, goalId: typeof body.goalId === 'string' ? body.goalId : undefined,
          label: typeof body.label === 'string' ? body.label : undefined,
          note: typeof body.note === 'string' ? body.note : undefined,
          receiptId: typeof body.receiptId === 'string' ? body.receiptId : undefined,
          evidence: sanitizeEvidence(body.evidence, root.cwd),
        };
        const busy = room.isBusy || root.git.isWriteBusy || root.coordinator.isExclusiveBusy();
        const outcome = room.recordGoalExternalReceipt(input, { auto, busy });
        if (auto) {
          const reason = outcome.autoResumeSkippedReason;
          if (!reason) {
            runtime.track(room, room.resumeGoal(), err => room.emitExternalNotice(String(err), 'error'));
          }
          sendJson(res, 200, { ok: true, outcome, autoResumed: !reason, autoResumeSkippedReason: reason, goal: room.getGoalSnapshot() });
          return;
        }
        if (manual && !outcome.duplicate && room.getGoalSnapshot().activeGoal?.status === 'paused' && !busy) {
          const addTurns = typeof body.addTurns === 'number' ? body.addTurns : undefined;
          const addMinutes = typeof body.addMinutes === 'number' ? body.addMinutes : undefined;
          startProtocol(res, () => room.resumeGoal({ addTurns, addMinutes }));
          return;
        }
        sendJson(res, 200, { ok: true, outcome, autoResumed: false,
          autoResumeSkippedReason: outcome.duplicate ? 'duplicate' : manual && busy ? 'room_busy' : undefined,
          goal: room.getGoalSnapshot() });
        return;
      }

      if (method === 'POST' && pathname === '/api/goal/experiment/promote') {
        const body = await readBody(true);
        const expId = typeof body.expId === 'string' ? body.expId.trim() : '';
        if (!expId) {
          sendJson(res, 400, { error: '缺少 expId' });
          return;
        }
        const result = await room.promoteGoalExperiment(expId);
        if (!result.ok) {
          sendJson(res, 409, { error: result.reason || '合并实验到主线失败', goal: room.getGoalSnapshot() });
          return;
        }
        runtime.invalidateAllGit('experiment_promoted');
        sendJson(res, 200, { ok: true, result, goal: room.getGoalSnapshot() });
        return;
      }

      if (method === 'POST' && pathname === '/api/goal/experiment/reject') {
        const body = await readBody(false);
        const expId = typeof body.expId === 'string' ? body.expId.trim() : '';
        if (!expId) {
          sendJson(res, 400, { error: '缺少 expId' });
          return;
        }
        await room.rejectGoalExperiment(expId, typeof body.reason === 'string' ? body.reason : undefined);
        sendJson(res, 200, { ok: true, goal: room.getGoalSnapshot() });
        return;
      }

      if (method === 'GET' && pathname === '/api/goal/experiment/diff') {
        const expId = parsedUrl.searchParams.get('expId')?.trim() || '';
        if (!expId) {
          sendJson(res, 400, { error: '缺少 expId' });
          return;
        }
        const diffRes = await room.getGoalExperimentDiff(expId);
        if (!diffRes.ok) {
          sendJson(res, 404, { error: diffRes.error || '无法读取实验差异' });
          return;
        }
        sendJson(res, 200, diffRes);
        return;
      }

      if (method === 'POST' && pathname === '/api/goal/pause') {
        const body = await readBody(false);
        const paused = room.pauseGoal(body.immediate === true);
        sendJson(res, 200, { ok: paused, goal: room.getGoalSnapshot() });
        return;
      }

      if (method === 'POST' && pathname === '/api/goal/resume') {
        const body = await readBody(false);
        requireIdleRoom();
        const note = typeof body.note === 'string' ? body.note : undefined;
        const addTurns = typeof body.addTurns === 'number' ? body.addTurns : undefined;
        const addMinutes = typeof body.addMinutes === 'number' ? body.addMinutes : undefined;
        startProtocol(res, () => room.resumeGoal({ note, addTurns, addMinutes }));
        return;
      }

      if (method === 'POST' && pathname === '/api/goal/stop') {
        const stopped = room.stopGoal();
        sendJson(res, 200, { ok: stopped, goal: room.getGoalSnapshot() });
        return;
      }

      if (method === 'POST' && pathname === '/api/roundtable') {
        const body = await readBody(true);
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
        const verifierId =
          typeof body.verifierId === 'string' && body.verifierId.trim() ? body.verifierId.trim() : undefined;
        if (
          verifierId &&
          verifierId !== 'none' &&
          !room.getAvailableVerifiers().some((v) => v.id === verifierId)
        ) {
          throw new RequestError(400, `未找到可用的验证器：${verifierId}`);
        }
        room.protocolRoster('roundtable');
        startProtocol(res, () =>
          room.runRoundtable(topic, {
            crossRounds,
            synthesizerId,
            strict,
            ...(verifierId !== undefined ? { verifierId } : {}),
          }),
        );
        return;
      }

      if (method === 'POST' && pathname === '/api/vote') {
        const body = await readBody(true);
        const question = typeof body.question === 'string' ? body.question.trim() : '';
        const optionsList = Array.isArray(body.options)
          ? body.options.map((o) => String(o).trim()).filter(Boolean)
          : [];
        if (!question || optionsList.length < 2) {
          sendJson(res, 400, { error: '投票需要问题和至少 2 个选项' });
          return;
        }
        requireIdleRoom();
        room.protocolRoster('vote');
        startProtocol(res, () => room.runVote(question, optionsList));
        return;
      }

      if (method === 'GET' && pathname === '/api/verifiers') {
        sendJson(res, 200, { verifiers: room.getAvailableVerifiers() });
        return;
      }

      if (method === 'POST' && pathname === '/api/verify') {
        const body = await readBody(true);
        const verifierId = typeof body.verifierId === 'string' ? body.verifierId.trim() : '';
        if (!verifierId) {
          sendJson(res, 400, { error: '请指定已注册或自动探测的 verifierId（禁止执行未注册的任意命令）' });
          return;
        }
        const registered = room.getAvailableVerifiers().find((v) => v.id === verifierId);
        if (!registered) {
          sendJson(res, 400, { error: `未找到可用的验证器：${verifierId}` });
          return;
        }
        requireIdleRoom();
        startProtocol(res, () => room.runVerification(verifierId));
        return;
      }

      if (method === 'POST' && pathname === '/api/summarize') {
        const body = await readBody(true);
        requireIdleRoom();
        const agentId = typeof body.agentId === 'string' ? body.agentId : undefined;
        startProtocol(res, () => room.summarize(agentId));
        return;
      }

      if (method === 'POST' && pathname === '/api/compact') {
        const body = await readBody(true);
        requireIdleRoom();
        const agentId = typeof body.agentId === 'string' ? body.agentId : undefined;
        startProtocol(res, () => room.compactSession(agentId));
        return;
      }

      const checkpointDiffMatch = method === 'GET' ? /^\/api\/checkpoints\/([^/]+)\/diff$/.exec(pathname) : null;
      if (checkpointDiffMatch?.[1]) {
        const turnId = decodeURIComponent(checkpointDiffMatch[1]);
        const diffRes = room.getCheckpointDiffResult(turnId);
        if (!diffRes.ok) {
          sendJson(res, diffRes.status, { error: diffRes.error, code: diffRes.code });
          return;
        }
        sendJson(res, 200, diffRes.report);
        return;
      }

      const checkpointRollbackMatch =
        method === 'POST' ? /^\/api\/checkpoints\/([^/]+)\/rollback$/.exec(pathname) : null;
      if (checkpointRollbackMatch?.[1]) {
        const body = await readBody(true);
        const turnId = decodeURIComponent(checkpointRollbackMatch[1]);
        // Preserve attribution errors even while busy. rollbackTurn validates the manifest under the lease.
        const attrCheck = room.checkTurnCheckpointAttribution(turnId);
        if (!attrCheck.ok) {
          sendJson(res, 409, { error: attrCheck.error, code: attrCheck.code });
          return;
        }
        const targetRoot = runtime.getRoomExecutionRootState(room, true);
        if (runtime.isExecutionRootBusy(targetRoot.id) || targetRoot.git.isWriteBusy || targetRoot.coordinator.hasActiveWork()) {
          throw new RequestError(409, '当前执行目录仍有会话或 Git 写入操作在运行，暂时无法回滚工作区。');
        }
        const force = body.force === true;
        const result = room.rollbackCheckpoint(turnId, force);
        if (!result.ok) {
          sendJson(res, result.status, {
            error: result.error,
            ...(result.code ? { code: result.code } : {}),
            ...(result.conflicts ? { conflicts: result.conflicts } : {}),
          });
          return;
        }
        hub.broadcastStateSync(runtime, false, room);
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/stop') {
        const body = await readBody(false);
        if (body.runId !== undefined && (!room.getWorkflowProgress() || room.getWorkflowProgress()?.runId !== body.runId)) {
          throw new RequestError(409, '该工作流已结束，未中止其他任务。');
        }
        const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
        const turnId = typeof body.turnId === 'string' && body.turnId.trim() ? body.turnId.trim() : undefined;
        const aborted = runtime.stop(room, agentId || turnId ? { agentId, turnId } : undefined);
        sendJson(res, 200, { aborted, ...(agentId ? { agentId } : {}), ...(turnId ? { turnId } : {}) });
        return;
      }

      if (method === 'POST' && (pathname === '/api/reanswer' || pathname === '/api/compare-replies')) {
        const body = await readBody(true);
        requireIdleRoom();
        if (body.sessionId !== undefined && body.sessionId !== room.sessionId) throw new RequestError(409, '会话已切换。');
        const seq = body.replyToSeq;
        if (typeof seq !== 'number' || !Number.isSafeInteger(seq)) throw new RequestError(400, '请选择原提问。');
        if (pathname === '/api/reanswer') {
          const id = body.agentId;
          if (typeof id !== 'string') throw new RequestError(400, '请选择再答成员。');
          startProtocol(res, () => room.reanswer(seq, id));
        } else {
          const ids = body.messageSeqs;
          if (!Array.isArray(ids) || ids.length > 6 || !ids.every(Number.isSafeInteger)) throw new RequestError(400, '请选择有效回答。');
          const pendingComparison = room.compareReplies(seq, ids,
            typeof body.analystAgentId === 'string' ? body.analystAgentId : undefined, body.forceRefresh === true);
          // Only an actual adapter call owns a wave. Release busy views and queued mail on settlement.
          if (room.isBusy) runtime.track(room, pendingComparison, () => { /* Errors go to the HTTP caller. */ });
          const comparison = await pendingComparison;
          checkRoom();
          sendJson(res, 200, { ok: true, comparison });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/continue') {
        const body = await readBody(true);
        requireIdleRoom();
        const agentIds = Array.isArray(body.agentIds)
          ? body.agentIds.map((x) => String(x).trim()).filter(Boolean)
          : undefined;
        room.validateContinue(
          agentIds,
          typeof body.replyToSeq === 'number' ? body.replyToSeq : undefined,
          typeof body.messageId === 'string' ? body.messageId : undefined,
        );
        startProtocol(res, () => room.continuePendingTargets(agentIds));
        return;
      }

      // ── Agent & Config Mutation ───────────────────────────────────────────
      if (method === 'POST' && pathname === '/api/agents/discover-cli') {
        const body = await readBody(false);
        sendJson(res, 200, hub.discoverCli(body, VALID_ADAPTER_KINDS));
        return;
      }

      if (method === 'POST' && pathname === '/api/agents/test') {
        const body = await readBody(false);
        const testCwd = room.isExecutionAvailable() ? runtime.getRoomExecutionRootState(room, false).cwd : runtime.cwd;
        const health = await hub.testAgentConnection(runtime, body, VALID_ADAPTER_KINDS, testCwd);
        const isApi = body.adapter === 'openai-api' || body.adapter === 'anthropic-api';
        if (isApi) {
          sendJson(res, 200, { health });
          return;
        }
        const discovery = hub.discoverCli({ adapter: body.adapter, command: body.command }, VALID_ADAPTER_KINDS);
        sendJson(res, 200, {
          health,
          normalizedCommand: discovery.normalizedCommand,
          candidates: discovery.candidates,
          guidance: discovery.guidance,
          localToolsAvailable: discovery.localToolsAvailable,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/agents') {
        const body = await readBody(false);
        try {
          const created = hub.createAgent(body, room, {
            normalizeAgentId,
            normalizeAliases,
            normalizeExtraArgs,
            validAdapters: VALID_ADAPTER_KINDS,
          });
          const hookScope = body.hookScope === 'workspace' || body.hookScope === 'global' ? body.hookScope : undefined;
          const hookInstall =
            body.installHooks === true && (created.adapter === 'codex' || created.adapter === 'agy')
              ? runtime.installAgentHooks(created.adapter, hookScope, created.env, room)
              : undefined;
          sendJson(res, 201, {
            agent: sanitizeAgentForClient(created),
            ...(hookInstall ? { hookInstall } : {}),
          });
        } catch (err) {
          if (err instanceof RequestError) throw err;
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/hooks/install') {
        if (hub.isRemote) {
          sendJson(res, 403, { error: '远程监听模式下禁止写入本机 Hook 配置。' });
          return;
        }
        const body = await readBody(true);
        const scope = body.scope === 'workspace' || body.scope === 'global' ? body.scope : undefined;
        let agent: AgentConfig | undefined;
        const rawAgentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
        if (rawAgentId) {
          agent = hub.getAgentById(rawAgentId);
          if (!agent) {
            sendJson(res, 404, { error: '未找到指定智能体' });
            return;
          }
        }
        const adapter =
          agent?.adapter ??
          (typeof body.adapter === 'string' && VALID_ADAPTER_KINDS.has(body.adapter as AdapterKind)
            ? (body.adapter as AdapterKind)
            : null);
        if (!adapter) {
          sendJson(res, 400, { error: '请提供有效的 agentId 或 adapter 参数' });
          return;
        }
        const result = runtime.installAgentHooks(adapter, scope, agent?.env, room);
        if (!result.ok) {
          sendJson(res, result.error === 'REMOTE_FORBIDDEN' ? 403 : 400, {
            error: result.error || result.message,
            result,
          });
          return;
        }
        const reports = await runtime.runDoctor(room);
        sendJson(res, 200, { ok: true, result, reports });
        return;
      }

      const toggleMatch = method === 'POST' ? /^\/api\/agents\/([^/]+)\/toggle$/.exec(pathname) : null;
      if (toggleMatch?.[1]) {
        const updated = hub.toggleSharedAgent(decodeURIComponent(toggleMatch[1]));
        if (!updated) {
          sendJson(res, 404, { error: '未找到指定 Agent' });
          return;
        }
        sendJson(res, 200, { agent: sanitizeAgentForClient(updated) });
        return;
      }

      const resetContextMatch = method === 'POST' ? /^\/api\/agents\/([^/]+)\/reset-context$/.exec(pathname) : null;
      if (resetContextMatch?.[1]) {
        await readBody(false);
        const agentId = decodeURIComponent(resetContextMatch[1]);
        const ok = room.resetAgentNativeSession(agentId);
        if (!ok) {
          sendJson(res, 404, { error: '未找到指定 Agent' });
          return;
        }
        hub.broadcastStateSync(runtime, false, room);
        sendJson(res, 200, { ok: true, state: hub.getSnapshotFor(runtime, room, capturedScope.epoch) });
        return;
      }

      const effortMatch = method === 'PATCH' ? /^\/api\/agents\/([^/]+)\/effort$/.exec(pathname) : null;
      if (effortMatch?.[1]) {
        const body = await readBody(false);
        if (body.reasoningEffort === undefined) {
          sendJson(res, 400, { error: '无效的思考强度档位' });
          return;
        }
        const updated = hub.updateAgent(decodeURIComponent(effortMatch[1]),
          { reasoningEffort: body.reasoningEffort }, { normalizeAliases, normalizeExtraArgs });
        if (!updated) {
          sendJson(res, 404, { error: '未找到指定 Agent' });
          return;
        }
        sendJson(res, 200, { agent: sanitizeAgentForClient(updated) });
        return;
      }

      const agentItemMatch = /^\/api\/agents\/([^/]+)$/.exec(pathname);
      if (method === 'PATCH' && agentItemMatch?.[1]) {
        const body = await readBody(false);
        if (
          hub.anyRuntimeBusy &&
          ['command', 'extraArgs', 'apiKey', 'apiBaseUrl'].some((key) => body[key] !== undefined)
        ) {
          throw new RequestError(409, '仍有会话在运行，暂时无法更改模型连接。');
        }
        const updated = hub.updateAgent(decodeURIComponent(agentItemMatch[1]), body, {
          normalizeAliases,
          normalizeExtraArgs,
        });
        if (!updated) {
          sendJson(res, 404, { error: '未找到指定 Agent' });
          return;
        }
        const hookScope = body.hookScope === 'workspace' || body.hookScope === 'global' ? body.hookScope : undefined;
        const hookInstall =
          body.installHooks === true && (updated.adapter === 'codex' || updated.adapter === 'agy')
            ? runtime.installAgentHooks(updated.adapter, hookScope, updated.env, room)
            : undefined;
        sendJson(res, 200, {
          agent: sanitizeAgentForClient(updated),
          ...(hookInstall ? { hookInstall } : {}),
        });
        return;
      }

      if (method === 'DELETE' && agentItemMatch?.[1]) {
        const ok = hub.deleteAgent(decodeURIComponent(agentItemMatch[1]));
        if (!ok) {
          sendJson(res, 404, { error: '未找到指定 Agent' });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'PATCH' && pathname === '/api/config') {
        const body = await readBody(true);
        const cfg = room.getConfig();
        if (body.autoStartGoals !== undefined && typeof body.autoStartGoals !== 'boolean') {
          throw new RequestError(400, '免确认启动设置必须是布尔值。');
        }

        const fallbackTarget = isFallbackTarget(body.fallbackTarget) ? body.fallbackTarget : undefined;
        const maxAutoHops =
          typeof body.maxAutoHops === 'number' &&
          Number.isInteger(body.maxAutoHops) &&
          body.maxAutoHops >= 0 &&
          body.maxAutoHops <= 20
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
        if (body.workspaceConcurrency !== undefined && !isWorkspaceConcurrency(body.workspaceConcurrency)) {
          sendJson(res, 400, { error: 'workspaceConcurrency 必须是 shared 或 serial' });
          return;
        }
        const workspaceConcurrency = isWorkspaceConcurrency(body.workspaceConcurrency)
          ? body.workspaceConcurrency
          : undefined;
        if (
          permissionMode !== undefined &&
          (runtime.anyBusy || runtime.isAnyRootGitWriteBusy || runtime.isAnyRootCoordinatorBusy)
        ) {
          sendJson(res, 409, { error: '当前工作区有模型或 Git 写入正在运行，请先等待完成或点击中止后再切换权限。' });
          return;
        }
        if (workspaceConcurrency !== undefined && workspaceConcurrency !== (cfg.workspaceConcurrency ?? 'serial')) {
          const switchCheck = runtime.canSwitchConcurrencyMode();
          if (runtime.anyBusy || runtime.isAnyRootGitWriteBusy || !switchCheck.ok) {
            sendJson(res, 409, {
              error: !switchCheck.ok
                ? switchCheck.reason
                : '当前工作区有模型或 Git 写入正在运行，请先等待完成或点击中止后再切换并发策略。',
            });
            return;
          }
        }

        const patch: Partial<BrainstormConfig> = {};
        if (workspaceConcurrency !== undefined) patch.workspaceConcurrency = workspaceConcurrency;
        if (fallbackTarget) patch.fallbackTarget = fallbackTarget;
        if (maxAutoHops !== undefined) patch.maxAutoHops = maxAutoHops;
        if (maxTurnsPerWave !== undefined) patch.maxTurnsPerWave = maxTurnsPerWave;
        if (maxWaveTokens !== undefined) patch.maxWaveTokens = maxWaveTokens;
        if (maxWaveDurationMs !== undefined) patch.maxWaveDurationMs = maxWaveDurationMs;
        if (turnTimeoutMs !== undefined) patch.turnTimeoutMs = turnTimeoutMs;
        if (typeof body.autoStartGoals === 'boolean') patch.autoStartGoals = body.autoStartGoals;
        const applyPermission = () => {
          if (permissionMode && room.setPermissionMode(permissionMode)) {
            runtime.resetBindings(room);
            runtime.invalidateAllGit('permission_change');
          }
        };
        if (permissionMode !== undefined) {
          patch.permissionMode = permissionMode;
          patch.allowEdit = permissionMode !== 'read-only';
        }
        try {
          if (Object.keys(patch).length) hub.persistWorkspacePreferences(runtime, patch);
        } catch (error) {
          const rank = { 'read-only': 0, edit: 1, full: 2 };
          if (permissionMode && rank[permissionMode] < rank[cfg.permissionMode]) {
            runtime.permissionSavePending = true;
            applyPermission();
            hub.broadcastStateSync(runtime);
            throw new RequestError(500, '配置保存失败。已临时降低权限，重启后可能恢复原权限，请修复写入权限并重新保存。', 'CONFIG_SAVE_FAILED');
          }
          if (error instanceof RequestError) throw error;
          throw new RequestError(500, '工作区配置保存失败，请检查写入权限和磁盘空间。', 'CONFIG_SAVE_FAILED');
        }
        if (permissionMode) runtime.permissionSavePending = false;
        applyPermission();
        if (workspaceConcurrency !== undefined) {
          runtime.setConcurrencyMode(workspaceConcurrency);
          runtime.workspaceConcurrencyExplicit = true;
          runtime.scheduleConcurrency(room.getExecutionRootId());
        }
        Object.assign(cfg, patch);
        if (typeof body.pinnedBrief === 'string') room.setPinnedBrief(body.pinnedBrief);
        const presetApplied = typeof body.presetId === 'string' && hub.applySharedPreset(body.presetId);
        if (presetApplied) {
          hub.broadcastStateSync();
        } else {
          hub.broadcastStateSync(runtime);
        }
        sendJson(res, 200, { config: { ...cfg, agents: cfg.agents.map((a) => sanitizeAgentForClient(a)) } });
        return;
      }

      // ── Sessions (Scoped to current workspace) ────────────────────────────
      const membersMatch = method === 'PUT' ? /^\/api\/sessions\/([^/]+)\/members$/.exec(pathname) : null;
      if (membersMatch?.[1]) {
        const body = await readBody(true);
        if (!Array.isArray(body.memberIds) || body.memberIds.some((item) => typeof item !== 'string')) {
          sendJson(res, 400, { error: 'memberIds 必须是字符串数组' });
          return;
        }
        const targetId = decodeURIComponent(membersMatch[1]);
        if (runtime.deleting.has(targetId)) {
          sendJson(res, 404, { error: '会话不存在' });
          return;
        }
        const targetRoom = runtime.resolveRoom(targetId);
        if (!targetRoom) {
          sendJson(res, 404, { error: '会话不存在' });
          return;
        }
        const memberIds = body.memberIds.map((item) => item.trim()).filter(Boolean);
        targetRoom.setRoomMembers(memberIds);
        hub.broadcastStateSync(runtime, false, targetRoom);
        runtime.scheduleActivity();
        runtime.releaseIdle();
        sendJson(res, 200, {
          memberIds: targetRoom.getRoomMemberIds(),
          state: hub.getSnapshotFor(runtime, targetRoom, capturedScope.epoch),
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/sessions/search') {
        if (room.strictBlind) throw new RequestError(409, '严格盲发期间暂停全文搜索。');
        const cancel = new AbortController();
        const stop = () => cancel.abort();
        res.once('close', stop);
        try {
          const result = await runtime.store.searchWorkspace(parsedUrl.searchParams.get('q') ?? '', {
            root: room.getExecutionRootId(), signal: cancel.signal,
            visible: id => !runtime.deleting.has(id) && !runtime.rooms.get(id)?.strictBlind,
          });
          checkRoom();
          if (room.strictBlind) throw new RequestError(409, '严格盲发期间暂停全文搜索。');
          sendJson(res, 200, result);
        } catch (err) {
          if (!cancel.signal.aborted) throw err;
        } finally { res.off('close', stop); }
        return;
      }

      if (method === 'GET' && pathname === '/api/sessions/lineage') {
        const lineage = runtime.getLineageTree(room);
        const deadEnds = new Set<string>();
        if (!room.strictBlind) {
          try {
            for (const entry of readMemories(runtime.cwd).list(room.getExecutionRootId())) {
              const id = entry.deadEndRef?.branchSessionId;
              if (entry.status === 'active' && entry.type === 'dead_end' && id) deadEnds.add(id);
            }
          } catch { /* Memory availability must not block navigation. */ }
        }
        sendJson(res, 200, { ok: true, lineage: { ...lineage,
          nodes: lineage.nodes.map(n => deadEnds.has(n.id) ? { ...n, deadEnd: true } : n) } });
        return;
      }

      if (method === 'POST' && pathname === '/api/sessions/lineage/preview') {
        const body = await readBody(false);
        const inputs = normalizeBranchRefs(body.sourceSessionIds, true);
        if (body.anchors !== undefined) {
          for (const anchor of normalizeBranchRefs(body.anchors)) {
            const i = inputs.findIndex(x => x.sessionId === anchor.sessionId);
            if (i < 0) throw new RequestError(400, '分支锚点与所选来源不符。');
            inputs[i] = anchor;
          }
        }
        const result = resolveBranchGroup(room, inputs, sid => runtime.loadCommittedSessionRecord(sid),
          runtime.listSessionSummariesForLineage());
        sendJson(res, 200, { ok: true, ...result, previews: result.previews.map(p =>
          ({ ...p, sourceRunning: runtime.isSessionRunning(p.sourceSessionId) })) });
        return;
      }

      if (method === 'GET' && pathname === '/api/sessions/lineage/preview') {
        const sourceSessionId = parsedUrl.searchParams.get('sourceSessionId')?.trim() ?? '';
        const preview = previewBranchRef(room, sourceSessionId, {
          loadSourceRecord: (sid) => runtime.loadCommittedSessionRecord(sid),
          listSummaries: () => runtime.listSessionSummariesForLineage(),
          isSourceRunning: (sid) => runtime.isSessionRunning(sid),
        });
        sendJson(res, 200, { ok: true, preview });
        return;
      }

      const forkMatch = method === 'POST' ? /^\/api\/sessions\/([^/]+)\/fork$/.exec(pathname) : null;
      if (forkMatch?.[1]) {
        const body = await readBody(false);
        const upToSeq =
          typeof body.upToSeq === 'number' && Number.isInteger(body.upToSeq) && body.upToSeq >= 1
            ? body.upToSeq
            : undefined;
        if (!upToSeq) {
          sendJson(res, 400, { error: 'upToSeq 必须是大于等于 1 的整数' });
          return;
        }
        let directoryMode: 'primary' | 'worktree' | undefined;
        if (body.directoryMode !== undefined) {
          if (body.directoryMode !== 'primary' && body.directoryMode !== 'worktree') {
            sendJson(res, 400, { error: 'directoryMode 必须是 primary 或 worktree' });
            return;
          }
          directoryMode = body.directoryMode;
        }
        const worktreePreviewToken =
          typeof body.worktreePreviewToken === 'string' && body.worktreePreviewToken.trim()
            ? body.worktreePreviewToken.trim()
            : undefined;
        const requestId =
          typeof body.requestId === 'string' && body.requestId.trim() ? body.requestId.trim() : undefined;
        const title = typeof body.title === 'string' ? body.title : undefined;
        const switchTo = body.switchTo !== false;
        const forked = await hub.forkSession({
          scope: capturedScope,
          sourceSessionId: decodeURIComponent(forkMatch[1]),
          upToSeq,
          title,
          switchTo,
          directoryMode,
          worktreePreviewToken,
          requestId,
        });
        if (!forked) {
          sendJson(res, 404, { error: '未找到源会话或指定消息序号无效' });
          return;
        }
        sendJson(res, 200, forked);
        return;
      }

      const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
      if (method === 'PATCH' && sessionMatch?.[1]) {
        const body = await readBody(true);
        const targetId = decodeURIComponent(sessionMatch[1]);
        const title = typeof body.title === 'string' ? body.title : '';
        if (runtime.deleting.has(targetId)) {
          sendJson(res, 404, { error: '会话不存在' });
          return;
        }
        const targetRoom = runtime.rooms.get(targetId);
        if (targetRoom) {
          targetRoom.setTitle(title, true);
        } else if (!runtime.store.renameSession(targetId, title)) {
          sendJson(res, 404, { error: '会话不存在' });
          return;
        }
        hub.broadcastStateSync(runtime);
        runtime.scheduleActivity();
        sendJson(res, 200, { state: hub.getSnapshotFor(runtime, room, capturedScope.epoch) });
        return;
      }

      if (method === 'DELETE' && sessionMatch?.[1]) {
        const deleted = await hub.deleteSession({
          scope: capturedScope,
          targetSessionId: decodeURIComponent(sessionMatch[1]),
        });
        if (!deleted.ok) {
          sendJson(res, 404, { error: '会话不存在' });
          return;
        }
        sendJson(res, 200, { state: deleted.state });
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
      const status =
        err instanceof RequestError || err instanceof WorkflowError
          ? err.status
          : err instanceof TaskNotAcceptedError || err instanceof MemoryError
            ? 409
            : err instanceof URIError || err instanceof ImageInputError || err instanceof AttachmentInputError
              ? 400
              : 500;
      const code = err instanceof RequestError ? err.code : undefined;
      sendJson(res, status, {
        error: err instanceof Error ? err.message : String(err),
        ...(code ? { code } : {}),
      });
    }
  });

  await hub.reconcileAllWorktrees();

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
  let pairingUrl: string | undefined;
  try {
    pairingUrl = await phone?.listen(publicDir, authority + ':' + actualPort);
  } catch (error) {
    clearInterval(heartbeatTimer);
    server.close();
    server.closeAllConnections();
    await hub.dispose();
    throw error;
  }

  return {
    server,
    url,
    pairingUrl,
    ...(remote ? { issueLoginCode } : {}),
    port: actualPort,
    host,
    get hasActiveWork() { return hub.hasActiveWork; },
    async close() {
      clearInterval(heartbeatTimer);
      phone?.close();
      roomPhone?.close();
      phoneTailnet?.dispose();
      wsl?.dispose();
      picker?.abort();
      await hub.dispose();
      await new Promise<void>((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      });
    },
  };
}
