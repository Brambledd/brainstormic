import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { phoneAddresses, phoneHost } from './phone.js';
import { phoneCertificate } from './phone-certificate.js';
import type { PhoneTailnetController, TailnetStatus } from './phone-tailnet.js';
import type { CapturedScope, WorkspaceHub } from './workspace-hub.js';
import { RequestError } from './workspace-runtime.js';

type JsonReader = (req: IncomingMessage, limit: number) => Promise<Record<string, unknown>>;
type JsonWriter = (res: ServerResponse, status: number, data: unknown) => void;

export type PhoneScopeMode = 'current' | 'all';

const MAX_MESSAGE_CHARS = 100_000;
const DEFAULT_PAGE_LIMIT = 40;
const MAX_PAGE_LIMIT = 100;

function permRank(mode: string | undefined): number {
  if (mode === 'full') return 2;
  if (mode === 'edit') return 1;
  return 0;
}

interface Link {
  servers: Server[];
  scopeMode: PhoneScopeMode;
  allowedWorkspaceIds: Set<string>;
  allowedModeRankByWorkspace: Map<string, number>;
  workspaceId: string;
  sessionId: string;
  epoch: number;
  address: string;
  lanAddress?: string;
  tailnetAddress?: string;
  control: boolean;
  paired: boolean;
  secret: Buffer;
  expires: number;
  receipts: Set<string>;
}

export interface PhoneLinkSummary {
  readonly paired: boolean;
  readonly control: boolean;
  readonly scopeMode: PhoneScopeMode;
  readonly workspaceCount: number;
  readonly address: string;
  readonly lanAddress?: string;
  readonly tailnetAddress?: string;
  readonly title: string;
  readonly workspaceId: string;
  readonly sessionId: string;
}

// A private HTTPS listener with its own protocol. Never forward a phone request
// to the local Web server or share its Electron credentials, view IDs or routes.
export class RoomPhone {
  private current?: Link;
  private timer?: NodeJS.Timeout;
  private readonly hub: WorkspaceHub;
  private readonly read: JsonReader;
  private readonly send: JsonWriter;
  private readonly tailnet?: PhoneTailnetController;
  private readonly onChange?: () => void;

  constructor(
    hub: WorkspaceHub,
    read: JsonReader,
    send: JsonWriter,
    tailnet?: PhoneTailnetController,
    onChange?: () => void,
  ) {
    this.hub = hub;
    this.read = read;
    this.send = send;
    this.tailnet = tailnet;
    this.onChange = onChange;
  }

  getActivePhoneRoom(): { readonly workspaceId: string; readonly sessionId: string } | null {
    const link = this.current;
    if (!link || Date.now() >= link.expires) return null;
    return { workspaceId: link.workspaceId, sessionId: link.sessionId };
  }

  private resolveLinkTitle(link: Link): string {
    try {
      const { room } = this.hub.resolvePhoneRoom(link.workspaceId, link.sessionId, false);
      return room.getTitle() || '新讨论室';
    } catch {
      return '讨论室';
    }
  }

  getLinkSummary(workspaceId?: string, _sessionId?: string): PhoneLinkSummary | null {
    this.expire();
    const link = this.current;
    if (!link) return null;
    if (workspaceId && !link.allowedWorkspaceIds.has(workspaceId)) return null;
    return {
      paired: link.paired,
      control: link.control,
      scopeMode: link.scopeMode,
      workspaceCount: link.allowedWorkspaceIds.size,
      address: link.address,
      ...(link.lanAddress ? { lanAddress: link.lanAddress } : {}),
      ...(link.tailnetAddress ? { tailnetAddress: link.tailnetAddress } : {}),
      title: this.resolveLinkTitle(link),
      workspaceId: link.workspaceId,
      sessionId: link.sessionId,
    };
  }

  close() {
    const link = this.current;
    this.current = undefined;
    clearInterval(this.timer);
    if (!link) return;
    if (link.tailnetAddress) this.tailnet?.stopForward();
    link.secret.fill(0);
    for (const server of link.servers) {
      server.close();
      server.closeAllConnections();
    }
    this.onChange?.();
  }

  private validateLink(link: Link) {
    if (link !== this.current || Date.now() >= link.expires) {
      throw new RequestError(401, '连接已结束');
    }
  }

