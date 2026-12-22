const { contextBridge, ipcRenderer } = require('electron');

if (process.isMainFrame) {
  const distro = process.argv.find(arg => arg.startsWith('--brainstormic-wsl='))?.split('=')[1];
  contextBridge.exposeInMainWorld('desktopEnvironment', distro
    ? { distro, returnToWindows: () => ipcRenderer.send('return-to-windows') }
    : {
        list: () => ipcRenderer.invoke('list-wsl'),
        connect: name => ipcRenderer.invoke('connect-wsl', name),
      });
}
