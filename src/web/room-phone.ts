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

interface Link {
  servers: Server[];
  scope: CapturedScope;
  address: string;
  lanAddress?: string;
  tailnetAddress?: string;
  revision: number;
  mode: string;
  control: boolean;
  paired: boolean;
  secret: Buffer;
  expires: number;
  receipts: Set<string>;
}

export interface PhoneLinkSummary {
  readonly paired: boolean;
  readonly control: boolean;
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

  getLinkSummary(workspaceId?: string, sessionId?: string): PhoneLinkSummary | null {
    this.expire();
    const link = this.current;
    if (!link) return null;
    const wsId = link.scope.runtime.id;
    const sessId = link.scope.room.sessionId;
    if (workspaceId && wsId !== workspaceId) return null;
    if (sessionId && sessId !== sessionId) return null;
    return {
      paired: link.paired,
      control: link.control,
      address: link.address,
      ...(link.lanAddress ? { lanAddress: link.lanAddress } : {}),
      ...(link.tailnetAddress ? { tailnetAddress: link.tailnetAddress } : {}),
      title: link.scope.room.getTitle() || '新讨论室',
      workspaceId: wsId,
      sessionId: sessId,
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

  private validate(link: Link, write = false) {
    const { scope } = link;
    if (link !== this.current || Date.now() >= link.expires ||
        scope.room.getBindingRevision() !== link.revision ||
        scope.room.getConfig().permissionMode !== link.mode) {
      throw new RequestError(401, '连接已结束');
    }
    this.hub.assertScopeMatches(scope, write);
  }

  private expire() {
    if (!this.current) return;
    try { this.validate(this.current); } catch { this.close(); }
  }

  private tailnetStatus(): TailnetStatus {
    return this.tailnet?.getStatus() ?? { available: false, state: 'unavailable' };
  }

  private createHttpsServer(cert: string, key: string | Buffer, link: Link): Server {
    const server = createServer({
      cert,
      key,
      minVersion: 'TLSv1.2',
      handshakeTimeout: 8000,
      requestTimeout: 15000,
      headersTimeout: 10000,
    });
    server.on('request', (req, res) => {
      void this.serve(link, req, res).catch(err => {
        if (res.destroyed || res.headersSent) return;
        const status = err instanceof RequestError ? err.status : 409;
        this.send(res, status, { error: status === 401 ? '授权无效' : '操作未完成，请检查电脑上的讨论室' });
      });
    });
    server.maxConnections = 12;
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
      this.hub.assertScopeMatches(scope, control);
      const certHosts = [lanIp, tailnetIp].filter((h): h is string => Boolean(h));
      const { cert, key, pin } = phoneCertificate(certHosts);
      if (this.current) throw new RequestError(409, '请先撤销之前的配对');

      const link: Link = {
        servers: [],
        scope,
        address: '',
        revision: scope.room.getBindingRevision(),
        mode: scope.room.getConfig().permissionMode,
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
        this.validate(link);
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
        expires: link.expires,
        title: link.scope.room.getTitle() || '新讨论室',
      },
    };
  }

  private async serve(link: Link, req: IncomingMessage, res: ServerResponse) {
    const auth = req.headers.authorization;
    if (req.headers.origin || !auth || !/^Bearer [0-9a-f]{64}$/.test(auth) ||
        !timingSafeEqual(link.secret, Buffer.from(auth.slice(7), 'hex'))) {
      throw new RequestError(401, '授权无效');
    }
    this.validate(link);
    const { room, runtime } = link.scope;
    if (!link.paired) {
      if (req.method !== 'POST' || req.url !== '/pair') throw new RequestError(401, '请先配对');
      link.secret = randomBytes(32);
      link.paired = true;
      link.expires = Date.now() + 12 * 3600_000;
      this.onChange?.();
      this.send(res, 200, { token: link.secret.toString('hex') });
      return;
    }
    const state = /^\/room\?after=(\d{1,12})$/.exec(req.url ?? '');
    if (req.method === 'GET' && state) {
      const after = Number(state[1]);
      const messages = room.getMessages().slice(-100).filter(m => m.seq > after)
        .map(m => ({ seq: m.seq, sender: m.senderName, text: m.content.slice(0, 16000) +
          (m.content.length > 16000 ? '\n…请在电脑查看全文' : '') }));
      this.send(res, 200, {
        title: room.getTitle() || '新讨论室', control: link.control, mode: link.mode,
        members: room.getEnabledAgents().map(a => a.name), messages,
        active: room.getActiveTurns().map(t => ({
          id: t.turnId, sender: t.agentName, text: t.text.slice(-16000), tool: t.tool,
        })),
      });
      return;
    }
    if (!link.control || req.method !== 'POST' || !['/send', '/stop'].includes(req.url ?? '')) {
      throw new RequestError(403, '未授权的操作');
    }
    const body = await this.read(req, 65536);
    this.validate(link, req.url === '/send');
    if (req.url === '/stop') {
      if (typeof body.turn !== 'string' || !body.turn || !runtime.stop(room, { turnId: body.turn })) {
        throw new RequestError(409, '任务已结束');
      }
    } else {
      const { text, id } = body;
      if (typeof text !== 'string' || !text.trim() || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) {
        throw new RequestError(400, '消息无效');
      }
      if (!link.receipts.has(id)) {
        const { completion } = room.acceptUserMessage(text.trim(), { mode: 'auto' });
        link.receipts.add(id);
        if (link.receipts.size > 512) link.receipts.delete(link.receipts.values().next().value!);
        runtime.track(room, completion, () => room.emitExternalNotice('手机消息未完成，请检查讨论室。', 'error'));
      }
    }
    this.send(res, 200, { ok: true });
  }
}
