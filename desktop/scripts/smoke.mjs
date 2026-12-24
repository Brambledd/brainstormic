import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { _electron } from 'playwright-core';
import { hostTarget } from './targets.mjs';

const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const desktop = fileURLToPath(new URL('..', import.meta.url));
const { version } = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));
const executablePath = resolve(process.argv[2] || join(desktop, 'release', 'v' + version, hostTarget().unpacked));
const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'Stormic Desktop '));
const profile = join(root, '用户数据');
const project = join(root, '项目 A');
const args = ['--user-data-dir=' + profile];
const env = { ...process.env, APPDATA: root, USERPROFILE: root, HOME: root };
for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key];
if (isWindows) env.PATH = [root, join(process.env.SystemRoot, 'System32')].join(delimiter);
else {
  // 模拟从 Finder 启动。PATH 只有系统目录，CLI 目录要从登录 shell 的配置里读到。
  env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
  env.SHELL = isMac ? '/bin/zsh' : '/bin/bash';
  delete env.ZDOTDIR;
}
let app;
try {
  mkdirSync(project);
  // No system Node, Git, provider credentials or external requests.
  if (isWindows) writeFileSync(join(root, 'claude.cmd'), '@node "%~dp0\\mock.cjs" %*\r\n');
  else {
    writeFileSync(join(root, 'claude'), '#!/bin/sh\nexec node "$(dirname "$0")/mock.cjs" "$@"\n', { mode: 0o755 });
    writeFileSync(join(root, isMac ? '.zshrc' : '.bash_profile'),
      'echo 欢迎语\nexport PATH="$HOME:$PATH"\n');
  }
  writeFileSync(join(root, 'mock.cjs'), `
    if (process.argv.includes('--version')) console.log('test 1.0');
    else {
      const fs = require('fs');
      fs.readFileSync(0, 'utf8');
      const hook = fs.readFileSync(process.argv[process.argv.indexOf('--settings') + 1], 'utf8');
      if (!hook.includes('runtime/node${isWindows ? '.exe' : ''}') || !hook.includes('scripts/inbox-hook.mjs')) process.exit(1);
      fs.writeFileSync(__dirname + '/running', '');
      for (let i = 0; i < 300 && !fs.existsSync(__dirname + '/release'); ++i)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      const reply = 'DESKTOP_OK';
      console.log(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:reply}]}}));
      console.log(JSON.stringify({type:'result',result:reply}));
    }`);
  app = await _electron.launch({ executablePath, env, args, cwd: root, timeout: 20000 });
  const page = await app.firstWindow({ timeout: 20000 });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.locator('[data-starter="pass"]').waitFor();
  const url = new URL(page.url()).origin;
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal((await fetch(url + '/api/state')).status, 403);
  assert.equal((await fetch(url)).status, 403);
  assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
  const state = () => page.evaluate(async () => (await fetch('/api/state')).json());
  const initial = await state();
  assert.equal(initial.cwd, join(profile, '讨论室'));
  assert.equal(initial.config.permissionMode, 'read-only');
  assert.deepEqual(initial.roomMemberIds, ['claude']);
  await promisify(execFile)(executablePath, args, { cwd: root, env, timeout: 10000 });
  assert.equal(app.windows().length, 1);
  console.log('PASS packaged startup, single instance, private local service, CLI detection');

  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, project);
  await page.locator('#btn-workspaces').click();
  const phoneStatus = page.waitForResponse(res => res.url() === url + '/api/phone/room');
  await page.locator('#btn-connect-phone').click();
  const response = await phoneStatus;
  assert.equal(response.status(), 200);
  assert.equal((await response.json()).link, undefined);
  assert.equal(await page.locator('.ws-phone input[name="ws-phone-control"][value="control"]').isChecked(), true);
  assert.equal(await page.locator('.ws-phone input[name="ws-phone-scope"][value="current"]').isChecked(), true);
  await page.locator('#ws-dialog-foot').getByText('返回', { exact: true }).click();
  console.log('PASS desktop phone controls, sharing off by default');
  await page.locator('#btn-add-workspace').click();
  await page.locator('.ws-group.is-current .ws-name-text').filter({ hasText: '项目 A' }).waitFor();
  await page.locator('#msg-input').fill('hello');
  await page.locator('#btn-primary-action').click();
  for (let i = 0; i < 100 && !existsSync(join(root, 'running')); ++i) await wait(50);
  assert.ok(existsSync(join(root, 'running')), 'CLI did not start with bundled Hook');
  if (isMac) {
    // 关闭窗口只是隐藏，任务继续运行，点击 Dock 图标恢复。
    const visible = await app.evaluate(async ({ app, BrowserWindow }) => {
      const [win] = BrowserWindow.getAllWindows();
      const seen = [];
      win.close();
      await new Promise(resolve => setTimeout(resolve, 500));
      seen.push(win.isVisible());
      app.emit('activate');
      await new Promise(resolve => setTimeout(resolve, 500));
      seen.push(win.isVisible());
      return seen;
    });
    assert.deepEqual(visible, [false, true]);
    console.log('PASS macOS close hides the window, activate restores it');
  }
  const notice = await app.evaluate(({ app, BrowserWindow, dialog }, quit) => new Promise(resolve => {
    dialog.showMessageBox = async (_parent, options) => { resolve(options.message); return { response: 0 }; };
    if (quit) app.quit();
    else BrowserWindow.getAllWindows()[0].close();
  }), isMac);
  assert.match(notice, /停止讨论/);
  writeFileSync(join(root, 'release'), '');
  await page.getByText('DESKTOP_OK', { exact: true }).first().waitFor();
  for (let i = 0; i < 50 && (await state()).isBusy; ++i) await wait(50);
  assert.ok(existsSync(join(project, '.stormic')));
  const exported = join(root, 'export.md');
  const download = app.evaluate(({ BrowserWindow }, path) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Export did not start a download')), 5000);
    BrowserWindow.getAllWindows()[0].webContents.session.once('will-download', (_event, item) => {
      clearTimeout(timer);
      item.setSavePath(path);
      item.once('done', (_done, result) => resolve([result, item.getFilename()]));
    });
  }), exported);
  await page.locator('#btn-export').click();
  const [result, filename] = await download;
  assert.equal(result, 'completed');
  assert.match(filename, /\.md$/);
  assert.match(readFileSync(exported, 'utf8'), /DESKTOP_OK/);
  assert.equal(new URL(page.url()).origin, url);
  console.log('PASS Markdown export');
  assert.deepEqual(errors, []);
  console.log('PASS native picker bridge (stubbed dialog), workspace switch, busy close guard, bundled Hook and CLI');
  await app.close();
  app = undefined;
  await assert.rejects(fetch(url + '/api/state'));
  console.log('PASS clean shutdown');
} finally {
  // On Windows Playwright's process handle may point to a launcher. Stop the
  // actual isolated app on failure, even if a mock turn is still blocked.
  if (app) {
    writeFileSync(join(root, 'release'), '');
    const closed = app.waitForEvent('close', { timeout: 5000 }).catch(() => {});
    await app.evaluate(({ app }) => app.exit(1)).catch(() => {});
    await closed;
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 8 });
}
