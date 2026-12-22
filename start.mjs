import * as module from 'node:module';
import { existsSync } from 'node:fs';

// NodeNext source imports use the emitted .js names. Resolve only our own
// relative imports to .ts when running directly from a GitHub checkout.
const wslWorker = process.argv[2] === '--wsl';
if (process.features?.typescript && module.registerHooks) {
  const source = new URL('./src/', import.meta.url).href;
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(source) && specifier.startsWith('.') && specifier.endsWith('.js')) {
        const ts = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
        if (ts.href.startsWith(source) && existsSync(ts)) return nextResolve(ts.href, context);
      }
      return nextResolve(specifier, context);
    },
  });
} else if (wslWorker) {
  // A Windows checkout's tsx dependencies may contain Windows-only binaries.
  process.exit(73);
} else if (Number(process.versions.node.split('.')[0]) >= 20 && existsSync(new URL('./node_modules/tsx/', import.meta.url))) {
  await import('tsx/esm');
} else {
  console.error('当前 Node.js ' + process.version + ' 无法直接运行源码。请安装 Node.js 24 或更高版本后重试 https://nodejs.org/');
  console.error('使用 Node.js 20+ 的开发者也可先运行 pnpm install。');
  process.exit(1);
}

if (wslWorker) {
  await import('./src/web/wsl-worker.ts');
} else {
  process.argv.splice(2, 0, 'web', '--detect', '--open');
  await import('./src/cli/index.ts');
}
