import { dataDirName } from './brand.js';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterSeq, type RoomSnapshot } from './timeline.js';
import type { MessageImage } from './types.js';

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGES = 4;
export class ImageInputError extends Error {}
export type UploadedImage = MessageImage & { readonly bytes: Buffer };

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// Only raster formats with matching headers and container boundaries. The
// browser also decodes the image before sending it.
function format(bytes: Buffer): MessageImage['mime'] | undefined {
  if (bytes.length < 32) return;
  if (bytes.toString('hex', 0, 8) === '89504e470d0a1a0a' && bytes.readUInt32BE(8) === 13 &&
      bytes.toString('latin1', 12, 16) === 'IHDR' && bytes.includes('IDAT') &&
      bytes.subarray(-12).toString('hex') === '0000000049454e44ae426082') return 'image/png';
  if (bytes.readUIntBE(0, 3) === 0xffd8ff && bytes.includes(Buffer.from([0xff, 0xda])) &&
      bytes.readUInt16BE(bytes.length - 2) === 0xffd9) return 'image/jpeg';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.readUInt32LE(4) === bytes.length - 8 &&
      /^WEBPVP8[ LX]$/.test(bytes.toString('latin1', 8, 16))) return 'image/webp';
}

export function parseImages(input: unknown): UploadedImage[] {
  if (!Array.isArray(input) || !input.length || input.length > MAX_IMAGES) {
    throw new ImageInputError('每条消息可附 1 至 4 张图片。');
  }
  let total = 0;
  return input.map(value => {
    const header = typeof value === 'string' && /^data:image\/(png|jpeg|webp);base64,/.exec(value);
    if (!header) throw new ImageInputError('仅支持 PNG、JPEG 和 WebP 图片。');
    const encoded = value.slice(header[0].length);
    const bytes = Buffer.from(encoded, 'base64');
    total += bytes.length;
    if (bytes.length > MAX_IMAGE_BYTES || total > MAX_TOTAL_BYTES) {
      throw new ImageInputError('每张图片最大 5 MB，合计最大 8 MB。');
    }
    const mime = format(bytes);
    if (!mime || mime !== 'image/' + header[1] || bytes.toString('base64') !== encoded) {
      throw new ImageInputError('图片内容无效或与声明的格式不符。');
    }
    return { hash: hash(bytes), mime, size: bytes.length, bytes };
  });
}

// Forked sessions share immutable blobs. Never use filenames or paths from
// the request, and recheck references loaded from project-local journals.
export function imagePath(root: string, image: MessageImage): string {
  if (!/^[a-f0-9]{64}$/.test(image.hash) || !['image/png', 'image/jpeg', 'image/webp'].includes(image.mime)) {
    throw new Error('图片引用无效。');
  }
  return join(root, dataDirName(root), 'images', image.hash + '.' + image.mime.slice(6));
}

function checkDirectory(root: string, create: boolean) {
  let dir = root;
  for (const name of [dataDirName(root), 'images']) {
    dir = join(dir, name);
    if (create && !existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw new Error('图片目录不可用。');
  }
}

export function readImage(root: string, image: MessageImage) {
  try {
    checkDirectory(root, false);
    const path = imagePath(root, image);
    const stat = lstatSync(path);
    if (stat.isFile() && stat.size === image.size && stat.size <= MAX_IMAGE_BYTES) {
      const bytes = readFileSync(path);
      if (hash(bytes) === image.hash && format(bytes) === image.mime) return { ...image, path, bytes };
    }
  } catch { /* Do not expose local paths to the client. */ }
  throw new Error('图片已丢失或被修改，请重新上传。');
}

export function saveImages(root: string, images: readonly UploadedImage[]): MessageImage[] {
  checkDirectory(root, true);
  return images.map(({ bytes, ...image }) => {
    const path = imagePath(root, image);
    if (existsSync(path)) readImage(root, image);
    else writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
    return image;
  });
}

export function imageInstructions(paths: string[]) {
  return '\n\n[用户附图] 请读取以下图片，若无法查看请明确告知用户。\n' + paths.join('\n');
}

// Restrict image delivery to a direct request or unread notes for this agent.
// Historical context, quotes and automatic mentions do not grant a new
// provider access to the original bytes.
export function turnImages(root: string, snapshot: RoomSnapshot, agentId: string, seqs: readonly number[]) {
  const { messages, view } = snapshot;
  const refs = seqs.flatMap(seq => {
    const index = view.ordered ? afterSeq(messages, view.end, seq - 1) : messages.findIndex(m => m.seq === seq);
    const message = messages[index];
    return index < view.end && message?.seq === seq && message.role === 'user' &&
      message.targets?.includes(agentId) ? message.images ?? [] : [];
  });
  if (refs.length > MAX_IMAGES || refs.reduce((n, image) => n + image.size, 0) > MAX_TOTAL_BYTES) {
    throw new Error('本轮纸条合计图片过多，请分批重发。');
  }
  return refs.map(image => readImage(root, image));
}
