// Phase 3.1 for the mock hub (docs/PHASE3.md section 3.3 and 3.4): reviews as a person reads and
// answers them. A two-version thread of one chapter on fyre (v1 answered "changes" with two
// comments and an edit, v2 pending), and a pending single-file review from another project with
// no session. Not part of the bundle.
import { ORPHAN, V1, V1_EDITED, V2 } from './review-chapter.mjs';
import { audioApi, audioFileOut } from './review-audio.mjs';

const MIN = 60_000;
const DEFAULT = { verdict: 'ok', save: 'ok', comment: 'ok' };
export const reviewDev = { ...DEFAULT };
export let reviewLog = [];

const sha = (t) => 'f'.repeat(56) + String(t.length).padStart(8, '0');
const words = (t, q) => {
  const s = t.indexOf(q);
  if (s < 0) throw new Error('fixture quote not found: ' + q);
  return { start: s, end: s + q.length };
};
const lineOf = (t, at) => t.slice(0, at).split('\n').length;

let cseq = 0;
function comment(path, text, quote, body, at) {
  const r = words(text, quote);
  return { id: 'c' + ++cseq, path, start: r.start, end: r.end, line: lineOf(text, r.start), quote: quote.slice(0, 200), text: body, created_at: at, updated_at: at, by: 'joe' };
}

/** The reviews of one world. `sid` is the editor session's id. */
export function reviewsFor(now, sid) {
  const ago = (m) => new Date(now - m * MIN).toISOString();
  const path = 'chapters/04-the-chapel-at-low-tide.md';
  const r1 = {
    id: 'rv-1a2b3c4d-0001', thread: 'rv-1a2b3c4d-0001', version: 1, host: 'fyre', session_id: sid, label: 'quills-and-swoon/editor', cwd: 'E:\\src\\veoj\\quills-and-swoon',
    agent: null, title: 'Chapter 4: The Chapel at Low Tide', ask: 'Does the scene earn its ending, or is it too quiet? And is the narrator too dry in the doorway exchange?',
    state: 'answered', reason: '', waiting: false, verdict: 'changes', note: 'Close. Warm up the doorway, and cut one of the two lanterns.',
    created_at: ago(26 * 60), answered_at: ago(25 * 60), dismissed: false,
    files: [{ position: 0, path, label: 'Chapter 4', sha256: sha(V1), bytes: V1.length, eol: 'lf', text: V1, edited_text: V1_EDITED }],
    comments: [
      comment(path, V1, 'The lantern guttered. He looked at her hands', 'Second lantern in two pages. Cut one of them.', ago(25 * 60 + 5)),
      comment(path, V1, '"I was passing," she said, which was a lie', 'Too dry. Let him notice the lie.', ago(25 * 60 + 3)),
    ],
  };
  const r2 = {
    ...r1, id: 'rv-1a2b3c4d-0002', version: 2, state: 'pending', verdict: null, note: '', waiting: true, created_at: ago(14), answered_at: null,
    ask: 'Second draft: your edit is in, one lantern is gone and the doorway is warmer. Does it hold now?',
    files: [{ position: 0, path, label: 'Chapter 4', sha256: sha(V2), bytes: V2.length, eol: 'lf', text: V2, edited_text: null }],
    comments: [],
  };
  const o = {
    id: 'rv-9f8e7d6c-0001', thread: 'rv-9f8e7d6c-0001', version: 1, host: 'fyre', session_id: null, label: 'back-issues/writer', cwd: 'E:\\src\\veoj\\back-issues',
    agent: null, title: 'Issue 8 lead: The Waiting Room', ask: 'Is the opening funny enough to carry the page?', state: 'pending', reason: '', waiting: false, verdict: null, note: '',
    created_at: ago(95), answered_at: null, dismissed: false,
    files: [{ position: 0, path: 'content/issue-08/the-waiting-room.md', label: '', sha256: sha(ORPHAN), bytes: ORPHAN.length, eol: 'lf', text: ORPHAN, edited_text: null }],
    comments: [],
  };
  return [r1, r2, o];
}

