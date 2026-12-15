import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { GitDriver, type GitRunOptions } from './driver.js';
import { isProtectedPath, type GitStatusSnapshot } from './status.js';

export class GitServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
  }
}

export function trackingTarget(s: GitStatusSnapshot) {
  const remote = [...s.remotes].sort((a, b) => b.length - a.length).find((r) => s.upstream?.startsWith(r + '/'));
  if (!remote || !s.upstream) throw new GitServiceError(409, 'NO_UPSTREAM', '当前分支没有可用的远端跟踪分支。');
  return { remote, branch: s.upstream.slice(remote.length + 1) };
}

export function validTarget(s: GitStatusSnapshot, remote: string, branch: string) {
  if (
    !s.remotes.includes(remote) ||
    !/^[\w][\w.-]*$/.test(remote) ||
    !branch ||
    branch.startsWith('-') ||
    /[\s~^:?*[\x00-\x1f\x7f\\]|@{|\.\.|(^|\/)\.|\.lock(\/|$)|\/\/|[./]$/.test(branch)
  ) {
    throw new GitServiceError(400, 'INVALID_TARGET', '请选择已配置的远端和有效的分支名。');
  }
}

export const network = {
  GIT_ALLOW_PROTOCOL: 'https:http:ssh:file:git',
  GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=10',
  GIT_NO_LAZY_FETCH: '1',
};

export const fetchFlags = [
  'fetch',
  '--no-tags',
  '--no-auto-maintenance',
  '--no-recurse-submodules',
  '--no-write-fetch-head',
  '--refmap=',
  '--',
];

async function output(driver: GitDriver, opts: GitRunOptions) {
  const res = await driver.run({ timeoutMs: 30000, ...opts });
  if (res.timedOut || res.aborted) throw new GitServiceError(504, 'REMOTE_TIMEOUT', '远端检查超时，请重试。');
  if (res.truncated) throw new GitServiceError(413, 'REMOTE_LIMIT', '远端差异过大，请在本机 Git 客户端查看。');
  if (res.exitCode !== 0)
    throw new GitServiceError(502, 'REMOTE_FAILED', '无法读取远端，请检查网络、远端配置及本机凭据。');
  return res.stdout.toString('utf8');
}

// Inspect the effective endpoint, including pushurl. Never put its credentials in responses.
export async function endpoint(
  driver: GitDriver,
  s: GitStatusSnapshot,
  remote: string,
  branch: string,
  push = false,
) {
  validTarget(s, remote, branch);
  const cwd = s.repoRoot!;
  const raw = (
    await output(driver, { cwd, args: ['remote', 'get-url', ...(push ? ['--push'] : []), '--all', remote] })
  ).trim();
  if (!raw || /[\r\n]/.test(raw) || raw.startsWith('-') || /^\w+::/.test(raw)) {
    throw new GitServiceError(409, 'AMBIGUOUS_REMOTE', '远端地址无效或有多个目标，请在终端核对。');
  }
  const url = !isAbsolute(raw) && !raw.includes(':') ? resolve(cwd, raw) : raw;
  const fingerprint = createHash('sha256').update(url).digest('hex');
  const label = url
    .replace(/^[a-z]+:\/\/(?:[^/]*@)?/i, '')
    .replace(/^[^/]+@/, '')
    .split(/[?#]/)[0]!;
  const alias = 'review-' + randomUUID();
  const env = {
    ...network,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'remote.' + alias + '.url',
    GIT_CONFIG_VALUE_0: url,
  };
  return { fingerprint, label, env, alias };
}

export async function remoteTip(
  driver: GitDriver,
  s: GitStatusSnapshot,
  remote: string,
  branch: string,
  push = false,
) {
  const target = await endpoint(driver, s, remote, branch, push);
  const ref = 'refs/heads/' + branch;
  const raw = await output(driver, {
    cwd: s.repoRoot!,
    args: ['ls-remote', '--refs', '--', target.alias, ref],
    extraEnv: target.env,
  });
  const oid =
    raw
      .split('\n')
      .map((line) => line.split('\t'))
      .find((parts) => parts[1] === ref)?.[0] || null;
  if (oid && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid))
    throw new GitServiceError(502, 'BAD_REF', '无法确认远端版本。');
  return { ...target, oid };
}

function logRows(raw: string) {
  return raw
    .trimEnd()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [oid, shortOid, relativeDate, author, ...subject] = line.split('\x1f');
      return { oid: oid!, shortOid: shortOid!, relativeDate, author, subject: subject.join(' ') };
    });
}

export interface RemoteReview {
  branch: string;
  headOid: string;
  upstream: string;
  tip: string;
  checkedAt: number;
  ahead: number;
  behind: number;
  commits: ReturnType<typeof logRows>;
  blocked: string | null;
}

export function localChanges(s: GitStatusSnapshot) {
  return s.files.filter((f) => !(f.kind === 'untracked' && f.path.startsWith('.brainstormic/')));
}

export function pullBlock(s: GitStatusSnapshot, review: RemoteReview) {
  if (review.ahead && review.behind) return '分支已分叉，请在终端合并或变基。';
  if (review.blocked) return review.blocked;
  if (s.operation || s.counts.conflicted || s.truncated) return '仓库操作未完成或清单不完整。';
  if (localChanges(s).length) return '请先提交或自行保存本地改动，拉取只允许干净工作区快进。';
  return null;
}

// Fetch only missing objects into a private bare cache. Even in read-only
// workspaces no tracking refs, FETCH_HEAD, index or project files are changed.
export class RemoteReader {
  private dir?: string;
  private cache?: { key: string; review: RemoteReview; cwd: string; env: Record<string, string> };
  private flight?: { key: string; promise: Promise<RemoteReview> };
  private generation = 0;
  private closed = false;

  invalidate() {
    this.generation++;
    this.cache = undefined;
  }
  constructor(private driver: GitDriver) {}

  async refresh(s: GitStatusSnapshot, force = false): Promise<RemoteReview> {
    if (this.closed || !s.repoRoot || !s.headOid || !s.branch || !s.upstream || s.detached) {
      throw new GitServiceError(409, 'NO_UPSTREAM', '当前分支未跟踪远端。');
    }
    const key = JSON.stringify([this.generation, s.repoId, s.branch, s.headOid, s.upstream, s.ahead, s.behind]);
    if (this.flight) {
      if (this.flight.key === key) return this.flight.promise;
      await this.flight.promise.catch(() => {});
      return this.refresh(s, force);
    }
    if (!force && this.cache?.key === key && Date.now() - this.cache.review.checkedAt < 60000)
      return this.cache.review;
    const promise = this.read(s, key).finally(() => {
      this.flight = undefined;
    });
    this.flight = { key, promise };
    return promise;
  }

  private async read(s: GitStatusSnapshot, key: string) {
    const { remote, branch } = trackingTarget(s);
    const target = await remoteTip(this.driver, s, remote, branch);
    const tip = target.oid;
    if (!tip) throw new GitServiceError(409, 'UPSTREAM_GONE', '远端已找不到跟踪的分支。');
    const head = s.headOid!;
    let cwd = s.repoRoot!;
    let env: Record<string, string> = network;
    const local = (args: string[]) => output(this.driver, { cwd, args, extraEnv: env });
    if (
      tip !== head &&
      (await this.driver.run({ cwd, args: ['cat-file', '-e', tip + '^{commit}'], extraEnv: env })).exitCode !== 0
    ) {
      const objects = (await local(['rev-parse', '--path-format=absolute', '--git-path', 'objects'])).trim();
      if (!this.dir) {
        const dir = await mkdtemp(join(tmpdir(), 'brainstormic-remote-'));
        this.dir = dir;
        await output(this.driver, {
          cwd: dir,
          args: ['init', '--bare', '--template=', '--object-format=' + (head.length === 64 ? 'sha256' : 'sha1')],
        });
      }
      cwd = this.dir;
      env = { ...network, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects) };
      await local(['update-ref', 'refs/heads/base', head]);
      if (
        (await this.driver.run({ cwd, args: ['cat-file', '-e', tip + '^{commit}'], extraEnv: env })).exitCode !== 0
      ) {
        await output(this.driver, {
          cwd,
          args: [
            ...fetchFlags,
            target.alias,
            'refs/heads/' + branch + ':refs/remotes/incoming/' + remote + '/' + branch,
          ],
          extraEnv: { ...env, ...target.env },
          timeoutMs: 60000,
        });
      }
    }
    const counts =
      tip === head
        ? [0, 0]
        : (await local(['rev-list', '--left-right', '--count', head + '...' + tip]))
            .trim()
            .split(/\s+/)
            .map(Number);
    const [ahead, behind] = counts;
    if (!Number.isInteger(ahead) || !Number.isInteger(behind))
      throw new GitServiceError(409, 'BAD_COUNTS', '无法比较远端版本。');
    const commits = behind
      ? logRows(await local(['log', '-50', '--format=%H%x1f%h%x1f%as%x1f%an%x1f%s', head + '..' + tip]))
      : [];
    if (commits.some((item) => !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(item.oid))) {
      throw new GitServiceError(409, 'BAD_LOG', '无法解析远端提交。');
    }
    let blocked = null;
    if (behind && !ahead) {
      const names = await local([
        'diff',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--name-only',
        '-z',
        head,
        tip,
      ]);
      if (names.split('\0').filter(Boolean).some(isProtectedPath))
        blocked = '更新涉及受保护路径，请在终端核对后拉取。';
    }
    const review: RemoteReview = {
      branch: s.branch!,
      headOid: head,
      upstream: s.upstream!,
      tip,
      checkedAt: Date.now(),
      ahead: ahead!,
      behind: behind!,
      commits,
      blocked,
    };
    this.cache = { key, review, cwd, env };
    return review;
  }

  async diff(s: GitStatusSnapshot, oid: string) {
    const c = this.cache;
    if (
      !c ||
      c.review.headOid !== s.headOid ||
      c.review.upstream !== s.upstream ||
      s.branch !== c.review.branch ||
      !c.review.commits.some((item) => item.oid === oid)
    )
      throw new GitServiceError(409, 'STALE_REMOTE', '远端清单已变化，请重新刷新。');
    const read = (args: string[]) =>
      output(this.driver, { cwd: c.cwd, extraEnv: c.env, args, maxOutputBytes: 512 * 1024 });
    const args = [
      'diff-tree',
      '--root',
      '--no-commit-id',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--diff-merges=first-parent',
      '-r',
    ];
    const paths = (await read([...args, '--name-only', '-z', oid])).split('\0').filter(Boolean);
    if (paths.some(isProtectedPath))
      throw new GitServiceError(403, 'PROTECTED_PATH', '该提交含受保护路径，已隐藏差异。');
    return { patch: await read([...args, '-p', oid]), count: paths.length };
  }

  async dispose() {
    this.closed = true;
    await this.flight?.promise.catch(() => {});
    if (this.dir) await rm(this.dir, { recursive: true, force: true, maxRetries: 4 });
  }
}
