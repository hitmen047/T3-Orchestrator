import { describe, expect, it } from 'vitest';
import { diffLine, indexDiff, MAX_LINE_CHARS, ROW_HEIGHT, switchLayoutTop, visibleRows } from '../src/components/drawer/diffIndex';

describe('virtual diff', () => {
  it('preserves file metadata, hunk line numbers, asymmetric replacements and trailing markers', () => {
    const patch = [
      'diff --git a/f b/f', '--- a/f', '+++ b/f', '@@ -7,3 +50,2 @@ function', ' keep',
      '-one', '-two', '+three', '\\ No newline at end of file', '@@ -21,0 +101 @@', '+<script>alert(1)</script>',
      'diff --git a/b b/b', 'Binary files a/b and b/b differ',
    ].join('\n');
    const ix = indexDiff(patch);
    expect([...ix.before]).toEqual([0, 0, 0, 0, 7, 8, 9, 0, 0, 0, 0, 0, 0]);
    expect([...ix.after]).toEqual([0, 0, 0, 0, 50, 0, 0, 51, 0, 0, 101, 0, 0]);
    expect([...ix.left]).toEqual([0, 1, 2, 3, 4, 5, 6, 8, 9, -1, 11, 12]);
    expect([...ix.right]).toEqual([0, 1, 2, 3, 4, 7, -1, 8, 9, 10, 11, 12]);
    expect(diffLine(patch, ix, -1)).toBe('');
    expect(diffLine(patch, ix, 10)).toBe('+<script>alert(1)</script>');
    expect(diffLine(patch, ix, 12)).toBe('Binary files a/b and b/b differ');
  });

  it('keeps the mounted range bounded from the first row to the last on a large patch', () => {
    const patch = 'diff --git a/b b/b\n@@ -0,0 +1,100000 @@\n' + '+line\n'.repeat(99_999) + '+last\r\n';
    const ix = indexDiff(patch);
    expect(ix.before.length).toBe(100_002);
    expect(ix.after.at(-1)).toBe(100_000);
    expect(diffLine(patch, ix, 100_001)).toBe('+last');
    for (const row of [-1, 0, 100, 50000, 99_999, 150_000]) {
      const { start, end } = visibleRows(row * ROW_HEIGHT, ix.before.length);
      expect(end - start).toBeLessThan(40);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeLessThanOrEqual(ix.before.length);
    }
    expect(visibleRows(1e7, ix.before.length).end).toBe(ix.before.length);
  });

  it('preserves the top line when switching formats even for one-sided changes', () => {
    const ix = indexDiff('@@ -1,2 +1,3 @@\n-before\n+after\n+extra\n same');
    expect(switchLayoutTop(ix, ROW_HEIGHT * 2, true)).toBe(ROW_HEIGHT);
    expect(switchLayoutTop(ix, ROW_HEIGHT * 3 + 8, true)).toBe(ROW_HEIGHT * 2 + 8);
    expect(switchLayoutTop(ix, ROW_HEIGHT * 2 + 8, false)).toBe(ROW_HEIGHT * 3 + 8);
    expect(switchLayoutTop(ix, ROW_HEIGHT * 3, false)).toBe(ROW_HEIGHT * 4);
  });

  it('bounds exceptionally long lines and handles an empty patch', () => {
    const patch = '+'.repeat(2_000_000);
    const ix = indexDiff(patch);
    expect(ix.clipped).toBe(true);
    expect(diffLine(patch, ix, 0)).toHaveLength(MAX_LINE_CHARS + 1);
    expect(indexDiff('').before).toHaveLength(0);
    expect(visibleRows(0, 0)).toEqual({ start: 0, end: 0 });
  });
});
