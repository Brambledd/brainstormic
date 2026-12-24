import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { assembleTurnPrompts } from '../src/core/context.js';
import {
  buildBranchRefSnapshot,
  buildSessionLineageTree,
  computeExactBranchDivergence,
  formatUserMessagePayload,
} from '../src/core/lineage.js';
import { BrainstormRoom } from '../src/core/room.js';
import { SessionStore } from '../src/core/store.js';
import type {
  AdapterInvokeRequest,
  AgentAdapter,
  AgentEvent,
  BrainstormConfig,
  Message,
  MessageBranchRef,
} from '../src/core/types.js';
import { startWebServer } from '../src/web/server.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeMsg(seq: number, role: 'user' | 'agent' | 'system', content: string, extra?: Partial<Message>): Message {
  return {
    id: extra?.id ?? `msg-${seq}-${Math.random().toString(36).slice(2, 7)}`,
    seq,
    role,
    senderId: extra?.senderId ?? (role === 'user' ? 'user' : role === 'system' ? 'system' : 'codex'),
    senderName: extra?.senderName ?? (role === 'user' ? 'You' : role === 'system' ? 'System' : 'astra'),
    content,
    timestamp: extra?.timestamp ?? 1_700_000_000_000 + seq * 1000,
    ...(extra?.phase ? { phase: extra.phase } : {}),
    ...(extra?.meta ? { meta: extra.meta } : {}),
  };
}

function seedRoot(store: SessionStore, cwd: string, count: number, id = 'root-1'): string {
  store.createSession({
    id,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    cwd,
    title: '主线',
    titlePinned: true,
  });
  for (let seq = 1; seq <= count; seq += 1) {
    store.appendMessage(
      id,
      makeMsg(seq, seq % 2 === 1 ? 'user' : 'agent', `主线消息 #${seq}`, { id: `${id}-m-${seq}` }),
    );
  }
  return id;
}

function makeMockAdapter(
  onInvoke: (req: AdapterInvokeRequest) => Promise<string> | string,
  options?: { supportsMidTurnInbox?: boolean },
): AgentAdapter {
  return {
    kind: 'codex',
    capabilities: {
      supportsReadOnly: true,
      supportsMidTurnInbox: options?.supportsMidTurnInbox ?? true,
      supportsNativeResume: false,
    },
    async checkAvailable() {
      return { ok: true, version: 'mock' };
    },
    async *invoke(req: AdapterInvokeRequest): AsyncIterable<AgentEvent> {
      const reply = await onInvoke(req);
      yield { type: 'text_delta', text: reply };
      yield { type: 'done', finalText: reply };
    },
  };
}

function makeTwoAgentConfig(budgetChars = 24_000): BrainstormConfig {
  return {
    ...DEFAULT_CONFIG,
    contextBudgetChars: budgetChars,
    agents: [
      {
        ...DEFAULT_CONFIG.agents[0]!,
        id: 'alpha',
        name: 'Alpha',
        handle: '@alpha',
        adapter: 'codex',
        enabled: true,
      },
      {
        ...DEFAULT_CONFIG.agents[1]!,
        id: 'beta',
        name: 'Beta',
        handle: '@beta',
        adapter: 'codex',
        enabled: true,
      },
    ],
  };
}