const listItem = (r) => ({
  id: r.id, thread: r.thread, version: r.version, host: r.host, session_id: r.session_id, label: r.label, cwd: r.cwd, agent: r.agent, title: r.title, ask: r.ask,
  state: r.state, reason: r.reason, waiting: r.waiting, verdict: r.verdict, note: r.note,
  files: r.files.map((f) => (f.kind === 'audio'
    ? { position: f.position, kind: 'audio', path: f.path, label: f.label, bytes: f.bytes, format: f.format, duration: f.duration, edited: f.edits.length > 0 }
    : { position: f.position, kind: 'text', path: f.path, label: f.label, bytes: f.bytes, edited: f.edited_text !== null })),
  comments: r.comments.length, at: r.created_at, answered_at: r.answered_at,
});

const whole = (list, r) => ({
  ...listItem(r),
  files: r.files.map((f) => (f.kind === 'audio' ? audioFileOut(f) : { position: f.position, kind: 'text', path: f.path, label: f.label, bytes: f.bytes, sha256: f.sha256, eol: f.eol, text: f.text, edited_text: f.edited_text, edited: f.edited_text !== null })),
  comments: r.comments.map(({ by, updated_at, ...c }) => c),
  versions: list.filter((x) => x.thread === r.thread).sort((a, b) => a.version - b.version).map((x) => ({ id: x.id, version: x.version, state: x.state, verdict: x.verdict, at: x.created_at })),
});

/** The session field of section 3.4 (oldest pending one), and the count. */
export function sessionReview(list, sid) {
  const p = list.filter((r) => r.session_id === sid && r.state === 'pending' && !r.dismissed).sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
  if (!p.length) return {};
  const r = p[0];
  return { review: { id: r.id, title: r.title, version: r.version, files: r.files.length, audio: r.files.filter((f) => f.kind === 'audio').length, agent: r.agent, since: r.created_at, waiting: r.waiting }, reviews_pending: p.length };
}

export function pendingCount(list) {
  return list.filter((r) => r.state === 'pending' && !r.dismissed).length;
}

const event = (r) => ({ id: r.id, thread: r.thread, version: r.version, session_id: r.session_id, host: r.host, title: r.title, state: r.state });

/**
 * The person's API. `p` is the path, `body` the parsed JSON (or null), `emit(ev)` sends the SSE
 * `review` event and a new state. Returns [status, body] or null when the path is not a review path.
 */
