import { messageCharLimit, truncateHeadTail } from '../core/context.js';
import {
  BranchRefError,
  buildBranchRefSnapshot, uniqueBranchDeltas, buildBranchSnapshots,
  computeExactBranchDivergence,
  MAX_BRANCH_REF_SNAPSHOT_CHARS,
} from '../core/lineage.js';
import type { BrainstormRoom } from '../core/room.js';
import type { MessageBranchRef, MessageQuote, SessionRecord, SessionSummary } from '../core/types.js';
import type { RoomMessenger } from './room-messenger.js';
import { RequestError } from './workspace-runtime.js';

export interface NormalizedBranchRefInput {
  readonly sessionId: string;
  readonly throughSeq?: number;
  readonly throughMessageId?: string;
}

export function normalizeBranchRefInput(input: unknown): NormalizedBranchRefInput | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new RequestError(400, '跨分支引用参数无效。');
  }
  const raw = input as Record<string, unknown>;
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
  if (!sessionId) throw new RequestError(400, '跨分支引用缺少来源会话编号。');
  const throughSeq = raw.throughSeq;
  const throughMessageId = raw.throughMessageId;
  if (throughSeq !== undefined || throughMessageId !== undefined) {
    if (
      typeof throughSeq !== 'number' ||
      !Number.isSafeInteger(throughSeq) ||
      throughSeq < 1 ||
      typeof throughMessageId !== 'string' ||
      !throughMessageId.trim()
    ) {
      throw new RequestError(400, '跨分支快照锚点无效。');
    }
    return { sessionId, throughSeq, throughMessageId: throughMessageId.trim() };
  }
  return { sessionId };
}

export function normalizeBranchRefs(input: unknown, preview = false) {
  if (!Array.isArray(input) || !input.length || input.length > 4) throw new RequestError(400, '请选择 1–4 个来源分支。');
  const ids = new Set<string>();
  return input.map(raw => {
    const item = normalizeBranchRefInput(preview ? { sessionId: raw } :
      raw && typeof raw === 'object' ? { ...raw, sessionId: raw.sessionId ?? raw.sourceSessionId } : raw);
    if (!item || ids.has(item.sessionId) || (!preview && !item.throughMessageId))
      throw new RequestError(400, '来源重复或缺少快照锚点。');
    ids.add(item.sessionId);
    return item;
  });
}

export function resolveBranchGroup(room: BrainstormRoom, inputs: NormalizedBranchRefInput[],
  load: (id: string) => SessionRecord, summaries: readonly SessionSummary[], prompt?: string) {
  if (room.strictBlind) throw new RequestError(409, '严格盲发期间暂停跨分支引用。');
  try {
    const branches = uniqueBranchDeltas(room.getCommittedSessionRecord(), summaries,
      inputs.map(({ sessionId, ...anchor }) => ({ source: load(sessionId), ...anchor })));
    const previews = branches.map(({ sourceSessionId, divergence: d, dedupedCount }) => ({
      sourceSessionId, sourceTitle: d.sourceTitle, throughSeq: d.throughSeq, throughMessageId: d.throughMessageId,
      fromSeq: d.fromSeq, toSeq: d.toSeq,
      tail: inputs.length === 1 && prompt === undefined ? d.deltaMessages.slice(-4).map(m => ({
        seq: m.seq, senderName: m.senderName, excerpt: m.content.replace(/\s+/g, ' ').slice(0, 120),
      })) : undefined,
      lcaSeq: d.lcaSeq, messageCount: d.totalDeltaCount, dedupedCount,
    }));
    return { previews, totalCount: previews.reduce((sum, p) => sum + p.messageCount, 0),
      refs: prompt === undefined ? undefined : buildBranchSnapshots(room.sessionId, branches, prompt, room.getConfig().contextBudgetChars) };
  } catch (err) {
    if (err instanceof BranchRefError) throw new RequestError(err.status, err.message);
    throw err;
  }
}

