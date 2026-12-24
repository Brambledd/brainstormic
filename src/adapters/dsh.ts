import { dataDirName, brandEnv } from '../core/brand.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveHookScriptPath } from '../core/hooks.js';
import { DEFAULT_ADAPTER_CAPABILITIES, type AdapterHealth, type AdapterInvokeRequest, type AgentAdapter,
  type AgentConfig, type AgentEvent, type TokenUsage } from '../core/types.js';
import { cliProviderEnv, cliProviderKey, validateCliProvider } from './cli-provider.js';
import { formatAdapterTimeoutError, probeCliVersionAsync, spawnNdjsonCli } from './process.js';

function connection(agent: Partial<AgentConfig>) {
  const supplied = cliProviderKey(agent);
  if (agent.apiBaseUrl) return supplied;
  const key = supplied ?? agent.env?.DEEPSEEK_API_KEY ?? process.env.DEEPSEEK_API_KEY;
  if (!key) throw new Error('请为 DSH 设置 DEEPSEEK_API_KEY 或填写模型服务的地址和密钥。');
  return key;
}

const modes = { 'read-only': 'read-only', edit: 'workspace-write', full: 'danger-full-access' } as const;

export function buildDshPatch(req: AdapterInvokeRequest) {
  const { agent, permissionMode, inbox } = req;
  const model = agent.model || 'deepseek-flash';
  const provider = agent.apiBaseUrl ? 'brainstormic' : 'deepseek-official';
  validateCliProvider(agent);
  // DSH patches replace an entire row's config. Keep policy authoritative over profile defaults.
  const rows: unknown[] = [
    { id: 'agent-default-model', config: { provider, model } },
    { id: 'session-title-llm', disabled: true },
    { id: 'sandbox-policy', config: { mode: modes[permissionMode], workspaceRoot: req.cwd } },
    { id: 'approval', config: { policy: permissionMode === 'full' ? 'never' : 'ask' } },
  ];
  // Never let a nested agent consume its parent's notes. Shell and workflows require full mode.
  const disabled = ['tool-subagent', 'tool-subagent-fork', 'tool-subagent-control'];
  if (permissionMode !== 'full') disabled.push('tool-pwsh', 'tool-bash', 'tool-workflow', 'tool-jobs');
  rows.push(...disabled.map(id => ({ id, disabled: true })));
  if (agent.apiBaseUrl) {
    rows.push({ id: 'llm-pi-ai', config: { providers: { [provider]: {
      api: 'openai-completions', baseURL: agent.apiBaseUrl.replace(/\/+$/, ''),
      apiKeyEnv: 'STORMIC_DSH_KEY', models: [{ id: model, name: model }],
    } } } });
  }
  if (inbox?.dialect === 'dsh') {
    const plugin = join(dirname(resolveHookScriptPath()), 'dsh-inbox.mjs');
    rows.push({ insert: [{ id: 'brainstormic-inbox', name: pathToFileURL(plugin).href }] });
  }
  return JSON.stringify(rows);
}

export class DshRun {
  private answer?: string;
  private failure?: string;
  private usage?: TokenUsage;
  private completed = false;

  accept(raw: unknown): AgentEvent | undefined {
    if (!raw || typeof raw !== 'object') return;
    const e = raw as Record<string, unknown>;
    switch (e.type) {
      case 'session':
        if (typeof e.sessionId === 'string') return { type: 'session_init', sessionId: e.sessionId };
        break;
      case 'thinking':
        if (typeof e.text === 'string') return { type: 'thinking_delta', text: e.text, channel: 'reasoning' };
        break;
      case 'tool_call':
        if (typeof e.tool === 'string') return { type: 'tool_use', toolName: e.tool,
          callId: typeof e.callId === 'string' ? e.callId : undefined };
        break;
      case 'tool_result':
        if (typeof e.callId === 'string') return { type: 'tool_end', callId: e.callId };
        break;
      case 'status':
        if (e.phase === 'step_end' && e.usage && typeof e.usage === 'object') {
          const u = e.usage as TokenUsage;
          const count = (v?: number) => typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
          const input = count(u.inputTokens), output = count(u.outputTokens);
          this.usage = {
            inputTokens: count(this.usage?.inputTokens) + input,
            outputTokens: count(this.usage?.outputTokens) + output,
            totalTokens: count(this.usage?.totalTokens) + (count(u.totalTokens) || input + output),
          };
        }
        if (e.phase === 'turn_end') {
          const reason = e.reason as { kind?: string; message?: string } | undefined;
          this.completed = reason?.kind === 'completed';
          if (!this.completed) this.failure = reason?.message || JSON.stringify(reason) || 'DSH 回合未完成';
        }
        break;
      case 'error':
        this.failure = typeof e.message === 'string' ? e.message : 'DSH 运行失败';
        break;
      case 'final':
        // Step-level text can be truncated or superseded after a Stop hook.
        if (typeof e.text === 'string') this.answer = e.text;
    }
  }

