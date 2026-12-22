import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../src/web/public/markdown.js';
import { csvOrder, decodePreviewText, parseCsv } from '../src/web/public/modules/csv.js';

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

describe('Markdown file preview', () => {
  const preview = (source: string) => renderMarkdown(source, { filePreview: true });

  it('recognizes Markdown references and preserves source line ranges', () => {
    const html = renderMarkdown('说明.MD guide.markdown [组件](part.mdx#L3-L7)', { files: true });
    expect(html).toContain('data-file-ref="说明.MD"');
    expect(html).toContain('data-file-ref="guide.markdown"');
    expect(html).toContain('data-file-ref="part.mdx" data-line="3" data-end="7"');
  });

  it('renders document structure, tasks, math and copyable code without chat formatting', () => {
    const html = preview([
      '# 进度', '> **说明**', '', '- [x] 已完成', '- [ ] 待办', '',
      '| 版本 | 公式 |', '| --- | --- |', '| ~~旧~~ | $a+b$ |', '',
      '###### 示例', '@作者 `README.md`', '```js', 'const html = "<b>$x$</b>";', '```',
    ].join('\r\n'));
    expect(html).toContain('<h1>进度</h1>');
    expect(html).toContain('<blockquote><strong>说明</strong></blockquote>');
    expect(html).toContain('<input type="checkbox" disabled checked>');
    expect(html).toContain('<input type="checkbox" disabled>');
    expect(html).toContain('<table>');
    expect(html).toContain('<td><del>旧</del></td>');
    expect(html.match(/class="katex"/g)).toHaveLength(1);
    expect(html).toContain('<h6>示例</h6>');
    expect(html).toContain('data-copy-code="0"');
    expect(html).toContain('&lt;b&gt;$x$&lt;/b&gt;');
    expect(html).not.toMatch(/md-mention|data-file-ref/);
  });

  it('only emits web links, without loading images, raw HTML, local files or interactive markers', () => {
    const source = [
      '[文档](https://example.com/?a=1&b=2)', '![流程](https://example.com/image.png)',
      '[本地](file:///example.html) [相对](docs/a.md) `a.ts`',
      '[脚本](javascript:alert(1)) [数据](data:text/html,hello)',
      '<script>alert(1)</script> <img src=x> <iframe src=x></iframe>',
      '\uE200visualize\uE202{"path":"test.html"}\uE201',
    ].join('\n');
    const html = renderMarkdown(source, { filePreview: true, files: true });
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain('href="https://example.com/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer"');
    expect(html).toContain('图片 · 流程');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toMatch(/<img|<script|<iframe|data-file-ref|data-interactive/);
    expect(renderMarkdown(source, { files: true })).not.toContain('<a ');
  });

  it('bounds formula expansion and dense markup without rejecting long plain text', () => {
    expect(() => preview('$a$ '.repeat(6500))).toThrow(RangeError);
    expect(() => preview('|a|b|\n|--|--|\n' + '|1|2|\n'.repeat(9000))).toThrow(RangeError);
    expect(preview('a'.repeat(512 * 1024))).toMatch(/^<p>a+<\/p>$/);
  });
});

