import { dataDirName } from '../core/brand.js';
import { createHash } from 'node:crypto';
import { anthropicContent } from './image-content.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AdapterHealth, AdapterInvokeRequest, AgentAdapter, AgentConfig, AgentEvent, TokenUsage } from '../core/types.js';
import { cliProviderEnv, cliProviderKey } from './cli-provider.js';
import { formatAdapterTimeoutError, probeCliVersionAsync, spawnNdjsonCli } from './process.js';

export interface ClaudeParseState {
  currentMessageId?: string;
  streamedMessageIds: Set<string>;
  streamedThinkingMessageIds: Set<string>;
  lastUsage?: TokenUsage;
}

function summarizeToolInput(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const obj = input as Record<string, unknown>;
  for (const key of ['command', 'file_path', 'path', 'pattern', 'query', 'url']) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      const compact = val.replace(/\s+/g, ' ').trim();
      return compact.length > 72 ? `${compact.slice(0, 72)}…` : compact;
    }
  }
  return undefined;
}

function parseClaudeUsage(raw: unknown): TokenUsage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const u = raw as Record<string, unknown>;
  const input =
    (typeof u.input_tokens === 'number' ? u.input_tokens : 0) +
    (typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : 0) +
    (typeof u.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : 0);
  const output = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
  if (input === 0 && output === 0) return undefined;
  return { inputTokens: input, outputTokens: output, totalTokens: input + output };
}

export function createClaudeParseState(): ClaudeParseState {
  return { streamedMessageIds: new Set(), streamedThinkingMessageIds: new Set() };
}

/**
 * Pure NDJSON event parser for Claude Code CLI (`--output-format stream-json --include-partial-messages --verbose`).
 */
export function parseClaudeNdjsonEvent(raw: unknown, state: ClaudeParseState): AgentEvent[] {
  if (typeof raw !== 'object' || raw === null) return [];
  const e = raw as Record<string, unknown>;

  if (e.type === 'system' && e.subtype === 'init' && typeof e.session_id === 'string') {
    return [{ type: 'session_init', sessionId: e.session_id }];
  }

  if (e.type === 'stream_event' && typeof e.event === 'object' && e.event !== null) {
    const s = e.event as Record<string, unknown>;
    if (s.type === 'message_start') {
      const msg = s.message as Record<string, unknown> | undefined;
      if (typeof msg?.id === 'string') {
        state.currentMessageId = msg.id;
      }
      return [];
    }
    if (s.type === 'message_stop') {
      state.currentMessageId = undefined;
      return [];
    }
    if (s.type === 'content_block_delta') {
      const delta = s.delta as Record<string, unknown> | undefined;
      if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking.length > 0) {
        if (state.currentMessageId) {
          state.streamedThinkingMessageIds.add(state.currentMessageId);
        }
        return [{ type: 'thinking_delta', text: delta.thinking, channel: 'reasoning' }];
      }
      if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
        if (state.currentMessageId) {
          state.streamedMessageIds.add(state.currentMessageId);
        }
        return [{ type: 'text_delta', text: delta.text }];
      }
    }
    return [];
  }

  if (e.type === 'assistant' && typeof e.message === 'object' && e.message !== null) {
    const msg = e.message as Record<string, unknown>;
    const msgId = typeof msg.id === 'string' ? msg.id : undefined;
    const alreadyStreamed = msgId ? state.streamedMessageIds.has(msgId) : false;
    const alreadyStreamedThinking = msgId ? state.streamedThinkingMessageIds.has(msgId) : false;
    const content = Array.isArray(msg.content) ? msg.content : [];
    const events: AgentEvent[] = [];

    for (const block of content) {
      if (typeof block !== 'object' || block === null) continue;
      const b = block as Record<string, unknown>;
      if (b.type === 'thinking' && !alreadyStreamedThinking) {
        const thinkingText =
          typeof b.thinking === 'string' ? b.thinking : typeof b.text === 'string' ? b.text : '';
        if (thinkingText.length > 0) {
          events.push({ type: 'thinking_delta', text: thinkingText, channel: 'reasoning' });
        }
      } else if (b.type === 'text' && typeof b.text === 'string' && !alreadyStreamed) {
        events.push({ type: 'text_delta', text: b.text });
      } else if (b.type === 'tool_use' && typeof b.name === 'string') {
        events.push({
          type: 'tool_use',
          toolName: b.name,
          ...(typeof b.id === 'string' ? { callId: b.id } : {}),
          summary: summarizeToolInput(b.input),
        });
      }
    }
    return events;
  }

  if (e.type === 'user') {
    const content = (e.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return [];
    return content.flatMap((b): AgentEvent[] =>
      b?.type === 'tool_result' && typeof b.tool_use_id === 'string'
        ? [{ type: 'tool_end', callId: b.tool_use_id }] : []);
  }

  if (e.type === 'result') {
    if (e.is_error === true || e.subtype === 'error') {
      const errMsg =
        typeof e.error === 'string'
          ? e.error
          : typeof e.result === 'string'
            ? e.result
            : 'Claude CLI 返回错误';
      return [{ type: 'error', message: errMsg }];
    }
    if (e.subtype === 'success') {
      const usage = parseClaudeUsage(e.usage) ?? state.lastUsage;
      return [{ type: 'done', finalText: typeof e.result === 'string' ? e.result : undefined, usage }];
    }
  }

  return [];
}

