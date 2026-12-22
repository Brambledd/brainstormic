import { describe, expect, it } from 'vitest';
import { buildAgyArgs, createAgyParseState, encodeAgyUserMessage, parseAgyNdjsonEvent } from '../src/adapters/agy.js';
import { buildClaudeArgs, createClaudeParseState, parseClaudeNdjsonEvent } from '../src/adapters/claude.js';
import { buildCodexArgs, createCodexParseState, parseCodexNdjsonEvent } from '../src/adapters/codex.js';
import { buildGeminiArgs, createGeminiParseState, parseGeminiNdjsonEvent } from '../src/adapters/gemini.js';
import { parseOpenAiSseChunk } from '../src/adapters/openai-api.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import type { AdapterInvokeRequest, PermissionMode } from '../src/core/types.js';

describe('CLI NDJSON event parsers', () => {
  it('parses Claude stream-json without duplicating streamed deltas', () => {
    const state = createClaudeParseState();
    expect(parseClaudeNdjsonEvent({ type: 'system', subtype: 'init', session_id: 's1' }, state)).toEqual([
      { type: 'session_init', sessionId: 's1' },
    ]);
    parseClaudeNdjsonEvent({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } }, state);
    expect(
      parseClaudeNdjsonEvent(
        {
          type: 'stream_event',
          event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '先分析边界' } },
        },
        state,
      ),
    ).toEqual([{ type: 'thinking_delta', text: '先分析边界', channel: 'reasoning' }]);

    expect(
      parseClaudeNdjsonEvent(
        { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } } },
        state,
      ),
    ).toEqual([{ type: 'text_delta', text: 'Hi' }]);

    // Assistant summary for already-streamed message id should not duplicate text or thinking, only keep tool_use
    expect(
      parseClaudeNdjsonEvent(
        {
          type: 'assistant',
          message: {
            id: 'm1',
            content: [
              { type: 'thinking', thinking: '先分析边界' },
              { type: 'text', text: 'Hi' },
              { type: 'tool_use', name: 'Read', input: { file_path: 'src/core/room.ts' } },
            ],
          },
        },
        state,
      ),
    ).toEqual([{ type: 'tool_use', toolName: 'Read', summary: 'src/core/room.ts' }]);
  });

  it('parses Codex events and ignores transient Reconnecting chatter', () => {
    const state = createCodexParseState();
    expect(parseCodexNdjsonEvent({ type: 'thread.started', thread_id: 't1' }, state)).toEqual([
      { type: 'session_init', sessionId: 't1' },
    ]);
    expect(parseCodexNdjsonEvent({ type: 'error', message: 'Reconnecting... attempt 1' }, state)).toEqual([]);
    expect(
      parseCodexNdjsonEvent(
        { type: 'item.completed', item: { id: 'r1', type: 'reasoning', summary: [{ text: '权衡并发风险' }] } },
        state,
      ),
    ).toEqual([{ type: 'thinking_delta', text: '权衡并发风险', channel: 'reasoning_summary' }]);
    expect(
      parseCodexNdjsonEvent({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'First' } }, state),
    ).toEqual([{ type: 'text_delta', text: 'First' }]);
    expect(
      parseCodexNdjsonEvent({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: 'Second' } }, state),
    ).toEqual([{ type: 'text_delta', text: '\n\nSecond' }]);
  });

  it('parses Gemini stream-json events', () => {
    const state = createGeminiParseState();
    expect(parseGeminiNdjsonEvent({ type: 'init', session_id: 'g1' }, state)).toEqual([
      { type: 'session_init', sessionId: 'g1' },
    ]);
    expect(parseGeminiNdjsonEvent({ type: 'message', role: 'assistant', content: 'Idea' }, state)).toEqual([
      { type: 'text_delta', text: 'Idea' },
    ]);
    expect(parseGeminiNdjsonEvent({ type: 'result', status: 'success', response: 'Idea' }, state)).toEqual([
      { type: 'done', finalText: undefined },
    ]);
  });

  it('encodes AGY input with event="user" and flags denied_actions as errors', () => {
    const encoded = JSON.parse(encodeAgyUserMessage('hello')) as Record<string, unknown>;
    expect(encoded.event).toBe('user');

    const state = createAgyParseState();
    expect(
      parseAgyNdjsonEvent(
        { event: 'step_update', step_update: { conversation_id: 'c1', step_index: 0, text_delta: 'Hel' } },
        state,
      ),
    ).toEqual([
      { type: 'session_init', sessionId: 'c1' },
      { type: 'text_delta', text: 'Hel' },
    ]);
    expect(
      parseAgyNdjsonEvent(
        { event: 'step_update', step_update: { conversation_id: 'c1', step_index: 0, text_delta: 'lo' } },
        state,
      ),
    ).toEqual([{ type: 'text_delta', text: 'lo' }]);

    const denied = parseAgyNdjsonEvent(
      {
        event: 'result',
        result: { conversation_id: 'c1', status: 'SUCCESS', response: '', denied_actions: [{ action: 'write_file' }] },
      },
      state,
    );
    expect(denied[0]?.type).toBe('error');
    const usageDone = parseAgyNdjsonEvent(
      {
        event: 'result',
        result: {
          conversation_id: 'c1',
          status: 'SUCCESS',
          response: 'ok',
          usage: { input_tokens: 100, cache_read_tokens: 20, output_tokens: 30, thinking_tokens: 10, total_tokens: 150 },
        },
      },
      createAgyParseState(),
    );
    expect(usageDone[1]).toMatchObject({
      type: 'done',
      usage: {
        inputTokens: 100,
        cachedInputTokens: 20,
        outputTokens: 30,
        thinkingTokens: 10,
        totalTokens: 150,
        cumulative: true,
      },
    });
  });
});

