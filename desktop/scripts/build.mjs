import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, createReadStream, existsSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import afterPack from './after-pack.mjs';
import { hostTarget } from './targets.mjs';

const require = createRequire(import.meta.url);
const desktop = fileURLToPath(new URL('..', import.meta.url));
const root = dirname(desktop);
const backend = join(desktop, 'build', 'backend');

/** Stage from an allowlist. Never copy a user's working tree, config or sessions. */
export function stage(target) {
  rmSync(backend, { recursive: true, force: true });
  execFileSync(process.execPath, [
    require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.json', '--outDir', join(backend, 'dist'),
    '--declaration', 'false', '--sourceMap', 'false',
  ], { cwd: root, stdio: 'inherit' });
  writeFileSync(join(backend, 'package.json'), '{"type":"module"}\n');
  const copy = (from, to) => cpSync(from, join(backend, to), { recursive: true });
  copy(join(root, 'src/web/public'), 'dist/web/public');
  copy(join(root, 'scripts/inbox-hook.mjs'), 'scripts/inbox-hook.mjs');
  copy(join(root, 'scripts/dsh-inbox.mjs'), 'scripts/dsh-inbox.mjs');
  copy(join(desktop, 'src/backend.mjs'), 'backend.mjs');
  copy(join(desktop, 'node_modules', target.nodeBinary), 'runtime/node' + target.exe);
  copy(join(desktop, 'assets/LICENSE.node.txt'), 'runtime/LICENSE.txt');
  const tsnet = ['stormic-tsnet', 'brainstormic-tsnet']
    .map(name => join(root, 'tsnet/dist', target.tsnet, name + target.exe)).find(existsSync);
  if (tsnet) copy(tsnet, 'runtime/stormic-tsnet' + target.exe);
  else console.warn('未找到 tsnet/dist/' + target.tsnet + '，本次构建不含内嵌 Tailscale 跨网组件');
}

export async function pack(target, { preview = false, formats = preview ? ['zip'] : target.formats } = {}) {
  const { build, Platform, Arch } = require('electron-builder');
  const { version } = require('../package.json');
  if (version !== require('../../package.json').version) throw Error('桌面端与项目版本不一致');
  const output = preview ? 'release/preview' : 'release/v' + version;
  const archive = target.archive(preview ? 'preview' : version);
  await build({
    projectDir: desktop,
    publish: 'never',
    targets: Platform[target.platform].createTarget(formats, Arch[target.arch]),
    config: {
      extends: './electron-builder.yml',
      directories: { output },
      afterPack,
      ...(preview && { [target.platform === 'MAC' ? 'mac' : 'win']: { artifactName: archive } }),
      // 复用 desktop:setup 已下载的 Electron。macOS 的框架目录含符号链接，交给 electron-builder 解压。
      ...(target.platform === 'WINDOWS' && { electronDist: dirname(require('electron')) }),
    },
  });
  const files = [formats.includes('nsis') && target.installer(version), formats.includes('zip') && archive].filter(Boolean);
  const out = join(desktop, output);
  const sums = [];
  for (const name of files) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(join(out, name))) hash.update(chunk);
    sums.push(hash.digest('hex') + '  ' + name + '\n');
  }
  if (files.length) writeFileSync(join(out, 'SHA256SUMS.txt'), sums.join(''));
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (!['run', 'dist', 'preview'].includes(mode)) throw Error('Expected run, dist or preview');
  const target = hostTarget();
  stage(target);
  if (mode === 'run') execFileSync(require('electron'), [desktop], { stdio: 'inherit' });
  else await pack(target, { preview: mode === 'preview' });
}
