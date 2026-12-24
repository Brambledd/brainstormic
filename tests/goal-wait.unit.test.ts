import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInitialGoalState } from '../src/core/goal-controller.js';
import { parseTeamOps } from '../src/core/goal-ops.js';
import { evaluateExternalReceiptAutoResume } from '../src/core/goal-experiments.js';
import { normalizeLoadedGoalSnapshot } from '../src/core/goal-store.js';
import { BrainstormRoom } from '../src/core/room.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { SessionStore } from '../src/core/store.js';
import { runVerifierCommand } from '../src/core/verifier.js';
import { attachScreenshots, evidenceCollector, sanitizeEvidence } from '../src/core/verification-evidence.js';
import { readImage } from '../src/core/images.js';
import type { AgentConfig } from '../src/core/types.js';
import type { GoalState } from '../src/core/goal-types.js';

const dirs: string[] = [];
function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'bs-wait-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const agents: AgentConfig[] = ['a','b'].map(id => ({
  id, name: id, adapter: 'codex', role: 'test', enabled: true, aliases: ['@' + id],
}));
function waiting(): GoalState {
  const goal = createInitialGoalState({ title: '评测', goal: '验证', leadId: 'a', memberIds: ['b'], metricName: 'score' }, agents, 'full', []);
  goal.status = 'paused';
  goal.pauseKind = 'wait_external';
  goal.externalWait = { expId: 'exp-01', reason: '评测中', autoResume: true, requestedAt: 1, timeoutAt: 100 };
  goal.experiments!.records.push({
    id: 'exp-01', taskId: 'w1', round: 1, title: 'A', assigneeId: 'b', isolated: true, changedFiles: 1, files: [],
    status: 'pending_external', createdAt: 1, updatedAt: 1,
  });
  return goal;
}

it('only wakes a matching fresh wait within both budgets', () => {
  const goal = waiting();
  const input = { expId: 'exp-01', goalId: goal.id, score: 2 };
  const allow = { ok: true };
  const gate = () => evaluateExternalReceiptAutoResume(goal, input, allow, 10);
  expect(gate()).toBeUndefined();
  expect(evaluateExternalReceiptAutoResume(goal, input, allow, 100)).toBe('timeout');
  expect(evaluateExternalReceiptAutoResume(goal, input, { ...allow, duplicate: true }, 10)).toBe('duplicate');
  expect(evaluateExternalReceiptAutoResume(goal, { ...input, expId: 'exp-02' }, allow, 10)).toBe('experiment_mismatch');
  expect(evaluateExternalReceiptAutoResume(goal, { ...input, goalId: 'old' }, allow, 10)).toBe('goal_mismatch');
  goal.budget.turnsUsed = goal.budget.maxTurns;
  expect(gate()).toBe('budget_exhausted');
  goal.budget.turnsUsed = 0;
  goal.budget.elapsedMs = goal.budget.maxDurationMs;
  expect(gate()).toBe('budget_exhausted');
  goal.budget.elapsedMs = 0;
  goal.externalWait = { ...goal.externalWait!, autoResume: false };
  expect(gate()).toBe('disabled');
  for (const kind of ['manual','wait_human','budget_turns','budget_time','stagnant','lead_error'] as const) {
    goal.pauseKind = kind;
    expect(gate()).toBe('not_waiting');
  }
});

it('validates wait decisions and only infers an unambiguous pending experiment', () => {
  const goal = waiting();
  const parse = (options = {}) => parseTeamOps('<team-ops>' + JSON.stringify({
    tasks: [], decision: { action: 'wait_external', reason: '评测中', ...options },
  }) + '</team-ops>', { goal, agents, verifiers: [] });
  expect(parse().ops?.decision.expId).toBe('exp-01');
  expect(parse({ expId: 'old' }).error).toBeTruthy();
  expect(parse({ waitTimeoutMinutes: 1441 }).error).toBeTruthy();
  goal.experiments!.records.push({ ...goal.experiments!.records[0]!, id: 'exp-02' });
  expect(parse().error).toBeTruthy();
  expect(parse({ expId: 'exp-02', autoResume: false }).ops?.decision.autoResume).toBe(false);
});

