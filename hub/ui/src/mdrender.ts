// Phase 3.1: the small renderer of the review page (docs/PHASE3.md section 4.3). Pure.
//
// It renders paragraphs, `#` headings, `*emphasis*` / `_emphasis_`, `**strong**`, scene breaks
// (`---`, `***`), block quotes and hard line breaks, and nothing else: no HTML, no links, no
// images; anything it does not know stays as its characters. Every rendered character keeps its
// offset in the source string (UTF-16 code units, as the hub stores comment offsets), so a
// browser selection maps back to an exact range. Markers (`*`, `_`, `#`, `>`) are not rendered
// characters; a selection that crosses one still maps to the right source range.
import { escToken, isHidden } from './decide';

/** One rendered run. A text leaf's characters are exactly `src.slice(start, end)`. */
export type Leaf =
  | { k: 'text'; start: number; end: number; em: boolean; strong: boolean }
  /** A control or direction character, shown as a visible token (`\u202E`). */
  | { k: 'esc'; start: number; end: number; token: string; em: boolean; strong: boolean }
  /** A line end inside a block: `hard` is shown as a line break, else as a space. */
  | { k: 'br'; start: number; end: number; hard: boolean };

export type BlockKind = 'p' | 'h' | 'quote' | 'break';

export interface Block {
  k: BlockKind;
  /** Heading level (1 to 6); 0 otherwise. */
  level: number;
  /** The block's source lines, from the first line's start to the last line's end (no line ending). */
  start: number;
  end: number;
  leaves: Leaf[];
}

interface Line {
  start: number;
  end: number; // without the line ending
}

function lines(src: string): Line[] {
  const out: Line[] = [];
  let s = 0;
  for (let i = 0; i < src.length; i++) {
    if (src[i] === '\n') {
      out.push({ start: s, end: i > s && src[i - 1] === '\r' ? i - 1 : i });
      s = i + 1;
    }
  }
  out.push({ start: s, end: src.length });
  return out;
}

