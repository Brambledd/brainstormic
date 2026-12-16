import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { killProcessTree, locateCommandPath } from '../../adapters/process.js';

export interface GitRunOptions {
  readonly cwd: string;
  readonly args: readonly string[];
  readonly stdin?: string | Buffer;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
  readonly isWrite?: boolean;
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export interface GitRunResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: Buffer;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly truncated: boolean;
  readonly spawnErrorCode?: string;
  readonly durationMs: number;
}

const DEFAULT_READ_TIMEOUT_MS = 5_000;
const DEFAULT_WRITE_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 32 * 1024;

const STRIPPED_GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_PREFIX',
  'GIT_EXTERNAL_DIFF',
  'GIT_DIFF_OPTS',
];

export function sanitizeGitStderr(raw: string): string {
  return raw
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+(?::[^/\s@]+)?@)/gi, '$1••••@')
    .replace(/\r\n/g, '\n')
    .trim();
}

export function buildIsolatedGitEnv(extraEnv?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of STRIPPED_GIT_ENV_KEYS) {
    delete env[key];
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GCM_INTERACTIVE = 'never';
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      env[k] = v;
    }
  }
  return env;
}

export class GitDriver {
  private readonly readTimeoutMs: number;
  private readonly writeTimeoutMs: number;
  private readonly gitExecutableOverride?: string;
  private resolvedGit?: { key: string; path: string };
  private readonly baseEnv?: Readonly<Record<string, string>>;
  private readonly activeChildren = new Set<ChildProcess>();
  private readonly activePromises = new Set<Promise<void>>();
  private disposed = false;

  constructor(options?: {
    readonly readTimeoutMs?: number;
    readonly writeTimeoutMs?: number;
    readonly gitExecutable?: string;
    readonly baseEnv?: Readonly<Record<string, string>>;
  }) {
    this.readTimeoutMs = options?.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
    this.writeTimeoutMs = options?.writeTimeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS;
    this.gitExecutableOverride = options?.gitExecutable;
    this.baseEnv = options?.baseEnv;
  }

  private resolveExecutable(): string | null {
    if (this.gitExecutableOverride) return this.gitExecutableOverride;
    // where.exe/which is synchronous. Cache only a successful lookup, never Git state.
    const key = [process.cwd(), process.env.PATH, process.env.PATHEXT].join('\0');
    if (this.resolvedGit?.key === key && existsSync(this.resolvedGit.path)) return this.resolvedGit.path;
    const path = locateCommandPath('git');
    this.resolvedGit = path ? { key, path } : undefined;
    return path;
  }

  async checkInstalled(): Promise<{ readonly installed: boolean; readonly version?: string; readonly error?: string }> {
    const res = await this.run({
      cwd: process.cwd(),
      args: ['--version'],
      timeoutMs: this.readTimeoutMs,
      skipConfigPrefix: true,
    });
    if (res.spawnErrorCode === 'ENOENT' || res.exitCode !== 0) {
      return { installed: false, error: res.stderr || '未检测到系统 Git 可执行文件' };
    }
    const version = res.stdout.toString('utf-8').trim();
    return { installed: true, version };
  }

