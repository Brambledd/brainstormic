import type { AdapterHealth, AdapterInvokeRequest, AgentAdapter, AgentConfig, AgentEvent } from '../core/types.js';
import { formatAdapterTimeoutError, probeCliVersionAsync, spawnTextCli } from './process.js';

/**
 * Generic Custom Local CLI Adapter:
 * Connects ANY local CLI tool (e.g. `opencode`, `kimi`, `ollama run llama3`, or a custom script).
 * - If `extraArgs` contains `{prompt}`, substitutes `{prompt}` with the assembled prompt.
 * - Otherwise pipes the assembled prompt cleanly into `stdin`.
 * - Streams `stdout` directly as `text_delta`.
 */
export class CustomCliAdapter implements AgentAdapter {
  readonly kind = 'custom-cli' as const;
  readonly capabilities = {
    supportsReadOnly: false,
    supportsMidTurnInbox: false,
    supportsNativeResume: false,
  } as const;

  async checkAvailable(command?: string, agent?: Partial<AgentConfig>): Promise<AdapterHealth> {
    const cmd = (agent?.command || command || '').trim();
    if (!cmd) {
      return { ok: false, error: '请填写本地 CLI 命令名或可执行路径' };
    }
    return probeCliVersionAsync(cmd);
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    const command = (req.agent.command || '').trim();
    if (!command) {
      yield { type: 'error', message: '自定义 CLI 未配置命令名 (command)' };
      yield { type: 'done', exitCode: 1 };
      return;
    }

    const rawArgs = [...(req.agent.extraArgs ?? [])];
    const hasPromptArg = rawArgs.some((a) => a.includes('{prompt}'));
    const args = rawArgs.map((a) =>
      a.replace(/\{prompt\}/g, req.prompt).replace(/\{model\}/g, req.agent.model ?? ''),
    );

    let emitted = false;
    for await (const raw of spawnTextCli({
      command,
      args,
      cwd: req.cwd,
      env: req.agent.env ? { ...process.env, ...req.agent.env } : undefined,
      stdinText: hasPromptArg ? undefined : req.prompt,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      onSpawn: req.onSpawn,
    })) {
      if (raw.kind === 'text') {
        emitted = true;
        yield { type: 'text_delta', text: raw.line };
      } else if (raw.kind === 'exit') {
        if (raw.timedOut) {
          yield { type: 'error', message: formatAdapterTimeoutError(command, req.timeoutMs) };
        } else if (!req.signal.aborted && raw.code !== 0 && !emitted) {
          yield { type: 'error', message: raw.stderr || `${command} 异常退出 (code=${raw.code})` };
        }
        yield {
          type: 'done',
          stderr: raw.stderr || undefined,
          exitCode: raw.code,
          command,
          args: rawArgs,
        };
      }
    }
  }
}
