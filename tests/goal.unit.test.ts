import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { BrainstormRoom } from '../src/core/room.js';
import { SessionStore } from '../src/core/store.js';
import {
  parseGoalProposal,
  parseTeamOps,
  visibleGoalReply,
} from '../src/core/goal-ops.js';
import { createInitialGoalState } from '../src/core/goal-controller.js';
import { normalizeLoadedGoalSnapshot } from '../src/core/goal-store.js';
import type { AdapterInvokeRequest, AgentAdapter, AgentConfig, BrainstormConfig, VerifierConfig } from '../src/core/types.js';
import { startWebServer } from '../src/web/server.js';

const dirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'bs-goal-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const AGENTS: AgentConfig[] = [
  {
    id: 'neon',
    name: '氖基米',
    adapter: 'codex',
    aliases: ['@氖基米', '@neon'],
    role: '全栈主理人',
    enabled: true,
  },
  {
    id: 'astra',
    name: 'astra',
    adapter: 'codex',
    aliases: ['@astra', '@codex'],
    role: '工程与反例审查',
    enabled: true,
  },
  {
    id: 'astra2',
    name: 'astra2',
    adapter: 'codex',
    aliases: ['@astra2'],
    role: '独立验证与算法分析',
    enabled: true,
  },
];

function makeConfig(overrides: Partial<BrainstormConfig> = {}): BrainstormConfig {
  return {
    ...DEFAULT_CONFIG,
    permissionMode: 'full',
    allowEdit: true,
    maxTurnsPerWave: 40,
    agents: AGENTS.map((a) => ({ ...a, aliases: [...a.aliases] })),
    ...overrides,
  };
}

function makeRoom(
  handler: (req: AdapterInvokeRequest, callIndex: number) => Promise<string> | string,
  opts: {
    config?: Partial<BrainstormConfig>;
    cwd?: string;
    store?: SessionStore;
  } = {},
) {
  const cwd = opts.cwd ?? tempDir();
  const calls: AdapterInvokeRequest[] = [];
  const adapter: AgentAdapter = {
    kind: 'codex',
    capabilities: { supportsReadOnly: true, supportsNativeResume: false },
    async checkAvailable() {
      return { ok: true };
    },
    async *invoke(req) {
      const idx = calls.length;
      calls.push(req);
      const text = await handler(req, idx);
      // Stream in chunks to exercise streaming tag stripping
      const mid = Math.max(1, Math.floor(text.length / 2));
      yield { type: 'text_delta', text: text.slice(0, mid) };
      if (mid < text.length) yield { type: 'text_delta', text: text.slice(mid) };
      yield { type: 'done' };
    },
  };
  const room = new BrainstormRoom({
    cwd,
    store: opts.store,
    adapters: new Map([['codex', adapter]]),
    config: makeConfig(opts.config),
  });
  return { cwd, room, calls };
}

