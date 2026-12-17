import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { DecisionLedger } from './types.js';

export const MAX_PROJECT_MEMORY_CHARS = 3000;

export interface ProjectMemorySnapshot {
  readonly content: string;
  readonly updatedAt?: number;
  readonly truncated: boolean;
  readonly path: string;
}

const memoryCache = new Map<string, { mtimeMs: number; size: number; snapshot: ProjectMemorySnapshot }>();

export function getProjectMemoryPath(cwd: string): string {
  return resolve(cwd, '.brainstormic', 'memory.md');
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

export function loadProjectMemory(cwd: string, options: { fresh?: boolean } = {}): ProjectMemorySnapshot {
  const filePath = getProjectMemoryPath(cwd);
  if (!existsSync(filePath)) {
    memoryCache.delete(filePath);
    return { content: '', truncated: false, path: filePath };
  }
  try {
    const st = statSync(filePath);
    const cached = memoryCache.get(filePath);
    if (!options.fresh && cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.snapshot;
    }
    const raw = readFileSync(filePath, 'utf-8');
    const clipped = clipMemory(raw);
    const snapshot: ProjectMemorySnapshot = {
      content: clipped.content,
      updatedAt: Math.round(st.mtimeMs),
      truncated: clipped.truncated,
      path: filePath,
    };
    memoryCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, snapshot });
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
  writeFileSync(filePath, payload, 'utf-8');
  memoryCache.delete(filePath);
  return loadProjectMemory(cwd);
}

const SECTION_DECISIONS = '## 架构约束与已拍板决策';
const SECTION_PITFALLS = '## 已踩过的坑与避坑红线';
const SECTION_FALSIFY = '## 长期推翻条件 / 待跟踪事项';

function normalizeBullets(lines: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const key = trimmed.replace(/^-\s*\[[^\]]+\]\s*/, '').replace(/^-\s*/, '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed.startsWith('- ') ? trimmed : `- ${trimmed}`);
  }
  return out;
}

function parseMemorySections(raw: string): {
  header: string;
  decisions: string[];
  pitfalls: string[];
  falsify: string[];
  extraSections: string[];
} {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  let current: 'header' | 'decisions' | 'pitfalls' | 'falsify' | 'extra' = 'header';
  const decisions: string[] = [];
  const pitfalls: string[] = [];
  const falsify: string[] = [];
  const extra: string[] = [];
  let headerLines: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === SECTION_DECISIONS) {
      current = 'decisions';
      continue;
    }
    if (trimmed === SECTION_PITFALLS) {
      current = 'pitfalls';
      continue;
    }
    if (trimmed === SECTION_FALSIFY) {
      current = 'falsify';
      continue;
    }
    if (trimmed.startsWith('## ')) {
      current = 'extra';
      extra.push(line);
      continue;
    }
    if (current === 'header') headerLines.push(line);
    else if (current === 'decisions') decisions.push(line);
    else if (current === 'pitfalls') pitfalls.push(line);
    else if (current === 'falsify') falsify.push(line);
    else extra.push(line);
  }

  const header = headerLines.join('\n').trim() || '# Brainstormic Project Memory';
  return {
    header,
    decisions: normalizeBullets(decisions),
    pitfalls: normalizeBullets(pitfalls),
    falsify: normalizeBullets(falsify),
    extraSections: extra.join('\n').trim() ? [extra.join('\n').trim()] : [],
  };
}

/**
 * Promote a structured DecisionLedger into `<cwd>/.brainstormic/memory.md`
 * with deterministic deduplication and a bounded total budget.
 */
export function mergeLedgerIntoProjectMemory(
  cwd: string,
  ledger: DecisionLedger,
  sourceSessionId: string,
): { readonly snapshot: ProjectMemorySnapshot; readonly addedCount: number } {
  const filePath = getProjectMemoryPath(cwd);
  const existingRaw = existsSync(filePath) ? readFileSync(filePath, 'utf-8') : '';
  const parsed = parseMemorySections(existingRaw);

  const dateStr = new Date().toISOString().slice(0, 10);
  const shortSid = sourceSessionId.length > 10 ? sourceSessionId.slice(-6) : sourceSessionId;
  const tag = `[${dateStr} · #${shortSid}]`;

  const existingDecisionKeys = new Set(
    parsed.decisions.map((l) => l.replace(/^-\s*\[[^\]]+\]\s*/, '').replace(/^-\s*/, '').trim()),
  );
  const existingFalsifyKeys = new Set(
    parsed.falsify.map((l) => l.replace(/^-\s*\[[^\]]+\]\s*/, '').replace(/^-\s*/, '').trim()),
  );

  let addedCount = 0;
  for (const item of [...ledger.consensus, ...ledger.actionItems]) {
    const clean = item.replace(/\s+/g, ' ').trim();
    if (!clean || existingDecisionKeys.has(clean)) continue;
    existingDecisionKeys.add(clean);
    parsed.decisions.push(`- ${tag} ${clean}`);
    addedCount += 1;
  }

  for (const cond of ledger.falsificationConditions) {
    const clean = cond.replace(/\s+/g, ' ').trim();
    if (!clean || existingFalsifyKeys.has(clean)) continue;
    existingFalsifyKeys.add(clean);
    parsed.falsify.push(`- ${tag} ${clean}`);
    addedCount += 1;
  }

  const renderDoc = () => {
    const parts: string[] = [parsed.header];
    if (parsed.decisions.length > 0) parts.push(`${SECTION_DECISIONS}\n${parsed.decisions.join('\n')}`);
    if (parsed.pitfalls.length > 0) parts.push(`${SECTION_PITFALLS}\n${parsed.pitfalls.join('\n')}`);
    if (parsed.falsify.length > 0) parts.push(`${SECTION_FALSIFY}\n${parsed.falsify.join('\n')}`);
    if (parsed.extraSections.length > 0) parts.push(...parsed.extraSections);
    return parts.join('\n\n');
  };

  // Trim oldest entries if over budget so newly promoted decisions are always kept.
  let doc = renderDoc();
  while (doc.length > MAX_PROJECT_MEMORY_CHARS && (parsed.decisions.length > 1 || parsed.falsify.length > 1)) {
    if (parsed.falsify.length >= parsed.decisions.length && parsed.falsify.length > 1) {
      parsed.falsify.shift();
    } else if (parsed.decisions.length > 1) {
      parsed.decisions.shift();
    } else {
      break;
    }
    doc = renderDoc();
  }

  const snapshot = saveProjectMemory(cwd, doc);
  return { snapshot, addedCount };
}
