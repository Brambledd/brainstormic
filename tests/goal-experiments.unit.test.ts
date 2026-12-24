import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { BrainstormRoom } from '../src/core/room.js';
import { recordExternalReceipt, recordLocalMetric } from '../src/core/goal-experiments.js';
import type { ExperimentLedger } from '../src/core/goal-types.js';
import type { AdapterInvokeRequest, AgentAdapter, AgentConfig, BrainstormConfig, VerifierConfig } from '../src/core/types.js';
import { startWebServer } from '../src/web/server.js';

const dirs: string[] = [];
function tempGitRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'bs-goal-p2-'));
  dirs.push(dir);
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'solver.txt'), 'baseline\n', 'utf-8');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const AGENTS: AgentConfig[] = [
  { id: 'neon', name: '氖基米', adapter: 'codex', aliases: ['@neon'], role: '主理人', enabled: true },
  { id: 'astra', name: 'astra', adapter: 'codex', aliases: ['@astra'], role: '实验 A', enabled: true },
  { id: 'astra2', name: 'astra2', adapter: 'codex', aliases: ['@astra2'], role: '实验 B', enabled: true },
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

describe('Phase 2 · 双轨实验账本与 V22 防污染规则', () => {
  it('本地分提升但官方回执下降时，锁定官方最佳、淘汰背离候选、触发评测校准并去重重复回执', () => {
    const ledger: ExperimentLedger = {
      metricName: 'CF2291',
      direction: 'max',
      targetScore: 915,
      baselineLocalScore: 900.0,
      baselineExternalScore: 907.7574,
      receiptIds: [],
      records: [
        {
          id: 'exp-01',
          taskId: 'w1',
          round: 1,
          title: 'V22 局部搜索微调',
          assigneeId: 'astra',
          isolated: true,
          changedFiles: 1,
          files: ['solver.txt'],
          status: 'candidate',
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'exp-02',
          taskId: 'w2',
          round: 2,
          title: 'V23 全局环覆盖',
          assigneeId: 'astra2',
          isolated: true,
          changedFiles: 1,
          files: ['solver.txt'],
          status: 'candidate',
          createdAt: 2,
          updatedAt: 2,
        },
      ],
    };

    // Local improves by +0.4430 (900.4430 > 900.0), must NOT touch bestExternalExpId
    const localRes = recordLocalMetric(ledger, 'exp-01', 900.443);
    expect(localRes.ok).toBe(true);
    expect(localRes.improvedLocal).toBe(true);
    expect(ledger.bestLocalExpId).toBe('exp-01');
    expect(ledger.bestExternalExpId).toBeUndefined();

    // V22 counterexample: official score drops from 907.7574 -> 906.7418
    const extV22 = recordExternalReceipt(ledger, { expId: 'exp-01', score: 906.7418, receiptId: 'sub-22' });
    expect(extV22.ok).toBe(true);
    expect(extV22.divergenceDetected).toBe(true);
    expect(ledger.bestExternalExpId).toBeUndefined(); // official best preserved!
    expect(ledger.calibrationRequired).toBe(true);
    expect(ledger.records[0]!.status).toBe('rejected');
    expect(ledger.records[0]!.divergenceDetected).toBe(true);

    // Duplicate receipt is ignored without double counting
    const dup = recordExternalReceipt(ledger, { expId: 'exp-01', score: 906.7418, receiptId: 'sub-22' });
    expect(dup.duplicate).toBe(true);

    // Genuine improvement in exp-02 updates official best and clears calibration lock
    const extV23 = recordExternalReceipt(ledger, { expId: 'exp-02', score: 909.42, receiptId: 'sub-23' });
    expect(extV23.ok).toBe(true);
    expect(extV23.improvedExternal).toBe(true);
    expect(extV23.divergenceDetected).toBe(false);
    expect(ledger.bestExternalExpId).toBe('exp-02');
    expect(ledger.calibrationRequired).toBe(false);
  });
});

describe('Phase 2 · 独立 Worktree 并行代码实验与安全晋级', () => {
  it('双成员在独立 Worktree 真正并行改代码与并行验证，仅胜者晋级主线，失败分支零污染', async () => {
    const repo = tempGitRepo();
    const verifier: VerifierConfig = {
      id: 'check-solver',
      name: 'Solver Check',
      command: `node -e "const fs=require('fs'); console.log('BRAINSTORMIC_EVIDENCE_JSON:'+JSON.stringify({metrics:[{name:'SCORE',value:919}]})); process.exit(fs.readFileSync('solver.txt','utf8').trim()==='candidate-B'?0:1)"`,
      timeoutMs: 10_000,
    };

    const observedCwds = new Map<string, string>();
    let leadStep = 0;

    const adapter: AgentAdapter = {
      kind: 'codex',
      capabilities: { supportsReadOnly: true, supportsNativeResume: false },
      async checkAvailable() { return { ok: true }; },
      async *invoke(req: AdapterInvokeRequest) {
        let text = '';
        if (req.agent.id === 'neon') {
          leadStep += 1;
          if (leadStep === 1) {
            text = `并行派发两路 Worktree 隔离实验与独立验证\n<team-ops>${JSON.stringify({
              tasks: [
                { op: 'create', id: 'w1', title: '实验 A', kind: 'write', isolated: true, assignee: 'astra', instruction: '写入 candidate-A' },
                { op: 'create', id: 'w2', title: '实验 B', kind: 'write', isolated: true, assignee: 'astra2', instruction: '写入 candidate-B' },
                { op: 'create', id: 'v1', title: '验证 A', kind: 'verify', verifierId: 'check-solver', dependsOn: ['w1'], instruction: '验证 A' },
                { op: 'create', id: 'v2', title: '验证 B', kind: 'verify', verifierId: 'check-solver', dependsOn: ['w2'], instruction: '验证 B' },
              ],
              decision: { action: 'continue', reason: '并行运行双候选隔离实验' },
            })}</team-ops>`;
          } else {
            const experiments = room.getGoalSnapshot().activeGoal!.experiments!;
            expect(experiments.records.find(e => e.id === 'exp-01')?.localMetric).toBeUndefined();
            expect(experiments.records.find(e => e.id === 'exp-02')?.localMetric?.score).toBe(919);
            expect(experiments.bestExternalExpId).toBeUndefined();
            expect(req.prompt).toContain('SCORE=919');
            // Confirm primary repo has NOT been polluted before promotion!
            expect(readFileSync(join(repo, 'solver.txt'), 'utf-8').trim()).toBe('baseline');
            expect(existsSync(join(repo, 'only-a.txt'))).toBe(false);
            expect(existsSync(join(repo, 'only-b.txt'))).toBe(false);
            text = `淘汰 exp-01，晋级通过验证的 exp-02 到主线并结案\n<team-ops>${JSON.stringify({
              experiments: [
                { op: 'record_local', expId: 'exp-01', score: 880 },
                { op: 'record_local', expId: 'exp-02', score: 920 },
                { op: 'reject', expId: 'exp-01', reason: '验证未通过' },
                { op: 'promote', expId: 'exp-02', reason: '本地分最高且验证通过' },
              ],
              tasks: [],
              decision: { action: 'complete', reason: 'exp-02 已晋级主线并达标' },
            })}</team-ops>`;
          }
        } else if (req.agent.id === 'astra') {
          observedCwds.set('astra', req.cwd);
          writeFileSync(join(req.cwd, 'solver.txt'), 'candidate-A\n', 'utf-8');
          writeFileSync(join(req.cwd, 'only-a.txt'), 'from A\n', 'utf-8');
          text = '已完成实验 A 修改';
        } else if (req.agent.id === 'astra2') {
          observedCwds.set('astra2', req.cwd);
          writeFileSync(join(req.cwd, 'solver.txt'), 'candidate-B\n', 'utf-8');
          writeFileSync(join(req.cwd, 'only-b.txt'), 'from B\n', 'utf-8');
          text = '已完成实验 B 修改';
        }
        yield { type: 'text_delta', text };
        yield { type: 'done' };
      },
    };

    const room = new BrainstormRoom({
      cwd: repo,
      adapters: new Map([['codex', adapter]]),
      config: makeConfig({ verifiers: [verifier] }),
    });

    const finalGoal = await room.startGoal({
      title: '并行隔离实验',
      goal: '找出通过 check-solver 的候选并合回主线',
      leadId: 'neon',
      memberIds: ['astra', 'astra2'],
      allowWrite: true,
      verifierId: 'check-solver',
      metricName: 'score',
      metricDirection: 'max',
      maxTurns: 12,
    });

    expect(finalGoal.status).toBe('completed');
    // Both workers executed in distinct isolated worktrees, never in primary repo
    expect(observedCwds.get('astra')).toBeTruthy();
    expect(observedCwds.get('astra2')).toBeTruthy();
    expect(observedCwds.get('astra')).not.toBe(repo);
    expect(observedCwds.get('astra2')).not.toBe(repo);
    expect(observedCwds.get('astra')).not.toBe(observedCwds.get('astra2'));

    // Primary repo received ONLY winner exp-02; loser exp-01 never touched primary!
    expect(readFileSync(join(repo, 'solver.txt'), 'utf-8').trim()).toBe('candidate-B');
    expect(existsSync(join(repo, 'only-b.txt'))).toBe(true);
    expect(existsSync(join(repo, 'only-a.txt'))).toBe(false);

    const exps = finalGoal.experiments!.records;
    expect(exps).toHaveLength(2);
    expect(exps.find((e) => e.id === 'exp-01')?.status).toBe('rejected');
    expect(exps.find((e) => e.id === 'exp-02')?.status).toBe('promoted');
    expect(finalGoal.experiments?.bestLocalExpId).toBe('exp-02');
  }, 30_000);

  it('主工作区有未提交脏改动时，isolated:true 自动安全降级为串行写锁模式且不破坏脏文件', async () => {
    const repo = tempGitRepo();
    writeFileSync(join(repo, 'dirty.txt'), 'user-uncommitted\n', 'utf-8');

    const notices: string[] = [];
    let workerCwd = '';
    let leadStep = 0;

    const adapter: AgentAdapter = {
      kind: 'codex',
      capabilities: { supportsReadOnly: true, supportsNativeResume: false },
      async checkAvailable() { return { ok: true }; },
      async *invoke(req) {
        let text = '';
        if (req.agent.id === 'neon') {
          leadStep += 1;
          text = leadStep === 1
            ? `派发隔离写入\n<team-ops>${JSON.stringify({
                tasks: [{ op: 'create', id: 'w1', title: '实验', kind: 'write', isolated: true, assignee: 'astra', instruction: '执行' }],
                decision: { action: 'continue', reason: '运行' },
              })}</team-ops>`
            : `完成\n<team-ops>{"tasks":[],"decision":{"action":"complete","reason":"降级完成"}}</team-ops>`;
        } else {
          workerCwd = req.cwd;
          text = '在主工作区串行完成';
        }
        yield { type: 'text_delta', text };
        yield { type: 'done' };
      },
    };

    const room = new BrainstormRoom({
      cwd: repo,
      adapters: new Map([['codex', adapter]]),
      config: makeConfig(),
    });
    room.onEvent((ev) => {
      if (ev.type === 'notice') notices.push(ev.text);
    });

    const finalGoal = await room.startGoal({
      title: '脏工作区降级',
      goal: '验证脏主区安全降级',
      leadId: 'neon',
      memberIds: ['astra'],
      allowWrite: true,
      maxTurns: 8,
    });

    expect(finalGoal.status).toBe('completed');
    expect(workerCwd).toBe(repo);
    expect(notices.some((n) => n.includes('未提交改动') && n.includes('降级'))).toBe(true);
    expect(readFileSync(join(repo, 'dirty.txt'), 'utf-8')).toBe('user-uncommitted\n');
  }, 30_000);

  it.each([false, true])('外部评测回执、V22 背离拦截及 Diff（自动续跑 %s）', async (auto) => {
    const repo = tempGitRepo();
    let leadStep = 0;

    const adapter: AgentAdapter = {
      kind: 'codex',
      capabilities: { supportsReadOnly: true, supportsNativeResume: false },
      async checkAvailable() { return { ok: true }; },
      async *invoke(req) {
        let text = '';
        if (req.agent.id === 'neon') {
          leadStep += 1;
          if (leadStep === 1) {
            text = `生成候选实验\n<team-ops>${JSON.stringify({
              tasks: [{ op: 'create', id: 'w1', title: '候选 V22', kind: 'write', isolated: true, assignee: 'astra', instruction: '写代码' }],
              decision: { action: 'continue', reason: '跑候选' },
            })}</team-ops>`;
          } else if (leadStep === 2) {
            text = `本地提升，等待外部官方回执\n<team-ops>${JSON.stringify({
              experiments: [
                { op: 'record_local', expId: 'exp-01', score: 901.5 },
                { op: 'mark_pending_external', expId: 'exp-01' },
              ],
              tasks: [],
              decision: auto
                ? { action: 'wait_external', reason: '等待官方成绩回执', waitTimeoutMinutes: 5 }
                : { action: 'wait_human', reason: '等待官方成绩回执', question: '请提交 exp-01 并录入官方分' },
            })}</team-ops>`;
          } else {
            // Try completing while calibrationRequired is true -> must be blocked; or verify prompt got warning
            expect(req.prompt).toContain('评测偏差强制预警');
            text = `收到偏差预警，记录并暂停校准\n<team-ops>${JSON.stringify({
              tasks: [],
              decision: { action: 'abort', reason: '确认偏差，准备重构评测集' },
            })}</team-ops>`;
          }
        } else {
          writeFileSync(join(req.cwd, 'solver.txt'), 'v22-change\n', 'utf-8');
          text = '已生成 V22 候选';
        }
        yield { type: 'text_delta', text };
        yield { type: 'done' };
      },
    };

    const server = await startWebServer({
      cwd: repo,
      host: '127.0.0.1',
      port: 0,
      config: makeConfig(),
      adapters: new Map([['codex', adapter]]),
    });

    try {
      const base = server.url;
      const startRes = await fetch(`${base}/api/goal/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'V22 回执闭环',
          goal: '测试外部回执与 Diff API',
          leadId: 'neon',
          memberIds: ['astra'],
          allowWrite: true,
          metricName: 'CF2291',
          metricDirection: 'max',
          baselineLocalScore: 900.0,
          baselineExternalScore: 907.7574,
          maxTurns: 10,
        }),
      });
      expect(startRes.status).toBe(202);

      // Wait until paused waiting for external receipt (up to 20s under parallel CI load)
      let pausedState = '';
      for (let i = 0; i < 400; i += 1) {
        const st = await (await fetch(`${base}/api/state`)).json() as { goal?: { activeGoal?: { status: string } }; isBusy: boolean };
        if (!st.isBusy && st.goal?.activeGoal?.status === 'paused') {
          pausedState = st.goal.activeGoal.status;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(pausedState).toBe('paused');

      // Check Diff API returns real git diff of exp-01
      const diffRes = await fetch(`${base}/api/goal/experiment/diff?expId=exp-01`);
      expect(diffRes.status).toBe(200);
      const diffBody = await diffRes.json() as { ok: boolean; diff: string };
      expect(diffBody.diff).toContain('+v22-change');

      const state = await (await fetch(base + '/api/state')).json();
      const goal = state.goal.activeGoal;
      expect(goal.pauseKind).toBe(auto ? 'wait_external' : 'wait_human');
      if (auto) expect(goal.externalWait).toMatchObject({ expId: 'exp-01', autoResume: true });
      const receipt = (goalId: string) => fetch(base + '/api/goal/receipt', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoResume: true, goalId, expId: 'exp-01', receiptId: 'official-v22', score: 906.7418 }),
      });
      expect((await receipt('old-goal')).status).toBe(409);
      // Submit V22 divergent external receipt AND resume
      const receiptRes = await fetch(`${base}/api/goal/receipt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expId: 'exp-01',
          score: 906.7418,
          note: '官方分下降',
          receiptId: 'official-v22',
          ...(auto ? { goalId: goal.id, autoResume: true } : { resume: true }),
          evidence: { checks: [{ name: 'official', ok: true }] },
        }),
      });
      expect(receiptRes.status).toBe(auto ? 200 : 202);
      if (auto) {
        expect(await receiptRes.json()).toMatchObject({ autoResumed: true });
        expect(await (await receipt(goal.id)).json()).toMatchObject({
          autoResumed: false, autoResumeSkippedReason: 'duplicate',
        });
      }

      // Wait for goal to finish aborting after receiving calibration warning
      let finalGoal: { status?: string; experiments?: { calibrationRequired?: boolean; records?: { divergenceDetected?: boolean }[] } } | undefined;
      for (let i = 0; i < 400; i += 1) {
        const st = await (await fetch(`${base}/api/state`)).json() as { goal?: { activeGoal?: typeof finalGoal }; isBusy: boolean };
        if (!st.isBusy && st.goal?.activeGoal?.status === 'aborted') {
          finalGoal = st.goal.activeGoal;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(finalGoal?.status).toBe('aborted');
      expect(finalGoal?.experiments?.calibrationRequired).toBe(true);
      expect(finalGoal?.experiments?.records?.[0]?.divergenceDetected).toBe(true);

      // Divergent experiment must be refused if user tries to promote it!
      const promoteRes = await fetch(`${base}/api/goal/experiment/promote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expId: 'exp-01' }),
      });
      expect(promoteRes.status).toBeGreaterThanOrEqual(400);
    } finally {
      await server.close();
    }
  }, 30_000);
});
