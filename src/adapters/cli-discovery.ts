import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, normalize, resolve } from 'node:path';
import type { AdapterKind } from '../core/types.js';
import {
  getWindowsPathValue,
  locateCommandInPath,
  normalizeCliCommand,
  resolveExecutableInDirectory,
} from './process.js';

/**
 * Execution environment descriptor for CLI discovery.
 * Phase 1 implements `'local'`; reserved for future WSL / SSH host discovery.
 */
export type ExecutionEnvironment = { readonly kind: 'local' };

export interface CliCandidate {
  readonly path: string;
  readonly source: 'path' | 'common-dir';
  readonly sourceLabel: string;
}

export interface CliGuidance {
  readonly installHint?: string;
  readonly findPathCommand: string;
  readonly platform: NodeJS.Platform;
}

export interface DiscoverCliOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly environment?: ExecutionEnvironment;
  readonly maxCandidates?: number;
}

interface CommonDirSpec {
  readonly dir: string;
  readonly label: string;
}

const DEFAULT_INSTALL_HINTS: Partial<Record<AdapterKind, string>> = {
  claude: 'npm install -g @anthropic-ai/claude-code',
  codex: 'npm install -g @openai/codex',
  gemini: 'npm install -g @google/gemini-cli',
  agy: '请确认已安装 Antigravity CLI (agy)，或直接浏览选择 agy 可执行文件',
  dsh: '请确认已安装 DeepSeek Harness (dsh)，或直接浏览选择 dsh 可执行文件',
  'custom-cli': '可填写命令名，或点击「浏览…」直接选择本机可执行文件（.exe / .cmd / .bat / 脚本）',
};

function isUncOrRemotePath(p: string): boolean {
  return /^(\\\\|\/\/)/.test(p.trim());
}

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key]) return env[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && v) return v;
  }
  return undefined;
}

function buildCommonCliDirs(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  home: string,
): CommonDirSpec[] {
  const specs: CommonDirSpec[] = [];
  const add = (dir: string | undefined, label: string) => {
    const trimmed = dir?.trim().replace(/^"(.*)"$/, '$1');
    if (!trimmed || isUncOrRemotePath(trimmed)) return;
    specs.push({ dir: normalize(trimmed), label });
  };

  if (platform === 'win32') {
    const appData = getEnvCaseInsensitive(env, 'APPDATA');
    const localAppData = getEnvCaseInsensitive(env, 'LOCALAPPDATA');
    const userProfile = getEnvCaseInsensitive(env, 'USERPROFILE') || home;
    const pnpmHome = getEnvCaseInsensitive(env, 'PNPM_HOME');
    const voltaHome = getEnvCaseInsensitive(env, 'VOLTA_HOME');
    const nvmSymlink = getEnvCaseInsensitive(env, 'NVM_SYMLINK');
    const npmPrefix = getEnvCaseInsensitive(env, 'npm_config_prefix');
    const programFiles = getEnvCaseInsensitive(env, 'ProgramFiles');

    if (appData) add(join(appData, 'npm'), 'npm 全局目录');
    if (npmPrefix) add(npmPrefix, 'npm 自定义目录');
    if (pnpmHome) add(pnpmHome, 'pnpm 目录 (PNPM_HOME)');
    if (localAppData) add(join(localAppData, 'pnpm'), 'pnpm 全局目录');
    if (userProfile) {
      add(join(userProfile, '.local', 'bin'), '用户本地目录 (~/.local/bin)');
      add(join(userProfile, '.claude', 'local'), 'Claude 本地目录');
      add(join(userProfile, '.claude', 'bin'), 'Claude 目录');
      add(join(userProfile, '.cargo', 'bin'), 'Cargo 目录');
      add(join(userProfile, '.bun', 'bin'), 'Bun 全局目录');
      add(join(userProfile, 'scoop', 'shims'), 'Scoop shims');
    }
    if (voltaHome) add(join(voltaHome, 'bin'), 'Volta 目录');
    else if (localAppData) add(join(localAppData, 'Volta', 'bin'), 'Volta 目录');
    if (localAppData) add(join(localAppData, 'Microsoft', 'WinGet', 'Links'), 'WinGet 链接目录');
    if (nvmSymlink) add(nvmSymlink, 'nvm 当前版本目录');
    if (programFiles) add(join(programFiles, 'nodejs'), 'Node.js 目录');
  } else {
    const pnpmHome = env.PNPM_HOME;
    const voltaHome = env.VOLTA_HOME;
    const npmPrefix = env.npm_config_prefix;
    if (home) {
      add(join(home, '.local', 'bin'), '用户本地目录 (~/.local/bin)');
      add(join(home, '.claude', 'local'), 'Claude 本地目录');
      add(join(home, '.npm-global', 'bin'), 'npm 全局目录');
      add(join(home, '.pnpm-global', 'bin'), 'pnpm 全局目录');
      if (platform === 'darwin') {
        add(join(home, 'Library', 'pnpm'), 'pnpm 全局目录');
      } else {
        add(join(home, '.local', 'share', 'pnpm'), 'pnpm 全局目录');
      }
      add(join(home, '.volta', 'bin'), 'Volta 目录');
      add(join(home, '.bun', 'bin'), 'Bun 全局目录');
      add(join(home, '.cargo', 'bin'), 'Cargo 目录');
      add(join(home, 'bin'), '用户 bin 目录');
    }
    if (pnpmHome) add(pnpmHome, 'pnpm 目录 (PNPM_HOME)');
    if (voltaHome) add(join(voltaHome, 'bin'), 'Volta 目录');
    if (npmPrefix) add(join(npmPrefix, 'bin'), 'npm 自定义目录');
    if (platform === 'darwin') {
      add('/opt/homebrew/bin', 'Homebrew 目录 (/opt/homebrew/bin)');
    }
    add('/usr/local/bin', '系统目录 (/usr/local/bin)');
  }

  return specs;
}