const blank = (src: string, l: Line) => /^[ \t]*$/.test(src.slice(l.start, l.end));
const HEADING = /^(#{1,6})[ \t]+/;
const BREAK = /^[ \t]{0,3}([-*_])([ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^[ \t]{0,3}>[ \t]?/;

/** Is this file Markdown (rendered) or plain text (paragraphs only)? */
export function isMarkdown(path: string): boolean {
  return /\.(md|markdown)$/i.test(path);
}

/** Render a file. `markdown` false: paragraphs separated by blank lines, every line end a break. */
export function render(src: string, markdown = true): Block[] {
  const ls = lines(src);
  const blocks: Block[] = [];
  let i = 0;
  while (i < ls.length) {
    const l = ls[i];
    if (blank(src, l)) {
      i++;
      continue;
    }
    const text = src.slice(l.start, l.end);
    if (markdown) {
      const hm = HEADING.exec(text);
      if (hm) {
        let cEnd = l.end;
        const trail = /[ \t]+#+[ \t]*$/.exec(text);
        if (trail && trail.index >= hm[0].length) cEnd = l.start + trail.index;
        blocks.push({ k: 'h', level: hm[1].length, start: l.start, end: l.end, leaves: inline(src, [{ start: l.start + hm[0].length, end: cEnd }], true, true) });
        i++;
        continue;
      }
      if (BREAK.test(text)) {
        blocks.push({ k: 'break', level: 0, start: l.start, end: l.end, leaves: [] });
        i++;
        continue;
      }
      if (QUOTE.test(text)) {
        const parts: Line[] = [];
        const first = i;
        while (i < ls.length && !blank(src, ls[i]) && QUOTE.test(src.slice(ls[i].start, ls[i].end))) {
          const m = QUOTE.exec(src.slice(ls[i].start, ls[i].end)) as RegExpExecArray;
          parts.push({ start: ls[i].start + m[0].length, end: ls[i].end });
          i++;
        }
        blocks.push({ k: 'quote', level: 0, start: ls[first].start, end: ls[i - 1].end, leaves: inline(src, parts, true, false) });
        continue;
      }
    }
    // A paragraph: lines up to a blank line (or, in Markdown, a heading, a break or a quote).
    const parts: Line[] = [];
    const first = i;
    while (i < ls.length && !blank(src, ls[i])) {
      const t = src.slice(ls[i].start, ls[i].end);
      if (markdown && i > first && (HEADING.test(t) || BREAK.test(t) || QUOTE.test(t))) break;
      parts.push(ls[i]);
      i++;
    }
    blocks.push({ k: 'p', level: 0, start: ls[first].start, end: ls[i - 1].end, leaves: inline(src, parts, markdown, !markdown) });
  }
  return blocks;
}

interface Ch {
  /** Source index of this UTF-16 unit, or of the line end. */
  i: number;
  /** Units it covers (2 for a surrogate pair; the line ending's length for a break). */
  n: number;
  c: string;
  kind: 'c' | 'br';
  hard: boolean;
  gone: boolean;
  em: boolean;
  strong: boolean;
}

/**
 * Inline content of one block: its lines' content ranges. Line ends between them become breaks;
 * in Markdown a break is hard when the line ends with two spaces or a backslash.
 */
function inline(src: string, parts: Line[], markdown: boolean, allHard: boolean): Leaf[] {
  const chars: Ch[] = [];
  parts.forEach((p, k) => {
    let end = p.end;
    let hard = allHard;
    if (k < parts.length - 1 && markdown && !allHard) {
      const t = src.slice(p.start, p.end);
      if (/ {2,}$/.test(t)) {
        hard = true;
        end = p.start + t.replace(/ +$/, '').length;
      } else if (/\\$/.test(t)) {
        hard = true;
        end = p.end - 1;
      }
    }
    for (let j = p.start; j < end; ) {
      const cp = src.codePointAt(j) as number;
      const n = cp > 0xffff ? 2 : 1;
      chars.push({ i: j, n, c: src.slice(j, j + n), kind: 'c', hard: false, gone: false, em: false, strong: false });
      j += n;
    }
    if (k < parts.length - 1) {
      // The break covers from the end of the content to the next line's content start.
      const next = parts[k + 1].start;
      chars.push({ i: end, n: next - end, c: '\n', kind: 'br', hard, gone: false, em: false, strong: false });
    }
  });
  if (markdown) {
    escapes(chars);
    emphasis(chars);
  }
  return leavesOf(chars);
}

const ESCAPABLE = new Set(['*', '_', '\\', '#', '>', '-']);

/** `\*` shows a star: the backslash is not rendered, and the star is not a marker. */
function escapes(chars: Ch[]) {
  for (let k = 0; k < chars.length - 1; k++) {
    const a = chars[k];
    const b = chars[k + 1];
    if (a.kind === 'c' && a.c === '\\' && !a.gone && b.kind === 'c' && ESCAPABLE.has(b.c)) {
      a.gone = true;
      (b as Ch & { lit?: boolean }).lit = true;
      k++;
    }
  }
}

interface Run {
  at: number; // index in chars of the first marker
  len: number;
  c: string;
  open: boolean;
  close: boolean;
}

const space = (ch: Ch | undefined) => !ch || ch.kind === 'br' || /\s/.test(ch.c);
const punct = (ch: Ch | undefined) => !!ch && ch.kind === 'c' && /[\p{P}\p{S}]/u.test(ch.c);
const alnum = (ch: Ch | undefined) => !!ch && ch.kind === 'c' && /[\p{L}\p{N}]/u.test(ch.c);

/** Emphasis by delimiter runs, a small cut of CommonMark's rules. */
function emphasis(chars: Ch[]) {
  const runs: Run[] = [];
  for (let k = 0; k < chars.length; ) {
    const ch = chars[k];
    if (ch.kind === 'c' && (ch.c === '*' || ch.c === '_') && !ch.gone && !(ch as Ch & { lit?: boolean }).lit) {
      let e = k;
      while (e < chars.length && chars[e].kind === 'c' && chars[e].c === ch.c && !(chars[e] as Ch & { lit?: boolean }).lit) e++;
      const before = chars[k - 1];
      const after = chars[e];
      const leftFlank = !space(after) && (!punct(after) || space(before) || punct(before));
      const rightFlank = !space(before) && (!punct(before) || space(after) || punct(after));
      let open = leftFlank;
      let close = rightFlank;
      if (ch.c === '_') {
        // Underscores inside words (snake_case) are not emphasis.
        open = leftFlank && !alnum(before);
        close = rightFlank && !alnum(after);
      }
      runs.push({ at: k, len: e - k, c: ch.c, open, close });
      k = e;
    } else k++;
  }
  const stack: Run[] = [];
  for (const r of runs) {
    let left = r.len;
    let start = r.at;
    if (r.close) {
      while (left > 0) {
        let o = -1;
        for (let s = stack.length - 1; s >= 0; s--) if (stack[s].c === r.c && stack[s].len > 0) {
          o = s;
          break;
        }
        if (o < 0) break;
        const op = stack[o];
        const use = op.len >= 2 && left >= 2 ? 2 : 1;
        // The opener's markers nearest the text, and the closer's first ones, are consumed.
        const oFrom = op.at + op.len - use;
        for (let x = oFrom; x < op.at + op.len; x++) chars[x].gone = true;
        for (let x = start; x < start + use; x++) chars[x].gone = true;
        for (let x = op.at + op.len; x < start; x++) {
          if (use === 2) chars[x].strong = true;
          else chars[x].em = true;
        }
        op.len -= use;
        left -= use;
        start += use;
        stack.splice(o + 1); // openers inside a closed pair can no longer match
        if (op.len === 0) stack.splice(o, 1);
      }
    }
    if (left > 0 && r.open) stack.push({ ...r, at: start, len: left });
  }
}

function leavesOf(chars: Ch[]): Leaf[] {
  const out: Leaf[] = [];
  for (const ch of chars) {
    if (ch.gone) continue;
    if (ch.kind === 'br') {
      out.push({ k: 'br', start: ch.i, end: ch.i + ch.n, hard: ch.hard });
      continue;
    }
    const cp = ch.c.codePointAt(0) as number;
    if (isHidden(cp)) {
      out.push({ k: 'esc', start: ch.i, end: ch.i + ch.n, token: escToken(cp), em: ch.em, strong: ch.strong });
      continue;
    }
    const last = out[out.length - 1];
    if (last && last.k === 'text' && last.end === ch.i && last.em === ch.em && last.strong === ch.strong) last.end = ch.i + ch.n;
    else out.push({ k: 'text', start: ch.i, end: ch.i + ch.n, em: ch.em, strong: ch.strong });
  }
  return out;
}

// ---- selection ↔ source ------------------------------------------------------------------

/**
 * A point inside a rendered leaf (a piece of one: `start`/`end` are its source range) to a
 * source offset. `off` counts rendered UTF-16 units: for text it is the offset into the text;
 * for a token or a break, 0 is before it and anything else after it.
 */
export function pointToSource(leaf: { k: Leaf['k']; start: number; end: number }, off: number): number {
  if (leaf.k === 'text') return Math.max(leaf.start, Math.min(leaf.end, leaf.start + off));
  return off <= 0 ? leaf.start : leaf.end;
}

/** Two points of a selection (either order) to a range, end exclusive; null when empty. */
export function selectionRange(a: number, b: number): { start: number; end: number } | null {
  const start = Math.min(a, b);
  const end = Math.max(a, b);
  return end > start ? { start, end } : null;
}

/**
 * Trim a selected range to what was actually selected: no leading or trailing whitespace, and
 * no markers left dangling at the edges (`*very*` selected from inside keeps the source range of
 * the visible text, markers inside are kept).
 */
export function tidyRange(src: string, start: number, end: number): { start: number; end: number } | null {
  let s = start;
  let e = end;
  while (s < e && /\s/.test(src[s])) s++;
  while (e > s && /\s/.test(src[e - 1])) e--;
  return e > s ? { start: s, end: e } : null;
}

// ---- marks on rendered text ----------------------------------------------------------------

export interface Mark {
  start: number;
  end: number;
  cls: string;
  /** For comments: the comment's id and its number. */
  id?: string;
  n?: number;
}

export interface Insert {
  /** Source offset the inserted text stands at (a deletion in a diff). */
  at: number;
  text: string;
  cls: string;
}

export type Piece =
  | { k: 'text'; start: number; end: number; em: boolean; strong: boolean; cls: string[]; ids: string[]; sup: number[] }
  | { k: 'esc'; start: number; end: number; token: string; em: boolean; strong: boolean; cls: string[]; ids: string[]; sup: number[] }
  | { k: 'br'; start: number; end: number; hard: boolean; cls: string[]; ids: string[]; sup: number[] }
  | { k: 'ins'; text: string; cls: string[]; ids: string[]; sup: number[] };

/**
 * Split a block's leaves at the edges of the marks, so each piece carries the classes of the
 * marks that cover it; put each insert before the first piece at or after its offset; and put
 * a comment's number after its last piece.
 */
export function decorate(b: Block, marks: Mark[], inserts: Insert[] = []): Piece[] {
  const cuts = new Set<number>();
  for (const m of marks) {
    cuts.add(m.start);
    cuts.add(m.end);
  }
  const out: Piece[] = [];
  const ins = inserts.filter((x) => x.at >= b.start && x.at <= b.end).sort((x, y) => x.at - y.at);
  for (const x of ins) cuts.add(x.at);
  let ii = 0;
  const flushIns = (upTo: number) => {
    while (ii < ins.length && ins[ii].at <= upTo) {
      out.push({ k: 'ins', text: ins[ii].text, cls: [ins[ii].cls], ids: [], sup: [] });
      ii++;
    }
  };
  const covering = (s: number, e: number) => marks.filter((m) => m.start < e && m.end > s);
  for (const lf of b.leaves) {
    const bounds = [lf.start, ...[...cuts].filter((c) => c > lf.start && c < lf.end && lf.k === 'text').sort((x, y) => x - y), lf.end];
    for (let k = 0; k < bounds.length - 1; k++) {
      const s = bounds[k];
      const e = bounds[k + 1];
      flushIns(s);
      const ms = covering(s, e);
      const cls = [...new Set(ms.map((m) => m.cls))];
      const ids = ms.filter((m) => m.id).map((m) => m.id as string);
      const sup = ms.filter((m) => m.n !== undefined && m.end <= e && m.end > s).map((m) => m.n as number);
      if (lf.k === 'text') out.push({ k: 'text', start: s, end: e, em: lf.em, strong: lf.strong, cls, ids, sup });
      else if (lf.k === 'esc') out.push({ ...lf, cls, ids, sup });
      else out.push({ ...lf, cls, ids, sup });
    }
  }
  flushIns(b.end);
  // A comment that ends on a marker (after the last rendered character) still gets its number.
  const last = [...out].reverse().find((p) => p.k !== 'ins');
  if (last) for (const m of marks) if (m.n !== undefined && m.end > (last as { end: number }).end && m.start < b.end && !out.some((p) => p.sup.includes(m.n as number))) last.sup.push(m.n);
  return out;
}

/** The rendered text of a block (tokens shown as tokens, soft breaks as spaces). For tests and titles. */
export function blockText(src: string, b: Block): string {
  return b.leaves.map((l) => (l.k === 'text' ? src.slice(l.start, l.end) : l.k === 'esc' ? l.token : l.hard ? '\n' : ' ')).join('');
}
