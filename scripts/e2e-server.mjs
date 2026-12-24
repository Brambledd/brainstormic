import { CustomCliAdapter } from '../src/adapters/custom-cli.ts';
import { startWebServer } from '../src/web/server.ts';
import { loadConfig } from '../src/core/config.ts';

if (!process.send) throw new Error('Run pnpm test:e2e or pnpm web:e2e');
const cwd = process.cwd();
const { config, sourcePath } = loadConfig(cwd);
if (!sourcePath) throw new Error('Missing isolated E2E config');

// Restrict the test adapter to the two fixed stdin-only fixture programs.
const commands = new Map(config.agents.map(a => [a.id, JSON.stringify([a.command, a.extraArgs])]));
class FixtureAdapter extends CustomCliAdapter {
  capabilities = { ...new CustomCliAdapter().capabilities, supportsReadOnly: true };
  invoke(req) {
    if (commands.get(req.agent.id) !== JSON.stringify([req.agent.command, req.agent.extraArgs])) throw new Error('Unknown E2E program');
    return super.invoke(req);
  }
}
const adapters = new Map([['custom-cli', new FixtureAdapter()]]);
const handle = await startWebServer({
  adapters, cwd, config, configPath: sourcePath, host: '127.0.0.1', port: 0,
  pickFolder: async () => (process.env.STORMIC_E2E_FOLDER ?? process.env.BRAINSTORMIC_E2E_FOLDER) || null,
});
process.once('disconnect', async () => {
  const closing = handle.close();
  handle.server.closeAllConnections();
  await closing;
});
if (process.connected) process.send({ url: handle.url });
else await handle.close();
