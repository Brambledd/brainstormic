const { app, BrowserWindow, dialog, session, ipcMain, shell } = require('electron');
const { pathToFileURL } = require('node:url');
const { fork } = require('node:child_process');
const { existsSync, mkdirSync } = require('node:fs');
const { delimiter, dirname, join } = require('node:path');
const { needsShellEnv, readShellEnv, mergeShellEnv } = require('./shell-env.cjs');

const isMac = process.platform === 'darwin';
const isWindows = process.platform === 'win32';

// Electron derives userData from productName. Keep the previous profile on upgrade.
if (!app.commandLine.hasSwitch('user-data-dir')) {
  const previousProfile = join(dirname(app.getPath('userData')), 'Brainstormic');
  if (existsSync(previousProfile)) {
    app.setPath('userData', previousProfile);
    app.setPath('sessionData', previousProfile);
  }
}

let window;
let backend;
let closing = false;
let exiting = false;
let connecting = false;
let linuxWindow;
let linuxService;

function finish(error) {
  if (exiting) return;
  exiting = true;
  if (backend?.connected) backend.disconnect();
  linuxService?.stop();
  if (error) dialog.showErrorBox('Stormic 无法运行', error);
  app.exit(error ? 1 : 0);
}

function requestClose(event) {
  if (exiting) return;
  event.preventDefault();
  if (linuxWindow) return linuxWindow.close();
  if (connecting) return;
  if (closing) return;
  closing = true;
  if (backend?.connected) backend.send({ type: 'close' });
  else finish();
}

function createWindow(url, token, distro) {
  const isolated = session.fromPartition(distro ? 'brainstormic-wsl-' + distro : 'brainstormic-room');
  isolated.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  isolated.setPermissionCheckHandler(() => false);
  // Only the app's own top-level page can talk to this process's private server.
  isolated.webRequest.onBeforeSendHeaders((details, callback) => {
    if (!details.url.startsWith(url + '/') || win.isDestroyed() || details.webContentsId !== win.webContents.id ||
        details.frame?.parent || details.resourceType === 'subFrame') {
      return callback({ cancel: true });
    }
    details.requestHeaders['X-Brainstormic-Desktop'] = token;
    callback({ requestHeaders: details.requestHeaders });
  });
  const win = new BrowserWindow({
    ...(distro && { parent: window, modal: true }),
    width: 1400, height: 920, minWidth: 760, minHeight: 560,
    title: 'Stormic', backgroundColor: '#fafaf9', show: false,
    webPreferences: {
      session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
      preload: join(__dirname, 'preload.cjs'),
      additionalArguments: distro ? ['--brainstormic-wsl=' + distro] : [],
      webviewTag: false, devTools: !app.isPackaged,
    },
  });
  win.removeMenu();
  win.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    try {
      const parsed = new URL(targetUrl);
      if (parsed.protocol === 'https:' && (parsed.hostname === 'login.tailscale.com' || parsed.hostname.endsWith('.tailscale.com'))) {
        void shell.openExternal(targetUrl);
      }
    } catch { /* ignore */ }
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  if (distro) {
    win.on('page-title-updated', event => event.preventDefault());
    win.setTitle('Stormic · WSL · ' + distro);
  } else {
    win.on('close', event => {
      if (!isMac || closing || exiting) return requestClose(event);
      // macOS 关闭窗口后应用留在 Dock，任务继续运行。⌘Q 才退出。
      event.preventDefault();
      require('./mac.cjs').hideWindow(win);
    });
  }
  return win;
}

function fromWindow(event, win) {
  return win && !win.isDestroyed() && event.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame;
}

function checkWindowsIdle() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      backend.off('message', receive);
      reject(Error('无法确认 Windows 任务状态，请稍后重试。'));
    }, 5000);
    function receive(message) {
      if (message.type !== 'wsl-check') return;
      clearTimeout(timer);
      backend.off('message', receive);
      if (message.busy) reject(Error('请先等待 Windows 任务结束或停止任务，再连接 WSL。'));
      else resolve();
    }
    backend.on('message', receive);
    backend.send({ type: 'check-wsl' });
  });
}

function bindEnvironments(entry, { listDistros, startWsl }) {
  ipcMain.handle('list-wsl', async event => {
    if (!fromWindow(event, window) || linuxWindow || closing) return { error: '当前无法列出发行版。' };
    try {
      return { names: await listDistros() };
    } catch (error) {
      return { error: error.message };
    }
  });
  ipcMain.on('return-to-windows', event => {
    if (fromWindow(event, linuxWindow)) linuxWindow.close();
  });
  ipcMain.handle('connect-wsl', async (event, name) => {
    if (!fromWindow(event, window) || connecting || linuxWindow || closing) return { error: '当前无法切换环境。' };
    connecting = true;
    window.setEnabled(false);
    let returning = false;
    try {
      await checkWindowsIdle();
      linuxService = await startWsl(name, entry, () => {
        returning = false;
        void dialog.showMessageBox(linuxWindow, {
          message: '请先停止讨论或等待 WSL 任务完成，再返回 Windows。', buttons: ['继续使用 WSL'],
        });
      }, code => {
        linuxWindow?.destroy();
        linuxWindow = linuxService = undefined;
        if (exiting) return;
        window.setEnabled(true);
        window.focus();
        if (!connecting && (!returning || code !== 0)) {
          void dialog.showMessageBox(window, { message: 'WSL 连接中断，已返回 Windows。请检查发行版后重新连接。' });
        }
      });
      const win = linuxWindow = createWindow(linuxService.url, linuxService.token, name);
      win.on('close', event => {
        event.preventDefault();
        if (returning) return;
        returning = true;
        linuxService.close();
      });
      await win.loadURL(linuxService.url);
      win.show();
      return { ok: true };
    } catch (error) {
      linuxService?.stop();
      if (!exiting) window.setEnabled(true);
      return { error: error.message };
    } finally {
      connecting = false;
    }
  });
}

