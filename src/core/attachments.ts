import { dataDirName } from './brand.js';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { afterSeq, type RoomSnapshot } from './timeline.js';
import type { MessageAttachment } from './types.js';

export const MAX_ATTACHMENTS = 6;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_INLINE_TEXT_PER_FILE = 16 * 1024;
const MAX_INLINE_TEXT_TOTAL = 32 * 1024;

export class AttachmentInputError extends Error {}

export type UploadedAttachment = MessageAttachment & { readonly bytes: Buffer };

export interface ResolvedAttachment extends MessageAttachment {
  readonly path: string;
  readonly bytes: Buffer;
}

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export function sanitizeAttachmentName(raw: unknown): string {
  if (typeof raw !== 'string') return 'attachment';
  const base = raw
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    ?.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '')
    .trim();
  if (!base || base === '.' || base === '..') return 'attachment';
  return base.length > 120 ? base.slice(0, 120) : base;
}

function safeStorageExt(name: string): string {
  const raw = extname(name).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(raw) ? raw : '.bin';
}

function sanitizeMime(raw: unknown): string {
  if (typeof raw !== 'string') return 'application/octet-stream';
  const clean = raw.split(';')[0]?.trim().toLowerCase() ?? '';
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/.test(clean)
    ? clean
    : 'application/octet-stream';
}

export function looksLikeUtf8Text(bytes: Buffer): boolean {
  if (bytes.length === 0) return true;
  const sample = bytes.subarray(0, Math.min(bytes.length, 8192));
  let suspicious = 0;
  for (let i = 0; i < sample.length; i += 1) {
    const b = sample[i]!;
    if (b === 0) return false;
    if (b < 0x09 || (b > 0x0d && b < 0x20)) suspicious += 1;
  }
  return suspicious / sample.length < 0.05;
}

export function parseAttachments(input: unknown): UploadedAttachment[] {
  if (!Array.isArray(input) || !input.length || input.length > MAX_ATTACHMENTS) {
    throw new AttachmentInputError(`每条消息可附 1 至 ${MAX_ATTACHMENTS} 个文件。`);
  }
  let total = 0;
  return input.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new AttachmentInputError('附件格式无效。');
    }
    const raw = entry as Record<string, unknown>;
    const name = sanitizeAttachmentName(raw.name);
    const mime = sanitizeMime(raw.mime);
    const data = raw.data;
    if (typeof data !== 'string') {
      throw new AttachmentInputError(`附件 ${name} 缺少文件内容。`);
    }
    const base64 = data.startsWith('data:')
      ? data.slice(data.indexOf(',') + 1)
      : data;
    if (!base64 && raw.size !== 0) {
      throw new AttachmentInputError(`附件 ${name} 内容为空。`);
    }
    const bytes = Buffer.from(base64, 'base64');
    if (base64.length > 0 && bytes.toString('base64') !== base64.replace(/\s+/g, '')) {
      throw new AttachmentInputError(`附件 ${name} Base64 编码无效。`);
    }
    total += bytes.length;
    if (bytes.length > MAX_ATTACHMENT_BYTES || total > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw new AttachmentInputError('单个文件最大 10 MB，单条消息附件合计最大 20 MB。');
    }
    const ext = safeStorageExt(name);
    const isText = looksLikeUtf8Text(bytes);
    return {
      hash: sha256(bytes),
      name,
      mime,
      size: bytes.length,
      ext,
      isText,
      bytes,
    };
  });
}

function checkDirectory(root: string, create: boolean): void {
  let dir = root;
  for (const seg of [dataDirName(root), 'attachments']) {
    dir = join(dir, seg);
    if (create && !existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw new Error('附件目录不可用。');
  }
}

export function attachmentPath(root: string, file: MessageAttachment): string {
  if (!/^[a-f0-9]{64}$/.test(file.hash)) {
    throw new Error('附件引用无效。');
  }
  const ext = file.ext && /^\.[a-z0-9]{1,10}$/.test(file.ext) ? file.ext : safeStorageExt(file.name);
  return join(root, dataDirName(root), 'attachments', `${file.hash}${ext}`);
}

export function readAttachment(root: string, file: MessageAttachment): ResolvedAttachment {
  try {
    checkDirectory(root, false);
    const path = attachmentPath(root, file);
    const stat = lstatSync(path);
    if (stat.isFile() && stat.size === file.size && stat.size <= MAX_ATTACHMENT_BYTES) {
      const bytes = readFileSync(path);
      if (sha256(bytes) === file.hash) {
        return { ...file, path, bytes };
      }
    }
  } catch {
    /* Do not expose local paths to the client. */
  }
  throw new Error(`附件「${file.name}」已丢失或被修改，请重新上传。`);
}

export function saveAttachments(root: string, files: readonly UploadedAttachment[]): MessageAttachment[] {
  checkDirectory(root, true);
  return files.map(({ bytes, ...meta }) => {
    const path = attachmentPath(root, meta);
    if (existsSync(path)) {
      readAttachment(root, meta);
    } else {
      writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
    }
    return meta;
  });
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Format attachment references for agent prompts:
 * - Local CLI adapters receive verified absolute paths on disk.
 * - Stateless HTTP adapters receive inlined UTF-8 text excerpts (capped safely)
 *   since they cannot read local filesystem paths.
 */
export function attachmentInstructions(files: readonly ResolvedAttachment[], inlineForHttp = false): string {
  if (!files.length) return '';
  if (!inlineForHttp) {
    const lines = files.map(
      (f) => `- ${f.name} (${formatBytes(f.size)}, ${f.mime}) -> ${f.path}`,
    );
    return '\n\n[用户附件] 请按需读取以下用户上传的文件；若无法读取请明确告知用户。\n' + lines.join('\n');
  }

  let budget = MAX_INLINE_TEXT_TOTAL;
  const blocks: string[] = ['\n\n[用户附件] 以下为用户上传的文件内容或摘要：'];
  for (const f of files) {
    const canInline = (f.isText ?? looksLikeUtf8Text(f.bytes)) && budget > 0;
    if (canInline) {
      const raw = f.bytes.toString('utf-8');
      const limit = Math.min(MAX_INLINE_TEXT_PER_FILE, budget);
      const clipped = raw.length > limit ? `${raw.slice(0, limit)}\n...[内容已按预算截断]` : raw;
      budget -= Math.min(raw.length, limit);
      blocks.push(`--- 附件：${f.name} (${formatBytes(f.size)}, ${f.mime}) ---\n${clipped}`);
    } else {
      blocks.push(`- 附件：${f.name} (${formatBytes(f.size)}, ${f.mime}) [二进制文件，当前无本地文件访问工具，无法直接读取字节内容]`);
    }
  }
  return blocks.join('\n\n');
}

export function turnAttachments(
  root: string,
  snapshot: RoomSnapshot,
  agentId: string,
  seqs: readonly number[],
): ResolvedAttachment[] {
  const { messages, view } = snapshot;
  const refs = seqs.flatMap((seq) => {
    const index = view.ordered ? afterSeq(messages, view.end, seq - 1) : messages.findIndex((m) => m.seq === seq);
    const message = messages[index];
    return index < view.end && message?.seq === seq && message.role === 'user' && message.targets?.includes(agentId)
      ? message.attachments ?? []
      : [];
  });
  if (refs.length > MAX_ATTACHMENTS || refs.reduce((n, f) => n + f.size, 0) > MAX_TOTAL_ATTACHMENT_BYTES) {
    throw new Error('本轮纸条合计附件过多，请分批重发。');
  }
  return refs.map((f) => readAttachment(root, f));
}
