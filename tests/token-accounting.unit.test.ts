import { expect, it } from 'vitest';
import { createAgyParseState, parseAgyNdjsonEvent } from '../src/adapters/agy.js';
import { createCodexParseState, parseCodexNdjsonEvent } from '../src/adapters/codex.js';

it('parses Codex cached_input_tokens separately without double-counting and emits file_change tool events', () => {
  const state = createCodexParseState();

  const started = parseCodexNdjsonEvent(
    {
      type: 'item.started',
      item: {
        id: 'fc-1',
        type: 'file_change',
        changes: [{ path: 'src/core/room.ts' }, { path: 'src/adapters/codex.ts' }],
      },
    },
    state,
  );
  expect(started).toEqual([
    {
      type: 'tool_use',
      callId: 'fc-1',
      toolName: 'file_change',
      summary: 'src/core/room.ts, src/adapters/codex.ts',
    },
  ]);

  const ended = parseCodexNdjsonEvent(
    { type: 'item.completed', item: { id: 'fc-1', type: 'file_change' } },
    state,
  );
  expect(ended).toEqual([{ type: 'tool_end', callId: 'fc-1' }]);

  // Standalone completed file_change without item.started still surfaces a step
  const standalone = parseCodexNdjsonEvent(
    { type: 'item.completed', item: { id: 'fc-2', type: 'file_change', path: 'README.md' } },
    state,
  );
  expect(standalone).toEqual([
    { type: 'tool_use', callId: 'fc-2', toolName: 'file_change', summary: 'README.md' },
    { type: 'tool_end', callId: 'fc-2' },
  ]);

  parseCodexNdjsonEvent(
    {
      type: 'turn.completed',
      usage: {
        input_tokens: 100_000,
        cached_input_tokens: 85_000,
        output_tokens: 1_200,
      },
    },
    state,
  );
  expect(state.usage).toEqual({
    inputTokens: 100_000,
    cachedInputTokens: 85_000,
    outputTokens: 1_200,
    totalTokens: 101_200,
    cumulative: true,
  });
});

it('parses AGY cache_read_tokens separately so inputTokens stays consistent with totalTokens', () => {
  const state = createAgyParseState();
  const events = parseAgyNdjsonEvent(
    {
      event: 'result',
      result: {
        conversation_id: 'agy-conv-1',
        response: '完成检查',
        usage: {
          input_tokens: 18_000,
          cache_read_tokens: 4_500_000,
          output_tokens: 600,
          total_tokens: 18_600,
        },
      },
    },
    state,
  );

  const done = events.find((e) => e.type === 'done');
  expect(done).toBeDefined();
  expect(done?.type === 'done' ? done.usage : undefined).toEqual({
    inputTokens: 18_000,
    cachedInputTokens: 4_500_000,
    outputTokens: 600,
    totalTokens: 18_600,
    cumulative: true,
  });
});
