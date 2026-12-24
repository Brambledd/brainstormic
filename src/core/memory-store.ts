import { dataDirName } from './brand.js';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, statSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Message } from './types.js';

export type MemoryType = 'decision' | 'lesson' | 'constraint' | 'dead_end';
export interface DeadEndRef {
  sessionId?: string;
  goalId?: string;
  expId?: string;
  branchSessionId?: string;
}
interface DeadEndFields {
  invalidationCondition?: string;
  deadEndRef?: DeadEndRef;
}
export interface Evidence {
  sessionId: string;
  messageId: string;
  seq: number;
  hash: string;
  offset?: number;
  length?: number;
}
export interface Entry extends DeadEndFields {
  id: string;
  root: string;
  revision: number;
  type: MemoryType;
  content: string;
  reason: string;
  topics: string[];
  files: string[];
  source?: Evidence;
  status: 'active' | 'candidate' | 'rejected' | 'retired' | 'superseded';
  pinned: boolean;
  replaces?: string;
  replacedBy?: string;
  updatedAt: number;
}
export interface MemoryInput extends DeadEndFields {
  action: 'create' | 'propose' | 'confirm' | 'reject' | 'edit' | 'retire' | 'replace';
  requestId: string;
  id?: string;
  revision?: number;
  content?: string;
  reason?: string;
  topics?: string[];
  files?: string[];
  type?: MemoryType;
  pinned?: boolean;
}
export class MemoryError extends Error {}

export function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function evidence(sessionId: string, message: Message): Evidence {
  return { sessionId, messageId: message.id, seq: message.seq,
    hash: digest([message.id, message.senderId, message.content, message.meta?.quote]) };
}

// Confirm once against the source journal. Later reads touch only that line.
export function readEvidence(cwd: string, source: Evidence, locate = false): Message | undefined {
  if (!/^[\w-][\w.-]*$/.test(source.sessionId) || source.sessionId.includes('..')) return;
  const path = join(cwd, dataDirName(cwd), 'sessions', source.sessionId + '.jsonl');
  try {
    const parse = (line: Buffer) => {
      const row = JSON.parse(line.toString());
      if (row.type === 'message' && row.message?.id === source.messageId &&
          evidence(source.sessionId, row.message).hash === source.hash) return row.message as Message;
    };
    if (source.offset !== undefined && source.length && source.length <= 8_388_608) {
      const fd = openSync(path, 'r');
      try {
        const line = Buffer.alloc(source.length);
        if (readSync(fd, line, 0, line.length, source.offset) === line.length) return parse(line);
      } finally { closeSync(fd); }
    } else if (locate) {
      const log = readFileSync(path);
      for (let pos = 0; pos < log.length;) {
        const end = log.indexOf(10, pos);
        if (end < 0) break;
        const line = log.subarray(pos, end);
        if (line.includes(source.messageId) && line.length <= 8_388_608) {
          const message = parse(line);
          if (message) {
            source.offset = pos;
            source.length = line.length;
            return message;
          }
        }
        pos = end + 1;
      }
    }
  } catch { /* Deleted, unreadable or changed sources cannot authorize recall. */ }
}

function clean(value: unknown, limit: number) {
  if (typeof value !== 'string' || value.length > limit || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) {
    throw new MemoryError('记忆字段格式或长度不正确');
  }
  if (/-----BEGIN .*PRIVATE KEY|(?:api[_-]?key|password|secret|token|密码|密钥)\s*[:=：]\s*\S+|(?:sk-|ghp_|github_pat_|Bearer\s+)[\w.-]{12,}/i.test(value)) {
    throw new MemoryError('疑似包含密钥或凭据，请脱敏后再保存');
  }
  return value.trim();
}

function cleanRef(value: unknown): DeadEndRef | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new MemoryError('死胡同来源无效');
  const ref: DeadEndRef = {};
  for (const field of ['sessionId','goalId','expId','branchSessionId'] as const) {
    const id = (value as Record<string, unknown>)[field];
    if (id === undefined) continue;
    const normalized = clean(id, 160);
    if (!normalized || /[\/]/.test(normalized)) throw new MemoryError('死胡同来源编号无效');
    ref[field] = normalized;
  }
  return ref;
}

