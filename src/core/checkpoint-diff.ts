const MAX_EDIT_DISTANCE = 2_000;
const MAX_SEARCH_WORK = 20_000_000;
const DISJOINT_CHECK_DISTANCE = 256;
const MAX_INDEXED_LINES = 50_000;
const MAX_PATCH_LINES = 400;
const CONTEXT = 3;

interface Counts {
  insertions: number;
  deletions: number;
  estimated?: boolean;
}

// One replacement at zero-based positions in the old and new files.
interface Edit {
  a: number;
  b: number;
  removed: number;
  added: number;
}

interface Plan extends Counts {
  edits?: Iterable<Edit>;
}

function lines(text: string): string[] {
  if (!text) return [];
  const result = text.replace(/\r\n/g, '\n').split('\n');
  if (result.at(-1) === '') result.pop();
  return result;
}

// Given a subsequence, emit only the gaps. Long unchanged runs need no objects.
function* gaps(
  short: string[], long: string[], start: number, shortEnd: number, longEnd: number, deleting: boolean,
): Generator<Edit> {
  let i = start;
  let j = start;
  while (j < longEnd) {
    if (i < shortEnd && short[i] === long[j]) {
      i++;
      j++;
      continue;
    }
    const first = j;
    if (i === shortEnd) {
      j = longEnd;
    } else {
      while (j < longEnd && short[i] !== long[j]) j++;
    }
    yield deleting
      ? { a: first, b: i, removed: j - first, added: 0 }
      : { a: i, b: first, removed: 0, added: j - first };
  }
}

function backtrack(trace: Int32Array[], x: number, y: number, start: number): Edit[] {
  const edits: Edit[] = [];
  for (let d = trace.length; d > 0; d--) {
    const prev = trace[d - 1]!;
    const k = x - y;
    const index = (k + d) >>> 1;
    const down = k === -d || (k !== d && prev[index - 1]! < prev[index]!);
    x = prev[down ? index : index - 1]!;
    y = x - (down ? k + 1 : k - 1);
    edits.push({ a: start + x, b: start + y, removed: down ? 0 : 1, added: down ? 1 : 0 });
  }
  return edits.reverse();
}

function plan(a: string[], b: string[], withPatch: boolean): Plan {
  let start = 0;
  let endA = a.length;
  let endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  if (!n && !m) return { insertions: 0, deletions: 0 };
  const replacement = (estimated: boolean): Plan => ({
    insertions: m, deletions: n,
    ...(estimated ? { estimated: true } : {}),
    ...(withPatch ? { edits: [{ a: start, b: start, removed: n, added: m }] } : {}),
  });
  if (!n || !m) return replacement(false);

  // A subsequence proves the lower bound |n-m|, even above the Myers limit.
  const [short, long, shortEnd, longEnd] = n < m ? [a, b, endA, endB] : [b, a, endB, endA];
  if (n !== m) {
    let i = start;
    for (let j = start; i < shortEnd && shortEnd - i <= longEnd - j; j++) {
      if (short[i] === long[j]) i++;
    }
    if (i === shortEnd) {
      return {
        insertions: Math.max(0, m - n), deletions: Math.max(0, n - m),
        edits: withPatch ? gaps(short, long, start, shortEnd, longEnd, n > m) : undefined,
      };
    }
  }

  // Defer hashing until a non-trivial search, and bound the size of the set.
  function disjoint(): boolean {
    if (Math.min(n, m) > MAX_INDEXED_LINES) return false;
    const seen = new Set(short.slice(start, shortEnd));
    for (let j = start; j < longEnd; j++) if (seen.has(long[j]!)) return false;
    return true;
  }
  if (Math.abs(n - m) > MAX_EDIT_DISTANCE) return replacement(!disjoint());

  // Myers frontier. Only rendering needs the previous rows for backtracking.
  const limit = Math.min(n + m, MAX_EDIT_DISTANCE);
  const offset = limit + 1;
  const v = new Int32Array(2 * offset + 1);
  const trace: Int32Array[] | undefined = withPatch ? [] : undefined;
  let remaining = MAX_SEARCH_WORK;
  for (let d = 0; d <= limit; d++) {
    if (d === DISJOINT_CHECK_DISTANCE && disjoint()) return replacement(false);
    const row = trace ? new Int32Array(d + 1) : undefined;
    for (let k = -d; k <= d; k += 2) {
      if (--remaining < 0) return replacement(true);
      const down = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!);
      let x = down ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[start + x] === b[start + y]) {
        if (--remaining < 0) return replacement(true);
        x++;
        y++;
      }
      if (x >= n && y >= m) {
        // D = insertions + deletions, m - n = insertions - deletions.
        return {
          insertions: (d + m - n) / 2,
          deletions: (d + n - m) / 2,
          edits: trace ? backtrack(trace, n, m, start) : undefined,
        };
      }
      v[offset + k] = x;
      if (row) row[(k + d) >>> 1] = x;
    }
    if (row && trace) trace.push(row);
  }
  return replacement(true);
}

export function countLineChanges(before: string, after: string): Counts {
  const { edits, ...counts } = plan(lines(before), lines(after), false);
  return counts;
}

// Stream edits into hunks. Reserve each header until both line ranges are known.
export function computeLineDiff(before: string, after: string) {
  const a = lines(before);
  const b = lines(after);
  const { edits, ...counts } = plan(a, b, true);
  const hunks: string[] = [];
  let truncated = false;
  let header = -1;
  let startA = 0;
  let startB = 0;
  let x = 0;
  let y = 0;

  function emit(prefix: string, source: string[], from: number, to: number): void {
    for (let i = from; i < to; i++) {
      if (hunks.length >= MAX_PATCH_LINES) {
        truncated = true;
        break;
      }
      hunks.push(prefix + source[i]);
    }
  }
  function finish(): void {
    if (header < 0) return;
    const tail = Math.min(CONTEXT, a.length - x);
    emit(' ', a, x, x + tail);
    const oldCount = x + tail - startA;
    const newCount = y + tail - startB;
    const oldLine = oldCount ? startA + 1 : startA;
    const newLine = newCount ? startB + 1 : startB;
    hunks[header] = `@@ -${oldLine},${oldCount} +${newLine},${newCount} @@`;
    header = -1;
  }

  for (const edit of edits ?? []) {
    if (edit.a - x > 2 * CONTEXT) finish();
    if (header < 0) {
      if (hunks.length >= MAX_PATCH_LINES) {
        truncated = true;
        break;
      }
      const lead = Math.min(CONTEXT, edit.a);
      startA = edit.a - lead;
      x = startA;
      startB = edit.b - lead;
      header = hunks.push('') - 1;
    }
    emit(' ', a, x, edit.a);
    x = edit.a + edit.removed;
    y = edit.b + edit.added;
    emit('-', a, edit.a, x);
    emit('+', b, edit.b, y);
  }
  finish();
  if (truncated) hunks.push(`... [Diff 已截断至前 ${MAX_PATCH_LINES} 行]`);
  return { ...counts, hunks, truncated };
}
