import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';

export function privateAddress(ip: string): boolean {
  const [a, b = 0] = ip.split('.').map(Number);
  return isIPv4(ip) && (a === 10 || (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127));
}

// macOS 的 Tailscale 网卡名为 utunN，与其他 VPN 相同，只能再看是否属于 100.64.0.0/10。
function isTailscale({ name, ip }: { readonly name: string; readonly ip: string }): boolean {
  return /tailscale/i.test(name) || (/^utun\d/.test(name) && ip.startsWith('100.'));
}

export function phoneAddresses(interfaces = networkInterfaces()) {
  return Object.entries(interfaces).flatMap(([name, items]) =>
    (items ?? []).filter(item => !item.internal && privateAddress(item.address))
      .map(item => ({ name, ip: item.address })))
    .sort((a, b) => Number(isTailscale(b)) - Number(isTailscale(a)));
}

export function phoneHost(requested?: string, interfaces = networkInterfaces()): string {
  const candidates = phoneAddresses(interfaces);
  if (requested && candidates.some(item => item.ip === requested)) return requested;
  const preferred = candidates.find(item => isTailscale(item) && item.ip.startsWith('100.'));
  if (!requested && preferred) return preferred.ip;
  if (!requested && candidates.length === 1) return candidates[0]!.ip;
  throw new Error('请用 --phone --host 指定本机 Tailscale 或可信局域网 IPv4 地址。可选地址：' +
    (candidates.map(item => item.ip).join('、') || '无'));
}

// One paired device at a time. The local control page is never served on the phone listener.
export class PhoneAccess {
  private code?: Buffer;
  private deadline = 0;
  private session?: string;
  private readonly streams = new Set<ServerResponse>();
  private readonly sessions: Map<string, number>;
  private readonly control = createServer();

  constructor(sessions: Map<string, number>) {
    this.sessions = sessions;
  }

  private revoke() {
    this.code = undefined;
    if (this.session) this.sessions.delete(this.session);
    this.session = undefined;
    for (const stream of this.streams) stream.end();
    this.streams.clear();
  }

  redeem(code: string, key: string): boolean {
    if (!this.code || Date.now() >= this.deadline || !/^[a-f0-9]{64}$/.test(code) ||
        !timingSafeEqual(this.code, Buffer.from(code, 'hex'))) return false;
    this.revoke();
    this.session = key;
    return true;
  }

  track(key: string, res: ServerResponse) {
    if (key !== this.session) return;
    this.streams.add(res);
    res.once('close', () => this.streams.delete(res));
  }

  async listen(publicDir: string, address: string): Promise<string> {
    const files = new Map([
      ['/', readFileSync(join(publicDir, 'phone.html'))],
      ['/phone.js', readFileSync(join(publicDir, 'phone.js'))],
      ['/qr.js', readFileSync(join(publicDir, 'vendor/uqr/uqr-0.1.2.js'))],
    ]);
    let authority = '';
    this.control.on('request', (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.headers.host !== authority || (req.method === 'POST' && req.headers.origin !== 'http://' + authority)) {
        res.writeHead(403).end();
        return;
      }
      const file = files.get(req.url ?? '');
      if (req.method === 'GET' && file) {
        res.setHeader('Content-Type', req.url === '/' ? 'text/html; charset=utf-8' : 'text/javascript');
        res.end(file);
        return;
      }
      if (req.method !== 'POST' || !['/pair', '/status', '/revoke'].includes(req.url ?? '')) {
        res.writeHead(404).end();
        return;
      }
      if (req.url === '/revoke') this.revoke();
      if (req.url === '/pair') {
        this.code = randomBytes(32);
        this.deadline = Date.now() + 300_000;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        address, paired: (this.sessions.get(this.session ?? '') ?? 0) > Date.now(),
        expires: this.code ? this.deadline : 0,
        payload: req.url === '/pair' ? 'BS1|' + address + '|' + this.code!.toString('hex') : undefined,
      }));
    });
    await new Promise<void>((resolve, reject) => {
      this.control.once('error', reject);
      this.control.listen(0, '127.0.0.1', () => {
        this.control.off('error', reject);
        const addr = this.control.address();
        if (!addr || typeof addr === 'string') return reject(new Error('无法打开配对页面'));
        authority = '127.0.0.1:' + addr.port;
        resolve();
      });
    });
    return 'http://' + authority;
  }

  close() {
    this.revoke();
    this.control.close();
    this.control.closeAllConnections();
  }
}
