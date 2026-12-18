import { afterEach, expect, it, vi } from 'vitest';
import { buildClaudeArgs, buildClaudeEnv } from '../src/adapters/claude.js';
import { buildDshPatch, DshRun } from '../src/adapters/dsh.js';
import { createDefaultAdapters, PROVIDER_TEMPLATES } from '../src/adapters/registry.js';
import { sanitizeAgentForClient } from '../src/core/config.js';
import type { AdapterInvokeRequest } from '../src/core/types.js';

const req: AdapterInvokeRequest = {
  agent: { id: 'dsh', name: 'DSH', adapter: 'dsh', enabled: true, role: '', aliases: [],
    model: 'custom', apiBaseUrl: 'https://example.org/v1/', apiKey: 'secret-key' },
  permissionMode: 'read-only', allowEdit: false, signal: new AbortController().signal,
  timeoutMs: 5000, cwd: process.cwd(), prompt: 'test',
};
afterEach(() => vi.unstubAllEnvs());

it('registers DSH as a CLI and constrains tools without publishing secrets', () => {
  expect(createDefaultAdapters().get('dsh')?.capabilities).toEqual({
    supportsNativeResume: true, supportsReadOnly: true, supportsMidTurnInbox: true,
  });
  expect(PROVIDER_TEMPLATES.find(p => p.adapter === 'dsh')?.category).toBe('cli');
  const patch = buildDshPatch(req);
  expect(patch).not.toContain('secret-key');
  const rows = JSON.parse(patch);
  expect(rows).toContainEqual({ id: 'tool-bash', disabled: true });
  expect(rows).toContainEqual({ id: 'tool-pwsh', disabled: true });
  expect(rows).toContainEqual({ id: 'sandbox-policy', config: { mode: 'read-only', workspaceRoot: req.cwd } });
  expect(rows.find((r: any) => r.id === 'llm-pi-ai').config.providers.brainstormic).toMatchObject({
    api: 'openai-completions', baseURL: 'https://example.org/v1', apiKeyEnv: 'BRAINSTORMIC_DSH_KEY',
  });
  expect(buildDshPatch({ ...req, agent: { ...req.agent, apiBaseUrl: undefined } })).toContain('deepseek-official');
});

it('rejects configuration overrides, embedded credentials and missing secret references', () => {
  vi.stubEnv('MISSING_BS_KEY', undefined);
  for (const bad of [{ extraArgs: ['--patch', 'x'] }, { apiBaseUrl: 'https://token@example.org' },
    { model: '' }, { apiKey: '••••••••' }]) {
    expect(() => buildDshPatch({ ...req, agent: { ...req.agent, ...bad } })).toThrow();
  }
  expect(() => buildClaudeEnv({ ...req, agent: { ...req.agent, adapter: 'claude', apiKey: 'env:MISSING_BS_KEY' } })).toThrow();
});

it('keeps the final answer once and sums step usage across a stop continuation', () => {
  const run = new DshRun();
  expect(run.accept({ type: 'session', sessionId: 'session-x' })).toEqual({ type: 'session_init', sessionId: 'session-x' });
  expect(run.accept({ type: 'tool_call', tool: 'read', callId: 'x' })).toMatchObject({ type: 'tool_use', callId: 'x' });
  expect(run.accept({ type: 'tool_result', callId: 'x' })).toEqual({ type: 'tool_end', callId: 'x' });
  for (let i = 0; i < 2; i++) {
    expect(run.accept({ type: 'text', text: 'discarded' })).toBeUndefined();
    run.accept({ type: 'status', phase: 'step_end', usage: { inputTokens: 5, outputTokens: 2 } });
  }
  const text = 'a'.repeat(10000);
  run.accept({ type: 'status', phase: 'turn_end', reason: { kind: 'completed' } });
  run.accept({ type: 'final', text });
  expect(run.finish(0, '', false)).toEqual([{ type: 'text_delta', text },
    { type: 'done', exitCode: 0, usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } }]);
});

it('rejects incomplete or failed streams even when they include final text', () => {
  const run = new DshRun();
  run.accept({ type: 'final', text: 'partial' });
  expect(run.finish(0, '', false)[0]?.type).toBe('error');
  run.accept({ type: 'status', phase: 'turn_end', reason: { kind: 'failed' } });
  expect(run.finish(1, '', false)[0]?.type).toBe('error');
  expect(run.finish(null, '', true).map(e => e.type)).toEqual(['done']);
  run.accept({ type: 'error', message: 'session "session-x" does not exist' });
  expect(run.finish(1, '', false)[0]).toEqual({ type: 'error', message: 'DSH 会话不存在' });
});

it('separates managed Claude providers from local login, other keys, and browser config', () => {
  vi.stubEnv('OTHER_CLI_TOKEN', 'private-other');
  vi.stubEnv('CLAUDE_TEST_KEY', 'selected');
  const agent = { ...req.agent, adapter: 'claude' as const, apiKey: 'env:CLAUDE_TEST_KEY',
    env: { ANTHROPIC_API_KEY: 'private-local' } };
  const env = buildClaudeEnv({ ...req, agent });
  expect(env?.ANTHROPIC_API_KEY).toBeUndefined();
  expect(env?.OTHER_CLI_TOKEN).toBeUndefined();
  expect(env?.CLAUDE_TEST_KEY).toBeUndefined();
  expect(env?.ANTHROPIC_AUTH_TOKEN).toBe('selected');
  expect(env?.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('custom');
  expect(env?.ANTHROPIC_BASE_URL).toBe('https://example.org/v1');
  expect(buildClaudeArgs({ ...req, agent })).not.toContain('selected');
  expect(JSON.stringify(sanitizeAgentForClient(agent))).not.toContain('private-local');
  expect(buildClaudeEnv({ ...req, agent: { ...agent, apiKey: undefined, apiBaseUrl: undefined } })?.ANTHROPIC_API_KEY).toBe('private-local');
  expect(() => buildClaudeEnv({ ...req, agent: { ...agent, apiKey: undefined } })).toThrow();
});
