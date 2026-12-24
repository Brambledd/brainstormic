import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { brandEnv, dataDirName } from '../src/core/brand.js';
import { DEFAULT_CONFIG, loadConfig, saveConfig } from '../src/core/config.js';
import { CheckpointManager } from '../src/core/checkpoint.js';
import { isProtectedPath } from '../src/core/git/status.js';
import { getAgyPluginPaths } from '../src/core/hooks.js';
import { loadProjectMemory } from '../src/core/memory.js';
import { SessionStore } from '../src/core/store.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'stormic-upgrade-')); });
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

it('uses new names for a clean installation and accepts old environment keys', () => {
  expect(saveConfig(root, DEFAULT_CONFIG)).toBe(join(root, 'stormic.config.json'));
  expect(dataDirName(root)).toBe('.stormic');
  const env = { BRAINSTORMIC_AGY_CONFIG_DIR: root };
  expect(getAgyPluginPaths(env).pluginName).toBe('stormic-inbox');
  mkdirSync(join(root, 'plugins', 'brainstormic-inbox'), { recursive: true });
  expect(getAgyPluginPaths(env).pluginName).toBe('brainstormic-inbox');
  expect(brandEnv('DSH_DIR', { BRAINSTORMIC_DSH_DIR: 'old' })).toBe('old');
  expect(brandEnv('DSH_DIR', { BRAINSTORMIC_DSH_DIR: 'old', STORMIC_DSH_DIR: 'new' })).toBe('new');
});

it('keeps legacy journals, memory and backup writes in place across an upgrade', () => {
  const dir = join(root, '.brainstormic');
  mkdirSync(join(dir, 'sessions'), { recursive: true });
  mkdirSync(join(root, '.stormic'));
  const meta = { id: 'bs-old', createdAt: 1, updatedAt: 1, cwd: root };
  writeFileSync(join(dir, 'sessions', 'bs-old.jsonl'), JSON.stringify({ type: 'meta', meta }) + '\n');
  writeFileSync(join(dir, 'memory.md'), '旧约定');
  const config = join(root, 'brainstormic.config.json');
  writeFileSync(config, '{"maxAutoHops":9}');
  expect(loadConfig(root).config.maxAutoHops).toBe(9);
  expect(saveConfig(root, DEFAULT_CONFIG)).toBe(config);
  expect(existsSync(join(dir, 'runtime', 'brainstormic.config.json.bak'))).toBe(true);
  expect(new SessionStore(root).loadSession('bs-old')?.meta.id).toBe('bs-old');
  expect(loadProjectMemory(root).content).toBe('旧约定');
  expect(existsSync(join(root, '.stormic', 'sessions'))).toBe(false);
  writeFileSync(join(root, 'stormic.config.json'), '{"maxAutoHops":7}');
  expect(loadConfig(root).config.maxAutoHops).toBe(7);
  expect(loadConfig(root, config).sourcePath).toBe(config);
});

it('excludes both generations of runtime state from Git actions and checkpoints', async () => {
  for (const name of ['stormic', 'brainstormic']) {
    mkdirSync(join(root, '.' + name));
    for (const path of ['.' + name + '/memory.md', name + '.config.json', '.' + name + '-123.tmp']) {
      writeFileSync(join(root, path), 'private');
      expect(isProtectedPath(path)).toBe(true);
    }
  }
  expect((await new CheckpointManager(root).scanWorkspaceAsync()).entries.size).toBe(0);
});
