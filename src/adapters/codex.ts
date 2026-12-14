import type {
  AdapterHealth,
  AdapterInvokeRequest,
  AgentAdapter,
  AgentConfig,
  AgentEvent,
  TokenUsage,
} from '../core/types.js';
import { normalizeCodexProjectPath, probeCodexDoctorHealth, probeCodexExecHelpFlags } from './codex-capabilities.js';
import { buildCodexInvocationArgs, formatCodexFailureMessage, type CodexInvocationOptions } from './codex-policy.js';
import { formatAdapterTimeoutError, spawnNdjsonCli } from './process.js';

export interface CodexParseState {
  hadPriorTextTurn: boolean;
  hadPriorReasoning: boolean;
  streamedItemIds: Set<string>;
  usage?: TokenUsage;
}

export function createCodexParseState(): CodexParseState {
  return { hadPriorTextTurn: false, hadPriorReasoning: false, streamedItemIds: new Set() };
}

/**
 * Pure NDJSON event parser for OpenAI Codex CLI (`codex exec --json`).
 */
export function parseCodexNdjsonEvent(raw: unknown, state: CodexParseState): AgentEvent[] {
  if (typeof raw !== 'object' || raw === null) return [];
  const e = raw as Record<string, unknown>;

  if (e.type === 'thread.started' && typeof e.thread_id === 'string') {
    return [{ type: 'session_init', sessionId: e.thread_id }];
  }

  if (e.type === 'error' && typeof e.message === 'string') {
    // Ignore transient reconnect chatter (learned from Clowder AI)
    if (e.message.trim().startsWith('Reconnecting...')) return [];
    return [{ type: 'error', message: e.message }];
  }

  if (e.type === 'turn.completed' && typeof e.usage === 'object' && e.usage !== null) {
    const u = e.usage as Record<string, unknown>;
    const input =
      (typeof u.input_tokens === 'number' ? u.input_tokens : 0) +
      (typeof u.cached_input_tokens === 'number' ? u.cached_input_tokens : 0);
    const output = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
    if (input > 0 || output > 0) {
      state.usage = { inputTokens: input, outputTokens: output, totalTokens: input + output };
    }
    return [];
  }

  if (e.type === 'turn.failed') {
    const errObj = e.error as Record<string, unknown> | undefined;
    const message = typeof errObj?.message === 'string' ? errObj.message : 'Codex 回合执行失败';
    return [{ type: 'error', message }];
  }

  if (e.type === 'item.started' && typeof e.item === 'object' && e.item !== null) {
    const item = e.item as Record<string, unknown>;
    const call = typeof item.id === 'string' ? { callId: item.id } : {};
    if (item.type === 'command_execution') {
      const cmd = typeof item.command === 'string' ? item.command.slice(0, 80) : undefined;
      return [{ type: 'tool_use', ...call, toolName: 'shell', summary: cmd }];
    }
    if (item.type === 'mcp_tool_call' && typeof item.tool === 'string') {
      return [{ type: 'tool_use', ...call, toolName: item.tool }];
    }
    return [];
  }

  if (e.type === 'item.completed' && typeof e.item === 'object' && e.item !== null) {
    const item = e.item as Record<string, unknown>;
    const itemId = typeof item.id === 'string' ? item.id : undefined;

    if (itemId && (item.type === 'command_execution' || item.type === 'mcp_tool_call')) {
      return [{ type: 'tool_end', callId: itemId }];
    }
    if (item.type === 'reasoning') {
      const rawSummary = Array.isArray(item.summary)
        ? item.summary
            .map((part) =>
              typeof part === 'string'
                ? part
                : typeof part === 'object' && part !== null && typeof (part as Record<string, unknown>).text === 'string'
                  ? ((part as Record<string, unknown>).text as string)
                  : '',
            )
            .filter(Boolean)
            .join('\n')
        : typeof item.text === 'string'
          ? item.text
          : typeof item.content === 'string'
            ? item.content
            : '';
      if (rawSummary.trim()) {
        const prefix = state.hadPriorReasoning ? '\n\n' : '';
        state.hadPriorReasoning = true;
        return [{ type: 'thinking_delta', text: `${prefix}${rawSummary.trim()}`, channel: 'reasoning_summary' }];
      }
      return [];
    }

    if (item.type === 'agent_message' && typeof item.text === 'string' && item.text.length > 0) {
      if (itemId && state.streamedItemIds.has(itemId)) return [];
      const prefix = state.hadPriorTextTurn ? '\n\n' : '';
      state.hadPriorTextTurn = true;
      return [{ type: 'text_delta', text: `${prefix}${item.text}` }];
    }
  }

  return [];
}

export function buildCodexArgs(req: AdapterInvokeRequest, options?: CodexInvocationOptions): string[] {
  return buildCodexInvocationArgs(req, options);
}

export class CodexAdapter implements AgentAdapter {
  readonly kind = 'codex' as const;
  readonly capabilities = {
    supportsReadOnly: true,
    supportsMidTurnInbox: true,
    supportsNativeResume: true,
  } as const;
  private readonly verifiedHookWorkspaces = new Set<string>();

  markHookVerified(cwd: string): void {
    this.verifiedHookWorkspaces.add(normalizeCodexProjectPath(cwd));
  }

  async checkAvailable(command = 'codex', agent?: Partial<AgentConfig>, cwd = process.cwd()): Promise<AdapterHealth> {
    return probeCodexDoctorHealth({
      command,
      cwd,
      env: agent?.env,
      verifiedHookRuntime: this.verifiedHookWorkspaces.has(normalizeCodexProjectPath(cwd)),
    });
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    const command = req.agent.command ?? 'codex';
    const capabilities = probeCodexExecHelpFlags(command);
    const args = buildCodexArgs(req, { capabilities });

    const state = createCodexParseState();
    let hadError = false;

    const mergedEnv =
      req.agent.env || req.inbox?.env
        ? { ...process.env, ...(req.agent.env ?? {}), ...(req.inbox?.env ?? {}) }
        : undefined;

    for await (const raw of spawnNdjsonCli({
      command,
      args,
      cwd: req.cwd,
      env: mergedEnv,
      stdinText: req.prompt,
      timeoutMs: req.timeoutMs,
      onSpawn: req.onSpawn,
      signal: req.signal,
    })) {
      if (raw.kind === 'json') {
        for (const ev of parseCodexNdjsonEvent(raw.data, state)) {
          if (ev.type === 'error') hadError = true;
          yield ev;
        }
      } else if (raw.kind === 'exit') {
        if (raw.timedOut) {
          yield {
            type: 'error',
            message: formatAdapterTimeoutError(command, req.timeoutMs),
          };
        } else if (!req.signal.aborted && raw.code !== 0 && !hadError) {
          yield {
            type: 'error',
            message: raw.stderr ? formatCodexFailureMessage(raw.stderr, raw.code) : `codex 进程异常退出 (code=${raw.code})`,
          };
        }
        yield {
          type: 'done',
          usage: state.usage,
          stderr: raw.stderr || undefined,
          exitCode: raw.code,
          command,
          args,
        };
      }
    }
  }
}
