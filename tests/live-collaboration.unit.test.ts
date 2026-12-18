import { expect, it } from 'vitest';
import { buildClaudeArgs } from '../src/adapters/claude.js';
import { buildCodexArgs } from '../src/adapters/codex.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import type { AdapterInvokeRequest } from '../src/core/types.js';

it('passes --settings to Claude and --dangerously-bypass-hook-trust to Codex only when inbox requests it', () => {
  const baseReq: AdapterInvokeRequest = {
    agent: DEFAULT_CONFIG.agents[0]!,
    prompt: 'hi',
    cwd: process.cwd(),
    permissionMode: 'read-only',
    allowEdit: false,
    timeoutMs: 30000,
    signal: new AbortController().signal,
  };

  expect(buildClaudeArgs(baseReq)).not.toContain('--settings');
  expect(
    buildClaudeArgs({
      ...baseReq,
      inbox: {
        inboxFile: '/tmp/a.json',
        dialect: 'claude',
        claudeSettingsPath: '/tmp/claude-hooks.json',
        env: { BRAINSTORMIC_INBOX_FILE: '/tmp/a.json', BRAINSTORMIC_HOOK_DIALECT: 'claude' },
      },
    }),
  ).toContain('/tmp/claude-hooks.json');

  expect(buildCodexArgs(baseReq)).not.toContain('--dangerously-bypass-hook-trust');
  expect(
    buildCodexArgs({
      ...baseReq,
      inbox: {
        inboxFile: '/tmp/b.json',
        dialect: 'codex',
        codexBypassHookTrust: true,
        env: { BRAINSTORMIC_INBOX_FILE: '/tmp/b.json', BRAINSTORMIC_HOOK_DIALECT: 'codex' },
      },
    }),
  ).toContain('--dangerously-bypass-hook-trust');
});