export function resolveBranchRef(
  room: BrainstormRoom,
  input: NormalizedBranchRefInput | undefined,
  text: string,
  loader: {
    readonly loadSourceRecord: (sessionId: string) => SessionRecord;
    readonly listSummaries: () => readonly SessionSummary[];
  },
): MessageBranchRef | undefined {
  if (!input) return undefined;
  if (room.strictBlind) {
    throw new RequestError(409, '严格盲发期间暂停跨分支引用。');
  }
  const sourceRecord = loader.loadSourceRecord(input.sessionId);
  const currentRecord = room.getCommittedSessionRecord();
  try {
    const divergence = computeExactBranchDivergence({
      current: currentRecord,
      source: sourceRecord,
      allSessions: loader.listSummaries(),
      ...(input.throughSeq !== undefined ? { throughSeq: input.throughSeq } : {}),
      ...(input.throughMessageId !== undefined ? { throughMessageId: input.throughMessageId } : {}),
    });
    return buildBranchRefSnapshot({
      targetSessionId: room.sessionId,
      sourceSessionId: input.sessionId,
      divergence,
      promptText: text,
      contextBudgetChars: room.getConfig().contextBudgetChars,
    });
  } catch (err) {
    if (err instanceof BranchRefError) {
      throw new RequestError(err.status, err.message);
    }
    throw err;
  }
}

export function previewBranchRef(
  room: BrainstormRoom,
  sourceSessionId: string,
  loader: {
    readonly loadSourceRecord: (sessionId: string) => SessionRecord;
    readonly listSummaries: () => readonly SessionSummary[];
    readonly isSourceRunning: (sessionId: string) => boolean;
  },
) {
  if (!sourceSessionId.trim()) {
    throw new RequestError(400, '缺少来源分支编号。');
  }
  if (room.strictBlind) {
    throw new RequestError(409, '严格盲发期间暂停跨分支引用。');
  }
  const sourceRecord = loader.loadSourceRecord(sourceSessionId);
  const currentRecord = room.getCommittedSessionRecord();
  try {
    const divergence = computeExactBranchDivergence({
      current: currentRecord,
      source: sourceRecord,
      allSessions: loader.listSummaries(),
    });
    const maxBudgetChars = Math.min(
      MAX_BRANCH_REF_SNAPSHOT_CHARS,
      Math.max(0, messageCharLimit(room.getConfig().contextBudgetChars) - 420),
    );
    const tail = divergence.deltaMessages.slice(-4).map((m) => {
      const flat = m.content.replace(/```[\s\S]*?```/g, '[代码]').replace(/\s+/g, ' ').trim();
      return {
        seq: m.seq,
        role: m.role,
        senderName: m.role === 'user' ? 'You' : m.senderName,
        excerpt: flat.length > 120 ? `${flat.slice(0, 120).trimEnd()}…` : flat,
      };
    });
    return {
      sourceSessionId,
      sourceTitle: divergence.sourceTitle,
      lcaSessionId: divergence.lcaSessionId,
      lcaSeq: divergence.lcaSeq,
      deltaCount: divergence.totalDeltaCount,
      fromSeq: divergence.fromSeq,
      toSeq: divergence.toSeq,
      throughSeq: divergence.throughSeq,
      throughMessageId: divergence.throughMessageId,
      maxBudgetChars,
      sourceRunning: loader.isSourceRunning(sourceSessionId),
      tail,
    };
  } catch (err) {
    if (err instanceof BranchRefError) {
      throw new RequestError(err.status, err.message);
    }
    throw err;
  }
}

