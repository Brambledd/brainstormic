import { createHash } from 'node:crypto';
import type { WorkspaceSnapshot } from './checkpoint.js';

const marker = '\n<commit-notes>';
export const noteInstruction = '\n若实际修改了文件，在正常回复后另起一行附加 <commit-notes>[{"files":["仓库相对路径"],"summary":"动词开头的具体改动"}]</commit-notes>。按独立功能分组，仅列本轮改动，不含验证结果。未修改则省略。';

export function visibleReply(text: string, offset = 0) {
  const start = text.indexOf(marker, offset);
  if (start >= 0) return text.slice(0, start);
  // A streaming chunk can end anywhere inside the marker.
  for (let i = marker.length - 1; i > 0; i--) {
    if (text.endsWith(marker.slice(0, i))) return text.slice(0, -i);
  }
  return text;
}

export function parseNotes(text: string) {
  const notes: { summary: string; files: string[] }[] = [];
  const start = text.lastIndexOf(marker);
  if (start < 0 || text.length - start > 4096 || !text.endsWith('</commit-notes>')) return { content: text, notes };
  const content = text.slice(0, start).trimEnd();
  try {
    const data = JSON.parse(text.slice(start + marker.length, -'</commit-notes>'.length));
    if (Array.isArray(data)) for (const item of data.slice(0, 12)) {
      if (typeof item?.summary !== 'string' || !item.summary.trim() || item.summary.length > 80 ||
          /[\x00-\x1f]/.test(item.summary) || !Array.isArray(item.files) || !item.files.length ||
          !item.files.every((p: unknown) => typeof p === 'string' && p.length > 0)) continue;
      notes.push({ summary: item.summary.trim(), files: item.files });
    }
  } catch { /* Invalid metadata never blocks delivery. */ }
  return { content, notes };
}

function blobIds(buf?: Buffer) {
  if (!buf) return ['0'.repeat(40)];
  const hash = (data: Buffer) => createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex');
  const ids = [hash(buf)];
  if (buf.includes('\r\n')) ids.push(hash(Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')));
  return ids;
}

export function bindNotes(notes: ReturnType<typeof parseNotes>['notes'], pre: WorkspaceSnapshot, post: WorkspaceSnapshot) {
  const changed = (path: string) => pre.entries.get(path)?.sha1 !== post.entries.get(path)?.sha1;
  const cache = new Map<string, { path: string; before: string[]; after: string[] }>();
  return notes.filter(n => n.files.every(p => changed(p) && !pre.skipped.includes(p) && !post.skipped.includes(p)))
    .map(n => ({ summary: n.summary, files: n.files.map(path => {
      if (!cache.has(path)) cache.set(path, { path, before: blobIds(pre.entries.get(path)?.content),
        after: blobIds(post.entries.get(path)?.content) });
      return cache.get(path)!;
    }) }));
}
