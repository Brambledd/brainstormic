import { dataDirName } from '../core/brand.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrainstormRoom } from '../core/room.js';
import { RequestError, type WorkspaceRuntime } from './workspace-runtime.js';

type Status = 'delivered' | 'queued' | 'running' | 'answered' | 'failed' | 'canceled';
interface Letter {
  id: string;
  requestId: string;
  from: string;
  to: string;
  fromTitle: string;
  toTitle: string;
  content: string;
  created: number;
  author?: string;
  messageId?: string;
  sourceId?: string;
  branchAnchor?: string;
  branchSeq?: number;
  attribution?: 'excerpt' | 'edited';
  agentId?: string;
  agentName?: string;
  status: Status;
  answer?: string;
  unreadTo: boolean;
  unreadFrom: boolean;
}

const pending = (l: Letter) => l.status === 'queued' || l.status === 'running';

// Scoped to one runtime. The mailbox is intentionally outside model history and fork snapshots.
export class RoomMessenger {
  private readonly file: string;
  private letters: Letter[] = [];
  private damaged = false;
  private revision = 0;

  private readonly runtime: WorkspaceRuntime;

  constructor(runtime: WorkspaceRuntime) {
    this.runtime = runtime;
    this.file = join(runtime.cwd, dataDirName(runtime.cwd), 'room-messages.json');
    if (!existsSync(this.file)) return;
    try {
      const rows: Letter[] = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!Array.isArray(rows) || rows.some(l => !l || typeof l.content !== 'string')) throw Error();
      // A restart never grants permission to replay an outstanding model call.
      this.letters = rows.map(l => pending(l) ? { ...l, status: 'failed', unreadFrom: true } : l);
    } catch { this.damaged = true; }
  }

  private commit(rows: Letter[]) {
    if (this.damaged) throw new RequestError(500, '跨室消息记录损坏，已停止写入。');
    const tmp = this.file + '.' + randomUUID() + '.tmp';
    mkdirSync(dirname(this.file), { recursive: true });
    try {
      writeFileSync(tmp, JSON.stringify(rows), { flag: 'wx', mode: 0o600 });
      renameSync(tmp, this.file);
    } finally {
      if (existsSync(tmp)) unlinkSync(tmp);
    }
    this.letters = rows;
    this.revision++;
    this.runtime.scheduleActivity();
  }

  summary() {
    const counts = new Map<string, number>();
    const participants = new Set<string>();
    for (const l of this.letters) {
      participants.add(l.from);
      participants.add(l.to);
      if (l.unreadTo) counts.set(l.to, (counts.get(l.to) ?? 0) + 1);
      if (l.unreadFrom) counts.set(l.from, (counts.get(l.from) ?? 0) + 1);
    }
    return { counts, participants, revision: this.revision };
  }

  answerFor(room: BrainstormRoom, id: string) {
    const item = this.letters.find(l => l.id === id);
    if (item?.branchAnchor && item.to === room.sessionId) {
      return { answer: item.content, id, toTitle: item.fromTitle, agentName: '分支结论' };
    }
    return item?.from === room.sessionId && item.status === 'answered' ? item : undefined;
  }

  receipts(room: BrainstormRoom) {
    const incoming = this.letters.filter(l => l.to === room.sessionId && l.branchAnchor)
      .map(l => ({ id: l.id, from: l.from, fromTitle: l.fromTitle, to: l.to, branchAnchor: l.branchAnchor,
        branchSeq: l.branchSeq, answer: l.content }));
    const outgoing = this.letters.filter(l => l.from === room.sessionId && (l.messageId || l.sourceId))
      .map(({ id, from, to, toTitle, agentName, messageId, sourceId, status, answer }) =>
        ({ id, from, to, toTitle, agentName, messageId, sourceId, status, answer })).reverse();
    return { items: [...incoming.reverse(), ...outgoing] };
  }

  list(room: BrainstormRoom) {
    if (this.damaged) throw new RequestError(500, '跨室消息记录损坏，请检查 room-messages.json。');
    const id = room.sessionId;
    return { revision: this.revision, items: this.letters.filter(l => l.from === id || l.to === id)
      .map(({ requestId, unreadTo, unreadFrom, ...l }) => ({ ...l, unread: l.to === id ? unreadTo : unreadFrom })).reverse() };
  }

  removeSession(id: string) {
    const kept = this.letters.filter(l => l.from !== id && l.to !== id);
    if (kept.length !== this.letters.length) this.commit(kept);
  }

  private target(source: BrainstormRoom, id: unknown) {
    this.runtime.getRoomExecutionRootState(source, true);
    if (typeof id !== 'string' || id === source.sessionId || !this.runtime.sessionList().some(s => s.id === id)) {
      throw new RequestError(400, '请选择同一工作区内的其他讨论室。');
    }
    const room = this.runtime.resolveRoom(id);
    if (!room || !room.isAcceptingWork) throw new RequestError(409, '目标讨论室已不可用。');
    if (room.strictBlind || source.strictBlind) throw new RequestError(409, '严格盲发期间暂停跨室投递。');
    this.runtime.getRoomExecutionRootState(room, true);
    return room;
  }

  handle(source: BrainstormRoom, body: Record<string, unknown>) {
    const from = source.sessionId;
    if (body.action === 'read') {
      const ids = new Set(Array.isArray(body.ids) ? body.ids : []);
      let changed = false;
      const rows = this.letters.map(l => {
        if (!ids.has(l.id)) return l;
        if (l.to === from && l.unreadTo) { changed = true; return { ...l, unreadTo: false }; }
        if (l.from === from && l.unreadFrom) { changed = true; return { ...l, unreadFrom: false }; }
        return l;
      });
      if (changed) this.commit(rows);
      return { ok: true };
    }
    if (body.action === 'cancel') {
      const item = this.letters.find(l => l.id === body.id && l.from === from);
      if (item?.status !== 'queued') throw new RequestError(409, '问题不在等待队列中。');
      this.update(item.id, { status: 'canceled' });
      return { ok: true };
    }
    if (body.action === 'members') {
      const target = this.target(source, body.to);
      return { members: target.workflowMembers().map(({ id, name }) => ({ id, name })) };
    }
    const { to, requestId, action, messageId, sourceId } = body;
    const returning = body.branchReturn === true;
    if (returning && (action !== 'notify' || !source.forkedFrom || source.forkedFrom.sessionId !== to)) {
      throw new RequestError(409, '分支结论只能以通知形式回到原讨论室。');
    }
    if (sourceId !== undefined && (messageId !== undefined || typeof sourceId !== 'string')) {
      throw new RequestError(400, '转发来源无效。');
    }
    const content = typeof body.content === 'string' ? body.content.trim() : '';
    if ((action !== 'notify' && action !== 'ask') || typeof requestId !== 'string' || !requestId.trim() ||
        requestId.length > 128 || !content || content.length > 12000) {
      throw new RequestError(400, '请选择发送方式并填写 1 至 12000 个字符的消息。');
    }
    const agentId = action === 'ask' ? body.agentId : undefined;
    if (action === 'ask' && (typeof agentId !== 'string' || !agentId)) throw new RequestError(400, '请选择回答成员。');
    const existing = this.letters.find(l => l.from === from && l.requestId === requestId);
    if (existing) {
      if (existing.to !== to || existing.content !== content || existing.agentId !== agentId || existing.messageId !== messageId || existing.sourceId !== sourceId ||
          Boolean(existing.branchAnchor) !== returning) {
        throw new RequestError(409, '请求编号已用于其他消息。');
      }
      return { id: existing.id, status: existing.status };
    }
    const target = this.target(source, to);
    const agent = action === 'ask' ? target.workflowMembers().find(a => a.id === agentId) : undefined;
    if (action === 'ask' && !agent) throw new RequestError(409, '该成员不可用或不支持只读回答。');
    const original = source.getMessages().find(m => m.id === (messageId ?? sourceId) && m.role !== 'system');
    if ((messageId !== undefined || sourceId !== undefined) && (!original || (messageId !== undefined && original.content.trim() !== content))) {
      throw new RequestError(409, '原消息已变化，请重新选择。');
    }
    let branchAnchor: string | undefined;
    if (returning) {
      const seq = source.forkedFrom!.seq;
      const anchor = source.getMessages().find(m => m.seq === seq);
      if (!original || original.seq <= seq || !anchor || !target.getMessages().some(m => m.seq === seq && m.id === anchor.id)) {
        throw new RequestError(409, '分叉点或分支来源已失效，请重新选择。');
      }
      branchAnchor = anchor.id;
    }
    const rows = this.letters.slice();
    if (rows.length >= 500) {
      const i = rows.findIndex(l => !pending(l) && !l.unreadFrom && !l.unreadTo);
      if (i < 0) throw new RequestError(409, '跨室信箱已满，请先查看未读消息。');
      rows.splice(i, 1);
    }
    source.ensurePersisted();
    const item: Letter = {
      id: randomUUID(), requestId, from, to: target.sessionId, content, created: Date.now(),
      fromTitle: source.getTitle(), toTitle: target.getTitle(), unreadTo: true, unreadFrom: false,
      ...(original && (sourceId === undefined ? { messageId: original.id, author: original.senderName }
        : { sourceId: original.id, attribution: original.content.includes(content) ? 'excerpt' as const : 'edited' as const,
          author: original.senderName })),
      ...(branchAnchor && { branchAnchor, branchSeq: original!.seq }),
      ...(agent && { agentId: agent.id, agentName: agent.name }), status: agent ? 'queued' : 'delivered',
    };
    this.commit([...rows, item]);
    if (agent) this.pump(target);
    return { id: item.id, status: this.letters.at(-1)!.status };
  }

  private update(id: string, patch: Partial<Letter>) {
    if (this.letters.some(l => l.id === id)) this.commit(this.letters.map(l => l.id === id ? { ...l, ...patch } : l));
  }

  private recordProgress(room: BrainstormRoom, id: string, patch: Partial<Letter>) {
    try {
      this.update(id, patch);
      return true;
    } catch {
      // Never throw from a runtime completion callback or auto-retry a failed write.
      this.damaged = true;
      room.emitExternalNotice('跨室消息写入失败，已暂停投递。请检查存储空间及文件权限。', 'error');
      return false;
    }
  }

  pump(room: BrainstormRoom) {
    const rt = this.runtime;
    if (this.damaged || rt.disposed || rt.draining || rt.busy(room) || rt.deleting.has(room.sessionId)) return;
    const item = this.letters.find(l => l.to === room.sessionId && l.status === 'queued');
    if (!item) return;
    if (!this.recordProgress(room, item.id, { status: 'running' })) return;
    const run = async () => {
      const root = rt.getRoomExecutionRootState(room, true);
      if (root.git.isWriteBusy || root.coordinator.isExclusiveBusy() || rt.deleting.has(item.from)) {
        throw Error('讨论室暂时不可用。');
      }
      const answer = await room.answerRoomQuestion(item.id, item.agentId!, item.content);
      this.recordProgress(room, item.id, { status: 'answered', answer, unreadFrom: true });
    };
    rt.track(room, run(), () => this.recordProgress(room, item.id, { status: 'failed', unreadFrom: true }));
  }
}