it('indexes cold rooms incrementally and treats legacy pauses conservatively', () => {
  const dir = temp();
  const store = new SessionStore(dir);
  const goal = waiting();
  store.createSession({ id: 'test', createdAt: 1, updatedAt: 1, cwd: dir });
  store.appendGoalState('test', { activeGoal: goal });
  expect(store.listSessions()[0]?.goalAttention).toMatchObject({ status: 'wait_external', expId: 'exp-01' });
  goal.pauseKind = undefined;
  goal.externalWait = undefined;
  expect(normalizeLoadedGoalSnapshot({ activeGoal: goal }).activeGoal?.pauseKind).toBe('manual');
  goal.waitingQuestion = '继续？';
  store.appendGoalState('test', { activeGoal: goal });
  expect(store.listSessions()[0]?.goalAttention?.status).toBe('wait_human');
  expect(new SessionStore(dir).listSessions()[0]?.goalAttention?.status).toBe('wait_human');
  store.appendGoalState('test', {});
  expect(store.listSessions()[0]?.goalAttention).toBeUndefined();
});

it('bounds stdout and lists, rejects escaping links, stores a real screenshot and discards forged IDs', () => {
  const cwd = temp();
  const outside = temp();
  mkdirSync(join(cwd, 'inside'));
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  writeFileSync(join(cwd, 'inside', 'a.png'), bytes);
  writeFileSync(join(outside, 'b.png'), bytes);
  symlinkSync(outside, join(cwd, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const collector = evidenceCollector(cwd);
  const record = {
    metrics: Array(20).fill({ name: '分数', value: 9 }),
    checks: Array(40).fill({ name: 'check', ok: false }),
    artifacts: ['../a.png', join(cwd, 'inside', 'a.png'), 'link/b.png', 'inside/a.png'].map(path =>
      ({ path, kind: 'screenshot', imageId: 'forged' })),
  };
  const prefix = 'BRAINSTORMIC_EVIDENCE_JSON:';
  collector.push(prefix + JSON.stringify(record));
  collector.push('\r\n' + prefix + JSON.stringify({ ...record, junk: 'a'.repeat(33000) }) + '\n' + prefix + '{');
  const proof = collector.finish()!;
  expect(proof.metrics).toHaveLength(16);
  expect(proof.checks).toHaveLength(32);
  expect(proof.artifacts).toHaveLength(1);
  expect(proof.artifacts![0]?.imageId).toBeUndefined();
  const saved = attachScreenshots(proof, cwd, cwd);
  expect(saved.evidence.artifacts?.[0]?.imageId).toBe(saved.images[0]!.hash);
  expect(readImage(cwd, saved.images[0]!).bytes).toEqual(bytes);
  expect(sanitizeEvidence({ artifacts: Array(20).fill(record.artifacts[3]) }, cwd)?.artifacts).toHaveLength(8);
});

it('keeps the raw process exit code while a failed check prevents acceptance', async () => {
  const cwd = temp();
  writeFileSync(join(cwd, 'test.cjs'), "console.log('BRAINSTORMIC_EVIDENCE_JSON:' + JSON.stringify({checks:[{name:'交互',ok:false}]}));");
  const report = await runVerifierCommand(cwd, { id: 'v', name: 'v', command: 'node test.cjs' });
  expect(report.exitCode).toBe(0);
  expect(report.ok).toBe(false);
  expect(report.evidence?.checks?.[0]?.name).toBe('交互');
});

it('persists a busy receipt once and retires its wait without waking the room', () => {
  const cwd = temp();
  const goal = waiting();
  goal.externalWait = { ...goal.externalWait!, timeoutAt: Date.now() + 60_000 };
  const store = new SessionStore(cwd);
  store.createSession({ id: 'test', createdAt: 1, updatedAt: 1, cwd });
  store.appendGoalState('test', { activeGoal: goal });
  const room = new BrainstormRoom({
    cwd, store, existingSession: store.loadSession('test')!, adapters: new Map(), config: { ...DEFAULT_CONFIG, agents },
  });
  const input = { goalId: goal.id, expId: 'exp-01', score: 42, receiptId: 'event-1' };
  expect(room.recordGoalExternalReceipt(input, { auto: true, busy: true })).toMatchObject({
    ok: true, autoResumeSkippedReason: 'room_busy',
  });
  expect(room.recordGoalExternalReceipt(input, { auto: true, busy: false }).duplicate).toBe(true);
  const saved = store.loadSession('test')!.goal!.activeGoal!;
  expect(saved.status).toBe('paused');
  expect(saved.pauseKind).toBe('manual');
  expect(saved.supervisorNotes).toHaveLength(1);
  expect(saved.experiments!.records[0]?.externalMetric?.score).toBe(42);
});
