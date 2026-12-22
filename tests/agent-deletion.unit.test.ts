import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import type { AgentAdapter } from '../src/core/types.js';
import { WorkspaceHub } from '../src/web/workspace-hub.js';

function setup(writable = false) {
  const root = mkdtempSync(join(tmpdir(), 'brainstormic-agent-deletion-'));
  const cwd = join(root, 'startup');
  mkdirSync(cwd);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const calls: string[] = [];
  const adapter: AgentAdapter = {
    kind: 'codex',
    async checkAvailable() { return { ok: true }; },
    async *invoke({ agent }) {
      calls.push(agent.id);
      await gate;
      yield { type: 'done', finalText: '完成' };
    },
  };
  const agents = DEFAULT_CONFIG.agents.slice(0, 2).map(a => ({ ...a, adapter: adapter.kind }));
  const hub = new WorkspaceHub({
    cwd, workspaceRegistryDir: join(root, 'registry'), isRemote: false,
    config: { ...DEFAULT_CONFIG, agents, workspaceConcurrency: 'serial',
      permissionMode: writable ? 'full' : 'read-only', allowEdit: writable },
    adapters: new Map([[adapter.kind, adapter]]),
  });
  async function close() {
    release();
    await hub.dispose();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
  return { root, hub, calls, release, close };
}

it('protects only the agent running in a background room of another workspace', async () => {
  const { root, hub, calls, release, close } = setup();
  try {
    const view = 'secondary';
    const path = join(root, 'second');
    mkdirSync(path);
    const { previewToken } = await hub.previewWorkspace(path, view, false);
    const { workspace } = await hub.registerWorkspace({ view, previewToken: previewToken!, requestId: 'add' });
    await hub.selectWorkspace({ view, workspaceId: workspace.id });
    const room = hub.resolveScope({ view }).runtime.createRoom(undefined, ['claude', 'codex']);
    const task = room.dispatchUserMessage('@codex 开始');
    await expect.poll(() => calls).toEqual(['codex']);
    expect(() => hub.deleteAgent('codex')).toThrow(/Codex/);
    expect(hub.deleteAgent('claude')).toBe(true);
    expect(hub.deleteAgent('claude')).toBe(false);
    expect(room.getRoomMemberIds()).toEqual(['codex']);
    expect(hub.startupRuntime.selected.getRoomMemberIds()).toEqual(['codex']);
    release();
    await task;
    expect(room.getMessages().at(-1)?.content).toBe('完成');
    expect(hub.deleteAgent('codex')).toBe(true);
  } finally {
    await close();
  }
});

it('cancels queued turns and skips stale serial targets even if the id is reused', async () => {
  const { hub, calls, release, close } = setup(true);
  try {
    const room = hub.startupRuntime.selected;
    const other = hub.startupRuntime.createRoom();
    const task = room.dispatchUserMessage('@all 开始');
    await expect.poll(() => calls).toEqual(['claude']);
    const queued = other.dispatchUserMessage('@codex 等待写锁');
    await expect.poll(() => other.waitingForWorkspace).toBe(true);
    expect(hub.deleteAgent('codex')).toBe(true);
    await queued;
    expect(other.waitingForWorkspace).toBe(false);
    room.getConfig().agents.push({ ...DEFAULT_CONFIG.agents[1]! });
    release();
    await task;
    expect(calls).toEqual(['claude']);
    await room.dispatchUserMessage('@codex 新任务');
    expect(calls).toEqual(['claude', 'codex']);
  } finally {
    await close();
  }
});

it('protects the commit reviewer even though it runs outside the discussion turns', async () => {
  const { hub, release, close } = setup();
  try {
    const room = hub.startupRuntime.createRoom();
    const task = hub.refineCommit(room, 'claude', 'patch');
    hub.startupRuntime.releaseIdle();
    expect(hub.startupRuntime.rooms.has(room.sessionId)).toBe(false);
    expect(() => hub.deleteAgent('claude')).toThrow(/Claude/);
    expect(hub.deleteAgent('codex')).toBe(true);
    release();
    expect(await task).toBe('完成');
    expect(hub.deleteAgent('claude')).toBe(true);
  } finally {
    await close();
  }
});