const CLAUDE_READONLY_TOOLS = [
  'Read',
  'Glob',
  'Grep',
  'WebSearch',
  'WebFetch',
  'Bash(git status*)',
  'Bash(git log*)',
  'Bash(git diff*)',
  'Bash(git show*)',
  'Bash(git branch*)',
  'Bash(git -C * status*)',
  'Bash(git -C * log*)',
  'Bash(git -C * diff*)',
].join(',');

const CLAUDE_EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', CLAUDE_READONLY_TOOLS].join(',');

export function buildClaudeArgs(req: AdapterInvokeRequest): string[] {
  const args: string[] = [
    '-p',
    '--output-format',
    'stream-json',
    '--include-partial-messages',
    '--verbose',
  ];

  if (req.images?.length) args.push('--input-format', 'stream-json');
  if (req.agent.model) {
    args.push('--model', req.agent.model);
  }
  const effort = req.agent.reasoningEffort;
  if (effort && effort !== 'auto' && effort !== 'none') {
    const mapped = effort === 'xhigh' ? 'max' : effort;
    args.push('--effort', mapped);
  }
  if (req.sessionId) {
    args.push('--resume', req.sessionId);
  }

  if (req.permissionMode === 'full') {
    args.push('--dangerously-skip-permissions');
  } else if (req.permissionMode === 'edit') {
    args.push('--permission-mode', 'acceptEdits', '--allowedTools', CLAUDE_EDIT_TOOLS);
  } else {
    args.push('--allowedTools', CLAUDE_READONLY_TOOLS);
  }

  if (req.agent.apiKey || req.agent.apiBaseUrl) args.push('--setting-sources', 'user');
  if (req.inbox?.claudeSettingsPath) {
    args.push('--settings', req.inbox.claudeSettingsPath);
  }

  if (req.agent.extraArgs?.length) {
    args.push(...req.agent.extraArgs);
  }
  return args;
}

export function buildClaudeEnv(req: AdapterInvokeRequest): NodeJS.ProcessEnv | undefined {
  const { agent, inbox } = req;
  const key = cliProviderKey(agent);
  if (!key) {
    return agent.env || inbox?.env ? { ...process.env, ...agent.env, ...inbox?.env } : undefined;
  }
  const env = cliProviderEnv(agent);
  for (const name of Object.keys(env)) {
    if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR$)/i.test(name)) delete env[name];
  }
  const scope = createHash('sha256').update(JSON.stringify([agent.id, agent.apiBaseUrl, agent.model])).digest('hex');
  return {
    ...env, ...inbox?.env,
    CLAUDE_CONFIG_DIR: join(homedir(), dataDirName(homedir()), 'claude', scope),
    ...(agent.apiBaseUrl
      ? { ANTHROPIC_BASE_URL: agent.apiBaseUrl.replace(/\/+$/, ''), ANTHROPIC_AUTH_TOKEN: key }
      : { ANTHROPIC_API_KEY: key }),
    ...(agent.model ? {
      ANTHROPIC_MODEL: agent.model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: agent.model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: agent.model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: agent.model,
      CLAUDE_CODE_SUBAGENT_MODEL: agent.model,
    } : {}),
  };
}

export class ClaudeAdapter implements AgentAdapter {
  readonly kind = 'claude' as const;
  readonly capabilities = {
    supportsReadOnly: true,
    supportsMidTurnInbox: true,
    supportsNativeResume: true,
  } as const;

  async checkAvailable(command = 'claude', agent?: Partial<AgentConfig>): Promise<AdapterHealth> {
    const health = await probeCliVersionAsync(command);
    if (!health.ok || !agent) return health;
    try { cliProviderKey(agent); } catch (error) { return { ...health, ok: false, error: (error as Error).message, errorCode: 'CONFIG_INVALID' }; }
    return { ...health, detail: 'Claude Code 已安装，配置检查通过，未调用模型' };
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    const command = req.agent.command ?? 'claude';
    const args = buildClaudeArgs(req);

    const state = createClaudeParseState();
    let lastDone: Extract<AgentEvent, { type: 'done' }> | undefined;

    const mergedEnv = buildClaudeEnv(req);

    for await (const raw of spawnNdjsonCli({
      command,
      args,
      cwd: req.cwd,
      env: mergedEnv,
      stdinText: req.images?.length ? JSON.stringify({
        type: 'user', message: { role: 'user', content: anthropicContent(req.prompt, req.images) },
      }) + '\n' : req.prompt,
      timeoutMs: req.timeoutMs,
      onSpawn: req.onSpawn,
      signal: req.signal,
    })) {
      if (raw.kind === 'json') {
        for (const ev of parseClaudeNdjsonEvent(raw.data, state)) {
          if (ev.type === 'done') {
            lastDone = ev;
          } else {
            yield ev;
          }
        }
      } else if (raw.kind === 'exit') {
        if (raw.timedOut) {
          yield {
            type: 'error',
            message: formatAdapterTimeoutError(command, req.timeoutMs),
          };
        } else if (!req.signal.aborted && raw.code !== 0 && !lastDone) {
          yield {
            type: 'error',
            message: raw.stderr || `claude 进程异常退出 (code=${raw.code})`,
          };
        }
        yield {
          type: 'done',
          finalText: lastDone?.finalText,
          usage: lastDone?.usage ?? state.lastUsage,
          stderr: raw.stderr || undefined,
          exitCode: raw.code,
          command,
          args,
        };
      }
    }
  }
}
