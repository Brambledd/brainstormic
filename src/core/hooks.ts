import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectCodexHookReadiness, resolveCodexHome } from '../adapters/codex-capabilities.js';
import type { AdapterKind, AgyCapabilities, AgyHookStatus } from './types.js';

export type HookInstallScope = 'workspace' | 'global';

export interface AgyHookReadiness {
  readonly cliAvailable?: boolean;
  readonly hookStatus: AgyHookStatus;
  readonly hookSource?: 'workspace' | 'global-plugin' | 'global';
  readonly hookPath?: string;
  readonly hasBrainstormicHook: boolean;
  readonly hasPreToolUse: boolean;
  readonly hookUsable: boolean;
  readonly inboxModeLabel: string;
}

export interface EnsureAdapterHooksOptions {
  readonly adapter: AdapterKind;
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly scope?: HookInstallScope;
  readonly hookScriptPath?: string;
}

export interface EnsureAdapterHooksResult {
  readonly ok: boolean;
  readonly adapter: AdapterKind;
  readonly mode: 'runtime' | 'global-plugin' | 'workspace' | 'global' | 'unsupported';
  readonly writtenPaths: readonly string[];
  readonly excludePath?: string;
  readonly message: string;
  readonly warning?: string;
  readonly error?: string;
}

export interface GitExcludeResult {
  readonly excluded: boolean;
  readonly excludePath?: string;
  readonly alreadyPresent?: boolean;
}

const AGY_PLUGIN_NAME = 'stormic-inbox';
const LEGACY_AGY_PLUGIN_NAME = 'brainstormic-inbox';
const AGY_WORKSPACE_DIRS = ['.agents', '.agent', '_agents', '_agent'] as const;

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function quoteHookCommand(hookScriptPath: string, eventName: string): string {
  const normalized = hookScriptPath.replace(/\\/g, '/').replace(/"/g, '\\"');
  // Persist the bundled runtime for hooks launched outside the desktop app's PATH.
  const bundled = resolve(dirname(hookScriptPath), '..', 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
  const node = process.execPath === bundled ? `"${bundled.replace(/\\/g, '/')}"` : 'node';
  return `${node} "${normalized}" ${eventName}`;
}

function isBrainstormicHookCommand(cmd: unknown): boolean {
  return typeof cmd === 'string' && /inbox-hook\.mjs/i.test(cmd);
}

function inspectJsonStringForBrainstormicHook(raw: string): {
  readonly valid: boolean;
  readonly hasBrainstormicHook: boolean;
  readonly hasPreToolUse: boolean;
} {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const obj = asPlainRecord(parsed);
    if (!obj) {
      return { valid: false, hasBrainstormicHook: false, hasPreToolUse: false };
    }
    const serialized = JSON.stringify(obj);
    const hasBrainstormicHook = /inbox-hook\.mjs/i.test(serialized);
    let hasPreToolUse = false;
    const codexHooks = asPlainRecord(obj.hooks);
    if (codexHooks && Array.isArray(codexHooks.PreToolUse) && codexHooks.PreToolUse.length > 0) {
      hasPreToolUse = true;
    } else {
      for (const val of Object.values(obj)) {
        const entry = asPlainRecord(val);
        if (entry && entry.enabled !== false && Array.isArray(entry.PreToolUse) && entry.PreToolUse.length > 0) {
          hasPreToolUse = true;
          break;
        }
      }
    }
    return { valid: true, hasBrainstormicHook, hasPreToolUse };
  } catch {
    return { valid: false, hasBrainstormicHook: false, hasPreToolUse: false };
  }
}

export function resolveHookScriptPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '..', '..', 'scripts', 'inbox-hook.mjs'),
    resolve(here, '..', '..', '..', 'scripts', 'inbox-hook.mjs'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return candidates[0]!;
}

export function resolveAgyConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.STORMIC_AGY_CONFIG_DIR?.trim() || env.BRAINSTORMIC_AGY_CONFIG_DIR?.trim();
  return custom ? resolve(custom) : join(homedir(), '.gemini', 'config');
}

