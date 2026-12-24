import assert from 'node:assert/strict';
import { join } from 'node:path';
import { withFixture, runBrowser, fixtureInput } from './e2e-fixture.mjs';

await withFixture('goal', async ({ dir, shotsDir, gates, release, waitForSignal }) => {
  const cwd = dir('repo');

  const agents = ['甲方', '乙方'].map((name, i) => ({
    id: i ? 'beta' : 'alpha',
    name,
    aliases: ['@' + name],
    color: i ? '#486783' : '#72618b',
    avatar: i ? '🦊' : '🐱',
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
      if (input.includes('主理人规划与裁决阶段')) {
        if (input.includes('继续收尾并交付') && !input.includes('准备中止演示')) {
          console.log([
            '已吸收监督者插话与补充，正式收尾交付。',
            '\`\`\`json',
            '<team-ops>{"blackboard":{"best":{"label":"E2E-V2","metric":"100%"}},"tasks":[],"decision":{"action":"complete","reason":"浏览器全流程验证通过"}}</team-ops>',
            '\`\`\`',
          ].join('\\n'));
        } else if (input.includes('准备中止演示')) {
          console.log('启动长任务\\n<team-ops>{"tasks":[{"op":"create","id":"halt","title":"等待中止","kind":"read","assignee":"alpha","instruction":"等待中止"}],"decision":{"action":"continue","reason":"测试停止按钮"}}</team-ops>');
        } else {
          console.log('首轮拆解并委派给甲方\\n<team-ops>{"blackboard":{"nextHypotheses":["验证看板与预算追加"]},"tasks":[{"op":"create","id":"t1","title":"只读调研","kind":"read","assignee":"alpha","instruction":"核查现状"}],"decision":{"action":"continue","reason":"由原主理人甲方执行首步调研"}}</team-ops>');
        }
      } else if (input.includes('定向任务执行阶段')) {
        if (input.includes('等待中止')) {
          waitForSignal('never-release', () => console.log('不应完成'));
        } else {
          waitForSignal('worker-step', () => console.log('甲方已完成只读调研，状态正常。'));
        }
      } else if (prompt.includes('触发忽略提案')) {
        console.log('建议开启自主推进（测试忽略）\\n<goal-proposal>{"title":"将被忽略的目标","goal":"验证拒绝按钮","lead":"alpha","members":["beta"],"allowWrite":false,"maxTurns":4,"maxDurationMinutes":15}</goal-proposal>');
      } else if (prompt.includes('触发停止目标')) {
        console.log('建议开启停止演练\\n<goal-proposal>{"title":"停止演练目标","goal":"准备中止演示","lead":"beta","members":["alpha"],"allowWrite":false,"maxTurns":6,"maxDurationMinutes":15}</goal-proposal>');
      } else {
        console.log('收到目标，建议开启自主推进。\\n<goal-proposal>{"title":"浏览器自主闭环","goal":"端到端验证提案卡、看板、插话与加预算续跑","lead":"alpha","members":["beta"],"allowWrite":false,"maxTurns":6,"maxDurationMinutes":15,"firstStep":"由团队成员并行调研并收口"}</goal-proposal>');
      }
      `,
    ],
  }));

  await runBrowser(
    { cwd, agents, shotsDir, timeout: 15000, strictHttp: true },
    async ({ url, page }) => {
      await page.goto(url);
      await page.locator('.session-item.active').waitFor();

      // 1. Verify autoStartGoals toggle persists across reload
      await page.locator('#btn-toggle-right').click();
      const autoStartSwitch = page.locator('#cfg-auto-start-goals');
      await autoStartSwitch.waitFor();
      assert.equal(await autoStartSwitch.isChecked(), false);
      await autoStartSwitch.click();
      await page.waitForFunction(() => document.getElementById('cfg-auto-start-goals')?.checked === true && !document.getElementById('cfg-auto-start-goals')?.disabled);
      await page.reload();
      await page.locator('.session-item.active').waitFor();
      if (!(await page.locator('#cfg-auto-start-goals').isVisible())) {
        await page.locator('#btn-toggle-right').click();
      }
      assert.equal(await page.locator('#cfg-auto-start-goals').isChecked(), true);
      await page.locator('#cfg-auto-start-goals').click();
      await page.waitForFunction(() => document.getElementById('cfg-auto-start-goals')?.checked === false && !document.getElementById('cfg-auto-start-goals')?.disabled);
      await page.locator('#btn-close-inspector').click();
      console.log('PASS 设置面板 autoStartGoals 开关保存与刷新回显');

      // 2. Trigger inline proposal card via natural-language message (zero slash commands)
      const composer = page.locator('#msg-input');
      const sendBtn = page.locator('#btn-primary-action');
      await composer.fill('@甲方 请带领乙方自主完成浏览器闭环验证');
      await sendBtn.click();

      const proposalCard = page.locator('.goal-proposal-card').first();
      await proposalCard.waitFor();
      const msgText = await proposalCard.locator('..').innerText();
      assert.ok(!msgText.includes('<goal-proposal>'), '原始 <goal-proposal> 标签不得暴露在页面中');

      // 3. Customize Lead (alpha -> beta) and set maxTurns = 2 so round 1 exhausts turn budget
      await proposalCard.locator('[data-gp-customize]').click();
      await proposalCard.locator('[data-gp-lead]').selectOption('beta');
      await proposalCard.locator('[data-gp-turns]').fill('2');
      await page.screenshot({ path: join(shotsDir, 'goal-proposal-card.png') });
      await proposalCard.locator('[data-gp-accept]').click();

      // 4. Verify supervisor bar appears, lead switched to 乙方 while 甲方 stayed in team
      const bar = page.locator('#goal-supervisor-bar');
      await bar.waitFor();
      await page.locator('#timeline').getByText(/主理人：乙方 · 成员：乙方、甲方/).waitFor();
      await bar.locator('[data-goal-toggle]').click();
      await bar.locator('.goal-task-item').first().waitFor();
      await page.screenshot({ path: join(shotsDir, 'goal-running-drawer.png') });

      // 5. Send a mid-run supervisor note while worker is waiting on signal
      await composer.fill('优先验证看板与预算追加');
      assert.equal(await sendBtn.innerText(), '发送插话');
      await sendBtn.click();
      await page.locator('#timeline').getByText('优先验证看板与预算追加').waitFor();
      console.log('PASS 内联提案卡换主理人保留成员、监督者看板与运行中插话');

      // 6. Release worker -> round 1 finishes and hits 2/2 turn budget -> auto-pauses with prefilled +8 turns
      await release('worker-step');
      await bar.getByText('回合已用完', { exact: true }).waitFor();
      const addTurnsInput = bar.locator('[data-goal-add-turns]');
      assert.equal(await addTurnsInput.inputValue(), '8');
      await page.screenshot({ path: join(shotsDir, 'goal-paused-extend.png') });

      // 7. Resume with note + extra turns -> completes with fenced <team-ops> parsed cleanly!
      await bar.locator('[data-goal-resume-note]').fill('继续收尾并交付');
      await bar.locator('[data-goal-resume-with-note]').click();
      await bar.getByText('已完成').waitFor();
      await bar.getByText(/最佳：E2E-V2/).waitFor();
      const timelineText = await page.locator('#timeline').innerText();
      assert.ok(!timelineText.includes('<team-ops>'), '原始 <team-ops> 标签不得暴露在页面中');
      await page.screenshot({ path: join(shotsDir, 'goal-completed.png') });
      console.log('PASS 预算耗尽暂停后一键加预算续跑、围栏解析与自动交付');

      // 8. Verify dismiss proposal flow
      await composer.fill('@甲方 触发忽略提案');
      await sendBtn.click();
      const dismissCard = page.locator('.goal-proposal-card').nth(1);
      await dismissCard.waitFor();
      await dismissCard.locator('[data-gp-dismiss]').click();
      await dismissCard.getByText('已忽略（普通讨论）').waitFor();
      console.log('PASS 提案忽略切换为普通讨论');

      // 9. Verify stop button aborts running goal cleanly
      await composer.fill('@乙方 触发停止目标 请开启自主推进');
      await sendBtn.click();
      const stopCard = page.locator('.goal-proposal-card').nth(2);
      await stopCard.waitFor();
      await stopCard.locator('[data-gp-accept]').click();
      await bar.getByText('自主推进中').waitFor();
      await bar.locator('[data-goal-stop]').click();
      await bar.getByText('已停止').waitFor();
      console.log('PASS 监督者停止按钮立即终止自主目标');
    },
  );
});
