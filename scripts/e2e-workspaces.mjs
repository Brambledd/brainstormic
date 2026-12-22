import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { withFixture, runBrowser, fixtureInput, runGit } from './e2e-fixture.mjs';

await withFixture('workspaces', async ({ shotsDir, root: tmpRoot, waitForSignal, release }) => {
  const registryDir = join(tmpRoot, 'registry');
  const dirA = join(tmpRoot, 'alpha', 'app');
  const dirB = join(tmpRoot, 'beta', 'app');
  const bareA = join(tmpRoot, 'bare-a.git');
  const bareB = join(tmpRoot, 'bare-b.git');
  mkdirSync(registryDir, { recursive: true });
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  const gitSync = (args, repo) => runGit(repo, args);
  function initRepo(dir, bareDir, branch, files) {
    mkdirSync(bareDir, { recursive: true });
    gitSync(['init', '--bare', '-b', branch], bareDir);
    gitSync(['init', '-b', branch], dir);
    gitSync(['config', 'user.name', 'E2E User'], dir);
    gitSync(['config', 'user.email', 'e2e@example.com'], dir);
    writeFileSync(join(dir, '.gitignore'), '.brainstormic/\nbrainstormic.config*.json\n', 'utf-8');
    for (const [rel, content] of Object.entries(files)) {
      writeFileSync(join(dir, rel), content, 'utf-8');
    }
    gitSync(['add', '.gitignore', ...Object.keys(files)], dir);
    gitSync(['commit', '-m', `init ${branch}`], dir);
    gitSync(['remote', 'add', 'origin', bareDir], dir);
    gitSync(['push', '-u', 'origin', branch], dir);
  }

  initRepo(dirA, bareA, 'master', {
    'alpha.ts': 'export const project = "alpha";\n',
    'README.md': '# Alpha App\n',
  });
  initRepo(dirB, bareB, 'feature/ws-b', {
    'beta.ts': 'export const project = "beta";\n',
    'README.md': '# Beta App\n',
  });

  // Leave a modified file in alpha/app so initial Git badge distinguishes alpha from beta cleanly
  writeFileSync(join(dirA, 'alpha.ts'), 'export const project = "alpha-dirty";\n', 'utf-8');

  const agents = [
    {
      id: 'writer',
      name: 'Writer',
      aliases: ['@writer'],
      enabled: true,
      adapter: 'custom-cli',
      command: process.execPath,
      extraArgs: [
        '-e',
        `
        ${fixtureInput}
        const path = require('node:path');
        ${waitForSignal}
        if (prompt.includes('SERIAL_HOLD_TASK')) {
          waitForSignal('serial', () => {
            console.log('ALPHA_SERIAL_DONE');
          });
        } else if (prompt.includes('SLOW_BG_TASK')) {
          waitForSignal(prompt.includes('SHARED') ? 'shared' : 'bg', () => {
            console.log('ALPHA_BG_DONE cwd=' + path.basename(path.dirname(process.cwd())) + '/' + path.basename(process.cwd()));
          });
        } else {
          console.log('REPLY_FROM cwd=' + path.basename(path.dirname(process.cwd())) + '/' + path.basename(process.cwd()));
        }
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
      extraArgs: ['-e', 'console.log("REVIEW_OK");'],
    },
  ];

  await runBrowser({ shotsDir, cwd: dirA, registry: registryDir, folder: dirB, timeout: 15000, agents }, async ({ url, context, page, errors }) => {
    await page.goto(url);
    await page.locator('#btn-workspaces').waitFor();
    await page.locator('#btn-toggle-git').waitFor();
    await page.locator('#git-branch-name').getByText('master').waitFor();

    const verifyRail = async () => {
      const fits = await page.evaluate(() => {
        const label = document.querySelector('#btn-new-session span');
        const search = document.querySelector('#session-search');
        const row = search.closest('.rail-search');
        const contained = (node, parent) => {
          const a = node.getBoundingClientRect();
          const b = parent.getBoundingClientRect();
          return a.left >= b.left && a.right <= b.right && a.top >= b.top && a.bottom <= b.bottom &&
            a.height >= parseFloat(getComputedStyle(node).fontSize) * 1.5;
        };
        return contained(label, label.parentElement) && contained(search, row) &&
          search.clientWidth >= search.placeholder.length * parseFloat(getComputedStyle(search).fontSize);
      });
      assert.ok(fits, 'New room and session search text need horizontal and vertical clearance');
      const footer = await page.locator('.rail-footer').evaluate(node => {
        const tools = [...node.querySelectorAll('.rail-tools button')].map(b => b.getBoundingClientRect());
        return {
          height: node.getBoundingClientRect().height,
          sameRow: tools.length === 3 && tools.every(b => b.top === tools[0].top && b.height >= 40),
          fits: node.scrollWidth <= node.clientWidth && !node.querySelector('.rail-folder'),
        };
      });
      assert.ok(footer.sameRow && footer.fits && footer.height <= 70, 'Rail footer should fit in one row');
    };
    await verifyRail();
    if (await page.locator('#btn-toggle-right[aria-expanded="false"]').count()) await page.locator('#btn-toggle-right').click();
    await page.locator('[aria-controls="panel-memory"]').click();
    await page.locator('#btn-edit-memory').click();
    await page.locator('#memory-textarea').fill('Alpha 独有的记忆草稿');
    await page.locator('#msg-input').fill('/vote');
    await page.locator('#msg-input').press('Enter');
    await page.locator('#vote-option-input').fill('Alpha 选项');
    await page.locator('#vote-option-input').press('Enter');
    await page.locator('#vote-option-input').fill('尚未添加');

    // 1. Switching and adding share the workspace panel in the rail.
    assert.deepEqual(await page.locator('.rail-tools button').evaluateAll(nodes =>
      nodes.map(n => n.id)), ['btn-workspaces', 'btn-workflows', 'btn-manage-agents']);
    await page.locator('#btn-workspaces').click();
    await page.locator('#ws-dialog .ws-choice[aria-current="true"]').waitFor();
    await page.locator('#btn-add-workspace').click();
    await page.locator('#ws-dialog').waitFor({ state: 'hidden' });

    // Confirm both same-name workspaces show shortest distinguishing paths (alpha/app & beta/app)
    const alphaGroup = page.locator('.ws-group[data-workspace-id="ws-startup"]');
    const betaGroup = page.locator('.ws-group:not([data-workspace-id="ws-startup"])').first();
    await alphaGroup.locator('.ws-name-text').getByText('alpha').waitFor();
    await betaGroup.locator('.ws-name-text').getByText('beta').waitFor();
    const wsBId = await betaGroup.getAttribute('data-workspace-id');
    assert.ok(wsBId && wsBId.startsWith('ws-'));

    // Attached workspace defaults to read-only and has NO config/agent leak on disk
    await page.locator('#perm-trigger-label').getByText('只读').waitFor();
    assert.equal(existsSync(join(dirB, 'brainstormic.config.json')), false);

    assert.equal(await page.locator('#memory-textarea').inputValue(), '');
    assert.ok(await page.locator('#vote-option-input').isHidden());
    await page.locator('#msg-input').fill('/vote');
    await page.locator('#msg-input').press('Enter');
    await page.locator('#vote-option-input').waitFor();
    assert.doesNotMatch(await page.locator('#vote-chips').innerText(), /Alpha/);
    await page.locator('#msg-input').press('Escape');
    // Git UI follows beta/app (clean feature/ws-b)
    await page.locator('#git-branch-name').getByText('feature/ws-b').waitFor();
    await page.locator('#btn-toggle-git').click();
    await page.locator('#git-rail').waitFor({ state: 'visible' });
    await page.locator('#git-rail-branch-name').getByText('feature/ws-b').waitFor();
    await page.locator('#git-rail-scope').getByText('beta').waitFor();

    // Switch back to alpha/app and check Git follows alpha's alpha.ts + master branch
    await alphaGroup.locator('.ws-name-btn').click();
    await page.locator('#git-branch-name').getByText('master').waitFor();
    await page.locator('#git-files-list').getByText('alpha.ts').waitFor();
    await page.locator('#perm-trigger-label').getByText('全自动').waitFor();

    assert.equal(await page.locator('#memory-textarea').inputValue(), 'Alpha 独有的记忆草稿');
    assert.equal(await page.locator('#vote-option-input').inputValue(), '尚未添加');
    assert.match(await page.locator('#vote-chips').innerText(), /Alpha 选项/);
    await page.locator('#msg-input').press('Escape');
    // 2. Composer draft isolation across workspaces
    await page.locator('#msg-input').fill('Alpha draft should stay in alpha');
    await page.locator('#btn-workspaces').click();
    await page.locator('.ws-choice[aria-current="true"]').filter({ hasText: 'alpha' }).waitFor();
    await page.locator('.ws-choice').filter({ hasText: 'beta' }).click();
    await page.locator('#git-branch-name').getByText('feature/ws-b').waitFor();
    assert.equal(await page.locator('#msg-input').inputValue(), '');

    // Return to alpha and confirm draft was restored
    await alphaGroup.locator('.ws-name-btn').click();
    await page.locator('#git-branch-name').getByText('master').waitFor();
    assert.equal(await page.locator('#msg-input').inputValue(), 'Alpha draft should stay in alpha');
    await page.locator('#msg-input').fill('');

    // 3. New discussion popover lets user pick non-active workspace (beta/app) without navigating first
    await page.locator('#btn-new-session').click();
    await page.locator('#new-session-popover').waitFor({ state: 'visible' });
    const roomAdd = page.locator('#btn-room-add-workspace');
    const pickRoute = '**/api/workspaces/pick-folder';
    await page.route(pickRoute, (r) => r.fulfill({ json: { cancelled: true } }), { times: 1 });
    await roomAdd.click();
    await page.locator('#btn-room-add-workspace:enabled').waitFor();
    assert.equal(await page.locator('.room-folder[aria-pressed=true]').getAttribute('data-workspace-id'), 'ws-startup');
    // A headless host falls back to a single path form. Cancelling keeps the room picker open.
    await page.route(pickRoute, (r) => r.fulfill({ status: 503, json: { code: 'PICKER_UNAVAILABLE' } }), { times: 1 });
    await roomAdd.click();
    await page.locator('#ws-path-input').fill(join(tmpRoot, 'missing'));
    await page.locator('#btn-ws-confirm').click();
    await page.locator('.ws-path-error:not(:empty)').waitFor();
    await page.locator('#btn-ws-cancel').click();
    await page.locator('#btn-room-add-workspace:enabled').waitFor();
    assert.equal(await page.locator('#new-session-popover').isVisible(), true);
    await page.locator(`.room-folder[data-workspace-id="${wsBId}"]`).click();
    await roomAdd.click(); // duplicate selection reuses B
    await page.locator('#btn-room-add-workspace:enabled').waitFor();
    assert.equal(await page.locator('#new-room-workspaces button').count(), 2);
    await page.mouse.move(500, 400);
    // Active workspace is still alpha while picking beta in popover
    await page.locator('#git-branch-name').getByText('master').waitFor();
    await page.screenshot({ path: join(shotsDir, 'desktop-new-room.png') });
    await page.locator('#btn-confirm-new-session').click();
    await page.locator('#git-branch-name').getByText('feature/ws-b').waitFor();
    // Remembered workspace B exists; switch back to alpha for background test
    await alphaGroup.locator('.ws-name-btn').click();
    await page.locator('#git-branch-name').getByText('master').waitFor();

    // 4. Start slow background task in alpha/app, switch immediately to beta/app, verify background indicator & persistence
    await page.locator('#msg-input').fill('@writer SLOW_BG_TASK');
    await page.locator('#btn-primary-action').click();
    await alphaGroup.locator('.ws-activity-badge.running').waitFor();
    await betaGroup.locator('.ws-name-btn').click();
    await page.locator('#git-branch-name').getByText('feature/ws-b').waitFor();

    // Screenshot desktop multi-workspace with background running indicator on alpha & Git following beta
    await page.screenshot({ path: join(shotsDir, 'desktop-multi.png') });

    await release('bg');
    // Wait for alpha background task to finish while still browsing beta
    await alphaGroup.locator('.ws-activity-badge.running').waitFor({ state: 'hidden' });
    await alphaGroup.locator('.session-activity.completed').waitFor();

    // Switch back to alpha and verify the background reply was stored in alpha's session
    await alphaGroup.locator('.ws-name-btn').click();
    await page.locator('#timeline').getByText('ALPHA_BG_DONE cwd=alpha/app').waitFor();

    // 5. Git isolation + stale plan invalidation + commit & push in beta/app
    writeFileSync(join(dirB, 'beta.ts'), 'export const project = "beta-updated";\n', 'utf-8');
    await betaGroup.locator('.ws-name-btn').click();
    await page.locator('#git-rail-branch-name').getByText('feature/ws-b').waitFor();
    await page.locator('#btn-git-refresh').click();
    await page.locator('#git-files-list').getByText('beta.ts').waitFor();
    // Elevate beta/app permission to full via bottom permission popover
    await page.locator('#btn-perm-trigger').click();
    await page.locator('#perm-popover').waitFor({ state: 'visible' });
    await page.locator('#perm-popover .pop-item', { hasText: '全自动' }).click();
    await page.locator('#perm-trigger-label').getByText('全自动').waitFor();

    // Stage beta.ts & open commit dialog -> verify context shows beta/app & feature/ws-b -> screenshot
    await page.locator('#git-files-list .git-file-item', { hasText: 'beta.ts' }).locator('.git-row-stage-btn').click();
    await page.locator('#btn-git-primary').getByText('核对提交 · 1 个文件').waitFor();
    await page.locator('#btn-git-primary').click();
    await page.locator('#git-dialog').waitFor({ state: 'visible' });
    await page.locator('#git-dialog-context').getByText('feature/ws-b').waitFor();
    await page.locator('#git-commit-message').fill('feat: update beta module');
    await page.screenshot({ path: join(shotsDir, 'desktop-git-follow.png') });

    // Test Escape closes modal, and confirm epoch invalidation via direct stale epoch header check
    await page.keyboard.press('Escape');
    await page.locator('#git-dialog').waitFor({ state: 'hidden' });
    const staleRes = await page.evaluate(async (badWsId) => {
      const res = await fetch('/api/git/status', {
        headers: {
          'X-Brainstorm-View': 'e2e-stale-view',
          'X-Brainstorm-Workspace': badWsId,
          'X-Brainstorm-Epoch': '9999',
        },
      });
      return { status: res.status, body: await res.json() };
    }, wsBId);
    assert.equal(staleRes.status, 409);

    // Commit and push in beta/app
    await page.locator('#btn-git-primary').click();
    await page.locator('#git-dialog').waitFor({ state: 'visible' });
    await page.locator('#git-commit-message').fill('feat: update beta module');
    await page.locator('#git-dialog .git-btn-primary').click();
    await page.locator('#git-dialog').waitFor({ state: 'hidden' });
    await page.locator('#btn-git-push').getByText('推送 ↑1').waitFor();
    await page.locator('#btn-git-push').click();
    await page.locator('#git-dialog').waitFor({ state: 'visible' });
    await page.locator('#git-dialog .git-btn-primary').click();
    await page.locator('#git-dialog').waitFor({ state: 'hidden' });
    await page.locator('#btn-git-push').getByText('已同步').waitFor();
    assert.equal(
      gitSync(['rev-parse', 'refs/heads/feature/ws-b'], bareB),
      gitSync(['rev-parse', 'HEAD'], dirB),
    );

    // Confirm beta config never leaked to disk or touched alpha's sessions
    assert.equal(existsSync(join(dirB, 'brainstormic.config.json')), false);

    // 5b. Dual-tab concurrency inside alpha (legacy serial wait -> switch to shared -> concurrent execution)
    const concTab = await context.newPage();
    concTab.setDefaultTimeout(15000);
    await concTab.route('**/*', (route) =>
      new URL(route.request().url()).origin === url ? route.continue() : route.abort(),
    );
    await concTab.goto(url);
    await concTab.locator('#btn-new-session').click();
    await concTab.locator('#btn-confirm-new-session').click();
    await concTab.locator('#git-branch-name').getByText('master').waitFor();
    await page.locator('.ws-group[data-workspace-id="ws-startup"] .ws-name-btn').click();
    await page.locator('#git-branch-name').getByText('master').waitFor();

    // Legacy config lacks workspaceConcurrency -> defaults to serial
    await page.locator('#msg-input').fill('@writer SERIAL_HOLD_TASK');
    await page.locator('#btn-primary-action').click();
    await page.locator('#live-bay').waitFor({ state: 'visible' });
    await concTab.locator('#msg-input').fill('@writer wait serial');
    await concTab.locator('#btn-primary-action').click();
    await concTab.locator('#concurrency-strip').getByText('释放写锁').waitFor();
    await concTab.locator('[data-conc-cancel-wait]').click();
    await concTab.locator('#concurrency-strip').getByText('释放写锁').waitFor({ state: 'hidden' });
    await release('serial');
    await page.locator('#live-bay').waitFor({ state: 'hidden' });

    // Switch alpha to shared via discussion panel and run two rooms in alpha concurrently
    if (await page.locator('#btn-toggle-right[aria-expanded="false"]').count()) {
      await page.locator('#btn-toggle-right').click();
    }
    if (await page.locator('#inspector-back').isVisible()) await page.locator('#inspector-back').click();
    await page.locator('[aria-controls="panel-concurrency"]').click();
    if (await page.locator('#cfg-concurrency').inputValue() !== 'shared') {
      page.once('dialog', d => d.dismiss());
      await page.locator('#cfg-concurrency').selectOption('shared');
      assert.equal(await page.locator('#cfg-concurrency').inputValue(), 'serial');
      page.once('dialog', d => d.accept());
      await page.locator('#cfg-concurrency').selectOption('shared');
    }
    await page.locator('#btn-close-inspector').click();

    await page.locator('#msg-input').fill('@writer SLOW_BG_TASK SHARED');
    await page.locator('#btn-primary-action').click();
    await concTab.locator('#msg-input').fill('@writer SLOW_BG_TASK SHARED');
    await concTab.locator('#btn-primary-action').click();
    await page.locator('#concurrency-strip').getByText('同目录另有 1 室可写').waitFor();
    await concTab.locator('#concurrency-strip').getByText('同目录另有 1 室可写').waitFor();
    await release('shared');
    await page.locator('#live-bay').waitFor({ state: 'hidden' });
    await concTab.locator('#live-bay').waitFor({ state: 'hidden' });
    await concTab.close();

    // 6. Multi-tab removal recovery + disk preservation + re-add
    const page2 = await context.newPage();
    page2.setDefaultTimeout(15000);
    await page2.route('**/*', (route) =>
      new URL(route.request().url()).origin === url ? route.continue() : route.abort(),
    );
    await page2.goto(url);
    await page2.locator(`.ws-group[data-workspace-id="${wsBId}"] .ws-name-btn`).click();
    await page2.locator('#git-branch-name').getByText('feature/ws-b').waitFor();

    // Switch page1 back to alpha, remove beta from list
    await alphaGroup.locator('.ws-name-btn').click();
    await page.locator('#git-branch-name').getByText('master').waitFor();
    await betaGroup.locator('[data-ws-act="remove"]').click();
    await page.locator('#ws-dialog').waitFor({ state: 'visible' });
    await page.locator('#btn-ws-remove-confirm').click();
    await page.locator('#ws-dialog').waitFor({ state: 'hidden' });

    // Page2 enters explicit recovery mode and blocks composer submit until returning to startup
    await page2.locator('#ws-recovery-banner').waitFor({ state: 'visible' });
    await page2.locator('#ws-recovery-banner').getByText('已从列表移除').waitFor();
    await page2.locator('#msg-input').fill('Should not send');
    assert.equal(await page2.locator('#btn-primary-action').isDisabled(), true);
    await page2.locator('#btn-ws-return-startup').click();
    await page2.locator('#ws-recovery-banner').waitFor({ state: 'hidden' });
    await page2.locator('#git-branch-name').getByText('master').waitFor();
    await page2.close();

    // Files on disk are untouched; re-adding beta restores disk state with a fresh ws ID
    assert.ok(readFileSync(join(dirB, 'beta.ts'), 'utf-8').includes('beta-updated'));
    await page.locator('#btn-new-session').click();
    const member = page.locator('#new-room-picker-list input[value="reviewer"]');
    await member.uncheck();
    await roomAdd.click();
    await page.locator('#new-room-workspaces button').nth(1).waitFor();
    assert.equal(await member.isChecked(), false);
    await page.locator('#git-branch-name').getByText('master').waitFor();
    const readdedGroup = page.locator('.ws-group:not([data-workspace-id="ws-startup"])').first();
    const readdedId = await readdedGroup.getAttribute('data-workspace-id');
    assert.ok(readdedId && readdedId !== wsBId);
    assert.equal(await page.locator('.room-folder[aria-pressed=true]').getAttribute('data-workspace-id'), readdedId);
    await page.locator('#btn-confirm-new-session').click();
    await page.locator('#git-branch-name').getByText('feature/ws-b').waitFor();

    // 7. Mobile viewports (390px and 320px): drawer auto-close, zero overflow, topbar alignment
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await page.evaluate(() => new Promise((r) => setTimeout(() => requestAnimationFrame(r), 220)));
      const rightOpen = await page.locator('#workspace').evaluate((n) => !n.classList.contains('right-collapsed'));
      if (rightOpen) {
        await page.locator('#btn-close-git').click();
      }
      const isLeftCollapsed = await page.locator('#workspace').evaluate((n) => n.classList.contains('left-collapsed'));
      if (isLeftCollapsed) {
        await page.locator('#btn-toggle-left').click();
      }
      await page.locator('#session-rail').waitFor({ state: 'visible' });
      // Wait for the 180ms slide-in CSS transition to complete cleanly
      await page.evaluate(() => new Promise((r) => setTimeout(() => requestAnimationFrame(r), 240)));
      const leftOverflow = await page.locator('#session-rail').evaluate((n) => n.scrollWidth > n.clientWidth);
      const topbarOverflow = await page.locator('.topbar').evaluate((n) => n.scrollWidth > n.clientWidth);
      const topbarNoCollision = await page.evaluate(() => {
        const l = document.querySelector('.topbar-left')?.getBoundingClientRect();
        const r = document.querySelector('.topbar-right')?.getBoundingClientRect();
        return Boolean(l && r && l.right <= r.left + 1);
      });
      assert.equal(leftOverflow, false, `Left rail overflowed at ${width}px`);
      assert.equal(topbarOverflow, false, `Topbar overflowed at ${width}px`);
      assert.equal(topbarNoCollision, true, `Topbar overlapped at ${width}px`);
      await verifyRail();
      await page.locator('#btn-workspaces').click();
      assert.ok(await page.locator('#ws-dialog-body').evaluate(n => n.scrollWidth <= n.clientWidth));
      await page.keyboard.press('Escape');
      await page.locator('#ws-dialog').waitFor({ state: 'hidden' });
      assert.ok(await page.locator('#btn-workspaces:focus').count());
      const available = await page.locator('#btn-session-title').evaluate((title) =>
        title.clientWidth >= parseFloat(getComputedStyle(title).fontSize) * 4 + 8);
      assert.ok(available, `No space for 新讨论室 at ${width}px`);
      if (width === 390) {
        await page.locator('#toast-stack .toast').first().waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
        await page.screenshot({ path: join(shotsDir, 'mobile.png') });
      }
      await page.locator('#btn-new-session').click();
      assert.ok(await page.locator('#new-session-popover').evaluate((n) =>
        n.scrollWidth === n.clientWidth && n.getBoundingClientRect().right <= window.innerWidth));
      if (width === 390) await page.screenshot({ path: join(shotsDir, 'mobile-new-room.png') });
      await page.locator('#btn-cancel-new-session').click();
      // Switching workspace on mobile closes drawer automatically
      if (width === 390) {
        await page.locator('.ws-group[data-workspace-id="ws-startup"] .ws-name-btn').click();
        await page.locator('#git-branch-name').getByText('master').waitFor();
      } else {
        await page.locator(`.ws-group[data-workspace-id="${readdedId}"] .ws-name-btn`).click();
        // The 320px header uses the compact Git button. Check the accessible
        // branch name and the actual text revealed on opening the Git drawer.
        await page.getByRole('button', { name: /^Git 分支 feature\/ws-b/ }).waitFor();
      }
      const leftCollapsed = await page.locator('#workspace').evaluate((n) => n.classList.contains('left-collapsed'));
      assert.equal(leftCollapsed, true, 'Mobile drawer should collapse after switching workspace');
      if (width === 320) {
        await page.locator('#btn-toggle-git').click();
        await page.locator('#git-rail-branch-name').getByText('feature/ws-b').waitFor();
      }
    }

    assert.deepEqual(errors, []);
    console.log('PASS 多工作区 E2E 全流程（同名区分、草稿/Git跟随、跨区新建、后台续跑、移除恢复、重加读回与 390/320px 响应式）');
  });
});
