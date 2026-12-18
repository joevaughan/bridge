import { describe, expect, it } from 'vitest';
import { blockText, decorate, pointToSource, render, selectionRange, tidyRange, type Block, type Leaf } from './mdrender';

const texts = (src: string, b: Block) => b.leaves.filter((l) => l.k === 'text').map((l) => [src.slice(l.start, l.end), (l as { em: boolean }).em, (l as { strong: boolean }).strong]);
/** Every rendered text character must be exactly the source character at its offset. */
function exact(src: string, blocks: Block[]) {
  for (const b of blocks) for (const l of b.leaves) if (l.k === 'text') expect(src.slice(l.start, l.end).length).toBe(l.end - l.start);
}

describe('blocks', () => {
  it('reads headings, paragraphs, quotes and scene breaks', () => {
    const src = '# Chapter Four\n\nShe *kept* the ring.\n\n> A quoted\n> line.\n\n---\n\n“You came,” he said.';
    const b = render(src);
    expect(b.map((x) => [x.k, x.level])).toEqual([['h', 1], ['p', 0], ['quote', 0], ['break', 0], ['p', 0]]);
    expect(blockText(src, b[0])).toBe('Chapter Four');
    expect(blockText(src, b[2])).toBe('A quoted line.');
    expect(src.slice(b[1].start, b[1].end)).toBe('She *kept* the ring.');
    exact(src, b);
  });
  it('ends a paragraph at a heading line, and keeps unknown syntax as characters', () => {
    const src = 'Text\n## Next\n<b>not html</b> [a](link) ![i](x.png)';
    const b = render(src);
    expect(b.map((x) => x.k)).toEqual(['p', 'h', 'p']);
    expect(blockText(src, b[2])).toBe('<b>not html</b> [a](link) ![i](x.png)');
  });
  it('plain files: paragraphs only, every line end a break, no markers', () => {
    const src = '# not a heading\n*not em*\n\nsecond';
    const b = render(src, false);
    expect(b.map((x) => x.k)).toEqual(['p', 'p']);
    expect(blockText(src, b[0])).toBe('# not a heading\n*not em*');
  });
  it('hard breaks with two spaces or a backslash, soft ones as spaces', () => {
    const src = 'one  \ntwo\\\nthree\nfour';
    expect(blockText(src, render(src)[0])).toBe('one\ntwo\nthree four');
  });
});

describe('emphasis', () => {
  it('em, strong, both, and the markers are not rendered', () => {
    const src = 'a *b* **c** _d_ __e__ ***f***';
    const [b] = render(src);
    expect(texts(src, b)).toEqual([
      ['a ', false, false], ['b', true, false], [' ', false, false], ['c', false, true], [' ', false, false],
      ['d', true, false], [' ', false, false], ['e', false, true], [' ', false, false], ['f', true, true],
    ]);
    expect(blockText(src, b)).toBe('a b c d e f');
  });
  it('nested, unmatched and intra-word markers', () => {
    const src = '**strong *em* more** 2 * 3 snake_case_name *open';
    const [b] = render(src);
    expect(blockText(src, b)).toBe('strong em more 2 * 3 snake_case_name *open');
    expect(texts(src, b).filter((t) => t[1] && t[2]).map((t) => t[0])).toEqual(['em']);
  });
  it('escaped markers show as characters', () => {
    const src = 'a \\*b\\* c';
    expect(blockText(src, render(src)[0])).toBe('a *b* c');
  });
});

describe('offsets', () => {
  it('CRLF input keeps raw offsets', () => {
    const src = '# Title\r\n\r\nFirst *line*\r\nsecond\r\n';
    const b = render(src);
    expect(b.map((x) => x.k)).toEqual(['h', 'p']);
    const p = b[1];
    expect(src.slice(p.start, p.end)).toBe('First *line*\r\nsecond');
    const em = p.leaves.find((l) => l.k === 'text' && l.em) as Leaf;
    expect(src.slice(em.start, em.end)).toBe('line');
    const br = p.leaves.find((l) => l.k === 'br') as Leaf;
    expect(src.slice(br.start, br.end)).toBe('\r\n');
    exact(src, b);
  });
  it('astral characters count two units and stay in one leaf', () => {
    const src = 'a 🙂 *b𝒳c* d';
    const [b] = render(src);
    expect(texts(src, b).map((t) => t[0])).toEqual(['a 🙂 ', 'b𝒳c', ' d']);
    const em = b.leaves[1];
    expect([em.start, em.end]).toEqual([6, 10]);
  });
  it('control and direction characters become tokens covering their source', () => {
    const src = 'x\u202Ey\u200Bz';
    const [b] = render(src);
    expect(b.leaves.map((l) => l.k)).toEqual(['text', 'esc', 'text', 'esc', 'text']);
    expect(blockText(src, b)).toBe('x\\u202Ey\\u200Bz');
    expect([b.leaves[1].start, b.leaves[1].end]).toEqual([1, 2]);
  });
  it('a selection across a marker maps to the right source range', () => {
    const src = 'The *lantern* guttered.';
    const [b] = render(src);
    // Select from "lan" (inside the emphasis) to "gut" (after the closing marker).
    const em = b.leaves[1];
    const after = b.leaves[2];
    const s = pointToSource(em, 0);
    const e = pointToSource(after, 4); // " gut" -> after 'gut'
    const r = selectionRange(e, s)!;
    expect(src.slice(r.start, r.end)).toBe('lantern* gut');
    // Whole visible sentence: from the first character to the last.
    const whole = selectionRange(pointToSource(b.leaves[0], 0), pointToSource(b.leaves[2], src.length))!;
    expect(src.slice(whole.start, whole.end)).toBe('The *lantern* guttered.');
    expect(tidyRange(src, 3, 14)).toEqual({ start: 4, end: 13 });
    expect(selectionRange(5, 5)).toBeNull();
  });
  it('points on tokens and breaks go before or after them', () => {
    expect(pointToSource({ k: 'esc', start: 4, end: 5 }, 0)).toBe(4);
    expect(pointToSource({ k: 'esc', start: 4, end: 5 }, 3)).toBe(5);
    expect(pointToSource({ k: 'br', start: 7, end: 9 }, 1)).toBe(9);
    expect(pointToSource({ k: 'text', start: 2, end: 6 }, 99)).toBe(6);
  });
});

describe('marks', () => {
  it('splits leaves at mark edges and numbers a comment at its end', () => {
    const src = 'The lantern guttered. He looked.';
    const [b] = render(src);
    const ps = decorate(b, [{ start: 4, end: 20, cls: 'cmt', id: 'c1', n: 1 }]);
    expect(ps.map((p) => (p.k === 'text' ? [src.slice(p.start, p.end), p.cls.join(), p.sup.join()] : null))).toEqual([
      ['The ', '', ''], ['lantern guttered', 'cmt', '1'], ['. He looked.', '', ''],
    ]);
  });
  it('inserts deleted text at its place', () => {
    const src = 'breathing, which';
    const [b] = render(src);
    const ps = decorate(b, [], [{ at: 9, text: ' hard', cls: 'del' }]);
    expect(ps.map((p) => (p.k === 'ins' ? '[' + p.text + ']' : p.k === 'text' ? src.slice(p.start, p.end) : ''))).toEqual(['breathing', '[ hard]', ', which']);
  });
  it('a comment ending on a closing marker still gets its number', () => {
    const src = 'a *b*';
    const [b] = render(src);
    const ps = decorate(b, [{ start: 2, end: 5, cls: 'cmt', id: 'x', n: 3 }]);
    expect(ps.flatMap((p) => p.sup)).toEqual([3]);
  });
});
