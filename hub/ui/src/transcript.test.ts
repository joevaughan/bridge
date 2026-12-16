import { describe, expect, it } from 'vitest';
import {
  afterQuery,
  beforeCursor,
  clampable,
  earlierQuery,
  earlierResult,
  firstI,
  followOn,
  lastI,
  mergeItems,
  moreBefore,
  parsePage,
  shown,
  speaker,
  txErrorWords,
  type TxItem,
  type TxPage,
} from './transcript';

const it_ = (i: number, p: Partial<TxItem> = {}): TxItem => ({ i, ts: '', role: 'assistant', kind: 'text', tool: '', text: 'line ' + i, truncated: false, ...p });
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, k) => it_(a + k));
const pg = (items: TxItem[], p: Partial<TxPage> = {}): TxPage => ({ found: true, items, next: items.length ? items[items.length - 1].i : null, more: null, first: null, ...p });

describe('reading a transcript page', () => {
  it('keeps valid items and defaults the rest', () => {
    const p = parsePage({ found: true, next: null, items: [{ i: 3, role: 'user', kind: 'text', text: 'hi' }, { i: 'x' }, null, { i: 4, role: 'wizard', kind: 'spell' }] });
    expect(p.items.map((x) => [x.i, x.role, x.kind, x.text])).toEqual([
      [3, 'user', 'text', 'hi'],
      [4, 'system', 'other', ''],
    ]);
    expect([p.next, p.more, p.first]).toEqual([null, null, null]);
    expect(parsePage({ found: false }).found).toBe(false);
    expect(parsePage('garbage')).toEqual({ found: true, items: [], next: null, more: null, first: null });
    expect(parsePage({ items: [], next: 7, more: false, first: 3 })).toMatchObject({ next: 7, more: false, first: 3 });
  });
});

describe('merging pages', () => {
  it('has no duplicates and is ordered by i', () => {
    const m = mergeItems([it_(5), it_(2), it_(9)], [it_(9), it_(1), it_(5), it_(7)]);
    expect(m.map((x) => x.i)).toEqual([1, 2, 5, 7, 9]);
  });
  it('keeps several items of one line, in their order', () => {
    const a = it_(4, { text: 'Let me run the tests.' });
    const b = it_(4, { kind: 'tool_use', tool: 'Bash', text: 'npm test' });
    const m = mergeItems([it_(3)], [a, b, it_(5)]);
    expect(m.map((x) => x.text)).toEqual(['line 3', 'Let me run the tests.', 'npm test', 'line 5']);
    expect(mergeItems(m, [b, a]).length).toBe(4);
  });
  it('follows new items with after=<last i>', () => {
    let items = range(1, 200);
    expect(afterQuery(lastI(items)!)).toBe('?after=200&limit=200');
    items = mergeItems(items, range(199, 203)); // overlap from a slow poll
    expect(items.length).toBe(203);
    expect([firstI(items), lastI(items)]).toEqual([1, 203]);
    expect(lastI([])).toBeNull();
  });
});

describe('following new items', () => {
  it('asks again at once only while there is more after', () => {
    expect(followOn(pg(range(1, 200), { more: true }))).toBe(true);
    expect(followOn(pg(range(1, 200), { more: false }))).toBe(false);
    // A hub that does not relay `more`: a full page suggests more.
    expect(followOn(pg(range(1, 200)))).toBe(true);
    expect(followOn(pg(range(1, 12)))).toBe(false);
    // An empty page never loops, whatever `next` says (the agent always sets it).
    expect(followOn(pg([], { next: 7, more: null }))).toBe(false);
  });
});

