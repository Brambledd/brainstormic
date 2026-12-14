import type { DecisionLedger } from './types.js';

export interface ExtractLedgerMeta {
  readonly sourceTurnId?: string;
  readonly sourceMessageId?: string;
  readonly sourcePhase?: string;
  readonly topic?: string;
}

type LedgerBucket = 'consensus' | 'disagreements' | 'falsificationConditions' | 'actionItems';

const CONSENSUS_HEADING_RE = /(?:^|[\s\d.、)）*#\-【[])(?:核心)?共识|已验证共识|consensus/i;
const FALSIFICATION_HEADING_RE = /推翻条件|失效条件|证伪|反例边界|falsif/i;
const DISAGREEMENT_HEADING_RE = /保留的分歧|未收敛分歧|分歧|争议|待.*拍板|价值取舍|裁决|disagreement|open\s+questions?/i;
const ACTION_HEADING_RE = /行动项|推荐路径|下一步|最小.*验证|验证步骤|action\s*items?|next\s*steps?/i;
const INLINE_FALSIFY_RE = /(?:推翻条件|失效条件|证伪条件)[：:]\s*([^）)\n]+)/gi;
const ATX_HEADING_RE = /^#{1,6}\s+/;
const NUMBERED_RE = /^\d+[.)、]/;
/** A bold label followed by nothing but a colon or a bracketed aside: a heading, not an item. */
const BARE_BOLD_LABEL_RE = /^(?:\d+[.)、]\s*)?\*\*[^*]+\*\*\s*(?:[（(][^）)\n]*[）)])?\s*[：:]?$/;
const MAX_RAW_EXCERPT_CHARS = 1200;
/** Closing line of a pinned ledger block: the next pin replaces that block, and only that block. */
const LEDGER_BLOCK_END = '[/决策账本]';
const LEDGER_BLOCK_RE = /^\[决策账本[^\r\n]*\]\r?\n(?:[\s\S]*?\r?\n)?\[\/决策账本\]$/m;

function classifyHeading(line: string): LedgerBucket | null {
  const cleaned = line
    .replace(/^#{1,6}\s*/, '')
    .replace(/^\d+[.)、]\s*/, '')
    .replace(/\*\*/g, '')
    .trim();
  if (!cleaned || cleaned.length > 64) return null;

  if (FALSIFICATION_HEADING_RE.test(cleaned) && !DISAGREEMENT_HEADING_RE.test(cleaned)) {
    return 'falsificationConditions';
  }
  if (CONSENSUS_HEADING_RE.test(cleaned)) return 'consensus';
  if (DISAGREEMENT_HEADING_RE.test(cleaned)) return 'disagreements';
  if (ACTION_HEADING_RE.test(cleaned)) return 'actionItems';
  return null;
}

function cleanItemText(raw: string): string {
  return raw
    .replace(/^\s*(?:[-*•+]|\d+[.)、])\s*/, '')
    .replace(/\*\*/g, '')
    .trim();
}

function pushUnique(target: string[], item: string, maxItems = 12): void {
  const normalized = item.trim();
  if (!normalized || target.length >= maxItems) return;
  if (!target.includes(normalized)) {
    target.push(normalized);
  }
}

function excerptOf(text: string): string {
  return text.length > MAX_RAW_EXCERPT_CHARS ? `${text.slice(0, MAX_RAW_EXCERPT_CHARS).trimEnd()}…` : text;
}

/**
 * Extract a structured Decision Ledger (consensus, disagreements, falsification
 * conditions, action items) from a roundtable synthesis or room summary.
 * A heading that maps to no bucket ends the section above it: nothing below it is
 * filed under that section. The unrecognized section is kept verbatim in
 * `rawExcerpt`, as is unstructured prose as a whole (`parseFallback`).
 */
