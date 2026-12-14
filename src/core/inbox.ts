import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectCodexHookReadiness } from '../adapters/codex-capabilities.js';
import type {
  AdapterInboxConfig,
  AdapterKind,
  CodexHookStatus,
  InboxItem,
  InboxPriority,
} from './types.js';

interface InboxFilePayload {
  readonly turnId: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly items: InboxItem[];
  readonly stopCount?: number;
}

interface ManagedTurnInbox {
  readonly turnId: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly adapter: AdapterKind;
  readonly filePath: string;
  readonly claudeSettingsPath?: string;
  readonly hookSupported: boolean;
  readonly hookStatus?: CodexHookStatus;
  readonly knownDeliveredIds: Set<string>;
  readonly deliveredSeqs: Set<number>;
  stopCount?: number;
  items: InboxItem[];
}

export interface TurnInboxCounts {
  readonly pending: number;
  readonly delivered: number;
  readonly hookSupported: boolean;
  readonly hookStatus?: CodexHookStatus;
}

const MAX_INBOX_ITEMS_PER_TURN = 8;

function resolveHookScriptPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '..', '..', 'scripts', 'inbox-hook.mjs'),
    resolve(here, '..', '..', '..', 'scripts', 'inbox-hook.mjs'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return candidates[0]!;
}

function buildClaudeHookSettingsJson(hookScriptPath: string): string {
  const quoted = hookScriptPath.replace(/\\/g, '/').replace(/"/g, '\\"');
  const makeEntry = (eventName: string) => ({
    matcher: '',
    hooks: [
      {
        type: 'command',
        command: `node "${quoted}" ${eventName}`,
        timeout: 5,
      },
    ],
  });
  return JSON.stringify(
    {
      hooks: {
        PreToolUse: [makeEntry('PreToolUse')],
        PostToolUse: [makeEntry('PostToolUse')],
        Stop: [
          {
            hooks: [
              {
                type: 'command',
                command: `node "${quoted}" Stop`,
                timeout: 5,
              },
            ],
          },
        ],
      },
    },
    null,
    2,
  );
}

function writeFileAtomic(filePath: string, content: string): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, 'utf-8');
  try {
    renameSync(tmp, filePath);
  } catch {
    writeFileSync(filePath, content, 'utf-8');
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
  }
}

export class TurnInboxManager {
  private readonly runtimeDir: string;
  private readonly hookScriptPath: string;
  private readonly turns = new Map<string, ManagedTurnInbox>();
  private pollTimer: NodeJS.Timeout | null = null;
  private readonly onDelivered?: (info: {
    readonly turnId: string;
    readonly agentId: string;
    readonly agentName: string;
    readonly items: readonly InboxItem[];
  }) => void;

  constructor(
    private readonly cwd: string,
    private readonly sessionId: string,
    onDelivered?: (info: {
      readonly turnId: string;
      readonly agentId: string;
      readonly agentName: string;
      readonly items: readonly InboxItem[];
    }) => void,
  ) {
    this.runtimeDir = resolve(cwd, '.brainstormic', 'runtime');
    this.hookScriptPath = resolveHookScriptPath();
    this.onDelivered = onDelivered;
  }

