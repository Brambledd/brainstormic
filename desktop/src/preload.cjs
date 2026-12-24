const { contextBridge, ipcRenderer } = require('electron');

// WSL 只存在于 Windows。其他平台不暴露这个对象，页面就不会显示切换入口。
if (process.isMainFrame && process.platform === 'win32') {
  const distro = process.argv.find(arg => arg.startsWith('--brainstormic-wsl='))?.split('=')[1];
  contextBridge.exposeInMainWorld('desktopEnvironment', distro
    ? { distro, returnToWindows: () => ipcRenderer.send('return-to-windows') }
    : {
        list: () => ipcRenderer.invoke('list-wsl'),
        connect: name => ipcRenderer.invoke('connect-wsl', name),
      });
}
