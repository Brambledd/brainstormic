import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { WindowSample } from '../core/types.js';

type Observation = { windowSample?: WindowSample; contextCompacted?: boolean };

// Only this invocation's final request is relevant. Billing totals may span many requests.
export function parseWindowTail(tail: string, started: number, now = Date.now()): Observation {
  const result: Observation = {};
  for (const line of tail.split('\n')) {
    if (!line.includes('"token_count"') && !line.includes('"compacted"') && !line.includes('"context_compacted"')) continue;
    try {
      const row = JSON.parse(line);
      const sampledAt = Date.parse(row.timestamp);
      if (!(sampledAt >= started && sampledAt <= now)) continue;
      if (row.type === 'compacted' || row.payload?.type === 'context_compacted') {
        result.contextCompacted = true;
        delete result.windowSample;
        continue;
      }
      if (row.type !== 'event_msg' || row.payload?.type !== 'token_count') continue;
      const info = row.payload.info;
      if (!info) continue;
      const windowTokens = info.model_context_window;
      const usedTokens = info.last_token_usage?.total_tokens;
      delete result.windowSample;
      if (Number.isSafeInteger(windowTokens) && Number.isSafeInteger(usedTokens) &&
          usedTokens > 0 && usedTokens <= windowTokens) {
        result.windowSample = { windowTokens, usedTokens, sampledAt };
      }
    } catch { /* Incomplete JSONL line. */ }
  }
  return result;
}

// UUIDv7 identifies the creation day. Never crawl unrelated sessions or export log content.
export async function readCodexWindow(home: string, id: string, started: number): Promise<Observation> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return {};
  const date = new Date(parseInt(id.slice(0, 13).replace('-', ''), 16));
  const pad = (n: number) => String(n).padStart(2, '0');
  const localDay = [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('/');
  for (const day of new Set([localDay, date.toISOString().slice(0, 10).replaceAll('-', '/')])) {
    const dir = join(home, 'sessions', day);
    try {
      const file = (await readdir(dir, { withFileTypes: true })).find(f =>
        f.isFile() && f.name.startsWith('rollout-') && f.name.endsWith('-' + id + '.jsonl'));
      if (!file) continue;
      const handle = await open(join(dir, file.name), 'r');
      try {
        const { size } = await handle.stat();
        const length = Math.min(size, 256 * 1024);
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, size - length);
        return parseWindowTail(buffer.toString('utf8', 0, bytesRead), started);
      } finally { await handle.close(); }
    } catch { /* Optional telemetry is unavailable. */ }
  }
  return {};
}
