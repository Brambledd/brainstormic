import { expect, it } from 'vitest';
import { computeLineDiff, countLineChanges } from '../src/core/checkpoint-diff.js';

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