function dedupeKey(filePath: string, platform: NodeJS.Platform): string {
  const normalized = normalize(resolve(filePath));
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isReadableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== 'win32') {
      accessSync(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Discover candidate executable paths for a local CLI command without ever
 * executing any candidate binary. Checks current PATH first, then fixed
 * well-known installation directories (non-recursive).
 */
export function discoverLocalCliCandidates(
  rawCommand: string,
  options: DiscoverCliOptions = {},
): CliCandidate[] {
  const environment = options.environment ?? { kind: 'local' as const };
  if (environment.kind !== 'local') return [];

  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  const maxCandidates = options.maxCandidates ?? 8;

  const normalized = normalizeCliCommand(rawCommand);
  if (!normalized || /\.lnk$/i.test(normalized)) return [];

  // Extract a bare command name if the user typed an explicit path whose file
  // wasn't found, so we can still suggest known installations of the same CLI.
  const hasSep = /[/\\]/.test(normalized) || (platform === 'win32' && /^[A-Za-z]:/.test(normalized));
  const bareName = hasSep ? normalized.split(/[/\\]/).pop() ?? '' : normalized;
  const lookupName = platform === 'win32'
    ? bareName.replace(/\.(exe|cmd|bat|com)$/i, '')
    : bareName;
  if (!lookupName || /[\s"'<>|?*]/.test(lookupName)) return [];

  const results: CliCandidate[] = [];
  const seen = new Set<string>();
  const push = (filePath: string, source: 'path' | 'common-dir', sourceLabel: string) => {
    if (results.length >= maxCandidates) return;
    if (!isReadableFile(filePath, platform)) return;
    const key = dedupeKey(filePath, platform);
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ path: filePath, source, sourceLabel });
  };

  // 1. Current PATH hits
  const pathHits = locateCommandInPath(lookupName, { env, platform });
  for (const hit of pathHits) {
    push(hit, 'path', '当前 PATH');
  }

  // Track directories already checked via PATH so we don't duplicate labels
  const pathDirs = new Set(
    getWindowsPathValue(env, platform)
      .split(platform === 'win32' ? ';' : ':')
      .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
      .filter((d) => d && d !== '.' && d !== './' && d !== '.\\')
      .map((d) => dedupeKey(d, platform)),
  );

  // 2. Fixed common installation directories (non-recursive, never runs binaries)
  const commonDirs = buildCommonCliDirs(env, platform, home);
  const visitedDirs = new Set<string>();
  for (const spec of commonDirs) {
    if (results.length >= maxCandidates) break;
    const dirKey = dedupeKey(spec.dir, platform);
    if (visitedDirs.has(dirKey)) continue;
    visitedDirs.add(dirKey);

    const found = resolveExecutableInDirectory(spec.dir, lookupName, { env, platform });
    if (found) {
      const source = pathDirs.has(dirKey) ? 'path' : 'common-dir';
      const label = source === 'path' ? '当前 PATH' : spec.label;
      push(found, source, label);
    }
  }

  return results;
}

export function getCliGuidance(
  adapter: AdapterKind,
  command?: string,
  platform: NodeJS.Platform = process.platform,
): CliGuidance {
  const normalized = normalizeCliCommand(command ?? '');
  const fallbackName = adapter === 'custom-cli' ? '<命令名>' : adapter;
  const bare =
    normalized && !/[/\\]/.test(normalized) && !(platform === 'win32' && /^[A-Za-z]:/.test(normalized))
      ? normalized
      : fallbackName;

  const findPathCommand =
    platform === 'win32'
      ? `where.exe ${bare}`
      : `which ${bare}`;

  return {
    installHint: DEFAULT_INSTALL_HINTS[adapter],
    findPathCommand,
    platform,
  };
}