describe('3-tier permission CLI arg mapping', () => {
  const makeReq = (permissionMode: PermissionMode): AdapterInvokeRequest => ({
    agent: DEFAULT_CONFIG.agents[0]!,
    prompt: 'hi',
    cwd: process.cwd(),
    permissionMode,
    allowEdit: permissionMode !== 'read-only',
    timeoutMs: 1000,
    signal: new AbortController().signal,
  });

  it('keeps Codex effort and speed independent for new and resumed threads', () => {
    const req = makeReq('read-only');
    const agent = { ...DEFAULT_CONFIG.agents[1]!, model: 'gpt-6.3-astra' };
    const defaults = buildCodexArgs({ ...req, agent }, { isGitRepo: true });
    expect(defaults).not.toContain('-c');
    for (const reasoningEffort of ['max', 'ultra', 'persistent'] as const) {
      const args = buildCodexArgs({
        ...req, agent: { ...agent, reasoningEffort, codexServiceTier: 'fast' }, sessionId: 'thread',
      }, { isGitRepo: true });
      expect(args.slice(args.indexOf('-m'))).toEqual([
        '-m', agent.model, '-c', `model_reasoning_effort="${reasoningEffort}"`,
        '-c', 'service_tier="fast"', 'resume', 'thread', '-',
      ]);
    }
    const standard = buildCodexArgs({ ...req, agent: { ...agent, codexServiceTier: 'default' } }, { isGitRepo: true });
    expect(standard.slice(-3)).toEqual(['-c', 'service_tier="default"', '-']);
  });

  it('maps read-only, edit, and full flags cleanly for all 4 CLIs', () => {
    const claudeRo = buildClaudeArgs(makeReq('read-only'));
    expect(claudeRo).toContain('--allowedTools');
    expect(claudeRo.join(' ')).toContain('Bash(git status*)');
    expect(claudeRo.join(' ')).toContain('Bash(git -C * status*)');
    expect(buildClaudeArgs(makeReq('edit'))).toContain('acceptEdits');
    expect(buildClaudeArgs(makeReq('full'))).toContain('--dangerously-skip-permissions');

    const codexEdit = buildCodexArgs(makeReq('edit'));
    expect(codexEdit).toContain('--sandbox');
    expect(codexEdit).toContain('workspace-write');
    expect(codexEdit).not.toContain('--full-auto');
    expect(buildCodexArgs(makeReq('read-only'))).toContain('read-only');
    expect(buildCodexArgs(makeReq('full'))).toContain('--dangerously-bypass-approvals-and-sandbox');

    expect(buildGeminiArgs(makeReq('read-only'))).toContain('plan');
    expect(buildGeminiArgs(makeReq('edit'))).toContain('auto_edit');
    expect(buildGeminiArgs(makeReq('full'))).toContain('yolo');

    const agyReadOnly = buildAgyArgs(makeReq('read-only'));
    expect(agyReadOnly).toContain('--sandbox');
    expect(agyReadOnly).not.toContain('plan');
    const settingsIdx = agyReadOnly.indexOf('--settings');
    expect(settingsIdx).toBeGreaterThan(-1);
    const agySettings = JSON.parse(agyReadOnly[settingsIdx + 1]!) as { permissions?: { deny?: string[] } };
    expect(agySettings.permissions?.deny).toContain('write_file(*)');
    expect(buildAgyArgs(makeReq('edit'))).toContain('accept-edits');
    expect(buildAgyArgs(makeReq('full'))).toContain('--dangerously-skip-permissions');

    // Verify reasoningEffort CLI flags across Claude, Codex, and AGY
    const claudeHigh = buildClaudeArgs({
      ...makeReq('read-only'),
      agent: { ...DEFAULT_CONFIG.agents[0]!, model: 'claude-opus-4-6', reasoningEffort: 'max' },
    });
    expect(claudeHigh).toContain('--effort');
    expect(claudeHigh).toContain('max');

    const codexXhigh = buildCodexArgs({
      ...makeReq('read-only'),
      agent: { ...DEFAULT_CONFIG.agents[1]!, model: 'gpt-5.3-codex', reasoningEffort: 'xhigh' },
    });
    expect(codexXhigh.join(' ')).toContain('model_reasoning_effort="xhigh"');

    const agyMedium = buildAgyArgs({
      ...makeReq('read-only'),
      agent: { ...DEFAULT_CONFIG.agents[3]!, model: 'gemini-4-neon', reasoningEffort: 'medium' },
    });
    expect(agyMedium).toContain('--effort');
    expect(agyMedium).toContain('medium');
  });

  it('parses OpenAI-compatible SSE reasoning_content, content, and usage', () => {
    const r1 = parseOpenAiSseChunk({
      choices: [{ delta: { reasoning_content: '先想边界条件' } }],
    });
    expect(r1.events).toEqual([{ type: 'thinking_delta', text: '先想边界条件', channel: 'reasoning' }]);

    const r2 = parseOpenAiSseChunk({
      choices: [{ delta: { content: '最终结论' } }],
      usage: { prompt_tokens: 80, completion_tokens: 40, total_tokens: 120, completion_tokens_details: { reasoning_tokens: 15 } },
    });
    expect(r2.events).toEqual([{ type: 'text_delta', text: '最终结论' }]);
    expect(r2.usage).toEqual({ inputTokens: 80, outputTokens: 40, thinkingTokens: 15, totalTokens: 120 });
  });
});