export function getAgyPluginPaths(env: NodeJS.ProcessEnv = process.env): {
  readonly configDir: string;
  readonly pluginName: string;
  readonly pluginDir: string;
  readonly manifestPath: string;
  readonly hooksPath: string;
  readonly globalHooksPath: string;
  readonly configJsonPath: string;
} {
  const configDir = resolveAgyConfigDir(env);
  // Update an installed legacy plugin in place so AGY never invokes two inboxes.
  const pluginName = existsSync(join(configDir, 'plugins', LEGACY_AGY_PLUGIN_NAME))
    ? LEGACY_AGY_PLUGIN_NAME : AGY_PLUGIN_NAME;
  const pluginDir = join(configDir, 'plugins', pluginName);
  return {
    configDir,
    pluginName,
    pluginDir,
    manifestPath: join(pluginDir, 'plugin.json'),
    hooksPath: join(pluginDir, 'hooks.json'),
    globalHooksPath: join(configDir, 'hooks.json'),
    configJsonPath: join(configDir, 'config.json'),
  };
}

function isAgyPluginDisabledInConfig(configJsonPath: string, pluginName: string): boolean {
  if (!existsSync(configJsonPath)) return false;
  try {
    const parsed = asPlainRecord(JSON.parse(readFileSync(configJsonPath, 'utf-8')));
    const plugins = asPlainRecord(parsed?.plugins);
    const entry = asPlainRecord(plugins?.[pluginName]);
    return entry?.enabled === false;
  } catch {
    return false;
  }
}

export function buildClaudeHookSettingsJson(hookScriptPath: string = resolveHookScriptPath()): string {
  const makeEntry = (eventName: string) => ({
    matcher: '',
    hooks: [
      {
        type: 'command',
        command: quoteHookCommand(hookScriptPath, eventName),
        timeout: 5,
      },
    ],
  });
  return JSON.stringify(
    {
      hooks: {
        PreToolUse: [makeEntry('PreToolUse')],
        PostToolUse: [makeEntry('PostToolUse')],
        Stop: [
          {
            hooks: [
              {
                type: 'command',
                command: quoteHookCommand(hookScriptPath, 'Stop'),
                timeout: 5,
              },
            ],
          },
        ],
      },
    },
    null,
    2,
  );
}

export function buildCodexHooksObject(hookScriptPath: string = resolveHookScriptPath()): Record<string, unknown> {
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: '',
          hooks: [{ type: 'command', command: quoteHookCommand(hookScriptPath, 'PreToolUse'), timeout: 5 }],
        },
      ],
      PostToolUse: [
        {
          matcher: '',
          hooks: [{ type: 'command', command: quoteHookCommand(hookScriptPath, 'PostToolUse'), timeout: 5 }],
        },
      ],
      Stop: [
        {
          hooks: [{ type: 'command', command: quoteHookCommand(hookScriptPath, 'Stop'), timeout: 5 }],
        },
      ],
    },
  };
}

export function buildAgyHooksEntry(hookScriptPath: string = resolveHookScriptPath()): Record<string, unknown> {
  return {
    PreToolUse: [
      {
        matcher: '*',
        hooks: [{ type: 'command', command: quoteHookCommand(hookScriptPath, 'PreToolUse'), timeout: 5 }],
      },
    ],
    PreInvocation: [
      {
        type: 'command',
        command: quoteHookCommand(hookScriptPath, 'PreInvocation'),
        timeout: 5,
      },
    ],
    Stop: [
      {
        type: 'command',
        command: quoteHookCommand(hookScriptPath, 'Stop'),
        timeout: 5,
      },
    ],
  };
}

