import type { AdapterHealth, AdapterInvokeRequest, AgentAdapter, AgentConfig, AgentEvent, TokenUsage } from '../core/types.js';
import { buildAgyCapabilitiesSummary } from '../core/hooks.js';
import { formatAdapterTimeoutError, probeCliVersionAsync, spawnNdjsonCli } from './process.js';

function parseAgyUsage(raw: unknown): TokenUsage | undefined {
  const u = asRecord(raw);
  if (!u) return undefined;
  const input = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
  const cached = typeof u.cache_read_tokens === 'number' ? u.cache_read_tokens : 0;
  const output = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
  const thinking = typeof u.thinking_tokens === 'number' ? u.thinking_tokens : 0;
  const total = typeof u.total_tokens === 'number' ? u.total_tokens : input + output;
  if (total === 0 && input === 0 && output === 0 && cached === 0) return undefined;
  return {
    inputTokens: input,
    outputTokens: output,
    ...(cached > 0 ? { cachedInputTokens: cached } : {}),
    ...(thinking > 0 ? { thinkingTokens: thinking } : {}),
    totalTokens: total,
    cumulative: true,
  };
}

export interface AgyParseState {
  sessionEmitted: boolean;
  emittedTools: Set<string>;
  pendingTools: Map<number, string>;
  emittedAnyDelta: boolean;
}

export function createAgyParseState(): AgyParseState {
  return {
    sessionEmitted: false,
    emittedTools: new Set(),
    pendingTools: new Map(),
    emittedAnyDelta: false,
  };
}

/**
 * Encode one user turn for AGY bidirectional stream-json stdin.
 * AGY expects `event: "user"` (not `type: "user"`).
 */
