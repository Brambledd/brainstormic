import { PRODUCT_NAME, dataDirName } from './brand.js';
import { open, lstat, realpath, readdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { memoryLog, readMemories } from './memory-store.js';
import { randomUUID } from 'node:crypto';
import { verifiedHistory } from './compaction.js';
import { goalAttention, normalizeLoadedGoalSnapshot } from './goal-store.js';
import type { SessionGoalSnapshot } from './goal-types.js';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import type {
  AgentRuntimeState,
  DecisionLedger,
  Message,
  ModelTokenBreakdown,
  SessionBranchRefSummary,
  SessionCompaction,
  SessionMeta,
  SessionRecord,
  SessionSummary,
  TokenUsage,
  TurnRecord,
  TurnStatus,
} from './types.js';
import { messageBranchRefs, isEligibleBranchDeltaMessage } from './lineage.js';

const GREETING_ONLY_RE = /^(?:你好|您好|hi|hello|hey|在吗|测试|test|ping|ok|好的)[!！。.?？\s]*$/i;
// A leading `@handle` in any script (handles are not restricted to ASCII) — not an email's `@`.
const LEADING_HANDLE_RE = /(?:^|\s)@[^\s,.:;!?()[\]{}<>，。！？、：；（）【】《》「」『』〈〉]+/gu;

/**
 * Derive a concise, human-readable conversation title from user input
 * (inspired by Clowder AI's deriveAutoThreadTitle & DSH session titling):
 * - Strips bracket tags (`[圆桌脑暴议题]`, `[发起投票]`), leading `@handles`,
 *   fenced code blocks, and excess whitespace.
 * - Extracts the first meaningful clause (up to 28 chars).
 */
export function deriveSessionTitle(raw: string, maxChars = 28): string | null {
  if (!raw) return null;
  let cleaned = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\[(?:圆桌脑暴议题|发起投票)\]\s*/u, '')
    .replace(LEADING_HANDLE_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return null;

  // Prefer the first line / primary sentence if it's already descriptive
  const firstClause = cleaned.split(/[\n。！？!?]/u).map((s) => s.trim()).find(Boolean) ?? cleaned;
  cleaned = firstClause.length >= 6 ? firstClause : cleaned;

  if (cleaned.length > maxChars) {
    return `${cleaned.slice(0, maxChars).trimEnd()}…`;
  }
  return cleaned;
}

export function isLowSignalGreeting(text: string): boolean {
  const cleaned = text.replace(LEADING_HANDLE_RE, ' ').trim();
  return !cleaned || GREETING_ONLY_RE.test(cleaned);
}

/**
 * Derive a display title for an existing message timeline when no manual title exists:
 * prefers the first substantive user message (skipping bare greetings like "你好"),
 * falling back to the first user message, then "新讨论室".
 */
export function deriveTitleFromMessages(messages: readonly Message[], pinnedBrief?: string): string {
  const userMsgs = messages.filter((m) => m.role === 'user');
  const substantive = userMsgs.find((m) => !isLowSignalGreeting(m.content));
  const candidate = substantive ?? userMsgs[0];
  if (candidate) {
    const derived = deriveSessionTitle(candidate.content);
    if (derived) return derived;
  }
  if (pinnedBrief?.trim()) {
    const fromBrief = deriveSessionTitle(pinnedBrief);
    if (fromBrief) return fromBrief;
  }
  return '新讨论室';
}

export function derivePreviewFromMessages(messages: readonly Message[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role === 'system') continue;
    const flat = m.content.replace(/```[\s\S]*?```/g, '[代码]').replace(/\s+/g, ' ').trim();
    if (!flat) continue;
    const prefix = m.role === 'user' ? 'You: ' : `${m.senderName}: `;
    const line = `${prefix}${flat}`;
    return line.length > 56 ? `${line.slice(0, 56).trimEnd()}…` : line;
  }
  return '尚无对话内容';
}

type JournalEntry =
  | { readonly type: 'meta'; readonly meta: SessionMeta }
  | { readonly type: 'message'; readonly message: Message; readonly commit?: SessionCompaction }
  | { readonly type: 'agent_state'; readonly agentId: string; readonly state: AgentRuntimeState; readonly pendingReset?: string }
  | { readonly type: 'turn'; readonly turn: TurnRecord }
  | { readonly type: 'ledger'; readonly ledger: DecisionLedger | null }
  | { readonly type: 'compaction'; readonly compaction: SessionCompaction }
  | { readonly type: 'compaction_v2'; readonly compaction: SessionCompaction }
  | { readonly type: 'verify_stale'; readonly messageIds: readonly string[]; readonly reason?: string }
  | { readonly type: 'goal_state'; readonly goal: SessionGoalSnapshot };

/**
 * Session ids double as file names, so only plain identifiers are accepted: anything
 * with path separators or `..` could reach (or delete) journals outside `sessions/`.
 */