export function detectAgyHookReadiness(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): AgyHookReadiness {
  // 1. Workspace .agents/hooks.json (and Antigravity alternative dot-dirs)
  // Keep incomplete or unrelated workspace hooks as a fallback so they do not
  // shadow a complete global plugin or global hooks.json.
  let workspaceFallback: AgyHookReadiness | null = null;
  for (const dirName of AGY_WORKSPACE_DIRS) {
    const candidate = join(cwd, dirName, 'hooks.json');
    if (existsSync(candidate)) {
      let raw = '';
      try {
        raw = readFileSync(candidate, 'utf-8');
      } catch {
        raw = '';
      }
      const inspected = inspectJsonStringForBrainstormicHook(raw);
      const readiness: AgyHookReadiness = {
        hookStatus: 'configured',
        hookSource: 'workspace',
        hookPath: candidate,
        hasBrainstormicHook: inspected.hasBrainstormicHook,
        hasPreToolUse: inspected.hasPreToolUse,
        hookUsable: true,
        inboxModeLabel: inspected.hasBrainstormicHook
          ? inspected.hasPreToolUse
            ? '工作区 Hook 已配置（含紧急拦截）'
            : '工作区 Hook 已配置（缺少 PreToolUse 紧急拦截）'
          : '检测到工作区 .agents/hooks.json（未包含 Stormic 信箱脚本）',
      };
      if (inspected.valid && inspected.hasBrainstormicHook && inspected.hasPreToolUse) {
        return readiness;
      }
      if (!workspaceFallback) {
        workspaceFallback = readiness;
      }
    }
  }

  // 2. Standalone global Antigravity plugin (~/.gemini/config/plugins/stormic-inbox/)
  const paths = getAgyPluginPaths(env);
  if (existsSync(paths.hooksPath)) {
    const disabled = isAgyPluginDisabledInConfig(paths.configJsonPath, paths.pluginName);
    if (disabled) {
      if (workspaceFallback?.hasBrainstormicHook) {
        return workspaceFallback;
      }
      return {
        hookStatus: 'disabled',
        hookSource: 'global-plugin',
        hookPath: paths.hooksPath,
        hasBrainstormicHook: true,
        hasPreToolUse: true,
        hookUsable: false,
        inboxModeLabel: 'Antigravity 全局插件已被禁用 · 收尾自动接力',
      };
    }
    let raw = '';
    try {
      raw = readFileSync(paths.hooksPath, 'utf-8');
    } catch {
      raw = '';
    }
    const inspected = inspectJsonStringForBrainstormicHook(raw);
    if (inspected.valid && inspected.hasBrainstormicHook) {
      if (inspected.hasPreToolUse || !workspaceFallback?.hasBrainstormicHook) {
        return {
          hookStatus: 'configured',
          hookSource: 'global-plugin',
          hookPath: paths.hooksPath,
          hasBrainstormicHook: true,
          hasPreToolUse: inspected.hasPreToolUse,
          hookUsable: true,
          inboxModeLabel: inspected.hasPreToolUse
            ? '全局插件已就绪（零仓库侵入 · 含紧急拦截）'
            : '全局插件已就绪（缺少 PreToolUse 紧急拦截）',
        };
      }
    }
  }

  // 3. Global ~/.gemini/config/hooks.json (only count if Stormic hook is actually registered)
  if (existsSync(paths.globalHooksPath)) {
    try {
      const inspected = inspectJsonStringForBrainstormicHook(readFileSync(paths.globalHooksPath, 'utf-8'));
      if (inspected.valid && inspected.hasBrainstormicHook) {
        if (inspected.hasPreToolUse || !workspaceFallback?.hasBrainstormicHook) {
          return {
            hookStatus: 'configured',
            hookSource: 'global',
            hookPath: paths.globalHooksPath,
            hasBrainstormicHook: true,
            hasPreToolUse: inspected.hasPreToolUse,
            hookUsable: true,
            inboxModeLabel: '全局 hooks.json 已配置',
          };
        }
      }
    } catch {
      // ignore unreadable global hooks
    }
  }

  if (workspaceFallback) {
    return workspaceFallback;
  }

  return {
    hookStatus: 'not-configured',
    hasBrainstormicHook: false,
    hasPreToolUse: false,
    hookUsable: false,
    inboxModeLabel: '未配置步间 Hook · 收尾自动接力',
  };
}

export function hasBrainstormicCodexHook(hooksPath: string): boolean {
  if (!existsSync(hooksPath)) return false;
  try {
    return inspectJsonStringForBrainstormicHook(readFileSync(hooksPath, 'utf-8')).hasBrainstormicHook;
  } catch {
    return false;
  }
}

