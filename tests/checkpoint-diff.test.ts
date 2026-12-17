import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CheckpointManager } from '../src/core/checkpoint.js';
import { computeLineDiff, countLineChanges } from '../src/core/checkpoint-diff.js';
import type { TurnWorkspaceChangeSummary } from '../src/core/types.js';

const tempDirs: string[] = [];

function makeWorkspace(): { ws: string; store: string } {
  const base = mkdtempSync(join(tmpdir(), 'brainstormic-chkpt-diff-'));
  tempDirs.push(base);
  const ws = join(base, 'ws');
  mkdirSync(ws, { recursive: true });
  return { ws, store: join(base, 'store') };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const numbered = (count: number): string[] =>
  Array.from({ length: count }, (_, i) => `const value${i} = ${i}; // line ${i}`);

/** Rewrites the workspace's only file from `before` to `after` and captures the turn around it. */
function captureEdit(before: string[], after: string[]): {
  summary: TurnWorkspaceChangeSummary;
  manager: CheckpointManager;
  store: string;
} {
  const { ws, store } = makeWorkspace();
  const file = join(ws, 'file.ts');
  const text = (lines: string[]) => `${lines.join('\n')}\n`;
  writeFileSync(file, text(before), 'utf-8');
  const pre = new CheckpointManager(ws, store).capturePreTurn();
  writeFileSync(file, text(after), 'utf-8');
  // A second manager: the first one would trust its cache if size and mtime both stayed the same.
  const manager = new CheckpointManager(ws, store);
  const summary = manager.capturePostTurn('s1', 't1', pre);
  if (!summary) throw new Error('the rewrite was not captured as a change');
  return { summary, manager, store };
}

/** Plain O(N*M) LCS length: the oracle for "the reported counts are minimal". */
function referenceLcs(a: readonly string[], b: readonly string[]): number {
  const width = b.length + 1;
  const dp = new Int32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      dp[i * width + j] =
        a[i] === b[j]
          ? dp[(i + 1) * width + j + 1]! + 1
          : Math.max(dp[(i + 1) * width + j]!, dp[i * width + j + 1]!);
    }
  }
  return dp[0]!;
}

