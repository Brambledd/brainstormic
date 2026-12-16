import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveSafeWorktreePath } from '../core/git/status.js';
import { RequestError } from './workspace-runtime.js';

const MAX_BYTES = 8 * 1024 * 1024;
const restricted = /(^|\/)(?:\.git|\.ssh|\.env(?:\.[^/]*)?|\.npmrc|\.netrc|brainstormic\.config\.json|\.brainstormic\/(?:sessions|runtime|checkpoints))(?:\/|$)|\.(?:pem|key|pfx)$/i;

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
