import { promisify } from 'node:util';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants as fsConstants, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import type { CliProbeErrorCode } from '../core/types.js';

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

const SHIM_CACHE_TTL_MS = 30_000;
const shimResolutionCache = new Map<string, { expires: number; target: string; shimDir?: string }>();

const STANDARD_CMD_SET_VARS = new Set([
  'dp0',
  '_prog',
  'node_path',
  'pathext',
  'node_exe',
  'npm_cli_js',
  'npx_cli_js',
  'basedir',
  'prog',
  'ret',
]);

export interface CliCommandValidationOk {
  readonly ok: true;
  readonly normalized: string;
  readonly isExplicitPath: boolean;
}

export interface CliCommandValidationError {
  readonly ok: false;
  readonly normalized: string;
  readonly code: Extract<CliProbeErrorCode, 'EMPTY' | 'SHORTCUT' | 'NOT_FOUND' | 'IS_DIRECTORY'>;
  readonly error: string;
}

export type CliCommandValidation = CliCommandValidationOk | CliCommandValidationError;

/**
 * Trim whitespace and strip a single pair of matching outer quotes (e.g. from
 * Windows Explorer "Copy as path").
 */
export function normalizeCliCommand(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

export function isExplicitCommandPath(command: string, platform: NodeJS.Platform = process.platform): boolean {
  return /[/\\]/.test(command) || (platform === 'win32' && /^[A-Za-z]:/.test(command));
}

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExistingDirectory(filePath: string): boolean {
  try {
    return statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Validate a user-supplied CLI command name or explicit path before probing or saving.
 */
export function validateCliCommandInput(
  raw: string,
  platform: NodeJS.Platform = process.platform,
): CliCommandValidation {
  const normalized = normalizeCliCommand(raw);
  if (!normalized) {
    return {
      ok: false,
      normalized,
      code: 'EMPTY',
      error: '请填写本地 CLI 命令名或可执行路径',
    };
  }
  if (/\.lnk$/i.test(normalized)) {
    return {
      ok: false,
      normalized,
      code: 'SHORTCUT',
      error: '不能直接使用 Windows 快捷方式（.lnk），请选择实际的可执行文件（.exe / .cmd / .bat）。',
    };
  }
  const explicit = isExplicitCommandPath(normalized, platform);
  if (explicit) {
    if (isExistingDirectory(normalized)) {
      return {
        ok: false,
        normalized,
        code: 'IS_DIRECTORY',
        error: `填写的是文件夹而不是可执行文件：${normalized}。请选择目录内的可执行文件。`,
      };
    }
    if (isExistingFile(normalized)) {
      return { ok: true, normalized, isExplicitPath: true };
    }
    if (platform === 'win32' && !extname(normalized)) {
      for (const ext of ['.exe', '.cmd', '.bat']) {
        const candidate = normalized + ext;
        if (isExistingFile(candidate)) {
          return { ok: true, normalized: candidate, isExplicitPath: true };
        }
      }
    }
    return {
      ok: false,
      normalized,
      code: 'NOT_FOUND',
      error: `未找到指定文件：${normalized}。请检查路径是否正确，或点击「浏览…」重新选择。`,
    };
  }
  return { ok: true, normalized, isExplicitPath: false };
}

export function getWindowsPathValue(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') return env.PATH ?? '';
  if (env.PATH !== undefined) return env.PATH;
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === 'path' && typeof value === 'string') return value;
  }
  return '';
}

function getWindowsPathextList(env: NodeJS.ProcessEnv): string[] {
  let raw = env.PATHEXT;
  if (raw === undefined) {
    for (const [key, value] of Object.entries(env)) {
      if (key.toLowerCase() === 'pathext' && typeof value === 'string') {
        raw = value;
        break;
      }
    }
  }
  const parsed = (raw ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.startsWith('.') && e !== '.ps1' && e !== '.lnk');

  // Prefer .exe, then .cmd/.bat, then remaining PATHEXT entries
  const priority = ['.exe', '.cmd', '.bat'];
  const ordered: string[] = [];
  for (const ext of priority) {
    if (!ordered.includes(ext)) ordered.push(ext);
  }
  for (const ext of parsed) {
    if (!ordered.includes(ext)) ordered.push(ext);
  }
  return ordered;
}

export function resolveExecutableInDirectory(
  dir: string,
  command: string,
  options: { readonly env?: NodeJS.ProcessEnv; readonly platform?: NodeJS.Platform } = {},
): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;

  if (platform === 'win32') {
    const ext = extname(command).toLowerCase();
    if (ext) {
      if (ext === '.lnk') return null;
      const exact = join(dir, command);
      return isExistingFile(exact) ? exact : null;
    }
    for (const candidateExt of getWindowsPathextList(env)) {
      const candidate = join(dir, command + candidateExt);
      if (isExistingFile(candidate)) return candidate;
    }
    return null;
  }

  const candidate = join(dir, command);
  if (!isExistingFile(candidate)) return null;
  try {
    accessSync(candidate, fsConstants.X_OK);
    return candidate;
  } catch {
    return null;
  }
}

