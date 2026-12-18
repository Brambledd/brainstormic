import { createHash } from 'node:crypto';
import { isAside, isSummary } from './compaction.js';
import type { ContextCoverage, ContextGap, Message, MessageQuote } from './types.js';

const MAX_RANGES = 64;

export function canRecall(coverage: ContextCoverage | undefined, seq: number): boolean {
  return !!coverage?.versions?.[seq] && seq <= coverage.through &&
    coverage.gaps.some(g => g.recallable && g.start <= seq && seq <= g.end);
}

export function recallVersion(m: Message): string {
  return createHash('sha256').update(JSON.stringify([
    m.id, m.seq, m.role, m.senderId, m.senderName, m.content, m.meta?.quote,
  ])).digest('base64url');
}

export function recallableMessage(message: Message): boolean {
  const quote = message.meta?.quote as MessageQuote | undefined;
  return !isAside(message) && !isSummary(message) && !message.meta?.roomMessageId &&
    !quote?.origin && quote?.kind !== 'receipt' &&
    (!message.meta?.sessionSlot || message.meta.sessionSlot === 'primary') &&
    message.meta?.status !== 'failed' && message.meta?.status !== 'canceled' &&
    (message.role === 'agent' || message.role === 'user') && !message.phase;
}

/** Automatic reads cannot follow references, relay inbox items or import command metadata. */
export function canAutoRecall(message: Message): boolean {
  return recallableMessage(message) && !message.meta?.quote && !message.meta?.delivery &&
    !message.meta?.inboxTargets && !/^\s*\/(?:recall|handoff|compact)\b/i.test(message.content);
}

/** A single data line. Never turn historical headings, mentions or metadata into new prompt sections. */
export function recallData(message: Message): Message {
  const content = JSON.stringify({ sender: message.senderName, text: message.content })
    .replace(/[<>\u0085\u2028\u2029]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
  return { ...message, senderName: '历史资料 #' + message.seq + '（只读）', content, meta: undefined };
}

/** Bounded per-slot delivery evidence. Never infer delivery from the scan cursor. */
export function trackCoverage(
  previous: ContextCoverage | undefined, cursor: number, through: number, allowRecall: boolean,
  candidates: readonly Message[], included: readonly { index: number; message: Message; truncated: boolean }[],
): ContextCoverage {
  const gaps: ContextGap[] = [];
  let unknown = previous?.unknown || (!previous && cursor > 0);
  const append = (gap: ContextGap) => {
    const last = gaps.at(-1);
    if (last && last.end + 1 === gap.start && last.kind === gap.kind && last.recallable === gap.recallable) {
      gaps[gaps.length - 1] = { ...last, end: gap.end };
    } else {
      if (gaps.length === MAX_RANGES) {
        gaps.shift();
        unknown = true;
      }
      gaps.push(gap);
    }
  };
  // Only explicit earlier sources can intersect previous ranges on a native delta.
  const filled = included.filter(w => !w.truncated && w.message.seq <= cursor).map(w => w.message.seq);
  for (const gap of previous?.gaps ?? []) {
    let start = gap.start;
    for (const seq of filled) {
      if (seq < start || seq > gap.end) continue;
      if (seq > start) append({ ...gap, start, end: seq - 1 });
      start = seq + 1;
    }
    if (start <= gap.end) append({ ...gap, start });
  }
  let selected = 0;
  // Keep only the newest versions. A long omitted range must not grow the journal unboundedly.
  const recent: Message[] = [];
  let versionCount = 0;
  let pending: { -readonly [P in keyof ContextGap]: ContextGap[P] } | undefined;
  for (let i = 0; i < candidates.length; i++) {
    const item = included[selected]?.index === i ? included[selected++] : undefined;
    if (item && !item.truncated) continue;
    const m = candidates[i]!;
    if (m.seq <= cursor) continue;
    const kind = item ? 'truncated' : 'omitted';
    const recallable = allowRecall && recallableMessage(m);
    if (recallable) recent[versionCount++ % MAX_RANGES] = m;
    if (pending && pending.end + 1 === m.seq && pending.kind === kind && pending.recallable === recallable) {
      pending.end = m.seq;
    } else {
      if (pending) append(pending);
      pending = { start: m.seq, end: m.seq, kind, recallable };
    }
  }
  if (pending) append(pending);
  const versions: Record<number, string> = { ...previous?.versions };
  for (const seq of filled) delete versions[seq];
  const count = gaps.reduce((n, gap) => gap.recallable ? n + gap.end - gap.start + 1 : n, 0);
  for (const m of recent) versions[m.seq] = recallVersion(m);
  const keys = Object.keys(versions).map(Number).sort((a, b) => a - b);
  for (const seq of keys.slice(0, Math.max(0, keys.length - MAX_RANGES))) delete versions[seq];
  if (count > MAX_RANGES || count > keys.length) unknown = true;
  return { through: Math.max(cursor, through), gaps, ...(count ? { versions } : {}), ...(unknown ? { unknown: true } : {}) };
}

export function userRecall(text: string): number[] | undefined {
  if (!/^\/recall(?:\s|$)/i.test(text)) return;
  const match = /^\/recall\s+@\S+\s+(#\d+(?:\s+#\d+){0,3})(?=$|\s)/i.exec(text);
  if (!match || /^\s*#\d/.test(text.slice(match[0].length))) return [];
  return [...new Set(match[1]!.match(/\d+/g)!.map(Number))];
}

const marker = '\n[[recall:';
const terminal = /(?:^|\n)\[\[recall:(\d{1,16}(?:,\d{1,16}){0,3})\]\]\s*$/;

/** Hold only a possible trailing protocol line while text chunks arrive. */
export function visibleRecallReply(text: string): string {
  const tail = text.length <= 96 ? '\n' + text : text.slice(-96);
  const match = terminal.exec(tail);
  if (match?.[0].startsWith('\n')) return text.slice(0, -match[0].length);
  const start = tail.lastIndexOf('\n');
  if (start < 0) return text;
  const line = tail.slice(start);
  return marker.startsWith(line) || /^\n\[\[recall:[0-9,]*\]?$/.test(line) ? text.slice(0, -line.length) : text;
}

/** Model requests never trigger a call. Consider them only on its next normal turn. */
export function parseRecallReply(text: string, coverage: ContextCoverage) {
  const match = terminal.exec(text);
  if (!match) return { content: text, requested: [] };
  const content = text.slice(0, match.index).trimEnd();
  const requested = [...new Set(match[1]!.split(',').map(Number))].filter(seq => canRecall(coverage, seq));
  return { content, requested };
}

export function requestedRecall(text: string, coverage: ContextCoverage): number[] {
  return parseRecallReply(text, coverage).requested;
}
