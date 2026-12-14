#!/usr/bin/env node
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';

const inboxFile = process.env.BRAINSTORMIC_INBOX_FILE;
const dialect = (process.env.BRAINSTORMIC_HOOK_DIALECT || '').trim().toLowerCase();

if (!inboxFile || !dialect) {
  process.stdout.write('{}');
  process.exit(0);
}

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
    ? '[Brainstormic 紧急步间指令 — 已暂停当前工具操作，请先阅读以下最新消息并调整方向]'
    : '[Brainstormic 步间实时消息 — 你无需重启，请在接下来的步骤中直接吸收并调整]';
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

  if (dialectName === 'claude') {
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

  if (dialectName === 'codex') {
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

  const inbox = readInbox(inboxFile);
  if (!inbox) {
    process.stdout.write('{}');
    return;
  }

  const pending = inbox.items.filter((it) => it && it.status === 'pending');
  if (pending.length === 0) {
    process.stdout.write('{}');
    return;
  }

  // PreToolUse only intercepts for urgent messages; normal messages wait for PreInvocation / PostToolUse / Stop
  if (eventName === 'PreToolUse') {
    const urgent = pending.filter((it) => it.priority === 'urgent');
    if (urgent.length === 0) {
      process.stdout.write('{}');
      return;
    }
    const now = Date.now();
    for (const it of urgent) {
      it.status = 'delivered';
      it.deliveryState = 'hook_emitted';
      it.deliveredAt = now;
    }
    writeInboxAtomic(inboxFile, inbox);
    const out = buildDialectResponse(dialect, 'PreToolUse', formatInboxNotice(urgent, true), true);
    process.stdout.write(JSON.stringify(out));
    return;
  }

  if (eventName === 'Stop') {
    const rawLimit = Number(process.env.BRAINSTORMIC_MAX_STOP_HOOKS);
    const maxStopHooks = Number.isInteger(rawLimit) && rawLimit > 0 ? rawLimit : 3;
    const stopCount = Number(inbox.stopCount) || 0;
    if (stopCount >= maxStopHooks) {
      // Leave remaining pending items untouched so Brainstormic's post-turn auto-relay takes over safely.
      process.stdout.write('{}');
      return;
    }
    inbox.stopCount = stopCount + 1;
  }

  if (eventName === 'PreInvocation' || eventName === 'PostToolUse' || eventName === 'Stop') {
    const now = Date.now();
    for (const it of pending) {
      it.status = 'delivered';
      it.deliveryState = 'hook_emitted';
      it.deliveredAt = now;
    }
    writeInboxAtomic(inboxFile, inbox);
    const out = buildDialectResponse(dialect, eventName, formatInboxNotice(pending, false), false);
    process.stdout.write(JSON.stringify(out));
    return;
  }

  process.stdout.write('{}');
}

main().catch(() => {
  process.stdout.write('{}');
});