  openTurn(params: {
    readonly turnId: string;
    readonly agentId: string;
    readonly agentName: string;
    readonly adapter: AdapterKind;
    readonly agentEnv?: Record<string, string>;
    readonly verifiedHookRuntime?: boolean;
  }): AdapterInboxConfig | undefined {
    const { turnId, agentId, agentName, adapter, agentEnv, verifiedHookRuntime } = params;
    const inboxDir = join(this.runtimeDir, 'inboxes', this.sessionId);
    let filePath = join(inboxDir, `${turnId}.json`);
    let claudeSettingsPath: string | undefined;
    let codexBypassHookTrust = false;
    let hookSupported = false;
    let hookStatus: CodexHookStatus | undefined;

    const dialect = adapter === 'claude' || adapter === 'agy' || adapter === 'codex' ? adapter : undefined;

    try {
      mkdirSync(inboxDir, { recursive: true });
      const initial: InboxFilePayload = { turnId, agentId, agentName, items: [] };
      writeFileSync(filePath, JSON.stringify(initial, null, 2), 'utf-8');

      if (adapter === 'claude' && existsSync(this.hookScriptPath)) {
        claudeSettingsPath = join(this.runtimeDir, `claude-hooks-${turnId}.json`);
        writeFileSync(claudeSettingsPath, buildClaudeHookSettingsJson(this.hookScriptPath), 'utf-8');
        hookSupported = true;
      } else if (adapter === 'agy') {
        hookSupported = existsSync(join(this.cwd, '.agents', 'hooks.json'));
      } else if (adapter === 'codex') {
        const mergedEnv = agentEnv ? { ...process.env, ...agentEnv } : process.env;
        const readiness = detectCodexHookReadiness(this.cwd, mergedEnv, verifiedHookRuntime);
        hookStatus = readiness.hookStatus;
        if (readiness.hookUsable) {
          codexBypassHookTrust = true;
          hookSupported = true;
        }
      }
    } catch {
      // Non-fatal in read-only workspaces; fall back to in-memory post-turn inbox relay
      filePath = '';
    }

    const managed: ManagedTurnInbox = {
      turnId,
      agentId,
      agentName,
      adapter,
      filePath,
      claudeSettingsPath,
      hookSupported,
      ...(hookStatus ? { hookStatus } : {}),
      knownDeliveredIds: new Set(),
      deliveredSeqs: new Set(),
      items: [],
    };
    this.turns.set(turnId, managed);

    if (!filePath || !dialect || !hookSupported) {
      return undefined;
    }

    return {
      inboxFile: filePath,
      dialect,
      ...(claudeSettingsPath ? { claudeSettingsPath } : {}),
      ...(codexBypassHookTrust ? { codexBypassHookTrust: true } : {}),
      env: {
        BRAINSTORMIC_INBOX_FILE: filePath,
        BRAINSTORMIC_HOOK_DIALECT: dialect,
        BRAINSTORMIC_AGENT_ID: agentId,
        BRAINSTORMIC_TURN_ID: turnId,
      },
    };
  }

  canEnqueue(turnId: string): boolean {
    const box = this.turns.get(turnId);
    return !!box && box.items.length < MAX_INBOX_ITEMS_PER_TURN;
  }

  enqueue(
    turnId: string,
    msg: {
      readonly seq?: number;
      readonly fromId: string;
      readonly fromName: string;
      readonly content: string;
      readonly priority?: InboxPriority;
    },
  ):
    | {
        readonly ok: true;
        readonly item: InboxItem;
        readonly hookSupported: boolean;
        readonly hookStatus?: CodexHookStatus;
      }
    | { readonly ok: false; readonly reason: string } {
    const managed = this.turns.get(turnId);
    if (!managed) {
      return { ok: false, reason: '目标回合已结束，无法投递信箱。' };
    }

    // Re-sync from disk first so we don't clobber any delivery status just written by the hook script
    this.syncFromDisk(managed);

    if (managed.items.length >= MAX_INBOX_ITEMS_PER_TURN) {
      return { ok: false, reason: `该回合步间信箱已达上限（${MAX_INBOX_ITEMS_PER_TURN} 条），请等待本轮结束或手动中止。` };
    }

    const item: InboxItem = {
      id: randomUUID(),
      ...(msg.seq !== undefined ? { seq: msg.seq } : {}),
      fromId: msg.fromId,
      fromName: msg.fromName,
      content: msg.content.trim(),
      priority: msg.priority ?? 'normal',
      createdAt: Date.now(),
      status: 'pending',
      deliveryState: managed.hookSupported ? 'queued' : 'fallback_pending',
    };

    managed.items.push(item);
    this.flushToDisk(managed);
    if (managed.hookSupported) {
      this.ensurePolling();
    }
    return {
      ok: true,
      item,
      hookSupported: managed.hookSupported,
      ...(managed.hookStatus ? { hookStatus: managed.hookStatus } : {}),
    };
  }

  getTurnHookInfo(turnId: string): { readonly hookSupported: boolean; readonly hookStatus?: CodexHookStatus } {
    const managed = this.turns.get(turnId);
    if (!managed) return { hookSupported: false };
    return {
      hookSupported: managed.hookSupported,
      ...(managed.hookStatus ? { hookStatus: managed.hookStatus } : {}),
    };
  }

  getCounts(turnId: string): TurnInboxCounts {
    const managed = this.turns.get(turnId);
    if (!managed) return { pending: 0, delivered: 0, hookSupported: false };
    // Empty or completed inboxes cannot acquire new receipts between enqueues.
    if (managed.hookSupported && managed.items.some(item => item.status === 'pending')) {
      this.syncFromDisk(managed);
    }
    let pending = 0;
    let delivered = 0;
    for (const it of managed.items) {
      if (it.status === 'delivered') delivered += 1;
      else pending += 1;
    }
    return {
      pending,
      delivered,
      hookSupported: managed.hookSupported,
      ...(managed.hookStatus ? { hookStatus: managed.hookStatus } : {}),
    };
  }

