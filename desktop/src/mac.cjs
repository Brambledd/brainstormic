// macOS 的窗口与菜单习惯。
const { Menu } = require('electron');

/** 没有应用菜单时，⌘C、⌘V、⌘Q 等快捷键在 macOS 上都不会生效。 */
function installMenu(appName, dev) {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: appName, submenu: [
      { role: 'about', label: '关于 ' + appName },
      { type: 'separator' },
      { role: 'services', label: '服务' },
      { type: 'separator' },
      { role: 'hide', label: '隐藏 ' + appName },
      { role: 'hideOthers', label: '隐藏其他' },
      { role: 'unhide', label: '全部显示' },
      { type: 'separator' },
      { role: 'quit', label: '退出 ' + appName },
    ] },
    { label: '编辑', submenu: [
      { role: 'undo', label: '撤销' },
      { role: 'redo', label: '重做' },
      { type: 'separator' },
      { role: 'cut', label: '剪切' },
      { role: 'copy', label: '拷贝' },
      { role: 'paste', label: '粘贴' },
      { role: 'pasteAndMatchStyle', label: '粘贴并匹配样式' },
      { role: 'selectAll', label: '全选' },
    ] },
    { label: '显示', submenu: [
      { role: 'resetZoom', label: '实际大小' },
      { role: 'zoomIn', label: '放大' },
      { role: 'zoomOut', label: '缩小' },
      { type: 'separator' },
      { role: 'togglefullscreen', label: '切换全屏' },
      ...(dev ? [{ role: 'toggleDevTools', label: '开发者工具' }] : []),
    ] },
    { role: 'windowMenu', label: '窗口', submenu: [
      { role: 'minimize', label: '最小化' },
      { role: 'zoom', label: '缩放' },
      { role: 'close', label: '关闭窗口' },
      { type: 'separator' },
      { role: 'front', label: '前置全部窗口' },
    ] },
  ]));
}

/** 直接隐藏全屏窗口会留下一块黑屏，先退出全屏。 */
function hideWindow(win) {
  if (!win.isFullScreen()) return win.hide();
  win.once('leave-full-screen', () => win.hide());
  win.setFullScreen(false);
}

module.exports = { installMenu, hideWindow };
