import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const manual = process.argv.includes('--serve');
const cwd = await mkdtemp(join(tmpdir(), 'brainstormic-e2e-'));
const agents = ['甲方', '乙方'].map((name, i) => ({
  id: i ? 'beta' : 'alpha',
  name,
  aliases: ['@' + name],
  color: '#fbbf24',
  enabled: true,
  adapter: 'custom-cli',
  command: process.execPath,
  extraArgs: [
    ...(process.allowedNodeEnvironmentFlags.has('--permission') ? ['--permission'] : []),
    '-e',
    `
    const fs = require('node:fs');
    const prompt = fs.readFileSync(0, 'utf8');
    if (!prompt.trim()) process.exit(1);
    const isBeta = ${JSON.stringify(Boolean(i))};
    if (prompt.includes('立即纠偏')) {
      console.log('收到纠偏，已按新方向处理');
      process.exit(0);
    }
    if (prompt.includes('补充纸条')) {
      console.log('收到普通纸条接力完成');
      process.exit(0);
    }
    if (prompt.includes('旁路长任务')) {
      setTimeout(() => console.log('旁路任务正常完成'), 900);
    } else if (prompt.includes('慢任务')) {
      setTimeout(() => console.log('慢任务超时前未中止'), 1500);
    } else if (prompt.includes('长消息测试')) {
      const lines = Array.from({ length: 28 }, (_, idx) => '- 第 ' + (idx + 1) + ' 条结构化分析要点：用于验证全景导航条与滚动阅读保护。');
      console.log((isBeta ? '乙方长回复' : '甲方长回复') + '\\n' + lines.join('\\n'));
      process.exit(0);
    } else if (prompt.includes('阶段3·扇入综合') || prompt.includes('扇入综合与收敛')) {
      console.log([
        '### 核心共识',
        '- 坚持零外部数据库',
        '### 保留的分歧',
        '- 缓存策略待压测（推翻条件：会话超过50MB）',
        '### 行动项',
        '- 完成 E2E 全流程验收',
      ].join('\\n'));
    } else if (isBeta && prompt.includes('触发缺席') && prompt.includes('交叉质询')) {
      process.stderr.write('simulated node offline');
      process.exit(1);
    } else {
      console.log(${JSON.stringify(i ? '乙方收到接力 [VOTE:A]' : '甲方已确认 [VOTE:A]\n@乙方 请复核')});
    }
  `,
  ],
}));