export function resolveGitCommonDir(cwd: string): { readonly worktreeRoot: string; readonly gitDir: string } | null {
  let current = resolve(cwd);
  while (true) {
    const dotGit = join(current, '.git');
    if (existsSync(dotGit)) {
      try {
        const st = statSync(dotGit);
        if (st.isDirectory()) {
          return { worktreeRoot: current, gitDir: dotGit };
        }
        if (st.isFile()) {
          const content = readFileSync(dotGit, 'utf-8');
          const m = /^gitdir:\s*(.+)$/im.exec(content);
          if (m?.[1]) {
            let resolvedGitDir = resolve(current, m[1].trim());
            const commonFile = join(resolvedGitDir, 'commondir');
            if (existsSync(commonFile)) {
              const commonRel = readFileSync(commonFile, 'utf-8').trim();
              if (commonRel) {
                resolvedGitDir = resolve(resolvedGitDir, commonRel);
              }
            }
            return { worktreeRoot: current, gitDir: resolvedGitDir };
          }
        }
      } catch {
        return null;
      }
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function ensureGitInfoExclude(cwd: string, targetFilePath: string): GitExcludeResult {
  const gitInfo = resolveGitCommonDir(cwd);
  if (!gitInfo) {
    return { excluded: false };
  }

  const rel = relative(gitInfo.worktreeRoot, resolve(targetFilePath)).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return { excluded: false };
  }

  const infoDir = join(gitInfo.gitDir, 'info');
  const excludePath = join(infoDir, 'exclude');
  mkdirSync(infoDir, { recursive: true });

  const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf-8') : '';
  const dirRel = dirname(rel).replace(/\\/g, '/');
  const lines = existing.split(/\r?\n/).map((line) => line.trim());
  if (
    lines.includes(rel) ||
    lines.includes(`/${rel}`) ||
    (dirRel !== '.' && (lines.includes(dirRel) || lines.includes(`${dirRel}/`) || lines.includes(`/${dirRel}/`)))
  ) {
    return { excluded: true, excludePath, alreadyPresent: true };
  }

  const sep = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  const addition = `${sep}# Stormic local Codex hook\n${rel}\n`;
  writeFileSync(excludePath, `${existing}${addition}`, 'utf-8');
  return { excluded: true, excludePath, alreadyPresent: false };
}

function mergeCodexHookGroupList(existingList: unknown, freshGroup: Record<string, unknown>): Record<string, unknown>[] {
  const list = Array.isArray(existingList) ? existingList : [];
  const preserved: Record<string, unknown>[] = [];

  for (const rawGroup of list) {
    const group = asPlainRecord(rawGroup);
    if (!group) continue;
    const handlers = Array.isArray(group.hooks) ? group.hooks : null;
    if (!handlers) {
      preserved.push(group);
      continue;
    }
    const remainingHandlers = handlers.filter((h) => {
      const rec = asPlainRecord(h);
      return !isBrainstormicHookCommand(rec?.command);
    });
    if (remainingHandlers.length > 0) {
      preserved.push({ ...group, hooks: remainingHandlers });
    }
  }

  preserved.push(freshGroup);
  return preserved;
}

function writeMergedCodexHooksFile(hooksPath: string, hookScriptPath: string): void {
  let base: Record<string, unknown> = {};
  if (existsSync(hooksPath)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(hooksPath, 'utf-8'));
    } catch {
      throw new Error(`现有 ${hooksPath} 不是合法 JSON，为避免丢失个人配置已中止覆盖。`);
    }
    const obj = asPlainRecord(parsed);
    if (!obj) {
      throw new Error(`现有 ${hooksPath} 根节点不是 JSON 对象，已中止覆盖。`);
    }
    base = { ...obj };
  }

  let existingHooks: Record<string, unknown> = {};
  if (base.hooks !== undefined) {
    const hObj = asPlainRecord(base.hooks);
    if (!hObj) {
      throw new Error(`现有 ${hooksPath} 的 hooks 字段格式异常，已中止覆盖。`);
    }
    existingHooks = { ...hObj };
  }

  const template = buildCodexHooksObject(hookScriptPath).hooks as Record<string, Record<string, unknown>[]>;
  for (const eventName of ['PreToolUse', 'PostToolUse', 'Stop'] as const) {
    const freshGroup = template[eventName]![0]!;
    existingHooks[eventName] = mergeCodexHookGroupList(existingHooks[eventName], freshGroup);
  }

  base.hooks = existingHooks;
  mkdirSync(dirname(hooksPath), { recursive: true });
  writeFileSync(hooksPath, `${JSON.stringify(base, null, 2)}\n`, 'utf-8');
}