function tags(values: unknown) {
  if (!Array.isArray(values) || values.length > 12) throw new MemoryError('标签或文件最多 12 项');
  return [...new Set(values.map(v => clean(v, 240)).filter(Boolean))];
}

type Event = { request: string; signature: string; entries: Entry[] };
const cache = new Map<string, { stamp: string; state: MemoryState }>();

function stamp(path: string) {
  const s = statSync(path, { throwIfNoEntry: false });
  return s ? [s.ino, s.size, s.mtimeMs, s.ctimeMs].join('/') : '';
}

export function withMemoryLock<T>(file: string, run: () => T): T {
  mkdirSync(dirname(file), { recursive: true });
  const path = file + '.lock';
  let fd: number;
  try { fd = openSync(path, 'wx', 0o600); }
  catch { throw new MemoryError('记忆文件被占用或不可写，请检查权限和锁文件 ' + path); }
  try {
    writeFileSync(fd, String(process.pid));
    return run();
  } finally {
    closeSync(fd);
    unlinkSync(path);
  }
}

function key(value: string) {
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function terms(text: string) {
  const values = new Set<string>();
  for (const token of key(text).match(/[\p{Script=Han}]+|[a-z0-9_./-]{2,}/gu) ?? []) {
    values.add(token);
    if (/^\p{Script=Han}/u.test(token)) {
      for (let i = 1; i < token.length; i++) values.add(token.slice(i - 1, i + 1));
    } else {
      // Shared path prefixes and extensions alone are not evidence of relevance.
      const filename = token.split('/').at(-1)!;
      if (filename.length > 1) values.add(filename);
      const stem = filename.replace(/\.[a-z0-9]+$/, '');
      if (stem.length > 1) values.add(stem);
    }
  }
  return values;
}

export interface Hit { entry: Entry; match: string }
export class MemoryState {
  readonly entries = new Map<string, Entry>();
  readonly requests = new Map<string, string>();
  readonly generations = new Map<string, string>();
  private readonly index = new Map<string, Set<string>>();
  private readonly pinned = new Set<string>();
  private readonly labels = new Map<string, string[]>();
  validBytes = 0;

  apply(event: Event) {
    if (!event.signature || !event.request || this.requests.has(event.request) ||
        !Array.isArray(event.entries) || ![1, 2].includes(event.entries.length)) {
      throw new MemoryError('记忆日志事件异常，已停止使用');
    }
    for (const next of event.entries) {
      const old = this.entries.get(next.id);
      if (next.revision !== (old?.revision ?? 0) + 1 || (old && old.root !== next.root) ||
          !['candidate','active','retired','rejected','superseded'].includes(next.status) ||
          !['decision','lesson','constraint','dead_end'].includes(next.type) ||
          typeof next.content !== 'string' || !next.content || next.content.length > 1200 ||
          !Array.isArray(next.files) || !Array.isArray(next.topics) ||
          (next.pinned && (next.type !== 'constraint' || next.status !== 'active')) ||
          !next.root || !next.id) throw new MemoryError('记忆日志版本异常，已停止使用');
      if (old?.status === 'active') {
        this.generations.set(old.root, event.signature);
        this.keys(old).forEach(t => this.index.get(t)?.delete(old.id));
        this.pinned.delete(old.id);
        this.labels.delete(old.id);
      }
      this.entries.set(next.id, next);
      if (next.status === 'active') {
        if (next.pinned) this.pinned.add(next.id);
        this.labels.set(next.id, [...next.files, ...next.topics].map(key));
        for (const t of this.keys(next)) {
          if (!this.index.has(t)) this.index.set(t, new Set());
          this.index.get(t)!.add(next.id);
        }
      }
    }
    this.requests.set(event.request, event.signature);
  }

  private keys(e: Entry) {
    return terms([e.content, e.reason, e.invalidationCondition, ...e.topics, ...e.files].join(' '));
  }

  list(root: string) {
    return [...this.entries.values()].filter(e => e.root === root).reverse();
  }

  search(root: string, query: string, limit = 5): Hit[] {
    const matches = new Map<string, number>();
    const words = terms(query.slice(0, 2000));
    const normalized = key(query.slice(0, 2000));
    const threshold = words.size > 2 ? 2 : 1;
    for (const word of words) {
      const ids = this.index.get(word);
      if (!ids) continue;
      for (const id of ids) {
        const e = this.entries.get(id)!;
        if (e.root === root && !e.pinned) matches.set(id, (matches.get(id) ?? 0) + 1);
      }
    }
    const ranked: (Hit & { score: number })[] = [];
    for (const [id, count] of matches) {
      const entry = this.entries.get(id)!;
      const exact = this.labels.get(id)?.find(t => normalized.includes(t));
      if (!exact && count < threshold) continue;
      const score = count + (exact ? 1000 : 0);
      let i = 0;
      while (i < ranked.length && (ranked[i]!.score > score ||
        (ranked[i]!.score === score && ranked[i]!.entry.updatedAt >= entry.updatedAt))) i++;
      if (i >= limit) continue;
      ranked.splice(i, 0, { entry, score, match: exact || '关键词匹配' });
      if (ranked.length > limit) ranked.pop();
    }
    const pins = [...this.pinned].map(id => this.entries.get(id)!).filter(e => e.root === root);
    return [...pins.map(entry => ({ entry, match: '常驻' })),
      ...ranked];
  }
}

export function memoryLog(cwd: string) {
  return join(cwd, dataDirName(cwd), 'memory', 'events.jsonl');
}

export function readMemories(cwd: string): MemoryState {
  const file = memoryLog(cwd);
  const version = stamp(file);
  const cached = cache.get(file);
  if (cached?.stamp === version) return cached.state;
  const state = new MemoryState();
  if (version) {
    const log = readFileSync(file);
    // A single line commits the entire transition, including both sides of a replacement.
    state.validBytes = log.lastIndexOf(10) + 1;
    for (const line of log.subarray(0, state.validBytes).toString().split('\n')) {
      if (line) state.apply(JSON.parse(line));
    }
  }
  cache.set(file, { stamp: version, state });
  return state;
}

export function changeMemory(cwd: string, root: string, input: MemoryInput, source?: Evidence) {
  const file = memoryLog(cwd);
  const { action, requestId } = input;
  if (typeof requestId !== 'string' || !/^[\w-]{8,100}$/.test(requestId)) throw new MemoryError('请求编号无效');
  return withMemoryLock(file, () => {
    const state = readMemories(cwd);
    const request = digest([root, requestId]);
    const signature = digest([root, input, source]);
    const retry = state.requests.get(request);
    if (retry === signature) return false;
    if (retry) throw new MemoryError('同一请求不能变更内容');
    const old = input.id ? state.entries.get(input.id) : undefined;
    const create = action === 'create' || action === 'propose';
    if (!create && (!old || old.root !== root || old.revision !== input.revision ||
      !(old.status === 'candidate' ? ['confirm','reject'] : old.status === 'active' ? ['edit','replace','retire'] : []).includes(action))) {
      throw new MemoryError('记忆状态已变化，请刷新后重试');
    }
    if (create && input.id) throw new MemoryError('新记忆不能指定编号');
    const updatedAt = Date.now();
    const entries: Entry[] = [];
    if (action === 'reject' || action === 'retire') {
      entries.push({ ...old!, status: action === 'reject' ? 'rejected' : 'retired', pinned: false,
        revision: old!.revision + 1, updatedAt });
    } else {
      const replace = action === 'replace';
      const base = replace ? undefined : old;
      const type = input.type ?? old?.type ?? 'decision';
      const content = clean(input.content ?? base?.content, 1200);
      if (!content || !['constraint','decision','lesson','dead_end'].includes(type)) throw new MemoryError('记忆类型或正文无效');
      const status = action === 'propose' ? 'candidate' : 'active';
      const pinned = status === 'active' && type === 'constraint' && (input.pinned ?? base?.pinned) === true;
      let total = pinned ? memoryLine(type, content).length + 1 : 0;
      for (const e of state.entries.values()) {
        if (e.root !== root || e.id === old?.id) continue;
        if (key(e.content) === key(content) && (status === 'candidate' || e.status === 'active')) {
          if (status === 'candidate') return false;
          throw new MemoryError('同一范围已有相同记忆');
        }
        if (e.status === 'active' && e.pinned) total += memoryLine(e.type, e.content).length + 1;
      }
      if (total > 1500) throw new MemoryError('常驻约束合计不能超过 1500 字符，请先取消其他常驻项');
      const next: Entry = {
        id: base?.id ?? randomUUID(), revision: (base?.revision ?? 0) + 1, updatedAt, type, content, root,
        ...(type === 'dead_end' ? {
          invalidationCondition: clean(input.invalidationCondition ?? base?.invalidationCondition ?? '', 240),
          deadEndRef: cleanRef(input.deadEndRef ?? base?.deadEndRef),
        } : {}),
        reason: clean(input.reason ?? base?.reason ?? '', 500),
        topics: tags(input.topics ?? base?.topics ?? []), files: tags(input.files ?? base?.files ?? []),
        source: source ?? base?.source, replaces: replace ? old!.id : base?.replaces, pinned, status,
      };
      if (replace) entries.push({ ...old!, revision: old!.revision + 1, pinned: false, status: 'superseded',
        replacedBy: next.id, updatedAt });
      if (next.source && status === 'active') {
        next.source = { ...next.source };
        if (!readEvidence(cwd, next.source, true)) throw new MemoryError('来源已失效，请核对原文后重新创建');
      }
      entries.push(next);
    }
    const event = { request, signature, entries };
    const line = JSON.stringify(event) + '\n';
    if (existsSync(file) && statSync(file).size !== state.validBytes) truncateSync(file, state.validBytes);
    const fd = openSync(file, 'a', 0o600);
    try {
      writeFileSync(fd, line);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    state.apply(event);
    state.validBytes += Buffer.byteLength(line);
    cache.set(file, { state, stamp: stamp(file) });
    return true;
  });
}

function memoryLine(type: MemoryType, content: string, entry?: Entry) {
  if (type === 'dead_end') {
    const quote = (text: string, limit: number) => {
      const flat = text.replace(/\s+/g, ' ');
      let out = JSON.stringify(flat);
      if (out.length > limit) {
        let end = limit - 4;
        while (JSON.stringify(flat.slice(0, end)).length > limit - 1) end -= 8;
        out = JSON.stringify(flat.slice(0, end) + '…');
      }
      return out;
    };
    return '死胡同（勿重走） ' + quote(content, 650) + ' · 失败原因 ' + quote(entry?.reason || '未记录', 450) +
      ' · 仅当此条件成立才可重试 ' + quote(entry?.invalidationCondition || '先重新确认失败前提已变化', 240);
  }
  return ({ decision: '决策', lesson: '经验', constraint: '约束' })[type] + ' ' + JSON.stringify(content);
}

export function recallMemories(cwd: string, root: string, query: string) {
  let remaining = 1500;
  const hits = [];
  for (const { entry, match } of readMemories(cwd).search(root, query)) {
    const { id, revision, pinned, source } = entry;
    const line = memoryLine(entry.type, entry.content, entry);
    if (!pinned && line.length + 1 > remaining) continue;
    if (source && !readEvidence(cwd, source)) continue;
    if (!pinned) remaining -= line.length + 1;
    // Keep file paths and labels out of persistent turn diagnostics.
    hits.push({ id, revision, pinned, line, match: entry.type === 'dead_end' ? '死胡同' : pinned ? '常驻' : match === '关键词匹配' ? match : '主题或文件匹配' });
  }
  return hits;
}

export function suggestMemory(message: Message): Pick<MemoryInput, 'content'|'type'|'files'> | undefined {
  if (message.phase || message.meta?.quote || message.meta?.roomMessageId || message.meta?.status || message.meta?.delivery || message.meta?.inboxTargets) return;
  if (message.role === 'user') {
    const text = message.content.trim();
    if (text.length > 300 || /[\n?？>]|代码块|假如|如果|不要记住|不用记|无需记|[「“\x60]/.test(text)) return;
    const instruction = text.replace(/^(?:@\S+\s+)?(?:请)?/, '');
    if (/^(?:记住|以后统一|今后默认|以后都要)/.test(instruction)) {
      const content = instruction.replace(/^记住[：:，, ]*/, '').trim();
      if (content.length >= 4) return { content, type: 'decision' };
    }
  }
  if (message.role === 'agent' && Array.isArray(message.meta?.commitNotes)) {
    const note = message.meta.commitNotes[0];
    if (note?.summary && Array.isArray(note.files)) {
      return { content: note.summary, type: 'lesson', files: note.files.slice(0, 12).map((f: {path: string}) => f.path) };
    }
  }
}
