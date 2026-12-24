import assert from 'node:assert/strict';
import { withFixture, runBrowser } from './e2e-fixture.mjs';

await withFixture('discussion', async ({ dir, shotsDir }) => {
  const agents = ['alpha', 'beta'].map(id => ({
    id, name: id, aliases: ['@' + id], enabled: true, adapter: 'custom-cli', command: process.execPath,
    extraArgs: ['-e', "const text=require('node:fs').readFileSync(0,'utf8');console.log(text.includes('各提炼成一条') ? JSON.stringify({steps:[2,3,5].map(seq=>({seq,task:'复用步骤'+seq,agentId:'alpha'}))}) : '" + id + " 观点与证据'.repeat(40))"],
  }));
  await runBrowser({ shotsDir, cwd: dir('repo'), registry: dir('registry'), readOnly: true, agents },
    async ({ page, url }) => {
      await page.goto(url);
      const loc = selector => page.locator(selector);
      const input = loc('#msg-input');
      const state = () => page.evaluate(async () => (await import('/modules/state.js')).state.sessionId);
      async function send(text, count) {
        await input.fill(text);
        await input.press('Enter');
        await loc('.role-agent').nth(count - 1).waitFor({ timeout: 20000 });
        await loc('#live-bay').waitFor({ state: 'hidden', timeout: 20000 });
      }
      await send('@alpha @beta 分别提出方案', 2);
      const original = await state();
      let requests = 0;
      page.on('request', req => { if (req.url() === url + '/api/message') requests++; });
      await loc('#discussion-density').selectOption('milestones');
      assert.ok(await loc('.role-agent > .md-body').first().isHidden());
      await loc('#discussion-track').selectOption('beta');
      await loc('#track-next').click();
      assert.ok(await loc('.role-agent.tracked > .md-body').isVisible());
      await loc('#discussion-density').selectOption('brief');
      await loc('#discussion-density').selectOption('full');
      await loc('.role-agent .pass-handle').first().click();
      await loc('#pass-picker').getByText('引用到输入框').click();
      await loc('#composer-quote').waitFor();
      assert.equal(requests, 0);
      assert.equal(await input.inputValue(), '');
      const response = page.waitForResponse(url + '/api/message');
      await send('@alpha 补充验证步骤', 3);
      assert.equal((await response).status(), 202);
      assert.equal(requests, 1);
      assert.equal(await loc('.role-agent').count(), 3);
      console.log('PASS 成员轨迹、时间线密度和引用追问');
      await loc('.role-agent [data-hover=fork]').last().click();
      await loc('.session-item.active').filter({ hasText: '分支 #' }).waitFor();
      assert.notEqual(await state(), original);
      assert.equal(await loc('#discussion-track').inputValue(), '');
      assert.equal(await loc('[data-hover=return]').count(), 0);
      await send('@beta 验证结论', 4);
      await loc('[data-hover=return]').click();
      assert.equal(await loc('#mail-to').inputValue(), original);
      assert.ok(await loc('#mail-to').isDisabled());
      assert.ok(await loc('#mail-mode').isDisabled());
      await loc('#mail-text').fill('验证结果 · 仅回传此结论 @all');
      await loc('#mail-send').click();
      await loc('#mail-list').getByText(/分支结论/).first().waitFor();
      await loc('#mail-close').click();
      await loc('[data-pass-room="' + original + '"]').click();
      await loc('.mail-receipts summary').filter({ hasText: '分支结论' }).click();
      await loc('.mail-receipts button').click();
      assert.match(await loc('#composer-quote-body').innerText(), /仅回传此结论/);
      await loc('#btn-clear-quote').click();
      assert.equal(await loc('.role-agent').count(), 3);
      assert.equal(await loc('#discussion-track').inputValue(), 'beta');
      assert.equal(requests, 2);
      console.log('PASS 分支结论回传、按会话恢复轨迹、无自动唤醒');
      await loc('#btn-workflows').click();
      await loc('#wf-extract').click();
      await loc('#wf-outline').waitFor();
      assert.equal(await loc('#wf-sources input:checked').count(), 3);
      await loc('#wf-restore').click();
      // The follow-up depends on one reply. The other branch joins at a local collector.
      assert.equal(await loc('#wf-nodes .wf-card').count(), 4);
      assert.equal(await loc('#wf-sources label').filter({ hasText: '←' }).count(), 1);
      assert.equal(await loc('#wf-member').inputValue(), '');
      assert.ok(await loc('#wf-save').isDisabled());
      assert.ok(await loc('#wf-run').isDisabled());
      assert.equal(await loc('#wf-topic').inputValue(), '');
      await loc('#wf-draft').click();
      await loc('#wf-extract').click();
      await loc('#wf-outline summary').click();
      await loc('#wf-abstract').click();
      assert.equal(requests, 2);
      assert.match(await input.inputValue(), /各提炼成一条/);
      await send('@alpha ' + await input.inputValue(), 4);
      await loc('#btn-workflows').click();
      await loc('#wf-extract').click();
      await loc('#wf-suggestions').selectOption({ index: 1 });
      assert.match(await loc('#wf-suggestion-preview').innerText(), /复用步骤2/);
      await loc('#wf-apply-suggestion').click();
      assert.equal(await loc('#wf-task').inputValue(), '复用步骤2');
      assert.equal(await loc('#wf-member').inputValue(), '');
      assert.equal(requests, 3);
      await loc('#wf-close').click();
      console.log('PASS 工作流结构还原、未绑定草稿、可选 AI 提炼仅导入文本');

      await loc('#btn-toggle-right').click();
      await loc('#panel-rules').waitFor();
      await loc('#workspace').evaluate(node => Promise.all(node.getAnimations().map(a => a.finished)));
      assert.ok(await loc('#panel-rules').evaluate(node => node.scrollHeight <= node.clientHeight));
      for (const [button, limit] of [['hops-less', 0], ['hops-more', 20]]) {
        const saved = page.waitForResponse(r => r.url() === url + '/api/config' &&
          r.request().method() === 'PATCH' && r.request().postDataJSON().maxAutoHops === limit);
        await loc('#' + button).evaluate(node => {
          for (let i = 0; i < 23; i++) node.click();
        });
        assert.ok((await saved).ok());
        assert.equal((await (await page.request.get(url + '/api/state')).json()).config.maxAutoHops, limit);
        assert.ok(await loc('#' + button).isDisabled());
        assert.equal(await loc('#cfg-hops-val').textContent(), limit ? '20 次' : '关闭');
      }
      assert.equal(requests, 3);
      console.log('PASS 讨论面板高度、连续调整接力上限与 0 / 20 边界');
    });
});
