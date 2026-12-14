import type { AdapterHealth, AdapterInvokeRequest, AgentAdapter, AgentEvent, TokenUsage } from '../core/types.js';
import { formatAdapterTimeoutError, probeCliVersionAsync, spawnNdjsonCli } from './process.js';

export interface GeminiParseState {
  emittedAnyDelta: boolean;
}

function parseGeminiUsage(raw: unknown): TokenUsage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const u = raw as Record<string, unknown>;
  const input = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
  const output = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
  const total = typeof u.total_tokens === 'number' ? u.total_tokens : input + output;
  if (total === 0) return undefined;
  return { inputTokens: input, outputTokens: output, totalTokens: total };
}

export function createGeminiParseState(): GeminiParseState {
  return { emittedAnyDelta: false };
}

/**
 * Pure NDJSON event parser for Google Gemini CLI (`gemini --output-format stream-json`).
 */
export function parseGeminiNdjsonEvent(raw: unknown, state: GeminiParseState): AgentEvent[] {
  if (typeof raw !== 'object' || raw === null) return [];
  const e = raw as Record<string, unknown>;

  if (e.type === 'init' && typeof e.session_id === 'string') {
    return [{ type: 'session_init', sessionId: e.session_id }];
  }

  if (e.type === 'thought') {
    const thought =
      typeof e.content === 'string' ? e.content : typeof e.text === 'string' ? e.text : '';
    if (thought.length > 0) {
      return [{ type: 'thinking_delta', text: thought, channel: 'reasoning' }];
    }
    return [];
  }

  if (e.type === 'message' && e.role === 'assistant') {
    const events: AgentEvent[] = [];
    const thought =
      typeof e.thought === 'string' ? e.thought : typeof e.thinking === 'string' ? e.thinking : '';
    if (thought.length > 0) {
      events.push({ type: 'thinking_delta', text: thought, channel: 'reasoning' });
    }
    if (typeof e.content === 'string' && e.content.length > 0) {
      state.emittedAnyDelta = true;
      events.push({ type: 'text_delta', text: e.content });
    }
    return events;
  }

  if (e.type === 'tool_use' && typeof e.tool_name === 'string') {
    const params = (e.parameters ?? e.args) as Record<string, unknown> | undefined;
    let summary: string | undefined;
    if (params && typeof params === 'object') {
      for (const k of ['command', 'file_path', 'path', 'pattern', 'query']) {
        const v = params[k];
        if (typeof v === 'string' && v.trim()) {
          summary = v.replace(/\s+/g, ' ').trim().slice(0, 72);
          break;
        }
      }
    }
    return [{ type: 'tool_use', toolName: e.tool_name, summary }];
  }

  if (e.type === 'error') {
    const message =
      typeof e.message === 'string'
        ? e.message
        : typeof e.error === 'string'
          ? e.error
          : 'Gemini CLI 返回错误';
    return [{ type: 'error', message }];
  }

  if (e.type === 'result') {
    if (e.status === 'error') {
      const errObj = e.error as Record<string, unknown> | undefined;
      const message = typeof errObj?.message === 'string' ? errObj.message : 'Gemini CLI 执行失败';
      return [{ type: 'error', message }];
    }
    const finalText = typeof e.response === 'string' && !state.emittedAnyDelta ? e.response : undefined;
    const stats = e.stats as Record<string, unknown> | undefined;
    const usage = parseGeminiUsage(e.usage ?? stats);
    return [{ type: 'done', finalText, usage }];
  }

  return [];
}

export function buildGeminiArgs(req: AdapterInvokeRequest): string[] {
  const args: string[] = ['--output-format', 'stream-json'];

  if (req.agent.model) {
    args.push('-m', req.agent.model);
  }
  if (req.sessionId) {
    args.push('--resume', req.sessionId);
  }
  if (req.permissionMode === 'full') {
    args.push('--approval-mode', 'yolo');
  } else if (req.permissionMode === 'edit') {
    args.push('--approval-mode', 'auto_edit');
  } else {
    args.push('--approval-mode', 'plan');
  }
  if (req.agent.extraArgs?.length) {
    args.push(...req.agent.extraArgs);
  }
  return args;
}

export class GeminiAdapter implements AgentAdapter {
  readonly kind = 'gemini' as const;
  readonly capabilities = {
    supportsReadOnly: true,
    supportsMidTurnInbox: false,
    supportsNativeResume: true,
  } as const;

  async checkAvailable(command = 'gemini'): Promise<AdapterHealth> {
    return probeCliVersionAsync(command);
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    const command = req.agent.command ?? 'gemini';
    const args = buildGeminiArgs(req);

    const state = createGeminiParseState();
    let lastDone: Extract<AgentEvent, { type: 'done' }> | undefined;
    let plainFallback = '';

    for await (const raw of spawnNdjsonCli({
      command,
      args,
      cwd: req.cwd,
      env: req.agent.env ? { ...process.env, ...req.agent.env } : undefined,
      stdinText: req.prompt,
      timeoutMs: req.timeoutMs,
      onSpawn: req.onSpawn,
      signal: req.signal,
    })) {
      if (raw.kind === 'json') {
        for (const ev of parseGeminiNdjsonEvent(raw.data, state)) {
          if (ev.type === 'done') {
            lastDone = ev;
          } else {
            yield ev;
          }
        }
      } else if (raw.kind === 'text') {
        plainFallback += (plainFallback ? '\n' : '') + raw.line;
      } else if (raw.kind === 'exit') {
        if (raw.timedOut) {
          yield {
            type: 'error',
            message: formatAdapterTimeoutError(command, req.timeoutMs),
          };
        } else if (!req.signal.aborted && raw.code !== 0 && !lastDone && !state.emittedAnyDelta) {
          yield {
            type: 'error',
            message: raw.stderr || `gemini 进程异常退出 (code=${raw.code})`,
          };
        }
        yield {
          type: 'done',
          finalText: lastDone?.finalText ?? (!state.emittedAnyDelta && plainFallback ? plainFallback : undefined),
          usage: lastDone?.usage,
          stderr: raw.stderr || undefined,
          exitCode: raw.code,
          command,
          args,
        };
      }
    }
  }
}
