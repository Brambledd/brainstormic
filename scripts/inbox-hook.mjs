#!/usr/bin/env node
import { join } from 'node:path';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';

const inboxFile = process.env.STORMIC_INBOX_FILE || process.env.BRAINSTORMIC_INBOX_FILE;
const dialect = (process.env.STORMIC_HOOK_DIALECT || process.env.BRAINSTORMIC_HOOK_DIALECT || '').trim().toLowerCase();

function readStdinSync(timeoutMs = 150) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    let buf = '';
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(buf);
    };
    const timer = setTimeout(done, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
    });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
    process.stdin.resume();
  });
}

function readInbox(filePath) {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.items)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeInboxAtomic(filePath, data) {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  try {
    renameSync(tmpPath, filePath);
  } catch {
    // Fallback for Windows transient rename locks
    writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }
}

function formatInboxNotice(items, isUrgentBlock) {
  const header = isUrgentBlock
    ? '[Stormic 紧急步间指令 — 已暂停当前工具操作，请先阅读以下最新消息并调整方向]'
    : '[Stormic 步间实时消息 — 你无需重启，请在接下来的步骤中直接吸收并调整]';
  const lines = [header];
  for (const it of items) {
    const tag = it.priority === 'urgent' ? '【紧急】' : '';
    lines.push(`- ${tag}来自 ${it.fromName || it.fromId || '队友'}：${String(it.content || '').trim()}`);
  }
  return lines.join('\n');
}

function buildDialectResponse(dialectName, eventName, noticeText, isUrgentBlock) {
  if (dialectName === 'agy') {
    if (eventName === 'PreToolUse' && isUrgentBlock) {
      return { decision: 'deny', reason: noticeText };
    }
    if (eventName === 'PreInvocation') {
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: noticeText,
            },
          },
        ],
      };
    }
    if (eventName === 'Stop') {
      return { decision: 'continue', reason: noticeText };
    }
    return {};
  }

  if (dialectName === 'codex' || dialectName === 'claude' || dialectName === 'dsh') {
    if (eventName === 'PreToolUse' && isUrgentBlock) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: noticeText,
        },
      };
    }
    if (eventName === 'PostToolUse') {
      return {
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          additionalContext: noticeText,
        },
      };
    }
    if (eventName === 'Stop') {
      return { decision: 'block', reason: noticeText };
    }
    return {};
  }

  return {};
}

async function main() {
  const stdinRaw = await readStdinSync();
  let payload = {};
  if (stdinRaw.trim()) {
    try {
      payload = JSON.parse(stdinRaw);
    } catch {
      payload = {};
    }
  }

  const eventName =
    process.argv[2] ||
    (typeof payload.hookEventName === 'string' && payload.hookEventName) ||
    (typeof payload.hook_event_name === 'string' && payload.hook_event_name) ||
    '';

  const delivery = claimInbox(eventName);
  process.stdout.write(JSON.stringify(delivery?.output ?? {}), err => {
    if (!err) delivery?.ack();
  });
}

export function claimInbox(eventName) {
  const inbox = readInbox(inboxFile);
  if (!inbox) return;

  const pending = inbox.items.filter((it) => it && it.status === 'pending');
  if (!pending.length) return;

  const urgent = eventName === 'PreToolUse';
  const candidates = urgent ? pending.filter(it => it.priority === 'urgent') : pending;
  const response = items => buildDialectResponse(dialect, eventName, formatInboxNotice(items, urgent), urgent);
  if (!candidates.length || !Object.keys(response(candidates)).length) return;

  const dir = inboxFile + '.mail';
  const managed = inbox.format === 'maildir';
  if (eventName === 'Stop') {
    const raw = Number(process.env.STORMIC_MAX_STOP_HOOKS || process.env.BRAINSTORMIC_MAX_STOP_HOOKS);
    const limit = Number.isInteger(raw) && raw > 0 ? raw : 3;
    if (managed) {
      let slot = 0;
      for (; slot < limit; slot++) {
        try {
          writeFileSync(join(dir, 'stop-' + slot), '', {flag: 'wx'});
          break;
        } catch (err) {
          if (err.code !== 'EEXIST') return;
        }
      }
      if (slot === limit) return;
    } else {
      if ((inbox.stopCount || 0) >= limit) return;
      inbox.stopCount = (inbox.stopCount || 0) + 1;
    }
  }

  const claimed = managed ? candidates.filter(item => {
    if (item.deliveryState === 'fallback_pending' || !/^[a-f0-9-]{36}$/.test(item.id)) return false;
    const path = join(dir, item.id);
    try {
      // Concurrent Windows renames can both succeed. Keep the exclusive marker
      // until the manager retires the manifest, including after acknowledgement.
      writeFileSync(path + '.claim', '', {flag: 'wx'});
      if (!existsSync(inboxFile)) {
        unlinkSync(path + '.claim');
        return false;
      }
      return true;
    } catch { return false; }
  }) : candidates;
  if (!claimed.length) return;

  // The caller acknowledges emission to the host, never model consumption.
  function ack() {
    for (const item of claimed) {
      if (managed) {
        const path = join(dir, item.id);
        try { writeFileSync(path + '.ack', '', {flag: 'wx'}); } catch { /* uncertain */ }
      } else {
        item.status = 'delivered';
        item.deliveryState = 'hook_emitted';
        item.deliveredAt = Date.now();
      }
    }
    // Existing hosts may still have an in-flight legacy single-file inbox.
    if (!managed) writeInboxAtomic(inboxFile, inbox);
  }
  return { output: response(claimed), ack };
}

if (dialect !== 'dsh') {
  if (!inboxFile || !dialect) process.stdout.write('{}');
  else main().catch(() => process.stdout.write('{}'));
}
