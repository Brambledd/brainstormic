import { execFileSync } from 'node:child_process';
import { relative, resolve, sep } from 'node:path';

export const browsers = ['room', 'git', 'workspaces', 'worktrees'];
const checks = ['types', 'web'];
export const full = [...checks, 'tests', ...browsers];
const rules = [
  [/^src\/adapters\/agy\.ts$/, 'parsers token-accounting turn-timing hooks', 'room'],
  [/^src\/adapters\/codex\.ts$/, 'codex-adapter parsers token-accounting turn-timing', 'room'],
  [/^src\/adapters\/(?:claude|gemini)\.ts$/, 'parsers api-stream codex-adapter turn-timing', 'room'],
  [/^src\/core\/git\//, 'git-resolution git-driver git-workflow git-proxy web-git', 'git workspaces worktrees'],
  [/^src\/core\/(?:context|mention)\.ts$/, 'context-window context-dedup context-guards-vote mention room-execution', 'room'],
  [/^src\/core\/turn-timing\.ts$/, 'turn-timing parsers', ''],
  [/^src\/core\/(?:workspace-coordinator|checkpoint|verifier)\.ts$/, 'room-concurrency live-collaboration hardening-batch2 hardening-batch3 web-git managed-worktrees', 'room git workspaces worktrees'],
  [/^src\/web\/(?:public\/modules\/)?file-preview\./, 'file-preview web', 'room worktrees'],
  [/^src\/web\/(?:worktree-manager\.ts|public\/modules\/worktrees\.js)$/, 'managed-worktrees web-workspaces file-preview', 'worktrees'],
  [/^src\/web\/public\/modules\/git-/, 'commit-summary web-git', 'git worktrees'],
  [/^src\/web\/public\/modules\/workspaces\.js$/, 'web-workspaces workspace-registry', 'workspaces worktrees'],
  [/^src\/web\/public\//, 'web static-files', 'room git workspaces worktrees'],
  [/^scripts\/e2e\.mjs$/, 'verification', 'room'],
  [/^scripts\/e2e-(git|workspaces|worktrees)\.mjs$/, 'verification', null],
  [/^scripts\/e2e-(fixture|server)\.mjs$/, 'verification', 'room git workspaces worktrees'],
];

export function changedFiles(cwd) {
  const git = args => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] })
    .split('\0').filter(Boolean);
  try {
    return [...new Set([
      ...git(['diff','--cached','--no-ext-diff','--name-only','--no-renames','-z','HEAD','--','.']),
      ...git(['diff','--no-ext-diff','--name-only','--no-renames','-z','HEAD','--','.']),
      ...git(['ls-files','--others','--exclude-standard','-z','--','.']),
    ])].sort();
  } catch {
    return null; // No reliable baseline, including an unborn branch.
  }
}

export function selectPlan(mode, paths, cwd = process.cwd()) {
  if (mode === 'full') return { stages: full };
  if (mode === 'quick') return { stages: checks };
  if (mode === 'test') return { stages: ['tests'] };
  if (mode === 'e2e') return { stages: browsers };
  if (!['unit', 'changed'].includes(mode)) throw Error('Unknown verification mode');
  const fallback = { stages: mode === 'unit' ? ['tests'] : full, fallback: true };
  if (!paths) return fallback;
  const files = new Set(), suites = new Set();
  for (const path of paths) {
    const file = relative(cwd, resolve(cwd, path)).split(sep).join('/');
    if (file === '..' || file.startsWith('../')) throw Error('Verification path outside workspace');
    if (/\.md$/i.test(file)) continue;
    if (/^tests\/[\w-]+(?:\.unit)?\.test\.ts$/.test(file)) {
      files.add(file);
      continue;
    }
    const rule = rules.find(([pattern]) => pattern.test(file));
    if (!rule) return fallback;
    const [pattern, tests, e2e] = rule;
    for (const name of tests.split(' ')) files.add('tests/' + name + '.test.ts');
    for (const suite of (e2e ?? file.match(pattern)[1]).split(' ')) if (suite) suites.add(suite);
  }
  const stages = mode === 'changed' || !files.size ? [...checks] : [];
  if (files.size) stages.push('tests');
  if (mode === 'changed') stages.push(...browsers.filter(name => suites.has(name)));
  return { stages, files: [...files].sort() };
}

// Reports are data, never executable commands. Repeat the complete failed file so a
// renamed test cannot produce a passing run in which everything was skipped.
export function retryPlan(report) {
  if (!report || report.state !== 'failed') throw Error('No failed stage in this run');
  const stage = report.steps.find(s => s.exitCode !== 0);
  if (!stage || !full.includes(stage.name)) throw Error('No known failed stage');
  if (stage.name !== 'tests') return { stages: [stage.name] };
  const files = stage.unhandled ? [] : stage.files?.filter(f => f.failed).map(f => f.file) ?? [];
  if (!files.every(f => /^tests\/[\w-]+(?:\.unit)?\.test\.ts$/.test(f))) throw Error('Invalid test path');
  return { stages: ['tests'], files };
}

export function availablePlan(plan, exists) {
  const stages = plan.stages.filter(name => !browsers.includes(name) ||
    exists(browserScript(name)));
  if (!plan.files?.length) return { ...plan, stages };
  const files = new Set();
  for (const file of plan.files) {
    const unit = file.replace(/(?<!\.unit)\.test\.ts$/, '.unit.test.ts');
    if (exists(file)) files.add(file);
    if (exists(unit)) files.add(unit);
  }
  // No matching local suite remains. Run all Vitest files for coverage.
  return { ...plan, stages, files: [...files].sort() };
}

export function browserScript(name) {
  return name === 'room' ? 'scripts/e2e.mjs' : 'scripts/e2e-' + name + '.mjs';
}