function isSafeSessionId(sessionId: string): boolean {
  return /^(?!\.\.?$)[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(sessionId) && !sessionId.includes('..');
}

const SESSION_INDEX_VERSION = 4;
const SESSION_INDEX_FILE = '.session-index.json';
const TAIL_ANCHOR_BYTES = 64;

interface SessionIndexEntry {
  size: number;
  mtimeMs: number;
  ino?: number;
  offset: number;
  tailAnchor?: string;
  meta: SessionMeta | null;
  messageCount: number;
  lastMessageTimestamp?: number;
  participants: string[];
  goalAttention?: SessionSummary['goalAttention'];
  branchRefs: SessionBranchRefSummary[];
  seenFirstUser: boolean;
  firstUserTitle: string | null;
  hasSubstantiveUser: boolean;
  substantiveUserTitle: string | null;
  lastPreview: string | null;
}

interface PersistedSessionIndex {
  readonly version: number;
  readonly entries: Record<string, SessionIndexEntry>;
}

export interface SessionIndexStats {
  readonly cacheHits: number;
  readonly incrementalReads: number;
  readonly fullReads: number;
}

export class SessionStore {
  private readonly dir: string;
  private readonly indexPath: string;
  private readonly index = new Map<string, SessionIndexEntry>();
  private readonly dirty = new Set<string>();
  private scannedAt = -Infinity;
  private indexLoaded = false;
  private stats = { cacheHits: 0, incrementalReads: 0, fullReads: 0 };

  constructor(baseDir: string) {
    this.dir = resolve(baseDir, dataDirName(baseDir), 'sessions');
    this.indexPath = join(this.dir, SESSION_INDEX_FILE);
  }

  getIndexStats(): SessionIndexStats {
    return { ...this.stats };
  }

  private ensureDir(): void {
    if (!existsSync(this.dir)) {
      mkdirSync(this.dir, { recursive: true });
    }
  }

  private ensureIndexLoaded(): void {
    if (this.indexLoaded) return;
    this.indexLoaded = true;
    if (!existsSync(this.indexPath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.indexPath, 'utf-8')) as Partial<PersistedSessionIndex>;
      if (raw.version !== SESSION_INDEX_VERSION || !raw.entries || typeof raw.entries !== 'object') return;
      for (const [id, entry] of Object.entries(raw.entries)) {
        if (!isSafeSessionId(id) || !entry || typeof entry !== 'object') continue;
        if (typeof entry.size !== 'number' || typeof entry.mtimeMs !== 'number' || typeof entry.offset !== 'number') {
          continue;
        }
        this.index.set(id, {
          ...entry,
          participants: Array.isArray(entry.participants) ? [...entry.participants] : [],
          branchRefs: Array.isArray(entry.branchRefs) ? [...entry.branchRefs] : [],
        });
      }
    } catch {
      // Rebuild transparently if index file is missing or corrupt
    }
  }

  private saveIndex(): void {
    try {
      this.ensureDir();
      const entries: Record<string, SessionIndexEntry> = {};
      for (const [id, entry] of this.index.entries()) {
        entries[id] = entry;
      }
      const payload: PersistedSessionIndex = {
        version: SESSION_INDEX_VERSION,
        entries,
      };
      writeFileSync(this.indexPath, JSON.stringify(payload), 'utf-8');
    } catch {
      // Non-fatal on read-only workspaces
    }
  }

  private applyJournalLine(entry: SessionIndexEntry, line: string): boolean {
    if (!line) return true;
    let parsed: JournalEntry;
    try {
      parsed = JSON.parse(line) as JournalEntry;
    } catch {
      return false;
    }
    if (parsed.type === 'goal_state') {
      const goal = parsed.goal?.activeGoal;
      // A running snapshot without a live room will be paused on reload.
      entry.goalAttention = goalAttention(goal?.status === 'running' ? { ...goal, status: 'paused', pauseKind: 'manual' } : goal);
    } else if (parsed.type === 'meta') {
      entry.meta = parsed.meta;
    } else if (parsed.type === 'message') {
      const m = parsed.message;
      entry.messageCount += 1;
      entry.lastMessageTimestamp = m.timestamp;
      if (m.role === 'agent' && !entry.participants.includes(m.senderId)) {
        entry.participants.push(m.senderId);
      }
      if (m.role === 'user') {
        if (!entry.seenFirstUser) {
          entry.seenFirstUser = true;
          entry.firstUserTitle = deriveSessionTitle(m.content);
        }
        if (!entry.hasSubstantiveUser && !isLowSignalGreeting(m.content)) {
          entry.hasSubstantiveUser = true;
          entry.substantiveUserTitle = deriveSessionTitle(m.content);
        }
      }
      if (m.role !== 'system') {
        const flat = m.content.replace(/```[\s\S]*?```/g, '[代码]').replace(/\s+/g, ' ').trim();
        if (flat) {
          const prefix = m.role === 'user' ? 'You: ' : `${m.senderName}: `;
          const previewLine = `${prefix}${flat}`;
          entry.lastPreview = previewLine.length > 56 ? `${previewLine.slice(0, 56).trimEnd()}…` : previewLine;
        }
      }
      for (const rawRef of messageBranchRefs(m.meta)) {
        const ownerId = entry.meta?.id;
        if (!ownerId || rawRef.targetSessionId === ownerId) {
          if (!entry.branchRefs.some((r) => r.messageId === m.id && r.sourceSessionId === rawRef.sourceSessionId)) {
            const promptFlat = m.content.replace(/\s+/g, ' ').trim();
            entry.branchRefs.push({
              messageId: m.id,
              seq: m.seq,
              targetSessionId: rawRef.targetSessionId,
              sourceSessionId: rawRef.sourceSessionId,
              sourceTitle: rawRef.sourceTitle,
              lcaSeq: rawRef.lcaSeq,
              fromSeq: rawRef.fromSeq,
              toSeq: rawRef.toSeq,
              messageCount: rawRef.messageCount,
              promptPreview: promptFlat.length > 80 ? `${promptFlat.slice(0, 80).trimEnd()}…` : promptFlat,
              timestamp: m.timestamp,
            });
          }
        }
      }
    }
    return true;
  }

  private readRange(filePath: string, offset: number, length: number): Buffer {
    const buf = Buffer.allocUnsafe(length);
    const fd = openSync(filePath, 'r');
    try {
      let totalRead = 0;
      while (totalRead < length) {
        const n = readSync(fd, buf, totalRead, length - totalRead, offset + totalRead);
        if (n <= 0) break;
        totalRead += n;
      }
      return totalRead === length ? buf : buf.subarray(0, totalRead);
    } finally {
      closeSync(fd);
    }
  }

  private consumeJournalChunk(entry: SessionIndexEntry, delta: Buffer): number {
    let lineStart = 0;
    let consumed = 0;
    for (let i = 0; i < delta.length; i += 1) {
      if (delta[i] === 0x0a) {
        const line = delta.subarray(lineStart, i).toString('utf-8').trim();
        this.applyJournalLine(entry, line);
        lineStart = i + 1;
        consumed = lineStart;
      }
    }
    if (lineStart < delta.length) {
      const tail = delta.subarray(lineStart).toString('utf-8').trim();
      if (!tail) {
        consumed = delta.length;
      } else if (this.applyJournalLine(entry, tail)) {
        consumed = delta.length;
      }
    }
    return consumed;
  }

  private indexSessionFile(id: string, filePath: string, size: number, mtimeMs: number, ino: number): {
    readonly entry: SessionIndexEntry;
    readonly changed: boolean;
  } {
    const prev = this.index.get(id);
    const sameInode = prev?.ino === undefined || ino === 0 || prev.ino === ino;
    if (prev && sameInode && prev.size === size && prev.mtimeMs === mtimeMs) {
      this.stats.cacheHits += 1;
      return { entry: prev, changed: false };
    }

    const canTryIncremental = Boolean(
      prev &&
        sameInode &&
        prev.offset > 0 &&
        prev.tailAnchor !== undefined &&
        size > prev.size &&
        size > prev.offset,
    );

    if (canTryIncremental && prev) {
      const anchorStart = Math.max(0, prev.offset - TAIL_ANCHOR_BYTES);
      const anchorLen = prev.offset - anchorStart;
      const chunk = this.readRange(filePath, anchorStart, size - anchorStart);
      if (chunk.length >= anchorLen && chunk.subarray(0, anchorLen).toString('base64') === prev.tailAnchor) {
        this.stats.incrementalReads += 1;
        const entry: SessionIndexEntry = {
          ...prev,
          participants: [...prev.participants],
          branchRefs: [...prev.branchRefs],
        };
        const consumed = this.consumeJournalChunk(entry, chunk.subarray(anchorLen));
        const totalChunkConsumed = anchorLen + consumed;
        entry.offset = prev.offset + consumed;
        entry.tailAnchor = chunk
          .subarray(Math.max(0, totalChunkConsumed - TAIL_ANCHOR_BYTES), totalChunkConsumed)
          .toString('base64');
        entry.size = size;
        entry.mtimeMs = mtimeMs;
        entry.ino = ino;
        this.index.set(id, entry);
        return { entry, changed: true };
      }
    }

    this.stats.fullReads += 1;
    const entry: SessionIndexEntry = {
      size: 0,
      mtimeMs: 0,
      ino,
      offset: 0,
      meta: null,
      messageCount: 0,
      participants: [],
      branchRefs: [],
      seenFirstUser: false,
      firstUserTitle: null,
      hasSubstantiveUser: false,
      substantiveUserTitle: null,
      lastPreview: null,
    };

    if (size > 0) {
      const chunk = this.readRange(filePath, 0, size);
      const consumed = this.consumeJournalChunk(entry, chunk);
      entry.offset = consumed;
      entry.tailAnchor = chunk
        .subarray(Math.max(0, consumed - TAIL_ANCHOR_BYTES), consumed)
        .toString('base64');
    }

    entry.size = size;
    entry.mtimeMs = mtimeMs;
    entry.ino = ino;
    this.index.set(id, entry);
    return { entry, changed: true };
  }

  private entryToSummary(entry: SessionIndexEntry): SessionSummary | null {
    if (!entry.meta) return null;
    const candidateTitle = entry.hasSubstantiveUser ? entry.substantiveUserTitle : entry.firstUserTitle;
    const displayTitle =
      entry.meta.title?.trim() ||
      candidateTitle ||
      (entry.meta.pinnedBrief?.trim() ? deriveSessionTitle(entry.meta.pinnedBrief) : null) ||
      '新讨论室';
    const ownedBranchRefs = entry.branchRefs.filter((r) => r.targetSessionId === entry.meta!.id);
    return {
      ...entry.meta,
      updatedAt: Math.max(entry.lastMessageTimestamp ?? 0, entry.meta.updatedAt),
      displayTitle,
      preview: entry.lastPreview ?? '尚无对话内容',
      messageCount: entry.messageCount,
      participants: [...entry.participants],
      ...(entry.goalAttention ? { goalAttention: entry.goalAttention } : {}),
      ...(ownedBranchRefs.length > 0 ? { branchRefs: ownedBranchRefs } : {}),
    };
  }

  getSessionPath(sessionId: string): string {
    return join(this.dir, `${sessionId}.jsonl`);
  }

  createSession(meta: SessionMeta): void {
    if (!isSafeSessionId(meta.id)) throw new Error('无效的会话编号');
    this.ensureDir();
    this.ensureIndexLoaded();
    this.index.delete(meta.id);
    this.dirty.add(meta.id);
    const entry: JournalEntry = { type: 'meta', meta };
    writeFileSync(this.getSessionPath(meta.id), `${JSON.stringify(entry)}\n`, 'utf-8');
  }

  private append(id: string, entry: JournalEntry): void {
    if (!isSafeSessionId(id)) throw new Error('无效的会话编号');
    this.ensureDir();
    const path = this.getSessionPath(id);
    // Separate a crashed writer's incomplete tail without discarding forensic data.
    const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
    const separator = size && this.readRange(path, size - 1, 1)[0] !== 10 ? '\n' : '';
    appendFileSync(path, separator + JSON.stringify(entry) + '\n', 'utf-8');
    this.dirty.add(id);
  }

  appendMeta(meta: SessionMeta): void {
    this.append(meta.id, { type: 'meta', meta });
  }

  appendMessage(id: string, message: Message): void {
    this.append(id, { type: 'message', message });
  }

  saveAgentState(id: string, agentId: string, state: AgentRuntimeState): void {
    this.append(id, { type: 'agent_state', agentId, state });
  }

  appendTurn(id: string, turn: TurnRecord): void {
    this.append(id, { type: 'turn', turn });
  }

  appendLedger(id: string, ledger: DecisionLedger | null): void {
    this.append(id, { type: 'ledger', ledger });
  }

  appendVerifyStale(id: string, messageIds: readonly string[], reason?: string): void {
    if (messageIds.length === 0) return;
    this.append(id, { type: 'verify_stale', messageIds, ...(reason ? { reason } : {}) });
  }

  appendGoalState(id: string, goal: SessionGoalSnapshot): void {
    this.append(id, { type: 'goal_state', goal });
  }

  appendCompaction(id: string, compaction: SessionCompaction, output?: Message, resetIds?: Iterable<string>): void {
    if (output) {
      // Older readers honor the tombstones. Current readers apply the reset only on the commit line.
      for (const agentId of resetIds ?? []) {
        this.append(id, { type: 'agent_state', agentId, state: { lastSeenSeq: 0 }, pendingReset: compaction.id });
      }
      this.append(id, { type: 'message', message: output, commit: compaction });
      return;
    }
    this.append(id, { type: compaction.coverage ? 'compaction_v2' : 'compaction', compaction });
  }

  version(id: string): string | undefined {
    if (!isSafeSessionId(id)) return;
    const st = statSync(this.getSessionPath(id), { bigint: true, throwIfNoEntry: false });
    if (st?.isFile()) return [st.ino, st.size, st.mtimeNs, st.ctimeNs].join('/');
  }

  loadSession(sessionId: string): SessionRecord | null {
    if (!isSafeSessionId(sessionId)) return null;
    const filePath = this.getSessionPath(sessionId);
    if (!existsSync(filePath)) return null;

    const lines = readFileSync(filePath, 'utf-8').split(/\r?\n/);
    let meta: SessionMeta | null = null;
    const messages: Message[] = [];
    const agentStates: Record<string, AgentRuntimeState> = {};
    // First appearance fixes a turn's position; the last entry for it carries its final state.
    const turns: TurnRecord[] = [];
    const turnIndex = new Map<string, number>();
    let decisionLedger: DecisionLedger | undefined;
    let goalSnapshot: SessionGoalSnapshot | undefined;
    const entries: SessionCompaction[] = [];

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed) as JournalEntry;
        if (entry.type === 'meta') {
          meta = entry.meta;
        } else if (entry.type === 'message') {
          messages.push(entry.message);
          if (entry.commit) {
            entries.push(entry.commit);
            for (const key of Object.keys(agentStates)) delete agentStates[key];
          }
        } else if (entry.type === 'agent_state' && !entry.pendingReset) {
          agentStates[entry.agentId] = entry.state;
        } else if (entry.type === 'turn') {
          const at = turnIndex.get(entry.turn.id);
          if (at === undefined) {
            turnIndex.set(entry.turn.id, turns.length);
            turns.push(entry.turn);
          } else {
            turns[at] = entry.turn;
          }
        } else if (entry.type === 'ledger') {
          decisionLedger = entry.ledger ?? undefined;
        } else if (entry.type === 'goal_state') {
          goalSnapshot = entry.goal;
        } else if (entry.type === 'compaction' || entry.type === 'compaction_v2') {
          entries.push(entry.compaction);
        } else if (entry.type === 'verify_stale') {
          const idSet = new Set(entry.messageIds);
          for (let i = 0; i < messages.length; i += 1) {
            const msg = messages[i];
            if (!msg || !idSet.has(msg.id) || msg.phase !== 'verify:report') continue;
            const prevReport = msg.meta?.verification as Record<string, unknown> | undefined;
            if (!prevReport) continue;
            messages[i] = {
              ...msg,
              meta: {
                ...(msg.meta ?? {}),
                verification: {
                  ...prevReport,
                  stale: true,
                  ...(entry.reason ? { staleReason: entry.reason } : {}),
                },
              },
            };
          }
        }
      } catch {
        // Skip malformed trailing line after abrupt termination
      }
    }

    if (!meta || meta.id !== sessionId) return null;
    const compactionHistory = verifiedHistory(messages, entries);
    const compaction = compactionHistory.at(-1);
    const updatedAt = Math.max(messages.at(-1)?.timestamp ?? 0, meta.updatedAt);
    const normalizedGoal = goalSnapshot ? normalizeLoadedGoalSnapshot(goalSnapshot) : undefined;
    return {
      meta: { ...meta, updatedAt },
      messages,
      agentStates,
      turns,
      ...(decisionLedger ? { decisionLedger } : {}),
      ...(entries.length ? { latestDisplayedCompaction: entries.at(-1), compactionHistory } : {}),
      ...(compaction ? { compaction } : {}),
      ...(normalizedGoal ? { goal: normalizedGoal } : {}),
    };
  }

  /** Search committed user/agent text only, without hydrating rooms or indexing tool traces. */
  async searchWorkspace(query: string, opts: {
    root?: string; signal?: AbortSignal; visible?: (id: string) => boolean;
  } = {}) {
    query = query.trim().slice(0, 160);
    const terms = [...new Set(query.toLowerCase().split(/\s+/))];
    const matches = (text: string) => {
      const lower = text.toLowerCase();
      return terms.every(word => lower.includes(word));
    };
    type Hit = Pick<Message, 'seq' | 'senderId' | 'senderName' | 'role' | 'timestamp'> & {
      messageId: string; sessionId: string; sessionTitle: string; snippet: string;
      start: number; end: number; hasLineage: boolean;
    };
    const sessions: { id: string; displayTitle: string; updatedAt: number; messageCount: number }[] = [];
    const messages: Hit[] = [];
    const memories: { id: string; content: string; type: string; updatedAt: number }[] = [];
    const result = { query, sessions, messages, memories, truncated: false };
    if (query.length < 2) return result;
    const cwd = await realpath(resolve(this.dir, '..', '..'));
    const visible = (id: string) => !opts.visible || opts.visible(id);
    const lineage = new Set<string>();
    const dir = join(cwd, dataDirName(cwd), 'sessions');
    const files = await realpath(dir).catch(() => '') === dir ? await readdir(dir) : [];
    for (const file of files) {
      opts.signal?.throwIfAborted();
      const id = file.slice(0, -6);
      if (!file.endsWith('.jsonl') || !isSafeSessionId(id) || !visible(id)) continue;
      const path = join(dir, file);
      const st = await lstat(path).catch(() => undefined);
      if (!st?.isFile() || st.nlink !== 1 || !st.size || await realpath(path).catch(() => '') !== path) continue;
      const handle = await open(path, 'r').catch(() => undefined);
      if (!handle) continue;
      let meta: SessionMeta | undefined;
      let title: string | null = null, fallback: string | null = null;
      let updatedAt = 0, messageCount = 0;
      const hits: Hit[] = [];
      try {
        const actual = await handle.stat();
        if (actual.ino !== st.ino || actual.dev !== st.dev || !actual.isFile()) continue;
        const stream = handle.createReadStream({ autoClose: false, end: st.size - 1 });
        const lines = createInterface({ input: stream, crlfDelay: Infinity });
        try {
          for await (const line of lines) {
            opts.signal?.throwIfAborted();
            let row: JournalEntry;
            try { row = JSON.parse(line); } catch { continue; }
            if (row?.type === 'meta') { meta = row.meta; continue; }
            if (row?.type !== 'message') continue;
            const m = row.message;
            if (!m || typeof m.content !== 'string' || typeof m.id !== 'string' ||
                !Number.isSafeInteger(m.seq) || !Number.isFinite(m.timestamp)) continue;
            messageCount++;
            updatedAt = Math.max(updatedAt, m.timestamp);
            if (!isEligibleBranchDeltaMessage(m)) continue;
            if (m.role === 'user' && !title) {
              fallback ||= deriveSessionTitle(m.content);
              if (!isLowSignalGreeting(m.content)) title = deriveSessionTitle(m.content);
            }
            if (!matches(m.content)) continue;
            const at = m.content.toLowerCase().indexOf(terms[0]!);
            const start = Math.max(0, at - 70);
            const end = Math.min(m.content.length, at + terms[0]!.length + 70);
            hits.push({ sessionId: id, sessionTitle: '', messageId: m.id, seq: m.seq, timestamp: m.timestamp,
              role: m.role, senderId: m.senderId, senderName: m.senderName, hasLineage: false,
              snippet: m.content.slice(start, end), start, end });
            if (hits.length > 30) {
              hits.sort((a,b) => b.timestamp - a.timestamp || b.seq - a.seq);
              hits.pop();
              result.truncated = true;
            }
          }
        } finally { lines.close(); stream.destroy(); }
      } catch {
        opts.signal?.throwIfAborted();
        result.truncated = true;
        continue;
      } finally { await handle.close(); }
      if (!meta || meta.id !== id || !visible(id)) continue;
      if (meta.forkedFrom) { lineage.add(id); lineage.add(meta.forkedFrom.sessionId); }
      const displayTitle = (typeof meta.title === 'string' && meta.title.trim()) || title || fallback ||
        (typeof meta.pinnedBrief === 'string' && deriveSessionTitle(meta.pinnedBrief)) || '新讨论室';
      if (matches(displayTitle) || matches(id)) sessions.push({ id, displayTitle, messageCount,
        updatedAt: Math.max(updatedAt, meta.updatedAt || 0) });
      for (const hit of hits) { hit.sessionTitle = displayTitle; messages.push(hit); }
      messages.sort((a,b) => b.timestamp - a.timestamp || b.seq - a.seq);
      if (messages.length > 30) { result.truncated = true; messages.length = 30; }
    }
    // A room can enter strict blind mode or be removed while subsequent journals are scanned.
    for (const list of [sessions, messages]) {
      for (let i = list.length - 1; i >= 0; i--) {
        const item = list[i]!;
        if (!visible('sessionId' in item ? item.sessionId : item.id)) list.splice(i, 1);
      }
    }
    sessions.sort((a,b) => b.updatedAt - a.updatedAt);
    if (sessions.length > 12) { result.truncated = true; sessions.length = 12; }
    for (const hit of messages) hit.hasLineage = lineage.has(hit.sessionId);
    const log = memoryLog(cwd);
    if (await realpath(log).catch(() => '') === log && (await lstat(log)).nlink === 1) {
      try {
        for (const e of readMemories(cwd).list(opts.root ?? 'primary')) {
          if (e.status === 'active' && matches([e.content, e.reason, e.invalidationCondition, ...e.topics, ...e.files].join(' '))) {
            memories.push({ id: e.id, type: e.type, content: e.content, updatedAt: e.updatedAt });
          }
        }
      } catch { result.truncated = true; }
      memories.sort((a,b) => b.updatedAt - a.updatedAt);
      if (memories.length > 10) { result.truncated = true; memories.length = 10; }
    }
    result.messages = messages.filter(m => visible(m.sessionId));
    result.sessions = sessions.filter(s => visible(s.id));
    return result;
  }

  // The Web view may briefly reuse the directory listing. Local edits are always refreshed.
  listSessions(maxAgeMs = 0): SessionSummary[] {
    if (!existsSync(this.dir)) return [];
    this.ensureIndexLoaded();
    if (maxAgeMs > 0 && performance.now() - this.scannedAt < maxAgeMs) {
      for (const id of this.dirty) {
        const path = this.getSessionPath(id);
        const st = statSync(path, { throwIfNoEntry: false });
        if (st?.isFile()) this.indexSessionFile(id, path, st.size, st.mtimeMs, st.ino);
        else this.index.delete(id);
      }
      this.dirty.clear();
      return [...this.index.values()].map(e => this.entryToSummary(e))
        .filter((s): s is SessionSummary => !!s).sort((a, b) => b.updatedAt - a.updatedAt);
    }
    const summaries: SessionSummary[] = [];
    const activeIds = new Set<string>();
    let indexChanged = false;

    for (const file of readdirSync(this.dir)) {
      if (!file.endsWith('.jsonl')) continue;
      const id = file.slice(0, -'.jsonl'.length);
      if (!isSafeSessionId(id)) continue;
      activeIds.add(id);

      const filePath = this.getSessionPath(id);
      let st;
      try {
        st = statSync(filePath);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;

      const { entry, changed } = this.indexSessionFile(id, filePath, st.size, st.mtimeMs, st.ino);
      if (changed) indexChanged = true;
      const summary = this.entryToSummary(entry);
      if (summary) summaries.push(summary);
    }

    for (const cachedId of [...this.index.keys()]) {
      if (!activeIds.has(cachedId)) {
        this.index.delete(cachedId);
        indexChanged = true;
      }
    }
    if (indexChanged) {
      this.saveIndex();
    }

    this.dirty.clear();
    this.scannedAt = performance.now();
    summaries.sort((a, b) => b.updatedAt - a.updatedAt);
    return summaries;
  }

  renameSession(sessionId: string, newTitle: string): SessionMeta | null {
    if (!isSafeSessionId(sessionId)) return null;
    this.ensureIndexLoaded();
    const path = this.getSessionPath(sessionId);
    const st = statSync(path, { throwIfNoEntry: false });
    if (!st?.isFile()) return null;
    const { entry } = this.indexSessionFile(sessionId, path, st.size, st.mtimeMs, st.ino);
    if (entry.meta?.id !== sessionId) return null;
    const trimmed = newTitle.trim();
    const updatedMeta: SessionMeta = {
      ...entry.meta,
      title: trimmed || undefined,
      titlePinned: Boolean(trimmed),
      updatedAt: Date.now(),
    };
    this.appendMeta(updatedMeta);
    return updatedMeta;
  }

  /**
   * Fork a session at `upToSeq` into a new standalone session.
   * Native CLI bindings (`agentStates`) are intentionally left empty so every
   * member rebuilds clean history up to `upToSeq` via `full-window` instead of
   * leaking future context from the parent branch's native `--resume` thread.
   */
  forkSession(
    sourceSessionId: string,
    upToSeq: number,
    options?: {
      readonly title?: string;
      readonly sourceRecord?: SessionRecord;
      readonly sessionId?: string;
      readonly cwd?: string;
      readonly executionRootId?: string;
      readonly bindingRevision?: number;
    },
  ): SessionRecord | null {
    if (!isSafeSessionId(sourceSessionId)) return null;
    const source = options?.sourceRecord ?? this.loadSession(sourceSessionId);
    if (!source) return null;

    const messages = source.messages.filter((m) => m.seq <= upToSeq);
    if (messages.length === 0) return null;

    const msgIdSet = new Set(messages.map((m) => m.id));
    const turns = (source.turns ?? []).filter(
      (t) => t.status !== 'running' && (!t.messageId || msgIdSet.has(t.messageId)) && (t.replyToSeq === undefined || t.replyToSeq <= upToSeq),
    );
    const decisionLedger =
      source.decisionLedger && (!source.decisionLedger.sourceMessageId || msgIdSet.has(source.decisionLedger.sourceMessageId))
        ? source.decisionLedger
        : undefined;
    const compactionHistory = verifiedHistory(messages, source.compactionHistory ?? []);
    const compaction = compactionHistory.at(-1);

    const now = Date.now();
    const newId =
      options?.sessionId && isSafeSessionId(options.sessionId)
        ? options.sessionId
        : `bs-${new Date(now).toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${randomUUID().slice(0, 6)}`;
    const sourceTitle =
      source.meta.title?.trim() || deriveTitleFromMessages(source.messages, source.meta.pinnedBrief);
    const branchTitle =
      options?.title?.trim() || `${sourceTitle} · 分支 #${String(upToSeq).padStart(3, '0')}`;

    const meta: SessionMeta = {
      id: newId,
      createdAt: now,
      updatedAt: now,
      cwd: options?.cwd ?? source.meta.cwd,
      ...(options?.executionRootId ? { executionRootId: options.executionRootId } : {}),
      ...(options?.bindingRevision !== undefined ? { bindingRevision: options.bindingRevision } : {}),
      title: branchTitle,
      titlePinned: true,
      ...(source.meta.memberIds !== undefined ? { memberIds: [...source.meta.memberIds] } : {}),
      ...(source.meta.pinnedBrief ? { pinnedBrief: source.meta.pinnedBrief } : {}),
      ...(source.meta.disableProjectMemory ? { disableProjectMemory: true } : {}),
      forkedFrom: {
        sessionId: source.meta.id,
        seq: upToSeq,
        title: sourceTitle,
      },
    };

    this.createSession(meta);
    for (const msg of messages) {
      this.appendMessage(newId, msg);
    }
    for (const turn of turns) {
      this.appendTurn(newId, turn);
    }
    if (decisionLedger) {
      this.appendLedger(newId, decisionLedger);
    }
    for (const milestone of compactionHistory) this.appendCompaction(newId, milestone);

    return {
      meta,
      messages,
      agentStates: {},
      turns,
      ...(decisionLedger ? { decisionLedger } : {}),
      ...(compaction ? { compaction, compactionHistory, latestDisplayedCompaction: compaction } : {}),
    };
  }

  deleteSession(sessionId: string): boolean {
    if (!isSafeSessionId(sessionId)) return false;
    const filePath = this.getSessionPath(sessionId);
    if (!existsSync(filePath)) return false;
    unlinkSync(filePath);
    this.ensureIndexLoaded();
    if (this.index.delete(sessionId)) {
      this.saveIndex();
    }
    return true;
  }
}