function writeAgyPluginFiles(env: NodeJS.ProcessEnv, hookScriptPath: string): readonly string[] {
  const paths = getAgyPluginPaths(env);
  mkdirSync(paths.pluginDir, { recursive: true });
  writeFileSync(paths.manifestPath, `${JSON.stringify({ name: paths.pluginName }, null, 2)}\n`, 'utf-8');
  const payload = { [paths.pluginName]: buildAgyHooksEntry(hookScriptPath) };
  writeFileSync(paths.hooksPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
  return [paths.manifestPath, paths.hooksPath];
}

function writeMergedAgyWorkspaceHooks(hooksPath: string, hookScriptPath: string): void {
  let base: Record<string, unknown> = {};
  if (existsSync(hooksPath)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(hooksPath, 'utf-8'));
    } catch {
      throw new Error(`现有 ${hooksPath} 不是合法 JSON，已中止覆盖。`);
    }
    const obj = asPlainRecord(parsed);
    if (!obj) {
      throw new Error(`现有 ${hooksPath} 根节点不是 JSON 对象，已中止覆盖。`);
    }
    base = { ...obj };
  }

  base[Object.hasOwn(base, LEGACY_AGY_PLUGIN_NAME) ? LEGACY_AGY_PLUGIN_NAME : AGY_PLUGIN_NAME] = buildAgyHooksEntry(hookScriptPath);
  mkdirSync(dirname(hooksPath), { recursive: true });
  writeFileSync(hooksPath, `${JSON.stringify(base, null, 2)}\n`, 'utf-8');
}

function upgradeLegacyAgyWorkspaceHooks(
  cwd: string,
  hookScriptPath: string,
): { readonly updatedPaths: readonly string[]; readonly warning?: string } {
  const updatedPaths: string[] = [];
  const warnings: string[] = [];
  for (const dirName of AGY_WORKSPACE_DIRS) {
    const candidate = join(cwd, dirName, 'hooks.json');
    if (!existsSync(candidate)) continue;
    let raw = '';
    try {
      raw = readFileSync(candidate, 'utf-8');
    } catch {
      continue;
    }
    const inspected = inspectJsonStringForBrainstormicHook(raw);
    if (!inspected.valid || !inspected.hasBrainstormicHook || inspected.hasPreToolUse) {
      continue;
    }
    try {
      const parsed = asPlainRecord(JSON.parse(raw));
      if (!parsed || !(asPlainRecord(parsed[AGY_PLUGIN_NAME]) || asPlainRecord(parsed[LEGACY_AGY_PLUGIN_NAME]))) continue;
      writeMergedAgyWorkspaceHooks(candidate, hookScriptPath);
      updatedPaths.push(candidate);
    } catch (err) {
      warnings.push(err instanceof Error ? err.message : `更新旧版 ${candidate} 失败`);
    }
  }
  return {
    updatedPaths,
    ...(warnings.length > 0 ? { warning: warnings.join('；') } : {}),
  };
}

