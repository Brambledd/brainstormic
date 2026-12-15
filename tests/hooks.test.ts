import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgyAdapter } from '../src/adapters/agy.js';
import { createDefaultAdapters } from '../src/adapters/registry.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import {
  detectAgyHookReadiness,
  ensureAdapterHooks,
  ensureGitInfoExclude,
  resolveHookScriptPath,
} from '../src/core/hooks.js';
import { TurnInboxManager } from '../src/core/inbox.js';
import type { BrainstormConfig } from '../src/core/types.js';
import { startWebServer } from '../src/web/server.js';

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

describe('Hook installer, detection, and Git exclude hygiene', () => {
  it('installs AGY as a standalone global plugin without dirtying the workspace and wires TurnInboxManager', async () => {
    const workspace = makeTempDir('bs-agy-ws-');
    const agyConfigDir = makeTempDir('bs-agy-cfg-');
    const hookScript = resolveHookScriptPath();

    expect(detectAgyHookReadiness(workspace, { BRAINSTORMIC_AGY_CONFIG_DIR: agyConfigDir }).hookStatus).toBe(
      'not-configured',
    );

    const res = ensureAdapterHooks({
      adapter: 'agy',
      cwd: workspace,
      env: { BRAINSTORMIC_AGY_CONFIG_DIR: agyConfigDir },
      hookScriptPath: hookScript,
    });

    expect(res.ok).toBe(true);
    expect(res.mode).toBe('global-plugin');
    expect(existsSync(join(workspace, '.agents'))).toBe(false);

    const manifestPath = join(agyConfigDir, 'plugins', 'brainstormic-inbox', 'plugin.json');
    const hooksPath = join(agyConfigDir, 'plugins', 'brainstormic-inbox', 'hooks.json');
    expect(JSON.parse(readFileSync(manifestPath, 'utf-8'))).toEqual({ name: 'brainstormic-inbox' });

    const hooksJson = JSON.parse(readFileSync(hooksPath, 'utf-8')) as Record<string, any>;
    const entry = hooksJson['brainstormic-inbox'];
    expect(entry.PreToolUse[0].matcher).toBe('*');
    expect(entry.PreToolUse[0].hooks[0].command).toContain('inbox-hook.mjs');
    expect(entry.PreInvocation[0].command).toContain('inbox-hook.mjs');
    expect(entry.Stop[0].command).toContain('inbox-hook.mjs');

    const readiness = detectAgyHookReadiness(workspace, { BRAINSTORMIC_AGY_CONFIG_DIR: agyConfigDir });
    expect(readiness.hookStatus).toBe('configured');
    expect(readiness.hookSource).toBe('global-plugin');
    expect(readiness.hasBrainstormicHook).toBe(true);
    expect(readiness.hasPreToolUse).toBe(true);
    expect(readiness.hookUsable).toBe(true);

    const inbox = new TurnInboxManager(workspace, 'sess-agy');
    const opened = inbox.openTurn({
      turnId: 'turn-agy-1',
      agentId: 'agy',
      agentName: 'AGY',
      adapter: 'agy',
      agentEnv: { BRAINSTORMIC_AGY_CONFIG_DIR: agyConfigDir },
    });
    expect(opened?.dialect).toBe('agy');
    inbox.disposeAll();

    // Respects plugin disable flag in config.json
    writeFileSync(
      join(agyConfigDir, 'config.json'),
      JSON.stringify({ plugins: { 'brainstormic-inbox': { enabled: false } } }),
      'utf-8',
    );
    const disabledReadiness = detectAgyHookReadiness(workspace, { BRAINSTORMIC_AGY_CONFIG_DIR: agyConfigDir });
    expect(disabledReadiness.hookStatus).toBe('disabled');
    expect(disabledReadiness.hookUsable).toBe(false);

    // AgyAdapter.checkAvailable reports agyCapabilities cleanly even for missing binary
    const agyAdapter = new AgyAdapter();
    const health = await agyAdapter.checkAvailable(
      'nonexistent-agy-binary-xyz',
      { env: { BRAINSTORMIC_AGY_CONFIG_DIR: agyConfigDir } },
      workspace,
    );
    expect(health.ok).toBe(false);
    expect(health.agyCapabilities?.hookStatus).toBe('not-installed');
  });

  it('non-destructively merges Codex workspace hooks, refuses malformed JSON, and adds .git/info/exclude', () => {
    const repo = makeTempDir('bs-codex-repo-');
    const codexHome = makeTempDir('bs-codex-home-');
    const hookScript = resolveHookScriptPath();

    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    mkdirSync(join(repo, '.codex'), { recursive: true });
    const hooksPath = join(repo, '.codex', 'hooks.json');

    // Seed existing user-defined Codex hooks (including an outdated Brainstormic hook entry)
    writeFileSync(
      hooksPath,
      JSON.stringify(
        {
          hooks: {
            SessionStart: [{ hooks: [{ type: 'command', command: 'echo hello-user' }] }],
            PreToolUse: [
              { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-pretool' }] },
              { matcher: '', hooks: [{ type: 'command', command: 'node old/inbox-hook.mjs PreToolUse' }] },
            ],
            Stop: [{ hooks: [{ type: 'command', command: 'echo user-stop' }] }],
          },
        },
        null,
        2,
      ),
      'utf-8',
    );

    writeFileSync(
      join(codexHome, 'config.toml'),
      `[features]\nhooks = true\n\n[projects.'${repo}']\ntrust_level = "trusted"\n`,
      'utf-8',
    );

    const res = ensureAdapterHooks({
      adapter: 'codex',
      cwd: repo,
      env: { CODEX_HOME: codexHome },
      hookScriptPath: hookScript,
    });
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('workspace');
    expect(res.warning).toBeUndefined();
    expect(res.excludePath).toBe(join(repo, '.git', 'info', 'exclude'));

    const merged = JSON.parse(readFileSync(hooksPath, 'utf-8')) as Record<string, any>;
    expect(merged.hooks.SessionStart).toHaveLength(1);
    expect(merged.hooks.PreToolUse).toHaveLength(2);
    expect(merged.hooks.PreToolUse[0].hooks[0].command).toBe('echo user-pretool');
    expect(merged.hooks.PreToolUse[1].hooks[0].command).toContain(hookScript.replace(/\\/g, '/'));
    expect(merged.hooks.Stop).toHaveLength(2);
    expect(merged.hooks.Stop[0].hooks[0].command).toBe('echo user-stop');

    // Re-running is idempotent (no duplicate Brainstormic entries or duplicate exclude lines)
    ensureAdapterHooks({
      adapter: 'codex',
      cwd: repo,
      env: { CODEX_HOME: codexHome },
      hookScriptPath: hookScript,
    });
    const mergedAgain = JSON.parse(readFileSync(hooksPath, 'utf-8')) as Record<string, any>;
    expect(mergedAgain.hooks.PreToolUse).toHaveLength(2);
    expect(mergedAgain.hooks.Stop).toHaveLength(2);

    const excludeContent = readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf-8');
    expect(excludeContent.match(/\.codex\/hooks\.json/g)).toHaveLength(1);

    // Git working tree remains completely clean (not dirtying Git sidebar)
    const gitStatus = execFileSync('git', ['status', '--short'], { cwd: repo, encoding: 'utf-8' });
    expect(gitStatus.trim()).toBe('');

    // Refuses to overwrite malformed JSON
    const badRepo = makeTempDir('bs-codex-bad-');
    mkdirSync(join(badRepo, '.codex'), { recursive: true });
    writeFileSync(join(badRepo, '.codex', 'hooks.json'), '{not-valid-json', 'utf-8');
    const badRes = ensureAdapterHooks({
      adapter: 'codex',
      cwd: badRepo,
      env: { CODEX_HOME: codexHome },
      hookScriptPath: hookScript,
    });
    expect(badRes.ok).toBe(false);
    expect(badRes.error).toContain('不是合法 JSON');
    expect(readFileSync(join(badRepo, '.codex', 'hooks.json'), 'utf-8')).toBe('{not-valid-json');
  });

  it('supports .git worktree pointer files when updating info/exclude', () => {
    const parent = makeTempDir('bs-wt-');
    const commonGit = join(parent, 'main-git');
    const wtGit = join(commonGit, 'worktrees', 'wt1');
    const wtWorktree = join(parent, 'wt1');
    mkdirSync(join(commonGit, 'info'), { recursive: true });
    mkdirSync(wtGit, { recursive: true });
    mkdirSync(join(wtWorktree, '.codex'), { recursive: true });
    writeFileSync(join(wtGit, 'commondir'), '../..\n', 'utf-8');
    writeFileSync(join(wtWorktree, '.git'), `gitdir: ${wtGit}\n`, 'utf-8');

    const excluded = ensureGitInfoExclude(wtWorktree, join(wtWorktree, '.codex', 'hooks.json'));
    expect(excluded.excluded).toBe(true);
    expect(resolve(excluded.excludePath!)).toBe(resolve(join(commonGit, 'info', 'exclude')));
    expect(readFileSync(excluded.excludePath!, 'utf-8')).toContain('.codex/hooks.json');
  });

  it('wires POST /api/agents (installHooks) and POST /api/hooks/install and blocks remote hook writes', async () => {
    const workspace = makeTempDir('bs-web-hooks-');
    const codexHome = makeTempDir('bs-web-codex-');
    const agyConfigDir = makeTempDir('bs-web-agy-');
    execFileSync('git', ['init'], { cwd: workspace, stdio: 'ignore' });

    writeFileSync(
      join(codexHome, 'config.toml'),
      `[features]\nhooks = true\n\n[projects.'${workspace}']\ntrust_level = "trusted"\n`,
      'utf-8',
    );

    const adapters = createDefaultAdapters();
    // Avoid spawning real binaries during /api/doctor
    const mockCodex = adapters.get('codex')!;
    const origCodexCheck = mockCodex.checkAvailable.bind(mockCodex);
    const fakeAdapters = new Map(adapters);
    fakeAdapters.set('codex', {
      ...mockCodex,
      async checkAvailable(_cmd, agent, cwd) {
        return origCodexCheck('codex', { ...agent, env: { CODEX_HOME: codexHome } }, cwd);
      },
    });
    const mockAgy = adapters.get('agy')!;
    fakeAdapters.set('agy', {
      ...mockAgy,
      async checkAvailable(_cmd, agent, cwd) {
        return mockAgy.checkAvailable('agy', { ...agent, env: { BRAINSTORMIC_AGY_CONFIG_DIR: agyConfigDir } }, cwd);
      },
    });

    const cfg: BrainstormConfig = {
      ...DEFAULT_CONFIG,
      agents: [
        {
          ...DEFAULT_CONFIG.agents[1]!,
          id: 'codex-1',
          enabled: true,
          env: { CODEX_HOME: codexHome },
        },
        {
          ...DEFAULT_CONFIG.agents[3]!,
          id: 'agy-1',
          enabled: true,
          env: { BRAINSTORMIC_AGY_CONFIG_DIR: agyConfigDir },
        },
      ],
    };

    const server = await startWebServer({
      config: cfg,
      cwd: workspace,
      host: '127.0.0.1',
      port: 0,
      adapters: fakeAdapters,
    });

    try {
      // 1. Install for existing agent via POST /api/hooks/install
      const installRes = await fetch(`${server.url}/api/hooks/install`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'codex-1' }),
      });
      expect(installRes.status).toBe(200);
      const installData = (await installRes.json()) as any;
      expect(installData.ok).toBe(true);
      expect(installData.result.mode).toBe('workspace');
      expect(existsSync(join(workspace, '.codex', 'hooks.json'))).toBe(true);

      // 2. Create AGY agent with installHooks: true (and custom env via server's default agyConfigDir override)
      const prevAgyEnv = process.env.BRAINSTORMIC_AGY_CONFIG_DIR;
      process.env.BRAINSTORMIC_AGY_CONFIG_DIR = agyConfigDir;
      try {
        const createRes = await fetch(`${server.url}/api/agents`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'AGY-2',
            adapter: 'agy',
            installHooks: true,
          }),
        });
        expect(createRes.status).toBe(201);
        const created = (await createRes.json()) as any;
        expect(created.hookInstall?.ok).toBe(true);
        expect(created.hookInstall?.mode).toBe('global-plugin');
        expect(existsSync(join(agyConfigDir, 'plugins', 'brainstormic-inbox', 'hooks.json'))).toBe(true);

        // PATCH /api/agents/:id can also sync hooks on demand
        const patchRes = await fetch(`${server.url}/api/agents/${encodeURIComponent(created.agent.id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: 'Updated role', installHooks: true }),
        });
        expect(patchRes.status).toBe(200);
        const patched = (await patchRes.json()) as any;
        expect(patched.agent.role).toBe('Updated role');
        expect(patched.hookInstall?.ok).toBe(true);
      } finally {
        if (prevAgyEnv === undefined) delete process.env.BRAINSTORMIC_AGY_CONFIG_DIR;
        else process.env.BRAINSTORMIC_AGY_CONFIG_DIR = prevAgyEnv;
      }
    } finally {
      await server.close();
    }

    // 3. Remote non-loopback server refuses hook installation
    const remote = await startWebServer({
      config: cfg,
      cwd: workspace,
      host: '0.0.0.0',
      port: 0,
      adapters: fakeAdapters,
    });
    try {
      const loginCode = remote.issueLoginCode!();
      const loginRes = await fetch(`http://127.0.0.1:${remote.port}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: loginCode }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
      const blocked = await fetch(`http://127.0.0.1:${remote.port}/api/hooks/install`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ adapter: 'codex' }),
      });
      expect(blocked.status).toBe(403);
    } finally {
      await remote.close();
    }
  });
});