describe('goal-ops 解析与校验', () => {
  const goal = createInitialGoalState({ title: '审查', goal: '回归', leadId: 'neon', memberIds: ['astra'], allowWrite: false }, AGENTS, 'full', []);
  const ctx = { goal, agents: AGENTS, verifiers: [], sourceAgentId: 'neon', sourceMessageSeq: 1, allowRoomWrite: false };
  const proposal = '{"title":"测试","goal":"验证","allowWrite":true}';
  const decision = '{"decision":{"action":"complete","reason":"完成"}}';
  const fence = '```';
  for (const [tag, payload] of [['goal-proposal', proposal], ['team-ops', decision]]) {
    const block = (body: string) => '<' + tag + '>' + body + '</' + tag + '>';
    const parse = (text: string) => {
      const result = tag === 'team-ops' ? parseTeamOps(text, ctx) : parseGoalProposal(text, ctx);
      return { ...result, accepted: Boolean('ops' in result ? result.ops : 'proposal' in result && result.proposal) };
    };
    it(tag + ' 兼容内外围栏、换行和解释正文，逐字符流式不泄漏', () => {
      for (const wrapper of [fence, '~~~']) {
        const wrap = (body: string) => wrapper + 'json\r\n' + body + '\r\n' + wrapper;
        for (const directive of [block(payload), wrap(block(payload)), block('\n' + wrap(payload) + '\n')]) {
          const text = '前文\n' + directive + '\n后文';
          expect(parse(text)).toMatchObject({ accepted: true, content: '前文\n\n后文' });
          let visible = '';
          for (let i = 1; i <= text.length; ++i) {
            visible = visibleGoalReply(text.slice(0, i), visible.length);
            expect(visible.trim()).toMatch(/^(前|前文)$/);
          }
        }
      }
    });

    it(tag + ' 拒绝普通代码、重复、残缺、混合指令和超长输入', () => {
      const raw = block(payload);
      for (const sample of [
        '示例：\n' + fence + 'json\n' + raw + '\n' + fence,
        fence + 'js\n' + raw + '\n' + fence,
        fence + '\nconst data =\n' + raw + '\n' + fence,
        '文中引用 `' + raw + '`', '> ' + raw, '    ' + raw,
        raw + '\n' + raw, raw + '\n<team-ops>', raw + '\n<goal-proposal', raw.slice(0,-1),
        raw + '\n以上仅为示例',
        fence + 'json\n' + raw, fence + 'json\n' + raw + '\n~~~',
        block(fence + 'json\n' + payload), block(fence + 'json\n{}\n' + fence),
        block(payload + ' explanation'), block(payload.replace('}', ',"pad":"' + 'x'.repeat(33000) + '"}')),
      ]) expect(parse(sample).accepted, sample.slice(0,80)).toBe(false);
    });
  }

  it('剥离围栏后仍执行房间和任务权限、证据及依赖检查', () => {
    expect(parseGoalProposal(fence + '\n<goal-proposal>' + proposal + '</goal-proposal>\n' + fence, ctx).proposal?.allowWrite).toBe(false);
    const task = { op: 'create', kind: 'read', title: '检查', assignee: 'astra' };
    const check = (data: object) => parseTeamOps('<team-ops>\n' + fence + 'json\n' +
      JSON.stringify({ ...JSON.parse(decision), ...data }) + '\n' + fence + '\n</team-ops>', ctx).error;
    expect(check({ tasks: [{ ...task, kind: 'write' }] })).toContain('write');
    expect(check({ tasks: [{ ...task, dependsOn: ['missing'] }] })).toContain('不存在');
    expect(check({ blackboard: { addFalsified: [{ direction: '无证据' }] } })).toContain('evidenceRef');
  });

  it('流式输出阶段隐藏 <team-ops> 和 <goal-proposal>、尾部半截标签及外层围栏', () => {
    expect(visibleGoalReply('正常回复正文\n<team-ops>{"decision":{}}')).toBe('正常回复正文');
    expect(visibleGoalReply('正常回复正文\n<goal-pro')).toBe('正常回复正文');
    expect(visibleGoalReply('正常回复正文\n<team-')).toBe('正常回复正文');
    expect(visibleGoalReply('正常回复正文\n```json\n<team-ops>{"decision":{}}')).toBe('正常回复正文');
    expect(visibleGoalReply('正常回复正文\n```js')).toBe('正常回复正文');
    expect(visibleGoalReply('普通回复不含标签')).toBe('普通回复不含标签');
  });

  it('兼容外层与内层 Markdown 代码围栏，并忽略普通示例说明中的控制块', () => {
    const goal = createInitialGoalState(
      { title: '围栏测试', goal: '目标', leadId: 'neon', memberIds: ['astra'], allowWrite: false },
      AGENTS,
      'full',
      [],
    );

    const outerFenced = [
      '先输出分析结论。',
      '```json',
      '<team-ops>{"tasks":[],"decision":{"action":"complete","reason":"外层围栏兼容"}}</team-ops>',
      '```',
      '后续补充说明。',
    ].join('\n');
    const r1 = parseTeamOps(outerFenced, { goal, agents: AGENTS, verifiers: [] });
    expect(r1.error).toBeUndefined();
    expect(r1.ops?.decision.action).toBe('complete');
    expect(r1.content).toContain('先输出分析结论。');
    expect(r1.content).toContain('后续补充说明。');
    expect(r1.content).not.toContain('```');

    const innerFenced = [
      '说明正文',
      '<team-ops>',
      '```json',
      '{"tasks":[],"decision":{"action":"complete","reason":"内层围栏兼容"}}',
      '```',
      '</team-ops>',
    ].join('\n');
    const r2 = parseTeamOps(innerFenced, { goal, agents: AGENTS, verifiers: [] });
    expect(r2.error).toBeUndefined();
    expect(r2.ops?.decision.reason).toBe('内层围栏兼容');

    const proseExample = [
      '例如你可以这样写：',
      '<goal-proposal>{"title":"示例","goal":"示例目标","lead":"neon"}</goal-proposal>',
    ].join('\n');
    const r3 = parseGoalProposal(proseExample, {
      sourceAgentId: 'neon',
      sourceMessageSeq: 1,
      agents: AGENTS,
      verifiers: [],
      allowRoomWrite: true,
    });
    expect(r3.proposal).toBeUndefined();
    expect(r3.error).toBeUndefined();
  });

  it('校验 <goal-proposal> 并受房间只读权限约束', () => {
    const raw = [
      '我来带队推进这个目标。',
      '<goal-proposal>{"title":"冲击 915","goal":"优化求解器并验证","lead":"@neon","members":["astra","astra2"],"allowWrite":true,"maxTurns":10,"maxDurationMinutes":90,"firstStep":"先并行做反例分析"}</goal-proposal>',
    ].join('\n');

    const readOnlyRes = parseGoalProposal(raw, {
      sourceAgentId: 'neon',
      sourceMessageSeq: 2,
      agents: AGENTS,
      verifiers: [],
      allowRoomWrite: false,
    });
    expect(readOnlyRes.content).toBe('我来带队推进这个目标。');
    expect(readOnlyRes.proposal?.allowWrite).toBe(false);
    expect(readOnlyRes.proposal?.leadId).toBe('neon');
    expect(readOnlyRes.proposal?.memberIds).toEqual(['astra', 'astra2']);

    const fullRes = parseGoalProposal(raw, {
      sourceAgentId: 'neon',
      sourceMessageSeq: 2,
      agents: AGENTS,
      verifiers: [],
      allowRoomWrite: true,
    });
    expect(fullRes.proposal?.allowWrite).toBe(true);
  });

  it('拒绝无证据证伪、越权 write、未知成员和依赖环路', () => {
    const goal = createInitialGoalState(
      { title: '测试', goal: '目标', leadId: 'neon', memberIds: ['astra'], allowWrite: false },
      AGENTS,
      'full',
      [],
    );

    const noEvidence = parseTeamOps(
      '说明\n<team-ops>{"blackboard":{"addFalsified":[{"direction":"无证据方向"}]},"tasks":[],"decision":{"action":"continue","reason":"继续"}}</team-ops>',
      { goal, agents: AGENTS, verifiers: [] },
    );
    expect(noEvidence.error).toContain('evidenceRef');

    const writeDenied = parseTeamOps(
      '说明\n<team-ops>{"tasks":[{"op":"create","id":"t1","title":"改代码","kind":"write","assignee":"astra","instruction":"改"}],"decision":{"action":"continue","reason":"继续"}}</team-ops>',
      { goal, agents: AGENTS, verifiers: [] },
    );
    expect(writeDenied.error).toContain('只读');

    const cyclic = parseTeamOps(
      '说明\n<team-ops>{"tasks":[{"op":"create","id":"t1","title":"A","kind":"read","assignee":"astra","dependsOn":["t2"],"instruction":"A"},{"op":"create","id":"t2","title":"B","kind":"read","assignee":"astra","dependsOn":["t1"],"instruction":"B"}],"decision":{"action":"continue","reason":"继续"}}</team-ops>',
      { goal, agents: AGENTS, verifiers: [] },
    );
    expect(cyclic.error).toContain('环路');
  });
});