describe('CSV file preview', () => {
  it('recognizes CSV and TSV file references and preserves physical line targets', () => {
    const html = renderMarkdown('记录.CSV [表](data.tsv#L2-L3)', { files: true });
    expect(html).toContain('data-file-ref="记录.CSV"');
    expect(html).toContain('data-file-ref="data.tsv" data-line="2" data-end="3"');
  });

  it('uses strict UTF-8 first and limits legacy encoding support to tabular files', () => {
    const sample = 'name\n苹果';
    const gbk = Buffer.from('6e616d650ac6bbb9fb', 'hex');
    expect(decodePreviewText(gbk)).toBeNull();
    expect(decodePreviewText(gbk, { csv: true })).toEqual({ text: sample, encoding: 'GB18030' });
    for (const [bytes, encoding] of [
      [Buffer.from(sample), 'UTF-8'],
      [Buffer.from('\ufeff' + sample), 'UTF-8'],
      [Buffer.from('\ufeff' + sample, 'utf16le'), 'UTF-16LE'],
      [Buffer.from('\ufeff' + sample, 'utf16le').swap16(), 'UTF-16BE'],
    ] as const) {
      expect(decodePreviewText(bytes, { csv: true })).toEqual({ text: sample, encoding });
    }
    expect(decodePreviewText(Buffer.from('a,\0b'), { csv: true })).toBeNull();
    expect(decodePreviewText(Buffer.from('efbbbfc6bbb9fb', 'hex'), { csv: true })).toBeNull();
  });

  it('does not guess a different encoding when the preview ends inside a UTF-8 character', () => {
    const bytes = Buffer.from('名,数\n一,1\n二').subarray(0, -1);
    const decoded = decodePreviewText(bytes, { csv: true, truncated: true });
    expect(decoded).toEqual({ text: '名,数\n一,1\n', encoding: 'UTF-8' });
  });

  it('keeps quoted delimiters, newlines, escaped quotes, trailing empty cells and uneven widths', () => {
    const data = parseCsv('\r\n姓名,说明\r\n"A,B","第一行\r\n""第二行"""\r\n\r\nC\rD, ,\n"",');
    expect(data.header).toEqual(['姓名', '说明']);
    expect(data.width).toBe(3);
    expect(data.rows).toEqual([['A,B', '第一行\r\n"第二行"'], ['C'], ['D', ' ', ''], ['', '']]);
    expect(parseCsv('id\n1\n').rows).toEqual([['1']]);
    expect(parseCsv('x,y').rows).toEqual([]);
  });

  it('supports spreadsheet separators and preserves literal text and formula-like fields', () => {
    expect(parseCsv('sep=;\na;b\n1,5;=1+1').rows).toEqual([['1,5', '=1+1']]);
    expect(parseCsv('"a,b";c\n<script>;2').rows).toEqual([['<script>', '2']]);
    expect(parseCsv('a\tb\nx,y\t"z\tw"', { tsv: true }).rows).toEqual([['x,y', 'z\tw']]);
  });

  it('only includes complete records at the byte cutoff and reports malformed files', () => {
    for (const tail of ['3', '3,', '3,x', '3,"x"', '3,"x\n4', '']) {
      expect(parseCsv('a,b\n1,2\n' + tail, { truncated: true }).rows).toEqual([['1', '2']]);
    }
    expect(parseCsv('a,b', { truncated: true }).error).toContain('没有完整记录');
    expect(parseCsv('a,b\n1,"x').error).toContain('引号未闭合');
    expect(parseCsv('a,b\n1,"x"y').error).toContain('引号后');
  });

  it('bounds dense inputs and reports when the row or column limit applies', () => {
    const wide = parseCsv('x\n' + ','.repeat(9000));
    expect(wide.rows[0]).toHaveLength(256);
    expect(wide.limits).toEqual(['前 256 列']);
    const tall = parseCsv('h\n' + 'v\n'.repeat(50001));
    expect(tall.rows).toHaveLength(50000);
    expect(tall.limits).toEqual(['前 50000 行']);
  });

  it('orders numeric and text columns stably, keeps blanks last and restores the source order', () => {
    const rows = [['A10', '2.5'], ['A2', '-10'], ['A3'], ['A1', '2.50'], ['A5', '100']];
    expect(csvOrder(rows, 1, 1)).toEqual([1, 0, 3, 4, 2]);
    expect(csvOrder(rows, 1, -1)).toEqual([4, 0, 3, 1, 2]);
    expect(csvOrder(rows, 0, 1)).toEqual([3, 1, 2, 4, 0]);
    expect(csvOrder(rows, 1, 0)).toEqual([0, 1, 2, 3, 4]);
    expect(rows[0]).toEqual(['A10', '2.5']);
    const ids = [['9007199254740993'], ['9007199254740992'], ['-9007199254740993'], []];
    expect(csvOrder(ids, 0, 1)).toEqual([2, 1, 0, 3]);
    expect(csvOrder(ids, 0, -1)).toEqual([0, 1, 2, 3]);
  });
});