describe('load earlier', () => {
  it('offers it when the newest page does not start at line 1', () => {
    expect(moreBefore(pg(range(301, 500), { first: 301 }))).toBe(true);
    expect(moreBefore(pg(range(1, 40), { first: 1 }))).toBe(false);
    // No `first` from the hub: a full page says yes, a short one no.
    expect(moreBefore(pg(range(301, 500)))).toBe(true);
    expect(moreBefore(pg(range(1, 40)))).toBe(false);
  });
  it('asks from the first line covered, else the first item', () => {
    expect(beforeCursor(pg(range(305, 500), { first: 301 }), range(305, 500))).toBe(301);
    expect(beforeCursor(pg(range(305, 500)), range(305, 500))).toBe(305);
    expect(beforeCursor(null, [])).toBeNull();
  });
  it('merges an earlier page and stops at the start', () => {
    expect(earlierQuery(301)).toBe('?before=301&limit=200');
    const r = earlierResult(pg(range(101, 300), { first: 101 }), 301);
    expect([r.items.length, r.more, r.unsupported]).toEqual([200, true, false]);
    const r2 = earlierResult(pg(range(1, 100), { first: 1 }), 101);
    expect([r2.items.length, r2.more]).toEqual([100, false]);
    const r3 = earlierResult(pg(range(1, 100)), 101);
    expect([r3.items.length, r3.more]).toEqual([100, false]);
  });
  it('notices a hub that ignores before and sends the newest page again', () => {
    const r = earlierResult(pg(range(301, 500)), 301);
    expect([r.items.length, r.more, r.unsupported]).toEqual([0, false, true]);
  });
});

describe('showing items', () => {
  it('skips empty unknown lines but keeps tool calls', () => {
    const s = shown([it_(1, { kind: 'other', text: '' }), it_(2, { kind: 'tool_use', tool: 'Read', text: '' }), it_(3)]);
    expect(s.map((x) => x.i)).toEqual([2, 3]);
  });
  it('labels speakers', () => {
    expect(speaker(it_(1, { role: 'user' }))).toBe('you');
    expect(speaker(it_(1))).toBe('assistant');
    expect(speaker(it_(1, { role: 'assistant', kind: 'tool_use', tool: 'Bash' }))).toBe('Bash');
    expect(speaker(it_(1, { role: 'tool', kind: 'tool_result', tool: 'Bash' }))).toBe('Bash result');
    expect(speaker(it_(1, { role: 'system' }))).toBe('system');
  });
  it('clamps long text, tighter for tools', () => {
    expect(clampable(it_(1, { text: 'short' }))).toBe(false);
    expect(clampable(it_(1, { text: 'x'.repeat(1000) }))).toBe(true);
    expect(clampable(it_(1, { text: 'a\n'.repeat(12) }))).toBe(true);
    expect(clampable(it_(1, { role: 'tool', kind: 'tool_result', text: 'x'.repeat(300) }))).toBe(true);
    expect(clampable(it_(1, { role: 'tool', kind: 'tool_result', text: 'a\nb' }))).toBe(false);
  });
});

describe('errors in plain words', () => {
  it('covers the contract cases', () => {
    expect(txErrorWords(503, { error: 'agent_offline' }, 'pyra')).toBe('The agent on pyra is not connected.');
    expect(txErrorWords(403, { error: 'sign_in_required' }, 'pyra')).toBe('Transcripts need sign-in, and sign-in is turned off on this hub.');
    expect(txErrorWords(404, null, 'pyra')).toBe('The hub no longer knows this session.');
    expect(txErrorWords(0, null, 'pyra')).toBe('Could not reach the hub.');
    expect(txErrorWords(504, null, 'feng')).toBe('The agent on feng did not answer in time.');
    expect(txErrorWords(500, { error: 'oops' }, 'pyra')).toBe('The hub answered 500 (oops).');
    expect(txErrorWords(503, { error: 'busy' }, 'pyra')).toBe('The agent on pyra is busy. Try again in a moment.');
    expect(txErrorWords(403, { error: 'not_allowed' }, 'feng')).toBe('The agent on feng does not allow transcripts.');
    expect(txErrorWords(502, { error: 'internal' }, 'feng')).toBe('The agent on feng could not read the transcript (internal).');
    expect(txErrorWords(504, { error: 'agent_timeout' }, 'feng')).toBe('The agent on feng did not answer in time.');
  });
});
