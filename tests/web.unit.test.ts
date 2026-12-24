import { expect, it } from 'vitest';
import { deriveSessionTitle, deriveTitleFromMessages, summarizeTokenBreakdown } from '../src/core/store.js';
import { renderLiveText, renderMarkdown } from '../src/web/public/markdown.js';

it('marks complete Mermaid fences in messages and keeps the source literal for copying', () => {
  const source = [
    '``` Mermaid  ', 'graph LR', 'A["<b>$x$</b>"] --> B[README.md]', '```',
    '```js', 'graph LR', '```',
    '```mermai', 'sequenceDiagram', 'A->>B: Hi', '```',
  ].join('\r\n');
  const html = renderMarkdown(source, { files: true });
  expect(html.match(/data-mermaid/g)).toHaveLength(2);
  expect(html).toContain('A[&quot;&lt;b&gt;$x$&lt;/b&gt;&quot;] --&gt; B[README.md]');
  expect(html).not.toMatch(/katex|data-file-ref|<b>/);
  expect(html.match(/data-copy-code=/g)).toHaveLength(3);
  expect(renderMarkdown(source, { filePreview: true })).not.toContain('data-mermaid');
  const partial = '```mermaid\ngraph TD\nA-->B';
  expect(renderMarkdown(partial)).not.toContain('data-mermaid');
  expect(renderLiveText(partial)).toContain('A--&gt;B');
});

it('typesets inline dependencies and multiline bounds in agent messages', () => {
  const html = renderMarkdown(String.raw`对于依赖 \(u\to v\)：

\[
l_v\gets\max(l_v,l_u+1)
\]

\[
r_u\gets\min(r_u,r_v-1)
\]`, { files: true });
  expect(html.match(/class="katex"/g)).toHaveLength(3);
  expect(html.match(/class="katex-display"/g)).toHaveLength(2);
  expect(html).toContain('<mo>→</mo>');
  expect(html).toContain('<msub>');
  expect(html).not.toMatch(/<br|data-file-ref/);
});

it('protects math from emphasis, tables and file detection while retaining surrounding Markdown', () => {
  const html = renderMarkdown([
    '**$a*b*c$** and README.md', '',
    '| Norm | Path |', '| --- | --- |', '| $|x|$ | $src/a.ts$ |',
    '$$', 'x^2 + y^2', '$$',
  ].join('\n'), { files: true });
  expect(html).toContain('<strong><span class="katex">');
  expect(html).toContain('class="katex-display"');
  expect(html.match(/<td>/g)).toHaveLength(2);
  expect(html.match(/data-file-ref=/g)).toHaveLength(1);
  expect(html).not.toContain('<em>');
});