export function ensureAdapterHooks(options: EnsureAdapterHooksOptions): EnsureAdapterHooksResult {
  const { adapter, cwd } = options;
  const env = options.env ? { ...process.env, ...options.env } : process.env;
  const hookScriptPath = options.hookScriptPath ?? resolveHookScriptPath();

  if (!existsSync(hookScriptPath) && (adapter === 'codex' || adapter === 'agy')) {
    return {
      ok: false,
      adapter,
      mode: adapter === 'agy' ? 'global-plugin' : 'workspace',
      writtenPaths: [],
      message: '未找到 scripts/inbox-hook.mjs，无法安装步间 Hook。',
      error: `未找到 Hook 脚本：${hookScriptPath}`,
    };
  }

  if (adapter === 'claude' || adapter === 'dsh') {
    return {
      ok: true,
      adapter,
      mode: 'runtime',
      writtenPaths: [],
      message: adapter === 'dsh' ? 'DSH 在每次对话时通过临时配置加载原生信箱插件。'
        : 'Claude Code 会在每次对话时自动动态注入临时 Hook，无需额外配置。',
    };
  }

  if (adapter === 'agy') {
    const scope = options.scope ?? 'global';
    try {
      if (scope === 'workspace') {
        const hooksPath = join(cwd, '.agents', 'hooks.json');
        writeMergedAgyWorkspaceHooks(hooksPath, hookScriptPath);
        const exclude = ensureGitInfoExclude(cwd, hooksPath);
        return {
          ok: true,
          adapter,
          mode: 'workspace',
          writtenPaths: [hooksPath],
          ...(exclude.excludePath ? { excludePath: exclude.excludePath } : {}),
          message: `已写入工作区 AGY Hook：${hooksPath}${exclude.excludePath ? '（已加入 .git/info/exclude）' : ''}`,
        };
      }
      const writtenPaths = [...writeAgyPluginFiles(env, hookScriptPath)];
      const upgradedLegacy = upgradeLegacyAgyWorkspaceHooks(cwd, hookScriptPath);
      writtenPaths.push(...upgradedLegacy.updatedPaths);
      const paths = getAgyPluginPaths(env);
      const disabled = isAgyPluginDisabledInConfig(paths.configJsonPath, paths.pluginName);
      const warnings = [
        ...(disabled ? [`检测到 config.json 禁用了 ${paths.pluginName} 插件，请运行 agy plugin enable ${paths.pluginName} 启用。`] : []),
        ...(upgradedLegacy.warning ? [upgradedLegacy.warning] : []),
      ];
      const legacyNote =
        upgradedLegacy.updatedPaths.length > 0
          ? `，并同步升级了旧版工作区 Hook（${upgradedLegacy.updatedPaths.join(', ')}）`
          : '';
      return {
        ok: true,
        adapter,
        mode: 'global-plugin',
        writtenPaths,
        message: `已安装 Antigravity 全局插件 ${paths.pluginName}（零仓库侵入）：${paths.pluginDir}${legacyNote}`,
        ...(warnings.length > 0 ? { warning: warnings.join('；') } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        adapter,
        mode: scope === 'workspace' ? 'workspace' : 'global-plugin',
        writtenPaths: [],
        message: '配置 AGY Hook 失败。',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (adapter === 'codex') {
    const scope = options.scope ?? 'workspace';
    try {
      const codexHome = resolveCodexHome(env);
      const hooksPath = scope === 'global' ? join(codexHome, 'hooks.json') : join(cwd, '.codex', 'hooks.json');
      writeMergedCodexHooksFile(hooksPath, hookScriptPath);
      const exclude = scope === 'workspace' ? ensureGitInfoExclude(cwd, hooksPath) : { excluded: false };
      const readiness = detectCodexHookReadiness(cwd, env);
      let warning: string | undefined;
      if (readiness.hookStatus === 'unsupported') {
        warning = '已写入 Hook，但 Codex 全局配置禁用了 [features] hooks，请设为 true 或移除该禁用项。';
      } else if (scope === 'workspace' && readiness.hookStatus === 'untrusted') {
        warning = '已写入 .codex/hooks.json，但 Codex 尚未信任当前目录；请在终端运行一次 codex exec --trust --skip-git-repo-check "ok"。';
      }
      return {
        ok: true,
        adapter,
        mode: scope,
        writtenPaths: [hooksPath],
        ...(exclude.excludePath ? { excludePath: exclude.excludePath } : {}),
        message:
          scope === 'global'
            ? `已无损合并到全局 Codex Hook：${hooksPath}`
            : `已无损合并到工作区 Codex Hook：${hooksPath}${exclude.excludePath ? '（已加入 .git/info/exclude）' : ''}`,
        ...(warning ? { warning } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        adapter,
        mode: scope,
        writtenPaths: [],
        message: '配置 Codex Hook 失败。',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return {
    ok: true,
    adapter,
    mode: 'unsupported',
    writtenPaths: [],
    message: '该适配器不支持步间实时 Hook，将自动使用回合结束接力。',
  };
}

export function buildAgyCapabilitiesSummary(
  cliAvailable: boolean,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): AgyCapabilities {
  if (!cliAvailable) {
    return {
      cliAvailable: false,
      hookStatus: 'not-installed',
      hasBrainstormicHook: false,
      hasPreToolUse: false,
      inboxModeLabel: 'AGY CLI 未安装',
    };
  }
  const readiness = detectAgyHookReadiness(cwd, env);
  return {
    cliAvailable: true,
    hookStatus: readiness.hookStatus,
    ...(readiness.hookSource ? { hookSource: readiness.hookSource } : {}),
    ...(readiness.hookPath ? { hookPath: readiness.hookPath } : {}),
    hasBrainstormicHook: readiness.hasBrainstormicHook,
    hasPreToolUse: readiness.hasPreToolUse,
    inboxModeLabel: readiness.inboxModeLabel,
  };
}