  private assertWorkspaceAllowed(link: Link, workspaceId: string) {
    if (!workspaceId || !link.allowedWorkspaceIds.has(workspaceId)) {
      throw new RequestError(403, '该工作区未在本次手机授权范围内。');
    }
  }

  private assertPermissionNotEscalated(link: Link, workspaceId: string, currentMode: string) {
    const ceiling = link.allowedModeRankByWorkspace.get(workspaceId) ?? 0;
    if (permRank(currentMode) > ceiling) {
      throw new RequestError(409, '讨论室权限已提升，请回到电脑重新扫码授权。');
    }
  }

  private expire() {
    if (!this.current) return;
    try { this.validateLink(this.current); } catch { this.close(); }
  }

  private tailnetStatus(): TailnetStatus {
    return this.tailnet?.getStatus() ?? { available: false, state: 'unavailable' };
  }

  private createHttpsServer(cert: string, key: string | Buffer, link: Link): Server {
    const server = createServer({
      cert,
      key,
      minVersion: 'TLSv1.2',
      handshakeTimeout: 12000,
      requestTimeout: 90000,
      headersTimeout: 80000,
    });
    server.keepAliveTimeout = 75000;
    server.on('request', (req, res) => {
      void this.serve(link, req, res).catch(err => {
        if (res.destroyed || res.headersSent) return;
        const status = err instanceof RequestError ? err.status : 409;
        const message = err instanceof RequestError && err.message
          ? err.message
          : (status === 401 ? '授权无效' : '操作未完成，请检查电脑上的讨论室');
        this.send(res, status, { error: message });
      });
    });
    server.maxConnections = 16;
    return server;
  }

