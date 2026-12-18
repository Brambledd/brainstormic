const { app, BrowserWindow, dialog, session } = require('electron');
const { fork } = require('node:child_process');
const { mkdirSync } = require('node:fs');
const { join } = require('node:path');

let window;
let backend;
let closing = false;
let exiting = false;

function finish(error) {
  if (exiting) return;
  exiting = true;
  if (backend?.connected) backend.disconnect();
  if (error) dialog.showErrorBox('Brainstormic 无法运行', error);
  app.exit(error ? 1 : 0);
}

function requestClose(event) {
  if (exiting) return;
  event.preventDefault();
  if (closing) return;
  closing = true;
  if (backend?.connected) backend.send({ type: 'close' });
  else finish();
}

async function createWindow(url, token) {
  const isolated = session.fromPartition('brainstormic-room');
  isolated.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  isolated.setPermissionCheckHandler(() => false);
  // Only the app's own top-level page can talk to this process's private server.
  isolated.webRequest.onBeforeSendHeaders((details, callback) => {
    if (!details.url.startsWith(url + '/') || details.webContentsId !== window?.webContents.id ||
        details.frame?.parent || details.resourceType === 'subFrame') {
      return callback({ cancel: true });
    }
    details.requestHeaders['X-Brainstormic-Desktop'] = token;
    callback({ requestHeaders: details.requestHeaders });
  });
  window = new BrowserWindow({
    width: 1400, height: 920, minWidth: 760, minHeight: 560,
    title: 'Brainstormic', backgroundColor: '#fafaf9', show: false,
    webPreferences: {
      session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
      webviewTag: false, devTools: !app.isPackaged,
    },
  });
  window.removeMenu();
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.on('close', requestClose);
  window.once('ready-to-show', () => window.show());
  await window.loadURL(url);
}

async function start() {
  const dir = join(app.isPackaged ? process.resourcesPath : join(__dirname, 'build'), 'backend');
  const cwd = join(app.getPath('userData'), '讨论室');
  mkdirSync(cwd, { recursive: true });
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;
  // Windows environment keys are case insensitive, including Path/PATH.
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'Path';
  env[pathKey] = join(dir, 'runtime') + ';' + (env[pathKey] || '');
  backend = fork(join(dir, 'backend.mjs'), [], {
    cwd, env, execPath: join(dir, 'runtime', 'node.exe'), execArgv: [],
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
      if (!closing) createWindow(message.url, message.token).catch(error => finish(error.message));
    } else if (message.type === 'busy') {
      closing = false;
      await dialog.showMessageBox(window, {
        type: 'info', buttons: ['返回讨论室'], title: '仍有任务在运行',
        message: '请先停止讨论或等待文件操作完成，再退出 Brainstormic。',
      });
    } else if (message.type === 'pick' && !closing) {
      try {
        const result = await dialog.showOpenDialog(window, {
          title: '选择工作区文件夹', properties: ['openDirectory'],
        });
        if (backend.connected) backend.send({ type: 'folder', id: message.id, path: result.filePaths[0] ?? null });
      } catch {
        if (backend.connected) backend.send({ type: 'folder', id: message.id, failed: true });
      }
    }
  });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.setAppUserModelId('com.brainstormic.desktop');
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.on('before-quit', requestClose);
  app.whenReady().then(start).catch(error => finish(error.message));
}
