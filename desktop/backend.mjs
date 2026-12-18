// Runs under the bundled node.exe. Keep Electron out of CLI and Hook execution.
import { randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { loadConfig } from './dist/core/config.js';
import { detectLocalAgents } from './dist/adapters/registry.js';
import { startWebServer } from './dist/web/server.js';

const cwd = process.cwd();
const configPath = resolve(cwd, '..', 'brainstormic.config.json');
const desktopToken = randomBytes(32).toString('hex');
let server;
let closing = false;

function pickFolder(signal) {
  return new Promise((accept, reject) => {
    const id = randomUUID();
    const finish = (path, failed) => {
      process.off('message', onReply);
      signal.removeEventListener('abort', abort);
      if (failed) reject(new Error('Folder picker unavailable'));
      else accept(path);
    };
    const abort = () => finish(null);
    const onReply = message => {
      if (message.type === 'folder' && message.id === id) finish(message.path, message.failed);
    };
    process.on('message', onReply);
    signal.addEventListener('abort', abort, { once: true });
    process.send({ type: 'pick', id });
  });
}

async function close() {
  if (closing) return;
  closing = true;
  setTimeout(() => process.exit(1), 10000).unref();
  await server?.close();
  process.exit(0);
}

process.once('disconnect', close);
process.on('message', message => {
  if (message.type !== 'close') return;
  if (server?.hasActiveWork) process.send({ type: 'busy' });
  else void close();
});

const { config, sourcePath, hasExplicitWorkspaceConcurrency } = loadConfig(cwd, configPath);
if (!sourcePath) detectLocalAgents(config);
server = await startWebServer({
  cwd, config, configPath, desktopToken, pickFolder,
  host: '127.0.0.1', port: 0,
  workspaceConcurrencyExplicit: hasExplicitWorkspaceConcurrency,
  workspaceRegistryDir: resolve(cwd, '..', 'workspaces'),
});
process.send({ type: 'ready', url: server.url, token: desktopToken });