describe('checkpoint line diff', () => {
  it('renders a small edit as unified hunks: three context lines, removed lines before added ones', () => {
    const before = numbered(20);
    const after = [...before];
    after[5] = 'const changed = 5;';
    after.splice(13, 0, 'inserted one', 'inserted two');
    const { manager } = captureEdit(before, after);

    const view = manager.generateTurnDiffResult('s1', 't1');
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    expect(view.report.files[0]?.patch).toBe(
      [
        '--- a/file.ts',
        '+++ b/file.ts',
        '@@ -3,7 +3,7 @@',
        ' const value2 = 2; // line 2',
        ' const value3 = 3; // line 3',
        ' const value4 = 4; // line 4',
        '-const value5 = 5; // line 5',
        '+const changed = 5;',
        ' const value6 = 6; // line 6',
        ' const value7 = 7; // line 7',
        ' const value8 = 8; // line 8',
        '@@ -11,6 +11,8 @@',
        ' const value10 = 10; // line 10',
        ' const value11 = 11; // line 11',
        ' const value12 = 12; // line 12',
        '+inserted one',
        '+inserted two',
        ' const value13 = 13; // line 13',
        ' const value14 = 14; // line 14',
        ' const value15 = 15; // line 15',
      ].join('\n'),
    );
  });

  it.each([499, 500, 501, 3000, 4600])('counts only the edited lines of a %i-line file', (count) => {
    const before = numbered(count);
    const after = [...before];
    after[10] = 'const changedA = 1;';
    after[count - 5] = 'const changedB = 2;';
    const { summary } = captureEdit(before, after);
    expect([summary.insertions, summary.deletions]).toEqual([2, 2]);
  });

  it('shows the real hunks in the snapshot view of a large file', () => {
    const count = 4600;
    const before = numbered(count);
    const after = [...before];
    after[10] = 'const changedA = 1;';
    after[count - 5] = 'const changedB = 2;';
    const { manager } = captureEdit(before, after);

    const view = manager.generateTurnDiffResult('s1', 't1');
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    const file = view.report.files[0]!;
    expect(file.truncated).toBe(false);
    const patchLines = file.patch.split('\n');
    expect(patchLines.filter((line) => line.startsWith('@@'))).toEqual([
      '@@ -8,7 +8,7 @@',
      `@@ -${count - 7},7 +${count - 7},7 @@`,
    ]);
    expect(patchLines.filter((line) => line.startsWith('+'))).toEqual([
      '+++ b/file.ts',
      '+const changedA = 1;',
      '+const changedB = 2;',
    ]);
    expect(patchLines.filter((line) => line.startsWith('-'))).toEqual([
      '--- a/file.ts',
      '-const value10 = 10; // line 10',
      `-const value${count - 5} = ${count - 5}; // line ${count - 5}`,
    ]);
  });

  it('stays exact up to 2000 changed lines in one file', () => {
    const before = numbered(2000);
    // Keep matches inside the changed region so this exercises Myers at its limit.
    const after = before.map((line, i) => i % 2 ? line : `const fresh${i} = ${i};`);
    const { summary, manager } = captureEdit(before, after);
    expect([summary.insertions, summary.deletions]).toEqual([1000, 1000]);
    expect(summary.estimated).toBeUndefined();
    expect(manager.generateTurnDiff('s1', 't1')?.files[0]).toMatchObject({ insertions: 1000, deletions: 1000 });
  });

  it('excludes a shared suffix even when the changed block exceeds the search limit', () => {
    const before = numbered(3100);
    const after = [...Array.from({ length: 1200 }, (_, i) => `const fresh${i} = ${i};`), ...before.slice(1200)];
    const { summary, manager } = captureEdit(before, after);

    expect([summary.insertions, summary.deletions]).toEqual([1200, 1200]);
    const view = manager.generateTurnDiffResult('s1', 't1');
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    const file = view.report.files[0]!;
    expect(file.truncated).toBe(true);
    expect(file.patch.split('\n').filter((line) => line.startsWith('@@'))).toEqual(['@@ -1,1203 +1,1203 @@']);
  });

  it('marks an unresolved mixed rewrite as estimated in the summary and snapshot', () => {
    const a = numbered(1200);
    const { summary, manager } = captureEdit(a, [...a].reverse());
    expect(summary.estimated).toBe(true);
    expect(manager.generateTurnDiff('s1', 't1')?.files[0]).toMatchObject({ estimated: true, truncated: true });
  });

  it.each([false, true])('counts a 2001-line middle insertion or deletion exactly (reverse=%s)', (reverse) => {
    const a = numbered(100);
    const b = [...a.slice(0, 10), ...Array(2001).fill('extra'), ...a.slice(10)];
    const { manager, summary } = reverse ? captureEdit(b, a) : captureEdit(a, b);
    const expected = reverse ? { insertions: 0, deletions: 2001 } : { insertions: 2001, deletions: 0 };
    expect(summary).toMatchObject(expected);
    const file = manager.generateTurnDiff('s1', 't1')!.files[0]!;
    expect(file).toMatchObject({ ...expected, truncated: true });
    expect(file.patch.split('\n')[2]).toBe(reverse ? '@@ -8,2007 +8,6 @@' : '@@ -8,6 +8,2007 @@');
    expect(file.patch.split('\n').length).toBeLessThanOrEqual(403);
  });

  it('handles many repeated lines without exhausting the search budget', () => {
    const shared = Array(300_000).fill('x');
    const before = [...Array(80).fill(['A', 'x', 'x']).flat(), 'A', ...shared, 'end'];
    const after = [...Array(81).fill('A'), ...shared];
    const { summary, manager } = captureEdit(before, after);
    expect(summary).toMatchObject({ insertions: 0, deletions: 161 });
    const file = manager.generateTurnDiff('s1', 't1')!.files[0]!;
    expect(file).toMatchObject({ insertions: 0, deletions: 161, truncated: false });
    expect(file.patch.endsWith('-end')).toBe(true);
  });

  it('marks mixed edits when repeated matches exhaust the work budget below the distance limit', () => {
    const tail = 'x\n'.repeat(300_000);
    const before = 'A\nx\nx\n'.repeat(80) + 'A\n' + tail + 'old\n';
    const after = 'A\n'.repeat(81) + tail + 'new\n';
    expect(countLineChanges(before, after).estimated).toBe(true);
    expect(computeLineDiff(before, after).estimated).toBe(true);
  });

  it('renders insertions and deletions against an empty file with a zero-length range', () => {
    expect(computeLineDiff('', 'one\r\n').hunks).toEqual(['@@ -0,0 +1,1 @@', '+one']);
    expect(computeLineDiff('one\n', '').hunks).toEqual(['@@ -1,1 +0,0 @@', '-one']);
    expect(computeLineDiff('a\r\n', 'a\n').hunks).toEqual([]);
  });

  it('stops subsequence matching at the start of a repeated suffix', () => {
    expect(computeLineDiff('a\nx\n', 'b\na\nx\ny\nx\n').hunks).toEqual([
      '@@ -1,2 +1,5 @@', '+b', ' a', '+x', '+y', ' x',
    ]);
  });

  it.each(['beforeHash', 'afterHash'] as const)('does not invent a patch without %s', (side) => {
    const { manager, store } = captureEdit(['same', 'old'], ['same', 'new']);
    const path = join(store, 'sessions', 's1', 't1.json');
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    const check = () => expect(manager.generateTurnDiff('s1', 't1')?.files[0]).toMatchObject({
      insertions: 1, deletions: 1, patch: '', missingObject: true,
    });
    unlinkSync(join(store, 'objects', manifest.files[0][side]));
    check();
    delete manifest.files[0][side];
    writeFileSync(path, JSON.stringify(manifest));
    check();
  });

  it('keeps the counts minimal (equal to a reference LCS) on generated edits', () => {
    let seed = 20261216;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    for (let n = 0; n < 40; n += 1) {
      const count = 200 + Math.floor(random() * 600); // crosses the old 500-line cliff
      // Only six distinct lines: duplicates are what tempt a diff into non-minimal output.
      const before = Array.from({ length: count }, (_, i) => `l${i % 6}`);
      const after = [...before];
      after[Math.floor(random() * count)] = `changed ${n}`;
      const edits = 1 + Math.floor(random() * 12);
      for (let e = 0; e < edits; e += 1) {
        const at = Math.floor(random() * (after.length + 1));
        const roll = random();
        if (roll < 0.34) after.splice(Math.min(at, after.length - 1), 1);
        else if (roll < 0.67) after.splice(at, 0, `l${Math.floor(random() * 6)}`);
        else after.splice(Math.min(at, after.length - 1), 1, `l${Math.floor(random() * 6)}`);
      }

      const { summary } = captureEdit(before, after);
      const kept = referenceLcs(before, after);
      expect([n, summary.insertions, summary.deletions]).toEqual([n, after.length - kept, before.length - kept]);
    }
  });

  it("recomputes a snapshot's per-file counts instead of replaying what its manifest recorded", () => {
    const count = 600;
    const before = numbered(count);
    const after = [...before];
    after[10] = 'const changedA = 1;';
    after[count - 5] = 'const changedB = 2;';
    const { manager, store } = captureEdit(before, after);

    // Snapshots written while the diff was whole-file hold inflated counts; the blobs they point at are still exact.
    const manifestPath = join(store, 'sessions', 's1', 't1.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as {
      files: Array<{ insertions: number; deletions: number }>;
    };
    manifest.files[0]!.insertions = count;
    manifest.files[0]!.deletions = count;
    writeFileSync(manifestPath, JSON.stringify(manifest), 'utf-8');

    const view = manager.generateTurnDiffResult('s1', 't1');
    expect([view.ok, view.ok && [view.report.files[0]?.insertions, view.report.files[0]?.deletions]]).toEqual([true, [2, 2]]);
  });

  it('keeps the recorded counts of a snapshot whose blobs are gone', () => {
    const before = numbered(30);
    const after = [...before];
    after[7] = 'const changedA = 1;';
    after[20] = 'const changedB = 2;';
    const { manager, store } = captureEdit(before, after);

    const manifestPath = join(store, 'sessions', 's1', 't1.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as {
      files: Array<{ beforeHash?: string; afterHash?: string }>;
    };
    for (const hash of [manifest.files[0]!.beforeHash, manifest.files[0]!.afterHash]) {
      unlinkSync(join(store, 'objects', hash!));
    }

    const view = manager.generateTurnDiffResult('s1', 't1');
    expect([view.ok, view.ok && [view.report.files[0]?.insertions, view.report.files[0]?.deletions]]).toEqual([true, [2, 2]]);
  });
});
