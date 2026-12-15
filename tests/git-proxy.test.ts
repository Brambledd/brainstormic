import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GitDriver,
  classifyRemoteError,
  formatNoProxy,
  isHttpRemoteUrl,
  parseProxyServer,
  parseRegQueryOutput,
  resolveRemoteNetworkEnv,
} from '../src/core/git/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Git system proxy resolution & remote error sanitization', () => {
  it('parses single, scheme, and per-protocol Windows ProxyServer formats', () => {
    expect(parseProxyServer('127.0.0.1:7890')).toEqual({
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'http://127.0.0.1:7890',
    });

    expect(parseProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7890;ftp=127.0.0.1:2121')).toEqual({
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'http://127.0.0.1:7890',
    });

    expect(parseProxyServer('socks=127.0.0.1:7891')).toEqual({
      allProxy: 'socks5h://127.0.0.1:7891',
    });

    expect(parseProxyServer('http=127.0.0.1:7890;socks=127.0.0.1:7891')).toEqual({
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'socks5h://127.0.0.1:7891',
    });

    expect(parseProxyServer('https://proxy.example:8443')).toEqual({
      httpProxy: 'https://proxy.example:8443',
      httpsProxy: 'https://proxy.example:8443',
    });

    expect(parseProxyServer('bad proxy\nline')).toEqual({});
  });

  it('converts Windows ProxyOverride entries to libcurl NO_PROXY cleanly', () => {
    expect(
      formatNoProxy('<local>;*.internal.corp;127.*;10.*;192.168.*;git.local;bad*glob;LOCALHOST', 'existing.org,localhost'),
    ).toBe('existing.org,localhost,127.0.0.1,::1,.internal.corp,127.0.0.0/8,10.0.0.0/8,192.168.0.0/16,git.local');
  });

  it('parses Windows reg.exe Internet Settings output', () => {
    const out = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    127.0.0.1:7890',
      '    ProxyOverride    REG_SZ    <local>;*.corp.test',
    ].join('\r\n');
    expect(parseRegQueryOutput(out)).toEqual({
      enabled: true,
      server: '127.0.0.1:7890',
      override: '<local>;*.corp.test',
    });

    const disabledOut = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x0',
      '    ProxyServer    REG_SZ    127.0.0.1:7890',
    ].join('\r\n');
    expect(parseRegQueryOutput(disabledOut)).toEqual({
      enabled: false,
      server: '127.0.0.1:7890',
    });
  });

  it('respects env -> git config (including explicit empty value) -> Windows system proxy priority and skips non-HTTP URLs', async () => {
    const repoDir = makeTempDir('bs-proxy-repo-');
    const globalCfg = join(repoDir, 'empty-global.gitconfig');
    writeFileSync(globalCfg, '', 'utf8');
    const driver = new GitDriver({
      baseEnv: {
        GIT_CONFIG_GLOBAL: globalCfg,
        GIT_CONFIG_SYSTEM: globalCfg,
        GIT_CONFIG_NOSYSTEM: '1',
      },
    });
    execFileSync('git', ['init', '-b', 'master'], { cwd: repoDir, windowsHide: true });

    let regReads = 0;
    const readMockProxy = async () => {
      regReads += 1;
      return { enabled: true, server: '127.0.0.1:7890', override: '<local>;*.corp.test' };
    };

    try {
      expect(isHttpRemoteUrl('https://github.com/org/repo.git')).toBe(true);
      expect(isHttpRemoteUrl('git@github.com:org/repo.git')).toBe(false);
      expect(isHttpRemoteUrl('file:///tmp/bare.git')).toBe(false);

      // Non-HTTP, loopback, non-Windows, and explicit process env skip system proxy
      const sshEnv = await resolveRemoteNetworkEnv(driver, repoDir, 'git@github.com:org/repo.git', {
        platform: 'win32',
        env: {},
        readWindowsProxy: readMockProxy,
      });
      expect(sshEnv.HTTPS_PROXY).toBeUndefined();

      const localEnv = await resolveRemoteNetworkEnv(driver, repoDir, 'http://127.0.0.1:3000/repo.git', {
        platform: 'win32',
        env: {},
        readWindowsProxy: readMockProxy,
      });
      expect(localEnv.HTTPS_PROXY).toBeUndefined();

      const linuxEnv = await resolveRemoteNetworkEnv(driver, repoDir, 'https://github.com/org/repo.git', {
        platform: 'linux',
        env: {},
        readWindowsProxy: readMockProxy,
      });
      expect(linuxEnv.HTTPS_PROXY).toBeUndefined();

      const envConfigured = await resolveRemoteNetworkEnv(driver, repoDir, 'https://github.com/org/repo.git', {
        platform: 'win32',
        env: { https_proxy: 'http://127.0.0.1:8888' },
        readWindowsProxy: readMockProxy,
      });
      expect(envConfigured.HTTPS_PROXY).toBeUndefined();
      expect(regReads).toBe(0);

      // Unconfigured HTTPS remote picks up Windows system proxy
      const sysEnv = await resolveRemoteNetworkEnv(driver, repoDir, 'https://github.com/org/repo.git', {
        platform: 'win32',
        env: { NO_PROXY: 'custom.internal' },
        readWindowsProxy: readMockProxy,
      });
      expect(sysEnv.HTTP_PROXY).toBe('http://127.0.0.1:7890');
      expect(sysEnv.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
      expect(sysEnv.NO_PROXY).toBe('custom.internal,localhost,127.0.0.1,::1,.corp.test');
      expect(regReads).toBe(1);

      // Explicit empty git config (`http.<url>.proxy ""`) suppresses system proxy injection
      execFileSync('git', ['config', '--local', 'http.https://direct.corp.proxy', ''], {
        cwd: repoDir,
        windowsHide: true,
      });
      const directEnv = await resolveRemoteNetworkEnv(driver, repoDir, 'https://direct.corp/team/repo.git', {
        platform: 'win32',
        env: {},
        readWindowsProxy: readMockProxy,
      });
      expect(directEnv.HTTPS_PROXY).toBeUndefined();
      expect(regReads).toBe(1);

      // Explicit global/local https.proxy also suppresses system proxy injection
      execFileSync('git', ['config', '--local', 'http.proxy', 'http://127.0.0.1:9999'], {
        cwd: repoDir,
        windowsHide: true,
      });
      const explicitGitProxyEnv = await resolveRemoteNetworkEnv(driver, repoDir, 'https://github.com/org/repo.git', {
        platform: 'win32',
        env: {},
        readWindowsProxy: readMockProxy,
      });
      expect(explicitGitProxyEnv.HTTPS_PROXY).toBeUndefined();
      expect(regReads).toBe(1);
    } finally {
      await driver.dispose();
    }
  });

  it('sanitizes credentials and internal review aliases while classifying remote errors', () => {
    const alias = 'review-11111111-2222-3333-4444-555555555555';
    const label = 'github.com/org/repo.git';

    const proxyErr = classifyRemoteError(
      {
        stderr: `fatal: unable to access 'https://tok:secret@github.com/org/repo.git/': Failed to connect to 127.0.0.1 port 7890 after 5 ms: Connection refused (${alias})`,
        timedOut: false,
        aborted: false,
        truncated: false,
      },
      { alias, label },
    );
    expect(proxyErr.status).toBe(502);
    expect(proxyErr.code).toBe('REMOTE_FAILED');
    expect(proxyErr.message).toContain('代理服务');
    expect(proxyErr.message).not.toContain('tok:secret');
    expect(proxyErr.message).not.toContain(alias);
    expect(proxyErr.message).toContain(label);

    const netErr = classifyRemoteError(
      {
        stderr: `fatal: unable to access 'https://github.com/org/repo.git/': Failed to connect to github.com port 443 after 21050 ms: Could not connect to server`,
        timedOut: false,
        aborted: false,
        truncated: false,
      },
      { alias, label },
    );
    expect(netErr.status).toBe(502);
    expect(netErr.message).toContain('无法连接远端仓库');
    expect(netErr.message).toContain('21050 ms');

    const authErr = classifyRemoteError(
      {
        stderr: `fatal: Authentication failed for 'https://user:pw123@github.com/org/repo.git/'`,
        timedOut: false,
        aborted: false,
        truncated: false,
      },
      { alias, label },
    );
    expect(authErr.code).toBe('REMOTE_AUTH_FAILED');
    expect(authErr.message).toContain('远端认证失败');
    expect(authErr.message).not.toContain('pw123');

    const timeoutErr = classifyRemoteError({
      stderr: '',
      timedOut: true,
      aborted: false,
      truncated: false,
    });
    expect(timeoutErr.status).toBe(504);
    expect(timeoutErr.code).toBe('REMOTE_TIMEOUT');
  });
});
