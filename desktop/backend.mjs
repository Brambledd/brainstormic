import { randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { defaultConfigPath } from './dist/core/brand.js';
import { loadConfig } from './dist/core/config.js';
import { detectLocalAgents } from './dist/adapters/registry.js';
import { startWebServer } from './dist/web/server.js';

const cwd = process.cwd();
const configPath = defaultConfigPath(resolve(cwd, '..'));
const desktopToken = randomBytes(32).toString('hex');
let server;
let closing = false;

function pickDialog(requestType, replyType, unavailableMessage, signal) {
  return new Promise((accept, reject) => {
    const id = randomUUID();
    const finish = (path, failed) => {
      process.off('message', onReply);
      signal.removeEventListener('abort', abort);
      if (failed) reject(new Error(unavailableMessage));
      else accept(path);
    };
    const abort = () => finish(null);
    const onReply = message => {
      if (message.type === replyType && message.id === id) finish(message.path, message.failed);
    };
    process.on('message', onReply);
    signal.addEventListener('abort', abort, { once: true });
    process.send({ type: requestType, id });
  });
}

function pickFolder(signal) {
  return pickDialog('pick', 'folder', 'Folder picker unavailable', signal);
}

function pickCliFile(signal) {
  return pickDialog('pick-cli', 'cli-file', 'CLI file picker unavailable', signal);
}

function revealFile(filePath) {
  return new Promise((accept, reject) => {
    const id = randomUUID();
    const timer = setTimeout(() => {
      process.off('message', onReply);
      reject(new Error('无法在目录中打开文件'));
    }, 10_000);
    const onReply = message => {
      if (message.type === 'revealed' && message.id === id) {
        clearTimeout(timer);
        process.off('message', onReply);
        if (message.failed) reject(new Error('无法在目录中打开文件'));
        else accept();
      }
    };
    process.on('message', onReply);
    process.send({ type: 'reveal-file', id, path: filePath });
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
  if (message.type === 'check-wsl') {
    process.send({ type: 'wsl-check', busy: server?.hasActiveWork });
  } else if (message.type === 'close') {
    if (server?.hasActiveWork) process.send({ type: 'busy' });
    else void close();
  }
});

const { config, sourcePath, hasExplicitWorkspaceConcurrency } = loadConfig(cwd, configPath);
if (!sourcePath) detectLocalAgents(config);
server = await startWebServer({
  cwd, config, configPath, desktopToken,
  pickFolder, pickCliFile, revealFile,
  host: '127.0.0.1', port: 0,
  workspaceConcurrencyExplicit: hasExplicitWorkspaceConcurrency,
  workspaceRegistryDir: resolve(cwd, '..', 'workspaces'),
});
process.send({ type: 'ready', url: server.url, token: desktopToken });
