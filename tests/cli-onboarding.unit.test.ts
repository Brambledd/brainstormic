import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearCliProbeCache,
  discoverLocalCliCandidates,
  getCliGuidance,
  locateCommandInPath,
  locateCommandPath,
  normalizeCliCommand,
  parseWindowsCmdShim,
  probeCliVersion,
  probeCliVersionAsync,
  resolveSpawnPlan,
  validateCliCommandInput,
} from '../src/adapters/index.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { SessionStore } from '../src/core/store.js';
import { startWebServer, type WebServerHandle } from '../src/web/server.js';

const tempDirs: string[] = [];
const servers: WebServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeExecutableFile(filePath: string, content: string): void {
  writeFileSync(filePath, content, 'utf-8');
  if (process.platform !== 'win32') {
    chmodSync(filePath, 0o755);
  }
}

afterEach(async () => {
  clearCliProbeCache();
  while (servers.length > 0) {
    await servers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('CLI command normalization, validation & safe resolution', () => {
  it('strips matching outer quotes and validates explicit paths, shortcuts, and directories', () => {
    const dir = makeTempDir('bs-cli-norm-');
    const bin = join(dir, process.platform === 'win32' ? 'tool.cmd' : 'tool');
    const lnk = join(dir, 'tool.lnk');
    makeExecutableFile(bin, '@echo off\r\necho 1.0.0\r\n');
    writeFileSync(lnk, 'shortcut', 'utf-8');

    expect(normalizeCliCommand(`  "${bin}"  `)).toBe(bin);
    expect(normalizeCliCommand(`'${bin}'`)).toBe(bin);
    expect(normalizeCliCommand('  codex  ')).toBe('codex');

    expect(validateCliCommandInput('')).toMatchObject({ ok: false, code: 'EMPTY' });
    expect(validateCliCommandInput(`"${lnk}"`)).toMatchObject({ ok: false, code: 'SHORTCUT' });
    expect(validateCliCommandInput(dir)).toMatchObject({ ok: false, code: 'IS_DIRECTORY' });
    expect(validateCliCommandInput(join(dir, 'missing-bin.exe'))).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(validateCliCommandInput(`"${bin}"`)).toEqual({
      ok: true,
      normalized: bin,
      isExplicitPath: true,
    });
  });

  it('does not hijack bare command lookup from current working directory when CWD is not in PATH', () => {
    const cwdDir = makeTempDir('bs-cli-cwd-');
    const decoyName = process.platform === 'win32' ? 'bs-cwd-decoy.cmd' : 'bs-cwd-decoy';
    makeExecutableFile(join(cwdDir, decoyName), '@echo off\r\necho hijacked\r\n');

    const prevCwd = process.cwd();
    try {
      process.chdir(cwdDir);
      const hits = locateCommandInPath('bs-cwd-decoy', {
        env: { PATH: '' },
        platform: process.platform,
      });
      expect(hits).toEqual([]);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it('unwraps standard npm/pnpm .cmd shims but preserves custom wrapper scripts', () => {
    const dir = makeTempDir('bs-cli-shim-');
    const targetJs = join(dir, 'real-cli.mjs');
    writeFileSync(targetJs, 'console.log("my-cli 2.3.4");\n', 'utf-8');

    const standardCmd = join(dir, 'standard.cmd');
    writeFileSync(
      standardCmd,
      [
        '@SETLOCAL',
        '@IF EXIST "%~dp0\\node.exe" (',
        '  "%~dp0\\node.exe" "%~dp0\\real-cli.mjs" %*',
        ') ELSE (',
        '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
        '  node "%~dp0\\real-cli.mjs" %*',
        ')',
      ].join('\r\n'),
      'utf-8',
    );
    expect(parseWindowsCmdShim(standardCmd)).toBe(targetJs);

    const customEnvCmd = join(dir, 'custom-env.cmd');
    writeFileSync(
      customEnvCmd,
      ['@echo off', 'set CORP_ENDPOINT=https://internal.example', 'node "%~dp0\\real-cli.mjs" %*'].join('\r\n'),
      'utf-8',
    );
    expect(parseWindowsCmdShim(customEnvCmd)).toBeNull();

    const customArgsCmd = join(dir, 'custom-args.cmd');
    writeFileSync(
      customArgsCmd,
      ['@echo off', 'node "%~dp0\\real-cli.mjs" --profile prod %*'].join('\r\n'),
      'utf-8',
    );
    expect(parseWindowsCmdShim(customArgsCmd)).toBeNull();
  });

  it('probes quoted absolute CLI paths and refreshes cache immediately when cleared', async () => {
    const dir = makeTempDir('bs-cli-probe-');
    const jsPath = join(dir, 'demo-cli.mjs');
    writeFileSync(jsPath, 'console.log("demo-cli 9.8.7");\n', 'utf-8');

    const cliPath = join(dir, process.platform === 'win32' ? 'demo-cli.cmd' : 'demo-cli');
    if (process.platform === 'win32') {
      writeFileSync(cliPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf-8');
    } else {
      makeExecutableFile(cliPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`);
    }

    const quoted = `"${cliPath}"`;
    expect(locateCommandPath(quoted)).toBe(cliPath);
    const asyncHealth = await probeCliVersionAsync(quoted);
    expect(asyncHealth.ok).toBe(true);
    expect(asyncHealth.path).toBe(cliPath);
    expect(asyncHealth.version).toContain('demo-cli 9.8.7');

    const syncHealth = probeCliVersion(quoted);
    expect(syncHealth.ok).toBe(true);
    expect(syncHealth.path).toBe(cliPath);

    // Update output and verify fresh probe bypasses cached version immediately
    writeFileSync(jsPath, 'console.log("demo-cli 9.9.0");\n', 'utf-8');
    const cachedHealth = await probeCliVersionAsync(quoted);
    expect(cachedHealth.version).toContain('9.8.7');
    const freshHealth = await probeCliVersionAsync(quoted, { fresh: true });
    expect(freshHealth.ok).toBe(true);
    expect(freshHealth.version).toContain('9.9.0');

    // Verify resolveSpawnPlan accepts quoted path identically
    const plan = resolveSpawnPlan(quoted, ['--version']);
    expect(plan.shell).toBe(false);
  });
});

describe('Local CLI candidate discovery (non-executing)', () => {
  it('discovers Windows non-PATH candidates without executing them and deduplicates PATH hits', () => {
    const root = makeTempDir('bs-cli-discover-win-');
    const appData = join(root, 'AppData', 'Roaming');
    const npmDir = join(appData, 'npm');
    const userProfile = join(root, 'User');
    const localBin = join(userProfile, '.local', 'bin');
    const markerFile = join(root, 'should-not-exist.txt');
    mkdirSync(npmDir, { recursive: true });
    mkdirSync(localBin, { recursive: true });

    const npmCmd = join(npmDir, 'codex.cmd');
    const localExe = join(localBin, 'codex.exe');
    // Put a side-effect payload inside to prove discovery never executes candidates
    writeFileSync(npmCmd, `@echo off\r\necho ran > "${markerFile}"\r\n`, 'utf-8');
    writeFileSync(localExe, 'not-a-real-pe-binary', 'utf-8');

    const candidates = discoverLocalCliCandidates('codex', {
      platform: 'win32',
      homeDir: userProfile,
      environment: { kind: 'local' },
      env: {
        PATH: npmDir,
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        APPDATA: appData,
        USERPROFILE: userProfile,
      },
    });

    expect(existsSync(markerFile)).toBe(false);
    expect(candidates).toHaveLength(2);
    expect(candidates[0]).toMatchObject({ path: npmCmd, source: 'path', sourceLabel: '当前 PATH' });
    expect(candidates[1]).toMatchObject({ path: localExe, source: 'common-dir' });
    expect(candidates[1]!.sourceLabel).toContain('.local/bin');

    const guidance = getCliGuidance('codex', 'codex', 'win32');
    expect(guidance.findPathCommand).toBe('where.exe codex');
    expect(guidance.installHint).toContain('@openai/codex');
  });

  it('discovers POSIX common directory candidates', () => {
    if (process.platform === 'win32') return;
    const root = makeTempDir('bs-cli-discover-posix-');
    const localBin = join(root, '.local', 'bin');
    mkdirSync(localBin, { recursive: true });
    const bin = join(localBin, 'claude');
    makeExecutableFile(bin, '#!/bin/sh\necho 1.0\n');

    const candidates = discoverLocalCliCandidates('claude', {
      platform: 'linux',
      homeDir: root,
      env: { PATH: '' },
    });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ path: bin, source: 'common-dir' });
  });
});

describe('Web API local CLI onboarding & security boundaries', () => {
  it('supports pick-cli, discover-cli, quoted test/save, and rejects .lnk shortcuts', async () => {
    const dir = makeTempDir('bs-cli-web-');
    const jsPath = join(dir, 'custom-tool.mjs');
    writeFileSync(jsPath, 'console.log("custom-tool 1.2.3");\n', 'utf-8');
    const binPath = join(dir, process.platform === 'win32' ? 'custom-tool.cmd' : 'custom-tool');
    const lnkPath = join(dir, 'bad-shortcut.lnk');
    if (process.platform === 'win32') {
      writeFileSync(binPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf-8');
    } else {
      makeExecutableFile(binPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`);
    }
    writeFileSync(lnkPath, 'shortcut', 'utf-8');

    let pickCount = 0;
    const handle = await startWebServer({
      config: { ...DEFAULT_CONFIG, agents: DEFAULT_CONFIG.agents.map((a) => ({ ...a })) },
      cwd: dir,
      configPath: join(dir, 'brainstormic.config.json'),
      port: 0,
      store: new SessionStore(dir),
      workspaceRegistryDir: join(dir, 'ws-reg'),
      pickCliFile: async () => {
        pickCount += 1;
        if (pickCount === 1) return null;
        if (pickCount === 2) return lnkPath;
        if (pickCount === 3) throw new Error('no gui');
        return binPath;
      },
    });
    servers.push(handle);

    const stateRes = await fetch(`${handle.url}/api/state`);
    const snapshot = (await stateRes.json()) as {
      workspaceId: string;
      sessionId: string;
      epoch: number;
      capabilities?: { localCliTools?: boolean };
    };
    expect(snapshot.capabilities?.localCliTools).toBe(true);

    // Bind a view via SSE-less /api/workspaces/select or direct SSE? Use /api/events for view binding.
    const ac = new AbortController();
    const sseRes = await fetch(`${handle.url}/api/events?compact=1&view=cli-view`, { signal: ac.signal });
    const reader = sseRes.body!.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    const dataLine = firstChunk.split('\n').find((l) => l.startsWith('data: '))!;
    const firstEvent = JSON.parse(dataLine.slice(6)) as {
      state: { workspaceId: string; sessionId: string; epoch: number };
    };
    const headers = {
      'Content-Type': 'application/json',
      'X-Brainstorm-View': 'cli-view',
      'X-Brainstorm-Workspace': firstEvent.state.workspaceId,
      'X-Brainstorm-Session': firstEvent.state.sessionId,
      'X-Brainstorm-Epoch': String(firstEvent.state.epoch),
    };

    try {
      // 1. /api/providers returns localToolsAvailable & guidance
      const provRes = await fetch(`${handle.url}/api/providers?fresh=1`, { headers });
      expect(provRes.status).toBe(200);
      const provData = (await provRes.json()) as {
        localToolsAvailable: boolean;
        providers: Array<{ category: string; guidance?: { findPathCommand: string }; candidates?: unknown[] }>;
      };
      expect(provData.localToolsAvailable).toBe(true);
      const cliTemplates = provData.providers.filter((p) => p.category === 'cli');
      expect(cliTemplates.every((p) => Boolean(p.guidance?.findPathCommand) && Array.isArray(p.candidates))).toBe(true);

      // 2. /api/agents/pick-cli: cancel, .lnk rejection, 503 unavailable, success
      const cancelled = await (await fetch(`${handle.url}/api/agents/pick-cli`, { method: 'POST', headers, body: '{}' })).json();
      expect(cancelled).toEqual({ cancelled: true });

      const lnkRes = await fetch(`${handle.url}/api/agents/pick-cli`, { method: 'POST', headers, body: '{}' });
      expect(lnkRes.status).toBe(400);
      expect((await lnkRes.json()) as { code: string }).toMatchObject({ code: 'SHORTCUT' });

      const unavailableRes = await fetch(`${handle.url}/api/agents/pick-cli`, { method: 'POST', headers, body: '{}' });
      expect(unavailableRes.status).toBe(503);

      const okPick = await fetch(`${handle.url}/api/agents/pick-cli`, { method: 'POST', headers, body: '{}' });
      expect(okPick.status).toBe(200);
      expect(await okPick.json()).toEqual({ ok: true, path: binPath });

      // 3. /api/agents/test with quoted path succeeds and returns normalizedCommand & guidance
      const testRes = await fetch(`${handle.url}/api/agents/test`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ adapter: 'custom-cli', command: `"${binPath}"`, fresh: true }),
      });
      expect(testRes.status).toBe(200);
      const testData = (await testRes.json()) as {
        health: { ok: boolean; version?: string; path?: string };
        normalizedCommand: string;
        guidance?: { findPathCommand: string };
      };
      expect(testData.health.ok).toBe(true);
      expect(testData.health.path).toBe(binPath);
      expect(testData.health.version).toContain('custom-tool 1.2.3');
      expect(testData.normalizedCommand).toBe(binPath);
      expect(testData.guidance?.findPathCommand).toBeTruthy();

      // 4. /api/agents creation strips quotes and rejects .lnk
      const badCreate = await fetch(`${handle.url}/api/agents`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Bad', adapter: 'custom-cli', command: `"${lnkPath}"` }),
      });
      expect(badCreate.status).toBe(400);

      const goodCreate = await fetch(`${handle.url}/api/agents`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'MyTool', adapter: 'custom-cli', command: `"${binPath}"` }),
      });
      expect(goodCreate.status).toBe(201);
      const created = (await goodCreate.json()) as { agent: { command?: string } };
      expect(created.agent.command).toBe(binPath);
    } finally {
      ac.abort();
      await reader.cancel().catch(() => {});
    }
  });

  it('blocks pick-cli, host discovery, and arbitrary CLI command probing in remote listening mode', async () => {
    const dir = makeTempDir('bs-cli-remote-');
    const remote = await startWebServer({
      config: { ...DEFAULT_CONFIG, agents: DEFAULT_CONFIG.agents.map((a) => ({ ...a })) },
      cwd: dir,
      configPath: join(dir, 'brainstormic.config.json'),
      host: '0.0.0.0',
      port: 0,
      store: new SessionStore(dir),
      workspaceRegistryDir: join(dir, 'ws-reg'),
      pickCliFile: async () => '/should/never/run',
    });
    servers.push(remote);

    const code = remote.issueLoginCode!();
    const loginRes = await fetch(`http://127.0.0.1:${remote.port}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
    const headers = { 'Content-Type': 'application/json', Cookie: cookie };

    const pickBlocked = await fetch(`http://127.0.0.1:${remote.port}/api/agents/pick-cli`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(pickBlocked.status).toBe(403);

    const discoverRes = await fetch(`http://127.0.0.1:${remote.port}/api/agents/discover-cli`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ adapter: 'codex', command: 'codex' }),
    });
    expect(discoverRes.status).toBe(200);
    const discoverData = (await discoverRes.json()) as { localToolsAvailable: boolean; candidates: unknown[] };
    expect(discoverData.localToolsAvailable).toBe(false);
    expect(discoverData.candidates).toEqual([]);

    const arbitraryTestBlocked = await fetch(`http://127.0.0.1:${remote.port}/api/agents/test`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ adapter: 'custom-cli', command: 'cmd.exe' }),
    });
    expect(arbitraryTestBlocked.status).toBe(403);

    const overrideCommandBlocked = await fetch(`http://127.0.0.1:${remote.port}/api/agents/test`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ adapter: 'codex', command: 'C:\\Windows\\System32\\whoami.exe' }),
    });
    expect(overrideCommandBlocked.status).toBe(403);
  });
});
