import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const desktop = dirname(fileURLToPath(import.meta.url));
const root = dirname(desktop);
const backend = join(desktop, 'build', 'backend');
const webAssets = join(root, 'src/web/public');
const mode = process.argv[2];
if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('桌面版目前支持 Windows x64');
if (!['run', 'dist', 'preview'].includes(mode)) throw Error('Expected run, dist or preview');

// Stage from an allowlist. Never copy a user's working tree, config or sessions.
rmSync(backend, { recursive: true, force: true });
execFileSync(process.execPath, [
  require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.json', '--outDir', join(backend, 'dist'),
  '--declaration', 'false', '--sourceMap', 'false',
], { cwd: root, stdio: 'inherit' });
writeFileSync(join(backend, 'package.json'), '{"type":"module"}\n');
cpSync(webAssets, join(backend, 'dist/web/public'), { recursive: true });
cpSync(join(root, 'scripts/inbox-hook.mjs'), join(backend, 'scripts/inbox-hook.mjs'));
cpSync(join(root, 'scripts/dsh-inbox.mjs'), join(backend, 'scripts/dsh-inbox.mjs'));
cpSync(join(desktop, 'backend.mjs'), join(backend, 'backend.mjs'));
cpSync(join(desktop, 'node_modules/node-win-x64/bin/node.exe'), join(backend, 'runtime/node.exe'));
cpSync(join(desktop, 'LICENSE.node.txt'), join(backend, 'runtime/LICENSE.txt'));
const tsnetBin = ['stormic-tsnet.exe', 'brainstormic-tsnet.exe']
  .map(name => join(root, 'tsnet/dist/windows-amd64', name)).find(existsSync);
if (tsnetBin) {
  cpSync(tsnetBin, join(backend, 'runtime/stormic-tsnet.exe'));
}

const electron = require('electron');
if (mode === 'run') {
  execFileSync(electron, [desktop], { stdio: 'inherit' });
} else {
  const { build, Platform, Arch } = require('electron-builder');
  const version = require('./package.json').version;
  const preview = mode === 'preview';
  const output = preview ? 'release/preview' : 'release/v' + version;
  const archive = preview ? 'Stormic-preview-win-x64.zip' : 'Stormic-' + version + '-win-x64.zip';
  if (version !== require('../package.json').version) throw Error('桌面端与项目版本不一致');
  await build({
    projectDir: desktop,
    publish: 'never',
    targets: Platform.WINDOWS.createTarget(preview ? ['zip'] : ['nsis', 'zip'], Arch.x64),
    config: {
      appId: 'com.brainstormic.desktop',
      electronDist: dirname(electron),
      directories: { output },
      files: ['main.cjs', 'preload.cjs', 'package.json'],
      extraResources: [{ from: 'build/backend', to: 'backend' }],
      async afterPack({ appOutDir }) {
        // Verify the actual package, including modules loaded only on demand.
        const packaged = join(appOutDir, 'resources/backend/dist/web/public');
        for (const file of readdirSync(webAssets, { recursive: true, withFileTypes: true })) {
          if (!file.isFile()) continue;
          const source = join(file.parentPath, file.name);
          const asset = relative(webAssets, source);
          if (!readFileSync(source).equals(readFileSync(join(packaged, asset)))) {
            throw Error('桌面版与 Web 资源不一致 ' + asset);
          }
        }
      },
      npmRebuild: false,
      toolsets: { winCodeSign: '1.1.0' },
      win: {
        icon: 'icon.ico',
        artifactName: preview ? archive : 'Stormic-${version}-win-${arch}.${ext}',
      },
      nsis: {
        artifactName: 'Stormic-Setup-${version}-${arch}.${ext}',
        perMachine: false, runAfterFinish: false, deleteAppDataOnUninstall: false,
      },
    },
  });
  const out = join(desktop, output);
  const files = preview ? [archive] : ['Stormic-Setup-' + version + '-x64.exe', archive];
  const sums = [];
  for (const name of files) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(join(out, name))) hash.update(chunk);
    sums.push(hash.digest('hex') + '  ' + name);
  }
  writeFileSync(join(out, 'SHA256SUMS.txt'), sums.join('\n') + '\n');
}
