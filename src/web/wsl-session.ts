import { randomUUID } from 'node:crypto';
import { request, type IncomingMessage, type ServerResponse, type OutgoingHttpHeaders } from 'node:http';
import { fileURLToPath } from 'node:url';
import { RequestError } from './workspace-runtime.js';
import { listDistros, startWsl } from './wsl.js';

export type WslLauncher = { listDistros: typeof listDistros; startWsl: typeof startWsl };
const source = new URL(import.meta.url).pathname.endsWith('.ts');
const entry = fileURLToPath(new URL(source ? '../../start.mjs' : './wsl-worker.js', import.meta.url));
type Connection = {
  id: string;
  name: string;
  service: Awaited<ReturnType<typeof startWsl>>;
};

/** One Linux service per local Web server. Reloading a browser must not kill a running task. */
export class WslSession {
  private readonly launcher: WslLauncher;
  private active?: Connection;
  private connecting = false;
  private disposed = false;
  private returning?: (error?: Error) => void;

  constructor(launcher: WslLauncher = { listDistros, startWsl }) {
    this.launcher = launcher;
  }

  status() {
    const current = this.active;
    return {
      available: true, nodeVersion: source ? 24 : 20,
      active: current ? { id: current.id, name: current.name } : null,
    };
  }

  async list() {
    return { names: await this.launcher.listDistros() };
  }

  async connect(name: unknown) {
    if (typeof name !== 'string' || !name) throw new RequestError(400, '请选择发行版。');
    if (this.connecting || this.returning || this.disposed) throw new RequestError(409, '正在切换环境，请稍后重试。');
    if (this.active) {
      if (this.active.name === name) return this.status();
      throw new RequestError(409, '请先从 ' + this.active.name + ' 返回 Windows。');
    }
    this.connecting = true;
    const id = randomUUID();
    try {
      const service = await this.launcher.startWsl(name, entry, () => {
        if (this.active?.id === id) this.returning?.(new RequestError(409, '请先停止讨论或等待 WSL 任务完成，再返回 Windows。'));
      }, () => {
        if (this.active?.id !== id) return;
        this.active = undefined;
        this.returning?.();
      });
      if (this.disposed) {
        service.stop();
        throw new RequestError(409, 'Windows 服务正在关闭。');
      }
      this.active = { id, name, service };
      return this.status();
    } finally {
      this.connecting = false;
    }
  }

  async disconnect(id: unknown) {
    const current = this.requireConnection(id);
    if (this.returning) throw new RequestError(409, '正在返回 Windows。');
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => this.returning?.(new RequestError(504, 'WSL 未响应，请稍后重试。')), 12000);
      this.returning = error => {
        clearTimeout(timer);
        this.returning = undefined;
        if (error) reject(error);
        else resolve();
      };
      current.service.close();
    });
    return { ok: true };
  }

  dispose() {
    this.disposed = true;
    this.active?.service.stop();
    this.active = undefined;
    this.returning?.();
  }

  private requireConnection(id: unknown) {
    if (!this.active || this.active.id !== id) throw new RequestError(410, 'WSL 连接已失效，请重新连接。');
    return this.active;
  }

  // Only forward application headers. The worker credential, destination and
  // lifetime belong to the Windows process, never to the browser.
  proxy(id: unknown, req: IncomingMessage, res: ServerResponse, url: URL) {
    const { service } = this.requireConnection(id);
    url.searchParams.delete('wsl');
    const headers: OutgoingHttpHeaders = { 'x-brainstormic-desktop': service.token };
    for (const key of ['content-type', 'content-length', 'x-brainstorm-view', 'x-brainstorm-workspace',
      'x-brainstorm-session', 'x-brainstorm-epoch']) {
      if (req.headers[key] !== undefined) headers[key] = req.headers[key];
    }
    const upstream = request({
      hostname: '127.0.0.1', port: new URL(service.url).port, method: req.method,
      path: url.pathname + url.search, headers,
    }, response => {
      res.statusCode = response.statusCode ?? 502;
      for (const key of ['content-type', 'content-length', 'content-disposition', 'cache-control', 'x-content-type-options']) {
        if (response.headers[key] !== undefined) res.setHeader(key, response.headers[key]);
      }
      response.on('error', () => res.destroy());
      response.pipe(res);
    });
    upstream.on('error', () => {
      if (res.destroyed || res.headersSent) return res.destroy();
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'WSL 服务连接中断，请重新连接。' }));
    });
    res.once('close', () => upstream.destroy());
    req.pipe(upstream);
  }
}
