import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const wsl = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe');
const unavailable = '未检测到可用的 WSL。请在 PowerShell 运行 wsl --list --verbose 检查安装和发行版。';

export function parseDistros(buffer: Buffer) {
  const text = buffer.toString(buffer.includes(0) ? 'utf16le' : 'utf8');
  const names = text.replace(/^\uFEFF/, '').split(/[\r\n]+/).map(line => line.trim());
  return [...new Set(names.filter(name =>
    /^[\p{L}\p{N}_][\p{L}\p{N} ._-]{0,127}$/u.test(name) && !/^docker-desktop(?:-data)?$/i.test(name)))];
}

export async function listDistros() {
  try {
    const { stdout } = await promisify(execFile)(wsl, ['--list', '--quiet'], {
      encoding: 'buffer', windowsHide: true, timeout: 6000, maxBuffer: 65536,
    });
    return parseDistros(stdout);
  } catch {
    throw Error(unavailable);
  }
}

// Constant script. Pass the Windows installation path as $1, never as shell source.
const bootstrap = [
  'set -eu',
  'entry=$(wslpath -u "$1") || exit 71',
  'test -r "$entry" || exit 71',
  'export PATH="$HOME/.local/bin:$HOME/.volta/bin:$HOME/.local/share/pnpm:/usr/local/bin:/usr/bin:/bin"',
  'if ! command -v node >/dev/null && test -s "$HOME/.nvm/nvm.sh"; then',
  '  set +u; . "$HOME/.nvm/nvm.sh" >/dev/null; set -u',
  'fi',
  'command -v node >/dev/null || exit 72',
  'node -e "process.exit(parseInt(process.versions.node) >= 20 ? 0 : 1)" || exit 72',
  'exec node "$entry" --wsl',
].join('\n');

export function launchArgs(name: string, entry: string, installed: string[]) {
  if (typeof name !== 'string' || !installed.includes(name)) throw Error('发行版已变化，请重新选择。');
  return ['--distribution', name, '--cd', '/', '--exec', '/bin/sh', '-c', bootstrap, 'brainstormic', entry];
}

// WSL and Windows can allocate the same port. Check the per-launch fingerprint
// through localhost forwarding before sending the private desktop credential.
export async function checkForwarding(url: string, token: string, signal: AbortSignal) {
  const proof = createHash('sha256').update(token).digest('hex');
  for (let i = 0; i < 25 && !signal.aborted; i++) {
    const response = await fetch(url, {
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(800)]),
    }).catch(() => null);
    if (response) {
      await response.body?.cancel();
      if (response.status === 403 && response.headers.get('x-brainstormic-instance') === proof) return;
    }
    await delay(200);
  }
  throw Error('无法连接 WSL 的本地服务，请检查 localhost 转发和端口占用后重试。');
}

export async function startWsl(name: string, entry: string, onBusy: () => void, onExit: (code: number | null) => void) {
  const args = launchArgs(name, entry, await listDistros());
  const child = spawn(wsl, args, {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, WSLENV: '' },
  });
  const controller = new AbortController();
  const lines = createInterface({ input: child.stdout });
  const timeout = setTimeout(() => controller.abort(), 30000);
  const stop = () => child.stdin.end();
  child.stdin.on('error', () => {}); // A distribution may be stopped externally.
  let ready = false;
  try {
    const { url, token } = await new Promise<{ url: string; token: string }>((resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(Error('WSL 启动超时，请检查发行版。')), { once: true });
      child.once('error', () => reject(Error(unavailable)));
      child.once('close', code => {
        if (ready) onExit(code);
        else reject(Error(code === 71 ? 'WSL 无法读取应用目录，请检查 Windows 驱动器挂载。'
          : code === 72 ? '请在所选发行版内安装 Linux 版 Node.js 20 或更高版本。'
          : code === 73 ? '源码版需要在发行版内安装 Node.js 24 或更高版本。'
          : 'WSL 服务启动失败，请检查发行版、Node.js 和用户目录权限。'));
        controller.abort();
      });
      lines.on('line', line => {
        if (line === 'busy' && ready) onBusy();
        const match = /^ready (\d{1,5}) ([a-f0-9]{64})$/.exec(line);
        if (match?.[2] && Number(match[1]) > 0 && Number(match[1]) <= 65535) {
          resolve({ url: 'http://127.0.0.1:' + match[1], token: match[2] });
        }
      });
    });
    await checkForwarding(url, token, controller.signal);
    controller.signal.throwIfAborted();
    ready = true;
    return { url, token, close: () => { child.stdin.write('close\n'); }, stop };
  } catch (error) {
    stop();
    if (child.exitCode === null) child.kill();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
