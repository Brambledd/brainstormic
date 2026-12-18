import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { availablePlan, browserScript, browsers, changedFiles, retryPlan, selectPlan } from './verification-plan.mjs';
import { isRunId, readJSON, runOnce } from './verification-run.mjs';

const cwd = process.cwd();
const root = join(cwd, '.brainstormic', 'verification');
const [mode = 'full', ...args] = process.argv.slice(2);
const vitest = fileURLToPath(new URL('./vitest.mjs', import.meta.resolve('vitest/package.json')));
const tsc = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));

function node(argv, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv, {
      cwd, env: { ...process.env, ...env }, stdio: 'inherit', windowsHide: true,
    });
    child.once('error', reject);
    child.once('close', code => resolve(code ?? 1));
  });
}

function resolvePlan(paths) {
  if (mode === 'failed') {
    const id = paths[0] ?? readJSON(join(root, 'latest.json'))?.id;
    if (paths.length > 1 || !isRunId(id)) throw Error('请提供有效的失败运行 ID');
    return retryPlan(readJSON(join(root, id, 'result.json')));
  }
  const targeted = mode === 'unit' || mode === 'changed';
  if (!targeted && paths.length) throw Error('This verification mode takes no file arguments');
  const inputs = targeted && !paths.length ? changedFiles(cwd) : paths;
  const plan = selectPlan(mode, inputs);
  if (mode === 'e2e') return plan;
  const available = availablePlan(plan, existsSync);
  if (available.stages.length !== plan.stages.length) console.log('Skipping unavailable local E2E suites');
  return available;
}

async function run() {
  // Preserve the original CLI for custom Vitest filters and reporter flags.
  if (mode === 'test' && args.length && !args.includes('--plan')) {
    const workers = args.some(arg => /^--maxWorkers(?:=|$)/.test(arg)) ? [] : ['--maxWorkers=3'];
    return node([vitest, 'run', ...workers, ...args]);
  }
  const plan = resolvePlan(args.filter(arg => arg !== '--plan' && arg !== '--'));
  console.log('Plan:', plan.stages.join(' → '), plan.files?.join(' ') ?? '', plan.fallback ? '(conservative fallback)' : '');
  if (args.includes('--plan')) return 0;
  const result = await runOnce({
    cwd, plan,
    onJoin: id => console.log('Joining active verification', id),
    async execute(name, dir, id) {
      console.log('\n[' + id + '] ' + name);
      if (name === 'types') return { exitCode: await node([tsc, '--noEmit']) };
      if (name === 'web') return { exitCode: await node(['scripts/check-web-syntax.mjs']) };
      if (name === 'tests') {
        const reportPath = join(dir, 'tests.json');
        const exitCode = await node([vitest, 'run', '--maxWorkers=3', '--reporter=default',
          '--reporter=./scripts/verification-reporter.mjs', ...(plan.files ?? [])],
        { BRAINSTORMIC_TEST_REPORT: reportPath });
        const summary = readJSON(reportPath);
        const missing = plan.files?.filter(file => !summary?.files.some(f => f.file === file));
        if (!exitCode && (!summary || missing?.length)) throw Error('Missing Vitest results: ' + (missing ?? []).join(', '));
        return { exitCode, ...summary };
      }
      if (!browsers.includes(name)) throw Error('Unknown stage');
      const script = browserScript(name);
      if (!existsSync(script)) throw Error('Local E2E script required: ' + script);
      return { exitCode: await node([script], {BRAINSTORMIC_VERIFY_ID: id}) };
    },
  });
  for (const s of result.steps) console.log(s.name, s.exitCode === 0 ? 'PASS' : 'FAIL', s.durationMs + 'ms');
  console.log(result.state, result.durationMs + 'ms', join(root, result.id, 'result.json'));
  if (result.state === 'stale') console.error('验证期间输入已变化，请重新验证当前版本。');
  if (result.state === 'failed') console.error('复测失败项 → pnpm verify:failed ' + result.id);
  return result.state === 'passed' ? 0 : 1;
}

process.exitCode = await run();
