import { describe, expect, it } from 'vitest';
import { parseA2AMentions, parseUserMentions } from '../src/core/mention.js';
import { deriveSessionTitle, deriveTitleFromMessages, isLowSignalGreeting } from '../src/core/store.js';
import type { AgentConfig, Message } from '../src/core/types.js';
import { matchMentionTrigger } from '../src/web/public/mention-trigger.js';

// Mirrors a room whose handles are not ASCII (the bundled UI allows any handle text)
const agents: AgentConfig[] = [
  { id: 'agy-2', name: '氖基米', adapter: 'agy', aliases: ['@氖基米'], role: '收敛', enabled: true },
  { id: 'claude-2', name: '旮旯吗', adapter: 'claude', aliases: ['@旮旯吗', '@glm'], role: '实践', enabled: true },
];

const userMessage = (seq: number, content: string): Message => ({
  id: String(seq),
  seq,
  role: 'user',
  senderId: 'user',
  senderName: 'You',
  content,
  timestamp: seq,
});

describe('non-ASCII @handles', () => {
  it('strips non-ASCII handles when deriving titles and detecting greetings', () => {
    expect(deriveSessionTitle('@氖基米 分析我们当前项目')).toBe('分析我们当前项目');
    expect(deriveSessionTitle('@旮旯吗 @glm 评审这个方案')).toBe('评审这个方案');
    expect(isLowSignalGreeting('@氖基米 你好')).toBe(true);
    // An email address is not a handle
    expect(deriveSessionTitle('邮箱 foo@bar.com 请勿当作句柄处理')).toContain('foo@bar.com');
  });

  it('moves the session title on from a greeting addressed to a non-ASCII handle', () => {
    const title = deriveTitleFromMessages([userMessage(1, '@氖基米 你好'), userMessage(2, '请分析当前项目的架构')]);
    expect(title).toBe('请分析当前项目的架构');
  });

  it('keeps the @ autocomplete open while a non-ASCII handle is being typed', () => {
    expect(matchMentionTrigger('@')).toEqual({ query: '', start: 0 });
    expect(matchMentionTrigger('@氖')).toEqual({ query: '氖', start: 0 });
    expect(matchMentionTrigger('请 @氢基')).toEqual({ query: '氢基', start: 2 });
    expect(matchMentionTrigger('(@gl')).toEqual({ query: 'gl', start: 1 });

    // Finished tokens, punctuation and email addresses do not open the popover
    expect(matchMentionTrigger('@codex ')).toBeNull();
    expect(matchMentionTrigger('@氖基米，请')).toBeNull();
    expect(matchMentionTrigger('邮箱 a@b')).toBeNull();
    expect(matchMentionTrigger('')).toBeNull();
  });

  it('routes mentions without demanding a space after a CJK handle', () => {
    // Chinese prose has no word spacing, so `@旮旯吗看看` must still reach 旮旯吗.
    // This pins the routing grammar on purpose: tightening `endsOnBoundary` would
    // silently drop passes like these, which models write all the time.
    expect(parseA2AMentions('@旮旯吗看看这个边界', agents, 'agy-2')).toEqual(['claude-2']);
    expect(parseUserMentions('请@氖基米回答', agents).targets).toEqual(['agy-2']);

    // …while an ASCII continuation still blocks a false match on a longer handle
    expect(parseA2AMentions('@glm2 不是这个句柄', agents, 'agy-2')).toEqual([]);
  });
});
