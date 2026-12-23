import assert from 'node:assert/strict';
import { join } from 'node:path';

// The run request can resolve before SSE appends its launch message.
function viewRun(page, topic) {
  return page.locator('#timeline .msg-card').filter({ hasText: topic }).locator('.wf-view-run').first().click();
}

export async function verifyWorkflow(page, shotsDir) {
  const workflow = page.locator('#workflow-dialog');
  await page.locator('#btn-workflows').click();
  await workflow.waitFor();
  await page.locator('#wf-new').click();
  await page.locator('#wf-name').fill('独立审查');
  for (const [member, task] of [['alpha', '整理候选方案'], ['beta', '复核实施风险']]) {
    await page.locator('#wf-agent').selectOption(member);
    await page.locator('#wf-add').click();
    await page.locator('#wf-task').fill(task);
  }
  assert.equal(await page.locator('#wf-parent').inputValue(), '');
  assert.equal(await page.locator('.wf-line').count(), 0);
  await page.locator('#wf-status').getByText(/未连通/).waitFor();
  await page.locator('#wf-topic').fill('中途草稿');
  assert.ok(await page.locator('#wf-save').isDisabled());
  assert.ok(await page.locator('#wf-run').isDisabled());
  await page.locator('#wf-locate').click();
  await page.locator('.wf-card[data-issue]:focus').waitFor();
  await page.locator('#wf-draft').click();
  await page.locator('#wf-status').getByText(/已暂存/).waitFor();
  await page.reload();
  await page.locator('.session-item.active').waitFor();
  await page.locator('#btn-workflows').click();
  await page.locator('#wf-library').waitFor();
  assert.equal(await page.locator('#wf-topic').inputValue(), '中途草稿');
  assert.equal(await page.locator('.wf-card').count(), 2);
  assert.equal(await page.locator('.wf-line').count(), 0);
  assert.ok(await page.locator('#wf-run').isDisabled());
  await page.locator('.wf-out').first().click();
  await page.locator('.wf-in').last().click();
  assert.equal(await page.locator('.wf-line').count(), 1);
  await page.locator('.wf-line').first().press('Enter');
  await page.locator('#wf-rule-list select').selectOption('contains');
  await page.locator('#wf-cancel').click();
  assert.equal(await page.locator('.wf-line').first().getAttribute('aria-label'), '设置连线 1 → 2 · 始终');
  await page.locator('.wf-card').first().click();
  await page.locator('#wf-insert').click();
  assert.equal(await page.locator('.wf-line').count(), 2);
  await page.locator('#wf-delete').click();
  assert.equal(await page.locator('.wf-line').count(), 0, '移除中间节点不能擅自接通上下游');
  await page.locator('.wf-out').first().click();
  await page.locator('.wf-in').last().click();
  await page.locator('.wf-card').last().click();
  await page.locator('#wf-arrange').click();
  if (!await page.locator('#wf-node-advanced').evaluate(el => el.open)) {
    await page.locator('#wf-adv-summary').click();
  }
  await page.locator('#wf-context').selectOption('previous');
  // Adding while a connection is armed must neither complete it nor renumber the existing chain.
  await page.locator('.wf-out').last().click();
  await page.getByRole('button', { name: '＋ 添加独立节点', exact: true }).click();
  const checkIndependent = async () => {
    assert.equal(await page.locator('.wf-node').count(), 3);
    assert.deepEqual(await page.locator('.wf-line').evaluateAll(lines => lines.map(l => l.getAttribute('aria-label'))),
      ['设置连线 1 → 2 · 始终']);
    assert.equal(await page.locator('.wf-out[aria-pressed=true]').count(), 0);
    assert.equal(await page.locator('.wf-card').last().locator('small').innerText(), '未连接');
    assert.equal(await page.locator('#wf-parent').inputValue(), '');
    assert.equal(await page.locator('#wf-branches').isVisible(), false);
  };
  await checkIndependent();
  const [a, b, c] = await page.locator('.wf-node').evaluateAll(nodes =>
    nodes.map(n => ({ x: n.offsetLeft, y: n.offsetTop, width: n.offsetWidth })));
  assert.equal(a.y, c.y);
  assert.ok(c.x >= b.x + b.width || c.x + c.width <= b.x);
  await page.screenshot({ path: join(shotsDir, 'independent-node.png') });
  await page.locator('#wf-close').click();
  await page.locator('#btn-workflows').click();
  await page.locator('.wf-card').last().click();
  await checkIndependent();
  await page.locator('#wf-delete').click();
  await page.locator('#wf-save').click();
  await page.locator('#wf-status').getByText(/已保存/).waitFor();
  await page.locator('#wf-close').click();
  await page.locator('#btn-workflows').click();
  await workflow.waitFor();
  assert.equal(await page.locator('.wf-node').count(), 2);
  await page.locator('.wf-card').last().click();
  assert.equal(await page.locator('#wf-context').inputValue(), 'previous');
  await page.locator('#wf-topic').fill('工作流演示');
  await page.screenshot({ path: join(shotsDir, 'workflow.png') });
  await page.locator('#wf-run').click();
  await workflow.waitFor({ state: 'hidden' });
  await page.locator('#timeline').getByText(/工作流已完成/).first().waitFor();
  const turns = page.locator('#timeline .msg-card.role-agent').filter({ has: page.locator('.msg-badge', { hasText: '工作流 ' }) });
  assert.deepEqual(await turns.evaluateAll(cards => cards.map(card => card.dataset.senderId)), ['alpha', 'beta']);
  console.log('PASS 顺序工作流搭建、连线、保存、加载与讨论室交付');
}

