import { createHash } from 'node:crypto';
import type { Message, SessionCompaction } from './types.js';

/** A canonical stream including quoted text. Offsets count UTF-16 code units. */
function sourceText(m: Message): string {
  const quote = m.meta?.quote as { excerpt?: string; senderName?: string; seq?: number } | undefined;
  const excerpt = typeof quote?.excerpt === 'string'
    ? '> 引用 ' + (quote.senderName ?? '') + (quote.seq ? ' #' + quote.seq : '') + '\n' + quote.excerpt + '\n' : '';
  return '### #' + m.seq + ' ' + m.senderName + (m.phase ? ' [' + m.phase + ']' : '') + '\n' + excerpt + m.content;
}

/** Greedily fill a bounded stream. Roll back every fragment of the first message that cannot finish. */
export function packSources(sources: readonly Message[], batchChars: number, limit = 4) {
  const parts: { firstSeq: number; offset: number; text: string }[] = [];
  let count = 0;
  if (!Number.isSafeInteger(batchChars) || batchChars < 2 || !Number.isInteger(limit) || limit < 1 || limit > 4) return { count, parts };
  for (const source of sources) {
    const original = parts.length;
    const prior = parts.at(-1)?.text;
    const text = (count ? '\n\n' : '') + sourceText(source);
    let offset = 0;
    while (offset < text.length) {
      let part = parts.at(-1);
      if (!part || part.text.length === batchChars ||
          (batchChars - part.text.length === 1 && text.codePointAt(offset)! > 0xffff)) {
        if (parts.length === limit) break;
        part = { firstSeq: source.seq, offset, text: '' };
        parts.push(part);
      }
      let end = Math.min(offset + batchChars - part.text.length, text.length);
      if (end < text.length && text.codePointAt(end - 1)! > 0xffff) end--;
      part.text += text.slice(offset, end);
      offset = end;
    }
    if (offset < text.length) {
      parts.length = original;
      if (prior !== undefined) parts[original - 1]!.text = prior;
      break;
    }
    count++;
  }
  return { count, parts };
}

export function batchLayout(batchChars: number, parts: ReturnType<typeof packSources>['parts']) {
  return { batchChars, batches: parts.map(({ firstSeq, offset, text }) => ({
    firstSeq, offset, length: text.length, digest: createHash('sha256').update(text).digest('hex'),
  })) };
}

/** Reserve space for the final join, instructions and outputs. A zero wave limit means unlimited. */
export function planBatches(sources: readonly Message[], budget: number, previous: string,
  limits: { maxTurns: number; maxTokens: number }, systemBytes: number) {
  const reserve = Math.min(512, Math.floor(budget / 4));
  const available = Math.floor(budget - reserve - previous.length);
  const limit = limits.maxTurns ? Math.min(4, Math.max(1, limits.maxTurns - 1)) : 4;
  // A UTF-8 byte per token is deliberately conservative when no tokenizer is available.
  const tokenBudget = limits.maxTokens || Infinity;
  const fixed = systemBytes + 1024;
  const output = Math.min(1200, Math.floor(budget / 3));
  const finalCost = fixed + Buffer.byteLength(previous) + 3 * output;
  let best: ReturnType<typeof packSources> & { batchChars: number; partLimit: number } | undefined;
  for (let n = 1; n <= limit; n++) {
    const partLimit = Math.min(1000, Math.floor(available / n) - 48);
    if (n > 1 && partLimit < 64) break;
    const overhead = finalCost + (n > 1 ? n * (fixed + 6 * partLimit + 128) : 0);
    const batchChars = Math.min(n === 1 ? available : budget - reserve, Math.floor((tokenBudget - overhead) / (3 * n)));
    const packed = packSources(sources, batchChars, n);
    if (!packed.count || packed.parts.length !== n) continue;
    if (!best || packed.count > best.count) best = { ...packed, batchChars, partLimit };
    if (packed.count === sources.length) break;
  }
  return best;
}

export function isAside(m: Message): boolean {
  return m.phase === 'roundtable:aside' || m.meta?.aside === true;
}

export function isSummary(m: Message): boolean {
  return m.phase === 'session:compaction' || m.phase === '里程碑压缩' || m.meta?.compactionOutput === true;
}

export function exclusionReason(m: Message) {
  const status = m.meta?.status;
  return isSummary(m) ? 'summary' : isAside(m) ? 'aside'
    : status === 'failed' || status === 'canceled' ? status : undefined;
}

/** The manifest describes input delivery, never the semantic quality of the summary. */
export function planCompaction(messages: readonly Message[]) {
  const sources: Message[] = [];
  const exclusions: { seq: number; reason: string }[] = [];
  const hash = createHash('sha256');
  for (const m of messages) {
    const reason = exclusionReason(m);
    if (reason) exclusions.push({ seq: m.seq, reason });
    else sources.push(m);
    hash.update(JSON.stringify([m.seq, m.id, reason, m.role, m.senderId, m.senderName, m.phase, m.content, m.meta?.quote]));
  }
  return { sources, exclusions, digest: hash.digest('hex') };
}

/** Replay disjoint source ranges once. A legacy entry never replaces a verified prefix. */
export function verifiedHistory(messages: readonly Message[], entries: readonly SessionCompaction[]) {
  const history: SessionCompaction[] = [];
  if (!entries.length) return history;
  if (messages.some((m, i) => !Number.isSafeInteger(m.seq) || (i > 0 && messages[i - 1]!.seq >= m.seq))) return history;
  const positions = new Map(messages.map((m, i) => [m.seq, i]));
  let start = 0;
  for (const entry of entries) {
    const proof = entry.coverage;
    // A withdrawn memory can invalidate the previous summary. Recheck the entire
    // prefix from zero before accepting any replacement chain.
    const prev = proof?.restart ? undefined : history.at(-1);
    if (proof?.version !== 2 || proof.previousId !== prev?.id || !entry.summary?.trim()) continue;
    const end = positions.get(entry.upToSeq);
    const commit = positions.get(proof.committedSeq);
    if (end === undefined || (!proof.restart && end < start) || commit === undefined || commit <= end) continue;
    const output = messages[commit]!;
    if (!output.meta?.compactionOutput || output.content.trim() !== entry.summary) continue;
    const plan = planCompaction(messages.slice(proof.restart ? 0 : start, end + 1));
    if (proof.layout) {
      const { batchChars } = proof.layout;
      const packed = packSources(plan.sources, batchChars);
      if (packed.count !== plan.sources.length ||
          JSON.stringify(batchLayout(batchChars, packed.parts)) !== JSON.stringify(proof.layout)) continue;
    }
    if (plan.sources.at(-1)?.seq !== entry.upToSeq || proof.digest !== plan.digest ||
        JSON.stringify(proof.exclusions) !== JSON.stringify(plan.exclusions) ||
        entry.coveredMessageCount !== (prev?.coveredMessageCount ?? 0) + plan.sources.length) continue;
    history.push(entry);
    start = end + 1;
  }
  return history;
}