async function start() {
  const dir = join(app.isPackaged ? process.resourcesPath : join(__dirname, '..', 'build'), 'backend');
  const web = join(dir, 'dist', 'web');
  if (isWindows) {
    bindEnvironments(join(web, 'wsl-worker.js'), await import(pathToFileURL(join(web, 'wsl.js')).href));
  }
  const cwd = join(app.getPath('userData'), '讨论室');
  mkdirSync(cwd, { recursive: true });
  const node = join(dir, 'runtime', isWindows ? 'node.exe' : 'node');
  let env = { ...process.env };
  if (needsShellEnv(env)) {
    const shellEnv = await readShellEnv(node, env);
    if (exiting) return;
    if (shellEnv) env = mergeShellEnv(env, shellEnv);
  }
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;
  // Windows environment keys are case insensitive, including Path/PATH.
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH';
  env[pathKey] = join(dir, 'runtime') + delimiter + (env[pathKey] || '');
  backend = fork(join(dir, 'backend.mjs'), [], {
    cwd, env, execPath: node, execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
  });
  const timeout = setTimeout(() => finish('本地服务启动超时，请重新打开应用。'), 30000);
  backend.on('error', error => finish(error.message));
  backend.on('exit', code => {
    clearTimeout(timeout);
    finish(closing && code === 0 ? undefined :
      '本地服务意外退出，请检查应用文件和用户配置。\n' + app.getPath('userData'));
  });
  backend.on('message', async message => {
    if (message.type === 'ready') {
      clearTimeout(timeout);
      if (!closing) {
        window = createWindow(message.url, message.token);
        window.once('ready-to-show', () => window.show());
        window.loadURL(message.url).catch(error => finish(error.message));
      }
    } else if (message.type === 'busy') {
      closing = false;
      if (!window.isVisible()) window.show();
      await dialog.showMessageBox(window, {
        type: 'info', buttons: ['返回讨论室'], title: '仍有任务在运行',
        message: '请先停止讨论或等待文件操作完成，再退出 Stormic。',
      });
    } else if (message.type === 'pick' && !closing) {
      try {
        const result = await dialog.showOpenDialog(window, {
          title: '选择工作区文件夹', properties: ['openDirectory', 'createDirectory'],
        });
        if (backend.connected) backend.send({ type: 'folder', id: message.id, path: result.filePaths[0] ?? null });
      } catch {
        if (backend.connected) backend.send({ type: 'folder', id: message.id, failed: true });
      }
    } else if (message.type === 'pick-cli' && !closing) {
      try {
        const filters = isWindows
          ? [
              { name: 'CLI 可执行文件', extensions: ['exe', 'cmd', 'bat', 'mjs', 'cjs', 'js'] },
              { name: '所有文件', extensions: ['*'] },
            ]
          : undefined;
        const result = await dialog.showOpenDialog(window, {
          title: '选择本地 CLI 可执行文件',
          // macOS 默认隐藏 ~/.local 等目录，并把 Homebrew 的符号链接换成带版本号的真实路径。
          properties: ['openFile', ...(isMac ? ['showHiddenFiles', 'noResolveAliases'] : [])],
          ...(filters ? { filters } : {}),
        });
        if (backend.connected) backend.send({ type: 'cli-file', id: message.id, path: result.filePaths[0] ?? null });
      } catch {
        if (backend.connected) backend.send({ type: 'cli-file', id: message.id, failed: true });
      }
    } else if (message.type === 'reveal-file' && !closing && typeof message.path === 'string') {
      try {
        shell.showItemInFolder(message.path);
        if (backend.connected) backend.send({ type: 'revealed', id: message.id });
      } catch {
        if (backend.connected) backend.send({ type: 'revealed', id: message.id, failed: true });
      }
    }
  });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  if (isWindows) app.setAppUserModelId('com.brainstormic.desktop');
  app.on('second-instance', () => {
    const active = linuxWindow || window;
    if (active?.isMinimized()) active.restore();
    if (isMac) active?.show();
    active?.focus();
  });
  app.on('activate', () => window?.show());
  app.on('before-quit', requestClose);
  app.whenReady().then(() => {
    if (isMac) require('./mac.cjs').installMenu(app.name, !app.isPackaged);
    return start();
  }).catch(error => finish(error.message));
}