/**
 * The execution records of a session, in start order.
 *
 * Journals written since turns were recorded carry `turn` entries (`recorded`). Older
 * journals only hold the replies and traces in `messages`, so equivalent records are
 * derived from those — a reloaded room then behaves the same either way.
 */
export function rebuildTurns(messages: readonly Message[], recorded: readonly TurnRecord[] = []): TurnRecord[] {
  const turns: TurnRecord[] = recorded.map((turn) => ({ ...turn, toolsUsed: [...turn.toolsUsed] }));
  const recordedMessageIds = new Set(turns.map((turn) => turn.messageId).filter((id): id is string => Boolean(id)));

  let replyToSeq: number | undefined;
  for (const m of messages) {
    if (m.role === 'user') {
      replyToSeq = m.seq;
      continue;
    }
    if (m.role !== 'agent' || recordedMessageIds.has(m.id)) continue;
    const status = (m.meta?.status as TurnStatus | undefined) ?? 'completed';
    const error = m.meta?.error;
    turns.push({
      id: m.id,
      waveId: 'legacy',
      agentId: m.senderId,
      ...(replyToSeq !== undefined ? { replyToSeq } : {}),
      ...(m.phase ? { phase: m.phase } : {}),
      startedAt: m.timestamp,
      finishedAt: m.timestamp,
      status,
      toolsUsed: [...((m.meta?.diagnostics as { toolsUsed?: readonly string[] } | undefined)?.toolsUsed ?? [])],
      ...(typeof error === 'string' ? { error } : {}),
      messageId: m.id,
    });
  }

  turns.sort((a, b) => a.startedAt - b.startedAt);

  // A turn still `running` in the journal never finished: the process went away first.
  for (const turn of turns) {
    if (turn.status === 'running') {
      turn.status = 'canceled';
      turn.error = '进程在回合完成前退出';
      if (turn.recordVersion && turn.recordVersion >= 2 && turn.writeScope && turn.writeScope !== 'none') {
        if (turn.attribution !== 'shared') {
          turn.attribution = 'unknown';
          turn.attributionReason = '进程在回合完成前退出，文件改动归属无法确认';
        }
      }
    }
  }
  return turns;
}