  /**
   * Close a turn's inbox, returning any still-undelivered items (for post-turn auto-relay)
   * and the items/seqs that WERE already emitted mid-turn via Hook.
   */
  closeTurn(turnId: string): {
    readonly undelivered: InboxItem[];
    readonly deliveredItems: InboxItem[];
    readonly deliveredSeqs: number[];
  } {
    const managed = this.turns.get(turnId);
    if (!managed) return { undelivered: [], deliveredItems: [], deliveredSeqs: [] };

    this.syncFromDisk(managed);
    const undelivered = managed.items.filter((it) => it.status === 'pending');
    const deliveredItems = managed.items.filter((it) => it.status === 'delivered');
    const deliveredSeqs = [...managed.deliveredSeqs];

    this.turns.delete(turnId);
    this.cleanupFiles(managed);
    this.maybeStopPolling();

    return { undelivered, deliveredItems, deliveredSeqs };
  }

  disposeAll(): void {
    for (const managed of this.turns.values()) {
      this.cleanupFiles(managed);
    }
    this.turns.clear();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private syncFromDisk(managed: ManagedTurnInbox): void {
    if (!managed.filePath || !existsSync(managed.filePath)) return;
    try {
      const raw = readFileSync(managed.filePath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<InboxFilePayload>;
      if (!Array.isArray(parsed.items)) return;
      if (typeof parsed.stopCount === 'number') {
        managed.stopCount = Math.max(managed.stopCount ?? 0, parsed.stopCount);
      }

      const diskById = new Map<string, InboxItem>();
      for (const it of parsed.items) {
        if (it && typeof it.id === 'string') diskById.set(it.id, it);
      }

      const newlyDelivered: InboxItem[] = [];
      for (const item of managed.items) {
        const diskItem = diskById.get(item.id);
        if (diskItem?.status === 'delivered' && item.status !== 'delivered') {
          item.status = 'delivered';
          item.deliveryState = diskItem.deliveryState ?? 'hook_emitted';
          item.deliveredAt = diskItem.deliveredAt ?? Date.now();
          if (!managed.knownDeliveredIds.has(item.id)) {
            managed.knownDeliveredIds.add(item.id);
            if (typeof item.seq === 'number') managed.deliveredSeqs.add(item.seq);
            newlyDelivered.push({ ...item });
          }
        }
      }

      if (newlyDelivered.length > 0) {
        this.onDelivered?.({
          turnId: managed.turnId,
          agentId: managed.agentId,
          agentName: managed.agentName,
          items: newlyDelivered,
        });
      }
    } catch {
      // Transient partial write by hook script; next poll will read cleanly
    }
  }

  private flushToDisk(managed: ManagedTurnInbox): void {
    if (!managed.filePath) return;
    try {
      const payload: InboxFilePayload = {
        turnId: managed.turnId,
        agentId: managed.agentId,
        agentName: managed.agentName,
        items: managed.items,
        ...(typeof managed.stopCount === 'number' ? { stopCount: managed.stopCount } : {}),
      };
      writeFileAtomic(managed.filePath, JSON.stringify(payload, null, 2));
    } catch {
      // ignore write failure in restricted envs
    }
  }

  private cleanupFiles(managed: ManagedTurnInbox): void {
    if (managed.filePath) {
      try {
        if (existsSync(managed.filePath)) unlinkSync(managed.filePath);
      } catch {
        // ignore
      }
    }
    if (managed.claudeSettingsPath) {
      try {
        if (existsSync(managed.claudeSettingsPath)) unlinkSync(managed.claudeSettingsPath);
      } catch {
        // ignore
      }
    }
  }

  private ensurePolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      let hasAnyPending = false;
      for (const managed of this.turns.values()) {
        if (!managed.hookSupported) continue;
        this.syncFromDisk(managed);
        if (managed.items.some((it) => it.status === 'pending')) {
          hasAnyPending = true;
        }
      }
      if (!hasAnyPending) {
        this.maybeStopPolling();
      }
    }, 220);
    this.pollTimer.unref();
  }

  private maybeStopPolling(): void {
    if (!this.pollTimer) return;
    for (const managed of this.turns.values()) {
      if (managed.hookSupported && managed.items.some((it) => it.status === 'pending')) {
        return;
      }
    }
    clearInterval(this.pollTimer);
    this.pollTimer = null;
  }
}
