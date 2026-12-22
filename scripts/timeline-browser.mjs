import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withFixture, runBrowser } from './e2e-fixture.mjs';

await withFixture('timeline', async ({ dir, shotsDir }) => {
  const cwd = dir('repo');
  const sessions = join(cwd, '.brainstormic', 'sessions');
  await mkdir(sessions, { recursive: true });
  const agents = [{ id: 'alpha', name: 'Alpha', aliases: ['@alpha'], enabled: true,
    adapter: 'custom-cli', command: process.execPath, extraArgs: ['-e', "console.log('ok')"] }];
  for (const id of ['long', 'short']) {
    const now = Date.now();
    const rows = [{ type: 'meta', meta: { id, title: id, createdAt: now, updatedAt: now, cwd } }];
    for (let seq = 1; seq <= (id === 'long' ? 2000 : 1); seq++) {
      rows.push({ type: 'message', message: { id: id + seq, seq, role: 'agent',
        senderId: 'alpha', senderName: 'Alpha', timestamp: now,
        content: (seq === 300 ? '[文档](README.md) ' : '') + (seq === 3 || seq === 1923 ? '查找目标' : '') + '重复保存'.repeat(160) } });
    }
    await writeFile(join(sessions, id + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  }
  await runBrowser({ cwd, agents, shotsDir, registry: dir('registry'), readOnly: true }, async ({ page, url }) => {
    await page.goto(url);
    const select = async id => {
      const item = page.locator('.session-item[title="Session ID: ' + id + '"]');
      await item.waitFor();
      if (await item.evaluate(node => node.classList.contains('active'))) return;
      const response = page.waitForResponse(r => r.url().endsWith('/' + id + '/load'));
      await item.click();
      const bytes = (await (await response).body()).length;
      assert.ok(bytes < 256, 'navigation must only send an acknowledgement');
      await page.locator('.session-item.active[title="Session ID: ' + id + '"]').waitFor();
      return bytes;
    };
    await select('short');
    const start = Date.now();
    const bytes = await select('long');
    await page.locator('[data-msg-seq="2000"]').waitFor();
    const cards = page.locator('#timeline [data-msg-seq]');
    assert.equal(await cards.count(), 120);
    console.log('2000 messages', { switchMs: Date.now() - start, bytes, nodes: await page.locator('#timeline *').count() });
    await page.locator('#file-list [data-file-ref="README.md"]').waitFor({ state: 'attached' });
    await page.locator('#timeline-scroll').evaluate(box => { box.scrollTop = 0; });
    await page.locator('[data-msg-seq="1821"]').waitFor();
    assert.equal(await cards.count(), 120);
    await page.evaluate(async () => {
      const { state } = await import('/modules/state.js');
      const timeline = await import('/modules/timeline.js');
      timeline.toggleTimelineSearch(true);
      state.searchQuery = '查找目标';
      timeline.applyTimelineSearch();
    });
    await page.locator('[data-msg-seq="3"].search-active').waitFor();
    await page.evaluate(async () => (await import('/modules/timeline.js')).stepTimelineSearch(1));
    await page.locator('[data-msg-seq="1923"].search-active').waitFor();
    await page.evaluate(async () => {
      (await import('/modules/timeline.js')).toggleTimelineSearch(false);
      const { scrollController } = await import('/modules/scroll-controller.js');
      scrollController.revealMessage(505);
      scrollController.scrollToElement(document.querySelector('[data-msg-seq="505"]'));
    });
    await select('short');
    await select('long');
    await page.locator('[data-msg-seq="505"]').waitFor();
    await page.evaluate(async () => (await import('/modules/scroll-controller.js')).scrollController.jumpToBottom(false));
    await page.locator('[data-msg-seq="2000"]').waitFor();
    console.log('PASS 长会话按需渲染、跨页搜索、切换保留阅读位置、返回最新消息');
  });
});
