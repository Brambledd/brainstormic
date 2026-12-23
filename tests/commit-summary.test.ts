import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { bindNotes, parseNotes, visibleReply } from '../src/core/commit-notes.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { BrainstormRoom } from '../src/core/room.js';
import type { AgentAdapter } from '../src/core/types.js';
import { buildCommitMessageSuggestion, summarizeStagedFiles } from '../src/web/public/modules/git-commit-summary.js';

const path = 'src/core/room.ts';
const snapshot = (value: string) => ({
  entries: new Map([[path, { sha1: value, content: Buffer.from(value), size: value.length, mtimeMs: 0, lineCount: 1 }]]),
  skipped: [],
});
const reply = '完成\n<commit-notes>[{"summary":"修复回合状态","files":["src/core/room.ts"]}]</commit-notes>';
const notes = bindNotes(parseNotes(reply).notes, snapshot('a'), snapshot('b\r\n'));
const message = { role: 'agent', timestamp: 100, content: '清理针对最新版本，未重写 Git 历史',
  meta: { workspaceChanges: { attribution: 'exclusive' }, commitNotes: notes } };
const file = { path, headHash: '2e65efe2a145dda7ee51d1741299f848e5bf752e', indexHash: '61780798228d17af2d34fce4cfbdf35556832472' };

it('hides metadata across chunk boundaries and keeps the normal response', () => {
  for (let i = 2; i <= reply.length; i++) expect(visibleReply(reply.slice(0, i))).toBe('完成');
  // Simulate incremental offset streaming where `\n` and `<commit-notes>` arrive in separate chunks
  let acc = '';
  let vis = '';
  for (const ch of reply) {
    acc += ch;
    vis = visibleReply(acc, vis.length);
  }
  expect(vis).toBe('完成');
  expect(parseNotes(reply).content).toBe('完成');
  expect(parseNotes('正常\n<commit-notes>bad</commit-notes>')).toEqual({ content: '正常', notes: [] });
  expect(bindNotes(parseNotes(reply).notes, snapshot('a'), snapshot('a'))).toEqual([]);
});

it('strips fenced, CRLF, multi-group, and trailing-text commit-notes while preserving prose examples', () => {
  const realLeak = [
    '尚未完成实体手机和真实 Tailscale 跨网验收。',
    '',
    '<commit-notes>[{"files":["android/AndroidManifest.xml","android/src/MainActivity.java"],"summary":"实现 Android 原生讨论室与扫码配对"},{"files":["src/web/phone.ts"],"summary":"新增独立 HTTPS 手机连接服务"}]</commit-notes>',
  ].join('\r\n');
  const parsed = parseNotes(realLeak);
  expect(parsed.content).toBe('尚未完成实体手机和真实 Tailscale 跨网验收。');
  expect(parsed.notes).toHaveLength(2);

  // Outer markdown code fence + trailing recall marker
  const fenced = '正文说明\n```json\n<commit-notes>[{"files":["a.ts"],"summary":"修复逻辑"}]</commit-notes>\n```\n[[recall:2]]';
  const parsedFenced = parseNotes(fenced);
  expect(parsedFenced.content).toBe('正文说明\n\n[[recall:2]]');
  expect(parsedFenced.notes).toHaveLength(1);

  // Explicit prose example must remain intact
  const example = '示例：\n<commit-notes>[{"files":["a.ts"],"summary":"示例"}]</commit-notes>';
  expect(parseNotes(example)).toEqual({ content: example, notes: [] });
});

it('strips leaked commit-notes even when requestNotes is false (e.g. read-only or skipped checkpoint)', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'bs-notes-leak-'));
  try {
    const streamed: string[] = [];
    const adapter: AgentAdapter = {
      kind: 'codex',
      capabilities: { supportsReadOnly: true, supportsNativeResume: false },
      async checkAvailable() { return { ok: true }; },
      async *invoke() {
        const chunks = [
          '已完成分析。\n',
          '\n<commit-',
          'notes>[{"files":["src/a.ts"],"summary":"修改文件"}]</commit-notes>',
        ];
        for (const text of chunks) yield { type: 'text_delta', text };
        yield { type: 'done' };
      },
    };
    const room = new BrainstormRoom({
      cwd,
      adapters: new Map([['codex', adapter]]),
      config: {
        ...DEFAULT_CONFIG,
        permissionMode: 'read-only',
        allowEdit: false,
        agents: [{ id: 'codex', name: 'astra', adapter: 'codex', aliases: ['@codex'], role: '工程', enabled: true }],
      },
    });
    room.onEvent((ev) => {
      if (ev.type === 'text_delta') streamed.push(ev.text);
    });
    await room.sendUserMessage('@codex 检查一下');
    const agentMsg = room.getMessages().find((m) => m.role === 'agent')!;
    expect(agentMsg.content).toBe('已完成分析。');
    expect(agentMsg.content).not.toContain('<commit-notes>');
    expect(streamed.join('')).not.toContain('<commit-notes>');
    expect(agentMsg.meta?.commitNotes).toBeUndefined();
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it('matches raw and normalized Git blobs and includes unmatched modules', () => {
  const result = buildCommitMessageSuggestion({ messages: [message], planFiles: [file, { path: 'README.md' }] });
  expect(result.text).toContain('修复回合状态');
  expect(result.text).toContain('项目文档');
  expect(result.text).not.toContain('Git 历史');
  expect(summarizeStagedFiles([{ path: 'packages/api/index.ts' }])).toBe('更新 api 模块');
});

it('rejects stale baselines, partial staging, unrelated replies and shared attribution', () => {
  for (const override of [{ indexHash: 'partial' }, { headHash: 'other' }, { oldPath: 'old' }]) {
    expect(buildCommitMessageSuggestion({ messages: [message], planFiles: [{ ...file, ...override }] }).fromSession).toBe(false);
  }
  for (const meta of [{}, { ...message.meta, workspaceChanges: { attribution: 'shared' } },
    { ...message.meta, commitNotes: [{ summary: '整个功能', files: [...notes[0]!.files, { path: 'other' }] }] }]) {
    expect(buildCommitMessageSuggestion({ messages: [{ ...message, meta }], planFiles: [file] }).fromSession).toBe(false);
  }
  expect(buildCommitMessageSuggestion({ messages: [message], planFiles: [file], headCommittedAtMs: 100 }).fromSession).toBe(false);
});
