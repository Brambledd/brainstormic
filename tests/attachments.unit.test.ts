import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  attachmentInstructions,
  parseAttachments,
  readAttachment,
  sanitizeAttachmentName,
  saveAttachments,
} from '../src/core/attachments.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import type { AdapterInvokeRequest, AgentAdapter, BrainstormConfig } from '../src/core/types.js';
import { startWebServer } from '../src/web/server.js';

const dirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'bs-attach-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const PNG_DATA_URL = 'data:image/png;base64,' + PNG_BASE64;

describe('通用文件附件存储与安全校验', () => {
  it('清洗路径穿越文件名、识别文本与二进制并拒绝符号链接目录和非法输入', () => {
    expect(sanitizeAttachmentName('../../secret/测试报告.csv')).toBe('测试报告.csv');
    expect(sanitizeAttachmentName('..')).toBe('attachment');

    const csvBytes = Buffer.from('id,score\n1,915.2\n', 'utf-8');
    const binBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01, 0x02]);
    const parsed = parseAttachments([
      { name: 'scores.csv', mime: 'text/csv', size: csvBytes.length, data: 'data:text/csv;base64,' + csvBytes.toString('base64') },
      { name: 'spec.pdf', mime: 'application/pdf', size: binBytes.length, data: binBytes.toString('base64') },
    ]);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]!.isText).toBe(true);
    expect(parsed[1]!.isText).toBe(false);

    // Reject excess count & invalid base64
    expect(() => parseAttachments(Array.from({ length: 7 }, (_, i) => ({
      name: `f${i}.txt`, mime: 'text/plain', size: 1, data: 'YQ==',
    })))).toThrow();
    expect(() => parseAttachments([{ name: 'bad.txt', mime: 'text/plain', size: 2, data: '!!!not-base64!!!' }])).toThrow();

    // Reject symlinked attachment directory
    const cwd = tempDir();
    mkdirSync(join(cwd, '.brainstormic'));
    mkdirSync(join(cwd, 'elsewhere'));
    symlinkSync(join(cwd, 'elsewhere'), join(cwd, '.brainstormic', 'attachments'), 'junction');
    expect(() => saveAttachments(cwd, parsed)).toThrow();
  });

  it('本地 CLI 注入绝对路径，无状态 HTTP 适配器内联文本内容并标明二进制文件', () => {
    const cwd = tempDir();
    const textBytes = Buffer.from('const answer = 42;\n', 'utf-8');
    const binBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]);
    const saved = saveAttachments(cwd, parseAttachments([
      { name: 'demo.ts', mime: 'text/typescript', size: textBytes.length, data: textBytes.toString('base64') },
      { name: 'archive.zip', mime: 'application/zip', size: binBytes.length, data: binBytes.toString('base64') },
    ]));
    const resolved = saved.map((a) => readAttachment(cwd, a));

    const cliPrompt = attachmentInstructions(resolved, false);
    expect(cliPrompt).toContain('demo.ts');
    expect(cliPrompt).toContain(resolved[0]!.path);
    expect(cliPrompt).toContain('archive.zip');

    const httpPrompt = attachmentInstructions(resolved, true);
    expect(httpPrompt).toContain('const answer = 42;');
    expect(httpPrompt).toContain('archive.zip');
    expect(httpPrompt).toContain('二进制文件');
  });

  it('Web API 支持单条消息混合上传图片与任意文件，支持安全下载与 Agent 读取', async () => {
    const cwd = tempDir();
    const seenPrompts: string[] = [];
    const seenImageCounts: number[] = [];

    const adapter: AgentAdapter = {
      kind: 'codex',
      capabilities: { supportsReadOnly: true, supportsNativeResume: false },
      async checkAvailable() { return { ok: true }; },
      async *invoke(req: AdapterInvokeRequest) {
        seenPrompts.push(req.prompt);
        seenImageCounts.push(req.images?.length ?? 0);
        yield { type: 'text_delta', text: '已收到图片与文件附件' };
        yield { type: 'done' };
      },
    };

    const config: BrainstormConfig = {
      ...DEFAULT_CONFIG,
      permissionMode: 'full',
      allowEdit: true,
      agents: [{
        id: 'codex',
        name: 'astra',
        adapter: 'codex',
        aliases: ['@codex'],
        role: '工程师',
        enabled: true,
      }],
    };

    const server = await startWebServer({
      cwd,
      host: '127.0.0.1',
      port: 0,
      config,
      adapters: new Map([['codex', adapter]]),
    });

    try {
      const base = server.url;
      const csvContent = 'name,val\nalpha,100\n';
      const uploadRes = await fetch(`${base}/api/message/attachments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '@codex 请检查这两个附件',
          images: [PNG_DATA_URL],
          attachments: [
            {
              name: 'metrics.csv',
              mime: 'text/csv',
              size: Buffer.byteLength(csvContent),
              data: 'data:text/csv;base64,' + Buffer.from(csvContent, 'utf-8').toString('base64'),
            },
          ],
        }),
      });
      expect(uploadRes.status).toBe(202);

      let userMsgId = '';
      for (let i = 0; i < 60; i += 1) {
        const st = await (await fetch(`${base}/api/state`)).json() as {
          isBusy: boolean;
          messages: Array<{ id: string; role: string; attachments?: Array<{ name: string }> }>;
        };
        const userMsg = st.messages.find((m) => m.role === 'user' && m.attachments?.length);
        if (!st.isBusy && userMsg && seenPrompts.length > 0) {
          userMsgId = userMsg.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }

      expect(userMsgId).toBeTruthy();
      expect(seenImageCounts[0]).toBe(1);
      expect(seenPrompts[0]).toContain('metrics.csv');
      expect(seenPrompts[0]).toContain('.brainstormic');

      // Verify safe download endpoint
      const dlRes = await fetch(`${base}/api/attachments/${encodeURIComponent(userMsgId)}/0`);
      expect(dlRes.status).toBe(200);
      expect(dlRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(dlRes.headers.get('content-disposition')).toContain('metrics.csv');
      expect(await dlRes.text()).toBe(csvContent);
    } finally {
      await server.close();
    }
  });
});