describe('Session lineage tree, exact LCA, and cross-branch reference', () => {
  it('handles sibling, parent-child, multi-level backtrack forks, short source, deleted parent, and rejects invalid lineage', () => {
    const dir = makeTempDir('bs-lin-lca-');
    const store = new SessionStore(dir);
    const rootId = seedRoot(store, dir, 100, 'root');

    // A forks from root at #100, then A2 backtrack-forks from A at #20!
    const recA = store.forkSession(rootId, 100, { sessionId: 'branch-a', title: '分支 A' })!;
    store.appendMessage(recA.meta.id, makeMsg(101, 'user', 'A 独有设计 101', { id: 'a-101' }));
    store.appendMessage(recA.meta.id, makeMsg(102, 'agent', 'A 独有方案 102', { id: 'a-102' }));

    const recA2 = store.forkSession(recA.meta.id, 20, { sessionId: 'branch-a2', title: '回切分支 A2' })!;
    store.appendMessage(recA2.meta.id, makeMsg(21, 'user', 'A2 回切探索 21', { id: 'a2-21' }));
    store.appendMessage(recA2.meta.id, makeMsg(22, 'agent', 'A2 踩坑结论 22', { id: 'a2-22' }));

    // B forks from root at #80
    const recB = store.forkSession(rootId, 80, { sessionId: 'branch-b', title: '分支 B' })!;
    store.appendMessage(recB.meta.id, makeMsg(81, 'user', 'B 独有探索 81', { id: 'b-81' }));

    // Short root (30 msgs) forked with upToSeq = 75 -> actual shared prefix is #30
    const shortRootId = seedRoot(store, dir, 30, 'short-root');
    const recS1 = store.forkSession(shortRootId, 75, { sessionId: 'short-1', title: '短分支 1' })!;
    store.appendMessage(recS1.meta.id, makeMsg(31, 'user', '短分支 1 新增 31', { id: 's1-31' }));
    const recS2 = store.forkSession(shortRootId, 75, { sessionId: 'short-2', title: '短分支 2' })!;
    store.appendMessage(recS2.meta.id, makeMsg(31, 'user', '短分支 2 新增 31', { id: 's2-31' }));

    const summaries = store.listSessions(500);

    // 1. Ordinary siblings A vs B -> LCA is #80
    const divAB = computeExactBranchDivergence({
      current: store.loadSession('branch-b')!,
      source: store.loadSession('branch-a')!,
      allSessions: summaries,
    });
    expect(divAB.lcaSessionId).toBe('root');
    expect(divAB.lcaSeq).toBe(80);
    expect(divAB.deltaMessages.map((m) => m.seq)).toEqual(
      Array.from({ length: 22 }, (_, i) => 81 + i),
    );

    // 2. Multi-level backtrack fork A2 (#20 from A) vs B (#80 from root) -> LCA MUST be #20, NOT #80!
    const divA2B = computeExactBranchDivergence({
      current: store.loadSession('branch-b')!,
      source: store.loadSession('branch-a2')!,
      allSessions: summaries,
    });
    expect(divA2B.lcaSessionId).toBe('root');
    expect(divA2B.lcaSeq).toBe(20);
    expect(divA2B.deltaMessages.map((m) => m.seq)).toEqual([21, 22]);

    // 3. Parent vs Child (B referencing Root -> Root's #81..#100)
    const divRootFromB = computeExactBranchDivergence({
      current: store.loadSession('branch-b')!,
      source: store.loadSession('root')!,
      allSessions: summaries,
    });
    expect(divRootFromB.lcaSeq).toBe(80);
    expect(divRootFromB.fromSeq).toBe(81);
    expect(divRootFromB.toSeq).toBe(100);

    // 4. Short source forked with out-of-range seq 75 -> verified prefix caps at #30
    const divShort = computeExactBranchDivergence({
      current: store.loadSession('short-2')!,
      source: store.loadSession('short-1')!,
      allSessions: summaries,
    });
    expect(divShort.lcaSeq).toBe(30);
    expect(divShort.deltaMessages.map((m) => m.id)).toEqual(['s1-31']);

    // 5. Unrelated trees rejected
    expect(() =>
      computeExactBranchDivergence({
        current: store.loadSession('branch-b')!,
        source: store.loadSession('short-1')!,
        allSessions: summaries,
      }),
    ).toThrow(/不属于同一分叉谱系/);

    // 6. Deleted parent keeps placeholder node & still allows verified sibling reference
    expect(store.deleteSession('root')).toBe(true);
    const afterDelete = store.listSessions(500);
    const tree = buildSessionLineageTree(afterDelete, 'branch-b');
    const placeholder = tree.nodes.find((n) => n.id === 'root');
    expect(placeholder?.missing).toBe(true);
    expect(tree.nodes.some((n) => n.id === 'branch-a2')).toBe(true);

    const divAfterDelete = computeExactBranchDivergence({
      current: store.loadSession('branch-b')!,
      source: store.loadSession('branch-a2')!,
      allSessions: afterDelete,
    });
    expect(divAfterDelete.lcaSeq).toBe(20);
    expect(divAfterDelete.deltaMessages.map((m) => m.seq)).toEqual([21, 22]);
  });

  it('excludes compaction summaries, system messages, and failed/canceled replies without re-injecting pre-fork history', () => {
    const dir = makeTempDir('bs-lin-compact-');
    const store = new SessionStore(dir);
    const rootId = seedRoot(store, dir, 6, 'root');
    const recA = store.forkSession(rootId, 6, { sessionId: 'a', title: '分支 A' })!;
    const recB = store.forkSession(rootId, 6, { sessionId: 'b', title: '分支 B' })!;

    store.appendMessage(recA.meta.id, makeMsg(7, 'system', '系统内部状态', { id: 'a-7' }));
    store.appendMessage(
      recA.meta.id,
      makeMsg(8, 'agent', '【历史压缩摘要：主线消息 #1~#6 秘密】', {
        id: 'a-8',
        phase: 'session:compaction',
        meta: { compactionOutput: true },
      }),
    );
    store.appendMessage(recA.meta.id, makeMsg(9, 'agent', '失败输出不应带入', { id: 'a-9', meta: { status: 'failed' } }));
    store.appendMessage(recA.meta.id, makeMsg(10, 'agent', '取消输出不应带入', { id: 'a-10', meta: { status: 'canceled' } }));
    store.appendMessage(recA.meta.id, makeMsg(11, 'user', 'A 的真实需求', { id: 'a-11' }));
    store.appendMessage(recA.meta.id, makeMsg(12, 'agent', 'A 的真实小设计', { id: 'a-12' }));

    const div = computeExactBranchDivergence({
      current: store.loadSession(recB.meta.id)!,
      source: store.loadSession(recA.meta.id)!,
      allSessions: store.listSessions(500),
    });
    expect(div.deltaMessages.map((m) => m.seq)).toEqual([11, 12]);
    const ref = buildBranchRefSnapshot({
      targetSessionId: recB.meta.id,
      sourceSessionId: recA.meta.id,
      divergence: div,
      promptText: '融合一下设计',
      contextBudgetChars: 24_000,
    });
    expect(ref.snapshot).toContain('A 的真实小设计');
    expect(ref.snapshot).not.toContain('历史压缩摘要');
    expect(ref.snapshot).not.toContain('主线消息 #1');
    expect(ref.snapshot).not.toContain('失败输出');
    expect(ref.snapshot).not.toContain('取消输出');
  });

  it('respects dynamic budget, avoids recursive snapshot bloat on A<->B, and collapses historical refs in context.ts', () => {
    const dir = makeTempDir('bs-lin-budget-');
    const store = new SessionStore(dir);
    const rootId = seedRoot(store, dir, 4, 'root');
    const recA = store.forkSession(rootId, 4, { sessionId: 'a', title: '分支 A' })!;
    const recB = store.forkSession(rootId, 4, { sessionId: 'b', title: '分支 B' })!;

    // Populate A with 8 large messages + an embedded historical branchRef/quote that must NOT be recursively expanded
    for (let seq = 5; seq <= 12; seq += 1) {
      store.appendMessage(
        recA.meta.id,
        makeMsg(seq, seq % 2 === 1 ? 'user' : 'agent', `A-第${seq}条:` + 'X'.repeat(1800), {
          id: `a-${seq}`,
          meta: {
            quote: { excerpt: 'OLD_QUOTE_SHOULD_NOT_EXPAND' },
            branchRef: {
              targetSessionId: 'a',
              sourceSessionId: 'b',
              sourceTitle: '分支 B',
              lcaSessionId: 'root',
              lcaSeq: 4,
              fromSeq: 5,
              toSeq: 5,
              throughSeq: 5,
              throughMessageId: 'b-5',
              messageCount: 1,
              includedCount: 1,
              snapshot: 'RECURSIVE_SNAPSHOT_SHOULD_NOT_EXPAND',
            },
          },
        }),
      );
    }

    const div = computeExactBranchDivergence({
      current: store.loadSession(recB.meta.id)!,
      source: store.loadSession(recA.meta.id)!,
      allSessions: store.listSessions(500),
    });

    // Small context budget (4000 -> messageCharLimit = 1800) must dynamically cap and keep newest complete turns
    const refSmall = buildBranchRefSnapshot({
      targetSessionId: 'b',
      sourceSessionId: 'a',
      divergence: div,
      promptText: '取最近设计',
      contextBudgetChars: 4_000,
    });
    expect(refSmall.truncated).toBe(true);
    expect(refSmall.toSeq).toBe(12);
    expect(refSmall.snapshot.length).toBeLessThanOrEqual(1800);
    expect(refSmall.snapshot).toContain('A-第12条');
    expect(refSmall.snapshot).not.toContain('RECURSIVE_SNAPSHOT_SHOULD_NOT_EXPAND');
    expect(refSmall.snapshot).not.toContain('OLD_QUOTE_SHOULD_NOT_EXPAND');

    // Tiny budget where prompt eats all space throws 409 cleanly
    expect(() =>
      buildBranchRefSnapshot({
        targetSessionId: 'b',
        sourceSessionId: 'a',
        divergence: div,
        promptText: 'P'.repeat(700),
        contextBudgetChars: 900,
      }),
    ).toThrow(/剩余上下文预算不足/);

    // Verify context.ts expands full snapshot on active turn (requiredSeqs) and collapses on subsequent turn
    const cfg = makeTwoAgentConfig(24_000);
    const msgs: Message[] = [
      makeMsg(5, 'user', '结合 A 的设计', { id: 'b-5', meta: { branchRef: refSmall } }),
      makeMsg(6, 'agent', '好的已融合', { id: 'b-6', senderId: 'alpha', senderName: 'Alpha' }),
      makeMsg(7, 'user', '继续下一步', { id: 'b-7' }),
    ];

    const turn1 = assembleTurnPrompts({
      agent: cfg.agents[0]!,
      allAgents: cfg.agents,
      messages: msgs.slice(0, 1),
      requiredSeqs: [5],
      budgetChars: 24_000,
      scenario: 'free-pass',
      hasNativeSession: false,
      sessionState: 'fresh',
      lastSeenSeq: 0,
    });
    expect(turn1.prompt).toContain('A-第12条');

    const turn2 = assembleTurnPrompts({
      agent: cfg.agents[0]!,
      allAgents: cfg.agents,
      messages: msgs,
      requiredSeqs: [7],
      budgetChars: 24_000,
      scenario: 'free-pass',
      hasNativeSession: false,
      sessionState: 'fresh',
      lastSeenSeq: 0,
    });
    expect(turn2.prompt).toContain('跨分支参考 · 来源: 分支 A');
    expect(turn2.prompt).not.toContain('A-第12条');
  });

  it('does not create ghost cross-branch edges when a child session forks from a session with branchRef history', () => {
    const dir = makeTempDir('bs-lin-ghost-');
    const store = new SessionStore(dir);
    const rootId = seedRoot(store, dir, 4, 'root');
    const recA = store.forkSession(rootId, 4, { sessionId: 'a', title: '分支 A' })!;
    store.appendMessage(recA.meta.id, makeMsg(5, 'agent', 'A 的设计结论', { id: 'a-5' }));

    const recB = store.forkSession(rootId, 4, { sessionId: 'b', title: '分支 B' })!;
    const div = computeExactBranchDivergence({
      current: store.loadSession('b')!,
      source: store.loadSession('a')!,
      allSessions: store.listSessions(500),
    });
    const ref = buildBranchRefSnapshot({
      targetSessionId: 'b',
      sourceSessionId: 'a',
      divergence: div,
      promptText: '参考 A',
      contextBudgetChars: 24_000,
    });
    store.appendMessage(recB.meta.id, makeMsg(5, 'user', '参考 A', { id: 'b-ref-5', meta: { branchRef: ref } }));

    // C forks from B after B referenced A -> C inherits message `b-ref-5` with `targetSessionId: 'b'`
    store.forkSession('b', 5, { sessionId: 'c', title: '分支 C' });

    const tree = buildSessionLineageTree(store.listSessions(500), 'c');
    expect(tree.crossBranchRefs).toHaveLength(1);
    expect(tree.crossBranchRefs[0]!.from).toBe('a');
    expect(tree.crossBranchRefs[0]!.to).toBe('b');
    expect(tree.crossBranchRefs.some((e) => e.to === 'c')).toBe(false);
  });

  it('delivers branchRef across idle, busy inbox, steer, and goal supervisor without routing @mentions from source snapshot', async () => {
    const dir = makeTempDir('bs-lin-delivery-');
    const cfg = makeTwoAgentConfig(24_000);
    const seenPrompts: Array<{ agentId: string; prompt: string }> = [];
    let enteredHold!: () => void;
    const holdEntered = new Promise<void>((resolve) => {
      enteredHold = resolve;
    });
    let releaseAlpha: (() => void) | null = null;

    const adapter = makeMockAdapter(async (req) => {
      seenPrompts.push({ agentId: req.agent.id, prompt: req.prompt });
      if (req.agent.id === 'alpha' && req.prompt.includes('HOLD_TURN') && !releaseAlpha) {
        const gate = new Promise<void>((resolve) => {
          releaseAlpha = resolve;
        });
        enteredHold();
        await gate;
      }
      return `ack:${req.agent.id}`;
    });
    const adapters = new Map([['codex', adapter]]);
    const room = new BrainstormRoom({ config: cfg, adapters, cwd: dir });

    const branchRef: MessageBranchRef = {
      targetSessionId: room.sessionId,
      sourceSessionId: 'sibling-a',
      sourceTitle: '兄弟分支 A',
      lcaSessionId: 'root',
      lcaSeq: 2,
      fromSeq: 3,
      toSeq: 3,
      throughSeq: 3,
      throughMessageId: 'a-3',
      messageCount: 1,
      includedCount: 1,
      snapshot: '#### #003 Beta\n@beta 这里有源分支提及不应触发当前路由，仅作参考结论XYZ',
    };

    // 1. Idle send targeting ONLY @alpha -> @beta in branchRef.snapshot must NOT be dispatched!
    await room.acceptUserMessage('@alpha 请应用结论', { branchRef }).completion;
    expect(seenPrompts.map((p) => p.agentId)).toEqual(['alpha']);
    expect(seenPrompts[0]!.prompt).toContain('参考结论XYZ');

    // 2. Busy inbox delivery while alpha is running
    const hold = room.acceptUserMessage('@alpha HOLD_TURN');
    await holdEntered;
    const inboxRes = room.acceptUserMessage('@alpha 补充参考', { branchRef, priority: 'urgent' });
    expect(inboxRes.inboxTargets).toEqual(['alpha']);
    releaseAlpha?.();
    await hold.completion;
    await inboxRes.completion;
    // Because mock adapter didn't consume Hook inbox, undelivered auto-relay must deliver branchRef snapshot!
    expect(seenPrompts.some((p) => p.agentId === 'alpha' && p.prompt.includes('补充参考') && p.prompt.includes('参考结论XYZ'))).toBe(true);

    // 3. Full-room steer with branchRef
    seenPrompts.length = 0;
    await room.acceptUserMessage('@alpha 急刹重跑', { mode: 'steer', branchRef }).completion;
    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]!.agentId).toBe('alpha');
    expect(seenPrompts[0]!.prompt).toContain('参考结论XYZ');

    // 4. Unified payload formatting sanity
    const formatted = formatUserMessagePayload('用户自由问题', { branchRef, branchRefMode: 'full' });
    expect(formatted).toContain('兄弟分支 A');
    expect(formatted).toContain('用户自由问题');
  }, 15_000);

  it('serves lineage tree, frozen snapshot anchor preview, idempotent send, and rejects stale/cross-room mutations over HTTP', async () => {
    const dir = makeTempDir('bs-lin-http-');
    const cfg = makeTwoAgentConfig(24_000);
    const invokedPrompts: string[] = [];
    const adapter = makeMockAdapter((req) => {
      invokedPrompts.push(req.prompt);
      return '收到跨分支经验并已落地。';
    });
    const adapters = new Map([['codex', adapter]]);

    const store = new SessionStore(dir);
    const rootId = seedRoot(store, dir, 4, 'root-http');
    const recA = store.forkSession(rootId, 4, { sessionId: 'branch-a-http', title: '分支 A' })!;
    store.appendMessage(recA.meta.id, makeMsg(5, 'user', 'A 探索问题', { id: 'a-http-5' }));
    store.appendMessage(recA.meta.id, makeMsg(6, 'agent', 'A 关键小设计_ALPHA', { id: 'a-http-6' }));

    const recB = store.forkSession(rootId, 4, { sessionId: 'branch-b-http', title: '分支 B' })!;
    store.appendMessage(recB.meta.id, makeMsg(5, 'user', 'B 当前问题', { id: 'b-http-5' }));

    const server = await startWebServer({
      config: cfg,
      cwd: dir,
      host: '127.0.0.1',
      port: 0,
      adapters,
      store,
      existingSession: store.loadSession('branch-b-http')!,
    });

    try {
      // 1. Fetch lineage tree
      const treeRes = await fetch(`${server.url}/api/sessions/lineage`);
      expect(treeRes.status).toBe(200);
      const treeJson = (await treeRes.json()) as any;
      expect(treeJson.ok).toBe(true);
      expect(treeJson.lineage.currentSessionId).toBe('branch-b-http');
      expect(treeJson.lineage.nodes.map((n: any) => n.id).sort()).toEqual(['branch-a-http', 'branch-b-http', 'root-http']);

      // 2. Preview branch A freezes anchor at #6
      const prevRes = await fetch(`${server.url}/api/sessions/lineage/preview?sourceSessionId=branch-a-http`);
      expect(prevRes.status).toBe(200);
      const prevJson = (await prevRes.json()) as any;
      expect(prevJson.preview.lcaSeq).toBe(4);
      expect(prevJson.preview.deltaCount).toBe(2);
      expect(prevJson.preview.throughSeq).toBe(6);
      expect(prevJson.preview.throughMessageId).toBe('a-http-6');

      // 3. While user is typing, branch A appends message #7 -> frozen anchor must exclude #7!
      store.appendMessage('branch-a-http', makeMsg(7, 'agent', 'A_LATER_MSG_SHOULD_NOT_LEAK', { id: 'a-http-7' }));

      // 4. Send with frozen anchor + idempotent clientRequestId
      const reqBody = {
        text: '@alpha 把分支 A 的小设计应用过来',
        sessionId: 'branch-b-http',
        clientRequestId: 'req-lineage-1',
        branchRef: {
          sessionId: 'branch-a-http',
          throughSeq: prevJson.preview.throughSeq,
          throughMessageId: prevJson.preview.throughMessageId,
        },
      };
      const sendRes = await fetch(`${server.url}/api/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reqBody),
      });
      expect(sendRes.status).toBe(202);

      // Idempotent retry returns 202 without duplicating execution
      const retryRes = await fetch(`${server.url}/api/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reqBody),
      });
      expect(retryRes.status).toBe(202);

      // Different payload with same clientRequestId rejected
      const conflictRetry = await fetch(`${server.url}/api/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...reqBody, text: '@alpha 改了正文' }),
      });
      expect(conflictRetry.status).toBe(409);

      // Wait briefly for mock turn completion
      const deadline = Date.now() + 5_000;
      while (invokedPrompts.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(invokedPrompts).toHaveLength(1);
      expect(invokedPrompts[0]).toContain('A 关键小设计_ALPHA');
      expect(invokedPrompts[0]).not.toContain('A_LATER_MSG_SHOULD_NOT_LEAK');

      // 5. Lineage tree now shows dashed cross-branch reference A -> B
      const treeAfter = (await (await fetch(`${server.url}/api/sessions/lineage`)).json()) as any;
      expect(treeAfter.lineage.crossBranchRefs).toHaveLength(1);
      expect(treeAfter.lineage.crossBranchRefs[0].from).toBe('branch-a-http');
      expect(treeAfter.lineage.crossBranchRefs[0].to).toBe('branch-b-http');

      // 6. Tampered/stale anchor rejected with 409; mismatched sessionId rejected with 409 VIEW_CHANGED
      const badAnchor = await fetch(`${server.url}/api/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '@alpha 坏锚点',
          sessionId: 'branch-b-http',
          branchRef: { sessionId: 'branch-a-http', throughSeq: 6, throughMessageId: 'wrong-id' },
        }),
      });
      expect(badAnchor.status).toBe(409);

      const viewChanged = await fetch(`${server.url}/api/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '@alpha 切房保护',
          sessionId: 'branch-a-http',
          branchRef: { sessionId: 'branch-a-http' },
        }),
      });
      expect(viewChanged.status).toBe(409);
    } finally {
      await server.close();
    }
  });
});
