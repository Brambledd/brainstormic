import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { changedFiles, full, selectPlan, retryPlan } from '../scripts/verification-plan.mjs';
import { fingerprint, readJSON, runOnce } from '../scripts/verification-run.mjs';
import { latestRequest } from '../scripts/e2e-fixture.mjs';
import { discoverDefaultVerifiers } from '../src/core/verifier.js';

const roots: string[] = [];
function temp() {
  const root = mkdtempSync(join(tmpdir(), 'bs-verification-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, {recursive:true,force:true,maxRetries:4});
});

describe('verification selection and reporting', () => {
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

  it('only retries the failed stage with known test paths and stops on the first failure', async () => {
    const cwd = temp();
    const execute = vi.fn(async (name: string) => name === 'tests'
      ? {exitCode:1, files:[{file:'tests/room.test.ts',failed:true},{file:'tests/web.test.ts',failed:false}]}
      : {exitCode:0});
    const result = await runOnce({cwd, plan:{stages:full}, execute, snapshot:()=>'a'});
    expect(result.state).toBe('failed');
    expect(execute).toHaveBeenCalledTimes(3);
    expect(retryPlan(result)).toEqual({stages:['tests'],files:['tests/room.test.ts']});
    const saved = readJSON(join(cwd,'.brainstormic','verification',result.id,'result.json'));
    expect(saved).toEqual(result);
    expect(saved.steps.every((s: any) => s.durationMs >= 0)).toBe(true);
    expect(retryPlan({state:'failed',steps:[{exitCode:1,name:'worktrees'}]})).toEqual({stages:['worktrees']});
    expect(() => retryPlan({state:'failed',steps:[{exitCode:1,name:'unknown'}]})).toThrow();
    saved.steps.at(-1).files[0].file = '--config=other';
    expect(() => retryPlan(saved)).toThrow();
    expect(() => retryPlan({state:'passed'})).toThrow();
  });

  it('tracks changes to staged, unstaged and untracked inputs even with identical HEAD', () => {
    const cwd = temp();
    const git = (...args: string[]) => execFileSync('git', args, { cwd, windowsHide:true });
    git('init','-b','main');
    writeFileSync(join(cwd,'.gitignore'),'.brainstormic/\n');
    const file = join(cwd,'a.ts');
    writeFileSync(file,'aaa');
    git('add','.');
    git('-c','user.name=Test','-c','user.email=t@example.com','commit','-m','initial');
    const initial = fingerprint(cwd);
    expect(initial).toBeTruthy();
    writeFileSync(file,'bbb');
    git('add','a.ts');
    const staged = fingerprint(cwd);
    writeFileSync(file,'ccc');
    const unstaged = fingerprint(cwd);
    writeFileSync(join(cwd,'b.ts'),'new');
    expect(new Set([initial,staged,unstaged,fingerprint(cwd)]).size).toBe(4);
    expect(changedFiles(cwd)).toEqual(['a.ts','b.ts']);
    expect(fingerprint(temp())).toBeNull();
  }, 15000);

  it('coalesces only overlapping identical plans and inputs, never a historical result', async () => {
    const cwd = temp();
    let release!: () => void;
    const hold = new Promise<void>(r => {release = r;});
    const execute = vi.fn(async () => { await hold; return {exitCode:1}; });
    const options = { cwd, plan:{stages:['types']}, execute, snapshot:()=>'same' };
    const owner = runOnce(options);
    const onJoin = vi.fn();
    const follower = runOnce({...options, onJoin});
    const distinct = [
      runOnce({...options,cwd:temp()}), runOnce({...options,snapshot:()=>'other'}),
      runOnce({...options,plan:{stages:['web']}}),
    ];
    release();
    const first = await owner;
    expect(onJoin).toHaveBeenCalledWith(first.id);
    expect(await follower).toEqual(first);
    expect((await Promise.all(distinct)).every(r => r.id !== first.id)).toBe(true);
    expect(execute).toHaveBeenCalledTimes(4);
    expect((await runOnce(options)).id).not.toBe(first.id);
  });

  it('rejects drift and releases the shared slot on exceptions', async () => {
    let input = 'before';
    const options = {cwd:temp(), plan:{stages:['types']}, snapshot:()=>input};
    expect((await runOnce({...options,execute:async()=>{input='after'; return {exitCode:0};}})).state).toBe('stale');
    await expect(runOnce({...options,execute:async()=>{throw Error('stopped');}})).rejects.toThrow('stopped');
    expect((await runOnce({...options,execute:async()=>({exitCode:0})})).state).toBe('passed');
  });

  it('distinguishes the latest user task from old fixture prompts and honors the current inbox relay', () => {
    const prompt = '### You\nSLOW_BG_TASK\n\n### Writer\nold\n\n### You [chat]\nnew\n\n### Writer\nold';
    expect(latestRequest(prompt)).toBe('new');
    expect(latestRequest(prompt + '\n\n---\n\n[本轮指令]\n尚未读取的补充消息\n补充纸条')).toContain('补充纸条');
  });

  it('offers project commands with budgets distinct from the short syntax checks', () => {
    const cwd = temp();
    writeFileSync(join(cwd,'package.json'),readFileSync(join(process.cwd(),'package.json')));
    const limits = Object.fromEntries(discoverDefaultVerifiers(cwd).map(v=>[v.id,v.timeoutMs]));
    expect(limits.test).toBeGreaterThan(limits.typecheck!);
    expect(limits.verify).toBeGreaterThan(limits.test!);
    expect(limits['verify:changed']).toBeTruthy();
  });
});
