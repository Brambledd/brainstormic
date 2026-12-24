import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(root);
const toolsRoot = join(process.env.LOCALAPPDATA || homedir(), 'Brainstormic', 'tools');

function findGo() {
  const candidates = [
    process.env.GO_BIN,
    join(toolsRoot, 'go', 'bin', process.platform === 'win32' ? 'go.exe' : 'go'),
    'go',
  ].filter(Boolean);
  for (const bin of candidates) {
    if (bin === 'go' || existsSync(bin)) return bin;
  }
  throw new Error('未找到 Go 工具链，请安装 Go 1.24+ 或设置 GO_BIN');
}

function findNdkToolchain() {
  const ndkRoot = process.env.ANDROID_NDK_HOME || join(toolsRoot, 'android-ndk-r27c');
  const host = process.platform === 'win32' ? 'windows-x86_64' : process.platform === 'darwin' ? 'darwin-x86_64' : 'linux-x86_64';
  const binDir = join(ndkRoot, 'toolchains', 'llvm', 'prebuilt', host, 'bin');
  if (!existsSync(binDir)) {
    throw new Error(`未找到 Android NDK 工具链目录：${binDir}（可设置 ANDROID_NDK_HOME）`);
  }
  return binDir;
}

const goBin = findGo();
const target = process.argv[2] || 'all';
const baseEnv = {
  ...process.env,
  GOPROXY: process.env.GOPROXY || 'https://proxy.golang.org,https://goproxy.cn,direct',
};

function runGo(args, env = {}) {
  execFileSync(goBin, args, {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
    env: { ...baseEnv, ...env },
  });
}

function buildWindowsSidecar() {
  const outDir = join(root, 'dist', 'windows-amd64');
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, 'stormic-tsnet.exe');
  console.log('Building Windows tsnet sidecar ->', out);
  runGo(
    ['build', '-trimpath', '-ldflags=-s -w', '-o', out, './cmd/brainstormic-tsnet'],
    { GOOS: 'windows', GOARCH: 'amd64', CGO_ENABLED: '0' },
  );
  console.log('Built:', out, `${(statSync(out).size / 1024 / 1024).toFixed(2)} MB`);
}

function buildMacSidecar(arch) {
  // 目录名与 Node 的 platform-arch 一致，Web 版可直接找到。
  const outDir = join(root, 'dist', 'darwin-' + arch);
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, 'stormic-tsnet');
  console.log(`Building macOS ${arch} tsnet sidecar ->`, out);
  runGo(
    ['build', '-trimpath', '-ldflags=-s -w', '-o', out, './cmd/brainstormic-tsnet'],
    { GOOS: 'darwin', GOARCH: arch === 'x64' ? 'amd64' : arch, CGO_ENABLED: '0' },
  );
  console.log('Built:', out, `${(statSync(out).size / 1024 / 1024).toFixed(2)} MB`);
}

function buildAndroidLib(abi, goarch, clangName) {
  const ndkBin = findNdkToolchain();
  const suffix = process.platform === 'win32' ? '.cmd' : '';
  const cc = join(ndkBin, clangName + suffix);
  if (!existsSync(cc)) throw new Error(`未找到 NDK 编译器：${cc}`);
  const outDir = join(repoRoot, 'android', 'build', 'jniLibs', abi);
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, 'libbrainstormic_tsnet.so');
  console.log(`Building Android ${abi} tsnet JNI library ->`, out);
  runGo(
    ['build', '-trimpath', '-buildmode=c-shared', '-ldflags=-s -w', '-o', out, './android'],
    {
      GOOS: 'android',
      GOARCH: goarch,
      CGO_ENABLED: '1',
      CC: cc,
      CGO_CFLAGS: '-O2',
    },
  );
  console.log('Built:', out, `${(statSync(out).size / 1024 / 1024).toFixed(2)} MB`);
}

if (target === 'windows' || target === 'all') {
  buildWindowsSidecar();
}
for (const arch of ['arm64', 'x64']) {
  if (target === 'darwin' || target === 'darwin-' + arch) buildMacSidecar(arch);
}
if (target === 'android-arm64' || target === 'android' || target === 'all') {
  buildAndroidLib('arm64-v8a', 'arm64', 'aarch64-linux-android26-clang');
}
if (target === 'android-x86_64' || target === 'android-emu') {
  buildAndroidLib('x86_64', 'amd64', 'x86_64-linux-android26-clang');
}