/**
 * Search PATH entries directly for a bare command name.
 * Unlike Windows `where.exe`, this never implicitly searches CWD unless CWD is
 * explicitly in PATH, preventing local-repo shadowing / hijacking.
 */
export function locateCommandInPath(
  command: string,
  options: { readonly env?: NodeJS.ProcessEnv; readonly platform?: NodeJS.Platform } = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const normalized = normalizeCliCommand(command);
  if (!normalized || isExplicitCommandPath(normalized, platform) || /\.lnk$/i.test(normalized)) {
    return [];
  }

  const sep = platform === 'win32' ? ';' : ':';
  const rawPath = getWindowsPathValue(env, platform);
  const dirs = rawPath
    .split(sep)
    .map((segment) => segment.trim().replace(/^"(.*)"$/, '$1'))
    .filter((segment) => segment && segment !== '.' && segment !== './' && segment !== '.\\');

  const hits: string[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    const found = resolveExecutableInDirectory(dir, normalized, { env, platform });
    if (!found) continue;
    const key = platform === 'win32' ? found.toLowerCase() : found;
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push(found);
  }
  return hits;
}

/**
 * Check whether a Windows .cmd script appears to set custom environment variables
 * outside standard npm/pnpm/yarn/volta shims. If so, we should NOT unwrap it to
 * a raw JS entrypoint because doing so would silently discard wrapper semantics.
 */
