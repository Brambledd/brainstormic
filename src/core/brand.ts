import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const PRODUCT_NAME = 'Stormic';
export const CONFIG_NAME = 'stormic.config.json';
export const DATA_DIR = '.stormic';
export const LEGACY_DATA_DIR = '.brainstormic';

// Select a whole store, never mix individual journals, checkpoints or attachments.
// An existing legacy store wins even if an empty new directory was created by a tool.
export function dataDirName(root: string): string {
  return existsSync(join(root, LEGACY_DATA_DIR)) ? LEGACY_DATA_DIR : DATA_DIR;
}

export function defaultConfigPath(root: string): string {
  const current = join(root, CONFIG_NAME);
  return [current, join(root, DATA_DIR, 'config.json'), join(root, 'brainstormic.config.json'),
    join(root, LEGACY_DATA_DIR, 'config.json')].find(path => existsSync(path)) ?? current;
}

export function brandEnv(key: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env['STORMIC_' + key]?.trim() || env['BRAINSTORMIC_' + key]?.trim() || undefined;
}

export function isDataPath(path: string): boolean {
  return /^(?:\.stormic|\.brainstormic)(?:\/|$)/i.test(path);
}