describe('自主团队调度、Barrier 回收与硬门禁', () => {
  it('12 组 CF2291 真实分派模式全部确定性回收一次，Worker 传球不会重复唤醒主理人', async () => {
    // 0: neither mentions lead, 1: first mentions lead, 2: second mentions lead, 3: both mention lead
    const samples = [
      { id: '18-27', mask: 2 },
      { id: '18-36', mask: 2 },
      { id: '18-65', mask: 1 },
      { id: '18-91', mask: 2 },
      { id: '18-96', mask: 0 },
      { id: '18-102', mask: 0 },
      { id: '18-106', mask: 0 },
      { id: '21-2', mask: 0 },
      { id: '21-6', mask: 0 },
      { id: '21-14', mask: 0 },
      { id: '21-28', mask: 0 },
      { id: '21-32', mask: 3 },
    ];

    for (const sample of samples) {
      let leadTurns = 0;
      const { room, calls } = makeRoom((req) => {
        if (req.agent.id === 'neon') {
          leadTurns += 1;
          if (leadTurns === 1) {
            return `首轮拆解 ${sample.id}\n<team-ops>${JSON.stringify({
              tasks: [
                { op: 'create', id: 'r1', title: '方向 A', kind: 'read', assignee: 'astra', instruction: '查 A' },
                { op: 'create', id: 'r2', title: '方向 B', kind: 'read', assignee: 'astra2', instruction: '查 B' },
              ],
              decision: { action: 'continue', reason: '并行探索双方向' },
            })}</team-ops>`;
          }
          expect(req.prompt).toContain('r1');
          expect(req.prompt).toContain('r2');
          return `已完整回收两路结果\n<team-ops>${JSON.stringify({
            blackboard: { best: { label: `best-${sample.id}`, metric: '910', ref: '#3' } },
            tasks: [],
            decision: { action: 'complete', reason: '两路汇总达标' },
          })}</team-ops>`;
        }
        const bit = req.agent.id === 'astra' ? 1 : 2;
        const mention = sample.mask & bit ? '\n@氖基米 我完成了' : '';
        return `${req.agent.name} 完成研究 ${sample.id}${mention}`;
      });

      const finalGoal = await room.startGoal({
        title: `样本 ${sample.id}`,
        goal: '验证确定性回收',
        leadId: 'neon',
        memberIds: ['astra', 'astra2'],
        allowWrite: false,
        maxTurns: 10,
      });

      expect(finalGoal.status).toBe('completed');
      expect(leadTurns).toBe(2); // 1 plan + 1 replan/complete ONLY
      expect(calls).toHaveLength(4); // lead + astra + astra2 + lead
      // Both workers ran in read-only isolation
      expect(calls.filter((c) => c.agent.id !== 'neon').every((c) => c.permissionMode === 'read-only')).toBe(true);
    }
  });

  it('端到端自动闭环：并行只读 → 串行写入 → 自动验证失败打回 → 拦截未过门禁结案 → 修复验证通过后自动结案', async () => {
    const cwd = tempDir();
    const flagFile = join(cwd, 'pass.txt');
    writeFileSync(flagFile, 'fail', 'utf-8');

    const verifier: VerifierConfig = {
      id: 'check-pass',
      name: 'Pass File Check',
      command: `node -e "const fs=require('fs'); process.exit(fs.readFileSync('pass.txt','utf8').trim()==='ok'?0:1)"`,
      timeoutMs: 10_000,
    };

    let leadStep = 0;
    const { room, calls } = makeRoom(
      (req) => {
        if (req.agent.id === 'neon') {
          leadStep += 1;
          if (leadStep === 1) {
            return `拆解并先调研后修改\n<team-ops>${JSON.stringify({
              tasks: [
                { op: 'create', id: 't1', title: '调研现状', kind: 'read', assignee: 'astra', instruction: '读取现状' },
                { op: 'create', id: 't2', title: '初次修改', kind: 'write', assignee: 'astra', dependsOn: ['t1'], instruction: '初次修改' },
                { op: 'create', id: 't3', title: '初次验证', kind: 'verify', verifierId: 'check-pass', dependsOn: ['t2'], instruction: '跑检查' },
              ],
              decision: { action: 'continue', reason: '执行首轮调研-实现-验证' },
            })}</team-ops>`;
          }
          if (leadStep === 2) {
            // Try premature complete while verifier failed — must be blocked by hard gate!
            return `尝试直接结案\n<team-ops>${JSON.stringify({
              tasks: [],
              decision: { action: 'complete', reason: '自认为完成' },
            })}</team-ops>`;
          }
          if (leadStep === 3) {
            expect(req.prompt).toContain('系统硬门禁拦截结案');
            return `修复文件并重新验证\n<team-ops>${JSON.stringify({
              tasks: [
                { op: 'create', id: 't4', title: '修复 pass.txt', kind: 'write', assignee: 'astra', instruction: '写入 ok' },
                { op: 'create', id: 't5', title: '复验', kind: 'verify', verifierId: 'check-pass', dependsOn: ['t4'], instruction: '再次验证' },
              ],
              decision: { action: 'continue', reason: '修复并通过门禁' },
            })}</team-ops>`;
          }
          return `验证通过，正式交付\n<team-ops>${JSON.stringify({
            blackboard: { best: { label: 'pass-ok', metric: '100%' } },
            tasks: [],
            decision: { action: 'complete', reason: '验证器已通过' },
          })}</team-ops>`;
        }

        // Worker turns: match the exact assigned task section header
        if (req.prompt.includes('[当前任务 t4')) {
          expect(req.permissionMode).toBe('full');
          writeFileSync(flagFile, 'ok', 'utf-8');
          return '已将 pass.txt 更新为 ok';
        }
        if (req.prompt.includes('[当前任务 t2')) {
          expect(req.permissionMode).toBe('full');
          return '初次修改完成但尚未改成 ok';
        }
        expect(req.prompt).toContain('[当前任务 t1');
        expect(req.permissionMode).toBe('read-only');
        return '调研发现 pass.txt 当前为 fail';
      },
      { cwd, config: { verifiers: [verifier] } },
    );

    const finalGoal = await room.startGoal({
      title: '自动修复闭环',
      goal: '让 check-pass 验证通过',
      leadId: 'neon',
      memberIds: ['astra'],
      allowWrite: true,
      verifierId: 'check-pass',
      maxTurns: 12,
    });

    expect(finalGoal.status).toBe('completed');
    expect(finalGoal.lastVerification?.ok).toBe(true);
    expect(finalGoal.tasks.find((t) => t.id === 't1')?.status).toBe('completed');
    expect(finalGoal.tasks.find((t) => t.id === 't2')?.status).toBe('completed');
    expect(finalGoal.tasks.find((t) => t.id === 't3')?.status).toBe('failed');
    expect(finalGoal.tasks.find((t) => t.id === 't4')?.status).toBe('completed');
    expect(finalGoal.tasks.find((t) => t.id === 't5')?.status).toBe('completed');
    // Verify tasks consumed zero model turns (4 lead + 3 worker = 7 model calls)
    expect(calls).toHaveLength(7);
    expect(finalGoal.budget.turnsUsed).toBe(7);
  });

  it('高置信只读提案（autoStartHint=true）在当前回复结束后自动启动自主推进', async () => {
    let leadStep = 0;
    const { room } = makeRoom((req) => {
      if (req.prompt.includes('主理人规划与裁决阶段')) {
        leadStep += 1;
        return `自主完成分析\n<team-ops>{"tasks":[],"decision":{"action":"complete","reason":"只读自动推进完成"}}</team-ops>`;
      }
      return `收到，我直接进入自主分析。\n<goal-proposal>{"title":"自动只读分析","goal":"梳理架构风险","lead":"neon","members":["astra"],"allowWrite":false,"maxTurns":6,"maxDurationMinutes":15,"autoStartHint":true}</goal-proposal>`;
    });

    await room.sendUserMessage('@neon 不用等我确认，直接自主做一次只读架构风险分析');
    // Wait briefly for the microtask auto-start wave to settle
    for (let i = 0; i < 40; i += 1) {
      if (room.getGoalSnapshot().activeGoal?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(leadStep).toBe(1);
    expect(room.getGoalSnapshot().activeGoal?.status).toBe('completed');
    expect(room.getGoalSnapshot().pendingProposal?.status).toBe('accepted');
  });

  it('自然语言零斜杠提案：自动剥离标签、支持拒绝冷却期与高置信只读直启', async () => {
    let replyIdx = 0;
    const { room, calls } = makeRoom((req) => {
      replyIdx += 1;
      if (replyIdx === 1) {
        return `好的，我可以带队持续优化。\n<goal-proposal>{"title":"优化构建速度","goal":"降低构建时间 30%","lead":"neon","members":["astra"],"allowWrite":true,"maxTurns":8,"maxDurationMinutes":30,"firstStep":"先采样耗时","autoStartHint":true}</goal-proposal>`;
      }
      return '普通回复';
    });

    await room.sendUserMessage('@neon 带着 astra 把构建速度优化 30%，你们自主推进');
    // allowWrite=true must NOT auto-start when autoStartGoals is false
    expect(room.getGoalSnapshot().pendingProposal?.status).toBe('pending');
    expect(room.getGoalSnapshot().activeGoal).toBeUndefined();
    const agentMsg = room.getMessages().find((m) => m.role === 'agent')!;
    expect(agentMsg.content).toBe('好的，我可以带队持续优化。');
    expect(agentMsg.content).not.toContain('<goal-proposal>');

    // Dismissing sets a 3-turn cooldown
    const proposalId = room.getGoalSnapshot().pendingProposal!.id;
    room.dismissGoalProposal(proposalId);
    expect(room.getGoalSnapshot().pendingProposal?.status).toBe('dismissed');

    await room.sendUserMessage('@neon 顺便问个普通问题');
    // During cooldown, ordinary chat should NOT inject the proposal rule
    expect(calls.at(-1)!.prompt).not.toContain('<goal-proposal>');
  });

  it('停止后零新增调用；服务重启后运行中目标安全降级为暂停且保留已用预算', async () => {
    const cwd = tempDir();
    const store = new SessionStore(cwd);
    let resolveBlockedWorker!: () => void;
    const workerStarted = new Promise<void>((r) => { resolveBlockedWorker = r; });

    let workerCalls = 0;
    const { room, calls } = makeRoom(
      async (req) => {
        if (req.agent.id === 'neon') {
          return `派发任务\n<team-ops>${JSON.stringify({
            tasks: [{ op: 'create', id: 'slow', title: '长任务', kind: 'read', assignee: 'astra', instruction: '等待' }],
            decision: { action: 'continue', reason: '开始' },
          })}</team-ops>`;
        }
        workerCalls += 1;
        resolveBlockedWorker();
        await new Promise<void>((resolve) => {
          if (req.signal?.aborted) return resolve();
          req.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return '中止';
      },
      { cwd, store },
    );

    const runPromise = room.startGoal({
      title: '停止测试',
      goal: '验证停止后零新增调用',
      leadId: 'neon',
      memberIds: ['astra'],
      allowWrite: false,
      maxTurns: 10,
    });

    await workerStarted;
    // Test supervisor note while running
    const noteRes = room.acceptUserMessage('优先检查内存占用');
    expect(noteRes.startedTargets).toHaveLength(0);
    expect(room.getGoalSnapshot().activeGoal?.supervisorNotes.some((n) => n.content === '优先检查内存占用')).toBe(true);

    // Stop immediately
    expect(room.stopGoal()).toBe(true);
    const stoppedGoal = await runPromise;
    expect(stoppedGoal.status).toBe('aborted');
    expect(workerCalls).toBe(1);
    expect(calls).toHaveLength(2); // lead + aborted worker, ZERO extra calls!

    // Simulate crash/restart normalization on a running snapshot
    const runningSnapshot = room.getGoalSnapshot();
    runningSnapshot.activeGoal!.status = 'running';
    runningSnapshot.activeGoal!.budget.turnsUsed = 5;
    runningSnapshot.activeGoal!.budget.elapsedMs = 12_000;
    runningSnapshot.activeGoal!.budget.segmentStartedAt = Date.now() - 3_000;
    runningSnapshot.activeGoal!.tasks[0]!.status = 'running';
    store.appendGoalState(room.sessionId, runningSnapshot);

    const reloaded = store.loadSession(room.sessionId);
    expect(reloaded?.goal?.activeGoal?.status).toBe('paused');
    expect(reloaded?.goal?.activeGoal?.budget.turnsUsed).toBe(5);
    expect(reloaded?.goal?.activeGoal?.budget.elapsedMs).toBeGreaterThanOrEqual(12_000);
    expect(reloaded?.goal?.activeGoal?.tasks[0]?.status).toBe('failed');

    // Also test direct normalization helper
    const norm = normalizeLoadedGoalSnapshot(runningSnapshot);
    expect(norm.activeGoal?.status).toBe('paused');
  });

  it('Web API 完整支持提案接受、拒绝与暂停/停止接口', async () => {
    const cwd = tempDir();
    let step = 0;
    const adapter: AgentAdapter = {
      kind: 'codex',
      capabilities: { supportsReadOnly: true, supportsNativeResume: false },
      async checkAvailable() { return { ok: true }; },
      async *invoke(req) {
        step += 1;
        if (step === 1) {
          yield {
            type: 'text_delta',
            text: '建议启动自主模式\n<goal-proposal>{"title":"API 验证目标","goal":"完成一次只读分析","lead":"neon","members":["astra"],"allowWrite":false,"maxTurns":6,"maxDurationMinutes":15}</goal-proposal>',
          };
          yield { type: 'done' };
          return;
        }
        if (req.agent.id === 'neon') {
          yield {
            type: 'text_delta',
            text: '直接收尾\n<team-ops>{"tasks":[],"decision":{"action":"complete","reason":"API 验证完成"}}</team-ops>',
          };
          yield { type: 'done' };
          return;
        }
        yield { type: 'text_delta', text: 'ok' };
        yield { type: 'done' };
      },
    };

    const server = await startWebServer({
      cwd,
      host: '127.0.0.1',
      port: 0,
      config: makeConfig(),
      adapters: new Map([['codex', adapter]]),
    });

    try {
      const base = server.url;
      // Trigger proposal via normal message
      const msgRes = await fetch(`${base}/api/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '@neon 帮我持续分析并完成目标' }),
      });
      expect(msgRes.status).toBe(202);

      // Poll briefly until state has pendingProposal
      let proposalId = '';
      for (let i = 0; i < 40; i += 1) {
        const st = await (await fetch(`${base}/api/state`)).json() as { goal?: { pendingProposal?: { id: string } }; isBusy: boolean };
        if (!st.isBusy && st.goal?.pendingProposal?.id) {
          proposalId = st.goal.pendingProposal.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(proposalId).toBeTruthy();

      // Accept proposal via API
      const acceptRes = await fetch(`${base}/api/goal/accept`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ proposalId }),
      });
      expect(acceptRes.status).toBe(202);

      let finalStatus = '';
      for (let i = 0; i < 40; i += 1) {
        const st = await (await fetch(`${base}/api/state`)).json() as { goal?: { activeGoal?: { status: string } }; isBusy: boolean };
        if (!st.isBusy && st.goal?.activeGoal?.status === 'completed') {
          finalStatus = st.goal.activeGoal.status;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(finalStatus).toBe('completed');
    } finally {
      await server.close();
    }
  });

  it('确认卡切换主理人时保留原主理人作为协作成员；预算耗尽暂停后需追加预算方可续跑', async () => {
    let leadStep = 0;
    const { room } = makeRoom((req) => {
      if (req.prompt.includes('自主推进提议')) {
        return '建议开启自主模式\n<goal-proposal>{"title":"协作测试","goal":"完成协作","lead":"neon","members":["astra"],"allowWrite":false,"maxTurns":2,"maxDurationMinutes":10}</goal-proposal>';
      }
      if (req.prompt.includes('主理人规划与裁决阶段')) {
        leadStep += 1;
        if (leadStep === 1) {
          // Now astra is lead and neon must still be an allowed teammate!
          return `由原主理人 neon 执行只读调研\n<team-ops>${JSON.stringify({
            tasks: [{ op: 'create', id: 't1', title: '调研', kind: 'read', assignee: 'neon', instruction: '查细节' }],
            decision: { action: 'continue', reason: '委派给原主理人' },
          })}</team-ops>`;
        }
        return `收到补充并收尾\n<team-ops>{"tasks":[],"decision":{"action":"complete","reason":"追加预算后完成"}}</team-ops>`;
      }
      expect(req.agent.id).toBe('neon');
      return 'neon 已完成调研任务';
    });

    await room.sendUserMessage('@neon 带着 astra 持续推进这个目标');
    const proposalId = room.getGoalSnapshot().pendingProposal!.id;

    // Switch lead from neon -> astra WITHOUT passing memberIds explicitly
    const pausedGoal = await room.acceptGoalProposal(proposalId, { leadId: 'astra', maxTurns: 2 });
    expect(pausedGoal.leadId).toBe('astra');
    expect(pausedGoal.memberIds).toContain('neon');
    // Round 1 used 2 turns (astra lead + neon worker) => hits maxTurns=2 and pauses
    expect(pausedGoal.status).toBe('paused');
    expect(pausedGoal.budget.turnsUsed).toBe(2);

    // Resuming without extending turns must be rejected cleanly
    await expect(room.resumeGoal({ note: '继续' })).rejects.toThrow(/回合预算已耗尽/);

    // Resuming with +4 turns extends budget and completes cleanly
    const completedGoal = await room.resumeGoal({ note: '继续收尾', addTurns: 4 });
    expect(completedGoal.status).toBe('completed');
    expect(completedGoal.budget.maxTurns).toBe(6);
    expect(completedGoal.budget.turnsUsed).toBe(3);
  });
});