export async function verifyParallelWorkflow(page, shotsDir, release) {
  await page.locator('#btn-workflows').click();
  await page.locator('#wf-new').click();
  await page.locator('#wf-name').fill('并行评审');
  await page.locator('#wf-agent').selectOption('alpha');
  await page.locator('#wf-add').click();
  await page.locator('#wf-task').fill('提出交互方案');
  await page.locator('#wf-agent').selectOption('beta');
  await page.locator('#wf-parallel').click();
  await page.locator('#wf-task').fill('检查工程风险');
  await page.locator('#wf-agent').selectOption('alpha');
  await page.locator('#wf-merge').click();
  await page.locator('#wf-task').fill('归纳方案，列出权衡与待确认项');
  await page.locator('#wf-join').selectOption('quorum');
  await page.locator('#wf-min').selectOption('2');
  assert.equal(await page.locator('#wf-parents button').count(), 2);
  await page.locator('#wf-topic').fill('并行检查等待放行');
  await page.screenshot({ path: join(shotsDir, 'parallel-editor.png') });
  await page.locator('#wf-run').click();
  await page.locator('#workflow-dialog').waitFor({ state: 'hidden' });
  await viewRun(page, '并行检查等待放行');
  await page.locator('#wf-summary').getByText(/执行中 2/).waitFor();
  assert.equal(await page.locator('.wf-card[data-status=waiting]').count(), 1);
  await page.reload();
  await page.locator('#live-bay').waitFor();
  await page.locator('#btn-workflows').click();
  await page.locator('#wf-summary').getByText(/执行中 2/).waitFor();
  await page.screenshot({ path: join(shotsDir, 'parallel-live.png') });
  await release('workflow');
  await page.locator('#wf-status').getByText(/工作流已完成/).waitFor();
  assert.equal(await page.locator('.wf-card[data-status=completed]').count(), 3);
  await page.locator('.wf-card').last().click();
  assert.match(await page.locator('#wf-detail').innerText(), /甲方、乙方/);
  await page.locator('#wf-close').click();
  console.log('PASS 并行工作流、阈值汇聚、刷新恢复、实时状态与上游来源');
}