it('keeps code, escaped delimiters, prices and partial streams literal', () => {
  const source = ['`$x$` and `\\(x\\)`', '```tex', '$$x$$', '```',
    '$HOME/bin:$PATH', String.raw`\$1 and \$2, $5 and $10, \\(a\\)`].join('\n');
  expect(renderMarkdown(source)).not.toContain('katex');
  expect(renderLiveText(source)).toBe(source);
  const partial = source + '\n```tex\n$x$';
  expect(renderLiveText(partial)).toBe(partial);
  const cache = new Map();
  const live = renderLiveText('<b> $x$ \\[\na*b*c', cache);
  expect(live).toContain('&lt;b&gt; <span class="katex">');
  expect(live).toMatch(/\\\[\na\*b\*c$/);
  expect(renderLiveText('$x$ \\[\na*b*c\\]', cache)).toContain('katex-display');
  expect(cache.size).toBe(2);
});

it('escapes invalid TeX, bounds expansion and disables trusted commands', () => {
  const html = renderMarkdown(String.raw`\(\unknown{<img src=x>}\) $\def\a{\a}\a$ $x$
  \(\href{javascript:alert(1)}{click}\) \(\includegraphics{https://example.com/image}\)`);
  expect(html).toContain(String.raw`\(\unknown{&lt;img src=x&gt;}\)`);
  expect(html).toContain(String.raw`$\def\a{\a}\a$`);
  expect(html).toContain('<mi>x</mi>');
  expect(html).not.toMatch(/<img|<a\s|<script/);
});

it('derives clean titles while skipping bare greetings and stripping @mentions', () => {
  expect(deriveSessionTitle('@claude @codex 聊聊轻量级多 agent 架构怎么设计？顺便看下性能')).toBe(
    '聊聊轻量级多 agent 架构怎么设计',
  );
  expect(deriveSessionTitle('[圆桌脑暴议题] 状态存储选型')).toBe('状态存储选型');

  const title = deriveTitleFromMessages([
    { id: '1', seq: 1, role: 'user', senderId: 'user', senderName: 'You', content: '@claude 你好', timestamp: 1 },
    { id: '2', seq: 2, role: 'user', senderId: 'user', senderName: 'You', content: '帮我查一下当前东京实时天气', timestamp: 2 },
  ]);
  expect(title).toBe('帮我查一下当前东京实时天气');
});

it('renders tricky markdown lines (***bold***, --- prefix, ##### heading) without hanging', () => {
  const tricky = [
    '***重要结论***',
    '--- 非分隔线开头的普通段落',
    '##### 五级标题',
    '##',
    '通知 @氖基米 和 @claude 看一下',
  ].join('\n');
  const html = renderMarkdown(tricky);
  expect(html).toContain('重要结论');
  expect(html).toContain('非分隔线开头的普通段落');
  expect(html).toContain('md-mention');
  expect(html).toContain('@氖基米');
});

it('renders safe <br> breaks and preserves pipes inside code or escaped cells in Markdown tables', () => {
  const md = [
    '| 阶段 | 能力说明 | 关键文件 |',
    '| :--- | :--- | ---: |',
    '| **阶段二**<br>放大优势 | 禁止自动传球<br>支持 `running | paused` 与 A \\| B<br>@codex | src/a.ts<br>src/b.ts |',
    '| 安全边界 | `<br>` 字面量与 <br onclick="alert(1)"> 保持转义<br/>~~旧方案~~ | |',
  ].join('\n');
  const html = renderMarkdown(md, { files: true });
  expect(html).toContain('<strong>阶段二</strong><br />放大优势');
  expect(html).toContain('禁止自动传球<br />支持 <code class="inline-code">running | paused</code> 与 A | B<br /><span class="md-mention">@codex</span>');
  expect(html).toContain('data-file-ref="src/a.ts"');
  expect(html).toContain('data-file-ref="src/b.ts"');
  expect(html).toContain('<code class="inline-code">&lt;br&gt;</code>');
  expect(html).toContain('&lt;br onclick=&quot;alert(1)&quot;&gt;');
  expect(html).not.toContain('onclick="alert(1)"');
  expect(html).toContain('<br /><del>旧方案</del>');
  expect(html).toContain('style="text-align:right"');
  expect(html.match(/<tr>/g)).toHaveLength(3);
  expect(html.match(/<td/g)).toHaveLength(6);
});

it('summarizes per-model token breakdown accurately across turns', () => {
  const summary = summarizeTokenBreakdown([
    {
      id: 'u1',
      seq: 1,
      timestamp: 1000,
      role: 'user',
      senderId: 'user',
      senderName: 'You',
      content: 'test',
    },
    {
      id: 'a1',
      seq: 2,
      timestamp: 2000,
      role: 'agent',
      senderId: 'agy-2',
      senderName: '氖基米',
      content: 'r1',
      meta: {
        model: 'gemini-4-neon',
        durationMs: 1200,
        usage: { inputTokens: 1000, outputTokens: 200, thinkingTokens: 300, totalTokens: 1200 },
      },
    },
    {
      id: 'a2',
      seq: 3,
      timestamp: 3000,
      role: 'agent',
      senderId: 'agy-2',
      senderName: '氖基米',
      content: 'r2',
      meta: {
        model: 'gemini-4-neon',
        durationMs: 800,
        usage: { inputTokens: 500, outputTokens: 100, thinkingTokens: 50, totalTokens: 600 },
      },
    },
    {
      id: 'a3',
      seq: 4,
      timestamp: 4000,
      role: 'agent',
      senderId: 'codex',
      senderName: 'Codex',
      content: 'r3',
      meta: {
        model: 'gpt-6.3-astra',
        durationMs: 2500,
        usage: { inputTokens: 3000, outputTokens: 500, totalTokens: 3500 },
      },
    },
    {
      id: 'a4',
      seq: 5,
      timestamp: 5000,
      role: 'agent',
      senderId: 'claude-2',
      senderName: '旮旯吗',
      content: 'r4',
      meta: {
        model: 'GLM-5.4',
        durationMs: 900,
      },
    },
  ]);

  expect(summary.totalTokens).toBe(5300);
  expect(summary.byModel.map((r) => r.senderId)).toEqual(['codex', 'agy-2', 'claude-2']);
  expect(summary.byModel[0]).toMatchObject({
    model: 'gpt-6.3-astra',
    turns: 1,
    totalTokens: 3500,
    hasUsage: true,
  });
  expect(summary.byModel[1]).toMatchObject({
    model: 'gemini-4-neon',
    turns: 2,
    inputTokens: 1500,
    outputTokens: 300,
    thinkingTokens: 350,
    totalTokens: 1800,
    durationMs: 2000,
    hasUsage: true,
  });
  expect(summary.byModel[2]).toMatchObject({
    model: 'GLM-5.4',
    turns: 1,
    totalTokens: 0,
    hasUsage: false,
  });
});
