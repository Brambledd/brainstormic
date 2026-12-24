import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export function verificationDir(cwd) {
  return join(cwd, existsSync(join(cwd, '.brainstormic')) ? '.brainstormic' : '.stormic', 'verification');
}

export const isRunId = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);

export function readJSON(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export function saveJSON(path, data) {
  const temp = path + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', {flag:'wx'});
  renameSync(temp, path);
}

// Include staged, unstaged and untracked content. Never fingerprint a directory
// outside this repository (including an uninitialized submodule or symlink).
export function fingerprint(cwd) {
  const hash = createHash('sha256');
  const git = args => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] });
  try {
    const root = realpathSync(cwd);
    const head = git(['rev-parse','HEAD']).trim();
    hash.update(JSON.stringify([root, head, process.version, process.execPath, process.platform, process.arch,
      process.env.PATH, process.env.NODE_OPTIONS, process.env.NODE_ENV, process.env.CI, process.env.E2E_BROWSER_PATH]));
    hash.update(git(['ls-files', '--stage', '-z', '--', '.']));
    const files = git(['ls-files','--cached','--others','--exclude-standard','-z','--','.'])
      .split('\0').filter(file => file && !/^\.(?:brain)?stormic\//.test(file)).sort();
    for (const file of files) {
      const path = join(root, file);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      hash.update(JSON.stringify([file, stat?.mode, stat?.mtimeMs, stat?.size]));
      if (!stat) continue;
      if (!stat.isFile() || stat.size > 32 * 1024 * 1024 || realpathSync(path) !== path) return null;
      hash.update(readFileSync(path));
    }
    return hash.digest('hex');
  } catch {
    return null; // Uncertain inputs never share an invocation.
  }
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}

// Atomic publication via a hard link avoids readers seeing a partially written PID.
// Only the owner removes its lock. A dead PID occupies a skipped slot without
// risking deletion of a replacement lock held by another process.
function claim(base, key, owner) {
  const file = join(base, owner.id, 'owner.json');
  saveJSON(file, owner);
  for (let slot = 0; slot < 16; slot++) {
    const lock = join(base, key + '.' + slot + '.lock');
    try {
      linkSync(file, lock);
      return { release: () => unlinkSync(lock) };
    } catch (err) {
      if (err.code !== 'EEXIST') return {}; // Filesystem without hard links.
      const other = readJSON(lock);
      if (!other) { slot--; continue; }
      if (isRunId(other.id) && other.key === key && alive(other.pid)) return { other };
    }
  }
  return {};
}

export async function runOnce({ cwd, plan, execute, onJoin, snapshot = fingerprint }) {
  const base = verificationDir(cwd);
  const id = randomUUID();
  const dir = join(base, id);
  mkdirSync(base, { recursive: true });
  const input = snapshot(cwd);
  const key = createHash('sha256').update(JSON.stringify([input, plan])).digest('hex');
  mkdirSync(dir);
  const { other, release } = input ? claim(base, key, {id, key, pid: process.pid}) : {};
  if (other) {
    saveJSON(join(dir, 'joined.json'), { id: other.id });
    onJoin?.(other.id);
    // Waiting is local to this process. Stopping a follower cannot kill the owner.
    const deadline = Date.now() + 30 * 60_000;
    while (Date.now() < deadline) {
      const running = alive(other.pid);
      const result = readJSON(join(base, other.id, 'result.json'));
      if (result && result.id === other.id && result.key === key) {
        if (snapshot(cwd) !== input) throw Error('验证期间输入已变化，请重新运行');
        return result;
      }
      if (!running) throw Error('共享验证进程已退出，结果未确认');
      await delay(250);
    }
    throw Error('等待共享验证超时');
  }
  const report = { id, key, input, plan, startedAt: Date.now(), steps: [], state: 'running' };
  try {
    const record = () => saveJSON(join(dir, 'progress.json'), report);
    record();
    for (const name of plan.stages) {
      const step = { name, startedAt: Date.now() };
      report.steps.push(step);
      record();
      Object.assign(step, await execute(name, dir, id), { finishedAt: Date.now() });
      step.durationMs = step.finishedAt - step.startedAt;
      record();
      if (step.exitCode !== 0) break;
    }
    report.state = report.steps.some(s => s.exitCode !== 0) ? 'failed' : 'passed';
    if (input && snapshot(cwd) !== input) report.state = 'stale';
  } catch (error) {
    report.state = 'error';
    throw error;
  } finally {
    try {
      report.finishedAt = Date.now();
      report.durationMs = report.finishedAt - report.startedAt;
      saveJSON(join(dir, 'progress.json'), report);
      saveJSON(join(dir, 'result.json'), report);
      saveJSON(join(base, 'latest.json'), { id });
    } finally {
      release?.();
    }
  }
  return report;
}