export function extractDecisionLedger(content: string, meta: ExtractLedgerMeta = {}): DecisionLedger {
  const trimmed = content.trim();
  const consensus: string[] = [];
  const disagreements: string[] = [];
  const falsificationConditions: string[] = [];
  const actionItems: string[] = [];

  const buckets: Record<LedgerBucket, string[]> = {
    consensus,
    disagreements,
    falsificationConditions,
    actionItems,
  };

  let currentBucket: LedgerBucket | null = null;
  /** Set once a bold-label heading maps to a bucket: the text uses bold pseudo-headings. */
  let boldHeadings = false;
  let inUnrecognizedSection = false;
  const unclassifiedLines: string[] = [];

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // Collect inline falsification clauses anywhere in the line (e.g. inside a disagreement bullet).
    for (const match of line.matchAll(INLINE_FALSIFY_RE)) {
      if (match[1]) {
        pushUnique(falsificationConditions, match[1].replace(/\*\*/g, '').trim());
      }
    }

    const isAtxHeading = ATX_HEADING_RE.test(line);
    const isHeadingLike =
      isAtxHeading ||
      /^\d+[.)、]\s*\*\*/.test(line) ||
      (/^\*\*[^*]+\*\*/.test(line) && line.length <= 64);

    if (isHeadingLike) {
      const nextBucket = classifyHeading(line);
      if (nextBucket) {
        currentBucket = nextBucket;
        inUnrecognizedSection = false;
        if (!isAtxHeading) boldHeadings = true;
        // Also capture inline text after `：` on a heading line if present (e.g. `**核心共识**：xxx`)
        const colonIdx = line.search(/[：:]/);
        if (colonIdx !== -1) {
          const after = cleanItemText(line.slice(colonIdx + 1));
          if (after && !/^[-—]+$/.test(after)) {
            pushUnique(buckets[currentBucket], after);
          }
        }
        continue;
      }
      // A numbered bold lead that carries text (`1. **补测试**：本周完成`) is often a plain
      // item, so it only counts as a heading once the text has shown bold pseudo-headings.
      const isSectionBoundary = !NUMBERED_RE.test(line) || BARE_BOLD_LABEL_RE.test(line) || boldHeadings;
      if (isSectionBoundary) {
        currentBucket = null;
        inUnrecognizedSection = true;
        unclassifiedLines.push(line);
        continue;
      }
    }

    if (inUnrecognizedSection) unclassifiedLines.push(line);

    // Standalone `**推翻条件**：...` bullet
    if (/^(?:[-*•+]|\d+[.)、])?\s*(?:\*\*)?(?:推翻条件|失效条件|证伪条件)(?:\*\*)?[：:]/i.test(line)) {
      const colonIdx = line.search(/[：:]/);
      const val = colonIdx !== -1 ? cleanItemText(line.slice(colonIdx + 1)) : '';
      if (val) pushUnique(falsificationConditions, val);
      continue;
    }

    if (currentBucket) {
      const item = cleanItemText(line);
      if (item && item !== '无' && item !== '暂无') {
        pushUnique(buckets[currentBucket], item);
      }
    }
  }

  const totalExtracted =
    consensus.length + disagreements.length + falsificationConditions.length + actionItems.length;
  const parseFallback = totalExtracted === 0;
  const unclassified = !parseFallback && unclassifiedLines.length > 0 ? excerptOf(unclassifiedLines.join('\n')) : '';

  return {
    updatedAt: Date.now(),
    ...(meta.sourceTurnId ? { sourceTurnId: meta.sourceTurnId } : {}),
    ...(meta.sourceMessageId ? { sourceMessageId: meta.sourceMessageId } : {}),
    ...(meta.sourcePhase ? { sourcePhase: meta.sourcePhase } : {}),
    ...(meta.topic ? { topic: meta.topic } : {}),
    consensus,
    disagreements,
    falsificationConditions,
    actionItems,
    ...(parseFallback
      ? {
          parseFallback: true,
          rawExcerpt: excerptOf(trimmed),
        }
      : unclassified
        ? { rawExcerpt: unclassified }
        : {}),
  };
}

export function formatLedgerBriefSnippet(ledger: DecisionLedger): string {
  const parts: string[] = [];
  if (ledger.topic) parts.push(`[决策账本 · ${ledger.topic}]`);
  else parts.push('[决策账本]');

  if (ledger.consensus.length > 0) {
    parts.push(`共识：${ledger.consensus.join('；')}`);
  }
  if (ledger.disagreements.length > 0) {
    parts.push(`分歧：${ledger.disagreements.join('；')}`);
  }
  if (ledger.falsificationConditions.length > 0) {
    parts.push(`推翻条件：${ledger.falsificationConditions.join('；')}`);
  }
  if (ledger.actionItems.length > 0) {
    parts.push(`行动项：${ledger.actionItems.join('；')}`);
  }
  if (ledger.parseFallback && ledger.rawExcerpt && parts.length === 1) {
    parts.push(ledger.rawExcerpt);
  }
  // Text quoted from a model must not be able to close the pinned block early.
  return `${parts.join('\n').replace(/^\[\/决策账本\]$/gm, '（/决策账本）')}\n${LEDGER_BLOCK_END}`;
}

/**
 * Put a ledger into the pinned brief so that pinning it again changes nothing and an
 * updated ledger replaces the block the previous one pinned. Text written around that
 * block is left alone.
 */
export function mergeLedgerIntoPinnedBrief(currentBrief: string, ledger: DecisionLedger): string {
  const snippet = formatLedgerBriefSnippet(ledger);
  const current = currentBrief.trim();
  if (!current) return snippet;
  return LEDGER_BLOCK_RE.test(current) ? current.replace(LEDGER_BLOCK_RE, () => snippet) : `${current}\n\n${snippet}`;
}
