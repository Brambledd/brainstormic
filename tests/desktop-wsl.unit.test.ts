import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { checkForwarding, launchArgs, parseDistros } from '../src/web/wsl.js';

afterEach(() => vi.unstubAllGlobals());

it('reads WSL lists with UTF-16LE or UTF-8 output and excludes internal and invalid names', () => {
  const names = '\uFEFFUbuntu-24.04\r\r\nDebian 测试\r\nUbuntu-24.04\r\ndocker-desktop\r\n' +
    'docker-desktop-data\n--help\ninvalid/name\n';
  for (const encoding of ['utf16le', 'utf8'] as const) {
    expect(parseDistros(Buffer.from(names, encoding))).toEqual(['Ubuntu-24.04', 'Debian 测试']);
  }
  expect(parseDistros(Buffer.alloc(0))).toEqual([]);
});

it('requires a currently installed distribution and passes the app path as one positional argument', () => {
  const name = 'Debian 测试';
  const entry = String.raw`D:\工具 (x64)\Alice's copy & test\backend.mjs`;
  expect(() => launchArgs(name, entry, ['Ubuntu'])).toThrow(/重新选择/);
  const args = launchArgs(name, entry, [name]);
  expect(args.slice(0, 7)).toEqual(['--distribution', name, '--cd', '/', '--exec', '/bin/sh', '-c']);
  expect(args[7]).not.toContain(entry);
  expect(args[7]).toContain('wslpath -u "$1"');
  expect(args.at(-1)).toBe(entry);
});

it('verifies the WSL service identity before passing any desktop credentials to the forwarded port', async () => {
  const token = 'fixture-token';
  const proof = createHash('sha256').update(token).digest('hex');
  const probe = vi.fn().mockResolvedValueOnce(new Response(null, { status: 403, headers: {
    'X-Brainstormic-Instance': 'different-service',
  } })).mockResolvedValueOnce(new Response(null, { status: 403, headers: {
    'X-Brainstormic-Instance': proof,
  } }));
  vi.stubGlobal('fetch', probe);
  await checkForwarding('http://127.0.0.1:1234', token, new AbortController().signal);
  expect(probe).toHaveBeenCalledTimes(2);
  for (const [, options] of probe.mock.calls) {
    expect(options.redirect).toBe('error');
    expect(options.headers).toBeUndefined();
  }
});
