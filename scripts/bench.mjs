// Run with node --import tsx scripts/bench.mjs. All fixture data stays in a temporary directory.
import { mkdtempSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionStore } from '../src/core/store.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { startWebServer } from '../src/web/server.ts';
import * as probes from '../src/adapters/process.ts';

const cwd = mkdtempSync(join(tmpdir(), 'bs-bench-'));
const store = new SessionStore(cwd);
async function measure(name, fn, n = 20) {
  await fn();
  const times = [];
  for (let i = 0; i < n; i++) {
    const start = performance.now();
    await fn(i);
    times.push(performance.now() - start);
  }
  times.sort((a,b) => a-b);
  console.log(name, 'median ms', times[Math.floor(n/2)].toFixed(3), 'p95', times[Math.ceil(n*.95)-1].toFixed(3));
}

let web;
try {
  for (let n = 0; n < 100; n++) store.createSession({ id: 'bs-'+n, createdAt: n, updatedAt: n, cwd });
  const id = 'bs-99';
  const path = store.getSessionPath(id);
  const rows = Array.from({length: 2000}, (_, i) => JSON.stringify({type:'message', message:{
    id:'m'+i, seq:i+1, timestamp:i+1, role:'agent', senderId:'claude', senderName:'Claude',
    content:'示例文本'.repeat(160), meta:{usage:{totalTokens:123}},
  }}));
  writeFileSync(path, rows.join('\n')+'\n', {flag:'a'});
  console.log(process.version, process.platform, '2000 messages, bytes', statSync(path).size);
  store.listSessions();
  await measure('rename (warm index)', i => store.renameSession(id, 'round '+i));
  await measure('Web list 100 (500 ms TTL)', () => store.listSessions(500));
  await measure('list 100', () => store.listSessions());
  await measure('load', () => store.loadSession(id));
  await measure('probe node (warm)', () => (probes.probeCliVersionAsync ?? probes.probeCliVersion)('node'), 10);
  web = await startWebServer({cwd, config:structuredClone(DEFAULT_CONFIG), store, port:0});
  const request = async (url, method) => {
    const res = await fetch(web.url+url,{method});
    if (!res.ok) throw Error(String(res.status));
    return res.arrayBuffer();
  };
  await measure('GET full state', () => request('/api/state','GET'));
  await measure('POST reload + full state', () => request('/api/sessions/'+id+'/load','POST'));
  // Keep the full initial state, then measure bytes and time until the next SSE frame.
  const stream = await fetch(web.url+'/api/events?compact=1');
  const reader = stream.body.getReader();
  const nextFrame = async () => {
    let bytes = 0, last = 0;
    for (;;) {
      const {value,done} = await reader.read();
      if (done) throw Error('SSE closed');
      bytes += value.length;
      if (value.at(-1) === 10 && (value.at(-2) ?? last) === 10) return bytes;
      last = value.at(-1);
    }
  };
  console.log('initial SSE bytes', await nextFrame());
  let bytes;
  await measure('PATCH config through SSE receipt', async () => {
    const response = await fetch(web.url+'/api/config',{method:'PATCH',headers:{'Content-Type':'application/json'},body:'{}'});
    if (!response.ok) throw Error(String(response.status));
    await response.arrayBuffer();
    bytes = await nextFrame();
  });
  console.log('config sync SSE bytes', bytes);
  await reader.cancel();
} finally {
  await web?.close();
  rmSync(cwd,{recursive:true,force:true});
}
