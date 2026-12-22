import { randomUUID } from 'node:crypto';
import { lstatSync, renameSync, unlinkSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { AgentConfig, BrainstormConfig, WorkspaceConcurrencyMode } from './types.js';

export const DEFAULT_CONTEXT_POLICY = Object.freeze({
  dynamicBudget: true, autoHandoff: true, autoRecall: true, reserveTokens: 8192,
});

export const DEFAULT_CONFIG: BrainstormConfig = {
  version: 1,
  defaultMode: 'free-pass',
  fallbackTarget: 'last-responder',
  permissionMode: 'read-only',
  workspaceConcurrency: 'shared',
  allowEdit: false,
  maxAutoHops: 6,
  pingPongThreshold: 2,
  maxMentionsPerMessage: 2,
  turnTimeoutMs: 900_000,
  contextBudgetChars: 24_000,
  contextPolicy: DEFAULT_CONTEXT_POLICY,
  nativeContextDedup: false,
  maxTurnsPerWave: 24,
  maxWaveTokens: 0,
  maxWaveDurationMs: 0,
  agents: [
    {
      id: 'claude',
      name: 'Claude',
      avatar: '🐱',
      adapter: 'claude',
      aliases: ['@claude', '@opus', '@sonnet'],
      role: '系统架构与第一性原理分析，擅长拆解问题本质、识别隐含前提和长期演进成本',
      reasoningEffort: 'auto',
      enabled: true,
    },
    {
      id: 'codex',
      name: 'Codex',
      avatar: '🦊',
      adapter: 'codex',
      aliases: ['@codex', '@gpt'],
      role: '工程落地、边界条件与风险审查，擅长挑刺、找反例、评估实现复杂度与安全隐患',
      reasoningEffort: 'auto',
      enabled: true,
    },
    {
      id: 'gemini',
      name: 'Gemini',
      avatar: '🦉',
      adapter: 'gemini',
      aliases: ['@gemini'],
      role: '发散联想、产品体验与跨领域视角，擅长提出跳出框架的替代方案与用户视角洞察',
      reasoningEffort: 'auto',
      enabled: true,
    },
    {
      id: 'agy',
      name: 'AGY',
      avatar: '⚡',
      adapter: 'agy',
      aliases: ['@agy'],
      role: '全栈协同与综合收敛，擅长把多方分歧整理成结构化取舍与可执行方案',
      reasoningEffort: 'auto',
      enabled: false,
    },
  ],
};

function backupPath(path: string): string {
  return join(dirname(path), '.brainstormic', 'runtime', basename(path) + '.bak');
}

function parseConfig(text: string): Partial<BrainstormConfig> {
  const raw = JSON.parse(text);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      (raw.agents !== undefined && !Array.isArray(raw.agents))) throw new SyntaxError('配置文件格式无效');
  return raw;
}

function atomicWrite(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), '.brainstormic-' + randomUUID() + '.tmp');
  try {
    writeFileSync(temp, text, { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temp, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      try { unlinkSync(temp); } catch { /* write may not have created the file */ }
    }
    throw error;
  }
}

export function loadConfig(cwd: string, explicitConfigPath?: string): {
  readonly config: BrainstormConfig;
  readonly sourcePath?: string;
  readonly hasExplicitWorkspaceConcurrency?: boolean;
} {
  const candidates = explicitConfigPath
    ? [resolve(cwd, explicitConfigPath)]
    : [join(cwd, 'brainstormic.config.json'), join(cwd, '.brainstormic', 'config.json')];

  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const text = readFileSync(path, 'utf8');
    let raw: Partial<BrainstormConfig>;
    try {
      raw = parseConfig(text);
    } catch (error) {
      if (!existsSync(backupPath(path))) throw error;
      const backup = parseConfig(readFileSync(backupPath(path), 'utf8'));
      raw = { ...backup, permissionMode: 'read-only', autoStartGoals: false };
      console.warn('配置文件损坏，已从上次备份以只读模式加载。请核对配置后重新保存。');
    }
    const permissionMode =
      raw.permissionMode === 'read-only' || raw.permissionMode === 'edit' || raw.permissionMode === 'full'
        ? raw.permissionMode
        : raw.allowEdit === true
          ? 'edit'
          : DEFAULT_CONFIG.permissionMode;
    const hasExplicitConcurrency =
      raw.workspaceConcurrency === 'shared' || raw.workspaceConcurrency === 'serial';
    // Legacy configs missing `workspaceConcurrency` preserve serial protection until explicitly enabled.
    const workspaceConcurrency: WorkspaceConcurrencyMode = hasExplicitConcurrency
      ? raw.workspaceConcurrency!
      : 'serial';
    return {
      sourcePath: path,
      hasExplicitWorkspaceConcurrency: hasExplicitConcurrency,
      config: {
        ...DEFAULT_CONFIG,
        ...raw,
        contextPolicy: { ...DEFAULT_CONTEXT_POLICY, ...raw.contextPolicy },
        permissionMode,
        workspaceConcurrency,
        allowEdit: permissionMode !== 'read-only',
        agents: raw.agents ? raw.agents.map((a) => ({ ...a })) : DEFAULT_CONFIG.agents.map((a) => ({ ...a })),
      },
    };
  }

  return {
    hasExplicitWorkspaceConcurrency: true,
    config: {
      ...DEFAULT_CONFIG,
      contextPolicy: { ...DEFAULT_CONTEXT_POLICY },
      agents: DEFAULT_CONFIG.agents.map((a) => ({ ...a, aliases: [...a.aliases] })),
    },
  };
}

export function saveConfig(cwd: string, config: BrainstormConfig, explicitConfigPath?: string): string {
  const targetPath = explicitConfigPath ? resolve(cwd, explicitConfigPath) : join(cwd, 'brainstormic.config.json');
  const text = JSON.stringify(config, null, 2) + '\n';
  const stat = lstatSync(targetPath, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isFile() || !(stat.mode & 0o222)) throw new Error('配置路径不可写');
    const previous = readFileSync(targetPath, 'utf8');
    // Never replace the recovery copy with a corrupt primary.
    let valid = true;
    try { parseConfig(previous); } catch { valid = false; }
    if (valid && text !== previous) atomicWrite(backupPath(targetPath), previous);
  }
  atomicWrite(targetPath, text);
  return targetPath;
}

/** Resolve raw API key or `env:VAR_NAME` indirection. */
export function resolveSecretValue(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.toLowerCase().startsWith('env:')) {
    const varName = trimmed.slice(4).trim();
    return varName ? process.env[varName] : undefined;
  }
  return trimmed;
}

/** Mask raw API keys before sending config snapshots to browser clients. */
export function maskSecretValue(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.toLowerCase().startsWith('env:')) return trimmed;
  if (trimmed.length <= 8) return '••••••••';
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

export function sanitizeAgentForClient(agent: AgentConfig): AgentConfig & { readonly hasApiKey?: boolean } {
  return {
    ...agent,
    env: undefined,
    aliases: [...agent.aliases],
    ...(agent.extraArgs ? { extraArgs: [...agent.extraArgs] } : {}),
    ...(agent.apiKey ? { apiKey: maskSecretValue(agent.apiKey), hasApiKey: true } : {}),
  };
}