export function resolveQuote(
  room: BrainstormRoom, input: unknown, text: string, mail: RoomMessenger,
  findOrigin: (workspaceId: string, sessionId: string) => { room: BrainstormRoom; label: string },
): MessageQuote | undefined {
  if (!input || typeof input !== 'object') return;
  const q = input as Record<string, unknown>;
  const excerpt = typeof q.excerpt === 'string' ? q.excerpt.trim() : '';
  let origin: MessageQuote['origin'];
  if (q.origin !== undefined) {
    const ref = q.origin as Record<string, unknown> | null;
    if (!ref || typeof ref.workspaceId !== 'string' || typeof ref.sessionId !== 'string' ||
        typeof ref.messageId !== 'string' || !ref.workspaceId || !ref.sessionId || !ref.messageId ||
        q.messageId !== undefined || (q.kind !== 'full' && q.kind !== 'selection')) {
      throw new RequestError(400, '跨室引用来源无效。');
    }
    origin = { workspaceId: ref.workspaceId, sessionId: ref.sessionId, messageId: ref.messageId };
  }
  if (q.kind === undefined && q.messageId === undefined) {
    // Existing clients send display metadata and an unverified short excerpt.
    if (!excerpt) return;
    return {
      ...(typeof q.seq === 'number' && Number.isFinite(q.seq) && { seq: q.seq }),
      ...(typeof q.senderId === 'string' && { senderId: q.senderId.trim().slice(0, 64) }),
      ...(typeof q.senderName === 'string' && { senderName: q.senderName.trim().slice(0, 64) }),
      excerpt: excerpt.slice(0, 300),
    };
  }
  if (q.kind === 'abstraction') {
    if (!Array.isArray(q.sources) || q.sources.length < 1 || q.sources.length > 23) {
      throw new RequestError(400, '引用数量超出范围。');
    }
    const sourceIds: string[] = [];
    const share = Math.floor((messageCharLimit(room.getConfig().contextBudgetChars) - text.length - 64) / q.sources.length);
    let truncated = false;
    const blocks = q.sources.map(item => {
      const msg = room.getMessages().find(m => m.id === item?.messageId && m.role === 'agent');
      if (!msg || ['failed', 'canceled'].includes(String(msg.meta?.status))) throw new RequestError(409, '提炼来源已失效。');
      sourceIds.push(msg.id);
      const header = '\n【#' + msg.seq + ' ' + msg.senderName + '】\n';
      const limit = share - header.length - 2;
      if (limit < 64) throw new RequestError(409, '提炼预算不足，请缩短问题或减少所选回答。');
      truncated ||= msg.content.length > limit;
      return header + truncateHeadTail(msg.content, limit);
    });
    return { kind: q.kind, sourceIds, senderName: '讨论提炼', excerpt: blocks.join('\n'), truncated };
  }
  const messageId = origin?.messageId ?? q.messageId;
  if (typeof messageId !== 'string') throw new RequestError(400, '引用来源无效');
  let source: Omit<MessageQuote, 'excerpt'>;
  let content: string;
  if (q.kind === 'receipt') {
    const letter = mail.answerFor(room, messageId);
    if (!letter?.answer) throw new RequestError(409, '回执已失效，请重新选择。');
    source = { kind: 'receipt', messageId: letter.id, senderName: letter.toTitle + ' · ' + letter.agentName };
    content = letter.answer;
  } else {
    const foreign = origin && findOrigin(origin.workspaceId, origin.sessionId);
    const allowUser = !!foreign && q.kind === 'full';
    const msg = (foreign?.room ?? room).getMessages().find(m =>
      m.id === messageId && (m.role === 'agent' || (allowUser && m.role === 'user')));
    if (!msg || ['failed', 'canceled'].includes(String(msg.meta?.status))) {
      throw new RequestError(409, '引用消息已失效，请重新选择。');
    }
    if (q.kind !== 'full' && q.kind !== 'selection') throw new RequestError(400, '引用方式无效');
    const senderName = foreign
      ? '跨室 · ' + foreign.label.replace(/[\r\n]+/g, ' ').slice(0, 100) + ' · ' + msg.senderName
      : msg.senderName;
    source = { kind: q.kind, ...(origin ? { origin } : { messageId: msg.id }), seq: msg.seq, senderId: msg.senderId, senderName };
    // Selection text comes from rendered Markdown and is explicitly labelled as a user excerpt.
    content = q.kind === 'full' ? msg.content.trim() : excerpt;
  }
  const limit = messageCharLimit(room.getConfig().contextBudgetChars) - text.length - (source.senderName?.length ?? 0) - 64;
  if (!content || limit < 32) throw new RequestError(409, '引用为空或剩余上下文不足，请缩短问题或移除引用。');
  return { ...source, excerpt: truncateHeadTail(content, limit), ...(content.length > limit && { truncated: true }) };
}
