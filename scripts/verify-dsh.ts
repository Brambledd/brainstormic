import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DshAdapter } from '../src/adapters/dsh.js';
import { TurnInboxManager } from '../src/core/inbox.js';
import type { AgentEvent, PermissionMode } from '../src/core/types.js';

// node --import tsx scripts/verify-dsh.ts launches a real dsh against a loopback model.
test('drives DSH with a local model, inbox, resume and permission changes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'brainstormic-dsh-'));
  const original = process.env.BRAINSTORMIC_DSH_DIR;
  process.env.BRAINSTORMIC_DSH_DIR = join(root, 'state');
  const inbox = new TurnInboxManager(root, 'room');
  const adapter = new DshAdapter();
  const requests: any[] = [];
  let turn = '', step = 0;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const first = ++step === 1;
    if (step > 4) { res.writeHead(400).end(); return; }
    if (turn === 'notes' && step <= 2 || turn === 'urgent' && first) {
      inbox.enqueue(turn, { fromId: 'u', fromName: 'User', seq: step, content: 'NOTE_' + step,
        priority: turn === 'urgent' ? 'urgent' : 'normal' });
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta: object, finish_reason: string | null = null) => res.write('data: ' + JSON.stringify({
      id: 'chatcmpl-' + requests.length, object: 'chat.completion.chunk', created: 1800000000, model: 'mock-1',
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    send({ role: 'assistant' });
    if (first && turn !== 'resume') {
      const write = turn !== 'notes';
      send({ tool_calls: [{ index: 0, id: 'tool_' + turn, type: 'function', function: {
        name: write ? 'write' : 'read',
        arguments: JSON.stringify(write ? { file_path: turn + '.txt', content: 'TEST' } : { file_path: 'sample.txt' }),
      } }] });
      send({}, 'tool_calls');
    } else {
      send({ content: 'answer_' + turn + step });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  try {
    writeFileSync(join(root, 'sample.txt'), 'READ_OK');
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing mock address');
    const agent = { id: 'test', name: 'Test', adapter: 'dsh' as const, model: 'mock-1', role: '', aliases: [],
      enabled: true, apiBaseUrl: 'http://127.0.0.1:' + address.port + '/v1', apiKey: 'localtest-key' };
    async function run(id: string, mode: PermissionMode, sessionId?: string) {
      turn = id;
      step = 0;
      requests.length = 0;
      const box = inbox.openTurn({ turnId: turn, agentName: agent.name, agentId: agent.id, adapter: 'dsh' });
      const events: AgentEvent[] = [];
      for await (const event of adapter.invoke({ agent, prompt: 'mock ' + turn, cwd: root, timeoutMs: 30000,
        signal: new AbortController().signal, inbox: box, permissionMode: mode, allowEdit: mode !== 'read-only', sessionId })) {
        events.push(event);
      }
      assert.equal(box?.dialect, 'dsh');
      const error = events.find(e => e.type === 'error');
      assert.equal(error, undefined, error?.message);
      assert.deepEqual(events.filter(e => e.type === 'text_delta'), [{ type: 'text_delta', text: 'answer_' + turn + step }]);
      assert.equal(requests[0].model, 'mock-1');
      if (mode !== 'full') assert(!requests[0].tools.some((t: any) => ['pwsh', 'bash', 'workflow', 'subagent'].includes(t.function.name)));
      return { session: events.find(e => e.type === 'session_init')?.sessionId, receipts: inbox.closeTurn(turn).deliveredSeqs };
    }
    const first = await run('notes', 'read-only');
    assert(first.session);
    assert.deepEqual(first.receipts, [1, 2]);
    assert.match(JSON.stringify(requests[1].messages), /READ_OK/);
    assert.match(JSON.stringify(requests[1].messages), /NOTE_1/);
    assert.match(JSON.stringify(requests[2].messages), /NOTE_2/);
    assert.equal((await run('resume', 'read-only', first.session)).session, first.session);
    assert.match(JSON.stringify(requests[0].messages), /answer_notes3/);
    await run('blocked', 'read-only');
    assert(!existsSync(join(root, 'blocked.txt')));
    assert.equal(requests[1].messages.at(-1).role, 'tool');
    await run('allowed', 'edit');
    assert.match(readFileSync(join(root, 'allowed.txt'), 'utf8'), /TEST/);
    assert.deepEqual((await run('urgent', 'full')).receipts, [1]);
    assert(!existsSync(join(root, 'urgent.txt')));
    assert.match(requests[1].messages.at(-1).content, /NOTE_1/);
  } finally {
    server.close();
    inbox.disposeAll();
    if (original === undefined) delete process.env.BRAINSTORMIC_DSH_DIR;
    else process.env.BRAINSTORMIC_DSH_DIR = original;
    rmSync(root, { recursive: true, force: true });
  }
});
