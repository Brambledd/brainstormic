import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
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
  readonly format: 'maildir';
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
  readonly deliveredSeqs: Set<number>;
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
    try { unlinkSync(tmp); } catch { /* best effort */ }
    throw new Error('无法发布信箱文件');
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
      const initial: InboxFilePayload = { format: 'maildir', turnId, agentId, agentName, items: [] };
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
    if (managed.hookSupported && managed.filePath) {
      try {
        // The manager alone publishes the manifest. Hooks own separate claim and receipt files.
        const dir = managed.filePath + '.mail';
        mkdirSync(dir, { recursive: true });
        const manifest: InboxFilePayload = {
          format: 'maildir', turnId, agentId: managed.agentId, agentName: managed.agentName, items: managed.items,
        };
        writeFileAtomic(managed.filePath, JSON.stringify(manifest));
      } catch {
        item.deliveryState = 'fallback_pending';
      }
    }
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
    readonly unknown: InboxItem[];
    readonly undelivered: InboxItem[];
    readonly deliveredItems: InboxItem[];
    readonly deliveredSeqs: number[];
  } {
    const managed = this.turns.get(turnId);
    if (!managed) return { unknown: [], undelivered: [], deliveredItems: [], deliveredSeqs: [] };

    // Arbitrate close vs Hook via exclusive creation. A claimed message with
    // no stdout receipt has an unknown outcome and must not be blindly replayed.
    const unknown: InboxItem[] = [];
    for (const item of managed.items) {
      if (!managed.hookSupported || item.status !== 'pending' || item.deliveryState === 'fallback_pending') continue;
      const path = join(managed.filePath + '.mail', item.id);
      try { writeFileSync(path + '.claim', '', {flag: 'wx'}); }
      catch {
        if (!existsSync(path + '.ack')) {
          item.deliveryState = 'delivery_unknown';
          unknown.push(item);
        }
      }
    }
    this.syncFromDisk(managed);
    const undelivered = managed.items.filter(it => it.status === 'pending' && it.deliveryState !== 'delivery_unknown');
    const deliveredItems = managed.items.filter((it) => it.status === 'delivered');
    const deliveredSeqs = [...managed.deliveredSeqs];

    this.turns.delete(turnId);
    this.cleanupFiles(managed);
    this.maybeStopPolling();

    return { unknown: unknown.filter(it => it.status !== 'delivered'), undelivered, deliveredItems, deliveredSeqs };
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
    if (!managed.hookSupported || !managed.filePath) return;
    const items: InboxItem[] = [];
    for (const item of managed.items) {
      if (item.status !== 'pending' || !existsSync(join(managed.filePath + '.mail', item.id + '.ack'))) continue;
      item.status = 'delivered';
      item.deliveryState = 'hook_emitted';
      item.deliveredAt = Date.now();
      if (typeof item.seq === 'number') managed.deliveredSeqs.add(item.seq);
      items.push({ ...item });
    }
    if (items.length) this.onDelivered?.({
      turnId: managed.turnId, agentId: managed.agentId, agentName: managed.agentName, items,
    });
  }

  private cleanupFiles(managed: ManagedTurnInbox): void {
    if (managed.filePath) {
      try {
        if (existsSync(managed.filePath)) unlinkSync(managed.filePath);
      } catch {
        // ignore
      }
    }
    if (managed.filePath && managed.items.length) {
      const dir = managed.filePath + '.mail';
      try {
        for (const name of readdirSync(dir)) {
          if (/^(?:[a-f0-9-]{36}\.(?:claim|ack)|stop-\d+)$/.test(name)) {
            try { unlinkSync(join(dir, name)); } catch { /* Hook may have just exited */ }
          }
        }
        rmdirSync(dir);
      } catch { /* no mailbox or still in use */ }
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
