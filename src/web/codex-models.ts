import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveCodexHome } from '../adapters/codex-capabilities.js';
import { EFFORT_OPTIONS_BY_ADAPTER } from '../adapters/registry.js';
import type { ReasoningEffort } from '../core/types.js';

export interface CodexModelOptions {
  efforts: readonly ReasoningEffort[];
  fast: boolean;
}

// Only expose visible model IDs and supported controls, never the full CLI cache.
export function readCodexModels(home = resolveCodexHome()): Record<string, CodexModelOptions> {
  const models: Record<string, CodexModelOptions> = Object.create(null);
  const efforts = EFFORT_OPTIONS_BY_ADAPTER.codex;
  models['gpt-6.3-astra'] = { efforts, fast: true };
  try {
    const cache = JSON.parse(readFileSync(join(home, 'models_cache.json'), 'utf8'));
    if (!Array.isArray(cache?.models)) return models;
    for (const m of cache.models) {
      if (m?.visibility !== 'list' || typeof m.slug !== 'string' || !Array.isArray(m.supported_reasoning_levels)) continue;
      const supported = new Set(m.supported_reasoning_levels.map((r: { effort?: string }) => r?.effort));
      models[m.slug] = {
        efforts: efforts.filter(e => e === 'auto' || supported.has(e)),
        fast: (Array.isArray(m.additional_speed_tiers) && m.additional_speed_tiers.includes('fast')) ||
          (Array.isArray(m.service_tiers) && m.service_tiers.some((t: { id?: string }) => t?.id === 'priority' || t?.id === 'fast')),
      };
    }
  } catch {
    // A fresh CLI installation may not have a cache yet.
  }
  return models;
}

export const codexModels = readCodexModels();
