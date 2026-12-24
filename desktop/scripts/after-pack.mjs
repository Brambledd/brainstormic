import { accessSync, constants, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resourcesDir } from './targets.mjs';

const webAssets = fileURLToPath(new URL('../../src/web/public', import.meta.url));

// 检查实际打出的包，包括按需加载的模块。
export default async function afterPack({ appOutDir, electronPlatformName }) {
  const backend = join(resourcesDir(appOutDir, electronPlatformName), 'backend');
  for (const file of readdirSync(webAssets, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const source = join(file.parentPath, file.name);
    const asset = relative(webAssets, source);
    if (!readFileSync(source).equals(readFileSync(join(backend, 'dist/web/public', asset)))) {
      throw Error('桌面版与 Web 资源不一致 ' + asset);
    }
  }
  accessSync(join(backend, 'runtime', electronPlatformName === 'win32' ? 'node.exe' : 'node'), constants.X_OK);
}
