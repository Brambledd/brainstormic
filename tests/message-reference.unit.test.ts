import { expect, it, vi } from 'vitest';
import type { BrainstormRoom } from '../src/core/room.js';
import type { RoomMessenger } from '../src/web/room-messenger.js';
import { resolveQuote } from '../src/web/message-reference.js';

const origin = { workspaceId: 'ws-other', sessionId: 'source', messageId: 'shared-id' };
const mail = {} as RoomMessenger;
function room(content: string, status = 'completed', role = 'agent') {
  return {
    getConfig: () => ({ contextBudgetChars: 1000 }),
    getMessages: () => [{ id: origin.messageId, role, seq: 7, senderName: '甲', senderId: 'a',
      content, meta: { status } }],
  } as unknown as BrainstormRoom;
}
const target = room('同 ID 的本地消息');

it('resolves a foreign answer by scope, ignoring client attribution and preview', () => {
  const lookup = vi.fn(() => ({ room: room('原始回答'), label: '项目 · 来源室' }));
  const quote = resolveQuote(target, { kind: 'full', origin, senderName: '假名', seq: 42, excerpt: '预览' }, '问题', mail, lookup);
  expect(lookup).toHaveBeenCalledWith('ws-other', 'source');
  expect(quote).toMatchObject({ origin, excerpt: '原始回答', senderName: '跨室 · 项目 · 来源室 · 甲', seq: 7 });
  expect(quote).not.toHaveProperty('messageId');
});

it('quotes a user message only in full from the specified foreign room', () => {
  const user = room('来源室问题', 'completed', 'user');
  const lookup = () => ({ room: user, label: '来源室' });
  const input = { kind: 'full', origin, excerpt: '伪造内容' };
  expect(resolveQuote(target, input, '追问', mail, lookup)).toMatchObject({
    origin, kind: 'full', excerpt: '来源室问题', senderName: '跨室 · 来源室 · 甲',
  });
  expect(() => resolveQuote(target, { ...input, kind: 'selection' }, '追问', mail, lookup)).toThrow(/失效/);
  expect(() => resolveQuote(user, { kind: 'full', messageId: origin.messageId }, '追问', mail, lookup)).toThrow(/失效/);
  for (const source of [room('系统消息', 'completed', 'system'), room('已中止', 'canceled', 'user')]) {
    expect(() => resolveQuote(target, input, '追问', mail, () => ({ room: source, label: '来源室' }))).toThrow(/失效/);
  }
});

it('retains user selections and applies the destination budget to full answers', () => {
  const lookup = () => ({ room: room('开始' + 'x'.repeat(2000) + '结束'), label: '来源室' });
  const selection = { kind: 'selection', origin, excerpt: '选中文字' };
  expect(resolveQuote(target, selection, '问题', mail, lookup)).toMatchObject(selection);
  const full = resolveQuote(target, { kind: 'full', origin }, '问题', mail, lookup);
  expect(full?.truncated).toBe(true);
  expect(full?.excerpt).toMatch(/^开始[\s\S]+结束$/);
  expect(full!.excerpt.length).toBeLessThan(800);
});

it('rejects ambiguous, stale and incomplete references without falling back to local content', () => {
  const lookup = () => ({ room: room('失败消息', 'failed'), label: '来源室' });
  const quote = { kind: 'full', origin };
  expect(() => resolveQuote(target, { ...quote, messageId: origin.messageId }, '问题', mail, lookup)).toThrow(/来源无效/);
  expect(() => resolveQuote(target, quote, '问题', mail, lookup)).toThrow(/失效/);
  expect(() => resolveQuote(target, quote, '问题', mail, () => { throw Error('来源室已删除'); })).toThrow(/已删除/);
});
