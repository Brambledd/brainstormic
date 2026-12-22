import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import type { CodexCapabilities, CodexHookStatus } from '../core/types.js';
import { execAsync, probeCliVersionAsync, probeCliVersion, resolveSpawnPlan } from './process.js';

export type { CodexCapabilities, CodexHookStatus } from '../core/types.js';

export interface CodexUserConfigInfo {
  readonly exists: boolean;
  readonly configPath: string;
  readonly hooksFeatureEnabled: boolean | 'unknown';
  readonly projectTrustMap: ReadonlyMap<string, 'trusted' | 'untrusted'>;
}

export interface CodexExecHelpFlags {
  readonly supportsSkipGitRepoCheck: boolean;
  readonly supportsSandbox: boolean;
  readonly supportsFullBypass: boolean;
  readonly supportsBypassHookTrust: boolean;
  readonly supportsNativeResume: boolean;
}

const DEFAULT_EXEC_FLAGS: CodexExecHelpFlags = {
  supportsSkipGitRepoCheck: true,
  supportsSandbox: true,
  supportsFullBypass: true,
  supportsBypassHookTrust: true,
  supportsNativeResume: true,
};

const execFlagsCache = new Map<string, CodexExecHelpFlags>();

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteTomlString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\\\/g, '\\')
      .replace(/\\"/g, '"')
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t');
  }
  return trimmed;
}

/** Normalize workspace paths so Windows UNC prefixes, slashes, and casing compare cleanly. */
export function normalizeCodexProjectPath(inputPath: string): string {
  let p = inputPath.trim();
  if (process.platform === 'win32') {
    p = p.replace(/^\\\\\?\\/, '');
  }
  p = resolve(p);
  const root = parse(p).root;
  if (p !== root) {
    p = p.replace(/[\\/]+$/, '');
  }
  if (process.platform === 'win32') {
    p = p.toLowerCase();
  }
  return p || root;
}

/** Walk up from `cwd` to determine whether the workspace sits inside a Git worktree/repo. */
export function isInsideGitRepository(cwd: string): boolean {
  let current = resolve(cwd);
  while (true) {
    if (existsSync(join(current, '.git'))) {
      return true;
    }
    const parent = dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

export function resolveCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.CODEX_HOME?.trim();
  return custom ? resolve(custom) : join(homedir(), '.codex');
}

/**
 * Purely read-only inspection of `$CODEX_HOME/config.toml` (`~/.codex/config.toml` by default).
 * Never mutates user config files.
 */
export function readCodexUserConfig(codexHome: string): CodexUserConfigInfo {
  const configPath = join(codexHome, 'config.toml');
  const projectTrustMap = new Map<string, 'trusted' | 'untrusted'>();
  let hooksFeatureEnabled: boolean | 'unknown' = 'unknown';

  if (!existsSync(configPath)) {
    return { exists: false, configPath, hooksFeatureEnabled, projectTrustMap };
  }

  let content: string;
  try {
    content = readFileSync(configPath, 'utf-8');
  } catch {
    return { exists: false, configPath, hooksFeatureEnabled, projectTrustMap };
  }

  let currentSection = '';
  let currentProjectPath: string | null = null;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

    if (line.startsWith('[') && line.endsWith(']')) {
      const header = line.slice(1, -1).trim();
      currentSection = header;
      currentProjectPath = null;
      const projMatch = /^projects\.(?:'([^']*)'|"((?:[^"\\]|\\.)*)"|([^\s.]+))$/.exec(header);
      if (projMatch) {
        const rawKey =
          projMatch[1] !== undefined
            ? projMatch[1]
            : projMatch[2] !== undefined
              ? unquoteTomlString(`"${projMatch[2]}"`)
              : (projMatch[3] ?? '');
        if (rawKey) {
          currentProjectPath = normalizeCodexProjectPath(rawKey);
        }
      }
      continue;
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    const valRaw = line.slice(eqIdx + 1).trim();

    if (currentSection === 'features' && key === 'hooks') {
      if (valRaw === 'true') hooksFeatureEnabled = true;
      else if (valRaw === 'false') hooksFeatureEnabled = false;
    } else if (currentProjectPath && key === 'trust_level') {
      const trust = unquoteTomlString(valRaw).toLowerCase();
      if (trust === 'trusted' || trust === 'untrusted') {
        projectTrustMap.set(currentProjectPath, trust);
      }
    }
  }

  return { exists: true, configPath, hooksFeatureEnabled, projectTrustMap };
}

