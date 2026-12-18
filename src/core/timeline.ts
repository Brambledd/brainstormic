import { isAside } from './compaction.js';
import type { Message, VerificationReport } from './types.js';

export interface TimelineView {
  readonly end: number;
  readonly total: number;
  readonly ordered: boolean;
  readonly excludeAside?: boolean;
}

/** First index with seq > cursor, within [0, end). */
export function afterSeq(messages: readonly Message[], end: number, cursor: number): number {
  let lo = 0;
  while (lo < end) {
    const mid = lo + Math.floor((end - lo) / 2);
    if (messages[mid]!.seq <= cursor) lo = mid + 1;
    else end = mid;
  }
  return lo;
}

export interface RoomSnapshot {
  readonly messages: readonly Message[];
  readonly view: TimelineView;
  readonly lastSeq: number;
}

/** Already isolated inputs (workflow, cross-room answers and compaction) never search the room. */
export function fixedSnapshot(messages: readonly Message[]): RoomSnapshot {
  return { messages, view: { end: messages.length, total: messages.length, ordered: false }, lastSeq: messages.at(-1)?.seq ?? 0 };
}

/** Parallel readers pin a prefix. Appends cannot change that prefix, report replacements use copy-on-write. */
export class RoomTimeline {
  private rows: Message[] = [];
  private ordered = true;
  private mainCount = 0;
  private mainLastSeq = 0;
  private readonly currentReports = new Set<number>();

  get messages(): readonly Message[] {
    return this.rows;
  }

  append(message: Message): void {
    const previous = this.rows.at(-1);
    if (!Number.isSafeInteger(message.seq) || (previous && previous.seq >= message.seq)) this.ordered = false;
    if (!isAside(message)) {
      this.mainCount++;
      this.mainLastSeq = message.seq;
    }
    if (message.phase === 'verify:report') {
      const report = message.meta?.verification as VerificationReport | undefined;
      if (report && !report.stale) this.currentReports.add(this.rows.length);
    }
    this.rows.push(message);
  }

  snapshot(protocol = false): RoomSnapshot {
    const end = this.rows.length;
    return {
      messages: this.rows,
      view: { end, total: protocol ? this.mainCount : end, ordered: this.ordered, excludeAside: protocol },
      lastSeq: protocol ? this.mainLastSeq : this.rows.at(-1)?.seq ?? 0,
    };
  }

  interventionsAfter(seq: number): Message[] {
    const start = this.ordered ? afterSeq(this.rows, this.rows.length, seq) : 0;
    const result: Message[] = [];
    for (let i = start; i < this.rows.length; i++) {
      const m = this.rows[i]!;
      if (m.seq > seq && m.role === 'user' && m.phase === 'roundtable:aside') result.push(m);
    }
    return result;
  }

  markStale(reason?: string, beforeGeneration?: number): string[] {
    const ids: string[] = [];
    for (const index of this.currentReports) {
      const msg = this.rows[index]!;
      const report = msg.meta!.verification as VerificationReport;
      if (beforeGeneration !== undefined && (report.directoryChangeGen ?? 0) >= beforeGeneration) continue;
      if (!ids.length) this.rows = this.rows.slice();
      this.rows[index] = { ...msg, meta: { ...msg.meta,
        verification: { ...report, stale: true, ...(reason ? { staleReason: reason } : {}) },
      } };
      this.currentReports.delete(index);
      ids.push(msg.id);
    }
    return ids;
  }
}
