// Run with node --import tsx scripts/bench-inbox.mjs [batches]. Two competing Hook processes per batch.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { strict as assert } from 'node:assert';
import { TurnInboxManager } from '../src/core/inbox.ts';

const cwd = mkdtempSync(join(tmpdir(),'bs-hook-stress-'));
const manager = new TurnInboxManager(cwd,'bench');
const runs = Number(process.argv[2] || 125);
const hook = env => new Promise((done,fail) => {
  const child = execFile(process.execPath,[resolve('scripts/inbox-hook.mjs'),'PostToolUse'],
    {env:{...process.env,...env},timeout:10000,windowsHide:true},
    (err,out) => err ? fail(err) : done(out));
  child.stdin.end('{}');
});
async function batch() {
  const turnId = randomUUID();
  const {env} = manager.openTurn({turnId,agentId:'a',agentName:'A',adapter:'claude'});
  const content = Array.from({length:8},()=>randomUUID());
  const enqueue = i => assert.ok(manager.enqueue(turnId,{seq:i+1,fromId:'user',fromName:'User',content:content[i]}).ok);
  enqueue(0);
  const first = hook(env);
  for(let i=1;i<8;i++) enqueue(i);
  const responses = await Promise.all([first, hook(env)]);
  const {deliveredItems,unknown,undelivered} = manager.closeTurn(turnId);
  assert.equal(unknown.length,0);
  assert.equal(undelivered.length,0);
  assert.equal(deliveredItems.length,8);
  for(const id of content) assert.equal(responses.join('').split(id).length,2,JSON.stringify(responses));
}
try {
  for(let i=0;i<runs;i+=3) await Promise.all(Array.from({length:Math.min(3,runs-i)},batch));
  console.log(runs * 8,'unique messages,',runs * 2,'Hook processes, all receipts matched');
} finally {
  manager.disposeAll();
  rmSync(cwd,{recursive:true,force:true});
}