  private listenOn(server: Server, ip: string, link: Link): Promise<number> {
    return new Promise<number>((resolvePort, rejectPort) => {
      server.on('error', err => {
        rejectPort(err);
        if (link.address && this.current === link) this.close();
      });
      server.once('close', () => rejectPort(Error('closed')));
      server.listen(0, ip, () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') return rejectPort(Error('address'));
        resolvePort(addr.port);
      });
    });
  }

  async manage(scope: CapturedScope, body: Record<string, unknown>) {
    this.expire();
    if (body.action === 'revoke') this.close();
    if (body.action === 'tailnet_start') {
      if (!this.tailnet || !this.tailnet.getStatus().available) {
        throw new RequestError(503, '当前安装包未内置 Tailscale 跨网组件。');
      }
      await this.tailnet.start();
    } else if (body.action === 'tailnet_logout') {
      if (this.current?.tailnetAddress) this.close();
      if (this.tailnet) await this.tailnet.logout();
    } else if (body.action === 'tailnet_stop') {
      if (this.current?.tailnetAddress) this.close();
      this.tailnet?.stop();
    }

    let payload: string | undefined;
    if (body.action === 'pair') {
      const useTailnet = body.useTailnet === true;
      const requestedIp = typeof body.ip === 'string' ? body.ip.trim() : '';
      let lanIp: string | undefined;
      if (requestedIp) {
        try { lanIp = phoneHost(requestedIp); } catch { throw new RequestError(409, '网卡地址已变化，请重试'); }
      }
      let tailnetIp: string | undefined;
      if (useTailnet) {
        const st = this.tailnetStatus();
        if (st.state !== 'running' || !st.ip) {
          throw new RequestError(409, '请先完成内嵌 Tailscale 登录并等待连接就绪');
        }
        tailnetIp = st.ip;
      }
      if (!lanIp && !tailnetIp) {
        throw new RequestError(400, '请选择私网地址或启用内嵌 Tailscale 跨网连接');
      }

      const control = body.control === true;
      const scopeMode: PhoneScopeMode = body.scopeMode === 'all' ? 'all' : 'current';
      this.hub.assertScopeMatches(scope, control);
      const certHosts = [lanIp, tailnetIp].filter((h): h is string => Boolean(h));
      const { cert, key, pin } = phoneCertificate(certHosts);
      if (this.current) throw new RequestError(409, '请先撤销之前的配对');

      const wsList = this.hub.getWorkspaceListPayload().workspaces;
      const allowedWorkspaceIds = new Set<string>();
      const allowedModeRankByWorkspace = new Map<string, number>();
      if (scopeMode === 'all') {
        for (const ws of wsList) {
          allowedWorkspaceIds.add(ws.id);
          allowedModeRankByWorkspace.set(ws.id, permRank(ws.permissionMode));
        }
      }
      allowedWorkspaceIds.add(scope.workspaceId);
      allowedModeRankByWorkspace.set(
        scope.workspaceId,
        Math.max(
          allowedModeRankByWorkspace.get(scope.workspaceId) ?? 0,
          permRank(scope.room.getConfig().permissionMode),
        ),
      );

      const link: Link = {
        servers: [],
        scopeMode,
        allowedWorkspaceIds,
        allowedModeRankByWorkspace,
        workspaceId: scope.workspaceId,
        sessionId: scope.sessionId,
        epoch: 1,
        address: '',
        control,
        paired: false,
        secret: randomBytes(32),
        expires: Date.now() + 300_000,
        receipts: new Set(),
      };
      this.current = link;

      try {
        if (lanIp) {
          const lanServer = this.createHttpsServer(cert, key, link);
          link.servers.push(lanServer);
          const lanPort = await this.listenOn(lanServer, lanIp, link);
          link.lanAddress = lanIp + ':' + lanPort;
        }
        if (tailnetIp && this.tailnet) {
          const loopbackServer = this.createHttpsServer(cert, key, link);
          link.servers.push(loopbackServer);
          const loopbackPort = await this.listenOn(loopbackServer, '127.0.0.1', link);
          const fwd = await this.tailnet.startForward('127.0.0.1:' + loopbackPort);
          link.tailnetAddress = fwd.address;
        }
        this.validateLink(link);
        link.address = link.lanAddress || link.tailnetAddress || '';
        payload = link.tailnetAddress
          ? ['BS3', link.lanAddress || '', link.tailnetAddress, link.secret.toString('hex'), pin].join('|')
          : ['BS2', link.lanAddress!, link.secret.toString('hex'), pin].join('|');
        this.timer = setInterval(() => this.expire(), 2000);
        this.timer.unref();
        this.onChange?.();
      } catch {
        if (link === this.current) this.close();
        else {
          for (const s of link.servers) s.close();
          if (tailnetIp) this.tailnet?.stopForward();
        }
        throw new RequestError(409, '无法在所选地址开启连接，请检查网卡、Tailscale 状态和当前讨论室');
      }
    }
    const link = this.current;
    return {
      addresses: phoneAddresses(),
      tailnet: this.tailnetStatus(),
      payload,
      link: link && {
        address: link.address,
        ...(link.lanAddress ? { lanAddress: link.lanAddress } : {}),
        ...(link.tailnetAddress ? { tailnetAddress: link.tailnetAddress } : {}),
        paired: link.paired,
        control: link.control,
        scopeMode: link.scopeMode,
        workspaceCount: link.allowedWorkspaceIds.size,
        expires: link.expires,
        title: this.resolveLinkTitle(link),
      },
    };
  }

  private async serve(link: Link, req: IncomingMessage, res: ServerResponse) {
    const auth = req.headers.authorization;
    if (req.headers.origin || !auth || !/^Bearer [0-9a-f]{64}$/.test(auth) ||
        !timingSafeEqual(link.secret, Buffer.from(auth.slice(7), 'hex'))) {
      throw new RequestError(401, '授权无效');
    }
    this.validateLink(link);

    const parsed = new URL(req.url ?? '/', 'https://phone.local');
    const pathname = parsed.pathname;

    if (!link.paired) {
      if (req.method !== 'POST' || pathname !== '/pair') throw new RequestError(401, '请先配对');
      link.secret = randomBytes(32);
      link.paired = true;
      link.expires = Date.now() + 12 * 3600_000;
      this.onChange?.();
      this.send(res, 200, { token: link.secret.toString('hex') });
      return;
    }

    // ── Read-only phone endpoints ────────────────────────────────────────────
    if (req.method === 'GET' && pathname === '/workspaces') {
      const all = this.hub.getWorkspaceListPayload().workspaces;
      const workspaces = all
        .filter((w) => link.allowedWorkspaceIds.has(w.id))
        .map((w) => ({
          id: w.id,
          name: w.name,
          current: w.id === link.workspaceId,
          availability: w.availability,
          runningCount: w.runningCount,
          waitingCount: w.waitingCount,
          permissionMode: w.permissionMode,
        }));
      this.send(res, 200, {
        workspaces,
        currentWorkspaceId: link.workspaceId,
        currentSessionId: link.sessionId,
        epoch: link.epoch,
        control: link.control,
        scopeMode: link.scopeMode,
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/sessions') {
      const wsId = parsed.searchParams.get('workspaceId')?.trim() || link.workspaceId;
      this.assertWorkspaceAllowed(link, wsId);
      const { workspaceName, sessions } = this.hub.getPhoneWorkspaceSessions(wsId);
      this.send(res, 200, {
        workspaceId: wsId,
        workspaceName,
        currentWorkspaceId: link.workspaceId,
        currentSessionId: link.sessionId,
        epoch: link.epoch,
        control: link.control,
        sessions,
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/room') {
      const reqWsId = parsed.searchParams.get('workspaceId')?.trim() || link.workspaceId;
      const reqSessId = parsed.searchParams.get('sessionId')?.trim() || link.sessionId;
      this.assertWorkspaceAllowed(link, reqWsId);
      let resolved: ReturnType<WorkspaceHub['resolvePhoneRoom']>;
      try {
        resolved = this.hub.resolvePhoneRoom(reqWsId, reqSessId, false);
      } catch (err) {
        // If the phone's active room was deleted on PC, fall back cleanly to default room in same workspace.
        if (reqWsId === link.workspaceId && reqSessId === link.sessionId) {
          resolved = this.hub.resolvePhoneRoom(reqWsId, '', false);
          link.sessionId = resolved.room.sessionId;
          link.epoch += 1;
          this.onChange?.();
        } else {
          throw err;
        }
      }
      const { room, workspaceName } = resolved;
      const after = Math.max(0, Number(parsed.searchParams.get('after') || '0') || 0);
      const before = Math.max(0, Number(parsed.searchParams.get('before') || '0') || 0);
      const rawLimit = Number(parsed.searchParams.get('limit') || String(DEFAULT_PAGE_LIMIT)) || DEFAULT_PAGE_LIMIT;
      const limit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(rawLimit)));

      const allMessages = room.getMessages();
      let slice = allMessages;
      let hasMore = false;
      if (before > 0) {
        const older = allMessages.filter((m) => m.seq < before);
        hasMore = older.length > limit;
        slice = older.slice(-limit);
      } else if (after > 0) {
        slice = allMessages.filter((m) => m.seq > after);
        const firstSeq = allMessages[0]?.seq ?? 0;
        hasMore = firstSeq > 0 && after > firstSeq;
      } else {
        hasMore = allMessages.length > limit;
        slice = allMessages.slice(-limit);
      }

      const oldestSeq = slice[0]?.seq ?? 0;
      const messages = slice.map((m) => ({
        seq: m.seq,
        id: m.id,
        role: m.role,
        sender: m.senderName,
        senderId: m.senderId,
        ts: m.timestamp,
        text: m.content.length > MAX_MESSAGE_CHARS
          ? m.content.slice(0, MAX_MESSAGE_CHARS) + '\n\n…（内容过长，请在电脑查看全文）'
          : m.content,
      }));
      const enabledAgents = room.getEnabledAgents();
      const memberDetails = enabledAgents.map((a) => ({
        id: a.id,
        name: a.name,
        handle: a.aliases?.[0] || `@${a.id}`,
        role: a.role || '',
      }));
      const mode = room.getConfig().permissionMode;
      const escalated = permRank(mode) > (link.allowedModeRankByWorkspace.get(reqWsId) ?? 0);

      this.send(res, 200, {
        workspaceId: reqWsId,
        workspaceName,
        sessionId: room.sessionId,
        epoch: link.epoch,
        title: room.getTitle() || '新讨论室',
        control: link.control && !escalated,
        permissionEscalated: escalated,
        mode,
        scopeMode: link.scopeMode,
        workspaceCount: link.allowedWorkspaceIds.size,
        // Keep string array `members` for backward compatibility with older APK builds.
        members: enabledAgents.map((a) => a.name),
        memberDetails,
        messages,
        hasMore,
        oldestSeq,
        totalMessages: allMessages.length,
        active: room.getActiveTurns().map((t) => ({
          id: t.turnId,
          agentId: t.agentId,
          sender: t.agentName,
          text: t.text.length > MAX_MESSAGE_CHARS ? t.text.slice(-MAX_MESSAGE_CHARS) : t.text,
          tool: t.tool,
        })),
      });
      return;
    }

    // ── Session navigation (read-only allowed; only changes phone's own view) ─
    if (req.method === 'POST' && pathname === '/sessions/switch') {
      const body = await this.read(req, 8192);
      const wsId = (typeof body.workspaceId === 'string' && body.workspaceId.trim()) || link.workspaceId;
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
      this.assertWorkspaceAllowed(link, wsId);
      const { room, workspaceName } = this.hub.resolvePhoneRoom(wsId, sessionId, false);
      link.workspaceId = wsId;
      link.sessionId = room.sessionId;
      link.epoch += 1;
      this.onChange?.();
      this.send(res, 200, {
        ok: true,
        workspaceId: link.workspaceId,
        workspaceName,
        sessionId: link.sessionId,
        epoch: link.epoch,
        title: room.getTitle() || '新讨论室',
      });
      return;
    }

    // ── Mutating endpoints (strictly require link.control === true) ──────────
    if (!link.control || req.method !== 'POST' || !['/send', '/stop', '/sessions/new'].includes(pathname)) {
      throw new RequestError(403, '未授权的操作');
    }

    const body = await this.read(req, 65536);

    if (pathname === '/sessions/new') {
      const wsId = (typeof body.workspaceId === 'string' && body.workspaceId.trim()) || link.workspaceId;
      const requestId = typeof body.requestId === 'string' && body.requestId.trim() ? body.requestId.trim() : undefined;
      if (requestId && !/^[a-zA-Z0-9_-]{8,64}$/.test(requestId)) {
        throw new RequestError(400, '请求标识无效');
      }
      this.assertWorkspaceAllowed(link, wsId);
      const wsItem = this.hub.getWorkspaceListPayload().workspaces.find((w) => w.id === wsId);
      if (wsItem) this.assertPermissionNotEscalated(link, wsId, wsItem.permissionMode);
      const { room, workspaceName } = this.hub.createPhoneSession(wsId, requestId);
      link.workspaceId = wsId;
      link.sessionId = room.sessionId;
      link.epoch += 1;
      this.onChange?.();
      this.send(res, 200, {
        ok: true,
        workspaceId: link.workspaceId,
        workspaceName,
        sessionId: link.sessionId,
        epoch: link.epoch,
        title: room.getTitle() || '新讨论室',
      });
      return;
    }

    // Guard /send and /stop against stale workspace/session/epoch after rapid switching
    const targetWsId = (typeof body.workspaceId === 'string' && body.workspaceId.trim()) || link.workspaceId;
    const targetSessId = (typeof body.sessionId === 'string' && body.sessionId.trim()) || link.sessionId;
    if (targetWsId !== link.workspaceId || targetSessId !== link.sessionId) {
      throw new RequestError(409, '讨论室已切换，请确认目标会话后重试。');
    }
    if (body.epoch !== undefined && Number(body.epoch) !== link.epoch) {
      throw new RequestError(409, '会话视图已更新，请重新发送。');
    }
    this.assertWorkspaceAllowed(link, targetWsId);
    const { runtime, room } = this.hub.resolvePhoneRoom(targetWsId, targetSessId, pathname === '/send');
    this.assertPermissionNotEscalated(link, targetWsId, room.getConfig().permissionMode);

    if (pathname === '/stop') {
      if (typeof body.turn !== 'string' || !body.turn || !runtime.stop(room, { turnId: body.turn })) {
        throw new RequestError(409, '任务已结束');
      }
      this.send(res, 200, { ok: true });
      return;
    }

    const { text, id } = body;
    if (typeof text !== 'string' || !text.trim() || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) {
      throw new RequestError(400, '消息无效');
    }
    const receiptKey = `${targetWsId}:${targetSessId}:${id}`;
    if (!link.receipts.has(receiptKey)) {
      const { completion } = room.acceptUserMessage(text.trim(), { mode: 'auto' });
      link.receipts.add(receiptKey);
      if (link.receipts.size > 512) link.receipts.delete(link.receipts.values().next().value!);
      runtime.track(room, completion, () => room.emitExternalNotice('手机消息未完成，请检查讨论室。', 'error'));
    }
    this.send(res, 200, { ok: true });
  }
}