export function checkCodexProjectTrust(
  cwd: string,
  projectTrustMap: ReadonlyMap<string, 'trusted' | 'untrusted'>,
): 'trusted' | 'untrusted' | 'unknown' {
  let fsPath = resolve(cwd.replace(/^\\\\\?\\/, ''));
  for (let depth = 0; depth < 128; depth += 1) {
    const normalized = normalizeCodexProjectPath(fsPath);
    const hit = projectTrustMap.get(normalized);
    if (hit) return hit;
    const parent = dirname(fsPath);
    if (parent === fsPath) {
      return 'unknown';
    }
    fsPath = parent;
  }
  return 'unknown';
}

export function clearCodexHelpCache(): void {
  execFlagsCache.clear();
}

export function probeCodexExecHelpFlags(command = 'codex', commandPath?: string): CodexExecHelpFlags {
  const cacheKey = commandPath ?? command;
  const cached = execFlagsCache.get(cacheKey);
  if (cached) return cached;

  const plan = resolveSpawnPlan(command, ['exec', '--help']);
  try {
    const out = execFileSync(plan.command, plan.args, {
      encoding: 'utf-8',
      timeout: 5000,
      shell: plan.shell,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return parseHelp(out, cacheKey);
  } catch {
    return DEFAULT_EXEC_FLAGS;
  }
}

function parseHelp(out: string, cacheKey: string) {
  const flags: CodexExecHelpFlags = {
    supportsSkipGitRepoCheck: out.includes('--skip-git-repo-check'),
    supportsSandbox: out.includes('--sandbox'),
    supportsFullBypass: out.includes('--dangerously-bypass-approvals-and-sandbox'),
    supportsBypassHookTrust: out.includes('--dangerously-bypass-hook-trust'),
    supportsNativeResume: /\bresume\b/.test(out),
  };
  execFlagsCache.set(cacheKey, flags);
  return flags;
}

export async function probeHelpAsync(command: string) {
  const cached = execFlagsCache.get(command);
  if (cached) return cached;
  const plan = resolveSpawnPlan(command, ['exec', '--help']);
  try {
    const {stdout} = await execAsync(plan.command, plan.args, {timeout: 5000, windowsHide: true});
    return parseHelp(stdout, command);
  } catch {
    return DEFAULT_EXEC_FLAGS;
  }
}

function hasBrainstormicHookScript(hooksPath: string): boolean {
  if (!existsSync(hooksPath)) return false;
  try {
    const raw = readFileSync(hooksPath, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null && /inbox-hook\.mjs/i.test(JSON.stringify(parsed));
  } catch {
    return false;
  }
}

export function resolveCodexHookStatus(params: {
  readonly cliAvailable: boolean;
  readonly projectHooksFileExists: boolean;
  readonly globalHooksConfigured?: boolean;
  readonly hooksFeatureEnabled: boolean | 'unknown';
  readonly projectTrustState: 'trusted' | 'untrusted' | 'unknown';
  readonly verifiedHookRuntime?: boolean;
}): { readonly hookStatus: CodexHookStatus; readonly inboxModeLabel: string } {
  const { cliAvailable, projectHooksFileExists, globalHooksConfigured, hooksFeatureEnabled, projectTrustState, verifiedHookRuntime } = params;

  if (!cliAvailable) {
    return { hookStatus: 'not-installed', inboxModeLabel: 'Codex CLI 未安装' };
  }
  if (hooksFeatureEnabled === false) {
    return { hookStatus: 'unsupported', inboxModeLabel: 'Codex hooks 特性已禁用 · 收尾自动接力' };
  }
  if (!projectHooksFileExists) {
    if (globalHooksConfigured) {
      return verifiedHookRuntime
        ? { hookStatus: 'verified', inboxModeLabel: '支持工具步间投递（全局 Hook 已实测验证）' }
        : { hookStatus: 'configured', inboxModeLabel: '全局 ~/.codex/hooks.json 已配置' };
    }
    return { hookStatus: 'not-configured', inboxModeLabel: '未发现 .codex/hooks.json · 收尾自动接力' };
  }
  if (projectTrustState !== 'trusted') {
    const label =
      projectTrustState === 'untrusted'
        ? '项目被显式标记为不受信任 · 收尾自动接力'
        : '项目尚未信任(可运行 codex exec --trust 授权) · 收尾自动接力';
    return { hookStatus: 'untrusted', inboxModeLabel: label };
  }
  if (verifiedHookRuntime) {
    return { hookStatus: 'verified', inboxModeLabel: '支持工具步间投递（已实测验证）' };
  }
  return { hookStatus: 'configured', inboxModeLabel: '已配置且项目已信任 · 待首条 Hook 触发验证' };
}

/**
 * Fast, side-effect-free inspection of Codex Hook readiness for a workspace.
 * Used by `TurnInboxManager.openTurn()` before deciding whether to enable mid-turn Hook wiring.
 */
export function detectCodexHookReadiness(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  verifiedHookRuntime = false,
): {
  readonly projectHooksFileExists: boolean;
  readonly globalHooksConfigured: boolean;
  readonly hasBrainstormicHook: boolean;
  readonly hooksFeatureEnabled: boolean | 'unknown';
  readonly projectTrustState: 'trusted' | 'untrusted' | 'unknown';
  readonly hookStatus: CodexHookStatus;
  readonly inboxModeLabel: string;
  readonly hookUsable: boolean;
} {
  const codexHome = resolveCodexHome(env);
  const projectHooksPath = join(cwd, '.codex', 'hooks.json');
  const globalHooksPath = join(codexHome, 'hooks.json');
  const projectHooksFileExists = existsSync(projectHooksPath);
  const projectHasHook = projectHooksFileExists && hasBrainstormicHookScript(projectHooksPath);
  const globalHooksConfigured = hasBrainstormicHookScript(globalHooksPath);
  const userCfg = readCodexUserConfig(codexHome);
  const projectTrustState = checkCodexProjectTrust(cwd, userCfg.projectTrustMap);
  const { hookStatus, inboxModeLabel } = resolveCodexHookStatus({
    cliAvailable: true,
    projectHooksFileExists,
    globalHooksConfigured,
    hooksFeatureEnabled: userCfg.hooksFeatureEnabled,
    projectTrustState,
    verifiedHookRuntime,
  });
  return {
    projectHooksFileExists,
    globalHooksConfigured,
    hasBrainstormicHook: projectHasHook || globalHooksConfigured,
    hooksFeatureEnabled: userCfg.hooksFeatureEnabled,
    projectTrustState,
    hookStatus,
    inboxModeLabel,
    hookUsable: hookStatus === 'configured' || hookStatus === 'verified',
  };
}

export function probeCodexCapabilities(options: Parameters<typeof probeCodexDoctorHealth>[0] = {}): CodexCapabilities {
  return probeCodexDoctorHealth(options).codexCapabilities;
}

export async function checkCodexHealth(options: NonNullable<Parameters<typeof probeCodexDoctorHealth>[0]>) {
  const command = options.command ?? 'codex';
  const health = await probeCliVersionAsync(command);
  const flags = health.ok ? await probeHelpAsync(health.path ?? command) : DEFAULT_EXEC_FLAGS;
  return probeCodexDoctorHealth(options, {health, flags});
}

export function formatCodexDoctorDetail(caps: CodexCapabilities): string {
  if (!caps.cliAvailable) {
    return 'Codex CLI 未安装或不可执行';
  }
  const parts = [
    `原生恢复 ${caps.supportsNativeResume ? '✓' : '✖'}`,
    `只读执行 ${caps.supportsSandboxReadOnly ? '✓' : '✖'}`,
    `工作区 ${caps.isGitRepo ? 'Git' : caps.supportsSkipGitRepoCheck ? '非Git(可跳过检查)' : '非Git(受限)'}`,
    `项目Hook ${caps.projectHooksFileExists ? '✓' : '未配置'}`,
    `实时信箱: ${caps.inboxModeLabel}`,
  ];
  return parts.join(' | ');
}

export function probeCodexDoctorHealth(options: {
  readonly command?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly verifiedHookRuntime?: boolean;
  readonly skipSpawnProbe?: boolean;
} = {}, probed?: { health: ReturnType<typeof probeCliVersion>; flags: CodexExecHelpFlags }): {
  readonly ok: boolean;
  readonly version?: string;
  readonly path?: string;
  readonly error?: string;
  readonly detail: string;
  readonly codexCapabilities: CodexCapabilities;
} {
  const command = options.command ?? 'codex';
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;

  const isGitRepo = isInsideGitRepository(cwd);
  const projectHooksPath = join(cwd, '.codex', 'hooks.json');
  const codexHome = resolveCodexHome(env);
  const projectHooksFileExists = existsSync(projectHooksPath);
  const projectHasHook = projectHooksFileExists && hasBrainstormicHookScript(projectHooksPath);
  const globalHooksConfigured = hasBrainstormicHookScript(join(codexHome, 'hooks.json'));
  const userCfg = readCodexUserConfig(codexHome);
  const projectTrustState = checkCodexProjectTrust(cwd, userCfg.projectTrustMap);

  const cliHealth = probed?.health ?? (options.skipSpawnProbe ? { ok: true, version: 'mock', path: command } : probeCliVersion(command));
  const execFlags = probed?.flags ?? (
    cliHealth.ok && !options.skipSpawnProbe ? probeCodexExecHelpFlags(command, cliHealth.path) : DEFAULT_EXEC_FLAGS);

  const { hookStatus, inboxModeLabel } = resolveCodexHookStatus({
    cliAvailable: cliHealth.ok,
    projectHooksFileExists,
    globalHooksConfigured,
    hooksFeatureEnabled: userCfg.hooksFeatureEnabled,
    projectTrustState,
    verifiedHookRuntime: options.verifiedHookRuntime,
  });

  const caps: CodexCapabilities = {
    cliAvailable: cliHealth.ok,
    ...(cliHealth.version ? { version: cliHealth.version } : {}),
    ...(cliHealth.path ? { commandPath: cliHealth.path } : {}),
    isGitRepo,
    supportsSkipGitRepoCheck: execFlags.supportsSkipGitRepoCheck,
    supportsSandboxReadOnly: execFlags.supportsSandbox,
    supportsSandboxWorkspaceWrite: execFlags.supportsSandbox,
    supportsFullBypass: execFlags.supportsFullBypass,
    supportsBypassHookTrust: execFlags.supportsBypassHookTrust,
    supportsNativeResume: execFlags.supportsNativeResume,
    hooksFeatureEnabled: userCfg.hooksFeatureEnabled,
    projectHooksFileExists,
    globalHooksConfigured,
    hasBrainstormicHook: projectHasHook || globalHooksConfigured,
    projectTrustState,
    hookStatus,
    inboxModeLabel,
  };

  return {
    ok: cliHealth.ok,
    ...(cliHealth.version ? { version: cliHealth.version } : {}),
    ...(cliHealth.path ? { path: cliHealth.path } : {}),
    ...(cliHealth.error ? { error: cliHealth.error } : {}),
    detail: formatCodexDoctorDetail(caps),
    codexCapabilities: caps,
  };
}
