import { execFile } from 'node:child_process';
import { GitDriver } from './driver.js';

export const BASE_REMOTE_ENV: Readonly<Record<string, string>> = {
  GIT_ALLOW_PROTOCOL: 'https:http:ssh:file:git',
  GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=10',
  GIT_NO_LAZY_FETCH: '1',
};

export interface WindowsProxySettings {
  readonly enabled: boolean;
  readonly server?: string;
  readonly override?: string;
}

export interface ParsedProxyTargets {
  readonly httpProxy?: string;
  readonly httpsProxy?: string;
  readonly allProxy?: string;
}

export interface ProxyResolveDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly readWindowsProxy?: () => Promise<WindowsProxySettings | null>;
}

const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'] as const;
const WIN_INTERNET_SETTINGS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const CACHE_TTL_MS = 10_000;

let cachedWindowsProxy: { readonly at: number; readonly value: WindowsProxySettings | null } | undefined;

export function clearWindowsProxyCacheForTest(): void {
  cachedWindowsProxy = undefined;
}

export function isHttpRemoteUrl(rawUrl: string): boolean {
  return /^https?:\/\//i.test(rawUrl.trim());
}

function isLoopbackRemoteUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '::1' || host === '[::1]' || host.startsWith('127.');
  } catch {
    return false;
  }
}

export function hasExplicitEnvProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  return PROXY_ENV_KEYS.some((key) => {
    const val = env[key];
    return typeof val === 'string' && val.trim().length > 0;
  });
}

function normalizeProxyEndpoint(raw: string, defaultScheme: 'http' | 'socks5h' = 'http'): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\s\0]/.test(trimmed)) return undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return trimmed;
  }
  // Windows ProxyServer often lists host:port without scheme; HTTP CONNECT proxy uses http://
  return `${defaultScheme}://${trimmed}`;
}

export function parseProxyServer(rawServer: string): ParsedProxyTargets {
  const trimmed = rawServer.trim();
  if (!trimmed) return {};
  if (!trimmed.includes('=')) {
    const normalized = normalizeProxyEndpoint(trimmed, 'http');
    return normalized ? { httpProxy: normalized, httpsProxy: normalized } : {};
  }

  let httpProxy: string | undefined;
  let httpsProxy: string | undefined;
  let socksProxy: string | undefined;

  for (const part of trimmed.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const proto = part.slice(0, eq).trim().toLowerCase();
    const val = part.slice(eq + 1).trim();
    if (!val) continue;
    if (proto === 'http') {
      httpProxy = normalizeProxyEndpoint(val, 'http');
    } else if (proto === 'https') {
      // Per-protocol Windows entry `https=127.0.0.1:7890` still speaks HTTP CONNECT by default
      httpsProxy = normalizeProxyEndpoint(val, 'http');
    } else if (proto === 'socks' || proto === 'socks5') {
      socksProxy = normalizeProxyEndpoint(val, 'socks5h');
    }
  }

  const out: { httpProxy?: string; httpsProxy?: string; allProxy?: string } = {};
  if (httpProxy) out.httpProxy = httpProxy;
  if (httpsProxy) out.httpsProxy = httpsProxy;
  if (socksProxy) {
    if (!out.httpProxy && !out.httpsProxy) {
      out.allProxy = socksProxy;
    } else {
      out.httpProxy ??= socksProxy;
      out.httpsProxy ??= socksProxy;
    }
  }
  return out;
}

function mapWildcardIpRange(entry: string): string | null {
  if (/^127\.(?:\*|\*\.\*|\*\.\*\.\*)$/.test(entry)) return '127.0.0.0/8';
  if (/^10\.(?:\*|\*\.\*|\*\.\*\.\*)$/.test(entry)) return '10.0.0.0/8';
  if (/^192\.168\.(?:\*|\*\.\*)$/.test(entry)) return '192.168.0.0/16';
  return null;
}

export function formatNoProxy(overrideRaw?: string, existingNoProxy?: string): string | undefined {
  const items: string[] = [];
  const seen = new Set<string>();
  const add = (token: string) => {
    const clean = token.trim();
    if (!clean || /[\r\n\s,\0]/.test(clean)) return;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    items.push(clean);
  };

  if (existingNoProxy) {
    for (const part of existingNoProxy.split(',')) {
      add(part);
    }
  }

  if (overrideRaw) {
    for (const rawEntry of overrideRaw.split(';')) {
      const entry = rawEntry.trim();
      if (!entry) continue;
      if (entry.toLowerCase() === '<local>') {
        add('localhost');
        add('127.0.0.1');
        add('::1');
        continue;
      }
      if (entry.startsWith('*.') && !entry.slice(2).includes('*')) {
        add(entry.slice(1));
        continue;
      }
      const cidr = mapWildcardIpRange(entry);
      if (cidr) {
        add(cidr);
        continue;
      }
      if (entry.includes('*') && entry !== '*') {
        // libcurl NO_PROXY does not support arbitrary glob patterns like foo*bar
        continue;
      }
      add(entry);
    }
  }

  return items.length > 0 ? items.join(',') : undefined;
}

