import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildClaudeArgs } from '../src/adapters/claude.js';
import { buildCodexInvocationArgs } from '../src/adapters/codex-policy.js';
import { anthropicContent, openAiContent, withImages } from '../src/adapters/image-content.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { parseImages, readImage, saveImages } from '../src/core/images.js';
import type { AdapterInvokeRequest } from '../src/core/types.js';
import { prepareImageFile } from '../src/web/public/image-file.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const url = 'data:image/png;base64,' + png;

it('uses actual image bytes for mislabeled drops and excludes trailing data without re-encoding', async () => {
  const jpeg = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJVAA//Z';
  const webp = 'UklGRkAAAABXRUJQVlA4WAoAAAAQAAAAAAAAAAAAQUxQSAIAAAAAAFZQOCAYAAAAMAEAnQEqAQABAAFAJiWkAANwAP79NmgA';
  for (const [data, actual, declared] of [
    [png, 'image/png', 'image/jpeg'],
    [jpeg, 'image/jpeg', ''],
    [webp, 'image/webp', 'image/png'],
  ] as const) {
    const bytes = Buffer.from(data, 'base64');
    const file = new Blob([bytes, 'trailer'], { type: declared });
    const prepared = await prepareImageFile(file);
    expect(prepared.type).toBe(actual);
    const encoded = Buffer.from(await prepared.arrayBuffer()).toString('base64');
    expect(encoded).toBe(data);
    expect(parseImages(['data:' + prepared.type + ';base64,' + encoded])[0]?.mime).toBe(actual);
    expect(await prepareImageFile(file.slice(0, bytes.length - 1, actual))).toBeNull();
  }
  expect(await prepareImageFile(new Blob(['<svg/>'], { type: 'image/png' }))).toBeNull();
});

it('rejects spoofed types, truncated files, excess uploads and redirected storage', () => {
  for (const bad of [[url.slice(0, -8)], [url.replace('png', 'jpeg')], ['data:image/svg+xml;base64,' + png],
    ['data:image/png;base64,PHN2Zz4='], [url, url, url, url, url], ['data:image/png;base64,' + 'A'.repeat(7_000_000)]]) {
    expect(() => parseImages(bad)).toThrow();
  }
  const cwd = mkdtempSync(join(tmpdir(), 'bs-images-'));
  try {
    mkdirSync(join(cwd, '.brainstormic'));
    mkdirSync(join(cwd, 'other'));
    symlinkSync(join(cwd, 'other'), join(cwd, '.brainstormic', 'images'), 'junction');
    expect(() => saveImages(cwd, parseImages([url]))).toThrow();
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

it('formats the latest user turn for native CLI and API image input', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'bs-images-'));
  try {
    const refs = saveImages(cwd, parseImages([url, url]));
    expect(refs[0]).toEqual(refs[1]);
    const image = readImage(cwd, refs[0]!);
    const req: AdapterInvokeRequest = {
      cwd, images: [image], prompt: '查看', agent: DEFAULT_CONFIG.agents[0]!, permissionMode: 'read-only',
      allowEdit: false, timeoutMs: 5000, signal: new AbortController().signal,
    };
    for (const sessionId of [undefined, 'native-thread']) {
      expect(buildCodexInvocationArgs({ ...req, sessionId }, { isGitRepo: true })).toContain('--image=' + image.path);
    }
    expect(buildClaudeArgs(req)).toContain('--input-format');
    const messages = [{ role: 'system', content: '规则' }, { role: 'user', content: '查看' }];
    expect(withImages(messages, req.images, openAiContent).at(-1)?.content).toEqual([
      { type: 'image_url', image_url: { url } }, { type: 'text', text: '查看' },
    ]);
    expect(withImages(messages, req.images, anthropicContent).at(-1)?.content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }, { type: 'text', text: '查看' },
    ]);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
