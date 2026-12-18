import { describe, expect, it } from 'vitest';
import {
  askerWords, cardSessionIds, draftStep, draftWords, DRAFT_SAVED, fileLabel, goneWords, hashFor, loneReviewsOf, parseComment, parseReview, parseReviewEvent, parseReviewItem,
  parseReviewList, parseSessionReview, reviewFromHash, saveFailure, secondsLeft, stateWords, UNDO_MS, verdictBody, VERDICT_IDLE, verdictStep,
} from './review';

const item = {
  id: 'r2', thread: 'r1', version: 2, host: 'fyre', session_id: 's1', label: 'quills-and-swoon/editor', agent: { id: 'a', type: 'editor' },
  title: 'Chapter 4, second draft', ask: 'Check the doorway', state: 'pending', waiting: true, verdict: null,
  files: [{ path: 'chapters/04.md', label: 'Chapter 4', bytes: 9000, edited: false }], comments: 2, at: '2026-12-18T10:00:00Z', answered_at: null,
};

describe('where a pending review shows', () => {
  it('stands alone when its session has no card: none, unknown, or ended', () => {
    const mk = (id: string, session_id: string | null, state = 'pending') => parseReviewItem({ ...item, id, session_id, state })!;
    const cards = cardSessionIds([{ id: 'live', status: 'working' }, { id: 'done', status: 'done' }, { id: 'over', status: 'ended' }]);
    expect([...cards].sort()).toEqual(['done', 'live']);
    const list = [mk('a', 'live'), mk('b', 'over'), mk('c', 'unknown'), mk('d', null), mk('e', 'over', 'answered'), mk('f', 'done')];
    // b: the session ended while its review waited (fyre, 18 December 2026: counted but shown nowhere)
    expect(loneReviewsOf(list, cards).map((r) => r.id)).toEqual(['b', 'c', 'd']);
  });
});

describe('hub shapes', () => {
  it('list items', () => {
    const l = parseReviewList({ items: [item, { nope: 1 }, { id: 'x', state: 'weird', files: [{ path: '' }] }] });
    expect(l.map((r) => [r.id, r.thread, r.version, r.state, r.commentCount, r.files.length])).toEqual([['r2', 'r1', 2, 'pending', 2, 1], ['x', 'x', 1, 'pending', 0, 0]]);
    expect(l[0].files[0]).toEqual({ position: 0, path: 'chapters/04.md', label: 'Chapter 4', bytes: 9000, edited: false, kind: 'text', format: '', duration: null });
    expect(parseReviewList(null)).toEqual([]);
    expect(parseReviewItem({ ...item, waiting: false, verdict: 'changes', state: 'answered' })).toMatchObject({ waiting: false, verdict: 'changes', state: 'answered' });
  });
  it('a whole review, with files, comments and versions', () => {
    const r = parseReview({
      ...item,
      note: 'n',
      files: [{ path: 'chapters/04.md', label: '', bytes: 10, eol: 'crlf', text: 'a\r\nb', edited_text: 'a\r\nc', position: 1 }],
      comments: [{ id: 7, path: 'chapters/04.md', start: 0, end: 1, line: 1, quote: 'a', text: 'hm', created_at: 't' }, { id: 'bad' }],
      versions: [{ id: 'r2', version: 2, state: 'pending', verdict: null, at: 'b' }, { id: 'r1', version: 1, state: 'answered', verdict: 'changes', at: 'a' }],
    })!;
    expect(r.files[0]).toMatchObject({ position: 1, eol: 'crlf', text: 'a\r\nb', edited_text: 'a\r\nc', edited: true });
    expect(r.comments).toEqual([{ id: '7', path: 'chapters/04.md', start: 0, end: 1, line: 1, quote: 'a', text: 'hm', at: 't' }]);
    expect(r.versions.map((v) => v.version)).toEqual([1, 2]);
    expect(parseReview({ review: { ...item, versions: [] } })!.versions).toEqual([{ id: 'r2', version: 2, state: 'pending', verdict: null, at: item.at }]);
  });
  it('comments, session reviews and events', () => {
    expect(parseComment({ comment: { id: 'c', path: 'p', start: 1, end: 3, text: 't' } })).toMatchObject({ id: 'c', start: 1, end: 3, line: 1 });
    expect(parseComment({ id: 'c', path: 'p', start: 1.5, end: 3 })).toBeNull();
    expect(parseSessionReview({ id: 'r2', title: 'T', version: 2, files: 3, agent: null, since: 's', waiting: false }, 2)).toEqual({ id: 'r2', title: 'T', version: 2, files: 3, audio: 0, agent: null, since: 's', waiting: false, pending: 2 });
    expect(parseSessionReview(null)).toBeNull();
    expect(parseReviewEvent({ id: 'r2', thread: 'r1', version: 2, session_id: null, host: 'fyre', title: 'T', state: 'gone' })).toMatchObject({ state: 'gone', session_id: null });
  });
});

