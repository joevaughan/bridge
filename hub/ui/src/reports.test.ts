import { describe, expect, it } from 'vitest';
import {
  parseUndelivered,
  undeliveredLine,
  ago,
  folderName,
  goneWords,
  orphanAsks,
  parseAsks,
  waitsOnYou,
  answerBody,
  askOutcome,
  blockedUnread,
  contextLong,
  countByKind,
  isSendKey,
  keepUnread,
  markRead,
  mergeReports,
  parseAsk,

  parseReportEvent,
  parseReports,
  parseSessionReport,
  reportsQuery,
  reportWho,
  shownReports,
  withoutReports,
  type Report,
} from './reports';

const NOW = Date.parse('2026-12-17T15:00:00Z');
const at = (min: number) => new Date(NOW - min * 60000).toISOString();
const R = (id: string, min: number, p: Partial<Report> = {}): Report => ({
  id, session_id: 's', host: 'pyra', label: 'songs/arranger', kind: 'done', title: 't' + id, summary: '', artifacts: [], next: '', at: at(min),
  unread: false, full: true, project_name: '', role: '', colour: null, agent_type: '', cwd: '', ...p,
});

describe('reading reports', () => {
  it('keeps the contract fields and drops what is not a report', () => {
    const list = parseReports({ reports: [
      { id: 'r1', session_id: 'a', host: 'pyra', label: 'songs/arranger', kind: 'review', title: 'Mix v3', summary: 'S', artifacts: [{ path: '/x.wav', what: 'mix' }, { what: 'no path' }], next: 'N', at: at(1), unread: true },
      { id: 'r2', kind: 'party', title: 'x' },
      null,
      { id: 7, kind: 'done', title: 'numeric id' },
    ] });
    expect(list.map((r) => [r.id, r.kind, r.unread])).toEqual([['r1', 'review', true], ['7', 'done', false]]);
    expect(list[0].artifacts).toEqual([{ path: '/x.wav', what: 'mix' }]);
    expect(parseReports({ items: [{ id: 'a', kind: 'blocked' }] })[0].kind).toBe('blocked');
    expect(parseReports('nope')).toEqual([]);
  });
  it('reads the SSE event as an unread stub, and the session field', () => {
    const e = parseReportEvent({ id: 'r9', session_id: 's', host: 'feng', kind: 'blocked', title: 'Build broke', at: at(0) })!;
    expect([e.unread, e.full, e.summary]).toEqual([true, false, '']);
    expect(parseSessionReport({ id: 'r9', kind: 'review', title: 'x', at: at(0), unread: true })).toEqual({ id: 'r9', kind: 'review', title: 'x', at: at(0), unread: true });
    expect(parseSessionReport({ id: 'r9', kind: 'nope' })).toBeNull();
  });
});