export function encodeAgyUserMessage(text: string): string {
  return JSON.stringify({
    event: 'user',
    message: {
      role: 'user',
      content: [{ type: 'text', text }],
    },
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Pure NDJSON event parser for Antigravity CLI (`agy --input-format stream-json --output-format stream-json`).
 * Matches the real nested envelope format:
 *   { event: "init", init: { ... } }
 *   { event: "step_update", step_update: { conversation_id, step_index, step_type, text_delta, tool_name, ... } }
 *   { event: "result", result: { conversation_id, status, response, error, denied_actions } }
 */
export function parseAgyNdjsonEvent(raw: unknown, state: AgyParseState): AgentEvent[] {
  const e = asRecord(raw);
  if (!e) return [];
  const events: AgentEvent[] = [];

  const eventKind = typeof e.event === 'string' ? e.event : typeof e.type === 'string' ? e.type : undefined;

  if (eventKind === 'step_update') {
    const step = asRecord(e.step_update) ?? asRecord(e.step) ?? e;
    const convId = typeof step.conversation_id === 'string' ? step.conversation_id : undefined;
    if (convId && !state.sessionEmitted) {
      state.sessionEmitted = true;
      events.push({ type: 'session_init', sessionId: convId });
    }

    const stepIndex = typeof step.step_index === 'number' ? step.step_index : -1;
    const stepType = typeof step.step_type === 'string' ? step.step_type : '';
    const toolName = typeof step.tool_name === 'string' ? step.tool_name : undefined;
    // Some CLI versions emit only a name. Never infer completion from the next step
    // (parallel tools) or charge a result-only event as a zero-duration call.
    const status = step.status ?? step.step_status;
    const terminal = typeof status === 'string' && /^(?:completed|done|failed|cancelled|canceled|error)$/i.test(status);
    const pending = state.pendingTools.get(stepIndex);
    if (terminal && pending && (!toolName || pending === `${stepIndex}:${toolName}`)) {
      state.pendingTools.delete(stepIndex);
      events.push({ type: 'tool_end', callId: pending });
    }
    if (toolName) {
      const toolKey = `${stepIndex}:${toolName}`;
      if (!state.emittedTools.has(toolKey)) {
        state.emittedTools.add(toolKey);
        const callId = !terminal && stepIndex >= 0 && !pending ? toolKey : undefined;
        if (callId) state.pendingTools.set(stepIndex, callId);
        const toolInfo = asRecord(step.tool_info);
        const rawSummary =
          typeof toolInfo?.summary === 'string'
            ? toolInfo.summary
            : typeof toolInfo?.command === 'string'
              ? toolInfo.command
              : undefined;
        events.push({
          type: 'tool_use',
          ...(callId ? { callId } : {}),
          toolName,
          summary: rawSummary ? rawSummary.replace(/\s+/g, ' ').trim().slice(0, 72) : undefined,
        });
      }
    }

    const explicitThought =
      typeof step.thought_delta === 'string'
        ? step.thought_delta
        : typeof step.thinking_delta === 'string'
          ? step.thinking_delta
          : typeof step.thought === 'string'
            ? step.thought
            : undefined;
    if (explicitThought && explicitThought.length > 0) {
      events.push({ type: 'thinking_delta', text: explicitThought, channel: 'reasoning' });
    }

    const delta = typeof step.text_delta === 'string' ? step.text_delta : undefined;
    if (delta && delta.length > 0) {
      if (stepType === 'thought' || stepType === 'thinking') {
        events.push({ type: 'thinking_delta', text: delta, channel: 'reasoning' });
      } else {
        state.emittedAnyDelta = true;
        events.push({ type: 'text_delta', text: delta });
      }
    }
    return events;
  }

  if (eventKind === 'result') {
    const result = asRecord(e.result) ?? e;
    const convId = typeof result.conversation_id === 'string' ? result.conversation_id : undefined;
    if (convId && !state.sessionEmitted) {
      state.sessionEmitted = true;
      events.push({ type: 'session_init', sessionId: convId });
    }

    const denied = Array.isArray(result.denied_actions) ? result.denied_actions : [];
    const response = typeof result.response === 'string' ? result.response : undefined;
    const errText = typeof result.error === 'string' ? result.error.trim() : '';

    if (denied.length > 0) {
      events.push({ type: 'error', message: `AGY 操作被权限策略拒绝 (${denied.length} 项)` });
    } else if (errText.length > 0 && !response) {
      events.push({ type: 'error', message: errText });
    }

    events.push({
      type: 'done',
      finalText: !state.emittedAnyDelta && response ? response : undefined,
      usage: parseAgyUsage(result.usage),
    });
    return events;
  }

  return events;
}

const AGY_READONLY_SETTINGS = JSON.stringify({
  permissions: {
    deny: [
      'write_file(*)',
      'write_file(**)',
      'edit_file(*)',
      'edit_file(**)',
      'notebook_edit(*)',
      'notebook_execution(*)',
      'command(rm *)',
      'command(del *)',
      'command(Remove-Item *)',
      'command(Set-Content *)',
      'command(Out-File *)',
      'command(git commit *)',
      'command(git push *)',
      'command(git reset *)',
      'command(git checkout *)',
    ],
  },
});

export function buildAgyArgs(req: AdapterInvokeRequest): string[] {
  const args: string[] = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
  ];

  if (req.permissionMode === 'full') {
    args.push('--mode', 'auto', '--dangerously-skip-permissions');
  } else if (req.permissionMode === 'edit') {
    args.push('--mode', 'accept-edits');
  } else {
    // AGY `--mode plan` enables the interactive /plan artifact workflow and auto-denies
    // `run_command` in headless mode. Run read-only turns inside `--sandbox` with
    // explicit file-write & destructive-command deny rules instead.
    args.push('--sandbox', '--settings', AGY_READONLY_SETTINGS);
  }

  if (req.agent.model) {
    args.push('--model', req.agent.model);
  }
  const effort = req.agent.reasoningEffort;
  if (effort && effort !== 'auto') {
    const mapped = effort === 'max' ? 'max' : effort;
    args.push('--effort', mapped);
  }
  if (req.sessionId) {
    args.push('--conversation', req.sessionId);
  }
  if (req.agent.extraArgs?.length) {
    args.push(...req.agent.extraArgs);
  }
  return args;
}

export class AgyAdapter implements AgentAdapter {
  readonly kind = 'agy' as const;
  readonly capabilities = {
    supportsReadOnly: true,
    supportsMidTurnInbox: true,
    supportsNativeResume: true,
  } as const;

  async checkAvailable(command = 'agy', agent?: Partial<AgentConfig>, cwd = process.cwd()): Promise<AdapterHealth> {
    const base = await probeCliVersionAsync(command);
    const mergedEnv = agent?.env ? { ...process.env, ...agent.env } : process.env;
    const agyCapabilities = buildAgyCapabilitiesSummary(base.ok, cwd, mergedEnv);
    return {
      ...base,
      ...(base.ok ? { detail: `实时信箱: ${agyCapabilities.inboxModeLabel}` } : {}),
      agyCapabilities,
    };
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    const command = req.agent.command ?? 'agy';
    const args = buildAgyArgs(req);

    const state = createAgyParseState();
    let lastDone: Extract<AgentEvent, { type: 'done' }> | undefined;
    let plainFallback = '';

    const mergedEnv =
      req.agent.env || req.inbox?.env
        ? { ...process.env, ...(req.agent.env ?? {}), ...(req.inbox?.env ?? {}) }
        : undefined;

    for await (const raw of spawnNdjsonCli({
      command,
      args,
      cwd: req.cwd,
      env: mergedEnv,
      stdinText: `${encodeAgyUserMessage(req.prompt)}\n`,
      timeoutMs: req.timeoutMs,
      onSpawn: req.onSpawn,
      signal: req.signal,
    })) {
      if (raw.kind === 'json') {
        for (const ev of parseAgyNdjsonEvent(raw.data, state)) {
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
            message: raw.stderr || plainFallback || `agy 进程异常退出 (code=${raw.code})`,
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
