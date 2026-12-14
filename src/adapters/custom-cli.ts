import { spawn } from 'node:child_process';
import type { AdapterHealth, AdapterInvokeRequest, AgentAdapter, AgentConfig, AgentEvent } from '../core/types.js';
import {
  createInactivityTimeout,
  formatAdapterTimeoutError,
  killProcessTree,
  probeCliVersionAsync,
  resolveSpawnPlan,
} from './process.js';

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

    const plan = resolveSpawnPlan(command, args);
    const child = spawn(plan.command, plan.args, {
      cwd: req.cwd,
      detached: process.platform !== 'win32',
      env: req.agent.env ? { ...process.env, ...req.agent.env } : process.env,
      shell: plan.shell,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    if (req.onSpawn) child.once('spawn', req.onSpawn);
    let stderrBuf = '';
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const s = typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
      if (stderrBuf.length < 8192) stderrBuf += s.slice(0, 8192 - stderrBuf.length);
    });

    if (!hasPromptArg && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.write(req.prompt);
      child.stdin.end();
    } else {
      child.stdin?.end();
    }

    const timeout = createInactivityTimeout(req.timeoutMs, req.signal, () => {
      killProcessTree(child);
    });

    const onAbort = () => killProcessTree(child);
    if (req.signal.aborted) killProcessTree(child);
    else req.signal.addEventListener('abort', onAbort, { once: true });

    const exitPromise = new Promise<number | null>((resolveExit, rejectExit) => {
      child.once('error', rejectExit);
      child.once('close', (code) => resolveExit(code));
    });

    let emitted = false;

    try {
      if (child.stdout) {
        for await (const chunk of child.stdout) {
          const text = typeof chunk === 'string' ? chunk : (chunk as Buffer).toString('utf-8');
          if (text) {
            timeout.reset();
            emitted = true;
            yield { type: 'text_delta', text };
          }
        }
      }

      const code = await exitPromise;
      if (timeout.timedOut) {
        yield { type: 'error', message: formatAdapterTimeoutError(command, req.timeoutMs) };
      } else if (!req.signal.aborted && code !== 0 && !emitted) {
        yield { type: 'error', message: stderrBuf.trim() || `${command} 异常退出 (code=${code})` };
      }
      yield {
        type: 'done',
        stderr: stderrBuf.trim() || undefined,
        exitCode: code,
        command,
        args: rawArgs,
      };
    } finally {
      timeout.dispose();
      req.signal.removeEventListener('abort', onAbort);
      if (child.exitCode === null && !child.killed) {
        killProcessTree(child);
      }
    }
  }
}
