// Small standalone preview build. No Gradle daemon or dependency on the Web build.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const sdk = process.env.ANDROID_HOME || join(process.env.LOCALAPPDATA || homedir(), 'Brainstormic', 'android-sdk');
const tools = join(sdk, existsSync(join(sdk, 'build-tools/35.0.0')) ? 'build-tools/35.0.0' : 'android-15');
const platform = join(sdk, existsSync(join(sdk, 'platforms/android-35')) ? 'platforms/android-35' : 'android-35', 'android.jar');
if (!existsSync(platform)) throw Error('请配置 ANDROID_HOME，安装 Android SDK Platform 35 和 Build Tools 35.0.0');
const jdk = process.env.JAVA_HOME || /java.home = (.+)/.exec(
  spawnSync('java', ['-XshowSettings:properties', '-version'], { encoding: 'utf8', windowsHide: true }).stderr
)?.[1];
const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: 'inherit', windowsHide: true });
const java = (tool, ...args) => run(jdk ? join(jdk, 'bin', tool) : tool, ...args);
const android = (tool, ...args) => run(join(tools, tool), ...args);
const hash = data => createHash('sha256').update(data).digest('hex');
mkdirSync('build', { recursive: true });
mkdirSync('release', { recursive: true });
const lib = 'build/zxing-3.5.3.jar';
if (!existsSync(lib)) run('curl', '-fsSL', 'https://repo.maven.apache.org/maven2/com/google/zxing/core/3.5.3/core-3.5.3.jar', '-o', lib);
if (hash(readFileSync(lib)) !== '8d8064c1636fdaef7189dd9055c7d59950a8940a12f2293956446ec3c109fd82') throw Error('ZXing checksum mismatch');
const dir = mkdtempSync('build/apk-');
try {
const classes = join(dir, 'classes');
mkdirSync(classes);
const unsigned = join(dir, 'unsigned.apk');
const aligned = join(dir, 'aligned.apk');
const requestedAbis = (process.env.STORMIC_ANDROID_ABIS || process.env.BRAINSTORMIC_ANDROID_ABIS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
const output = process.env.STORMIC_APK_OUT || process.env.BRAINSTORMIC_APK_OUT || 'release/Stormic-Android-preview.apk';
const stagedAssets = join(dir, 'assets');
mkdirSync(stagedAssets, { recursive: true });
cpSync('assets', stagedAssets, { recursive: true });
cpSync('../src/web/public/markdown.js', join(stagedAssets, 'markdown.js'));
cpSync('../src/web/public/vendor/katex', join(stagedAssets, 'vendor', 'katex'), { recursive: true });
android('aapt2', 'compile', '--dir', 'res', '-o', join(dir, 'res.zip'));
android('aapt2', 'link', '-I', platform, '--manifest', 'AndroidManifest.xml', '-o', unsigned, join(dir, 'res.zip'));
java('javac', '-encoding', 'UTF-8', '-source', '8', '-target', '8', '-bootclasspath', join(tools, 'core-lambda-stubs.jar') + delimiter + platform,
  '-classpath', lib, '-d', classes, ...readdirSync('src').filter(f => f.endsWith('.java')).map(f => join('src', f)));
java('jar', 'cf', join(dir, 'app.jar'), '-C', classes, '.');
java('java', '-cp', join(tools, 'lib/d8.jar'), 'com.android.tools.r8.D8', '--min-api', '26',
  '--lib', platform, '--output', dir, join(dir, 'app.jar'), lib);
const jniSource = 'build/jniLibs';
const nativeArgs = [];
if (existsSync(jniSource)) {
  const abis = readdirSync(jniSource, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => d.name)
    .filter(abi => requestedAbis.length === 0 || requestedAbis.includes(abi));
  const stagedLib = join(dir, 'lib');
  let added = 0;
  for (const abi of abis) {
    const soSrc = join(jniSource, abi, 'libbrainstormic_tsnet.so');
    if (!existsSync(soSrc)) continue;
    mkdirSync(join(stagedLib, abi), { recursive: true });
    cpSync(soSrc, join(stagedLib, abi, 'libbrainstormic_tsnet.so'));
    added += 1;
  }
  if (added > 0) {
    nativeArgs.push('-C', dir, 'lib');
    console.log('Bundling native tsnet ABIs:', abis.join(', '));
  }
}
java('jar', 'uf', unsigned, '-C', dir, 'classes.dex', '-C', dir, 'assets', '-C', '.', 'NOTICE.txt', ...nativeArgs);
android('zipalign', '-p', '4', unsigned, aligned);
const keyDir = join(homedir(), '.android');
mkdirSync(keyDir, { recursive: true });
const key = join(keyDir, 'brainstormic-preview.jks');
if (!existsSync(key)) java('keytool', '-genkeypair', '-keystore', key, '-storepass', 'android', '-keypass', 'android',
  '-alias', 'preview', '-keyalg', 'RSA', '-keysize', '3072', '-validity', '3650', '-dname', 'CN=Stormic Local Preview');
const sign = (...args) => java('java', '-jar', join(tools, 'lib/apksigner.jar'), ...args);
sign('sign', '--ks', key, '--ks-pass', 'pass:android', '--out', output, aligned);
sign('verify', '--verbose', output);
android('zipalign', '-c', '4', output);
console.log(output, hash(readFileSync(output)));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
