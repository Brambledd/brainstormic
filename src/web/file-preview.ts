import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveSafeWorktreePath } from '../core/git/status.js';
import { RequestError } from './workspace-runtime.js';

const MAX_BYTES = 8 * 1024 * 1024;
const restricted = /(^|\/)(?:\.git|\.ssh|\.env(?:\.[^/]*)?|\.npmrc|\.netrc|(?:brain)?stormic\.config(?:\.[^/]+)?\.json|\.(?:brain)?stormic-.*\.tmp|\.(?:brain)?stormic\/(?:sessions|runtime|checkpoints|config\.json|tsnet))(?:\/|$)|\.(?:pem|key|pfx)$/i;

function workspacePath(root: string, reference: string): string {
  let path: string;
  try {
    if (/^file:/i.test(reference)) {
      if (!/^file:\/\/\/(?![\\/])/i.test(reference)) throw new Error();
      path = fileURLToPath(reference);
    } else {
      path = decodeURIComponent(reference);
    }
  } catch {
    throw new RequestError(400, '文件路径格式不正确。');
  }
  path = path.replace(/\\/g, '/');
  if (process.platform === 'win32') path = path.replace(/^\/([a-z]:\/)/i, '$1');
  if (/^\/\/|[\x00-\x1f]|(?:^|\/)\.\.(?:\/|$)/.test(path) ||
      path.replace(/^[a-z]:\//i, '').includes(':')) {
    throw new RequestError(403, '只允许查看当前工作区内的文件。');
  }
  const rel = relative(root, resolve(root, path)).replace(/\\/g, '/');
  if (!rel || isAbsolute(rel) || restricted.test(rel) || /[. ](?:\/|$)/.test(rel)) {
    throw new RequestError(403, '该路径不在可预览范围内。');
  }
  const safe = resolveSafeWorktreePath(root, rel);
  if (!safe.ok || safe.isSymlink) throw new RequestError(403, '不能预览工作区外的文件或符号链接。');
  return safe.absPath;
}

/** Validate and return the real absolute path of a previewable regular file inside the workspace. */
export async function resolvePreviewFilePath(root: string, reference: string): Promise<string> {
  const path = workspacePath(root, reference);
  try {
    const stat = await lstat(path, { bigint: true });
    if (!stat.isFile()) throw new RequestError(400, '请选择普通文件。');
    const [realRoot, realFile] = await Promise.all([realpath(root), realpath(path)]);
    const rel = relative(realRoot, realFile).replace(/\\/g, '/');
    if (!rel || isAbsolute(rel) || rel.startsWith('..') || restricted.test(rel)) {
      throw new RequestError(403, '该路径不在可打开范围内。');
    }
    return realFile;
  } catch (err) {
    if (err instanceof RequestError) throw err;
    throw new RequestError(404, '文件不存在、已移动或无法访问。');
  }
}

// Fixed PowerShell helper calling Win32 SHOpenFolderAndSelectItems (same API as
// Electron's shell.showItemInFolder). The target path arrives via UTF-8 stdin so
// commas, percent signs, quotes and Unicode paths never face explorer.exe CLI
// parsing issues. Because Node spawns PowerShell with windowsHide: true
// (STARTUPINFO.wShowWindow = SW_HIDE), SHOpenFolderAndSelectItems inherits
// SW_HIDE and may create an invisible Explorer window; we explicitly show and
// activate the opened Explorer window via user32 ShowWindow/SetForegroundWindow.
const WINDOWS_REVEAL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$target = [Console]::In.ReadToEnd().Trim()
if (-not $target) { exit 1 }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class WinShellReveal {
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    static extern int SHParseDisplayName(string pszName, IntPtr pbc, out IntPtr ppidl, uint sfgaoIn, out uint psfgaoOut);
    [DllImport("shell32.dll")]
    static extern int SHOpenFolderAndSelectItems(IntPtr pidlFolder, uint cidl, IntPtr apidl, uint dwFlags);
    [DllImport("shell32.dll")]
    static extern void ILFree(IntPtr pidl);
    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);
    public static int Reveal(string path) {
        IntPtr pidl;
        uint attr;
        int hr = SHParseDisplayName(path, IntPtr.Zero, out pidl, 0, out attr);
        if (hr != 0 || pidl == IntPtr.Zero) return hr != 0 ? hr : -1;
        try {
            return SHOpenFolderAndSelectItems(pidl, 0, IntPtr.Zero, 0);
        } finally {
            ILFree(pidl);
        }
    }
}
'@
$shell = $null
$before = @{}
try {
    $shell = New-Object -ComObject Shell.Application
    foreach ($w in @($shell.Windows())) {
        if ($w.HWND) { $before[[string]$w.HWND] = $true }
    }
} catch {}
$hr = [WinShellReveal]::Reveal($target)
if ($hr -ne 0) { exit 2 }
if ($shell) {
    $dirUri = ''
    try {
        $dir = [System.IO.Path]::GetDirectoryName($target)
        if ($dir) { $dirUri = [Uri]::new($dir).AbsoluteUri.TrimEnd('/').ToLowerInvariant() }
    } catch {}
    for ($attempt = 0; $attempt -lt 2; $attempt++) {
        $matched = $false
        try {
            foreach ($w in @($shell.Windows())) {
                $hwndVal = $w.HWND
                if (-not $hwndVal) { continue }
                $u = if ($w.LocationURL) { $w.LocationURL.TrimEnd('/').ToLowerInvariant() } else { '' }
                if (-not $before.ContainsKey([string]$hwndVal) -or ($dirUri -and $u -eq $dirUri)) {
                    $h = [IntPtr]$hwndVal
                    if (-not [WinShellReveal]::IsWindowVisible($h)) {
                        [void][WinShellReveal]::ShowWindow($h, 1)
                    } elseif ([WinShellReveal]::IsIconic($h)) {
                        [void][WinShellReveal]::ShowWindow($h, 9)
                    }
                    [void][WinShellReveal]::SetForegroundWindow($h)
                    $matched = $true
                }
            }
        } catch {}
        if ($matched) { break }
        Start-Sleep -Milliseconds 150
    }
}
`;

/**
 * Return whether a normalized Windows file path is safe to pass directly to
 * `explorer.exe /select,"<path>"` (faster and natively visible without spawning
 * PowerShell). Paths with commas, quotes, or percent signs fall back to
 * Win32 SHOpenFolderAndSelectItems via PowerShell stdin.
 */
export function canUseWindowsExplorerSelect(winPath: string): boolean {
  return Boolean(winPath) && !/[\x00-\x1f,"%]/u.test(winPath);
}

function revealOnWindowsViaShellApi(filePath: string): Promise<void> {
  const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from(WINDOWS_REVEAL_SCRIPT, 'utf16le').toString('base64');
  return new Promise<void>((resolveDone, rejectDone) => {
    const child = execFile(
      ps,
      ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024 },
      (err) => {
        if (err) rejectDone(err);
        else resolveDone();
      },
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(filePath, 'utf8');
  });
}

/** Reveal a verified local workspace file in the host operating system's file manager. */
export async function revealFileInFolder(filePath: string): Promise<void> {
  if (/[\x00-\x1f]/.test(filePath)) {
    throw new RequestError(400, '文件路径包含无法在资源管理器中打开的字符。');
  }
  const launch = (cmd: string, args: string[], opts: { verbatim?: boolean; hide?: boolean } = {}) =>
    new Promise<void>((resolveDone, rejectDone) => {
      const child = spawn(cmd, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: opts.hide ?? false,
        ...(opts.verbatim ? { windowsVerbatimArguments: true } : {}),
      });
      child.once('error', (err) => rejectDone(err));
      child.once('spawn', () => {
        child.unref();
        resolveDone();
      });
    });

  try {
    if (process.platform === 'win32') {
      const winPath = resolve(filePath).replace(/\//g, '\\');
      if (canUseWindowsExplorerSelect(winPath)) {
        try {
          const explorer = join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
          await launch(explorer, [`/select,"${winPath}"`], { verbatim: true, hide: false });
          return;
        } catch {
          // Fall through to Shell API helper if explorer.exe launch fails.
        }
      }
      await revealOnWindowsViaShellApi(winPath);
    } else if (process.platform === 'darwin') {
      await launch('open', ['-R', filePath]);
    } else {
      await launch('xdg-open', [dirname(filePath)]);
    }
  } catch {
    throw new RequestError(500, '无法调用系统文件管理器在目录中打开。');
  }
}

/** Read only a bounded regular file. Never serve workspace files as web assets. */
export async function readPreviewFile(root: string, reference: string): Promise<Buffer> {
  const path = workspacePath(root, reference);
  try {
    const before = await lstat(path, { bigint: true });
    if (!before.isFile()) throw new RequestError(400, '请选择普通文件。');
    if (before.size > MAX_BYTES) throw new RequestError(413, '文件超过 8 MiB，请在本地查看。');
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const current = await file.stat({ bigint: true });
      const rel = relative(await realpath(root), await realpath(path)).replace(/\\/g, '/');
      if (!current.isFile() || current.dev !== before.dev || current.ino !== before.ino ||
          isAbsolute(rel) || rel.startsWith('..') || restricted.test(rel)) {
        throw new RequestError(403, '文件路径已变更，请重新选择。');
      }
      const buffer = Buffer.alloc(Number(before.size));
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      return buffer.subarray(0, offset);
    } finally {
      await file.close();
    }
  } catch (err) {
    if (err instanceof RequestError) throw err;
    throw new RequestError(404, '文件不存在、已移动或无法读取。');
  }
}
