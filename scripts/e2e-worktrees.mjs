import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { rm, writeFile } from 'node:fs/promises';
import { withFixture, runBrowser, fixtureInput, runGit } from './e2e-fixture.mjs';

await withFixture('worktrees', async ({ dir, shotsDir }) => {
  const cwd = dir('repo');
  runGit(cwd, ['init', '-b', 'main']);
  runGit(cwd, ['config', 'user.name', 'E2E']);
  runGit(cwd, ['config', 'user.email', 'e2e@example.com']);
  await writeFile(join(cwd, 'README.md'), '# worktree e2e\n');
  await writeFile(join(cwd, '.gitignore'), 'brainstormic.config*.json\n');
  runGit(cwd, ['add', 'README.md', '.gitignore']);
  runGit(cwd, ['commit', '-m', 'init']);
  // Leave dirty file on primary to prove isolation
  await writeFile(join(cwd, 'dirty-primary.txt'), 'stays on primary\n');

  const agents = ['甲方', '乙方'].map((name, i) => ({
    id: i ? 'beta' : 'alpha',
    name,
    aliases: [name],
    color: i ? '#4c8bf5' : '#fbbf24',
    avatar: '🦊',
    enabled: true,
    adapter: 'custom-cli',
    command: process.execPath,
    extraArgs: [
      '-e',
      `
      ${fixtureInput}

      if (prompt.includes('工作树生成文件')) {
        fs.writeFileSync('wt-deliverable.txt', 'hello from worktree\\n');
        console.log('已在工作树创建 wt-deliverable.txt');
      } else if (prompt.includes('主目录观察')) {
        console.log('主目录回执完成');
      } else {
        console.log('标准回复完成');
      }
      `,
    ],
  }));

  await runBrowser({ shotsDir, cwd, registry: dir('registry'), timeout: 12000, strictHttp: true, agents }, async ({ url, context, page, errors }) => {
    await page.goto(url, { waitUntil: 'networkidle' });

    // Open "+ 新讨论室" popover and select "独立工作树"
    await page.locator('#btn-new-session').click();
    await page.locator('#new-session-popover').waitFor({ state: 'visible' });
    await page.locator('[data-dir-mode="worktree"]').click();
    await page.locator('#new-room-wt-preview').getByText('brainstormic/wt-').waitFor();
    await page.locator('#new-room-wt-preview').getByText('未提交改动').waitFor();

    await page.screenshot({ path: join(shotsDir, 'worktree-create.png') });

    await page.locator('#btn-confirm-new-session').click();
    await page.locator('#new-session-popover').waitFor({ state: 'hidden' });

    // Header + sidebar show worktree branch
    await page.locator('#cwd-display').getByText('独立工作树').waitFor();
    await page.locator('.session-wt-badge').first().waitFor();

    // Verify dirty primary file did NOT leak into worktree while running agent inside worktree
    await page.locator('#msg-input').fill('@甲方 工作树生成文件');
    await page.locator('#btn-primary-action').click();
    await page.locator('#timeline').getByText('已在工作树创建 wt-deliverable.txt').first().waitFor({ timeout: 10000 });
    await page.locator('#state-label').getByText('就绪').waitFor();

    // File preview works on worktree deliverable
    await page.locator('#timeline').getByText('wt-deliverable.txt').first().click();
    await page.locator('#panel-files').getByText('hello from worktree').waitFor();
    if (await page.locator('#btn-close-inspector').isVisible()) {
      await page.locator('#btn-close-inspector').click();
    }

    // Open Git panel -> sees wt-deliverable.txt + worktree card; primary dirty-primary.txt is absent!
    await page.locator('#btn-toggle-git').click();
    await page.locator('.git-wt-card').getByText('独立工作树').waitFor();
    await page.locator('#git-files-list').getByText('wt-deliverable.txt').waitFor();
    assert.equal(await page.locator('#git-files-list').getByText('dirty-primary.txt').count(), 0);

    // Stage & commit worktree deliverable via git CLI (fast, exact), refresh Git panel
    const wtRoot = await page.locator('#cwd-display').getAttribute('title');
    assert.ok(wtRoot && wtRoot !== cwd);
    assert.equal(existsSync(join(wtRoot, 'dirty-primary.txt')), false);
    runGit(wtRoot, ['add', 'wt-deliverable.txt']);
    runGit(wtRoot, ['commit', '-m', 'e2e worktree feature']);

    // Fast-forward merge blocked while primary still has dirty-primary.txt
    await page.locator('#btn-wt-merge').click();
    await page.locator('#ws-dialog').waitFor({ state: 'visible' });
    await page.locator('#ws-dialog').getByText('主工作区尚有').waitFor();
    assert.equal(await page.locator('#btn-wt-confirm-merge').isDisabled(), true);
    await page.locator('#btn-wt-cancel').click();
    await page.locator('#ws-dialog').waitFor({ state: 'hidden' });

    // Clean primary dirty file -> fast-forward merge into main via UI dialog
    await rm(join(cwd, 'dirty-primary.txt'));
    await page.locator('#btn-wt-merge').click();
    await page.locator('#ws-dialog').waitFor({ state: 'visible' });
    await page.locator('#ws-dialog').getByText('e2e worktree feature').waitFor();
    await page.locator('#btn-wt-confirm-merge').click();
    await page.locator('#ws-dialog').waitFor({ state: 'hidden' });
    assert.equal(existsSync(join(cwd, 'wt-deliverable.txt')), true);

    // Safely remove worktree via UI dialog -> session freezes to read-only history banner
    await page.locator('#btn-wt-remove').click();
    await page.locator('#ws-dialog').waitFor({ state: 'visible' });
    await page.locator('#btn-wt-confirm-remove').click();
    await page.locator('#ws-dialog').waitFor({ state: 'hidden' });
    await page.locator('#ws-recovery-banner').getByText('已清理').waitFor();
    await page.locator('#timeline').getByText('已在工作树创建 wt-deliverable.txt').first().waitFor();
    await page.screenshot({ path: join(shotsDir, 'worktree-removed-readonly.png') });

    // Mobile 390px layout zero horizontal overflow check
    await page.setViewportSize({ width: 390, height: 844 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(overflow, false);

    assert.deepEqual(errors, []);
    console.log('PASS P2 独立工作树创建、并行隔离、快进合入、安全清理与只读历史保留');
  });
});
