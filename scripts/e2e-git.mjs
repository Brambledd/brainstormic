import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const cwd = await mkdtemp(join(tmpdir(), 'brainstormic-e2e-git-'));
const bareRemote = await mkdtemp(join(tmpdir(), 'brainstormic-e2e-remote-'));
const shotsDir = join(process.cwd(), '.brainstormic', 'git-deliverable');
mkdirSync(shotsDir, { recursive: true });

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'E2E User',
  GIT_AUTHOR_EMAIL: 'e2e@example.com',
  GIT_COMMITTER_NAME: 'E2E User',
  GIT_COMMITTER_EMAIL: 'e2e@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
};

function gitSync(args, dir = cwd) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd: dir,
    env: gitEnv,
    encoding: 'utf-8',
    windowsHide: true,
  }).trim();
}

// Initialize bare remote + temporary Git repo with pre-staged README, nested long filename, and untracked file
gitSync(['init', '--bare', '-b', 'master'], bareRemote);
gitSync(['init', '-b', 'master']);
gitSync(['config', 'user.name', 'E2E User']);
gitSync(['config', 'user.email', 'e2e@example.com']);
const nestedRel = 'src/very/deep/nested/directory/with-an-extra-long-module-filename-for-layout-check.ts';
mkdirSync(join(cwd, 'src/very/deep/nested/directory'), { recursive: true });
writeFileSync(join(cwd, '.gitignore'), '.brainstormic/\nbrainstormic.config*.json\n', 'utf-8');
writeFileSync(join(cwd, 'README.md'), '# Demo Project\n', 'utf-8');
writeFileSync(join(cwd, nestedRel), 'export const status = "initial";\n', 'utf-8');
gitSync(['add', '.gitignore', 'README.md', nestedRel]);
gitSync(['commit', '-m', 'initial commit']);
gitSync(['remote', 'add', 'origin', bareRemote]);
gitSync(['remote','add','upstream',bareRemote]);
gitSync(['push', '-u', 'origin', 'master']);

// Create pre-staged README change + unstaged nested change + untracked keep.txt
writeFileSync(join(cwd, 'README.md'), '# Demo Project\n\nPre-staged docs update.\n', 'utf-8');
gitSync(['add', 'README.md']);
writeFileSync(join(cwd, 'keep.txt'), 'untracked note should stay untracked\n', 'utf-8');

const agents = [
  {
    id: 'coder',
    name: 'Coder',
    aliases: ['@coder'],
    enabled: true,
    adapter: 'custom-cli',
    command: process.execPath,
    extraArgs: [
      '-e',
      `
      const fs = require('node:fs');
      const path = require('node:path');
      const prompt = fs.readFileSync(0, 'utf8');
      if (!prompt.trim()) process.exit(1);
      const target = path.join(process.cwd(), ${JSON.stringify(nestedRel)});
      fs.writeFileSync(target, 'export const status = "updated-by-agent";\\n', 'utf8');
      console.log('已更新目标模块的状态字段，请打开本轮改动查看。');
      `,
    ],
  },
  {
    id: 'reviewer',
    name: 'Reviewer',
    aliases: ['@reviewer'],
    enabled: true,
    adapter: 'custom-cli',
    command: process.execPath,
    extraArgs: ['-e', 'console.log("已收到评审引用");'],
  },
];