  async run(options: GitRunOptions & { readonly skipConfigPrefix?: boolean }): Promise<GitRunResult> {
    const startedAt = Date.now();
    if (this.disposed) {
      return {
        exitCode: null,
        signal: null,
        stdout: Buffer.alloc(0),
        stderr: 'Git 服务已关闭',
        timedOut: false,
        aborted: true,
        truncated: false,
        durationMs: 0,
      };
    }

    const executable = this.resolveExecutable();
    if (!executable) {
      return {
        exitCode: null,
        signal: null,
        stdout: Buffer.alloc(0),
        stderr: '未检测到系统 Git 可执行文件',
        timedOut: false,
        aborted: false,
        truncated: false,
        spawnErrorCode: 'ENOENT',
        durationMs: Date.now() - startedAt,
      };
    }

    const prefixArgs = options.skipConfigPrefix ? [] : ['-c', 'core.quotepath=false', '-c', 'color.ui=false'];
    const args = [...prefixArgs, ...options.args];
    const timeoutMs = options.timeoutMs ?? (options.isWrite ? this.writeTimeoutMs : this.readTimeoutMs);
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const env = buildIsolatedGitEnv({ ...(this.baseEnv ?? {}), ...(options.extraEnv ?? {}) });

    let markSettled!: () => void;
    const settledPromise = new Promise<void>((r) => {
      markSettled = r;
    });
    this.activePromises.add(settledPromise);

    return new Promise<GitRunResult>((resolveRun) => {
      let child: ChildProcess;
      try {
        child = spawn(executable, args, {
          cwd: options.cwd,
          env,
          shell: false,
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        this.activePromises.delete(settledPromise);
        markSettled();
        resolveRun({
          exitCode: null,
          signal: null,
          stdout: Buffer.alloc(0),
          stderr: sanitizeGitStderr(err instanceof Error ? err.message : String(err)),
          timedOut: false,
          aborted: false,
          truncated: false,
          ...(code ? { spawnErrorCode: code } : {}),
          durationMs: Date.now() - startedAt,
        });
        return;
      }

      this.activeChildren.add(child);
      const stdoutChunks: Buffer[] = [];
      let stdoutLen = 0;
      let truncated = false;
      const stderrChunks: Buffer[] = [];
      let stderrLen = 0;
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let spawnErrorCode: string | undefined;

      let timer: NodeJS.Timeout | undefined;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          killProcessTree(child);
        }, timeoutMs);
        timer.unref();
      }

      const onAbort = () => {
        aborted = true;
        killProcessTree(child);
      };
      if (options.signal?.aborted) {
        onAbort();
      } else {
        options.signal?.addEventListener('abort', onAbort, { once: true });
      }

      child.stdout?.on('data', (chunk: Buffer | string) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        if (stdoutLen < maxOutputBytes) {
          const remaining = maxOutputBytes - stdoutLen;
          if (buf.length <= remaining) {
            stdoutChunks.push(buf);
            stdoutLen += buf.length;
          } else {
            stdoutChunks.push(buf.subarray(0, remaining));
            stdoutLen += remaining;
            truncated = true;
          }
        } else {
          truncated = true;
        }
      });

      child.stderr?.on('data', (chunk: Buffer | string) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        if (stderrLen < MAX_STDERR_BYTES) {
          const slice = buf.subarray(0, MAX_STDERR_BYTES - stderrLen);
          stderrChunks.push(slice);
          stderrLen += slice.length;
        }
      });

      if (options.stdin !== undefined && child.stdin) {
        child.stdin.on('error', () => {
          // Ignore EPIPE if git exits before reading stdin
        });
        child.stdin.end(options.stdin);
      } else {
        child.stdin?.end();
      }

      const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        this.activeChildren.delete(child);
        this.activePromises.delete(settledPromise);
        markSettled();
        resolveRun({
          exitCode,
          signal,
          stdout: Buffer.concat(stdoutChunks),
          stderr: sanitizeGitStderr(Buffer.concat(stderrChunks).toString('utf-8')),
          timedOut,
          aborted,
          truncated,
          ...(spawnErrorCode ? { spawnErrorCode } : {}),
          durationMs: Date.now() - startedAt,
        });
      };

      child.once('error', (err) => {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        // Invalidate for the next request. Never replay a possibly mutating operation.
        if (this.resolvedGit?.path === executable) this.resolvedGit = undefined;
        if (code) spawnErrorCode = code;
        if (stderrLen === 0) {
          const msg = Buffer.from(err instanceof Error ? err.message : String(err), 'utf-8');
          stderrChunks.push(msg.subarray(0, MAX_STDERR_BYTES));
          stderrLen += msg.length;
        }
        finish(null, null);
      });

      child.once('close', (code, sig) => {
        finish(code, sig);
      });
    });
  }

  dispose(): void {
    void this.disposeAsync();
  }

  async disposeAsync(): Promise<void> {
    this.disposed = true;
    for (const child of this.activeChildren) {
      killProcessTree(child);
    }
    this.activeChildren.clear();
    if (this.activePromises.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.activePromises]),
        new Promise<void>((resolveWait) => {
          const t = setTimeout(resolveWait, 1500);
          t.unref();
        }),
      ]);
    }
  }
}