function hasCustomCmdWrapperSemantics(content: string): boolean {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^@?rem\b/i.test(line) || line.startsWith('::')) continue;
    // Match `set VAR=...`, `@SET "VAR=..."`, `set /a ...`, etc. (but not SETLOCAL)
    const setMatch = /^@?set(?:\s+\/[a-z])?\s+"?([A-Za-z_][A-Za-z0-9_]*)\s*=/i.exec(line);
    if (setMatch?.[1]) {
      const varName = setMatch[1].toLowerCase();
      if (!STANDARD_CMD_SET_VARS.has(varName)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Verify a candidate token on a .cmd line is not followed by hardcoded extra
 * arguments before `%*` (e.g. `node "%~dp0\cli.js" --flag %*`), which would be
 * lost if unwrapped directly.
 */
function hasHardcodedArgsAfterMatch(line: string, matchEndIndex: number): boolean {
  const tail = line.slice(matchEndIndex).replace(/^"/, '').trim();
  if (!tail) return false;
  // Standard shims end with `%*` or `"%*"` (optionally preceded by whitespace)
  return !/^"?%\*"?$/.test(tail);
}

/**
 * Parse a Windows npm/pnpm .cmd shim to locate its real .js or .exe entrypoint.
 * Bypasses cmd.exe quoting issues and the 8191-character command line limit,
 * while refusing to unwrap custom wrapper scripts that set extra env vars or
 * inject hardcoded CLI arguments.
 */
export function parseWindowsCmdShim(cmdPath: string): string | null {
  if (!isExistingFile(cmdPath)) return null;
  let content: string;
  try {
    content = readFileSync(cmdPath, 'utf-8');
  } catch {
    return null;
  }

  if (hasCustomCmdWrapperSemantics(content)) {
    return null;
  }

  const shimDir = dirname(cmdPath);
  const candidates: string[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^@?rem\b/i.test(line) || line.startsWith('::')) continue;

    for (const match of line.matchAll(/%~?dp0%?\\([^"\r\n]+)/gi)) {
      const fullEnd = (match.index ?? 0) + match[0].length;
      const rawTail = (match[1] ?? '').trim();
      const raw = rawTail.replace(/\\/g, '/').replace(/\s+%\*.*$/, '').trim();
      if (!raw) continue;
      // If unquoted, check if there are extra args between the file token and %*
      if (/\s+/.test(raw) && !isExistingFile(join(shimDir, raw))) continue;
      if (hasHardcodedArgsAfterMatch(line, fullEnd)) continue;
      candidates.push(join(shimDir, raw));
    }

    for (const match of line.matchAll(/%([A-Z_][A-Z0-9_]*)%\\([^"\r\n]+)/gi)) {
      const varName = match[1] ?? '';
      if (/^~?dp0$/i.test(varName)) continue;
      const envVal = process.env[varName];
      if (!envVal) continue;
      const fullEnd = (match.index ?? 0) + match[0].length;
      const raw = (match[2] ?? '').replace(/\\/g, '/').replace(/\s+%\*.*$/, '').trim();
      if (!raw) continue;
      if (hasHardcodedArgsAfterMatch(line, fullEnd)) continue;
      candidates.push(join(envVal, raw));
    }

    // Absolute quoted paths like "C:\Users\...\agy.exe" %*
    for (const match of line.matchAll(/"([A-Za-z]:\\[^"\r\n]+\.(?:[cm]?js|exe))"/gi)) {
      const fullEnd = (match.index ?? 0) + match[0].length;
      if (match[1] && !hasHardcodedArgsAfterMatch(line, fullEnd)) {
        candidates.push(match[1]);
      }
    }
  }

  // Prefer .js entrypoint (runs cleanly under Node without cmd.exe)
  for (const candidate of candidates) {
    if (/\.[cm]?js$/i.test(candidate) && isExistingFile(candidate)) return candidate;
  }

  // Fallback to native .exe entrypoint
  for (const candidate of candidates) {
    const tail = candidate.split(/[/\\]/).pop() ?? '';
    if (/\.exe$/i.test(tail) && !/^node(\.exe)?$/i.test(tail) && isExistingFile(candidate)) {
      return candidate;
    }
  }

  return null;
}

function resolveNodeForShim(shimDir?: string): string {
  if (shimDir) {
    const siblingNode = join(shimDir, 'node.exe');
    if (isExistingFile(siblingNode)) return siblingNode;
  }
  const pathNode = locateCommandInPath('node')[0];
  if (pathNode) return pathNode;
  return process.execPath;
}

export function locateCommandPath(rawCommand: string): string | null {
  const normalized = normalizeCliCommand(rawCommand);
  if (!normalized || /\.lnk$/i.test(normalized)) return null;

  if (isExplicitCommandPath(normalized)) {
    if (isExistingFile(normalized)) return normalized;
    if (process.platform === 'win32' && !extname(normalized)) {
      for (const ext of ['.exe', '.cmd', '.bat']) {
        const candidate = normalized + ext;
        if (isExistingFile(candidate)) return candidate;
      }
    }
    return null;
  }

  return locateCommandInPath(normalized)[0] ?? null;
}

export function resolveSpawnPlan(rawCommand: string, args: readonly string[]): ResolvedSpawnPlan {
  const command = normalizeCliCommand(rawCommand);
  if (process.platform !== 'win32') {
    return { command, args: [...args], shell: false };
  }

  const cacheKey = `${command}\0${getWindowsPathValue()}\0${process.env.PATHEXT ?? ''}`;
  const cached = shimResolutionCache.get(cacheKey);
  let resolvedTarget: string | null = null;
  let shimDir: string | undefined;

  if (cached && cached.expires > Date.now() && isExistingFile(cached.target)) {
    resolvedTarget = cached.target;
    shimDir = cached.shimDir;
  } else {
    if (cached) shimResolutionCache.delete(cacheKey);
    const found = locateCommandPath(command);
    if (found && /\.(cmd|bat)$/i.test(found)) {
      const unwrapped = parseWindowsCmdShim(found);
      if (unwrapped) {
        resolvedTarget = unwrapped;
        shimDir = dirname(found);
      } else {
        resolvedTarget = found;
      }
    } else {
      resolvedTarget = found;
    }
    if (resolvedTarget) {
      if (shimResolutionCache.size >= 128) {
        shimResolutionCache.delete(shimResolutionCache.keys().next().value!);
      }
      shimResolutionCache.set(cacheKey, {
        expires: Date.now() + SHIM_CACHE_TTL_MS,
        target: resolvedTarget,
        shimDir,
      });
    }
  }

  if (!resolvedTarget) {
    // Let spawn report ENOENT. Never hand an unresolved command to the shell.
    return { command, args: [...args], shell: false };
  }

  if (/\.[cm]?js$/i.test(resolvedTarget)) {
    return {
      command: resolveNodeForShim(shimDir),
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
    if (child.exitCode !== null || child.signalCode !== null) return;
    const fallbackKill = () => {
      try {
        if (!child.killed && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      } catch {
        // ignore
      }
    };
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 1500,
        killSignal: 'SIGKILL',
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

export function clearCliProbeCache(rawCommand?: string): void {
  if (!rawCommand) {
    probes.clear();
    shimResolutionCache.clear();
    return;
  }
  const normalized = normalizeCliCommand(rawCommand);
  for (const key of probes.keys()) {
    if (key.includes(JSON.stringify(normalized))) {
      probes.delete(key);
    }
  }
  for (const key of shimResolutionCache.keys()) {
    if (key.startsWith(`${normalized}\0`)) {
      shimResolutionCache.delete(key);
    }
  }
}

/** Async doctor path. Keep the synchronous public helper for existing SDK clients. */
export function probeCliVersionAsync(
  rawCommand: string,
  options: { readonly fresh?: boolean } = {},
): Promise<Health> {
  const normalized = normalizeCliCommand(rawCommand);
  if (options.fresh) {
    clearCliProbeCache(normalized);
  }
  const key = JSON.stringify([normalized, process.cwd(), getWindowsPathValue(), process.env.PATHEXT]);
  const cached = probes.get(key);
  if (cached && cached.expires > Date.now()) return cached.result;
  if (probes.size >= 128) probes.delete(probes.keys().next().value!);
  const result = checkVersion(normalized);
  probes.set(key, { expires: Date.now() + 30_000, result });
  return result;
}

async function checkVersion(rawCommand: string): Promise<Health> {
  const validation = validateCliCommandInput(rawCommand);
  if (!validation.ok) {
    return { ok: false, error: validation.error, errorCode: validation.code };
  }
  const path = locateCommandPath(validation.normalized);
  if (!path) {
    return {
      ok: false,
      error: `未在当前 PATH 中找到命令 "${validation.normalized}"`,
      errorCode: 'NOT_FOUND',
    };
  }
  try {
    const plan = resolveSpawnPlan(path, ['--version']);
    const { stdout } = await execAsync(plan.command, plan.args, { timeout: 8000, windowsHide: true });
    return { ok: true, path, version: stdout.trim().split(/\r?\n/)[0] || 'installed' };
  } catch (err) {
    return versionError(path, err);
  }
}

export function probeCliVersion(rawCommand: string): {
  readonly ok: boolean;
  readonly path?: string;
  readonly version?: string;
  readonly error?: string;
  readonly errorCode?: CliProbeErrorCode;
} {
  const validation = validateCliCommandInput(rawCommand);
  if (!validation.ok) {
    return { ok: false, error: validation.error, errorCode: validation.code };
  }
  const path = locateCommandPath(validation.normalized);
  if (!path) {
    return {
      ok: false,
      error: `未在当前 PATH 中找到命令 "${validation.normalized}"`,
      errorCode: 'NOT_FOUND',
    };
  }

  const plan = resolveSpawnPlan(path, ['--version']);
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
  return { ok: false, path, error: msg.split(/\r?\n/)[0], errorCode: 'EXEC_FAILED' };
}

// A detached helper can inherit the CLI's stdio. 'exit' proves the CLI is gone;
// 'close' also waits for every copy of the pipe handles, possibly forever.
const PIPE_DRAIN_MS = 500;

export function spawnNdjsonCli(options: NdjsonSpawnOptions): AsyncGenerator<RawStreamEvent> {
  return streamCli(options, 'ndjson');
}

export function spawnTextCli(options: NdjsonSpawnOptions): AsyncGenerator<RawStreamEvent> {
  return streamCli(options, 'text');
}

async function* streamCli(options: NdjsonSpawnOptions, format: 'ndjson' | 'text'): AsyncGenerator<RawStreamEvent> {
  if (options.signal?.aborted) {
    yield { kind: 'exit', code: null, stderr: '', timedOut: false };
    return;
  }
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

  // Ending this stream flushes readline's final unterminated line and the UTF-8
  // decoder. Destroying the underlying socket alone does neither reliably.
  const output = new PassThrough();
  child.stdout.on('error', err => output.destroy(err));
  child.stdout.pipe(output);
  child.stdin.on('error', () => {}); // EPIPE when a CLI exits without reading stdin.
  child.stdin.end(options.stdinText);

  const timeout = createInactivityTimeout(options.timeoutMs ?? 0, options.signal);
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) killProcessTree(child);
  };
  timeout.signal.addEventListener('abort', stop, { once: true });
  let spawnError: Error | undefined;
  let drainTimer: NodeJS.Timeout | undefined;
  const exitPromise = new Promise<number | null>(resolveExit => {
    child.once('error', err => {
      spawnError = err;
      // A failed spawn has no exit event. A failed kill is not proof of exit.
      if (!child.pid) {
        output.end();
        resolveExit(null);
      }
    });
    child.once('exit', code => {
      timeout.dispose();
      drainTimer = setTimeout(() => {
        child.stdout.unpipe(output);
        // Keep any bytes already read into Node while the consumer was paused.
        if (!output.writableEnded) output.end(child.stdout.read() ?? undefined);
        child.stdout.destroy();
        child.stderr.destroy();
        resolveExit(code);
      }, PIPE_DRAIN_MS);
    });
    child.once('close', code => {
      clearTimeout(drainTimer);
      if (!output.writableEnded) output.end();
      resolveExit(code);
    });
  });

  try {
    if (format === 'text') {
      for await (const text of output.setEncoding('utf8')) {
        timeout.reset();
        yield { kind: 'text', line: text };
      }
    } else {
      const rl = createInterface({ input: output, crlfDelay: Infinity });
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
    if (spawnError) throw spawnError;
    yield { kind: 'exit', code, stderr: stderrBuf.trim(), timedOut: timeout.timedOut };
  } finally {
    timeout.dispose();
    timeout.signal.removeEventListener('abort', stop);
    output.destroy();
    if (!timeout.signal.aborted) stop();
    await exitPromise;
  }
}
