import { describe, expect, it } from 'vitest';
import { addedRanges, changedWords, deletions, mapAtoB, mapBtoA, normalize, wordDiff, withEol } from './textdiff';

describe('line endings', () => {
  it('normalises CRLF and keeps maps both ways', () => {
    const n = normalize('ab\r\ncd\re');
    expect(n.text).toBe('ab\ncd\ne');
    expect(n.toRaw[3]).toBe(4); // 'c'
    expect(n.toNorm[4]).toBe(3);
    expect(n.toRaw[n.text.length]).toBe(8);
    expect(withEol('a\nb', 'crlf')).toBe('a\r\nb');
    expect(withEol('a\nb', 'lf')).toBe('a\nb');
  });
});

describe('word diff', () => {
  const a = 'Corwin stood breathing hard and heavily, which she noticed.';
  const b = 'Corwin stood breathing, which she noticed chiefly.';
  const ops = wordDiff(a, b);
  it('rebuilds both texts', () => {
    expect(ops.filter((o) => o.t !== 'add').map((o) => o.text).join('')).toBe(a);
    expect(ops.filter((o) => o.t !== 'del').map((o) => o.text).join('')).toBe(b);
  });
  it('groups whole words and puts deletions first', () => {
    expect(ops.filter((o) => o.t === 'del').map((o) => o.text.trim())).toEqual(['hard and heavily']);
    expect(addedRanges(ops).map((r) => b.slice(r.start, r.end))).toEqual([' chiefly']);
    expect(deletions(ops).map((d) => b.slice(0, d.at))).toEqual(['Corwin stood breathing']);
    expect(changedWords(ops)).toEqual({ added: 1, removed: 3 });
    const swapped = wordDiff('one two', 'one three');
    expect(swapped.map((o) => o.t)).toEqual(['eq', 'del', 'add']);
    expect(deletions(swapped)[0].at).toBe(4);
  });
  it('maps a range only through unchanged text', () => {
    const s = a.indexOf('which she');
    const m = mapAtoB(ops, s, s + 9)!;
    expect(b.slice(m.start, m.end)).toBe('which she');
    expect(mapAtoB(ops, a.indexOf('hard'), a.indexOf('hard') + 4)).toBeNull();
    expect(mapAtoB(ops, 0, a.length)).toBeNull();
    const back = mapBtoA(ops, m.start, m.end)!;
    expect(a.slice(back.start, back.end)).toBe('which she');
    expect(wordDiff('same', 'same')).toEqual([{ t: 'eq', text: 'same', a: 0, b: 0 }]);
  });
});
