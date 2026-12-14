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

function normalizeAnthropicBase(raw?: string): string {
  return (raw || 'https://api.anthropic.com').trim().replace(/\/+$/, '');
}

export class AnthropicApiAdapter implements AgentAdapter {
  readonly kind = 'anthropic-api' as const;
  readonly capabilities = {
    supportsReadOnly: true,
    supportsMidTurnInbox: false,
    supportsNativeResume: false,
  } as const;

  async checkAvailable(_command?: string, agent?: Partial<AgentConfig>): Promise<AdapterHealth> {
    const baseUrl = normalizeAnthropicBase(agent?.apiBaseUrl);
    const apiKey = resolveSecretValue(agent?.apiKey);
    if (!apiKey) {
      return { ok: false, error: '未配置 Anthropic API Key（支持填写 env:ANTHROPIC_API_KEY）' };
    }

    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(`${baseUrl}/v1/models`, {
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        signal: controller.signal,
      });
      const latencyMs = Date.now() - started;
      if (res.ok || res.status === 404 || res.status === 405) {
        return {
          ok: true,
          version: agent?.model || 'Anthropic API',
          path: baseUrl,
          latencyMs,
          detail: `连通成功 (${latencyMs}ms)`,
        };
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, path: baseUrl, latencyMs, error: `认证失败 (HTTP ${res.status})，请检查 API Key` };
      }
      return { ok: false, path: baseUrl, latencyMs, error: `端点返回 HTTP ${res.status}` };
    } catch (err) {
      return {
        ok: false,
        path: baseUrl,
        latencyMs: Date.now() - started,
        error: `无法连接 ${baseUrl}：${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
    const baseUrl = normalizeAnthropicBase(req.agent.apiBaseUrl);
    const apiKey = resolveSecretValue(req.agent.apiKey);
    if (!apiKey) {
      yield { type: 'error', message: '未配置 Anthropic API Key' };
      yield { type: 'done', exitCode: 1 };
      return;
    }

    const model = req.agent.model?.trim() || 'claude-sonnet-4-5-20250929';
    const endpoint = baseUrl.endsWith('/v1') ? `${baseUrl}/messages` : `${baseUrl}/v1/messages`;

    let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const timeout = createInactivityTimeout(req.timeoutMs, req.signal, () => {
      void activeReader?.cancel().catch(() => {});
    });
    const onTimeoutAbort = () => {
      void activeReader?.cancel().catch(() => {});
    };
    timeout.signal.addEventListener('abort', onTimeoutAbort, { once: true });

    let inputTokens = 0;
    let outputTokens = 0;

    const effort = req.agent.reasoningEffort;
    const thinkingBudget: Record<string, number> = {
      low: 2048,
      medium: 6000,
      high: 12000,
      xhigh: 18000,
      max: 24000,
    };
    const messages: Array<{ role: 'user' | 'assistant'; content: string }> =
      req.structuredPrompt && req.structuredPrompt.messages.length > 0
        ? req.structuredPrompt.messages.map((m) => ({ role: m.role, content: m.content }))
        : [{ role: 'user', content: req.prompt }];

    const payloadObj: Record<string, unknown> = {
      model,
      max_tokens: effort && thinkingBudget[effort] ? thinkingBudget[effort] + 4096 : 4096,
      stream: true,
      ...(req.structuredPrompt?.system.trim() ? { system: req.structuredPrompt.system } : {}),
      messages,
    };
    if (effort && thinkingBudget[effort]) {
      payloadObj.thinking = { type: 'enabled', budget_tokens: thinkingBudget[effort] };
    }

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(payloadObj),
        signal: timeout.signal,
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        const brief = errBody.replace(/\s+/g, ' ').trim().slice(0, 220);
        yield { type: 'error', message: `Anthropic API HTTP ${res.status}${brief ? `：${brief}` : ''}` };
        yield { type: 'done', command: 'POST', args: [endpoint, `model=${model}`], exitCode: res.status };
        return;
      }

      if (!res.body) {
        yield { type: 'error', message: 'API 响应体为空' };
        yield { type: 'done', exitCode: 1 };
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
        if (!payload) return [];
        try {
          const e = JSON.parse(payload) as Record<string, unknown>;
          timeout.reset();
          if (e.type === 'message_start') {
            const msg = e.message as Record<string, unknown> | undefined;
            const u = msg?.usage as Record<string, unknown> | undefined;
            if (typeof u?.input_tokens === 'number') inputTokens += u.input_tokens;
          } else if (e.type === 'message_delta') {
            const u = e.usage as Record<string, unknown> | undefined;
            if (typeof u?.output_tokens === 'number') outputTokens = u.output_tokens;
          } else if (e.type === 'content_block_delta') {
            const d = e.delta as Record<string, unknown> | undefined;
            if (d?.type === 'thinking_delta' && typeof d.thinking === 'string' && d.thinking) {
              return [{ type: 'thinking_delta', text: d.thinking, channel: 'reasoning' }];
            }
            if (d?.type === 'text_delta' && typeof d.text === 'string' && d.text) {
              return [{ type: 'text_delta', text: d.text }];
            }
          } else if (e.type === 'error') {
            const errObj = e.error as Record<string, unknown> | undefined;
            return [{ type: 'error', message: typeof errObj?.message === 'string' ? errObj.message : 'Anthropic 流错误' }];
          }
        } catch {
          // ignore
        }
        return [];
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

      const usage: TokenUsage | undefined =
        inputTokens > 0 || outputTokens > 0
          ? { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens }
          : undefined;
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
      const usage: TokenUsage | undefined =
        inputTokens > 0 || outputTokens > 0
          ? { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens }
          : undefined;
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
