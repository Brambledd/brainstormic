// macOS 从 Finder 或 Dock 启动应用时只提供 launchd 的精简环境，PATH 里没有 Homebrew、
// nvm、npm 全局目录，也没有用户在 ~/.zshrc 里导出的 API Key。启动本地服务前向登录 shell 要一份。
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { userInfo } = require('node:os');
const { basename } = require('node:path');

const systemDirs = new Set(['/usr/bin', '/bin', '/usr/sbin', '/sbin']);
const sessionKeys = /^(?:_|SHLVL|PWD|OLDPWD|NODE_OPTIONS|ELECTRON_RUN_AS_NODE|STORMIC_SHELL_\w+)$/;
// 标记本身也是环境变量，输出前先删掉，否则会混进 JSON。
const script = 'const m = process.env.STORMIC_SHELL_MARK; delete process.env.STORMIC_SHELL_MARK; process.stdout.write(m + JSON.stringify(process.env) + m)';

/** 从终端启动时 PATH 已完整，无需再跑一遍用户的 shell 配置。 */
function needsShellEnv(env, platform = process.platform) {
  return platform !== 'win32' && (env.PATH || '').split(':').every(dir => !dir || systemDirs.has(dir));
}

function loginShell(env) {
  if (env.SHELL) return env.SHELL;
  try { return userInfo().shell || '/bin/zsh'; } catch { return '/bin/zsh'; }
}

/** 返回登录 shell 的环境。配置文件报错、卡住或输出异常时返回 undefined。 */
function readShellEnv(node, env, timeoutMs = 5000) {
  return new Promise(resolve => {
    const shell = loginShell(env);
    const mark = '__' + randomUUID() + '__';
    // csh 系只接受单独的 -l，其 rc 文件在非登录模式下也会读取。
    const flags = /^t?csh$/.test(basename(shell)) ? '-ic' : '-ilc';
    // 路径和脚本经环境变量传入，避免各种 shell 的引号差异。
    const child = spawn(shell, [flags, '"$STORMIC_SHELL_NODE" -e "$STORMIC_SHELL_SCRIPT"'], {
      detached: true, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...env, STORMIC_SHELL_NODE: node, STORMIC_SHELL_SCRIPT: script, STORMIC_SHELL_MARK: mark },
    });
    let output = '';
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout.destroy();
      child.unref();
      resolve(value);
    };
    const timer = setTimeout(() => {
      // 连同卡住的 rc 子命令一起结束。
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 已退出 */ }
      finish();
    }, timeoutMs);
    child.once('error', () => finish());
    child.once('close', () => finish());
    child.stdout.setEncoding('utf8').on('data', chunk => {
      output += chunk;
      // rc 文件可能先打印欢迎语，只取两个标记之间的内容。
      const parts = output.split(mark);
      if (parts.length < 3) return;
      try { finish(JSON.parse(parts[1])); } catch { finish(); }
    });
  });
}

function mergeShellEnv(env, shellEnv) {
  const merged = { ...env };
  for (const [key, value] of Object.entries(shellEnv)) if (!sessionKeys.test(key)) merged[key] = value;
  merged.PATH = [...new Set([shellEnv.PATH, env.PATH].flatMap(path => (path || '').split(':')).filter(Boolean))].join(':');
  return merged;
}

module.exports = { needsShellEnv, readShellEnv, mergeShellEnv };
