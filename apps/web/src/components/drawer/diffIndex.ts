// Index Git's unified output once. The UI keeps the original text and reads
// only the visible lines. All arrays are transferable, even for very large diffs.
export interface DiffIndex {
  offsets: Int32Array;
  before: Int32Array;
  after: Int32Array;
  left: Int32Array;
  right: Int32Array;
  clipped: boolean;
}

export const MAX_LINE_CHARS = 4096;
export const ROW_HEIGHT = 20;
export const VISIBLE_ROWS = 20;
const OVERSCAN = 8;

export function visibleRows(scrollTop: number, count: number) {
  const first = Math.min(Math.max(0, Math.floor(scrollTop / ROW_HEIGHT)), Math.max(0, count - VISIBLE_ROWS));
  return { start: Math.max(0, first - OVERSCAN), end: Math.min(count, first + VISIBLE_ROWS + 1 + OVERSCAN) };
}

/** Follow the same source line when changing layout. Only the compact
 * integer index is searched, once per toggle, never while scrolling. */
export function switchLayoutTop(index: DiffIndex, top: number, split: boolean) {
  const row = Math.floor(top / ROW_HEIGHT);
  let next: number;
  if (split) {
    // A pure addition has no left-hand entry.
    const side = !index.before[row] && index.after[row] ? index.right : index.left;
    next = side.indexOf(row);
  } else {
    next = index.left[row] === -1 ? index.right[row]! : index.left[row]!;
  }
  return next >= 0 ? next * ROW_HEIGHT + top % ROW_HEIGHT : 0;
}

export function indexDiff(patch: string): DiffIndex {
  let length = 0;
  for (let i = 0; i < patch.length; i++) {
    if (patch.charCodeAt(i) === 10) length++;
  }
  if (patch && !patch.endsWith('\n')) length++;

  const offsets = new Int32Array(length + 1);
  const before = new Int32Array(length);
  const after = new Int32Array(length);
  let start = 0;
  let oldNumber = 0;
  let newNumber = 0;
  let inHunk = false;
  let clipped = false;
  for (let i = 0; i < length; i++) {
    offsets[i] = start;
    const newline = patch.indexOf('\n', start);
    const end = newline < 0 ? patch.length : newline;
    if (end - start > MAX_LINE_CHARS) clipped = true;
    const prefix = patch[start];
    if (patch.startsWith('diff --git ', start)) {
      inHunk = false;
    } else if (prefix === '@') {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(patch.slice(start, end));
      inHunk = Boolean(hunk);
      if (hunk) {
        oldNumber = Number(hunk[1]);
        newNumber = Number(hunk[2]);
      }
    } else if (inHunk) {
      if (prefix === '-' || prefix === ' ') before[i] = oldNumber++;
      if (prefix === '+' || prefix === ' ') after[i] = newNumber++;
    }
    start = end + 1;
  }
  offsets[length] = start;

  // Pair each consecutive deletion/insertion block in order. An unmatched
  // line gets an empty cell on the opposite side. Headers span both panes.
  const left = new Int32Array(length);
  const right = new Int32Array(length);
  let rows = 0;
  for (let i = 0; i < length;) {
    if (Boolean(before[i]) === Boolean(after[i])) {
      left[rows] = right[rows] = i++;
      rows++;
      continue;
    }
    const from = i;
    while (i < length && before[i] && !after[i]) i++;
    const middle = i;
    while (i < length && !before[i] && after[i]) i++;
    const size = Math.max(middle - from, i - middle);
    for (let j = 0; j < size; j++) {
      left[rows] = from + j < middle ? from + j : -1;
      right[rows] = middle + j < i ? middle + j : -1;
      rows++;
    }
  }
  return { offsets, before, after, left: left.subarray(0, rows), right: right.subarray(0, rows), clipped };
}

export function diffLine(patch: string, index: DiffIndex, line: number) {
  if (line < 0) return '';
  const start = index.offsets[line]!;
  const end = index.offsets[line + 1]! - 1;
  if (end - start > MAX_LINE_CHARS) return patch.slice(start, start + MAX_LINE_CHARS) + '…';
  return patch.slice(start, end).replace(/\r$/, '');
}
