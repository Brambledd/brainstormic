import { randomUUID } from 'node:crypto';
import { claimInbox } from './inbox-hook.mjs';

export const name = 'brainstormic-inbox';

function message(text) {
  return { role: 'user', id: randomUUID(), content: [{ type: 'text', text }], source: { kind: name } };
}

// The host owns inbox receipts even when model tools are confined to read-only access.
export function apply(ctx) {
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.signal?.aborted) return next();
    const note = claimInbox('PreToolUse');
    if (!note) return next();
    const reason = note.output.hookSpecificOutput.permissionDecisionReason;
    note.ack();
    return { kind: 'deny', reason };
  });
  ctx.on('agent/pre-step', async ({ signal }, next) => {
    const step = await next();
    if (step.kind !== 'enter' || signal?.aborted) return step;
    const note = claimInbox('PostToolUse');
    if (!note) return step;
    const context = message(note.output.hookSpecificOutput.additionalContext);
    const result = { ...step, messages: [...step.messages, context] };
    note.ack();
    return result;
  });
  ctx.on('agent/turn-stopping', ({ agent, signal }) => {
    if (signal?.aborted) return;
    const note = claimInbox('Stop');
    if (!note) return;
    agent.steer(message(note.output.reason));
    note.ack();
  });
}