async function verify(url) {
  const executablePath = process.env.E2E_BROWSER_PATH;
  const browser = await chromium.launch(
    executablePath ? { executablePath } : process.platform === 'win32' ? { channel: 'msedge' } : {},
  );
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === url ? route.continue() : route.abort(),
    );
    await page.goto(url);
    await page.locator('#btn-copy-session-id').waitFor();
    const state = async () => (await page.request.get(url + '/api/state')).json();
    const initial = await state();
    assert.equal(initial.cwd, cwd);
    assert.equal(initial.messages.length, 0);

    async function idle() {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const snapshot = await state();
        if (!snapshot.isBusy) return snapshot;
        await delay(50);
      }
      throw new Error('Room still busy after 10s');
    }

    // 1. 中文点名、接力传球与 Prompt Inspector TRACE
    await page.locator('#msg-input').fill('@甲方 验证接力');
    await page.locator('#btn-primary-action').click();
    const reply = page.locator('#timeline').getByText('乙方收到接力').first();
    await reply.waitFor();
    assert.deepEqual(
      (await idle()).messages.filter((m) => m.role === 'agent').map((m) => m.senderId),
      ['alpha', 'beta'],
    );
    const firstCard = page.locator('.msg-card.role-agent').first();
    await firstCard.hover();
    await firstCard.locator('[data-hover="trace"]').click();
    const traceText = await firstCard.locator('.trace-panel').innerText();
    assert.match(traceText, /PROMPT:/);
    assert.match(traceText, /WINDOW:/);
    assert.match(traceText, /TTFT:/);
    assert.match(traceText, /首次启动 \d+ms/);
    assert.match(traceText, /首正文 \d+ms/);
    assert.match(traceText, /排队 \d+ms/);
    console.log('PASS 中文点名、CLI 接力与 Prompt Inspector TRACE');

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
    await page.locator('#btn-new-session').click();
    const previous = page.locator('.session-item:not(.active)').first();
    await previous.waitFor();
    assert.notEqual((await state()).sessionId, initial.sessionId);
    await previous.click();
    await reply.waitFor();
    await page.reload();
    await reply.waitFor();
    const restored = await state();
    assert.equal(restored.sessionId, initial.sessionId);
    assert.deepEqual(restored.messages, voted.messages);
    console.log('PASS 新建、重载、刷新及历史消息一致性');

    // 4. 圆桌缺席披露 + 结构化决策账本 + 幂等钉入 + 清空持久化
    await page.locator('#btn-new-session').click();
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
    await page.locator('#insp-ledger').getByText('坚持零外部数据库').waitFor();
    await page.locator('#btn-pin-ledger').click();
    await page.locator('#brief-strip').waitFor({ state: 'visible' });
    const briefAfterFirstPin = await page.locator('#brief-strip-text').innerText();
    await page.locator('#btn-pin-ledger').click();
    await delay(150);
    const briefAfterSecondPin = await page.locator('#brief-strip-text').innerText();
    assert.equal(briefAfterSecondPin, briefAfterFirstPin);

    await page.locator('#btn-clear-ledger').click();
    await page.locator('#insp-ledger').getByText('执行 /roundtable 或 /summarize').waitFor();
    const rtSessionId = (await state()).sessionId;
    await page.locator('#btn-new-session').click();
    await delay(100);
    const prevRtItem = page.locator(`.session-item:not(.active)`).first();
    await prevRtItem.click();
    await page.locator('#timeline').getByText('完成 E2E 全流程验收').first().waitFor();
    const reloadedRt = await state();
    assert.equal(reloadedRt.sessionId, rtSessionId);
    assert.equal(reloadedRt.decisionLedger ?? null, null);
    console.log('PASS 圆桌缺席披露、决策账本、幂等钉入与清空持久化');

    // 5. 运行中普通纸条（auto）：不中止原回合，自动接力处理纸条
    await page.locator('#btn-new-session').click();
    await delay(100);
    let stopRequests = 0;
    page.on('request', r => { if (r.url() === url + '/api/stop') stopRequests++; });
    await page.locator('#msg-input').fill('@甲方 执行慢任务');
    assert.match(await page.locator('#draft-target').textContent(), /甲方/);
    await page.locator('#btn-primary-action').dblclick();
    await page.locator('#live-bay').waitFor({ state: 'visible' });
    await page.locator('.live-clock').filter({ hasText: '已运行' }).first().waitFor();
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
    await page.locator('#timeline').getByText('收到普通纸条接力完成').first().waitFor();
    const afterNote = await idle();
    assert.ok(afterNote.messages.some((m) => m.senderId === 'alpha' && m.content.includes('慢任务超时前未中止')));
    assert.ok(!afterNote.messages.some((m) => m.senderId === 'alpha' && m.meta?.status === 'canceled'));
    console.log('PASS 运行中普通纸条（不中止原回合，自动接力）');

    // 6. 运行中强制纠偏（#btn-force-steer）：硬断言旧回合 canceled 且按新方向重跑
    await page.locator('#btn-new-session').click();
    await delay(100);
    await page.locator('#msg-input').fill('@甲方 执行慢任务');
    await page.locator('#btn-primary-action').click();
    await page.locator('#live-bay').waitFor({ state: 'visible' });
    await page.locator('#msg-input').fill('@甲方 请立即纠偏');
    await page.locator('#btn-force-steer').waitFor({ state: 'visible' });
    const [steerRes] = await Promise.all([
      page.waitForResponse(url + '/api/message'),
      page.locator('#btn-force-steer').click(),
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
    await page.locator('#btn-new-session').click();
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
      page.locator('#btn-force-steer').click(),
    ]);
    assert.equal(targetedRes.status(), 202);
    const targetedBody = await targetedRes.json();
    assert.equal(targetedBody.mode, 'steer');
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
    await page.locator('#btn-new-session').click();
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

    // 草稿保护 + 引用式追问
    await page.locator('#msg-input').fill('保留草稿内容');
    const firstAgentCard = page.locator('.msg-card.role-agent').first();
    await firstAgentCard.locator('[data-hover="followup"]').click();
    await page.locator('#composer-quote').waitFor({ state: 'visible' });
    const draftAfterFollowup = await page.locator('#msg-input').inputValue();
    assert.ok(draftAfterFollowup.includes('保留草稿内容'), `Draft lost: ${draftAfterFollowup}`);
    await page.locator('#btn-clear-quote').click();
    await page.locator('#msg-input').fill('');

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

    assert.deepEqual(errors, []);
    console.log('PASS 全景导航条、同色避让、滚动保护、草稿引用保护、搜索、紧凑直播与 390px 抽屉布局');
  } finally {
    await browser.close();
  }
}

let child, exited;
try {
  await writeFile(join(cwd, 'brainstormic.config.json'), JSON.stringify({ agents, permissionMode: 'read-only' }));
  child = fork(new URL('./e2e-server.mjs', import.meta.url), [], {
    cwd,
    execArgv: ['--import', import.meta.resolve('tsx')],
    windowsHide: true,
  });
  exited = new Promise((resolve) => child.once('exit', resolve));
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      if (child.connected) child.disconnect();
    });
  }
  const { url } = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('E2E server startup timed out')), 15000);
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
      reject(new Error('E2E server exited: ' + code));
    });
  });
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.notEqual(new URL(url).port, '3737');
  console.log('E2E', url, 'PID', child.pid, cwd);
  if (manual) {
    console.log('本地模拟成员 @甲方 和 @乙方，Ctrl+C 结束并清理临时会话。');
    process.exitCode = (await exited) ?? 0;
  } else {
    await verify(url);
  }
} finally {
  if (child?.pid) {
    if (child.connected) child.disconnect();
    const timer = setTimeout(() => child.kill(), 3000);
    await exited;
    clearTimeout(timer);
  }
  await rm(cwd, { recursive: true, force: true, maxRetries: 4 });
}
