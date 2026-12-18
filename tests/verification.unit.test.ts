import { expect, it } from 'vitest';
import { availablePlan, retryPlan, full, selectPlan } from '../scripts/verification-plan.mjs';

it('maps relevant files, unions browser scopes and errs on the side of complete coverage', () => {
  const files = ['src/core/git/driver.ts', 'src/adapters/agy.ts'];
  const plan = selectPlan('changed', files);
  expect(plan.stages).toEqual(full);
  expect(plan.files).toContain('tests/git-workflow.test.ts');
  expect(plan.files).toContain('tests/parsers.test.ts');
  expect(selectPlan('unit', files).stages).toEqual(['tests']);
  expect(selectPlan('changed', ['README.md']).stages).toEqual(['types','web']);
  expect(selectPlan('changed', ['scripts/e2e-worktrees.mjs']).stages).toEqual(['types','web','tests','worktrees']);
  for (const paths of [null, ['src/core/room.ts'], ['package.json'], ['new.js']])
    expect(selectPlan('changed', paths)).toMatchObject({stages:full,fallback:true});
  expect(() => selectPlan('unit',['../other.ts'])).toThrow();
});

it('selects extracted units in clean clones and includes local suites when available', () => {
  const plan = selectPlan('changed', ['src/core/git/driver.ts']);
  const unit = 'tests/git-proxy.unit.test.ts';
  const local = 'tests/git-proxy.test.ts';
  expect(availablePlan(plan, file => file === unit)).toEqual({
    stages: ['types', 'web', 'tests'], files: [unit],
  });
  const files = new Set([unit, local, 'scripts/e2e-git.mjs']);
  expect(availablePlan(plan, file => files.has(file))).toEqual({
    stages: ['types', 'web', 'tests', 'git'], files: [local, unit],
  });
  expect(retryPlan({ state: 'failed', steps: [
    { name: 'tests', exitCode: 1, files: [{ file: unit, failed: true }] },
  ] })).toEqual({ stages: ['tests'], files: [unit] });
});
