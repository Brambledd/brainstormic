import { createHash } from 'node:crypto';
import type { WorkspaceSnapshot } from './checkpoint.js';

const OPEN_TAG = '<commit-notes>';
const CLOSE_TAG = '</commit-notes>';
const MAX_NOTES_BYTES = 16_384;
const FENCE_START = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\r\n]*)$/;
const CONTROL_FENCE = /^(?:json|xml)?$/i;

export const noteInstruction = '\n若实际修改了文件，在正常回复后另起一行附加 <commit-notes>[{"files":["仓库相对路径"],"summary":"动词开头的具体改动"}]</commit-notes>。按独立功能分组，仅列本轮改动，不含验证结果。未修改则省略。';

function isLineStart(text: string, index: number): boolean {
  const prevNl = text.lastIndexOf('\n', index - 1);
  return /^ {0,3}$/.test(text.slice(prevNl + 1, index));
}

export function visibleReply(text: string, offset = 0): string {
  // Back up the search window so a newline/tag split across streaming chunks is never missed.
  const searchFrom = Math.max(0, offset - 24);
  let cut = text.length;

  let pos = text.indexOf(OPEN_TAG, searchFrom);
  while (pos >= 0) {
    if (isLineStart(text, pos)) {
      cut = Math.min(cut, pos);
      break;
    }
    pos = text.indexOf(OPEN_TAG, pos + OPEN_TAG.length);
  }

  if (cut === text.length) {
    // A streaming chunk can end on `\n` (or `\r\n`) or anywhere inside `<commit-notes>` on a new line.
    const lastNl = text.lastIndexOf('\n');
    const tailLine = text.slice(lastNl + 1);
    const trimmed = tailLine.replace(/^ {0,3}/, '');
    if (
      (lastNl >= 0 && tailLine.length === 0) ||
      (trimmed.length > 0 && trimmed.length < OPEN_TAG.length && OPEN_TAG.startsWith(trimmed))
    ) {
      cut = Math.max(0, lastNl);
    }
  }

  const prefix = text.slice(0, cut).trimEnd();
  // Hold a possible opening code fence (``` / ```json / ~~~) until the next line disambiguates it.
  const lastLine = prefix.slice(prefix.lastIndexOf('\n') + 1);
  if (/^ {0,3}(?:`+|~+)[ \t]*(?:j(?:s(?:o(?:n)?)?)?|x(?:m(?:l)?)?)?$/i.test(lastLine)) {
    return prefix.slice(0, -lastLine.length).trimEnd();
  }
  return cut < text.length ? prefix : text;
}

export function parseNotes(text: string): { content: string; notes: { summary: string; files: string[] }[] } {
  const notes: { summary: string; files: string[] }[] = [];

  // Find the last line-start `<commit-notes>` block.
  let start = text.lastIndexOf(OPEN_TAG);
  while (start >= 0 && !isLineStart(text, start)) {
    start = text.lastIndexOf(OPEN_TAG, start - 1);
  }
  if (start < 0) return { content: text, notes };

  const end = text.indexOf(CLOSE_TAG, start + OPEN_TAG.length);
  if (end < 0) return { content: text, notes };

  const blockLen = end + CLOSE_TAG.length - start;
  if (blockLen > MAX_NOTES_BYTES) return { content: text, notes };

  let head = text.slice(0, start).trimEnd();
  let tail = text.slice(end + CLOSE_TAG.length);

  // Check whether `<commit-notes>` sits inside a Markdown code fence.
  let outer: { marker: string; language: string; row: number } | undefined;
  const lines = head.split(/\r?\n/);
  for (const [row, line] of lines.entries()) {
    const m = FENCE_START.exec(line);
    if (!m) continue;
    const marker = m[1]!;
    const language = m[2]!.trim();
    if (!outer) outer = { marker, language, row };
    else if (!language && marker.startsWith(outer.marker)) outer = undefined;
  }

  if (outer) {
    // Inside a non-control code block (e.g. ```ts or multi-line doc example): leave untouched.
    if (!CONTROL_FENCE.test(outer.language) || outer.row !== lines.length - 1) {
      return { content: text, notes };
    }
    head = lines.slice(0, -1).join('\n').trimEnd();
    const closeFence = /^[ \t]*\r?\n(?:[ \t]*\r?\n)* {0,3}(`{3,}|~{3,})[ \t]*(?:\r?\n|$)/.exec(tail);
    if (closeFence && closeFence[1]!.startsWith(outer.marker)) {
      tail = tail.slice(closeFence[0].length);
    }
  }

  // Respect explicit prose examples introduced with a colon (e.g., "示例：\n<commit-notes>...").
  if (/(?:示例|举例|样例|例如|模板|example|sample|e\.g\.)[^\n]{0,20}[:：]\s*$/i.test(head)) {
    return { content: text, notes };
  }

  let payload = text.slice(start + OPEN_TAG.length, end).trim();
  const innerFence = /^(`{3,}|~{3,})[ \t]*(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\1$/i.exec(payload);
  if (innerFence) payload = innerFence[2]!.trim();

  try {
    const data = JSON.parse(payload);
    if (Array.isArray(data)) {
      for (const item of data.slice(0, 12)) {
        if (
          typeof item?.summary !== 'string' ||
          !item.summary.trim() ||
          item.summary.length > 80 ||
          /[\x00-\x1f]/.test(item.summary) ||
          !Array.isArray(item.files) ||
          !item.files.length ||
          !item.files.every((p: unknown) => typeof p === 'string' && p.length > 0)
        ) {
          continue;
        }
        notes.push({ summary: item.summary.trim(), files: item.files });
      }
    }
  } catch {
    /* Invalid metadata never blocks delivery, and the tag is still stripped from visible text. */
  }

  const content = [head, tail.trim()].filter(Boolean).join('\n\n').trim();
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
