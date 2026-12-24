import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { appendFile, writeFile } from 'node:fs/promises';
import { withFixture, runBrowser, fixtureInput } from './e2e-fixture.mjs';
import { verifyWorkflow, verifyParallelWorkflow, verifyReviewWorkflow, verifyWorkflowPresets } from './workflow-browser.mjs';

await withFixture('room', async ({ dir, shotsDir, gates, release, waitForSignal }) => {
  const manual = process.argv.includes('--serve');
  const cwd = dir('repo');
  await writeFile(join(cwd, '示例 1.txt'), '<script>throw Error()</script>\n第二行\n第三行');
  await writeFile(join(cwd, '原型.html'), `<button>运行</button><script>
    document.querySelector('button').onclick = event => { event.target.textContent = '完成'; };
  </script>`);
  const visualization = '\uE200visualize\uE202' + JSON.stringify({
    path: join(cwd, '原型.html'), mode: 'wide',
  }) + '\uE201';
  await writeFile(join(cwd, 'preview.png'), Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'));

  const agents = ['甲方', '乙方'].map((name, i) => ({
    id: i ? 'beta' : 'alpha',
    name,
    aliases: ['@' + name],
    color: '#fbbf24',
    avatar: '🦊',
    enabled: true,
    adapter: 'custom-cli',
    command: process.execPath,
    extraArgs: [
      ...(process.allowedNodeEnvironmentFlags.has('--permission') ? ['--permission', '--allow-fs-read=' + gates] : []),
      '-e',
      `
      ${fixtureInput}
      ${waitForSignal}
      const isBeta = ${JSON.stringify(Boolean(i))};
      if (prompt.includes('立即纠偏')) {
        console.log('收到纠偏，已按新方向处理');
        process.exit(0);
      }
      if (prompt.includes('补充纸条')) {
        console.log('收到普通纸条接力完成');
        process.exit(0);
      }
      if (input.includes('验收跨室问答')) {
        console.log('单次跨室回答完成\\n@乙方 不应接力');
      } else if (input.includes('验收智能路由')) {
        console.log(input.includes('[分派要求]') ? '{"tasks":[{"to":"strategy","task":"仅交给策略专家"}]}'
          : input.includes('仅交给策略专家') ? '策略专家已接手' : '不应调用');
      } else if (input.includes('验收评审返工')) {
        if (input.includes('[本步任务]\\n起草说明')) console.log(input.includes('[返工意见]') ? '修订稿含成本' : '第一稿');
        else if (input.includes('[本步任务]\\n复核说明')) console.log(JSON.stringify({
          decision: input.includes('修订稿含成本') ? 'pass' : 'revise', feedback: input.includes('修订稿含成本') ? '成本已列明' : '请补充成本',
        }));
        else console.log(input.includes('修订稿含成本') ? '已交付通过稿' : '缺少稿件');
      } else if (input.includes('验收条件分流')) {
        console.log(input.includes('[本步任务]\\n决策') ? '{"decision":"revise","feedback":"缺少成本"}' : '处理修改');
      } else if (input.includes('并行检查等待放行') && !input.includes('[上游交付')) {
        waitForSignal('workflow', () => console.log(isBeta ? '分支乙交付' : '分支甲交付'));
      } else if (prompt.includes('串行长任务')) {
        waitForSignal('serial', () => console.log('串行长任务完成'));
      } else if (prompt.includes('跨页观察')) {
        waitForSignal(prompt.includes('三室') ? 'three' : 'watch', () => console.log('后台任务独立完成'));
      } else if (prompt.includes('旁路长任务')) {
        waitForSignal('side', () => console.log('旁路任务正常完成'));
      } else if (prompt.includes('慢任务')) {
        if (prompt.includes('等候纸条')) waitForSignal('note', () => console.log('慢任务超时前未中止'));
        else setTimeout(() => console.log('慢任务超时前未中止'), 1500);
      } else if (prompt.includes('长消息测试')) {
        const lines = Array.from({ length: 28 }, (_, idx) => '- 第 ' + (idx + 1) + ' 条结构化分析要点：用于验证全景导航条与滚动阅读保护。');
        console.log((isBeta ? '乙方长回复' : '甲方长回复') + '\\n' + lines.join('\\n'));
        process.exit(0);
      } else if (input.includes('阶段3·扇入综合') || input.includes('扇入综合与收敛')) {
        console.log([
          '### 核心共识',
          '- 坚持零外部数据库',
          '### 保留的分歧',
          '- 缓存策略待压测（推翻条件：会话超过50MB）',
          '### 行动项',
          '- 完成 E2E 全流程验收',
        ].join('\\n'));
      } else if (isBeta && input.includes('触发缺席') && input.includes('交叉质询')) {
        process.stderr.write('simulated node offline');
        process.exit(1);
      } else {
        console.log(${JSON.stringify(i ? '乙方收到接力 [VOTE:A]' : '甲方已确认 [VOTE:A]\n[查看示例](示例%201.txt#L2-L3) `示例 1.txt` preview.png docs/示例.md 示例.md\n' + visualization + '\n@乙方 请复核')});
      }
    `,
    ],
  }));

  await runBrowser({ shotsDir, cwd, registry: dir('registry'), manual, readOnly: true, agents }, async ({ url, context, page, errors }) => {
    await page.goto(url);
    await page.locator('#btn-copy-session-id').waitFor();
    const state = async () => (await page.request.get(url + '/api/state')).json();
    const initial = await state();
    assert.equal(initial.cwd, cwd);
    assert.equal(initial.messages.length, 0);
    await page.locator('.starter-card').first().waitFor();
    assert.equal(await page.locator('.starter-card').count(), 3);
    assert.doesNotMatch(await page.locator('#node-pills').innerText(), /🦊|undefined/);
    await page.getByRole('button', { name: '编辑智能体', exact: true }).click();
    await page.locator('#members-popover').waitFor({ state: 'visible' });
    await page.locator('#btn-members-manage').click();
    await page.locator('.tpl-card').first().waitFor();
    const tabbedGallery = await page.locator('[data-gal-tab="api"]').count();
    if (tabbedGallery) {
      await page.locator('[data-gal-tab="api"]').click();
      await page.locator('.tpl-card').first().click();
      await page.locator('#f-api-key').waitFor();
    } else {
      await page.locator('.tpl-card').filter({ hasText: '自定义本地 CLI' }).click();
      await page.locator('#f-command').waitFor();
      assert.equal(await page.locator('#f-api-key').isVisible(), false);
    }
    await page.locator('#btn-back-gallery').click();
    if (tabbedGallery) await page.locator('[data-gal-tab="cli"]').click();
    await page.keyboard.press('Escape');
    await page.locator('#btn-open-studio:focus').waitFor();

    const createNewSession = async (targetPage = page, { uncheckIds = [], checkIds = [] } = {}) => {
      await targetPage.locator('#btn-new-session').click();
      await targetPage.locator('#new-session-popover').waitFor({ state: 'visible' });
      for (const id of uncheckIds) {
        const cb = targetPage.locator(`#new-room-picker-list input[value="${id}"]`);
        if (await cb.isChecked()) await cb.uncheck();
      }
      for (const id of checkIds) {
        const cb = targetPage.locator(`#new-room-picker-list input[value="${id}"]`);
        if (!(await cb.isChecked())) await cb.check();
      }
      await targetPage.locator('#btn-confirm-new-session').click();
      await targetPage.locator('#new-session-popover').waitFor({ state: 'hidden' });
    };

    await page.locator('#btn-manage-agents').click();
    await page.locator('.studio-node-row').first().click();
    assert.doesNotMatch(await page.locator('.studio-modal').innerText(), /🦊|undefined/);
    assert.equal(await page.locator('#f-avatar').count(), 0);
    await page.locator('#btn-close-studio').click();

    await page.locator('#btn-manage-agents').click();
    await page.locator('#cfg-preset').selectOption('arch-review');
    await page.locator('#preset-preview').waitFor();
    await page.locator('#btn-cancel-preset').click();
    assert.deepEqual((await state()).config.agents, initial.config.agents);
    await page.locator('.studio-node-row').first().click();
    await page.locator('#f-role').fill('测试角色');
    page.once('dialog', dialog => dialog.dismiss());
    await page.locator('#btn-close-studio').click();
    await page.locator('#f-role').waitFor();
    assert.equal(await page.locator('#f-role').inputValue(), '测试角色');
    const [edit] = await Promise.all([
      page.waitForRequest(r => r.url().endsWith('/api/agents/alpha') && r.method() === 'PATCH'),
      page.locator('#btn-save-node').click(),
    ]);
    assert.deepEqual(edit.postDataJSON(), { role: '测试角色' });
    await page.locator('#studio-backdrop').waitFor({ state: 'hidden' });
    assert.equal((await state()).config.agents[0].role, '测试角色');
    await page.locator('#btn-toggle-right').click();
    await page.locator('#panel-rules').waitFor();
    assert.equal(await page.locator('#panel-rules #cfg-auto-start-goals').count(), 1);
    assert.equal(await page.locator('#inspector-tabs [role=tab]').count(), 4);
    await page.locator('[aria-controls="panel-memory"]').press('Enter');
    await page.locator('#btn-edit-memory').click();
    await page.locator('#memory-textarea').fill('未保存的约定');
    await page.locator('#inspector-back').click();
    await page.locator('[aria-controls="panel-checks"]').click();
    assert.equal(await page.locator('#telemetry-log').isVisible(), false);
    await page.locator('.inspector-log summary').click();
    await page.locator('#telemetry-log').waitFor();
    await page.locator('#inspector-back').click();
    await page.locator('[aria-controls="panel-checks"]').click();
    await page.locator('#doctor-results .doctor-row').first().waitFor();
    await page.locator('#inspector-back').press('Escape');
    await page.locator('[aria-controls="panel-checks"]:focus').waitFor();
    await page.locator('[aria-controls="panel-memory"]').click();
    assert.equal(await page.locator('#memory-textarea').inputValue(), '未保存的约定');
    await page.locator('#btn-cancel-memory').click();
    await page.locator('#inspector-back').press('Escape');
    await page.locator('[aria-controls="panel-memory"]:focus').press('Escape');
    await page.locator('#btn-toggle-right[aria-expanded="false"]').waitFor();
    console.log('PASS 智能体入口、编辑角色仅提交改动、预设取消、面板导航与草稿保留');

    const draftInput = page.locator('#msg-input');
    await draftInput.fill('/');
    for (const key of ['ArrowUp', ...Array(10).fill('ArrowDown')]) {
      await draftInput.press(key);
      assert.ok(await page.locator('#command-results .selected').evaluate(button => {
        const box = button.getBoundingClientRect();
        const list = button.parentElement.getBoundingClientRect();
        return box.top >= list.top - 1 && box.bottom <= list.bottom + 1;
      }), '键盘选中项应完整可见');
    }
    await draftInput.fill('/圆桌');
    await draftInput.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    assert.equal(await draftInput.inputValue(), '/圆桌');
    await draftInput.press('Enter');
    assert.equal(await page.evaluate(async () => (await import('/modules/state.js')).state.composerMode), 'roundtable');
    await draftInput.press('Escape');
    await draftInput.fill('保留普通草稿');
    await page.click('#btn-cmd-trigger');
    await page.fill('#command-search', '分叉');
    await page.press('#command-search', 'Enter');
    await page.locator('#lineage-map-modal .lineage-node').first().waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await draftInput.inputValue(), '保留普通草稿');
    await draftInput.fill('/sum');
    await draftInput.press('Tab');
    assert.equal(await draftInput.inputValue(), '/sum');
    await draftInput.fill('@unknown_member_xyz');
    await page.locator('#mention-popover').waitFor();
    await draftInput.press('Enter');
    assert.equal(await draftInput.inputValue(), '@unknown_member_xyz');
    await draftInput.fill('');
    await page.locator('#btn-brief-trigger').click();
    assert.ok(await page.locator('#brief-input').isHidden());
    assert.ok(await page.locator('#tray-compact').isHidden());
    await page.locator('#tray-context summary').click();
    assert.ok(await page.locator('#tray-compact').isDisabled());
    await page.locator('#tray-brief summary').click();
    await page.locator('#brief-input').fill('尚未保存的约束');
    await page.keyboard.press('Escape');
    await page.locator('#btn-brief-trigger').click();
    assert.match(await page.locator('#tray-brief-preview').innerText(), /未保存/);
    await page.locator('#tray-brief summary').click();
    assert.equal(await page.locator('#brief-input').inputValue(), '尚未保存的约束');
    await page.keyboard.press('Escape');
    console.log('PASS 方向键可见性、中文能力检索、地图入口和视野草稿');

    async function idle() {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const snapshot = await state();
        if (!snapshot.isBusy) return snapshot;
        await delay(50);
      }
      throw new Error('Room still busy after 10s');
    }

    // 1. 中文点名、接力传球与消息操作
    const imagePicker = page.locator('#image-picker');
    const chooser = page.waitForEvent('filechooser');
    await page.locator('#attach-image').click();
    await (await chooser).setFiles(join(cwd, 'preview.png'));
    await page.locator('#draft-images img').waitFor();
    await page.evaluate(() => {
      const data = new DataTransfer();
      const file = document.querySelector('#draft-images img').src.split(',')[1];
      data.items.add(new File([Uint8Array.from(atob(file), c => c.charCodeAt(0))], '截图.png', { type: 'image/png' }));
      const input = document.querySelector('#msg-input');
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true }));
      input.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true }));
    });
    await page.locator('#draft-images img').nth(2).waitFor();
    await page.locator('#draft-images [aria-label="移除 preview.png"]').click();
    assert.equal(await page.locator('#draft-images img').count(), 2);
    assert.equal(await page.locator('#btn-primary-action').isEnabled(), true);
    await page.locator('#msg-input').fill('@甲方 验证接力');
    await page.locator('#btn-primary-action').click();
    const reply = page.locator('#timeline').getByText('乙方收到接力').first();
    await reply.waitFor();
    await page.locator('#timeline .image-thumbnail').first().click();
    await page.locator('.image-viewer img').evaluate(img => img.decode());
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#draft-images img').count(), 0);
    assert.equal(await page.locator('#timeline .image-thumbnail').count(), 2);
    assert.deepEqual(
      (await idle()).messages.filter((m) => m.role === 'agent').map((m) => m.senderId),
      ['alpha', 'beta'],
    );
    assert.ok(await page.locator('#context-ribbon').isHidden(), '普通接力不应自动推荐投票或导出');
    const firstCard = page.locator('.msg-card.role-agent').first();
    const shortCard = page.locator('.msg-card.role-agent').last();
    const shortHeight = await shortCard.evaluate(node => node.offsetHeight);
    await shortCard.hover();
    assert.equal(await shortCard.evaluate(node => node.offsetHeight), shortHeight);
    await shortCard.locator('button.msg-time').click();
    await shortCard.locator('.msg-telemetry').waitFor();
    await shortCard.locator('button.msg-time').click();
    assert.ok(await shortCard.locator('.msg-telemetry').isHidden());
    assert.ok(await shortCard.locator('.msg-head .msg-hover-bar').isVisible());
    assert.doesNotMatch(await firstCard.locator('.msg-head').innerText(), /🦊/);
    await firstCard.hover();
    assert.deepEqual(await firstCard.locator('.msg-hover-bar button').allTextContents(), ['复制', '⑂ 分叉']);
    assert.deepEqual(await page.locator('.msg-card.role-user').first().locator('.msg-hover-bar button').allTextContents(), ['⑂ 分叉']);
    assert.equal(await page.locator('#timeline [data-hover=trace], #timeline [data-hover=pin], #timeline [data-hover=quote], #timeline [data-hover=mail]').count(), 0);
    console.log('PASS 中文点名、CLI 接力与精简消息操作');

    const frame = page.locator('#html-preview iframe');
    assert.equal(await frame.count(), 0);
    await firstCard.getByRole('button', { name: '交互预览 · 原型.html' }).press('Enter');
    await frame.waitFor();
    assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts');
    assert.equal(await frame.evaluate(el => el.contentDocument), null);
    const prototype = page.frameLocator('#html-preview iframe');
    await prototype.getByRole('button', { name: '运行' }).press('Enter');
    await prototype.getByText('完成').waitFor();
    await page.keyboard.press('Escape');
    await frame.waitFor({ state: 'detached' });
    await firstCard.getByRole('button', { name: '查看示例' }).press('Enter');
    await page.locator('#file-content mark').waitFor();
    await page.locator('#file-back:focus').waitFor();
    await page.keyboard.press('Escape');
    await firstCard.locator('.file-ref:focus').waitFor();
    await page.keyboard.press('Enter');
    await page.locator('#file-content mark').waitFor();
    assert.equal(await page.locator('#file-content mark').textContent(), '第二行\n第三行');
    assert.equal(await page.locator('#file-content script').count(), 0);
    const agentMessage = (await state()).messages.find(m => m.role === 'agent');
    const unrelated = await page.request.post(url + '/api/files/preview', {
      data: { messageId: agentMessage.id, reference: 'unrelated.txt' },
    });
    assert.equal(unrelated.status(), 403);
    await page.locator('#file-back').click();
    assert.equal(await page.locator('#file-list button').count(), 5);
    await page.locator('#file-list button').filter({ hasText: '原型.html' }).click();
    await page.locator('#file-content pre').waitFor();
    assert.equal(await frame.count(), 0);
    await page.locator('#file-render').click();
    await prototype.getByText('运行').waitFor();
    await page.locator('#html-preview-close').click();
    await frame.waitFor({ state: 'detached' });
    await page.locator('#file-back').click();
    await page.locator('#file-list [data-file-ref="示例.md"]').click();
    await page.locator('#file-content [data-file-ref="docs/示例.md"]').waitFor();
    await page.locator('#file-back').click();
    await page.locator('#file-list button').filter({ hasText: 'preview.png' }).click();
    await page.waitForFunction(() => document.querySelector('#file-content img')?.naturalWidth === 1);
    await page.locator('#file-back').press('Escape');
    await page.locator('#btn-toggle-right[aria-expanded="false"]').waitFor();
    console.log('PASS 文件链接、行号定位、文件列表去重、图片和沙箱 HTML 交互预览');

    // 2. 双成员投票与结果展示
    await page.locator('#msg-input').fill('/vote');
    await page.locator('#msg-input').press('Enter');
    await page.locator('#vote-option-input').waitFor();
    await page.locator('#msg-input').fill('验证计票');
    const [vote] = await Promise.all([
      page.waitForResponse(url + '/api/vote'),
      page.locator('#btn-primary-action').click(),
    ]);
    assert.equal(vote.status(), 202);
    await page.locator('#timeline').getByText('有效投票', { exact: false }).first().waitFor();
    const voted = await idle();
    assert.equal(voted.messages.at(-1).phase, 'vote:result');
    assert.match(voted.messages.at(-1).content, /有效投票[：:]\s*2/);
    console.log('PASS 双成员投票和结果展示');

    // 3. 新建会话、切回历史及刷新恢复
    await createNewSession(page, { checkIds: ['alpha', 'beta'] });
    const previous = page.locator('.session-item:not(.active)').first();
    await previous.waitFor();
    assert.notEqual((await state()).sessionId, initial.sessionId);
    assert.equal(await page.locator('#file-content img, #file-list button').count(), 0);
    await previous.click();
    await reply.waitFor();
    await page.reload();
    await reply.waitFor();
    const restored = await state();
    assert.equal(restored.sessionId, initial.sessionId);
    assert.deepEqual(restored.messages, voted.messages);
    await page.locator('#timeline .file-ref').first().click();
    await page.locator('#file-content mark').waitFor();
    await page.locator('#btn-close-inspector').click();
    console.log('PASS 新建、重载、刷新及历史消息一致性');

    // 3b. 新建讨论室勾选部分成员 & 室内编辑智能体增删成员
    await createNewSession(page, { uncheckIds: ['beta'] });
    assert.match(await page.locator('#node-pills').innerText(), /甲方/);
    assert.doesNotMatch(await page.locator('#node-pills').innerText(), /乙方/);
    await page.locator('#btn-open-studio').click();
    await page.locator('#members-popover').waitFor({ state: 'visible' });
    await page.locator('#members-popover-list input[value="beta"]').check();
    await page.locator('#node-pills').getByText('乙方').waitFor();
    await page.locator('#members-popover-list input[value="beta"]').uncheck();
    await page.locator('#btn-members-close').click();
    await page.locator('#members-popover').waitFor({ state: 'hidden' });
    assert.doesNotMatch(await page.locator('#node-pills').innerText(), /乙方/);
    console.log('PASS 新建讨论室勾选成员与室内编辑智能体增删');

    // 4. 圆桌缺席披露 + 结构化决策账本 + 幂等钉入 + 清空持久化
    await createNewSession(page, { checkIds: ['alpha', 'beta'] });
    await delay(100);
    await page.locator('#msg-input').fill('/rt');
    await page.locator('#msg-input').press('Enter');
    await page.locator('#morph-rt').waitFor({ state: 'visible' });
    await page.locator('#msg-input').fill('触发缺席的圆桌议题');
    const [rtRes] = await Promise.all([
      page.waitForResponse(url + '/api/roundtable'),
      page.locator('#btn-primary-action').click(),
    ]);
    assert.equal(rtRes.status(), 202);
    await page.locator('#timeline').getByText('圆桌部分成员缺席', { exact: false }).first().waitFor();
    await page.locator('#timeline').getByText('完成 E2E 全流程验收').first().waitFor();
    const rtState = await idle();
    assert.equal(rtState.decisionLedger?.consensus?.[0], '坚持零外部数据库');

    // 打开右侧 Inspector 检查账本并测试幂等钉入与清空持久化
    if (await page.locator('#workspace.right-collapsed').count()) {
      await page.locator('#btn-toggle-right').click();
    }
    await page.locator('[aria-controls="panel-memory"]').click();
    await page.locator('#insp-ledger').getByText('坚持零外部数据库').waitFor();
    await page.locator('#btn-pin-ledger').click();
    await page.locator('#brief-strip').waitFor({ state: 'visible' });
    const briefAfterFirstPin = await page.locator('#brief-strip-text').innerText();
    await page.locator('#btn-pin-ledger').click();
    await delay(150);
    const briefAfterSecondPin = await page.locator('#brief-strip-text').innerText();
    assert.equal(briefAfterSecondPin, briefAfterFirstPin);

    await page.locator('#btn-clear-ledger').click();
    await page.locator('#insp-ledger').getByText('圆桌讨论或总结后', { exact: false }).waitFor();
    const rtSessionId = (await state()).sessionId;
    await createNewSession(page, { checkIds: ['alpha', 'beta'] });
    await delay(100);
    const prevRtItem = page.locator(`.session-item:not(.active)`).first();
    await prevRtItem.click();
    await page.locator('#timeline').getByText('完成 E2E 全流程验收').first().waitFor();
    const reloadedRt = await state();
    assert.equal(reloadedRt.sessionId, rtSessionId);
    assert.equal(reloadedRt.decisionLedger ?? null, null);
    console.log('PASS 圆桌缺席披露、决策账本、幂等钉入与清空持久化');

    // 5. 运行中普通纸条（auto）：不中止原回合，自动接力处理纸条
    await createNewSession(page, { checkIds: ['alpha', 'beta'] });
    await delay(100);
    let stopRequests = 0;
    page.on('request', r => { if (r.url() === url + '/api/stop') stopRequests++; });
    await page.locator('#msg-input').fill('@甲方 执行慢任务 等候纸条');
    assert.match(await page.locator('#draft-target').textContent(), /甲方/);
    await page.locator('#btn-primary-action').dblclick();
    await page.locator('#live-bay').waitFor({ state: 'visible' });
    await page.locator('.live-clock').filter({ hasText: '已运行' }).first().waitFor();
    const busySession = await state();
    const busyItem = page.locator(`.session-item[title="Session ID: ${busySession.sessionId}"]`);
    await createNewSession(page, { checkIds: ['alpha', 'beta'] });
    await page.locator('.starter-card').first().waitFor();
    await busyItem.locator('.session-activity.running').waitFor();
    assert.equal(await page.locator('#live-grid .live-card').count(), 0);
    await busyItem.click();
    await page.locator('#live-bay').waitFor({ state: 'visible' });
    assert.equal((await state()).activeTurns[0].turnId, busySession.activeTurns[0].turnId);
    await page.locator('#msg-input').press('Enter');
    await page.locator('#msg-input').fill('@甲方 补充纸条');
    const [noteRes] = await Promise.all([
      page.waitForResponse(url + '/api/message'),
      page.locator('#btn-primary-action').click(),
    ]);
    assert.equal(stopRequests, 0);
    assert.equal(noteRes.status(), 202);
    const noteBody = await noteRes.json();
    assert.equal(noteBody.mode, 'auto');
    assert.equal(noteBody.steered, false);
    await release('note');
    await page.locator('#timeline').getByText('收到普通纸条接力完成').first().waitFor();
    const afterNote = await idle();
    assert.ok(afterNote.messages.some((m) => m.senderId === 'alpha' && m.content.includes('慢任务超时前未中止')));
    assert.ok(!afterNote.messages.some((m) => m.senderId === 'alpha' && m.meta?.status === 'canceled'));
    console.log('PASS 运行中普通纸条（不中止原回合，自动接力）');

    // 6. 运行中强制纠偏（#btn-force-steer）：硬断言旧回合 canceled 且按新方向重跑
    await createNewSession(page, { checkIds: ['alpha', 'beta'] });
    await delay(100);
    await page.locator('#msg-input').fill('@甲方 执行慢任务');
    await page.locator('#btn-primary-action').click();
    await page.locator('#live-bay').waitFor({ state: 'visible' });
    await page.locator('#msg-input').fill('@甲方 请立即纠偏');
    await page.locator('#btn-force-steer').waitFor({ state: 'visible' });
    const [steerRes] = await Promise.all([
      page.waitForResponse(url + '/api/message'),
      (async () => { page.once('dialog', d => d.accept()); await page.locator('#btn-force-steer').click(); })(),
    ]);
    assert.equal(steerRes.status(), 202);
    const steerBody = await steerRes.json();
    assert.equal(steerBody.mode, 'steer');
    assert.equal(steerBody.steered, true);
    await page.locator('#timeline').getByText('收到纠偏，已按新方向处理').first().waitFor();
    const afterSteer = await idle();
    assert.ok(afterSteer.messages.some((m) => m.senderId === 'alpha' && m.meta?.status === 'canceled'));
    assert.ok(!afterSteer.messages.some((m) => m.senderId === 'alpha' && m.content.includes('慢任务超时前未中止')));
    assert.ok(afterSteer.messages.some((m) => m.senderId === 'alpha' && m.content.includes('收到纠偏')));
    console.log('PASS 运行中强制纠偏（旧回合 canceled）');

    // 7. 并发双节点 + 定向纠偏不伤旁路 + 零页面异常
    await createNewSession(page, { checkIds: ['alpha', 'beta'] });
    await delay(100);
    await page.locator('#msg-input').fill('@甲方 执行旁路长任务');
    await page.locator('#btn-primary-action').click();
    await page.locator('#live-bay').waitFor({ state: 'visible' });
    await page.locator('#msg-input').fill('@乙方 执行慢任务');
    await page.locator('#btn-primary-action').click();
    await page.waitForFunction(() => document.querySelectorAll('#live-grid .live-card').length === 2);
    await page.locator('#msg-input').fill('@乙方 请立即纠偏');
    await page.locator('#btn-force-steer').waitFor({ state: 'visible' });
    const [targetedRes] = await Promise.all([
      page.waitForResponse(url + '/api/message'),
      (async () => { page.once('dialog', d => d.accept()); await page.locator('#btn-force-steer').click(); })(),
    ]);
    assert.equal(targetedRes.status(), 202);
    const targetedBody = await targetedRes.json();
    assert.equal(targetedBody.mode, 'steer');
    await release('side');
    assert.equal(targetedBody.steered, true);
    await page.locator('#timeline').getByText('旁路任务正常完成').first().waitFor();
    const afterTargeted = await idle();
    assert.ok(afterTargeted.messages.some((m) => m.senderId === 'beta' && m.meta?.status === 'canceled'));
    assert.ok(!afterTargeted.messages.some((m) => m.senderId === 'beta' && m.content.includes('慢任务超时前未中止')));
    assert.ok(afterTargeted.messages.some((m) => m.senderId === 'beta' && m.content.includes('收到纠偏')));
    assert.ok(afterTargeted.messages.some((m) => m.senderId === 'alpha' && m.content.includes('旁路任务正常完成')));
    assert.ok(!afterTargeted.messages.some((m) => m.senderId === 'alpha' && m.meta?.status === 'canceled'));
    assert.deepEqual(errors, []);
    console.log('PASS 并发双节点定向纠偏（不伤旁路）及零页面异常');

    // 8. 全景导航条、同色避让、滚动保护、草稿引用保护、搜索、紧凑直播与 390px 抽屉布局
    await createNewSession(page, { checkIds: ['alpha', 'beta'] });
    await delay(100);
    await page.locator('#msg-input').fill('@甲方 长消息测试 第一轮');
    await page.locator('#btn-primary-action').click();
    await page.locator('#timeline').getByText('甲方长回复').first().waitFor();
    await idle();
    await page.locator('#msg-input').fill('@乙方 长消息测试 第二轮');
    await page.locator('#btn-primary-action').click();
    await page.locator('#timeline').getByText('乙方长回复').first().waitFor();
    await idle();
    await page.locator('#msg-input').fill('@甲方 长消息测试 第三轮');
    await page.locator('#btn-primary-action').click();
    await idle();

    // 同色模型自动避让：两个代理都配置为 #fbbf24，实际渲染颜色必须不同
    const distinctColors = await page.evaluate(() => {
      const a = document.querySelector('.msg-card[data-sender-id="alpha"]')?.style.getPropertyValue('--node-color');
      const b = document.querySelector('.msg-card[data-sender-id="beta"]')?.style.getPropertyValue('--node-color');
      return { a, b };
    });
    assert.notEqual(distinctColors.a, '#fbbf24');
    assert.ok(distinctColors.a && distinctColors.b && distinctColors.a !== distinctColors.b, `Expected distinct colors, got ${JSON.stringify(distinctColors)}`);

    // 验证全景导航条视口框存在；模型生成期间上翻历史，新消息到达不抢滚且出现未读浮标
    await page.locator('#minimap-viewport').waitFor({ state: 'visible' });
    await page.locator('#msg-input').fill('@乙方 慢任务 观察不抢滚');
    await page.locator('#btn-primary-action').click();
    await page.locator('#live-bay').waitFor({ state: 'visible' });
    await page.evaluate(() => {
      const sc = document.getElementById('timeline-scroll');
      sc.scrollTop = 40;
      sc.dispatchEvent(new Event('scroll'));
    });
    await delay(80);
    const savedTop = await page.evaluate(() => document.getElementById('timeline-scroll').scrollTop);
    assert.ok(savedTop < 100, `Expected scrolled up < 100, got ${savedTop}`);

    await page.locator('#btn-live-compact').click();
    await page.locator('#live-compact-bar').waitFor({ state: 'visible' });
    await page.locator('#btn-live-compact').click();
    await idle();
    await page.locator('#unread-jump-pill').waitFor({ state: 'visible' });
    const topDuringRead = await page.evaluate(() => document.getElementById('timeline-scroll').scrollTop);
    assert.ok(topDuringRead < 160, `Expected reading position preserved, got ${topDuringRead}`);

    // 点击未读浮标回到顶部/底部，并点击 Minimap 顶部跳转到第一条消息
    await page.locator('#unread-jump-pill').click();
    await delay(100);
    const canvasBox = await page.locator('#minimap-canvas').boundingBox();
    assert.ok(canvasBox && canvasBox.height > 80);
    await page.mouse.click(canvasBox.x + canvasBox.width / 2, canvasBox.y + 10);
    await delay(120);
    const afterJumpTop = await page.evaluate(() => document.getElementById('timeline-scroll').scrollTop);
    assert.ok(afterJumpTop < 150, `Expected jump near top, got ${afterJumpTop}`);

    // 引用只附上来源和摘录，不插入点名或预设问题。
    await page.locator('#msg-input').fill('保留草稿内容');
    const firstAgentCard = page.locator('.msg-card.role-agent').first();
    const grip = firstAgentCard.locator('.pass-handle');
    assert.equal(await firstAgentCard.getByRole('button', { name: '引用', exact: true }).count(), 0);
    assert.equal(await firstAgentCard.getByRole('button', { name: /让队友反驳|追问/ }).count(), 0);
    await grip.dragTo(draftInput);
    await page.locator('#composer-quote').waitFor({ state: 'visible' });
    assert.match(await page.locator('#composer-quote-title').innerText(), /甲方 #\d+/);
    assert.match(await page.locator('#composer-quote-body').innerText(), /甲方长回复/);
    assert.equal(await page.locator('#msg-input:focus').inputValue(), '保留草稿内容');
    await page.locator('#btn-clear-quote').click();
    assert.equal(await page.locator('#composer-quote').isVisible(), false);
    assert.equal(await page.locator('#msg-input').inputValue(), '保留草稿内容');
    await page.locator('#msg-input').fill('');

    await grip.scrollIntoViewIfNeeded();
    await grip.press('Enter');
    await page.locator('#pass-picker input').fill('beta');
    await page.locator('#pass-picker .pass-list button').first().click();
    assert.equal(await draftInput.inputValue(), '@beta ');
    await page.locator('#quote-actions').getByText('找漏洞').click();
    assert.match(await draftInput.inputValue(), /漏洞/);
    await draftInput.fill('@alpha @beta 误加点名');
    assert.ok(await page.locator('#btn-primary-action').isDisabled());
    await draftInput.press('Enter');
    assert.equal(await draftInput.inputValue(), '@alpha @beta 误加点名');
    assert.equal(await page.locator('#draft-target').innerText(), '接收人已变化');
    await draftInput.fill('@beta 核对');
    assert.ok(await page.locator('#btn-primary-action').isEnabled());
    await page.locator('#btn-clear-quote').click();
    await draftInput.fill('@甲方 原草稿');
    const betaPill = page.locator('.node-pill[data-agent-id="beta"]');
    await grip.dragTo(betaPill);
    await page.locator('#pass-conflict [value=replace]').click();
    await page.locator('#composer-quote').waitFor();
    assert.equal(await draftInput.inputValue(), '@beta 原草稿');
    await page.locator('#btn-clear-quote').click();
    await draftInput.fill('');
    await grip.hover();
    await page.mouse.down();
    await betaPill.hover();
    await page.locator('.pass-ghost').waitFor();
    await page.keyboard.press('Escape');
    await page.mouse.up();
    assert.equal(await draftInput.inputValue(), '');
    assert.ok(await page.locator('#composer-quote').isHidden());
    assert.ok(await page.locator('#pass-picker').isHidden());

    const paragraph = firstAgentCard.locator(':scope > .md-body li').nth(3);
    await paragraph.evaluate(node => node.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(100);
    const selectedLine = await paragraph.evaluate(node => {
      const selection = window.getSelection();
      selection.selectAllChildren(node);
      return selection.toString().trim();
    });
    await page.locator('#selection-actions').waitFor();
    assert.deepEqual(await page.locator('#selection-actions button').allTextContents(), ['⠿']);
    await page.keyboard.press('Escape');
    assert.ok(await page.locator('#selection-actions').isHidden());
    assert.equal(await page.evaluate(() => window.getSelection().toString().trim()), selectedLine);
    await paragraph.evaluate(node => {
      window.getSelection().removeAllRanges();
      window.getSelection().selectAllChildren(node);
    });
    await page.locator('#selection-actions .pass-handle').dragTo(betaPill);
    await page.locator('#composer-quote').waitFor();
    assert.equal(await draftInput.inputValue(), '@beta ');
    assert.ok((await page.locator('#composer-quote-body').innerText()).includes(selectedLine));
    await page.locator('#btn-clear-quote').click();
    await draftInput.fill('');
    await paragraph.evaluate(node => {
      window.getSelection().removeAllRanges();
      window.getSelection().selectAllChildren(node);
    });
    await page.locator('#selection-actions .pass-handle').click();
    await page.locator('#pass-picker').getByText('引用到输入框').click();
    assert.ok(selectedLine && (await page.locator('#composer-quote-body').innerText()).includes(selectedLine));
    await draftInput.fill('/rt');
    await page.locator('#command-popover .pop-item').first().press('Enter');
    assert.ok(await page.locator('#composer-quote').isHidden());
    await draftInput.press('Escape');
    await page.locator('#composer-quote').waitFor();
    await page.locator('#btn-clear-quote').click();

    // 会话内搜索
    await page.locator('#btn-timeline-search').click();
    await page.locator('#timeline-search-input').fill('甲方长回复');
    await delay(80);
    const hitCount = await page.locator('#timeline-search-count').innerText();
    assert.match(hitCount, /^1\/\d+/);
    await page.locator('#btn-search-close').click();

    // 390px 小屏响应式抽屉布局
    await page.setViewportSize({ width: 390, height: 844 });
    await delay(100);
    const stageWidth = await page.evaluate(() => document.getElementById('timeline-scroll').clientWidth);
    assert.ok(stageWidth > 300, `Expected mobile timeline width > 300px, got ${stageWidth}`);

    await grip.press('Enter');
    await page.locator('#pass-picker').getByText('引用到输入框').click();
    assert.equal(await page.locator('#msg-input:focus').inputValue(), '');
    await page.locator('#msg-input').fill('@乙方 长消息测试 引用甲方');
    const [quotedRequest] = await Promise.all([
      page.waitForRequest(r => r.url() === url + '/api/message' && r.method() === 'POST'),
      page.locator('#btn-primary-action').click(),
    ]);
    const quotedBody = quotedRequest.postDataJSON();
    assert.equal(quotedBody.text, '@乙方 长消息测试 引用甲方');
    assert.equal(quotedBody.quote.kind, 'full');
    assert.ok(quotedBody.quote.messageId);
    assert.equal(quotedBody.quote.senderId, 'alpha');
    assert.match(quotedBody.quote.excerpt, /甲方长回复/);
    await page.locator('.msg-card.role-user .msg-quote-ref', { hasText: '引用 甲方' }).first().waitFor();
    await idle();
    assert.equal(await page.locator('#composer-quote').isVisible(), false);

    await page.locator('#btn-toggle-left').click();
    await createNewSession(page, { checkIds: ['alpha', 'beta'] });
    await page.locator('.starter-card').first().waitFor();
    await page.locator('#drawer-backdrop').waitFor({ state: 'hidden' });
    await page.locator('#btn-toggle-right').click();
    for (const view of ['rules', 'memory', 'checks', 'files', 'concurrency']) {
      if (view !== 'rules') await page.locator('[aria-controls="panel-' + view + '"]').click();
      assert.ok(await page.locator('#panel-' + view).evaluate(el => el.scrollWidth <= el.clientWidth));
      if (view !== 'rules') await page.locator('#inspector-back').click();
    }
    await page.locator('#btn-close-inspector').click();
    await page.locator('#btn-open-studio').click();
    await page.locator('#btn-members-manage').click();
    await page.locator('.tpl-card').first().waitFor();
    assert.ok(await page.locator('#studio-main').evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.locator('#btn-close-studio').click();
    const fits = await page.locator('.composer-shell').evaluate(el => el.scrollWidth <= el.clientWidth);
    assert.ok(fits, 'Mobile composer should fit its container');
    console.log('PASS 全景导航条、同色避让、滚动保护、草稿引用保护、搜索、紧凑直播与 390px 抽屉布局');

    // Exercise overflow in the browser only, without registering additional CLI agents.
    const composer = page.locator('.composer-shell');
    const members = page.locator('#node-pills');
    const height = () => composer.evaluate(el => el.offsetHeight);
    const compact = await height();
    assert.ok(compact <= 80, `Empty composer is too tall: ${compact}px`);
    await page.evaluate(async () => {
      const { state } = await import('/modules/state.js');
      const { renderNodesAndInspector } = await import('/modules/inspector.js');
      state.roomMemberIds = null;
      state.config.agents = Array.from({ length: 18 }, (_, i) => ({
        id: 'member' + i, name: '讨论成员' + i, enabled: true, adapter: 'custom-cli',
      }));
      renderNodesAndInspector();
    });
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await members.hover();
      assert.equal(await height(), compact);
      assert.ok(await members.evaluate(el => el.scrollWidth > el.clientWidth && el.scrollHeight === el.clientHeight));
      const send = page.locator('#btn-primary-action');
      const before = await send.boundingBox();
      await page.mouse.wheel(0, 240);
      await page.waitForFunction(() => document.querySelector('#node-pills').scrollLeft > 0);
      const offset = await members.evaluate(el => el.scrollLeft);
      await page.evaluate(async () => (await import('/modules/inspector.js')).renderNodesAndInspector());
      assert.equal(await members.evaluate(el => el.scrollLeft), offset);
      assert.deepEqual(await send.boundingBox(), before);
      await page.mouse.wheel(0, -480);
      await page.waitForFunction(() => document.querySelector('#node-pills').scrollLeft === 0);
    }
    await page.locator('#msg-input').fill('第一行\n第二行');
    assert.ok(await height() > compact);
    await page.locator('#msg-input').fill('');
    assert.equal(await height(), compact);
    assert.deepEqual(errors, []);
    console.log('PASS 输入框按需增高、18 位成员单行滚动与刷新后位置保持');

    // Only the parent has a workspace change after the fork point.
    const parent = page.locator(`.session-item[title="Session ID: ${initial.sessionId}"]`);
    await parent.click();
    await firstCard.hover();
    await firstCard.locator('[data-hover="fork"]').click();
    await page.locator('.session-item.active .session-item-meta').getByText(/⑂/).waitFor();
    const source = voted.messages.find(m => m.role === 'agent');
    const message = {
      ...source, id: 'fixture-delta', seq: voted.messages.at(-1).seq + 1,
      meta: { turnId: 'fixture-turn', workspaceChanges: { changedFiles: 1, added: ['example.ts'] } },
    };
    await appendFile(join(cwd, '.brainstormic', 'sessions', initial.sessionId + '.jsonl'),
      JSON.stringify({ type: 'message', message }) + '\n');
    await parent.click();
    await parent.and(page.locator('.active')).waitFor();
    assert.equal((await state()).sessionId, initial.sessionId);
    const changed = page.locator('.msg-card:has([data-hover="diff"])');
    await changed.hover();
    await changed.locator('[data-hover="diff"]').waitFor();
    const beforeMobile = page.viewportSize();
    await page.setViewportSize({ width: 320, height: 720 });
    const actions = changed.locator('.msg-hover-bar');
    await actions.scrollIntoViewIfNeeded();
    assert.deepEqual(await actions.locator('button:visible').allTextContents(), ['复制', '⑂ 分叉']);
    assert.ok(await actions.evaluate(node => node.scrollWidth <= node.clientWidth));
    await changed.locator('.pass-handle').press('Enter');
    await page.locator('#pass-picker').getByText('引用到输入框').waitFor();
    await page.keyboard.press('Escape');
    await changed.locator('.pass-handle:focus').waitFor();
    await page.setViewportSize(beforeMobile);
    const writes = [];
    const recordDestructive = req => {
      if (req.method() === 'DELETE' || req.url().endsWith('/rollback')) writes.push(req.url());
    };
    page.on('request', recordDestructive);
    await changed.locator('[data-hover="rollback"]').click();
    await page.locator('#impact-dialog [value="cancel"]:focus').waitFor();
    assert.match(await page.locator('#impact-body').innerText(), /example.ts/);
    await page.keyboard.press('Escape');
    await parent.hover();
    await parent.locator('[data-act="delete"]').click();
    await page.locator('#impact-dialog [value="cancel"]:focus').waitFor();
    await page.keyboard.press('Enter');
    await page.locator('#impact-dialog').waitFor({ state: 'hidden' });
    assert.deepEqual(writes, []);
    page.off('request', recordDestructive);
    assert.deepEqual(errors, []);
    console.log('PASS 分叉后切回含工作区改动的原会话');

    // Two browser documents share the server and workspace, not their selection.
    const other = await page.context().newPage();
    other.setDefaultTimeout(10000);
    await other.goto(url);
    await other.locator('.session-item.active').waitFor();
    await createNewSession(page, { checkIds: ['alpha', 'beta'] });
    await page.locator('.starter-card').first().waitFor();
    await page.locator('#msg-input').fill('@甲方 跨页观察');
    await page.locator('#msg-input').press('Enter');
    await page.locator('#live-bay').waitFor();
    const watched = (await state()).sessionId;
    const watching = `.session-item[title="Session ID: ${watched}"]`;
    await other.locator(watching + ' .session-activity.running').waitFor();
    assert.equal(await other.locator('#live-grid .live-card').count(), 0);
    await createNewSession(other, { checkIds: ['alpha', 'beta'] });
    await other.locator('.starter-card').first().waitFor();
    await other.locator('#msg-input').fill('@乙方 慢任务');
    await other.locator('#msg-input').press('Enter');
    await other.locator('#live-bay').waitFor();
    await other.locator('#stop-all').click();
    await other.locator('#live-bay').waitFor({ state: 'hidden' });
    await page.reload();
    await page.locator(watching + '.active').waitFor();
    await release('watch');
    await page.locator('#timeline').getByText('后台任务独立完成').first().waitFor();
    await other.locator(watching + ' .session-activity.completed').waitFor();
    assert.doesNotMatch(await other.locator('#timeline').innerText(), /跨页观察|后台任务独立完成/);
    assert.doesNotMatch(await page.locator('#timeline').innerText(), /乙方 慢任务/);
    // 从编辑智能体浮层进入管理新建智能体，验证加入当前讨论室与成员同步
    await page.locator('#btn-open-studio').click();
    await page.locator('#btn-members-manage').click();
    if (tabbedGallery) await page.locator('[data-gal-tab="cli"]').click();
    await page.locator('.tpl-card').filter({ hasText: '自定义本地 CLI' }).click();
    assert.equal(await page.locator('#f-hook-box').isVisible(), false);
    await page.locator('#f-adapter').selectOption('codex');
    assert.equal(await page.locator('#f-hook-box').isVisible(), true);
    assert.equal(await page.locator('#f-install-hooks').isChecked(), true);
    await page.locator('#f-adapter').selectOption('claude');
    assert.equal(await page.locator('#f-hook-box').isVisible(), true);
    assert.equal(await page.locator('#f-install-hooks-wrap').isVisible(), false);
    await page.locator('#f-adapter').selectOption('custom-cli');
    assert.equal(await page.locator('#f-hook-box').isVisible(), false);
    await page.locator('#f-name').fill('预览助手');
    await page.locator('#f-aliases').fill('@preview');
    await page.locator('#btn-save-node').click();
    await page.locator('#node-pills').getByText('预览助手').waitFor();
    assert.equal(await page.locator('#agent-count').innerText(), '3');
    await page.locator('#msg-input').fill('/preset');
    await page.locator('#msg-input').press('Enter');
    await page.locator('#cfg-preset:focus').waitFor();
    await page.locator('#cfg-preset').selectOption('arch-review');
    await page.locator('#btn-apply-preset').click();
    await page.locator('#preset-preview').waitFor({ state: 'hidden' });
    assert.notEqual((await state()).config.agents[0].role, '测试角色');
    await page.locator('#btn-close-studio').click();
    console.log('PASS 新增智能体后成员同步、主动应用角色预设');
    await other.close();
    assert.deepEqual(errors, []);
    console.log('PASS 双标签页独立导航、进度恢复、停止隔离和后台完成通知');

    // 9. P1-B 同工作区并发：三室共享并行、并行重叠禁回滚、串行排队等待与取消
    await page.setViewportSize({ width: 1440, height: 900 });
    // Elevate permission to full and choose shared concurrency via UI
    await page.locator('#btn-perm-trigger').click();
    await page.locator('#perm-popover').waitFor({ state: 'visible' });
    await page.locator('#perm-popover .pop-item', { hasText: '全自动' }).click();
    await page.locator('#perm-trigger-label').getByText('全自动').waitFor();
    if (await page.locator('#workspace.right-collapsed').count()) {
      await page.locator('#btn-toggle-right').click();
    }
    await page.locator('[aria-controls="panel-concurrency"]').click();
    if (await page.locator('#cfg-concurrency').inputValue() !== 'shared') {
      page.once('dialog', d => d.dismiss());
      await page.locator('#cfg-concurrency').selectOption('shared');
      assert.equal(await page.locator('#cfg-concurrency').inputValue(), 'serial');
      page.once('dialog', d => d.accept());
      await page.locator('#cfg-concurrency').selectOption('shared');
    }
    await page.locator('#btn-close-inspector').click();

    const tab2 = await page.context().newPage();
    const tab3 = await page.context().newPage();
    tab2.setDefaultTimeout(10000);
    tab3.setDefaultTimeout(10000);
    await tab2.goto(url);
    await tab3.goto(url);
    await createNewSession(page, { checkIds: ['alpha', 'beta'] });
    await createNewSession(tab2, { checkIds: ['alpha', 'beta'] });
    await createNewSession(tab3, { checkIds: ['alpha', 'beta'] });

    await page.locator('#msg-input').fill('@甲方 跨页观察 三室');
    await page.locator('#btn-primary-action').click();
    await tab2.locator('#msg-input').fill('@乙方 跨页观察 三室');
    await tab2.locator('#btn-primary-action').click();
    await tab3.locator('#msg-input').fill('@甲方 跨页观察 三室');
    await tab3.locator('#btn-primary-action').click();

    await page.locator('#live-bay').waitFor({ state: 'visible' });
    await tab2.locator('#live-bay').waitFor({ state: 'visible' });
    await tab3.locator('#live-bay').waitFor({ state: 'visible' });
    await page.locator('#concurrency-strip').getByText('同目录另有').waitFor();
    await page.locator('[data-conc-toggle]').click();
    await page.locator('.conc-peer-list').waitFor({ state: 'visible' });
    await page.screenshot({ path: join(shotsDir, 'shared-3-rooms.png') });
    await page.keyboard.press('Escape');
    await release('three');

    await page.locator('#timeline').getByText('后台任务独立完成').first().waitFor({ timeout: 10000 });
    await tab2.locator('#timeline').getByText('后台任务独立完成').first().waitFor({ timeout: 10000 });
    await tab3.locator('#timeline').getByText('后台任务独立完成').first().waitFor({ timeout: 10000 });
    await idle();
    await page.locator('.turn-delta-unattributable').getByText('执行期间有其他讨论室可写，无法单独回滚').first().waitFor();
    assert.equal(await page.locator('.msg-card.role-agent [data-hover="rollback"]').count(), 0);
    await page.screenshot({ path: join(shotsDir, 'shared-unattributable.png') });

    // Switch to serial mode via settings UI and verify cross-room waiting + cancel wait
    if (await page.locator('#workspace.right-collapsed').count()) {
      await page.locator('#btn-toggle-right').click();
    }
    await page.locator('[aria-controls="panel-concurrency"]').click();
    await page.locator('#cfg-concurrency').selectOption('serial');
    await page.locator('#btn-close-inspector').click();

    await page.locator('#msg-input').fill('@甲方 串行长任务');
    await page.locator('#btn-primary-action').click();
    await page.locator('#live-bay').waitFor({ state: 'visible' });
    await tab2.locator('#msg-input').fill('@乙方 慢任务');
    await tab2.locator('#btn-primary-action').click();
    await tab2.locator('#concurrency-strip').getByText('释放写锁').waitFor();
    await tab2.screenshot({ path: join(shotsDir, 'serial-waiting.png') });
    await tab2.locator('[data-conc-cancel-wait]').click();
    await tab2.locator('#concurrency-strip').getByText('释放写锁').waitFor({ state: 'hidden' });
    await release('serial');
    await page.locator('#timeline').getByText('串行长任务完成').first().waitFor({ timeout: 12000 });
    await idle();
    await tab2.close();
    await tab3.close();
    assert.deepEqual(errors, []);
    console.log('PASS P1-B 三室共享并行、重叠禁回滚、串行排队等待与取消');

    await verifyWorkflow(page, shotsDir);
    await idle();
    await verifyParallelWorkflow(page, shotsDir, release);
    await idle();
    await verifyReviewWorkflow(page, shotsDir);
    await idle();
    await verifyWorkflowPresets(page, shotsDir);
    await idle();
    const currentRoom = p => p.evaluate(async () => (await import('/modules/state.js')).state.sessionId);
    const sender = await currentRoom(page);
    const recipient = await context.newPage();
    await recipient.goto(url);
    await recipient.locator('#btn-copy-session-id').waitFor();
    await createNewSession(recipient, { checkIds: ['alpha', 'beta'] });
    await recipient.locator('#msg-input').fill('@乙方 跨室收件测试');
    await recipient.locator('#msg-input').press('Enter');
    await recipient.locator('.msg-card.role-agent').first().waitFor();
    const to = await currentRoom(recipient);
    await page.locator('#timeline .role-user .pass-handle').first().click();
    assert.equal(await page.locator('#pass-picker .pass-list button').filter({ hasNotText: /^(钉入当前讨论背景$|收进项目记忆（直接保存）$|收藏为记忆（编辑详情…）$|(引用到|信箱转发) · )/ }).count(), 0);
    await page.locator('#pass-picker input').fill(to.slice(-6));
    await page.locator('#pass-picker .pass-list button').filter({ hasText: /^引用到 · / }).first().waitFor();
    await page.locator('#pass-picker .pass-list button').filter({ hasText: /^信箱转发/ }).first().click();
    assert.ok(await page.locator('#mail-text').inputValue());
    assert.equal(await page.locator('#mail-to').inputValue(), to);
    const mailbox = '**/api/room-messages';
    await page.route(mailbox, route => route.abort(), { times: 1 });
    await page.locator('#mail-mode').selectOption('ask');
    await page.locator('#mail-retry').waitFor();
    assert.ok(await page.locator('#mail-send').isDisabled());
    await page.locator('#mail-retry').click();
    await page.locator('#mail-reason').filter({ hasText: '请在「回答成员」' }).waitFor();
    assert.ok(await page.locator('#mail-send').isDisabled());
    await page.locator('#mail-agent').selectOption('alpha');
    assert.ok(await page.locator('#mail-send').isEnabled());
    await page.locator('#mail-mode').selectOption('notify');
    await page.route(mailbox, route => route.fulfill({ json: { members: [] } }), { times: 1 });
    await page.locator('#mail-mode').selectOption('ask');
    await page.locator('#mail-reason').filter({ hasText: '没有可用的只读成员' }).waitFor();
    assert.ok(await page.locator('#mail-send').isDisabled());
    await page.locator('#mail-mode').selectOption('notify');
    await page.locator('#mail-send').click();
    await page.locator('#mail-list').getByText(/已投递/).first().waitFor();
    await page.locator('.mail-receipts summary').filter({ hasText: '已投递' }).first().waitFor();
    const mailboxButton = recipient.locator('.session-item.active [data-act="mail"]');
    await mailboxButton.filter({ hasText: '1 未读' }).click();
    await recipient.locator('#mail-list').getByText(/转发自/).waitFor();
    await recipient.locator('#mail-list').getByText('引用到本室草稿').click();
    assert.match(await recipient.locator('#composer-quote-title').innerText(), /跨室 · /);
    assert.equal(await mailboxButton.innerText(), '1 未读');
    await recipient.locator('#btn-clear-quote').click();
    await mailboxButton.click();
    await recipient.getByText('全部标为已读').click();
    await mailboxButton.filter({ hasText: '收发记录' }).waitFor();
    assert.equal(await recipient.locator('.msg-card.role-agent').count(), 1);
    await page.locator('#mail-close').click();
    await page.locator('#msg-input').fill('帮我问一下跨室收件测试，工作流完成了吗？');
    await page.locator('#mail-suggest').click();
    assert.equal(await page.locator('#mail-to').inputValue(), to);
    assert.equal(await page.locator('#mail-mode').inputValue(), 'ask');
    assert.equal(await page.locator('#mail-text').inputValue(), '工作流完成了吗？');
    assert.ok(await page.locator('#mail-send').isDisabled());
    await page.locator('#mail-text').fill('');
    await page.locator('#mail-close').click();
    await page.locator('#msg-input').fill('#' + to.slice(-6));
    await page.locator('#msg-input').press('Enter');
    assert.equal(await page.locator('#mail-to').inputValue(), to);
    await page.locator('#mail-mode').selectOption('ask');
    await page.locator('#mail-agent').selectOption('alpha');
    await page.locator('#mail-text').fill('');
    await page.locator('#mail-close').click();
    await page.locator('.msg-card.role-agent .pass-handle').first().click();
    await page.locator('#pass-picker input').fill(to.slice(-6));
    await page.locator('#pass-picker .pass-list button').filter({ hasText: /^信箱转发/ }).first().click();
    assert.equal(await page.locator('#mail-to').inputValue(), to);
    assert.equal(await page.locator('#mail-mode').inputValue(), 'notify');
    await page.locator('#mail-mode').selectOption('ask');
    await page.locator('#mail-agent').selectOption('alpha');
    await page.locator('#mail-text').fill('验收跨室问答');
    await page.screenshot({ path: join(shotsDir, 'mail-compose.png') });
    await page.locator('#mail-send').click();
    await page.locator('#mail-list').getByText(/单次跨室回答完成/).waitFor({ timeout: 10000 });
    assert.equal(await currentRoom(page), sender);
    await recipient.locator('#mail-list').getByText(/单次跨室回答完成/).waitFor();
    assert.equal(await recipient.locator('.msg-card.role-agent').count(), 2);
    await recipient.close();
    const size = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.locator('#room-mail').evaluate(n => n.scrollWidth > n.clientWidth), false);
    await page.screenshot({ path: join(shotsDir, 'mail-mobile.png') });
    await page.setViewportSize(size);
    await page.locator('#mail-close').click();
    const receipt = page.locator('.mail-receipts').filter({ hasText: '单次跨室回答完成' }).first();
    await receipt.locator('summary').click();
    await receipt.getByText('引用到本室草稿').click();
    assert.match(await page.locator('#composer-quote-title').innerText(), /跨室回执/);
    await page.locator('#btn-clear-quote').click();
    console.log('PASS 跨室转发、未读、# 选室、只读单次回答和回执引用');
    await page.locator('#msg-input').fill('来源草稿');
    await imagePicker.setInputFiles(join(cwd, 'preview.png'));
    await page.locator('#draft-images img').waitFor();
    await page.locator('.msg-card.role-agent .pass-handle').first().click();
    await page.locator('#pass-picker input').fill(to.slice(-6));
    await page.locator('#pass-picker .pass-list button').filter({ hasText: /^引用到 · / }).first().click();
    await page.locator('#composer-quote-title').filter({ hasText: '跨室' }).waitFor();
    assert.equal(await currentRoom(page), to);
    assert.equal(await page.locator('#msg-input').inputValue(), '');
    assert.equal(await page.locator('#draft-images img').count(), 0);
    await page.locator('#msg-input').fill('目标草稿');
    await page.locator('#quote-actions').getByText('定位原文').click();
    await page.locator('.msg-card.role-agent.density-open').first().waitFor();
    assert.equal(await currentRoom(page), sender);
    assert.equal(await page.locator('#msg-input').inputValue(), '来源草稿');
    await page.locator('#draft-images img').waitFor();
    await page.locator('#draft-images [aria-label^="移除"]').click();
    const own = page.locator('#timeline .role-user').first();
    const originalId = await own.getAttribute('data-msg-id');
    page.once('dialog', d => d.accept());
    await own.locator('.pass-handle').dragTo(page.locator('.session-item[data-pass-room="' + to + '"]'));
    await page.locator('#composer-quote-title').filter({ hasText: '跨室' }).waitFor();
    assert.equal(await currentRoom(page), to);
    assert.equal(await page.locator('#msg-input').inputValue(), '目标草稿');
    assert.equal(await page.evaluate(async () => (await import('/modules/state.js')).state.activeQuote.origin.messageId), originalId);
    await page.locator('#quote-actions').getByText('定位原文').click();
    await page.locator('.msg-card.role-user.density-open').first().waitFor();
    assert.equal(await currentRoom(page), sender);
    assert.equal(await page.locator('#msg-input').inputValue(), '来源草稿');
    await page.locator('#msg-input').fill('');
    console.log('PASS 同仓跨室引用与定位原文');
    assert.deepEqual(errors, []);

    // Same counters, different adapter semantics. Include an AGY cache larger than its fresh input.
    await page.evaluate(async () => {
      const { state } = await import('/modules/state.js');
      state.config.agents = ['codex', 'agy', 'custom-cli'].map(adapter => ({ id: adapter, name: adapter, adapter }));
      const row = (senderId, inputTokens, cachedInputTokens) => ({
        senderId, inputTokens, cachedInputTokens, outputTokens: 100, totalTokens: inputTokens + 100,
        hasUsage: true, turns: 2,
      });
      state.tokenBreakdown = [row('codex', 10000, 8000), row('agy', 10000, 8000), row('agy', 1000, 8000),
        row('codex', 1000, 0), row('codex', 0, 0), row('custom-cli', 1000, 0)];
    });
    await page.locator('#btn-token-breakdown').click();
    const breakdown = page.locator('#token-popover .tok-row');
    const rates = ['80%', '44.4%', '88.9%', '0%', null, null];
    assert.equal(await breakdown.count(), rates.length);
    for (const [index, rate] of rates.entries()) {
      const row = breakdown.nth(index);
      for (const text of [await row.innerText(), await row.getAttribute('title')]) {
        assert.doesNotMatch(text, /CACHE|缓存\s*\d|NaN|Infinity/);
        assert.equal(text.match(/缓存命中率 ([\d.]+%)/)?.[1] ?? null, rate);
      }
    }
    console.log('PASS Token 明细与悬浮提示按适配器显示缓存命中率');
  });
});

if (!process.argv.includes('--serve')) await import('./discussion-browser.mjs');
if (!process.argv.includes('--serve')) await import('./goal-browser.mjs');
