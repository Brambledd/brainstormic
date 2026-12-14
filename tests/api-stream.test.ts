import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { AnthropicApiAdapter } from '../src/adapters/anthropic-api.js';
import { OpenAiApiAdapter } from '../src/adapters/openai-api.js';
import type { AgentAdapter, AgentConfig, AgentEvent } from '../src/core/types.js';

const servers: http.Server[] = [];

async function fakeApi(respond: (res: http.ServerResponse) => void): Promise<string> {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      respond(res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function collect(adapter: AgentAdapter, agent: Partial<AgentConfig>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of adapter.invoke({
    agent: agent as AgentConfig,
    prompt: 'p',
    cwd: process.cwd(),
    permissionMode: 'read-only',
    allowEdit: false,
    timeoutMs: 5000,
    signal: new AbortController().signal,
  })) {
    events.push(event);
  }
  return events;
}

const textOf = (events: AgentEvent[]) =>
  events
    .filter((e) => e.type === 'text_delta')
    .map((e) => (e as { text: string }).text)
    .join('');

describe('HTTP API adapters: stream framing', () => {
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('openai-api keeps the final frame when the stream ends without a trailing newline', async () => {
    // Some gateways omit the newline after the last `data:` line; that line is often the usage report
    const tail = `data: ${JSON.stringify({
      choices: [{ delta: { content: '尾帧🎉' } }],
      usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
    })}`;
    const base = await fakeApi((res) => {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '前段' } }] })}\n\n`);
      const bytes = Buffer.from(tail, 'utf8');
      const splitAt = bytes.length - 2; // cut inside the 4-byte emoji
      res.write(bytes.subarray(0, splitAt));
      setTimeout(() => {
        res.write(bytes.subarray(splitAt));
        res.end();
      }, 10);
    });

    const events = await collect(new OpenAiApiAdapter(), { apiBaseUrl: `${base}/v1`, apiKey: 'k', model: 'm' });

    expect(textOf(events)).toBe('前段尾帧🎉');
    expect(events.find((e) => e.type === 'done')).toMatchObject({ usage: { totalTokens: 10 }, exitCode: 0 });
  });

  it('anthropic-api keeps the final frame when the stream ends without a trailing newline', async () => {
    const base = await fakeApi((res) => {
      res.write(
        `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '前段' } })}\n\n`,
      );
      res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } })}`);
      res.end();
    });

    const events = await collect(new AnthropicApiAdapter(), { apiBaseUrl: base, apiKey: 'k', model: 'm' });

    expect(textOf(events)).toBe('前段');
    expect(events.find((e) => e.type === 'done')).toMatchObject({ usage: { outputTokens: 5 }, exitCode: 0 });
  });
});
