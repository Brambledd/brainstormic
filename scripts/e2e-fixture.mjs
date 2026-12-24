import { verificationDir } from './verification-run.mjs';
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

export function runGit(cwd, args) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd, encoding: 'utf8', windowsHide: true,
    env: {
      ...process.env, GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'E2E User', GIT_AUTHOR_EMAIL: 'e2e@example.com',
      GIT_COMMITTER_NAME: 'E2E User', GIT_COMMITTER_EMAIL: 'e2e@example.com',
    },
  }).trim();
}

// Embedded verbatim in stdin-only fixture programs. Match only the latest user block.
export function latestRequest(input) {
  const relay = input.split(/^\[本轮指令\]\r?$/m).at(-1);
  if (relay !== input && relay.includes('尚未读取的补充消息')) return relay.trim();
  return input.split(/^### You(?: \[[^\n]*\])?\r?$/m).at(-1).split(/^(?:### |---\r?$)/m)[0].trim();
}

export const fixtureInput = [
  "const fs = require('node:fs');",
  "const input = fs.readFileSync(0, 'utf8');",
  "if (!input.trim()) process.exit(1);",
  'const prompt = (' + latestRequest.toString() + ')(input);',
].join('\n');

export async function withFixture(suite, setup) {
  const id = process.env.STORMIC_VERIFY_ID || process.env.BRAINSTORMIC_VERIFY_ID || randomUUID();
  assert.match(id, /^[\da-f-]{36}$/);
  const shotsDir = join(verificationDir(process.cwd()), id, suite);
  mkdirSync(shotsDir, { recursive: true });
  console.log('Screenshots:', shotsDir);
  const root = await mkdtemp(join(realpathSync.native(tmpdir()), 'brainstormic-e2e-' + suite + '-'));
  const dir = name => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  try {
    const gates = dir('signals');
    const release = name => writeFile(join(gates, name), '');
    // Keep the barrier outside every repository and its checkpoints.
    const waitForSignal = [
      'function waitForSignal(name, done) {',
      ' const file = require("node:path").join(' + JSON.stringify(gates) + ', name);',
      ' const start = Date.now();',
      ' function poll() {',
      '   if (fs.existsSync(file)) return done();',
      '   if (Date.now() - start > 30000) throw Error("Fixture signal timeout: " + name);',
      '   setTimeout(poll, 25);',
      ' } poll();',
      '}',
    ].join('\n');
    await setup({ root, dir, shotsDir, gates, release, waitForSignal });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

export async function runBrowser({ shotsDir: artifacts, cwd, agents, registry, folder, manual, timeout = 10000, strictHttp, readOnly }, verify) {
  await writeFile(join(cwd, 'stormic.config.json'), JSON.stringify({
    agents, permissionMode: readOnly ? 'read-only' : 'full', allowEdit: !readOnly,
  }));
  const child = fork(new URL('./e2e-server.mjs', import.meta.url), [], {
    cwd, execArgv: ['--import', import.meta.resolve('tsx')], windowsHide: true,
    env: { ...process.env, STORMIC_WORKSPACES_DIR: registry, STORMIC_E2E_FOLDER: folder ?? '' },
  });
  const exited = new Promise(resolve => child.once('exit', resolve));
  const disconnect = () => { if (child.connected) child.disconnect(); };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, disconnect);
  let browser, timer;
  try {
    const { url } = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error('E2E server startup timed out')), 15000);
      child.once('message', resolve);
      child.once('error', reject);
      exited.then(code => reject(Error('E2E server exited: ' + code)));
    });
    clearTimeout(timer);
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.notEqual(new URL(url).port, '3737');
    if (manual) {
      console.log('E2E', url, '本地模拟成员 @甲方 和 @乙方，Ctrl+C 结束并清理临时会话。');
      process.exitCode = (await exited) ?? 0;
      return;
    }
    const executablePath = process.env.E2E_BROWSER_PATH;
    browser = await chromium.launch(executablePath ? { executablePath } : process.platform === 'win32' ? { channel: 'msedge' } : {});
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    context.setDefaultTimeout(timeout);
    const errors = [];
    context.on('page', p => p.on('pageerror', err => errors.push(err.message)));
    if (strictHttp) context.on('response', res => {
      if (res.status() >= 400) errors.push('http ' + res.status() + ' ' + new URL(res.url()).pathname);
    });
    await context.route('**/*', route => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const page = await context.newPage();
    try {
      await verify({ url, context, page, errors });
      assert.deepEqual(errors, []);
    } catch (error) {
      if (errors.length) console.error(errors);
      await page.screenshot({path: join(artifacts, 'failure.png'), timeout: 3000}).catch(() => {});
      throw error;
    }
  } finally {
    clearTimeout(timer);
    for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, disconnect);
    try {
      await browser?.close();
    } finally {
      if (child.pid) {
        disconnect();
        const kill = setTimeout(() => child.kill(), 3000);
        await exited;
        clearTimeout(kill);
      }
    }
  }
}