export async function verifyReviewWorkflow(page, shotsDir) {
  const add = async (agent, task, button = '#wf-add') => {
    await page.locator('#wf-agent').selectOption(agent);
    await page.locator(button).click();
    await page.locator('#wf-task').fill(task);
  };
  const run = async topic => {
    await page.locator('#wf-topic').fill(topic);
    await page.locator('#wf-run').click();
    await page.locator('#workflow-dialog').waitFor({ state: 'hidden' });
  };
  await page.locator('#btn-workflows').click();
  await page.locator('#wf-new').click();
  await page.locator('#wf-name').fill('评审与签核');
  await add('alpha', '起草说明');
  await add('beta', '复核说明', '#wf-insert');
  if (!await page.locator('#wf-node-advanced').evaluate(el => el.open)) {
    await page.locator('#wf-adv-summary').click();
  }
  await page.locator('#wf-format').selectOption('decision');
  await page.locator('#wf-retry').selectOption('1');
  await page.locator('#wf-approval').check();
  await add('alpha', '发布说明', '#wf-insert');
  await run('验收评审返工');
  await page.getByRole('button', { name: '查看审批' }).last().click({ timeout: 18000 });
  await page.locator('#wf-gate').waitFor();
  assert.match(await page.locator('#wf-detail').innerText(), /第 2 轮[\s\S]*成本已列明[\s\S]*修订稿含成本/);
  assert.equal(await page.locator('.wf-card[data-status="waiting"]').count(), 1);
  await page.reload();
  await page.locator('#state-label').getByText('等待人工审批').waitFor();
  await page.locator('#btn-workflows').click();
  await page.locator('#wf-gate').waitFor();
  await page.screenshot({ path: join(shotsDir, 'approval.png') });
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#wf-approve').scrollIntoViewIfNeeded();
  assert.equal(await page.locator('.wf-body').evaluate(el => el.scrollWidth > el.clientWidth + 1), false);
  await page.screenshot({ path: join(shotsDir, 'approval-mobile.png') });
  await page.locator('#wf-approve').click();
  await page.locator('#wf-status').getByText(/工作流已完成/).waitFor();
  await page.setViewportSize(viewport);
  await page.locator('.wf-card').last().click();
  assert.match(await page.locator('#wf-detail').innerText(), /已交付通过稿/);
  await page.locator('#wf-close').click();

  await page.locator('#btn-workflows').click();
  await page.locator('#wf-new').click();
  await page.locator('#wf-name').fill('条件分流');
  await add('alpha', '决策');
  await add('beta', '直接交付');
  await add('alpha', '处理修改');
  assert.equal(await page.locator('.wf-line').count(), 0);
  for (const index of [1, 2]) {
    await page.locator('.wf-out').first().click();
    assert.equal(await page.locator('.wf-connectable').count(), 3 - index);
    await page.locator('.wf-in').nth(index).click();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.wf-line .wf-edge-label').last().click();
  await page.locator('#wf-rule-output').selectOption('json');
  const first = page.locator('.wf-rule').first();
  await first.locator('select').selectOption('gte');
  await first.getByLabel('JSON 字段').fill('score');
  await first.getByLabel('比较值').fill('80');
  await page.locator('#wf-rule-list select').last().selectOption('otherwise');
  await page.locator('#wf-trial summary').click();
  await page.locator('#wf-sample').fill('{"score":80}');
  await page.locator('#wf-test').click();
  await page.locator('#wf-result').getByText(/直接交付/).waitFor();
  assert.equal(await page.locator('#wf-rules-body').evaluate(el => el.scrollWidth > el.clientWidth + 1), false);
  await page.screenshot({ path: join(shotsDir, 'branch-mobile.png') });
  await first.getByRole('button', { name: '断开', exact: true }).click();
  await page.locator('#wf-apply').click();
  await page.locator('#wf-rule-error').getByText(/至少一条/).waitFor();
  await first.getByRole('button', { name: '撤销断开' }).click();
  await page.locator('#wf-apply').click();
  await page.setViewportSize(viewport);
  await page.locator('.wf-line .wf-edge-label').first().getByText('score ≥ 80').waitFor();
  await page.locator('.wf-line .wf-edge-label').first().click();
  await page.locator('#wf-rule-output').selectOption('decision');
  await page.locator('#wf-rule-list select').first().selectOption('pass');
  await page.locator('#wf-rule-list select').last().selectOption('otherwise');
  await page.locator('#wf-trial summary').click();
  await page.locator('#wf-sample').fill('{"decision":"revise","feedback":"缺少成本"}');
  await page.locator('#wf-test').click();
  await page.locator('#wf-result').getByText(/处理修改/).waitFor();
  assert.doesNotMatch(await page.locator('#wf-result').innerText(), /直接交付/);
  await page.screenshot({ path: join(shotsDir, 'branch-rules.png') });
  await page.locator('#wf-apply').click();
  await page.locator('#wf-collect').click();
  await page.locator('#wf-add').click();
  assert.equal(await page.locator('#wf-parent').inputValue(), '');
  assert.equal(await page.locator('.wf-line').count(), 4);
  await page.locator('#wf-delete').click();
  await page.locator('.wf-card').nth(2).click();
  await page.screenshot({ path: join(shotsDir, 'conditional.png') });
  await run('验收条件分流');
  await viewRun(page, '验收条件分流');
  await page.locator('#wf-status').getByText(/工作流已完成/).waitFor();
  assert.equal(await page.locator('.wf-card[data-status="skipped"]').count(), 1);
  assert.match(await page.locator('.wf-card[data-status="skipped"]').innerText(), /直接交付/);
  await page.locator('#wf-close').click();
  console.log('PASS 评审返工、审批刷新恢复、通过稿交付与条件分流');
}

export async function verifyWorkflowPresets(page, shotsDir) {
  await page.locator('#btn-workflows').click();
  await page.locator('#wf-new').click();
  const count = await page.locator('#wf-library option').count();
  await page.locator('#wf-topic').fill('验收智能路由');
  await page.locator('#wf-from-preset').click();
  assert.equal(await page.locator('#wf-templates button').count(), 7);
  assert.doesNotMatch(await page.locator('#wf-templates').innerText(), /甲方|乙方/);
  await page.screenshot({ path: join(shotsDir, 'presets.png') });
  const desktop = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator('#wf-gallery').evaluate(el => el.scrollWidth > el.clientWidth + 1), false);
  await page.screenshot({ path: join(shotsDir, 'presets-mobile.png') });
  await page.locator('[data-preset="swarm"]').click();
  assert.equal(await page.locator('.wf-card').count(), 5);
  assert.equal(await page.locator('.wf-card').filter({ hasText: '待选成员' }).count(), 4);
  assert.equal(await page.locator('#wf-member').inputValue(), '');
  assert.equal(await page.locator('#wf-agent').inputValue(), '');
  assert.equal(await page.locator('#wf-run').isDisabled(), true);
  assert.equal(await page.locator('#wf-format').inputValue(), 'swarm');
  assert.equal(await page.locator('#wf-library option').count(), count);
  await page.setViewportSize(desktop);
  await page.locator('#wf-arrange').click();
  await page.screenshot({ path: join(shotsDir, 'swarm.png') });
  await page.locator('#wf-presets').click();
  page.once('dialog', d => d.dismiss());
  await page.locator('[data-preset="route"]').click();
  assert.equal(await page.locator('#wf-name').inputValue(), '自由协作');
  page.once('dialog', d => d.accept());
  await page.locator('[data-preset="route"]').click();
  assert.equal(await page.locator('#wf-topic').inputValue(), '验收智能路由');
  assert.equal(await page.locator('#wf-format').inputValue(), 'route');
  await page.locator('#wf-name').fill('我的专家路由');
  await page.locator('#wf-member').selectOption('alpha');
  assert.equal(await page.locator('#wf-save').isDisabled(), true);
  await page.locator('#wf-close').click();
  await page.locator('#btn-workflows').click();
  await page.locator('#wf-library').waitFor();
  assert.equal(await page.locator('#wf-member').inputValue(), 'alpha');
  assert.equal(await page.locator('.wf-card').filter({ hasText: '待选成员' }).count(), 2);
  for (const [index, member] of [[1, 'beta'], [2, 'alpha']]) {
    await page.locator('.wf-card').nth(index).click();
    assert.equal(await page.locator('#wf-member').inputValue(), '');
    assert.equal(await page.locator('#wf-run').isDisabled(), true);
    await page.locator('#wf-member').selectOption(member);
  }
  assert.equal(await page.locator('#wf-run').isEnabled(), true);
  await page.locator('#wf-run').click();
  await page.locator('#workflow-dialog').waitFor({ state: 'hidden' });
  await viewRun(page, '验收智能路由');
  await page.locator('#wf-status').getByText(/工作流已完成/).waitFor();
  assert.equal(await page.locator('.wf-card[data-status="skipped"]').count(), 1);
  await page.locator('.wf-card').first().click();
  assert.match(await page.locator('#wf-detail').innerText(), /分派去向 · 2 · 乙方/);
  await page.screenshot({ path: join(shotsDir, 'route-run.png') });
  await page.locator('#wf-close').click();
  await page.locator('#btn-workflows').click();
  await page.locator('#wf-library').waitFor();
  assert.equal(await page.locator('#wf-library option').count(), count + 1);
  assert.equal(await page.locator('#wf-name').inputValue(), '我的专家路由');
  assert.equal(await page.locator('#wf-member').inputValue(), 'alpha');
  assert.equal(await page.locator('.wf-card').filter({ hasText: '待选成员' }).count(), 0);
  await page.locator('#wf-presets').click();
  await page.locator('[data-preset="route"]').click();
  assert.equal(await page.locator('#wf-name').inputValue(), '智能路由');
  assert.equal(await page.locator('.wf-card').filter({ hasText: '待选成员' }).count(), 3);
  await page.locator('#wf-close').click();
  console.log('PASS 七个预设、窄屏选用、草稿保护、另存和指定路由');
}
