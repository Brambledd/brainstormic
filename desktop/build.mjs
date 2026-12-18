import { execFileSync } from 'node:child_process';
import { cpSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const desktop = dirname(fileURLToPath(import.meta.url));
const root = dirname(desktop);
const backend = join(desktop, 'build', 'backend');
const mode = process.argv[2];
if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('桌面版目前支持 Windows x64');
if (!['run', 'dist'].includes(mode)) throw Error('Expected run or dist');

// Stage from an allowlist. Never copy a user's working tree, config or sessions.
rmSync(backend, { recursive: true, force: true });
execFileSync(process.execPath, [
  require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.json', '--outDir', join(backend, 'dist'),
  '--declaration', 'false', '--sourceMap', 'false',
], { cwd: root, stdio: 'inherit' });
writeFileSync(join(backend, 'package.json'), '{"type":"module"}\n');
cpSync(join(root, 'src/web/public'), join(backend, 'dist/web/public'), { recursive: true });
cpSync(join(root, 'scripts/inbox-hook.mjs'), join(backend, 'scripts/inbox-hook.mjs'));
cpSync(join(root, 'scripts/dsh-inbox.mjs'), join(backend, 'scripts/dsh-inbox.mjs'));
cpSync(join(desktop, 'backend.mjs'), join(backend, 'backend.mjs'));
cpSync(join(desktop, 'node_modules/node-win-x64/bin/node.exe'), join(backend, 'runtime/node.exe'));
cpSync(join(desktop, 'LICENSE.node.txt'), join(backend, 'runtime/LICENSE.txt'));

const electron = require('electron');
if (mode === 'run') {
  execFileSync(electron, [desktop], { stdio: 'inherit' });
} else {
  const { build, Platform, Arch } = require('electron-builder');
  await build({
    projectDir: desktop,
    targets: Platform.WINDOWS.createTarget(['nsis', 'zip'], Arch.x64),
    config: {
      appId: 'com.brainstormic.desktop',
      electronDist: dirname(electron),
      directories: { output: 'release' },
      files: ['main.cjs', 'package.json'],
      extraResources: [{ from: 'build/backend', to: 'backend' }],
      npmRebuild: false,
      toolsets: { winCodeSign: '1.1.0' },
      win: {
        icon: 'icon.ico',
        artifactName: 'Brainstormic-${version}-win-${arch}.${ext}',
      },
      nsis: {
        artifactName: 'Brainstormic-Setup-${version}-${arch}.${ext}',
        perMachine: false, runAfterFinish: false, deleteAppDataOnUninstall: false,
      },
    },
  });
}
