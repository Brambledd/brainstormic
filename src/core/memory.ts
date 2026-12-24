import { dataDirName } from './brand.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { DecisionLedger } from './types.js';

export const MAX_PROJECT_MEMORY_CHARS = 3000;

export interface ProjectMemorySnapshot {
  readonly content: string;
  readonly updatedAt?: number;
  readonly revision?: string;
  readonly truncated: boolean;
  readonly path: string;
}

const memoryCache = new Map<string, { mtimeMs: number; size: number; snapshot: ProjectMemorySnapshot }>();

export function getProjectMemoryPath(cwd: string): string {
  return resolve(cwd, dataDirName(cwd), 'memory.md');
}

function clipMemory(raw: string): { readonly content: string; readonly truncated: boolean } {
  const normalized = raw.replace(/\r\n/g, '\n').trim();
  if (!normalized) return { content: '', truncated: false };
  if (normalized.length <= MAX_PROJECT_MEMORY_CHARS) {
    return { content: normalized, truncated: false };
  }
  return {
    content: `${normalized.slice(0, MAX_PROJECT_MEMORY_CHARS - 20).trimEnd()}\n...[已按预算截断]`,
    truncated: true,
  };
}

export function loadProjectMemory(cwd: string, options: { fresh?: boolean; full?: boolean } = {}): ProjectMemorySnapshot {
  const filePath = getProjectMemoryPath(cwd);
  if (!existsSync(filePath)) {
    memoryCache.delete(filePath);
    return { content: '', truncated: false, path: filePath };
  }
  try {
    const st = statSync(filePath);
    const cached = memoryCache.get(filePath);
    if (!options.full && !options.fresh && cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.snapshot;
    }
    const raw = readFileSync(filePath, 'utf-8');
    const clipped = options.full ? { content: raw, truncated: false } : clipMemory(raw);
    const snapshot: ProjectMemorySnapshot = {
      content: clipped.content,
      revision: createHash('sha256').update(raw).digest('hex'),
      updatedAt: Math.round(st.mtimeMs),
      truncated: clipped.truncated,
      path: filePath,
    };
    if (!options.full) memoryCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, snapshot });
    return snapshot;
  } catch (err) {
    if (options.fresh) throw err;
    return { content: '', truncated: false, path: filePath };
  }
}

export function saveProjectMemory(cwd: string, rawContent: string): ProjectMemorySnapshot {
  const filePath = getProjectMemoryPath(cwd);
  mkdirSync(dirname(filePath), { recursive: true });
  const normalized = rawContent.replace(/\r\n/g, '\n').trim();
  const payload = normalized ? `${normalized}\n` : '';
  const temp = filePath + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, payload, { flag: 'wx', mode: 0o600 });
    renameSync(temp, filePath);
  } finally {
    rmSync(temp, { force: true });
  }
  memoryCache.delete(filePath);
  return loadProjectMemory(cwd);
}

/** Compatibility export for explicit Markdown callers. Rooms use structured candidates. */
export function mergeLedgerIntoProjectMemory(cwd: string, ledger: DecisionLedger, sourceSessionId: string) {
  const original = loadProjectMemory(cwd, { fresh: true, full: true });
  const seen = new Set(original.content.split('\n').map(line => line.replace(/^-\s*(?:\[[^\]]+\]\s*)?/, '').trim()));
  const additions: string[] = [];
  let addedCount = 0;
  for (const [heading, values] of [
    ['架构约束与已拍板决策', ledger.consensus],
    ['长期推翻条件 / 待跟踪事项', ledger.falsificationConditions],
  ] as const) {
    const lines: string[] = [];
    for (const value of values) {
      const item = value.replace(/\s+/g, ' ').trim();
      if (!item || seen.has(item)) continue;
      seen.add(item);
      lines.push('- [#' + sourceSessionId.slice(-6) + '] ' + item);
      addedCount++;
    }
    if (lines.length) additions.push('## ' + heading + '\n' + lines.join('\n'));
  }
  const snapshot = addedCount ? saveProjectMemory(cwd, [original.content, ...additions].join('\n\n')) : loadProjectMemory(cwd);
  return { addedCount, snapshot };
}