describe('words', () => {
  it('states, gone reasons, labels, asker', () => {
    expect(stateWords({ state: 'pending', verdict: null, reason: '' })).toBe('waiting for you');
    expect(stateWords({ state: 'answered', verdict: 'changes', reason: '' })).toBe('changes requested');
    expect(stateWords({ state: 'gone', verdict: null, reason: 'dismissed' })).toBe('dismissed');
    expect(goneWords('dismissed')).toMatch(/dismissed/);
    expect(fileLabel({ label: '', path: 'chapters/04 The Chapel.md' })).toBe('04 The Chapel.md');
    expect(askerWords({ role: '', label: 'quills-and-swoon/editor', agent: null })).toBe('the editor');
    expect(askerWords({ role: '', label: '', agent: null })).toBe('the agent');
  });
  it('the address', () => {
    expect(reviewFromHash(hashFor('a b/c'))).toBe('a b/c');
    expect(reviewFromHash('#other')).toBeNull();
    expect(reviewFromHash('#review=%E0')).toBeNull();
  });
});

describe('drafts', () => {
  it('saved → pending → saving → saved', () => {
    let s = draftStep(DRAFT_SAVED, { t: 'edit' });
    expect(s.status).toBe('pending');
    s = draftStep(s, { t: 'send' });
    expect(s.status).toBe('saving');
    expect(draftStep(s, { t: 'ok' })).toEqual(DRAFT_SAVED);
  });
  it('an edit while saving saves again; a failure says why', () => {
    let s = draftStep(draftStep(DRAFT_SAVED, { t: 'send' }), { t: 'edit' });
    s = draftStep(s, { t: 'ok' });
    expect(s.status).toBe('pending');
    const f = draftStep(s, { t: 'fail', why: 'the hub answered 500' });
    expect(draftWords([DRAFT_SAVED, f])).toEqual({ text: 'Not saved: the hub answered 500', cls: 'bad' });
    expect(draftWords([DRAFT_SAVED, s])).toEqual({ text: 'Saving…', cls: 'busy' });
    expect(draftWords([DRAFT_SAVED])).toEqual({ text: 'Saved', cls: 'ok' });
    expect(saveFailure(409, null)).toBe('the review is no longer open');
    expect(saveFailure(0, null)).toBe('the hub cannot be reached');
  });
});

describe('the verdict and its five seconds', () => {
  it('counts down, then posts once', () => {
    let r = verdictStep(VERDICT_IDLE, { t: 'choose', verdict: 'changes', note: ' fix it ', now: 1000 });
    expect(r.state.phase).toBe('counting');
    expect(secondsLeft(r.state, 1000)).toBe(5);
    expect(secondsLeft(r.state, 4100)).toBe(2);
    expect(verdictStep(r.state, { t: 'tick', now: 1000 + UNDO_MS - 1 }).post).toBe(false);
    r = verdictStep(r.state, { t: 'tick', now: 1000 + UNDO_MS });
    expect([r.state.phase, r.post]).toEqual(['sending', true]);
    expect(verdictStep(r.state, { t: 'tick', now: 99999 }).post).toBe(false);
    expect(verdictBody('changes', ' fix it ')).toEqual({ verdict: 'changes', note: 'fix it' });
  });
  it('Undo sends nothing; leaving sends at once; a second choice is ignored', () => {
    const c = verdictStep(VERDICT_IDLE, { t: 'choose', verdict: 'approved', note: '', now: 0 }).state;
    expect(verdictStep(c, { t: 'undo' })).toEqual({ state: VERDICT_IDLE, post: false });
    expect(verdictStep(c, { t: 'leave' })).toMatchObject({ post: true, state: { phase: 'sending' } });
    expect(verdictStep(c, { t: 'choose', verdict: 'rejected', note: '', now: 1 }).state).toBe(c);
  });
  it('words every answer', () => {
    const sending = { phase: 'sending' as const, verdict: 'approved' as const, note: '' };
    const res = (status: number, body: unknown = {}, waiting = true) => verdictStep(sending, { t: 'result', status, body, host: 'fyre', waiting }).state;
    expect(res(200)).toEqual({ phase: 'sent', verdict: 'approved', text: 'Approved. Sent to the session on fyre.' });
    expect(res(200, {}, false)).toMatchObject({ text: 'Approved. The session will get it when it next checks.' });
    expect(res(200, { waiting: false })).toMatchObject({ text: 'Approved. The session will get it when it next checks.' });
    // the hub's `delivered` wins: a session that closed seconds ago still reads waiting for 90 s
    expect(res(200, { ok: true, delivered: false, waiting: true })).toMatchObject({ text: 'Approved. The session will get it when it next checks.' });
    expect(res(200, { ok: true, delivered: true, waiting: false })).toMatchObject({ text: 'Approved. Sent to the session on fyre.' });
    expect(res(409)).toEqual({ phase: 'final', text: 'Already answered.' });
    expect(res(410)).toEqual({ phase: 'final', text: 'This review is no longer open.' });
    expect(res(500, { error: 'internal' })).toEqual({ phase: 'idle', error: 'The hub answered 500 (internal). Nothing was sent.' });
  });
});
