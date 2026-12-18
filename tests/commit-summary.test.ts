import { expect, it } from 'vitest';
import { bindNotes, parseNotes, visibleReply } from '../src/core/commit-notes.js';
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
  expect(parseNotes(reply).content).toBe('完成');
  expect(parseNotes('正常\n<commit-notes>bad</commit-notes>')).toEqual({ content: '正常', notes: [] });
  expect(bindNotes(parseNotes(reply).notes, snapshot('a'), snapshot('a'))).toEqual([]);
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
