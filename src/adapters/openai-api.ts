import { openAiContent, withImages } from './image-content.js';
import { resolveSecretValue } from '../core/config.js';
import { createInactivityTimeout, formatAdapterTimeoutError } from './process.js';
import type {
  AdapterHealth,
  AdapterInvokeRequest,
  AgentAdapter,
  AgentConfig,
  AgentEvent,
  TokenUsage,
} from '../core/types.js';

function normalizeBaseUrl(raw?: string): string {
  const base = (raw || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
  return base;
}

/**
 * Parse one OpenAI-compatible SSE `data:` JSON chunk into AgentEvent(s).
 * Supports standard `delta.content`, DeepSeek/Qwen/vLLM `delta.reasoning_content`
 * or `delta.reasoning`, and `usage`.
 */
export function parseOpenAiSseChunk(raw: unknown): {
  readonly events: AgentEvent[];
  readonly usage?: TokenUsage;
} {
  if (typeof raw !== 'object' || raw === null) return { events: [] };
  const obj = raw as Record<string, unknown>;
  const events: AgentEvent[] = [];

  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  const first = choices[0] as Record<string, unknown> | undefined;
  const delta = first?.delta as Record<string, unknown> | undefined;

  if (delta) {
    const reasoning =
      typeof delta.reasoning_content === 'string'
        ? delta.reasoning_content
        : typeof delta.reasoning === 'string'
          ? delta.reasoning
          : undefined;
    if (reasoning && reasoning.length > 0) {
      events.push({ type: 'thinking_delta', text: reasoning, channel: 'reasoning' });
    }
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      events.push({ type: 'text_delta', text: delta.content });
    }
  }

  let usage: TokenUsage | undefined;
  const u = obj.usage as Record<string, unknown> | undefined;
  if (u && typeof u === 'object') {
    const input = typeof u.prompt_tokens === 'number' ? u.prompt_tokens : 0;
    const output = typeof u.completion_tokens === 'number' ? u.completion_tokens : 0;
    const total = typeof u.total_tokens === 'number' ? u.total_tokens : input + output;
    const details = u.completion_tokens_details as Record<string, unknown> | undefined;
    const thinking = typeof details?.reasoning_tokens === 'number' ? details.reasoning_tokens : 0;
    if (total > 0 || input > 0 || output > 0) {
      usage = {
        inputTokens: input,
        outputTokens: output,
        ...(thinking > 0 ? { thinkingTokens: thinking } : {}),
        totalTokens: total,
      };
    }
  }

  return { events, usage };
}

export class OpenAiApiAdapter implements AgentAdapter {
  readonly kind = 'openai-api' as const;
  readonly capabilities = {
    supportsReadOnly: true,
    supportsMidTurnInbox: false,
    supportsNativeResume: false,
  } as const;

