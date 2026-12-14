import { promisify } from 'node:util';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

export interface ResolvedSpawnPlan {
  readonly command: string;
  readonly args: string[];
  readonly shell: boolean;
}

export interface NdjsonSpawnOptions {
  readonly onSpawn?: () => void;
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly stdinText?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export type RawStreamEvent =
  | { readonly kind: 'json'; readonly data: unknown }
  | { readonly kind: 'text'; readonly line: string }
  | { readonly kind: 'exit'; readonly code: number | null; readonly stderr: string; readonly timedOut?: boolean };

export interface InactivityTimeout {
  readonly signal: AbortSignal;
  readonly timedOut: boolean;
  reset(): void;
  dispose(): void;
}

export function formatTimeoutDuration(timeoutMs: number): string {
  if (timeoutMs < 1000) return `${timeoutMs}ms`;
  return `${Math.round(timeoutMs / 1000)}s`;
}

export function formatAdapterTimeoutError(label: string, timeoutMs: number): string {
  return `${label} 响应超时（${formatTimeoutDuration(timeoutMs)} 无有效输出）`;
}

/**
 * Shared inactivity timeout + external AbortSignal bridge used by both CLI
 * and HTTP API adapters so timeout and abort semantics stay identical.
 */
export function createInactivityTimeout(
  timeoutMs: number,
  externalSignal?: AbortSignal,
  onTimeout?: () => void,
): InactivityTimeout {
  const controller = new AbortController();
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  let disposed = false;

  const clear = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const onExternalAbort = () => {
    clear();
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };

  if (externalSignal?.aborted) {
    controller.abort();
  } else {
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  }

  const reset = () => {
    if (disposed || timedOut || controller.signal.aborted || timeoutMs <= 0) return;
    clear();
    timer = setTimeout(() => {
      if (disposed || externalSignal?.aborted) return;
      timedOut = true;
      onTimeout?.();
      if (!controller.signal.aborted) {
        controller.abort();
      }
    }, timeoutMs);
    timer.unref();
  };

  reset();

  return {
    get signal() {
      return controller.signal;
    },
    get timedOut() {
      return timedOut;
    },
    reset,
    dispose() {
      disposed = true;
      clear();
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

const shimResolutionCache = new Map<string, string | null>();

/**
 * Parse a Windows npm .cmd shim to locate its real .js or .exe entrypoint.
 * Adapted from Clowder AI's cli-spawn-win.ts to bypass cmd.exe quoting issues
 * and the 8191-character command line limit.
 */
export function parseWindowsCmdShim(cmdPath: string): string | null {
  if (!existsSync(cmdPath)) return null;
  let content: string;
  try {
    content = readFileSync(cmdPath, 'utf-8');
  } catch {
    return null;
  }

  const shimDir = dirname(cmdPath);
  const candidates: string[] = [];

  for (const match of content.matchAll(/%~?dp0%?\\([^"\r\n]+)/gi)) {
    const raw = (match[1] ?? '').replace(/\\/g, '/').replace(/\s+%\*.*$/, '').trim();
    if (raw) candidates.push(join(shimDir, raw));
  }

  for (const match of content.matchAll(/%([A-Z_][A-Z0-9_]*)%\\([^"\r\n]+)/gi)) {
    const varName = match[1] ?? '';
    if (/^~?dp0$/i.test(varName)) continue;
    const envVal = process.env[varName];
    if (!envVal) continue;
    const raw = (match[2] ?? '').replace(/\\/g, '/').replace(/\s+%\*.*$/, '').trim();
    if (raw) candidates.push(join(envVal, raw));
  }

  // Absolute quoted paths like "C:\Users\...\agy.exe" %*
  for (const match of content.matchAll(/"([A-Za-z]:\\[^"\r\n]+\.(?:[cm]?js|exe))"/gi)) {
    if (match[1]) candidates.push(match[1]);
  }

  // Prefer .js entrypoint (runs cleanly under Node without cmd.exe)
  for (const candidate of candidates) {
    if (/\.[cm]?js$/i.test(candidate) && existsSync(candidate)) return candidate;
  }

  // Fallback to native .exe entrypoint
  for (const candidate of candidates) {
    const tail = candidate.split(/[/\\]/).pop() ?? '';
    if (/\.exe$/i.test(tail) && !/^node(\.exe)?$/i.test(tail) && existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

function selectCommand(output: string): string | null {
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (process.platform === 'win32') {
    // Prefer .exe or .cmd over bare unix shims or .ps1
    const exe = lines.find((l) => /\.exe$/i.test(l) && existsSync(l));
    if (exe) return exe;
    const cmd = lines.find((l) => /\.(cmd|bat)$/i.test(l) && existsSync(l));
    if (cmd) return cmd;
  }

  return lines.find((l) => existsSync(l)) ?? null;
}

export function locateCommandPath(command: string): string | null {
  if (/[/\\]/.test(command) && existsSync(command)) {
    return command;
  }

  const lookupBin = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    const output = execFileSync(lookupBin, [command], {
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return selectCommand(output);
  } catch {
    return null;
  }
}

export function resolveSpawnPlan(command: string, args: readonly string[]): ResolvedSpawnPlan {
  if (process.platform !== 'win32') {
    return { command, args: [...args], shell: false };
  }

  const cacheKey = `${command}\0${process.env.PATH ?? ''}`;
  let resolvedTarget = shimResolutionCache.get(cacheKey);
  if (resolvedTarget === undefined) {
    const found = locateCommandPath(command);
    if (found && /\.(cmd|bat)$/i.test(found)) {
      resolvedTarget = parseWindowsCmdShim(found) ?? found;
    } else {
      resolvedTarget = found;
    }
    shimResolutionCache.set(cacheKey, resolvedTarget);
  }

  if (!resolvedTarget) {
    // Let spawn report ENOENT. Never hand an unresolved command to the shell.
    return { command, args: [...args], shell: false };
  }

  if (/\.[cm]?js$/i.test(resolvedTarget)) {
    return {
      command: process.execPath,
      args: [resolvedTarget, ...args],
      shell: false,
    };
  }

  if (/\.exe$/i.test(resolvedTarget)) {
    return {
      command: resolvedTarget,
      args: [...args],
      shell: false,
    };
  }

  if ([resolvedTarget, ...args].some(arg => /[&|<>^%!\r\n"]/.test(arg) || (/[()]/.test(arg) && !/[ \t]/.test(arg)))) {
    throw new Error('批处理参数含有不安全的控制字符，请配置原生可执行文件或 Node 入口。');
  }
  return {
    command: process.env.ComSpec ?? 'cmd.exe',
    args: ['/d', '/s', '/c', resolvedTarget, ...args],
    shell: false,
  };
}

export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid || child.killed) return;

  if (process.platform === 'win32') {
    const fallbackKill = () => {
      try {
        if (!child.killed) child.kill();
      } catch {
        // ignore
      }
    };
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.once('error', fallbackKill);
      killer.once('exit', (code) => {
        if (code !== 0) fallbackKill();
      });
      return;
    } catch {
      fallbackKill();
      return;
    }
  }

  const signalGroup = (signal: NodeJS.Signals) => {
    try { process.kill(-pid, signal); }
    catch {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill(signal); } catch { /* already exited */ }
      }
    }
  };
  signalGroup('SIGTERM');
  setTimeout(() => signalGroup('SIGKILL'), 1500).unref();
}

export const execAsync = promisify(execFile);
type Health = ReturnType<typeof probeCliVersion>;
const probes = new Map<string, { expires: number; result: Promise<Health> }>();

/** Async doctor path. Keep the synchronous public helper for existing SDK clients. */
export function probeCliVersionAsync(command: string): Promise<Health> {
  const key = JSON.stringify([command, process.cwd(), process.env.PATH, process.env.PATHEXT]);
  const cached = probes.get(key);
  if (cached && cached.expires > Date.now()) return cached.result;
  if (probes.size >= 128) probes.delete(probes.keys().next().value!);
  const result = checkVersion(command);
  probes.set(key, { expires: Date.now() + 30_000, result });
  return result;
}

async function checkVersion(command: string): Promise<Health> {
  let path: string | null = null;
  try {
    path = /[/\\]/.test(command) && existsSync(command) ? command :
      selectCommand((await execAsync(process.platform === 'win32' ? 'where.exe' : 'which', [command],
        { timeout: 5000, windowsHide: true })).stdout);
    if (!path) return { ok: false, error: '未找到命令 ' + command };
    const plan = resolveSpawnPlan(path, ['--version']);
    const {stdout} = await execAsync(plan.command, plan.args, { timeout: 8000, windowsHide: true });
    return { ok: true, path, version: stdout.trim().split(/\r?\n/)[0] || 'installed' };
  } catch (err) {
    if (!path) return { ok: false, error: '未找到命令 ' + command };
    return versionError(path, err);
  }
}

export function probeCliVersion(command: string): {
  readonly ok: boolean;
  readonly path?: string;
  readonly version?: string;
  readonly error?: string;
} {
  const path = locateCommandPath(command);
  if (!path) {
    return { ok: false, error: `未在 PATH 中找到命令 "${command}"` };
  }

  const plan = resolveSpawnPlan(command, ['--version']);
  try {
    const out = execFileSync(plan.command, plan.args, {
      encoding: 'utf-8',
      timeout: 8000,
      shell: plan.shell,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const firstLine = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    return { ok: true, path, version: firstLine ?? 'installed' };
  } catch (err) {
    return versionError(path, err);
  }
}

function versionError(path: string, err: unknown): Health {
  const msg = err instanceof Error ? err.message : String(err);
  // Some CLIs print version to stdout even with non-zero exit under restricted home dirs
  const maybeStdout =
    typeof err === 'object' && err !== null && 'stdout' in err && typeof err.stdout === 'string'
      ? err.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => /\d+\.\d+/.test(l))
      : undefined;
  if (maybeStdout) {
    return { ok: true, path, version: maybeStdout };
  }
  return { ok: false, path, error: msg.split(/\r?\n/)[0] };
}

/**
 * Spawn a CLI child process and yield parsed NDJSON objects line-by-line.
 * Key lesson from Clowder AI: stderr is buffered ONLY for diagnostics and
 * never resets the inactivity timeout.
 */
export async function* spawnNdjsonCli(options: NdjsonSpawnOptions): AsyncGenerator<RawStreamEvent> {
  const plan = resolveSpawnPlan(options.command, options.args);
  const child = spawn(plan.command, plan.args, {
    cwd: options.cwd,
    detached: process.platform !== 'win32',
    env: options.env ?? process.env,
    shell: plan.shell,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  if (options.onSpawn) child.once('spawn', options.onSpawn);
  let stderrBuf = '';
  const MAX_STDERR = 8192;
  child.stderr?.on('data', (chunk: Buffer | string) => {
    const str = typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
    if (stderrBuf.length < MAX_STDERR) {
      stderrBuf += str.slice(0, MAX_STDERR - stderrBuf.length);
    }
  });

  if (options.stdinText !== undefined && child.stdin) {
    child.stdin.on('error', () => {
      // Ignore EPIPE if child exits early
    });
    child.stdin.write(options.stdinText);
    child.stdin.end();
  } else {
    child.stdin?.end();
  }

  const timeout = createInactivityTimeout(options.timeoutMs ?? 0, options.signal, () => {
    killProcessTree(child);
  });

  const onAbort = () => {
    killProcessTree(child);
  };

  if (options.signal?.aborted) {
    killProcessTree(child);
  } else {
    options.signal?.addEventListener('abort', onAbort, { once: true });
  }

  const exitPromise = new Promise<number | null>((resolveExit, rejectExit) => {
    child.once('error', rejectExit);
    child.once('close', (code) => resolveExit(code));
  });

  try {
    if (child.stdout) {
      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      for await (const rawLine of rl) {
        const line = rawLine.trim();
        if (!line) continue;
        timeout.reset();
        try {
          yield { kind: 'json', data: JSON.parse(line) };
        } catch {
          yield { kind: 'text', line };
        }
      }
    }

    const code = await exitPromise;
    yield { kind: 'exit', code, stderr: stderrBuf.trim(), timedOut: timeout.timedOut };
  } finally {
    timeout.dispose();
    options.signal?.removeEventListener('abort', onAbort);
    if (child.exitCode === null && !child.killed) {
      killProcessTree(child);
    }
  }
}
