import { expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { PassLoopTracker } from '../src/core/guards.js';
import type { AgentConfig } from '../src/core/types.js';

function makeAgents(ids: readonly string[]): AgentConfig[] {
  return DEFAULT_CONFIG.agents
    .filter((a) => ids.includes(a.id))
    .map((a) => ({ ...a, enabled: true, aliases: [...a.aliases] }));
}

it('does not falsely circuit-break a coordinator hub-and-spoke pattern (A -> B -> A -> C -> A)', () => {
  const agents = makeAgents(['claude', 'codex', 'gemini']);
  const tracker = new PassLoopTracker(2);

  expect(tracker.evaluatePass(['claude'], 'claude', 'codex', agents).action).toBe('allow');
  expect(tracker.evaluatePass(['claude', 'codex'], 'codex', 'claude', agents).action).toBe('warn');
  expect(tracker.evaluatePass(['claude', 'codex', 'claude'], 'claude', 'gemini', agents).action).toBe('allow');
  const backToHub = tracker.evaluatePass(['claude', 'codex', 'claude', 'gemini'], 'gemini', 'claude', agents);
  expect(backToHub.action).not.toBe('break');
});
