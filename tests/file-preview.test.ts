import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readPreviewFile } from '../src/web/file-preview.js';
import { renderMarkdown } from '../src/web/public/markdown.js';

describe('agent file references', () => {
  it('turns visualization markers into opt-in HTML previews only in agent prose', () => {
    const marker = (path: string) => `\uE200visualize\uE202${JSON.stringify({ path, mode: 'wide' })}\uE201`;
    const path = 'E:/brainstormic/.brainstormic/flow-preview/workflow-studio.html';
    const source = marker(path);
    const render = (s: string) => renderMarkdown(s, { files: true });
    const html = render('原型' + source + '。');
    expect(html).toContain(`data-file-ref="${path}" data-interactive="true"`);
    expect(html).toContain('交互预览 · workflow-studio.html');
    expect(html).not.toContain('visualize');
    expect(html).not.toContain('<iframe');
    expect(render(marker('目录/示例 1 & 2.htm'))).toContain('示例 1 &amp; 2.htm');
    expect(renderMarkdown(source)).not.toContain('data-file-ref');
    for (const s of ['`' + source + '`', '```\n' + source + '\n```', marker('https://example.org/a.html'),
      marker('file.txt'), marker('"><img src=x>.html'), '\uE200visualize\uE202{bad json}\uE201']) {
      expect(render(s)).not.toMatch(/data-file-ref|<img/);
    }
  });

  it('keeps source locations, spaces, quotes and escaped paths intact', () => {
    const html = renderMarkdown([
      '**[源文件](file:///E:/demo/src/a.ts#L53-L60)**、`src/a.ts:12:3`',
      '[图](.brainstormic/示例 (1).png) 以及 E:\\demo\\b.js。',
      '![<img src=x onerror=x>](img/a&b.png)',
    ].join('\n'), { files: true });
    expect(html).toContain('data-file-ref="file:///E:/demo/src/a.ts" data-line="53" data-end="60"');
    expect(html).toContain('data-file-ref="src/a.ts" data-line="12"');
    expect(html).toContain('data-file-ref=".brainstormic/示例 (1).png"');
    expect(html).toContain('data-file-ref="E:\\demo\\b.js"');
    expect(html).toContain('data-file-ref="img/a&amp;b.png"');
    expect(html).not.toContain('<img');
  });

  it('leaves prose, websites, code samples and non-agent messages alone', () => {
    const source = [
      '`state.name` v1.0 https://example.org/a.ts [Web](https://example.com/a.md)',
      '`node scripts/inbox-hook.mjs` Node.js `.jsonl` `~/.codex/config.toml`',
      '[bad](javascript:alert(1)) [bad](data:text/html,foo) [share](//host/share.txt)',
      '```ts', 'const a = "src/a.ts";', '```',
    ].join('\n');
    expect(renderMarkdown(source, { files: true })).not.toContain('data-file-ref');
    expect(renderMarkdown('[说明](README.md)')).not.toContain('data-file-ref');
  });

  it('reads relative, absolute and encoded file URLs but rejects escapes, secrets and special files', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'bs-preview-'));
    const root = join(temp, 'project');
    const sibling = join(temp, 'project-extra');
    const file = join(root, '示例 1.md');
    try {
      await mkdir(root);
      await mkdir(sibling);
      await writeFile(file, '正文');
      await writeFile(join(sibling, 'other.txt'), 'outside');
      await symlink(sibling, join(root, 'alias'), 'junction');
      await writeFile(join(root, 'large.txt'), Buffer.alloc(8 * 1024 * 1024 + 1));
      for (const ref of ['示例 1.md', './示例%201.md', file, pathToFileURL(file).href]) {
        expect((await readPreviewFile(root, ref)).toString()).toBe('正文');
      }
      for (const ref of ['../project-extra/other.txt', '%2e%2e/other.txt', join(sibling, 'other.txt'),
        'alias/other.txt', '.env.local', '.git/config', '.brainstormic/sessions/test.jsonl',
        'brainstormic.config.json', 'a.txt:stream', '\\\\host\\test.txt']) {
        await expect(readPreviewFile(root, ref)).rejects.toMatchObject({ status: 403 });
      }
      await expect(readPreviewFile(root, 'gone.txt')).rejects.toMatchObject({ status: 404 });
      await expect(readPreviewFile(root, 'large.txt')).rejects.toMatchObject({ status: 413 });
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});