  async checkAvailable(_command?: string, agent?: Partial<AgentConfig>): Promise<AdapterHealth> {
    const baseUrl = normalizeBaseUrl(agent?.apiBaseUrl);
    const apiKey = resolveSecretValue(agent?.apiKey);
    const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(baseUrl);

    if (!apiKey && !isLocal) {
      return { ok: false, error: '未配置 API Key（可直接填写或使用 env:环境变量名）' };
    }

    const started = Date.now();
    const headers: Record<string, string> = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const res = await fetch(`${baseUrl}/models`, { headers, signal: controller.signal });
        const latencyMs = Date.now() - started;
        if (res.ok) {
          return {
            ok: true,
            version: agent?.model || 'API',
            path: baseUrl,
            latencyMs,
            detail: `连通成功 (${latencyMs}ms)`,
          };
        }
        // Some gateways disable /models (404/405) even when /chat/completions works
        if (res.status === 404 || res.status === 405) {
          return {
            ok: true,
            version: agent?.model || 'API',
            path: baseUrl,
            latencyMs,
            detail: `端点可达 (${latencyMs}ms，/models 未开放)`,
          };
        }
        if (res.status === 401 || res.status === 403) {
          return { ok: false, path: baseUrl, latencyMs, error: `认证失败 (HTTP ${res.status})，请检查 API Key` };
        }
        return { ok: false, path: baseUrl, latencyMs, error: `端点返回 HTTP ${res.status}` };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return {
        ok: false,
        path: baseUrl,
        latencyMs: Date.now() - started,
        error: `无法连接 ${baseUrl}：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    const baseUrl = normalizeBaseUrl(req.agent.apiBaseUrl);
    const apiKey = resolveSecretValue(req.agent.apiKey);
    const model = req.agent.model?.trim() || 'gpt-4o-mini';
    const endpoint = `${baseUrl}/chat/completions`;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const effort = req.agent.reasoningEffort;
    const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> =
      req.structuredPrompt && req.structuredPrompt.messages.length > 0
        ? [
            ...(req.structuredPrompt.system.trim()
              ? [{ role: 'system' as const, content: req.structuredPrompt.system }]
              : []),
            ...req.structuredPrompt.messages.map((m) => ({ role: m.role, content: m.content })),
          ]
        : [{ role: 'user', content: req.prompt }];

    const payloadObj: Record<string, unknown> = {
      model,
      stream: true,
      stream_options: { include_usage: true },
      messages: withImages(messages, req.images, openAiContent),
    };
    if (effort && effort !== 'auto' && effort !== 'none') {
      payloadObj.reasoning_effort = effort === 'max' || effort === 'xhigh' ? 'high' : effort;
    }
    const body = JSON.stringify(payloadObj);

    let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const timeout = createInactivityTimeout(req.timeoutMs, req.signal, () => {
      void activeReader?.cancel().catch(() => {});
    });
    const onTimeoutAbort = () => {
      void activeReader?.cancel().catch(() => {});
    };
    timeout.signal.addEventListener('abort', onTimeoutAbort, { once: true });

    let usage: TokenUsage | undefined;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body,
        signal: timeout.signal,
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        const brief = errBody.replace(/\s+/g, ' ').trim().slice(0, 220);
        yield { type: 'error', message: `API HTTP ${res.status}${brief ? `：${brief}` : ''}` };
        yield { type: 'done', command: 'POST', args: [endpoint, `model=${model}`], exitCode: res.status };
        return;
      }

      if (!res.body) {
        yield { type: 'error', message: 'API 响应体为空' };
        yield { type: 'done', command: 'POST', args: [endpoint, `model=${model}`], exitCode: 1 };
        return;
      }

      const reader = res.body.getReader();
      activeReader = reader;
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      // One SSE line -> its events. Shared by the main loop and the trailing-line flush.
      const eventsOf = (line: string): AgentEvent[] => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) return [];
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === '[DONE]') return [];
        try {
          const result = parseOpenAiSseChunk(JSON.parse(payload));
          timeout.reset();
          if (result.usage) usage = result.usage;
          return result.events;
        } catch {
          // Skip partial or non-JSON comment chunks
          return [];
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        // Flush the decoder on the last read: some gateways end the stream without a
        // trailing newline, so whatever is left in the buffer is the final event.
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
        const events: AgentEvent[] = [];
        let nlIdx = buffer.indexOf('\n');
        while (nlIdx !== -1) {
          events.push(...eventsOf(buffer.slice(0, nlIdx)));
          buffer = buffer.slice(nlIdx + 1);
          nlIdx = buffer.indexOf('\n');
        }
        if (done) {
          if (buffer.trim()) events.push(...eventsOf(buffer));
          buffer = '';
        }
        for (const ev of events) {
          yield ev;
        }
        if (done) break;
      }

      if (timeout.timedOut) {
        yield { type: 'error', message: formatAdapterTimeoutError(`${this.kind} (${model})`, req.timeoutMs) };
        yield { type: 'done', usage, command: 'POST', args: [endpoint, `model=${model}`], exitCode: null };
        return;
      }

      yield {
        type: 'done',
        usage,
        command: 'POST',
        args: [endpoint, `model=${model}`],
        exitCode: 0,
      };
    } catch (err) {
      if (timeout.timedOut) {
        yield { type: 'error', message: formatAdapterTimeoutError(`${this.kind} (${model})`, req.timeoutMs) };
      } else if (!req.signal.aborted) {
        yield { type: 'error', message: err instanceof Error ? err.message : String(err) };
      }
      yield { type: 'done', usage, command: 'POST', args: [endpoint, `model=${model}`], exitCode: null };
    } finally {
      timeout.signal.removeEventListener('abort', onTimeoutAbort);
      timeout.dispose();
      void activeReader?.cancel().catch(() => {});
    }
  }
}
