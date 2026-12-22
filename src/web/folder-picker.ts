import { execFile } from 'node:child_process';
import { join } from 'node:path';

// Windows PowerShell 5.1 ships the old tree-only FolderBrowserDialog. Use the
// shell's common item dialog to get Explorer navigation and an address bar.
// This is a fixed script. No request, project or path is interpolated into it.
const windowsPicker = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class WorkspaceFolder {
    [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")]
    class FileOpenDialog {}
    // IFileDialog methods in vtable order. Unused slots are never called.
    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("42F85136-DB7E-439C-85F1-E4075D135FC8")]
    interface IFileDialog {
        [PreserveSig] int Show(IntPtr owner);
        void SetFileTypes(); void SetFileTypeIndex(); void GetFileTypeIndex();
        void Advise(); void Unadvise();
        void SetOptions(uint flags); void GetOptions(out uint flags);
        void SetDefaultFolder(); void SetFolder(); void GetFolder(); void GetCurrentSelection();
        void SetFileName(); void GetFileName();
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string text);
        void SetFileNameLabel();
        void GetResult(out IShellItem result);
    }
    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE")]
    interface IShellItem {
        void BindToHandler(); void GetParent();
        void GetDisplayName(uint kind, [MarshalAs(UnmanagedType.LPWStr)] out string name);
    }
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    public static string Pick() {
        IFileDialog dialog = (IFileDialog)new FileOpenDialog();
        uint flags;
        dialog.GetOptions(out flags);
        dialog.SetOptions(flags | 0x20 | 0x40 | 0x800); // PICKFOLDERS, FORCEFILESYSTEM, PATHMUSTEXIST
        dialog.SetTitle("选择工作区文件夹");
        dialog.SetOkButtonLabel("选择文件夹");
        // Prepare COM and the Explorer controls while the page is idle. EOF
        // (including parent exit) must never open a window.
        if (Console.ReadLine() != "pick") return null;
        int hr = dialog.Show(GetForegroundWindow());
        if (hr == unchecked((int)0x800704C7)) return null;
        Marshal.ThrowExceptionForHR(hr);
        IShellItem item;
        dialog.GetResult(out item);
        string path;
        item.GetDisplayName(0x80058000, out path); // SIGDN_FILESYSPATH
        return path;
    }
}
'@
[Console]::Write([WorkspaceFolder]::Pick())
`;

// Each helper serves exactly one dialog. The only stdin command is a fixed
// wake-up signal. No paths or page input are ever passed to PowerShell.
function prepareWindowsPicker() {
  const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(windowsPicker, 'utf16le').toString('base64')];
  const child = execFile(ps, args, { windowsHide: true, maxBuffer: 256 * 1024 });
  // A restricted PowerShell host can exit before the first click.
  child.stdin?.on('error', () => child.kill());
  const result = new Promise<string | null>((resolve, reject) => {
    let path = '';
    child.stdout?.setEncoding('utf8').on('data', chunk => { path += chunk; });
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0) resolve(path || null);
      else reject(new Error('Folder picker exited'));
    });
  });
  // Warm-up failures should only be reported to a caller requesting a folder.
  void result.catch(() => {});
  const stop = () => { child.kill(); };
  return {
    stop,
    async show(signal: AbortSignal) {
      const timeout = setTimeout(stop, 180_000);
      signal.addEventListener('abort', stop, { once: true });
      try {
        if (signal.aborted) stop();
        else child.stdin?.end('pick\n');
        return await result;
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener('abort', stop);
      }
    },
  };
}

/** At most one standby helper per local server, shared across browser tabs. */
export function createFolderPicker(prepare = process.platform === 'win32' ? prepareWindowsPicker : undefined) {
  let standby: ReturnType<typeof prepareWindowsPicker> | undefined;
  let views = 0;
  let busy = false;
  const warm = () => {
    if (views && !busy && prepare && !standby) standby = prepare();
  };
  return {
    attach() {
      views++;
      warm();
      return () => {
        if (--views === 0) {
          standby?.stop();
          standby = undefined;
        }
      };
    },
    async pick(signal: AbortSignal): Promise<string | null> {
      if (!prepare) return pickOtherFolder(signal);
      busy = true;
      try {
        const helper = standby ?? prepare();
        standby = undefined;
        return await helper.show(signal);
      } finally {
        busy = false;
        warm();
      }
    },
  };
}

async function pickOtherFolder(signal: AbortSignal): Promise<string | null> {
  const run = (file: string, args: string[], cancelCode?: number) =>
    new Promise<string | null>((resolve, reject) => {
      execFile(file, args, { signal, windowsHide: true, timeout: 180_000, maxBuffer: 256 * 1024 },
        (err, stdout) => {
          if (err) {
            if (cancelCode !== undefined && err.code === cancelCode) resolve(null);
            else reject(err);
          } else resolve(stdout.replace(/\r?\n$/, '') || null);
        });
    });
  if (process.platform === 'darwin') {
    return run('/usr/bin/osascript', ['-e', 'try\nreturn POSIX path of (choose folder with prompt "选择工作区文件夹")\non error number -128\nreturn ""\nend try']);
  }
  if (process.platform === 'linux' && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) {
    try {
      return await run('zenity', ['--file-selection', '--directory', '--title=选择工作区文件夹'], 1);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      return run('kdialog', ['--title', '选择工作区文件夹', '--getexistingdirectory'], 1);
    }
  }
  throw new Error('No desktop folder picker');
}

// Fixed Windows file picker script for selecting a local CLI executable.
// Uses COM IFileDialog (modern Explorer dialog with address bar) and sets
// common executable filters. No request or path input is ever interpolated.
const windowsCliFilePicker = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CliFilePicker {
    [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")]
    class FileOpenDialog {}
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct COMDLG_FILTERSPEC {
        [MarshalAs(UnmanagedType.LPWStr)] public string pszName;
        [MarshalAs(UnmanagedType.LPWStr)] public string pszSpec;
    }
    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("42F85136-DB7E-439C-85F1-E4075D135FC8")]
    interface IFileDialog {
        [PreserveSig] int Show(IntPtr owner);
        void SetFileTypes(uint cFileTypes, [MarshalAs(UnmanagedType.LPArray)] COMDLG_FILTERSPEC[] rgFilterSpec);
        void SetFileTypeIndex(uint iFileType);
        void GetFileTypeIndex();
        void Advise(); void Unadvise();
        void SetOptions(uint flags); void GetOptions(out uint flags);
        void SetDefaultFolder(); void SetFolder(); void GetFolder(); void GetCurrentSelection();
        void SetFileName(); void GetFileName();
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string text);
        void SetFileNameLabel();
        void GetResult(out IShellItem result);
    }
    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE")]
    interface IShellItem {
        void BindToHandler(); void GetParent();
        void GetDisplayName(uint kind, [MarshalAs(UnmanagedType.LPWStr)] out string name);
    }
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    public static string Pick() {
        IFileDialog dialog = (IFileDialog)new FileOpenDialog();
        uint flags;
        dialog.GetOptions(out flags);
        // FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_FILEMUSTEXIST
        dialog.SetOptions(flags | 0x40 | 0x800 | 0x1000);
        var filters = new COMDLG_FILTERSPEC[] {
            new COMDLG_FILTERSPEC { pszName = "CLI 可执行文件 (*.exe;*.cmd;*.bat;*.mjs;*.cjs;*.js)", pszSpec = "*.exe;*.cmd;*.bat;*.mjs;*.cjs;*.js" },
            new COMDLG_FILTERSPEC { pszName = "所有文件 (*.*)", pszSpec = "*.*" }
        };
        dialog.SetFileTypes((uint)filters.Length, filters);
        dialog.SetFileTypeIndex(1);
        dialog.SetTitle("选择本地 CLI 可执行文件");
        dialog.SetOkButtonLabel("选择文件");
        int hr = dialog.Show(GetForegroundWindow());
        if (hr == unchecked((int)0x800704C7)) return null;
        Marshal.ThrowExceptionForHR(hr);
        IShellItem item;
        dialog.GetResult(out item);
        string path;
        item.GetDisplayName(0x80058000, out path); // SIGDN_FILESYSPATH
        return path;
    }
}
'@
[Console]::Write([CliFilePicker]::Pick())
`;

