import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { defaultConfigPath } from '../core/brand.js';
import { loadConfig } from '../core/config.js';
import { detectLocalAgents } from '../adapters/registry.js';
import { startWebServer, type WebServerHandle } from './server.js';

if (process.platform !== 'linux') throw Error('WSL requires Linux Node.js');
const legacyRoom = resolve(homedir(), '.local/share/brainstormic-desktop/room');
const room = existsSync(legacyRoom) ? legacyRoom : resolve(homedir(), '.local/share/stormic-desktop/room');
mkdirSync(room, { recursive: true, mode: 0o700 });
process.chdir(room);
const cwd = process.cwd();
const configPath = defaultConfigPath(resolve(cwd, '..'));
const desktopToken = randomBytes(32).toString('hex');
let server: WebServerHandle | undefined;
let closing = false;

async function close() {
  if (closing) return;
  closing = true;
  setTimeout(() => process.exit(1), 10000).unref();
  await server?.close();
  process.exit(0);
}

// EOF also cleans up the Linux service if the Windows parent disappears.
const input = createInterface({ input: process.stdin });
input.once('close', close);
input.on('line', line => {
  if (line !== 'close') return;
  if (server?.hasActiveWork) process.stdout.write('busy\n');
  else void close();
});

const { config, sourcePath, hasExplicitWorkspaceConcurrency } = loadConfig(cwd, configPath);
if (!sourcePath) detectLocalAgents(config);
server = await startWebServer({
  cwd, config, configPath, desktopToken,
  host: '127.0.0.1', port: 0,
  workspaceConcurrencyExplicit: hasExplicitWorkspaceConcurrency,
  workspaceRegistryDir: resolve(cwd, '..', 'workspaces'),
});
const proof = createHash('sha256').update(desktopToken).digest('hex');
server.server.prependListener('request', (req, res) => {
  if (req.url === '/' && !req.headers['x-brainstormic-desktop']) res.setHeader('X-Brainstormic-Instance', proof);
});
process.stdout.write(`ready ${server.port} ${desktopToken}\n`);
