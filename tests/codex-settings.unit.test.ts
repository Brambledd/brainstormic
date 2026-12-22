import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { BrainstormRoom } from '../src/core/room.js';
import type { AdapterInvokeRequest, AgentAdapter } from '../src/core/types.js';
import { readCodexModels } from '../src/web/codex-models.js';

describe('Codex settings', () => {
  it('offers only visible Codex capabilities and falls back when the cache is unavailable', () => {
    const home = mkdtempSync(join(tmpdir(), 'brainstormic-models-'));
    try {
      expect(readCodexModels(home)['gpt-6.3-astra']?.efforts).toContain('max');
      writeFileSync(join(home, 'models_cache.json'), JSON.stringify({ models: [
        { slug: 'hidden', visibility: 'hide', supported_reasoning_levels: [] },
        { slug: 'limited', visibility: 'list', supported_reasoning_levels: [{ effort: 'high' }, { effort: 'pro' }] },
        { slug: 'speedy', visibility: 'list', supported_reasoning_levels: [{ effort: 'max' }], service_tiers: [{ id: 'priority' }] },
      ] }));
      const models = readCodexModels(home);
      expect(models.hidden).toBeUndefined();
      expect(models.limited).toEqual({ efforts: ['auto', 'high'], fast: false });
      expect(models.speedy).toEqual({ efforts: ['auto', 'max'], fast: true });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('replays room history on Codex speed changes but resumes for effort changes', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'brainstormic-codex-speed-'));
    const agent = { ...DEFAULT_CONFIG.agents[1]!, enabled: true, model: 'gpt-6.3-astra' };
    const calls: AdapterInvokeRequest[] = [];
    const adapter: AgentAdapter = {
      kind: 'codex',
      async checkAvailable() { return { ok: true }; },
      async *invoke(req) {
        calls.push(req);
        yield { type: 'session_init', sessionId: req.sessionId ?? 'thread-' + calls.length };
        if (calls.length === 1) agent.codexServiceTier = 'fast';
        yield { type: 'done', finalText: 'OK' };
      },
    };
    const room = new BrainstormRoom({
      cwd, config: { ...DEFAULT_CONFIG, agents: [agent] }, adapters: new Map([['codex', adapter]]),
    });
    try {
      await room.dispatchUserMessage('@codex remember-orchid');
      await room.dispatchUserMessage('@codex fast');
      agent.reasoningEffort = 'max';
      await room.dispatchUserMessage('@codex deeper');
      agent.codexServiceTier = 'default';
      await room.dispatchUserMessage('@codex standard');
      expect(calls.map(c => c.sessionId)).toEqual([undefined, undefined, 'thread-2', undefined]);
      expect(calls.map(c => c.agent.codexServiceTier)).toEqual([undefined, 'fast', 'fast', 'default']);
      expect(calls[1]!.prompt).toContain('remember-orchid');
      expect(calls[3]!.prompt).toContain('remember-orchid');
    } finally {
      await room.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