export async function pickCliExecutable(signal: AbortSignal): Promise<string | null> {
  if (process.platform === 'win32') {
    const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const args = ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(windowsCliFilePicker, 'utf16le').toString('base64')];
    return new Promise<string | null>((resolve, reject) => {
      const child = execFile(ps, args, { windowsHide: true, timeout: 180_000, maxBuffer: 256 * 1024 }, (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout.replace(/\r?\n$/, '') || null);
      });
      const stop = () => { child.kill(); };
      if (signal.aborted) {
        stop();
      } else {
        signal.addEventListener('abort', stop, { once: true });
        child.once('close', () => signal.removeEventListener('abort', stop));
      }
    });
  }

  const run = (file: string, args: string[], cancelCode?: number) =>
    new Promise<string | null>((resolve, reject) => {
      execFile(file, args, { signal, windowsHide: true, timeout: 180_000, maxBuffer: 256 * 1024 },
        (err, stdout) => {
          if (err) {
            if (cancelCode !== undefined && err.code === cancelCode) resolve(null);
            else reject(err);
          } else resolve(stdout.replace(/\r?\n$/, '') || null);
        });
    });

  if (process.platform === 'darwin') {
    return run('/usr/bin/osascript', ['-e', 'try\nreturn POSIX path of (choose file with prompt "选择本地 CLI 可执行文件")\non error number -128\nreturn ""\nend try']);
  }
  if (process.platform === 'linux' && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) {
    try {
      return await run('zenity', ['--file-selection', '--title=选择本地 CLI 可执行文件'], 1);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      return run('kdialog', ['--title', '选择本地 CLI 可执行文件', '--getopenfilename'], 1);
    }
  }
  throw new Error('No desktop file picker');
}