export function exportSessionMarkdown(record: SessionRecord): string {
  const created = new Date(record.meta.createdAt).toISOString();
  const lines: string[] = [
    `# ${PRODUCT_NAME} 讨论纪要${record.meta.title ? `：${record.meta.title}` : ''}`,
    '',
    `- **Session ID**: \`${record.meta.id}\``,
    `- **时间**: ${created}`,
    `- **工作目录**: \`${record.meta.cwd}\``,
    `- **消息总数**: ${record.messages.length}`,
    '',
    '---',
    '',
  ];

  for (const msg of record.messages) {
    const time = new Date(msg.timestamp).toLocaleTimeString('zh-CN', { hour12: false });
    const phase = msg.phase ? ` · ${msg.phase}` : '';
    lines.push(`## ${msg.senderName}${phase} (${time})`);
    lines.push('');
    lines.push(msg.content.trim());
    lines.push('');
  }

  return lines.join('\n');
}

export function summarizeTokenBreakdown(messages: readonly Message[]) {
  return createTokenSummary()(messages);
}

/** Each room owns an append-only message array. Recreate the accumulator on room swap. */
export function createTokenSummary() {
  const buckets = new Map<
    string,
    {
      key: string;
      senderId: string;
      senderName: string;
      avatar?: string;
      model?: string;
      turns: number;
      inputTokens: number;
      outputTokens: number;
      cachedInputTokens: number;
      thinkingTokens: number;
      totalTokens: number;
      durationMs: number;
      ttftSumMs: number;
      ttftCount: number;
      hasUsage: boolean;
    }
  >();

  let totalTokens = 0;

  let offset = 0;
  return (messages: readonly Message[]): {totalTokens: number; byModel: ModelTokenBreakdown[]} => {
    for (; offset < messages.length; offset++) {
      const m = messages[offset]!;
      if (m.role !== 'agent') continue;
      const model = typeof m.meta?.model === 'string' && m.meta.model.trim() ? m.meta.model.trim() : undefined;
      const avatar = typeof m.meta?.avatar === 'string' && m.meta.avatar.trim() ? m.meta.avatar.trim() : undefined;
      const key = `${m.senderId}::${model ?? ''}`;

      let entry = buckets.get(key);
      if (!entry) {
        entry = {
          key,
          senderId: m.senderId,
          senderName: m.senderName,
          ...(avatar ? { avatar } : {}),
          ...(model ? { model } : {}),
          turns: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          thinkingTokens: 0,
          totalTokens: 0,
          durationMs: 0,
          ttftSumMs: 0,
          ttftCount: 0,
          hasUsage: false,
        };
        buckets.set(key, entry);
      }

      entry.turns += 1;
      if (typeof m.meta?.durationMs === 'number') {
        entry.durationMs += m.meta.durationMs;
      }
      const diag = m.meta?.diagnostics as { ttftMs?: unknown } | undefined;
      if (typeof diag?.ttftMs === 'number' && Number.isFinite(diag.ttftMs)) {
        entry.ttftSumMs += diag.ttftMs;
        entry.ttftCount += 1;
      }

      const u = m.meta?.usage as TokenUsage | undefined;
      if (u) {
        const inp = typeof u.inputTokens === 'number' ? u.inputTokens : 0;
        const out = typeof u.outputTokens === 'number' ? u.outputTokens : 0;
        const cached = typeof u.cachedInputTokens === 'number' ? u.cachedInputTokens : 0;
        const think = typeof u.thinkingTokens === 'number' ? u.thinkingTokens : 0;
        const msgTotal = typeof u.totalTokens === 'number' ? u.totalTokens : inp + out;

        if (inp > 0 || out > 0 || cached > 0 || think > 0 || msgTotal > 0) {
          entry.hasUsage = true;
        }
        entry.inputTokens += inp;
        entry.outputTokens += out;
        entry.cachedInputTokens += cached;
        entry.thinkingTokens += think;
        entry.totalTokens += msgTotal;
        totalTokens += msgTotal;
      }
    }

    const byModel = [...buckets.values()]
      .map((entry) => ({
        key: entry.key,
        senderId: entry.senderId,
        senderName: entry.senderName,
        ...(entry.avatar ? { avatar: entry.avatar } : {}),
        ...(entry.model ? { model: entry.model } : {}),
        turns: entry.turns,
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        cachedInputTokens: entry.cachedInputTokens,
        thinkingTokens: entry.thinkingTokens,
        totalTokens: entry.totalTokens,
        durationMs: entry.durationMs,
        ...(entry.ttftCount > 0 ? { avgTtftMs: Math.round(entry.ttftSumMs / entry.ttftCount) } : {}),
        hasUsage: entry.hasUsage,
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.durationMs - a.durationMs || b.turns - a.turns);
    return { totalTokens, byModel };
  };
}