async function verify(url) {
  const executablePath = process.env.E2E_BROWSER_PATH;
  const browser = await chromium.launch(
    executablePath ? { executablePath } : process.platform === 'win32' ? { channel: 'msedge' } : {},
  );
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === url ? route.continue() : route.abort(),
    );
    await page.goto(url);
    await page.locator('#btn-toggle-git').waitFor();

    // 1. Topbar status & mutual exclusion with right inspector
    await page.locator('#git-branch-name').getByText('master').waitFor();
    await page.locator('#git-branch-count').getByText('· 本地 2').waitFor();
    await page.locator('#btn-toggle-right').click();
    await page.locator('#panel-rules').waitFor({ state: 'visible' });
    await page.locator('#btn-toggle-git').click();
    await page.locator('#git-rail').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#inspector-rail').isVisible(), false);
    await page.locator('#btn-close-git').click();
    await page.locator('#panel-rules').waitFor({ state: 'visible' });
    await page.locator('#btn-close-inspector').click();

    // 2. Agent modifies file -> Turn Delta card -> Turn Snapshot -> Quote to Composer (zero send)
    await page.locator('#msg-input').fill('@coder 修改组件状态');
    await page.locator('#msg-input').press('Enter');
    await page.locator('.turn-delta-card').waitFor({ state: 'visible' });
    await page.locator('.turn-delta-card').click();
    await page.locator('#git-tab-turn[aria-selected="true"]').waitFor();
    await page.locator('#git-files-list .git-file-row').first().click();
    await page.locator('#git-dialog[open]').waitFor();
    await page.getByRole('button', { name: '引用到讨论' }).click();
    await page.locator('#composer-quote').waitFor({ state: 'visible' });
    assert.match(await page.locator('#composer-quote-body').innerText(), /回合快照/);

    // 3. Repo tab -> screenshot -> Diff -> Stage -> Prepare Commit -> Stale check -> Real Commit
    await page.locator('#git-tab-repo').click();
    await page.locator('#git-branch-count').getByText('· 本地 3').waitFor();
    await page.screenshot({ path: join(shotsDir, 'desktop-default.png') });

    const nestedRow = page.locator('#git-files-list .git-file-row', { hasText: 'with-an-extra-long-module-filename-for-layout-check.ts' }).first();
    await nestedRow.click();
    await page.locator('#git-dialog[open]').waitFor();
    await page.locator('#git-dialog .git-diff-pre').waitFor({ state: 'visible' });
    await page.screenshot({ path: join(shotsDir, 'diff-review.png') });
    await page.getByRole('button', { name: '暂存此文件' }).click();
    await page.locator('#git-dialog').waitFor({ state: 'hidden' });

    // Open commit review dialog -> shows both README.md and nested .ts file, with auto-prefilled session edit summary
    await page.locator('#btn-git-primary').getByText('核对提交 · 2 个文件').click();
    await page.locator('#git-dialog[open]').waitFor();
    await page.locator('.git-review-list .git-file-row', { hasText: 'README.md' }).waitFor();
    const autoPrefilled = await page.locator('#git-commit-message').inputValue();
    assert.match(autoPrefilled, /已更新目标模块的状态字段/);
    assert.equal(await page.locator('#git-dialog .git-btn-primary').isDisabled(), false);
    await page.locator('#git-commit-message').fill('更新组件状态并保留测试说明');
    await page.screenshot({ path: join(shotsDir, 'commit-review.png') });

    // Simulate external index drift between prepare & confirm -> 409 preserves draft
    writeFileSync(join(cwd, 'extra-external.txt'), 'external drift\n', 'utf-8');
    gitSync(['add', 'extra-external.txt']);
    await page.locator('#git-dialog .git-btn-primary').click();
    await page.locator('#git-dialog .git-note.err').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#git-commit-message').inputValue(), '更新组件状态并保留测试说明');

    // Re-prepare & complete commit
    await page.getByRole('button', { name: '重新核对' }).click();
    await page.locator('.git-review-list .git-file-row', { hasText: 'extra-external.txt' }).waitFor();
    await page.locator('#git-dialog .git-btn-primary').click();
    await page.locator('#git-dialog').waitFor({ state: 'hidden' });

    assert.equal(gitSync(['show', `HEAD:${nestedRel}`]), 'export const status = "updated-by-agent";');
    assert.ok(gitSync(['status', '--porcelain']).includes('?? keep.txt'));

    // 3b. Push button -> Push review dialog -> Real push to bare remote
    await page.locator('#btn-git-push').getByText('推送 ↑1').waitFor();
    await page.locator('#btn-git-push').click();
    await page.locator('#git-dialog[open]').waitFor();
    await page.locator('.git-push-commit-row', { hasText: '更新组件状态并保留测试说明' }).waitFor();
    await page.screenshot({ path: join(shotsDir, 'push-review.png') });
    await page.locator('#git-dialog .git-btn-primary').click();
    await page.locator('#git-dialog').waitFor({ state: 'hidden' });
    await page.locator('#btn-git-push').getByText('已同步').waitFor();
    assert.equal(gitSync(['rev-parse', 'refs/heads/master'], bareRemote), gitSync(['rev-parse', 'HEAD']));

    // 3c. Inline quick stage (+) & unstage (−) on untracked keep.txt
    const keepRow = page.locator('#git-files-list .git-file-item', { hasText: 'keep.txt' }).first();
    await keepRow.locator('.git-row-stage-btn').click();
    await page.locator('#btn-git-primary').getByText('核对提交 · 1 个文件').waitFor();
    const keepStagedRow = page.locator('#git-files-list .git-file-item', { hasText: 'keep.txt' }).first();
    await keepStagedRow.locator('.git-row-stage-btn').click();
    await page.locator('#btn-git-primary').getByText('暂存并提交 · 1').waitFor();

    // Peer updates the tracked branch. A read must not touch refs or the dirty worktree.
    const peer = await mkdtemp(join(tmpdir(), 'bs-peer-'));
    const before = gitSync(['rev-parse','HEAD']);
    try {
      gitSync(['clone',bareRemote,'.'],peer);
      writeFileSync(join(peer,'incoming.ts'),'export const incoming = true;\n');
      gitSync(['add','incoming.ts'],peer);
      gitSync(['commit','-m','来自协作者的更新'],peer);
      gitSync(['push','origin','master'],peer);
    } finally { await rm(peer,{recursive:true,force:true,maxRetries:4}); }
    await page.locator('#btn-git-fetch').click();
    await page.locator('#git-tab-remote').getByText('远端更新 ↓1').waitFor();
    assert.equal(gitSync(['rev-parse','origin/master']),before);
    await page.locator('#git-push-remote').selectOption('upstream');
    await page.locator('#btn-git-push').getByText('核对推送').waitFor();
    await page.screenshot({path:join(shotsDir,'local-status.png')});
    await page.locator('#git-tab-remote').click();
    assert.ok(await page.locator('#btn-git-primary').isDisabled());
    await page.screenshot({path:join(shotsDir,'remote-updates.png')});
    await page.locator('.git-incoming-row').click();
    await page.locator('.git-incoming-patch .plus',{hasText:'incoming = true'}).waitFor();
    await page.screenshot({path:join(shotsDir,'incoming-diff.png')});
    await page.keyboard.press('Escape');
    await rm(join(cwd,'keep.txt'));
    await page.locator('#btn-git-refresh').click();
    await page.locator('#btn-git-primary:enabled').click();
    await page.getByRole('button',{name:'确认拉取'}).click();
    await page.locator('#git-dialog').waitFor({state:'hidden',timeout:30000});
    assert.equal(gitSync(['rev-parse','HEAD']),gitSync(['rev-parse','master'],bareRemote));
    await page.locator('#git-tab-repo').click();

    // 4. Conflict state & screenshot
    gitSync(['checkout', '-b', 'branch-b']);
    writeFileSync(join(cwd, 'README.md'), 'Branch B version\n', 'utf-8');
    gitSync(['commit', '-am', 'branch b']);
    gitSync(['checkout', 'master']);
    writeFileSync(join(cwd, 'README.md'), 'Master version\n', 'utf-8');
    gitSync(['commit', '-am', 'master conflict']);
    try {
      gitSync(['merge', 'branch-b']);
    } catch {
      // expected conflict
    }
    await page.locator('#btn-git-refresh').click();
    await page.locator('#git-branch-count').getByText('· 冲突').waitFor();
    await page.screenshot({ path: join(shotsDir, 'conflict.png') });

    // 5. Mobile viewports (390px and 320px): zero horizontal overflow
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      if (!(await page.locator('#git-rail').isVisible())) {
        await page.locator('#btn-toggle-git').click();
      }
      await page.locator('#git-rail').waitFor({ state: 'visible' });
      const railOverflow = await page.locator('#git-rail').evaluate((n) => n.scrollWidth > n.clientWidth);
      const topbarOverflow = await page.locator('.topbar').evaluate((n) => n.scrollWidth > n.clientWidth);
      const topbarNoCollision = await page.evaluate(() => {
        const l = document.querySelector('.topbar-left')?.getBoundingClientRect();
        const r = document.querySelector('.topbar-right')?.getBoundingClientRect();
        return Boolean(l && r && l.right <= r.left + 1);
      });
      assert.equal(railOverflow, false, `Git rail overflowed at ${width}px`);
      assert.equal(topbarOverflow, false, `Topbar overflowed at ${width}px`);
      assert.equal(topbarNoCollision, true, `Topbar left/right overlapped at ${width}px`);
      if (width === 390) {
        await page.screenshot({ path: join(shotsDir, 'mobile.png') });
      }
    }

    assert.deepEqual(errors, []);
    console.log('PASS Git E2E 全流程（顶栏状态、互斥侧栏、快照引用、部分暂存、过期拦截、本地提交、推送目标、远端差异、脏工作区拦截、确认快进、冲突态与 390/320px 响应式）');
  } finally {
    await browser.close();
  }
}

let child;
let exited;
try {
  await writeFile(
    join(cwd, 'brainstormic.config.json'),
    JSON.stringify({ agents, permissionMode: 'full', allowEdit: true }),
  );
  child = fork(new URL('./e2e-server.mjs', import.meta.url), [], {
    cwd,
    execArgv: ['--import', import.meta.resolve('tsx')],
    windowsHide: true,
  });
  exited = new Promise((resolve) => child.once('exit', resolve));
  const { url } = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('E2E Git server startup timed out')), 15000);
    child.once('message', (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    exited.then((code) => {
      clearTimeout(timer);
      reject(new Error('E2E Git server exited: ' + code));
    });
  });

  await verify(url);
} finally {
  if (child?.pid) {
    if (child.connected) child.disconnect();
    const timer = setTimeout(() => child.kill(), 3000);
    await exited;
    clearTimeout(timer);
  }
  await rm(cwd, { recursive: true, force: true, maxRetries: 4 });
  await rm(bareRemote, { recursive: true, force: true, maxRetries: 4 });
}
