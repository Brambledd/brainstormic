import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { _electron } from 'playwright-core';

const desktop = dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));
const executablePath = resolve(process.argv[2] || join(desktop, 'release', 'v' + version, 'win-unpacked/Brainstormic.exe'));
const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'Brainstormic Desktop '));
const profile = join(root, '用户数据');
const project = join(root, '项目 A');
const args = ['--user-data-dir=' + profile];
const env = { ...process.env, APPDATA: root, USERPROFILE: root, HOME: root };
for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key];
env.PATH = [root, join(process.env.SystemRoot, 'System32')].join(';');
let app;
try {
  mkdirSync(project);
  // No system Node, Git, provider credentials or external requests.
  writeFileSync(join(root, 'claude.cmd'), '@node "%~dp0\\mock.cjs" %*\r\n');
  writeFileSync(join(root, 'mock.cjs'), `
    if (process.argv.includes('--version')) console.log('test 1.0');
    else {
      const fs = require('fs');
      fs.readFileSync(0, 'utf8');
      const hook = fs.readFileSync(process.argv[process.argv.indexOf('--settings') + 1], 'utf8');
      if (!hook.includes('runtime/node.exe') || !hook.includes('scripts/inbox-hook.mjs')) process.exit(1);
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
  const notice = await app.evaluate(({ BrowserWindow, dialog }) => new Promise(resolve => {
    dialog.showMessageBox = async (_parent, options) => { resolve(options.message); return { response: 0 }; };
    BrowserWindow.getAllWindows()[0].close();
  }));
  assert.match(notice, /停止讨论/);
  writeFileSync(join(root, 'release'), '');
  await page.getByText('DESKTOP_OK', { exact: true }).first().waitFor();
  for (let i = 0; i < 50 && (await state()).isBusy; ++i) await wait(50);
  assert.ok(existsSync(join(project, '.brainstormic')));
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