describe('the list', () => {
  it('merges by id, newest first, and never moves a row because it is unread', () => {
    const m = mergeReports([R('a', 30), R('b', 10, { unread: true })], [R('c', 20), R('a', 30)]);
    expect(m.map((r) => r.id)).toEqual(['b', 'c', 'a']);
  });
  it('lets the full copy win over an SSE stub, and read anywhere means read', () => {
    const stub = { ...R('x', 1, { unread: true }), full: false, summary: '' };
    const full = R('x', 1, { summary: 'Full text', unread: true });
    expect(mergeReports([stub], [full])[0].summary).toBe('Full text');
    expect(mergeReports([full], [stub])[0].summary).toBe('Full text');
    expect(mergeReports([R('y', 1, { unread: false })], [R('y', 1, { unread: true })])[0].unread).toBe(false);
  });
  it('marks one or all read, and counts by kind', () => {
    const l = [R('a', 1, { kind: 'blocked', unread: true }), R('b', 2, { kind: 'review', unread: true }), R('c', 3, { kind: 'review' })];
    expect(markRead(l, 'a').map((r) => r.unread)).toEqual([false, true, false]);
    expect(markRead(l, null).every((r) => !r.unread)).toBe(true);
    const c = countByKind(l);
    expect([c.all.n, c.all.unread, c.review.n, c.review.unread, c.blocked.unread, c.done.n]).toEqual([3, 2, 2, 1, 1, 0]);
  });
  it('shows unread only, with or without a kind, and keeps a row that is read while the filter is on', () => {
    const l = [R('a', 1, { kind: 'blocked', unread: true }), R('b', 2, { kind: 'review', unread: true }), R('c', 3, { kind: 'review' }), R('d', 4)];
    const ids = (x: Report[]) => x.map((r) => r.id);
    expect(ids(shownReports(l, null, null))).toEqual(['a', 'b', 'c', 'd']);
    expect(ids(shownReports(l, 'review', null))).toEqual(['b', 'c']);
    const keep = keepUnread(new Set(), l);
    expect(ids(shownReports(l, null, keep))).toEqual(['a', 'b']);
    expect(ids(shownReports(l, 'review', keep))).toEqual(['b']);
    expect(ids(shownReports(l, 'done', keep))).toEqual([]);
    // read while the filter is on: the row stays, in its place
    const read = markRead(l, 'a');
    expect(ids(shownReports(read, null, keepUnread(keep, read)))).toEqual(['a', 'b']);
    // a new unread report arrives: it joins; mark all read removes nothing
    const more = markRead([R('n', 0, { unread: true }), ...read], null);
    keepUnread(keep, [R('n', 0, { unread: true }), ...read]);
    expect(ids(shownReports(more, null, keepUnread(keep, more)))).toEqual(['n', 'a', 'b']);
    // switched off and on again: only what is unread now
    expect(ids(shownReports(more, null, keepUnread(new Set(), more)))).toEqual([]);
  });
  it('hides dismissed reports, whatever a late fetch still returns', () => {
    const l = [R('a', 1), R('b', 2, { unread: true }), R('c', 3)];
    expect(withoutReports(l, new Set())).toBe(l);
    expect(withoutReports(l, new Set(['b', 'zz'])).map((r) => r.id)).toEqual(['a', 'c']);
    expect(withoutReports(mergeReports(l, [R('b', 2, { unread: true })]), new Set(['b'])).map((r) => r.id)).toEqual(['a', 'c']);
    expect(countByKind(withoutReports(l, new Set(['b']))).all.unread).toBe(0);
  });
  it('names who reported', () => {
    expect(reportWho({ project_name: '', role: '', label: 'songs/arranger', host: 'pyra' })).toEqual({ project: 'songs', role: 'arranger', host: 'pyra' });
    expect(reportWho({ project_name: 'Songs', role: 'arranger', label: 'x', host: 'pyra' })).toEqual({ project: 'Songs', role: 'arranger', host: 'pyra' });
    expect(reportWho({ project_name: '', role: '', label: '', host: 'feng' }).project).toBe('no session');
  });
  it('says how long ago, and builds the page query', () => {
    expect([ago(at(0), NOW), ago(at(4), NOW), ago(at(130), NOW), ago(at(60 * 50), NOW), ago('x', NOW)]).toEqual(['now', '4 min', '2 h', '2 d', '']);
    expect(reportsQuery({ limit: 50 })).toBe('?limit=50');
    expect(reportsQuery({ limit: 50, before: 'r 1', kind: 'review' })).toBe('?limit=50&before=r+1&kind=review');
  });
  it('an unread blocked report keeps its session in Needs you', () => {
    expect(blockedUnread({ id: '1', kind: 'blocked', title: '', at: '', unread: true })).toBe(true);
    expect(blockedUnread({ id: '1', kind: 'blocked', title: '', at: '', unread: false })).toBe(false);
    expect(blockedUnread({ id: '1', kind: 'review', title: '', at: '', unread: true })).toBe(false);
    expect(blockedUnread(null)).toBe(false);
  });
});

