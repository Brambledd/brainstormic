import { appendFileSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { BrainstormRoom } from '../src/core/room.js';
import { SessionStore } from '../src/core/store.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { changeMemory } from '../src/core/memory-store.js';
import { parseImages, saveImages } from '../src/core/images.js';
import { parseAttachments, saveAttachments } from '../src/core/attachments.js';
import type { AgentAdapter, AgentConfig, AdapterInvokeRequest } from '../src/core/types.js';

const dirs: string[] = [];
function temp() {
  const path = mkdtempSync(join(tmpdir(), 'bs-answers-'));
  dirs.push(path);
  return path;
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const agents: AgentConfig[] = ['alpha','beta','third'].map(id => ({
  id, name: id, adapter: 'codex', aliases: ['@' + id], role: 'review', enabled: true,
}));

function fixture(text: (i: number) => string) {
  const calls: AdapterInvokeRequest[] = [];
  const adapter: AgentAdapter = {
    kind: 'codex', capabilities: { supportsReadOnly: true, supportsNativeResume: true },
    async checkAvailable() { return { ok: true }; },
    async *invoke(req) {
      const i = calls.push(req);
      yield { type: 'session_init', sessionId: req.sessionId || 'thread-' + i };
      yield { type: 'text_delta', text: text(i) };
      yield { type: 'done' };
    },
  };
  const cwd = temp();
  const room = new BrainstormRoom({ cwd, adapters: new Map([['codex',adapter]]),
    config: { ...DEFAULT_CONFIG, permissionMode: 'full', allowEdit: true, agents } });
  return { calls, room, cwd };
}

it('freezes the question, keeps its uploads, does not resume or replace primary and never relays', async () => {
  const { calls, room, cwd } = fixture(i => ['old-thread','SECRET-ANSWER','second-view\n@third never-run','ok'][i-1]!);
  await room.sendUserMessage('@beta baseline');
  const images = saveImages(cwd, parseImages(['data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=']));
  const files = saveAttachments(cwd, parseAttachments([{name:'test.txt',mime:'text/plain',data:'YQ=='}]));
  await room.sendUserMessage('@alpha original-question', undefined, undefined, images, files);
  const q = room.getMessages().findLast(m => m.role === 'user')!;
  const first = room.getMessages().at(-1)!;
  expect(() => room.reanswer(q.seq, 'alpha')).toThrow();
  expect(() => room.reanswer(1, 'third')).toThrow();
  await room.reanswer(q.seq, 'beta');
  expect(calls).toHaveLength(3);
  expect(calls[2]!.prompt).toContain('original-question');
  expect(calls[2]!.prompt).not.toContain('SECRET-ANSWER');
  expect(calls[2]!.prompt).toContain('test.txt');
  expect(calls[2]!.images).toHaveLength(1);
  expect(calls[2]!.sessionId).toBeUndefined();
  expect(calls[2]!.permissionMode).toBe('read-only');
  expect(room.getMessages().at(-1)?.meta).toMatchObject({
    sessionSlot:'blind-reanswer', replyToSeq:q.seq, independentReanswer:true, blindToSeqs:[first.seq],
  });
  expect(q.targets).toEqual(['alpha']);
  await room.sendUserMessage('@beta now synthesize');
  expect(calls[3]!.sessionId).toBe('thread-1');
  expect(calls[3]!.prompt).toContain('SECRET-ANSWER');
  expect(calls[3]!.prompt).toContain('second-view');
});

it('compares only same-question replies in a disposable read-only context with cached and fallback views', async () => {
  const { calls, room, cwd } = fixture(i => i === 3 ? JSON.stringify({
    consensus:['A'], divergences:[{topic:'存储',positions:[
      {seq:2,agentId:'fake',stance:'memory'}, {seq:3,stance:'disk',tradeoff:'slow'},
    ]}],
  }) : 'plain-' + i);
  await room.sendUserMessage('@alpha question');
  await room.reanswer(1, 'beta');
  const compare = await room.compareReplies(1,[3,2]);
  expect(compare.key).toBe('1:2,3');
  expect(compare.divergences[0]?.positions[0]?.agentId).toBe('alpha');
  expect(calls[2]!.cwd).not.toBe(cwd);
  expect(calls[2]!.sessionId).toBeUndefined();
  expect(calls[2]!.permissionMode).toBe('read-only');
  expect(await room.compareReplies(1,[2,3])).toBe(compare);
  expect(calls).toHaveLength(3);
  expect((await room.compareReplies(1,[2,3], 'third', true)).fallbackMarkdown).toBe('plain-4');
  expect(room.getMessages()).toHaveLength(3);
  await room.sendUserMessage('@third new question');
  await expect(room.compareReplies(1,[2,5])).rejects.toThrow();
  await expect(room.compareReplies(1,[2,2])).rejects.toThrow();
});

it('allows a new attempt after failure, never compares the failed answer', async () => {
  const { room } = fixture(i => i === 2 ? '' : 'reply');
  await room.sendUserMessage('@alpha test');
  await room.reanswer(1, 'beta');
  await expect(room.compareReplies(1,[2,3])).rejects.toThrow();
  await room.reanswer(1, 'beta');
  expect(room.getMessages().at(-1)?.content).toBe('reply');
});

it('searches only visible journals, exact AND terms, active root memories and intact non-summary text', async () => {
  const cwd = temp();
  const store = new SessionStore(cwd);
  const content = '中文 <img onerror=alert(1)> Hook';
  for (const id of ['root','branch','hidden']) {
    store.createSession({ id, cwd, title: content, createdAt:1, updatedAt:2,
      ...(id === 'branch' ? { forkedFrom: { sessionId:'root', seq:1, title:'root' } } : {}) });
    appendFileSync(store.getSessionPath(id), '{broken\n');
    for (const seq of [1,2,3,4,5]) store.appendMessage(id, {
      id: id + seq, seq, role:'agent', senderId:'alpha', senderName:'Alpha', timestamp:seq, content: seq===5 ? 'Hook' : content,
      phase:seq===2 ? 'session:compaction' : undefined, meta:seq===3 ? {status:'canceled'} : seq===4 ? {status:'failed'} : {},
    });
  }
  changeMemory(cwd,'primary',{ action:'create', requestId:'request1', content });
  changeMemory(cwd,'primary',{ action:'propose', requestId:'request2', content:'中文 hook other' });
  changeMemory(cwd,'wt',{ action:'create', requestId:'request3', content:'中文 hook worktree' });
  const result = await store.searchWorkspace('hOoK 中文', {visible:id=>id!=='hidden'});
  expect(result.messages).toHaveLength(2);
  expect(result.messages.every(m => m.seq === 1 && m.hasLineage && m.snippet === content)).toBe(true);
  expect(result.sessions).toHaveLength(2);
  expect(result.memories.map(m=>m.content)).toEqual([content]);
  expect((await store.searchWorkspace('中')).messages).toEqual([]);
  const other = temp();
  symlinkSync(join(cwd,'.brainstormic'), join(other,'.brainstormic'), process.platform === 'win32' ? 'junction' : 'dir');
  expect((await new SessionStore(other).searchWorkspace('中文')).messages).toEqual([]);
});
