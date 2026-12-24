import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
// @ts-expect-error 桌面脚本没有类型声明
import { hostTarget, resourcesDir, targets } from '../desktop/scripts/targets.mjs';
import { phoneAddresses, phoneHost } from '../src/web/phone.js';

const require = createRequire(import.meta.url);
const { needsShellEnv, readShellEnv, mergeShellEnv } = require('../desktop/src/shell-env.cjs');

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'stormic-mac-')); });
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

/** 用脚本代替用户的登录 shell，参数与 zsh 相同（$1 为 -ilc，$2 为命令）。 */
function fakeShell(body: string): string {
  const path = join(root, 'zsh');
  writeFileSync(path, '#!/bin/sh\n' + body + '\n');
  chmodSync(path, 0o755);
  return path;
}

it('asks the login shell only when the app was started with the bare launchd PATH', () => {
  expect(needsShellEnv({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, 'darwin')).toBe(true);
  expect(needsShellEnv({}, 'darwin')).toBe(true);
  expect(needsShellEnv({ PATH: '/opt/homebrew/bin:/usr/bin:/bin' }, 'darwin')).toBe(false);
  expect(needsShellEnv({ PATH: '/usr/bin' }, 'win32')).toBe(false);
});

it.skipIf(process.platform === 'win32')('reads PATH and exported keys past shell greetings and keeps the rest', async () => {
  const SHELL = fakeShell('echo 欢迎语\nexport PATH="/opt/homebrew/bin:$PATH" DEMO_KEY="a \\"b\\" 中文" NODE_OPTIONS=\n[ "$1" = -ilc ] && eval "$2"\necho 再见');
  const env = { SHELL, HOME: root, PATH: '/usr/bin:/bin', KEEP: '1' };
  const merged = mergeShellEnv(env, await readShellEnv(process.execPath, env));
  expect(merged).toMatchObject({ KEEP: '1', HOME: root, DEMO_KEY: 'a "b" 中文', PATH: '/opt/homebrew/bin:/usr/bin:/bin' });
  expect(Object.keys(merged).filter(key => /^STORMIC_SHELL_|^SHLVL$|^NODE_OPTIONS$/.test(key))).toEqual([]);
});

it.skipIf(process.platform === 'win32')('starts without the shell environment when rc files fail or hang', async () => {
  const env = (SHELL: string) => ({ SHELL, PATH: '/usr/bin:/bin' });
  expect(await readShellEnv(process.execPath, env(join(root, 'missing')))).toBeUndefined();
  expect(await readShellEnv(process.execPath, env(fakeShell('exit 3')))).toBeUndefined();
  const started = Date.now();
  expect(await readShellEnv(process.execPath, env(fakeShell('sleep 30')), 300)).toBeUndefined();
  expect(Date.now() - started).toBeLessThan(5000);
});

it('maps every supported host to a runtime declared for that platform', () => {
  const { optionalDependencies } = JSON.parse(readFileSync('desktop/package.json', 'utf8'));
  for (const target of Object.values(targets) as Array<{ nodeBinary: string }>) {
    expect(optionalDependencies).toHaveProperty(target.nodeBinary.split('/')[0]!);
  }
  expect(hostTarget('darwin', 'arm64').archive('1.2.3')).toBe('Stormic-1.2.3-mac-arm64.zip');
  expect(() => hostTarget('win32', 'arm64')).toThrow(/目前支持/);
  expect(resourcesDir('out', 'darwin')).toBe(join('out', 'Stormic.app', 'Contents', 'Resources'));
});

it('recognizes the utun interface that Tailscale uses on macOS', () => {
  const v4 = (address: string) => [{ address, internal: false }] as never;
  const interfaces = { en0: v4('192.168.1.5'), utun3: v4('10.8.0.2'), utun4: v4('100.101.1.2') };
  expect(phoneAddresses(interfaces)[0]).toEqual({ name: 'utun4', ip: '100.101.1.2' });
  expect(phoneHost(undefined, interfaces)).toBe('100.101.1.2');
});