describe('questions', () => {
  it('reads an ask', () => {
    const a = parseAsk({ id: 'q1', question: 'Which key?', context: 'C', options: [{ label: 'D', description: 'bright' }, { label: '' }, { description: 'x' }], agent: { id: 'a', type: 'researcher' }, since: at(2) })!;
    expect([a.id, a.question, a.options, a.agent]).toEqual(['q1', 'Which key?', [{ label: 'D', description: 'bright' }], { id: 'a', type: 'researcher' }]);
    expect(parseAsk({ id: 'q', question: 5 })).toBeNull();
    expect(parseAsk({ question: 'x' })).toBeNull();
  });
  it('builds the answer body: option only, text only, both', () => {
    expect(answerBody(1, '')).toEqual({ option: 1, text: null });
    expect(answerBody(1, '   ')).toEqual({ option: 1, text: null });
    expect(answerBody(null, 'Go with D major')).toEqual({ option: null, text: 'Go with D major' });
    expect(answerBody(0, 'and keep the pipes')).toEqual({ option: 0, text: 'and keep the pipes' });
    expect(answerBody(null, '  ')).toBeNull();
    expect(answerBody(null, 'x'.repeat(5000))!.text!.length).toBe(4000);
  });
  it('Ctrl or Cmd with Enter sends; plain Enter and Shift+Enter do not', () => {
    expect(isSendKey({ key: 'Enter', ctrlKey: true })).toBe(true);
    expect(isSendKey({ key: 'Enter', metaKey: true })).toBe(true);
    expect(isSendKey({ key: 'Enter' })).toBe(false);
    expect(isSendKey({ key: 'Enter', shiftKey: true })).toBe(false);
    expect(isSendKey({ key: 'Enter', ctrlKey: true, isComposing: true })).toBe(false);
    expect(isSendKey({ key: 'a', ctrlKey: true })).toBe(false);
  });
  it('words what the hub answered', () => {
    expect(askOutcome(200, {})).toEqual({ kind: 'sent' });
    expect(askOutcome(410, { error: 'gone' })).toEqual({ kind: 'final', text: 'No longer waiting for an answer.' });
    expect(askOutcome(409, {})).toEqual({ kind: 'final', text: 'Already answered.' });
    expect(askOutcome(401, null)).toEqual({ kind: 'signin' });
    expect(askOutcome(500, { error: 'internal' })).toEqual({ kind: 'failed', text: 'The hub answered 500 (internal). Your answer is still here.' });
  });
  it('collapses a long context', () => {
    expect(contextLong('one\ntwo')).toBe(false);
    expect(contextLong('l\n'.repeat(7))).toBe(true);
    expect(contextLong('x'.repeat(700))).toBe(true);
  });
});

describe('2.2 hub shapes', () => {
  it('lists every pending question and finds those without a known session', () => {
    const asks = parseAsks({ asks: [
      { id: 'a1', question: 'On a card?', session_id: 's1', host: 'pyra' },
      { id: 'a2', question: 'No session', session_id: null, host: 'feng', cwd: '/Users/joe/src/x' },
      { id: 'a3', question: 'Unknown session', session_id: 'zz', host: 'pyra', label: 'tintean/lead' },
    ] });
    expect(orphanAsks(asks, new Set(['s1']), new Set(['a1'])).map((a) => a.id)).toEqual(['a2', 'a3']);
    expect(parseAsks(null)).toEqual([]);
    expect([folderName('/Users/joe/src/x/'), folderName('E:\\src\\veoj'), folderName('')]).toEqual(['x', 'veoj', '']);
  });
  it('words why a question ended', () => {
    expect(goneWords('session_ended')).toBe('No longer waiting for an answer: the session ended.');
    expect(goneWords('cancelled')).toBe('No longer waiting for an answer: the agent stopped waiting.');
    expect(goneWords('expired')).toBe('No longer waiting for an answer.');
    expect(askOutcome(410, { error: 'gone', reason: 'session_ended' }).kind).toBe('final');
    expect(askOutcome(200, { ok: true, state: 'waiting' })).toEqual({ kind: 'sent' });
    expect(askOutcome(400, { error: 'bad_answer' }).kind).toBe('failed');
  });
  it('needs_you from the hub wins; a request always waits', () => {
    const blocked = { id: 'r', kind: 'blocked' as const, title: '', at: '', unread: true };
    expect(waitsOnYou({ report: blocked })).toBe(true);
    expect(waitsOnYou({ report: blocked, needs_you: false })).toBe(false); // a new prompt cleared it
    expect(waitsOnYou({ needs_you: true })).toBe(true);
    expect(waitsOnYou({ request: {}, needs_you: false })).toBe(true);
    expect(waitsOnYou({})).toBe(false);
  });
});

describe('undelivered answers', () => {
  it('reads them, tolerating the key being absent', () => {
    expect(parseUndelivered({ asks: [] })).toEqual([]);
    const u = parseUndelivered({ undelivered: [{ id: 'u1', host: 'pyra', session_id: null, label: 'x/y', question: 'Q?', answer: { text: 'A', option: 1 }, answered_by: 'joe', answered_at: '', reason: 'server_gone' }, { nope: 1 }] });
    expect(u.map((x) => [x.id, x.answer, x.session_id])).toEqual([['u1', { text: 'A', option: 1 }, null]]);
  });
  it('words the line, cutting a long question', () => {
    expect(undeliveredLine({ question: 'Which key?', reason: 'server_gone' })).toBe('Your answer to \u201cWhich key?\u201d was not delivered: the session stopped waiting.');
    const long = undeliveredLine({ question: 'x'.repeat(200), reason: 'session_ended' });
    expect(long).toContain('…\u201d was not delivered: the session ended.');
    expect(long.length).toBeLessThan(140);
  });
});