  finish(code: number | null, stderr: string, aborted: boolean, timeout?: string): AgentEvent[] {
    const events: AgentEvent[] = [];
    const failure = timeout || this.failure || (code !== 0 || !this.completed || !this.answer?.trim()
      ? stderr || 'DSH 未返回完整结果，请检查版本和模型配置。' : '');
    if (!aborted && failure) {
      const missing = /session "[^"]+" does not exist/i.test(failure);
      events.push({ type: 'error', message: missing ? 'DSH 会话不存在' : failure });
    }
    if (!aborted && !failure && this.answer) events.push({ type: 'text_delta', text: this.answer });
    events.push({ type: 'done', usage: this.usage, exitCode: code, stderr: stderr || undefined });
    return events;
  }
}

export class DshAdapter implements AgentAdapter {
  readonly kind = 'dsh';
  readonly capabilities = DEFAULT_ADAPTER_CAPABILITIES.dsh;

  async checkAvailable(command = 'dsh', agent?: Partial<AgentConfig>): Promise<AdapterHealth> {
    const health = await probeCliVersionAsync(command);
    if (!health.ok || !agent) return health;
    try { connection(agent); } catch (error) { return { ...health, ok: false, error: (error as Error).message, errorCode: 'CONFIG_INVALID' }; }
    return { ...health, detail: 'DSH 已安装，配置检查通过，未调用模型' };
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    const { agent, signal, cwd, permissionMode, inbox, sessionId, timeoutMs } = req;
    const key = connection(agent);
    const patch = buildDshPatch(req);
    const scope = createHash('sha256').update(JSON.stringify([cwd, agent.id, agent.apiBaseUrl, agent.model, permissionMode])).digest('hex');
    const home = join(brandEnv('DSH_DIR') || join(homedir(), dataDirName(homedir()), 'dsh'), scope);
    await mkdir(home, { recursive: true, mode: 0o700 });
    const file = join(home, randomUUID() + '.yml');
    const env = { ...cliProviderEnv(agent), ...inbox?.env,
      DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', DSH_PERMISSION_MODE: modes[permissionMode],
      ...(agent.apiBaseUrl ? { STORMIC_DSH_KEY: key || 'local', BRAINSTORMIC_DSH_KEY: key || 'local' } : { DEEPSEEK_API_KEY: key }),
    };
    const args = ['headless', '--patch', file, '--json', ...(sessionId ? ['--session-id', sessionId] : []), '-'];
    const command = agent.command || 'dsh';
    const run = new DshRun();
    const redact = (s: string) => key ? s.replaceAll(key, '••••') : s;
    await writeFile(file, patch, { flag: 'wx', mode: 0o600 });
    try {
      if (signal.aborted) return;
      for await (const raw of spawnNdjsonCli({ command, args, cwd, env, stdinText: req.prompt,
        timeoutMs, signal, onSpawn: req.onSpawn })) {
        if (raw.kind === 'json') {
          const event = run.accept(raw.data);
          if (event) yield event;
        } else if (raw.kind === 'exit') {
          const timeout = raw.timedOut ? formatAdapterTimeoutError(command, timeoutMs) : undefined;
          for (const e of run.finish(raw.code, redact(raw.stderr), signal.aborted, timeout)) {
            if (e.type === 'error') yield { ...e, message: redact(e.message) };
            else if (e.type === 'done') yield { ...e, command, args };
            else yield e;
          }
        }
      }
    } finally {
      await unlink(file).catch(() => {});
    }
  }
}