export function parseRegQueryOutput(stdout: string): WindowsProxySettings | null {
  let enabled = false;
  let server: string | undefined;
  let override: string | undefined;
  let matched = false;

  for (const line of stdout.split(/\r?\n/)) {
    const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i.exec(line);
    if (enableMatch) {
      matched = true;
      const rawNum = enableMatch[1]!.toLowerCase();
      enabled = rawNum.startsWith('0x') ? Number.parseInt(rawNum, 16) === 1 : Number.parseInt(rawNum, 10) === 1;
      continue;
    }
    const serverMatch = /^\s*ProxyServer\s+REG_(?:SZ|EXPAND_SZ)\s*(.*)$/i.exec(line);
    if (serverMatch) {
      matched = true;
      const val = serverMatch[1]?.trim();
      if (val) server = val;
      continue;
    }
    const overrideMatch = /^\s*ProxyOverride\s+REG_(?:SZ|EXPAND_SZ)\s*(.*)$/i.exec(line);
    if (overrideMatch) {
      matched = true;
      const val = overrideMatch[1]?.trim();
      if (val) override = val;
    }
  }

  return matched ? { enabled, ...(server ? { server } : {}), ...(override ? { override } : {}) } : null;
}

async function queryWindowsInternetSettings(): Promise<WindowsProxySettings | null> {
  if (cachedWindowsProxy && Date.now() - cachedWindowsProxy.at < CACHE_TTL_MS) {
    return cachedWindowsProxy.value;
  }

  const value = await new Promise<WindowsProxySettings | null>((resolve) => {
    execFile(
      'reg.exe',
      ['query', WIN_INTERNET_SETTINGS_KEY],
      { windowsHide: true, timeout: 1500, encoding: 'utf8', maxBuffer: 64 * 1024 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(null);
          return;
        }
        resolve(parseRegQueryOutput(stdout));
      },
    );
  });

  cachedWindowsProxy = { at: Date.now(), value };
  return value;
}

async function hasExplicitGitConfigProxy(driver: GitDriver, cwd: string, remoteUrl: string): Promise<boolean> {
  // exitCode === 0 even with empty stdout ("") means the user explicitly configured direct/proxy policy
  const httpRes = await driver.run({
    cwd,
    args: ['config', '--get-urlmatch', 'http.proxy', remoteUrl],
    timeoutMs: 1500,
    skipConfigPrefix: true,
  });
  if (httpRes.exitCode === 0) return true;

  if (remoteUrl.trim().toLowerCase().startsWith('https://')) {
    const httpsRes = await driver.run({
      cwd,
      args: ['config', '--get', 'https.proxy'],
      timeoutMs: 1500,
      skipConfigPrefix: true,
    });
    if (httpsRes.exitCode === 0) return true;
  }
  return false;
}

/**
 * Resolves per-invocation remote network environment variables.
 * Priority: process env proxy -> Git config (including explicit empty value) -> Windows system proxy.
 */
export async function resolveRemoteNetworkEnv(
  driver: GitDriver,
  cwd: string,
  remoteUrl: string,
  deps?: ProxyResolveDeps,
): Promise<Record<string, string>> {
  const result: Record<string, string> = { ...BASE_REMOTE_ENV };
  const platform = deps?.platform ?? process.platform;
  const env = deps?.env ?? process.env;

  if (platform !== 'win32' || !isHttpRemoteUrl(remoteUrl) || isLoopbackRemoteUrl(remoteUrl)) {
    return result;
  }
  if (hasExplicitEnvProxy(env)) {
    return result;
  }
  if (await hasExplicitGitConfigProxy(driver, cwd, remoteUrl)) {
    return result;
  }

  const sysProxy = await (deps?.readWindowsProxy ?? queryWindowsInternetSettings)();
  if (!sysProxy?.enabled || !sysProxy.server) {
    return result;
  }

  const targets = parseProxyServer(sysProxy.server);
  if (!targets.httpProxy && !targets.httpsProxy && !targets.allProxy) {
    return result;
  }

  if (targets.httpProxy) result.HTTP_PROXY = targets.httpProxy;
  if (targets.httpsProxy) result.HTTPS_PROXY = targets.httpsProxy;
  if (targets.allProxy) result.ALL_PROXY = targets.allProxy;

  const existingNoProxy = env.NO_PROXY || env.no_proxy;
  const noProxy = formatNoProxy(sysProxy.override, existingNoProxy);
  if (noProxy) {
    result.NO_PROXY = noProxy;
  }

  return result;
}