export function reviewApi(list, method, p, q, body, action, emit) {
  const log = (status) => reviewLog.push({ ts: new Date().toISOString(), method, path: p, action, body, status });
  if (p === '/api/reviews' && method === 'GET') {
    const state = q.get('state') || 'pending';
    const limit = Math.max(1, Math.min(200, Number(q.get('limit')) || 50));
    let l = list.filter((r) => !r.dismissed && (state === 'all' || r.state === 'pending')).sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    if (q.get('before')) {
      const i = l.findIndex((r) => r.id === q.get('before'));
      if (i >= 0) l = l.slice(i + 1);
    }
    return [200, { items: l.slice(0, limit).map(listItem) }];
  }
  const m = /^\/api\/reviews\/([^/]+)(\/.*)?$/.exec(p);
  if (!m) return null;
  const r = list.find((x) => x.id === decodeURIComponent(m[1]));
  const rest = m[2] || '';
  if (!r) return log(404), [404, { error: 'not_found' }];
  if (rest === '' && method === 'GET') return [200, whole(list, r)];
  const need = (a) => action === a;
  // 3.2: media, edits.
  const au = audioApi(r, method, rest, body, need, log);
  if (au) return au;
  const fm = /^\/files\/(\d+)$/.exec(rest);
  if (fm && method === 'PUT') {
    if (!need('review')) return log(403), [403, { error: 'missing X-Bridge-Action' }];
    if (reviewDev.save === 'fail') return log(500), [500, { error: 'internal' }];
    if (r.state !== 'pending') return log(409), [409, { error: 'not_pending' }];
    const f = r.files.find((x) => x.position === Number(fm[1]));
    if (!f) return log(404), [404, { error: 'not_found' }];
    if (f.kind === 'audio') return log(400), [400, { error: 'not_text' }];
    const t = body && typeof body.edited_text === 'string' ? body.edited_text : null;
    if (t !== null && t.length > 1024 * 1024) return log(413), [413, { error: 'too_large' }];
    f.edited_text = t === null || t === f.text ? null : t;
    log(200);
    return [200, { ok: true, edited: f.edited_text !== null }];
  }
  if (rest === '/comments' && method === 'POST') {
    if (!need('review')) return log(403), [403, { error: 'missing X-Bridge-Action' }];
    if (reviewDev.comment === 'fail') return log(500), [500, { error: 'internal' }];
    if (r.state !== 'pending') return log(409), [409, { error: 'not_pending' }];
    const f = r.files.find((x) => x.path === body?.path && x.kind !== 'audio');
    const ok = f && Number.isInteger(body.start) && Number.isInteger(body.end) && body.start >= 0 && body.end > body.start && body.end <= f.text.length && typeof body.text === 'string' && body.text.trim() && body.text.length <= 2000;
    if (!ok) return log(400), [400, { error: 'bad_range' }];
    if (r.comments.length >= 200) return log(409), [409, { error: 'too_many' }];
    const now = new Date().toISOString();
    const c = { id: 'c' + ++cseq, path: f.path, start: body.start, end: body.end, line: lineOf(f.text, body.start), quote: f.text.slice(body.start, body.end).slice(0, 200), text: body.text, created_at: now, updated_at: now, by: 'joe' };
    r.comments.push(c);
    log(200);
    const { by, updated_at, ...pub } = c;
    return [200, pub];
  }
  const cm = /^\/comments\/([^/]+)$/.exec(rest);
  if (cm && (method === 'PUT' || method === 'DELETE')) {
    if (!need('review')) return log(403), [403, { error: 'missing X-Bridge-Action' }];
    if (r.state !== 'pending') return log(409), [409, { error: 'not_pending' }];
    const i = r.comments.findIndex((x) => x.id === decodeURIComponent(cm[1]));
    if (i < 0) return log(404), [404, { error: 'not_found' }];
    if (method === 'DELETE') {
      r.comments.splice(i, 1);
      log(200);
      return [200, { ok: true }];
    }
    if (!body || typeof body.text !== 'string' || !body.text.trim()) return log(400), [400, { error: 'bad_text' }];
    r.comments[i].text = body.text;
    r.comments[i].updated_at = new Date().toISOString();
    log(200);
    const { by, updated_at, ...pub } = r.comments[i];
    return [200, pub];
  }
  if (rest === '/verdict' && method === 'POST') {
    if (!need('verdict')) return log(403), [403, { error: 'missing X-Bridge-Action' }];
    if (reviewDev.verdict === '500') return log(500), [500, { error: 'internal' }];
    if (reviewDev.verdict === '410' || r.state === 'gone') return log(410), [410, { error: 'gone', reason: r.reason || 'dismissed' }];
    if (reviewDev.verdict === '409' || r.state === 'answered') return log(409), [409, { error: 'already_answered' }];
    if (!body || !['approved', 'changes', 'rejected'].includes(body.verdict) || (body.note !== undefined && typeof body.note !== 'string')) return log(400), [400, { error: 'bad_verdict' }];
    Object.assign(r, { state: 'answered', verdict: body.verdict, note: body.note || '', answered_at: new Date().toISOString() });
    log(200);
    emit(event(r));
    return [200, { ok: true, state: 'answered', waiting: r.waiting }];
  }
  if (rest === '/dismiss' && method === 'POST') {
    if (!need('dismiss')) return log(403), [403, { error: 'missing X-Bridge-Action' }];
    if (r.state === 'pending') Object.assign(r, { state: 'gone', reason: 'dismissed' });
    r.dismissed = true;
    log(200);
    emit(event(r));
    return [200, { ok: true }];
  }
  return log(405), [405, { error: 'method' }];
}

export function resetReviewDev() {
  Object.assign(reviewDev, DEFAULT);
  reviewLog = [];
}
