// Phase 3.1: word-level differences for the review desk (docs/PHASE3.md section 4.3), and the
// offset maps that keep comments on the submitted text. Pure.
import { diffWordsWithSpace } from 'diff';

/** Line endings as `\n`, with maps both ways between the raw and the normalised offsets. */
export interface Norm {
  text: string;
  /** For each normalised offset (and the end), the raw offset. */
  toRaw: number[];
  /** For each raw offset (and the end), the normalised offset. */
  toNorm: number[];
}

export function normalize(raw: string): Norm {
  const toRaw: number[] = [];
  const toNorm: number[] = [];
  let text = '';
  for (let i = 0; i < raw.length; i++) {
    toNorm.push(text.length);
    if (raw[i] === '\r' && raw[i + 1] === '\n') continue; // the \n that follows stands for both
    toRaw.push(i);
    text += raw[i] === '\r' ? '\n' : raw[i];
  }
  toNorm.push(text.length);
  toRaw.push(raw.length);
  return { text, toRaw, toNorm };
}

/** Back to a file's own line endings, for saving Joe's draft (`crlf` files keep CRLF). */
export function withEol(text: string, eol: string): string {
  return eol === 'crlf' ? text.replace(/\r?\n/g, '\r\n') : text;
}

export type Op = { t: 'eq' | 'del' | 'add'; text: string; a: number; b: number };

/**
 * Word by word, from `a` to `b` (both already normalised). Each op knows where it stands in
 * both texts. A deletion and an insertion at the same place are kept as two ops, deletion first.
 */
export function wordDiff(a: string, b: string): Op[] {
  if (a === b) return a ? [{ t: 'eq', text: a, a: 0, b: 0 }] : [];
  const out: Op[] = [];
  let ia = 0;
  let ib = 0;
  for (const c of diffWordsWithSpace(a, b)) {
    const t = c.added ? 'add' : c.removed ? 'del' : 'eq';
    const last = out[out.length - 1];
    if (last && last.t === t) last.text += c.value;
    else out.push({ t, text: c.value, a: ia, b: ib });
    if (t !== 'add') ia += c.value.length;
    if (t !== 'del') ib += c.value.length;
  }
  // Put a deletion before an insertion at the same place, so marks read "old, then new".
  for (let k = 0; k < out.length - 1; k++) {
    if (out[k].t === 'add' && out[k + 1].t === 'del') {
      const add = out[k];
      const del = out[k + 1];
      out[k] = { ...del, b: add.b };
      out[k + 1] = { ...add, a: del.a + del.text.length };
    }
  }
  return out;
}

/** Ranges in `b` that are new. */
export function addedRanges(ops: Op[]): { start: number; end: number }[] {
  return ops.filter((o) => o.t === 'add').map((o) => ({ start: o.b, end: o.b + o.text.length }));
}

/** Text of `a` that is gone, placed at its offset in `b`. */
export function deletions(ops: Op[]): { at: number; text: string }[] {
  return ops.filter((o) => o.t === 'del').map((o) => ({ at: o.b, text: o.text }));
}

/** How many words changed (for a summary line). */
export function changedWords(ops: Op[]): { added: number; removed: number } {
  const words = (s: string) => (s.match(/\S+/g) ?? []).length;
  let added = 0;
  let removed = 0;
  for (const o of ops) {
    if (o.t === 'add') added += words(o.text);
    if (o.t === 'del') removed += words(o.text);
  }
  return { added, removed };
}

/**
 * A range of `a` in `b`: only when it lies inside one unchanged stretch (the passage is still
 * there, unchanged). Null otherwise.
 */
export function mapAtoB(ops: Op[], s: number, e: number): { start: number; end: number } | null {
  for (const o of ops) {
    if (o.t !== 'eq') continue;
    if (s >= o.a && e <= o.a + o.text.length) return { start: o.b + (s - o.a), end: o.b + (e - o.a) };
  }
  return null;
}

/** A range of `b` in `a`, under the same rule. */
export function mapBtoA(ops: Op[], s: number, e: number): { start: number; end: number } | null {
  for (const o of ops) {
    if (o.t !== 'eq') continue;
    if (s >= o.b && e <= o.b + o.text.length) return { start: o.a + (s - o.b), end: o.a + (e - o.b) };
  }
  return null;
}
