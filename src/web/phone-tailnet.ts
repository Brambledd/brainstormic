import { dataDirName, brandEnv } from '../core/brand.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export type TailnetState = 'unavailable' | 'stopped' | 'starting' | 'needs_login' | 'running' | 'error';

export interface TailnetStatus {
  readonly available: boolean;
  readonly state: TailnetState;
  readonly ip?: string;
  readonly dnsName?: string;
  readonly loginUrl?: string;
  readonly account?: string;
  readonly error?: string;
}

export interface PhoneTailnetController {
  getStatus(): TailnetStatus;
  start(): Promise<TailnetStatus>;
  startForward(loopbackTarget: string): Promise<{ readonly address: string; readonly port: number }>;
  stopForward(): void;
  logout(): Promise<TailnetStatus>;
  stop(): void;
  dispose(): void;
}

export function locateTsnetBinary(): string | null {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    brandEnv('TSNET_BIN'),
    ...['stormic-tsnet', 'brainstormic-tsnet'].flatMap(name => {
      const exeName = name + suffix;
      return [
        join(dirname(process.execPath), exeName),
        resolve(here, '..', '..', 'tsnet', 'dist', `${process.platform}-${process.arch}`, exeName),
        resolve(here, '..', '..', 'tsnet', 'dist', 'windows-amd64', exeName),
        resolve(here, '..', '..', 'runtime', exeName),
      ];
    }),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

interface SidecarEvent {
  readonly event: string;
  readonly state?: string;
  readonly ip?: string;
  readonly dnsName?: string;
  readonly loginUrl?: string;
  readonly account?: string;
  readonly address?: string;
  readonly port?: number;
  readonly error?: string;
}

/**
 * Manages the bundled Go tsnet sidecar process for zero-install cross-network
 * phone pairing. Never starts until explicitly requested by the user.
 */
export class PhoneTailnet implements PhoneTailnetController {
  private readonly binaryPath: string | null;
  private readonly stateDir: string;
  private readonly legacyStateDir?: string;
  private readonly hostname: string;
  private readonly controlUrl: string;
  private child?: ChildProcess;
  private status: TailnetStatus;
  private pendingForward?: {
    resolve: (v: { address: string; port: number }) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
  };
  private statusWaiters: Array<(s: TailnetStatus) => void> = [];
  private disposed = false;

  constructor(options: {
    readonly binaryPath?: string | null;
    readonly stateDir?: string;
    readonly legacyStateDir?: string;
    readonly hostname?: string;
    readonly controlUrl?: string;
  } = {}) {
    this.binaryPath = options.binaryPath !== undefined ? options.binaryPath : locateTsnetBinary();
    this.stateDir =
      options.stateDir ||
      brandEnv('TSNET_DIR') ||
      join(homedir(), dataDirName(homedir()), 'tsnet');
    this.legacyStateDir = options.legacyStateDir;
    this.hostname = options.hostname || 'stormic-pc';
    this.controlUrl = options.controlUrl || brandEnv('TSNET_CONTROL_URL') || '';
    this.status = this.binaryPath
      ? { available: true, state: 'stopped' }
      : { available: false, state: 'unavailable' };
  }

  private migrateLegacyStateIfNeeded() {
    if (!this.legacyStateDir || this.legacyStateDir === this.stateDir) return;
    const legacyState = join(this.legacyStateDir, 'tailscaled.state');
    const targetState = join(this.stateDir, 'tailscaled.state');
    if (!existsSync(legacyState) || existsSync(targetState)) return;
    try {
      mkdirSync(this.stateDir, { recursive: true });
      copyFileSync(legacyState, targetState);
      const legacyLogConf = join(this.legacyStateDir, 'tailscaled.log.conf');
      const targetLogConf = join(this.stateDir, 'tailscaled.log.conf');
      if (existsSync(legacyLogConf) && !existsSync(targetLogConf)) {
        copyFileSync(legacyLogConf, targetLogConf);
      }
    } catch {
      // Best-effort migration; tsnet will initialize fresh state if copy fails.
    }
  }

  getStatus(): TailnetStatus {
    return this.status;
  }

  private setStatus(next: TailnetStatus) {
    this.status = next;
    if (this.statusWaiters.length > 0 && next.state !== 'starting') {
      const waiters = this.statusWaiters.splice(0);
      for (const resolveWaiter of waiters) resolveWaiter(next);
    }
  }

  private sendCommand(cmd: Record<string, unknown>) {
    if (!this.child?.stdin?.writable) {
      throw new Error('内嵌 Tailscale 服务未运行');
    }
    this.child.stdin.write(JSON.stringify(cmd) + '\n');
  }

  async start(): Promise<TailnetStatus> {
    if (this.disposed || !this.binaryPath) {
      return { available: false, state: 'unavailable' };
    }
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      if (this.status.state !== 'starting') return this.status;
      return this.waitForStatusChange(4000);
    }

    this.migrateLegacyStateIfNeeded();
    const args = ['-state-dir', this.stateDir, '-hostname', this.hostname];
    if (this.controlUrl) args.push('-control-url', this.controlUrl);

    const child = spawn(this.binaryPath, args, {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    this.child = child;
    this.setStatus({ available: true, state: 'starting' });

    child.stdin?.on('error', () => {});
    if (child.stdout) {
      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('line', (line) => this.handleLine(child, line));
    }

    child.once('error', (err) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.rejectPendingForward(err);
      this.setStatus({ available: true, state: 'error', error: err.message });
    });

    child.once('exit', () => {
      if (this.child !== child) return;
      this.child = undefined;
      this.rejectPendingForward(new Error('内嵌 Tailscale 进程已退出'));
      if (this.status.state !== 'error') {
        this.setStatus({ available: true, state: 'stopped' });
      }
    });

    return this.waitForStatusChange(5000);
  }

  private waitForStatusChange(timeoutMs: number): Promise<TailnetStatus> {
    if (this.status.state !== 'starting') return Promise.resolve(this.status);
    return new Promise((resolveStatus) => {
      const timer = setTimeout(() => {
        const idx = this.statusWaiters.indexOf(onUpdate);
        if (idx >= 0) this.statusWaiters.splice(idx, 1);
        resolveStatus(this.status);
      }, timeoutMs);
      timer.unref();
      const onUpdate = (st: TailnetStatus) => {
        clearTimeout(timer);
        resolveStatus(st);
      };
      this.statusWaiters.push(onUpdate);
    });
  }

  private handleLine(child: ChildProcess, rawLine: string) {
    if (this.child !== child) return;
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let ev: SidecarEvent;
    try {
      ev = JSON.parse(trimmed) as SidecarEvent;
    } catch {
      return;
    }
    if (ev.event === 'status') {
      const state: TailnetState =
        ev.state === 'running' ||
        ev.state === 'needs_login' ||
        ev.state === 'starting' ||
        ev.state === 'stopped' ||
        ev.state === 'error'
          ? ev.state
          : 'starting';
      this.setStatus({
        available: true,
        state,
        ...(ev.ip ? { ip: ev.ip } : {}),
        ...(ev.dnsName ? { dnsName: ev.dnsName } : {}),
        ...(ev.loginUrl ? { loginUrl: ev.loginUrl } : {}),
        ...(ev.account ? { account: ev.account } : {}),
        ...(ev.error ? { error: ev.error } : {}),
      });
    } else if (ev.event === 'forwarding' && ev.address && typeof ev.port === 'number') {
      const pending = this.pendingForward;
      if (pending) {
        this.pendingForward = undefined;
        clearTimeout(pending.timer);
        pending.resolve({ address: ev.address, port: ev.port });
      }
    } else if (ev.event === 'error' && ev.error) {
      if (this.pendingForward) {
        this.rejectPendingForward(new Error(ev.error));
      } else {
        this.setStatus({ ...this.status, available: true, state: 'error', error: ev.error });
      }
    }
  }

  private rejectPendingForward(err: Error) {
    const pending = this.pendingForward;
    if (!pending) return;
    this.pendingForward = undefined;
    clearTimeout(pending.timer);
    pending.reject(err);
  }

  async startForward(loopbackTarget: string): Promise<{ readonly address: string; readonly port: number }> {
    if (!this.child || this.status.state !== 'running' || !this.status.ip) {
      throw new Error('内嵌 Tailscale 尚未登录就绪');
    }
    this.rejectPendingForward(new Error('已被新的转发请求替代'));
    return new Promise((resolveFwd, rejectFwd) => {
      const timer = setTimeout(() => {
        if (this.pendingForward?.reject === rejectFwd) {
          this.pendingForward = undefined;
          rejectFwd(new Error('开启 Tailscale 转发超时'));
        }
      }, 10_000);
      timer.unref();
      this.pendingForward = { resolve: resolveFwd, reject: rejectFwd, timer };
      try {
        this.sendCommand({ cmd: 'forward', target: loopbackTarget });
      } catch (err) {
        this.rejectPendingForward(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  stopForward(): void {
    this.rejectPendingForward(new Error('转发已停止'));
    if (this.child?.stdin?.writable) {
      try {
        this.sendCommand({ cmd: 'stop_forward' });
      } catch {
        // ignore
      }
    }
  }

  async logout(): Promise<TailnetStatus> {
    if (!this.binaryPath) return { available: false, state: 'unavailable' };
    this.stopForward();
    if (!this.child || this.child.killed || this.child.exitCode !== null) {
      return this.status;
    }
    this.setStatus({ available: true, state: 'starting' });
    try {
      this.sendCommand({ cmd: 'logout' });
    } catch {
      return this.status;
    }
    return this.waitForStatusChange(6000);
  }

  stop(): void {
    this.rejectPendingForward(new Error('内嵌 Tailscale 已关闭'));
    const child = this.child;
    this.child = undefined;
    if (child) {
      try {
        if (child.stdin?.writable) {
          child.stdin.write('{"cmd":"shutdown"}\n');
          child.stdin.end();
        }
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (child.exitCode === null && !child.killed) {
          try { child.kill(); } catch { /* ignore */ }
        }
      }, 1500).unref();
    }
    this.setStatus(this.binaryPath ? { available: true, state: 'stopped' } : { available: false, state: 'unavailable' });
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
  }
}
