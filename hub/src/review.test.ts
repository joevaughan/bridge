// Increment 3.1, the hub (docs/PHASE3.md section 3): text review. A fake tool
// server (host token) submits and polls; a fake person (sign-in cookie) reads,
// comments, edits and gives the verdict.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { startLive, LiveCtx, httpReq, waitUntil, post, E, LIVE_PUBLIC, PYRA_TOKEN, FENG_TOKEN, tmp } from './testkit';
import { decideCall } from './fake-decide';
import { parseReview } from './review';
import type { AppOptions } from './app';

const SID = '0123abcd-0000-4000-8000-000000000e01';
const SID2 = '0123abcd-0000-4000-8000-000000000e02';
const CWD = '/home/joe/src/quills';
const FAST = { holdMs: 300, waitingMs: 500 };
const HOST = { Authorization: `Bearer ${PYRA_TOKEN}` };

async function start(o: { signin?: boolean; timings?: Partial<typeof FAST>; app?: Partial<AppOptions> } = {}): Promise<LiveCtx> {
  return startLive({ signin: o.signin, app: { reviewTimings: { ...FAST, ...(o.timings ?? {}) }, ...(o.app ?? {}) } });
}

interface Conn {
  base: string;
  token: string;
  host: string;
}

function conn(c: LiveCtx, host = 'pyra'): Conn {
  return { base: c.base, host, token: host === 'feng' ? FENG_TOKEN : PYRA_TOKEN };
}

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

function file(p: string, text: string, label: string | null = null) {
  return { path: p, label, sha256: sha(text), bytes: Buffer.byteLength(text), eol: 'lf', text };
}

const CHAPTER = 'Chapter 4\n\nThe rain had not stopped for three days.\nShe opened the door.\n';

function reviewBody(o: Partial<{ id: string; session_id: string | null; title: string; ask: string; revises: string | null; files: unknown[]; cwd: string; tool_use_id: string | null }> = {}) {
  return {
    v: 1,
    session_id: o.session_id === undefined ? SID : o.session_id,
    label: 'quills/writer',
    cwd: o.cwd ?? CWD,
    tool_use_id: o.tool_use_id ?? null,
    id: o.id ?? crypto.randomUUID(),
    title: o.title ?? 'Chapter 4, second draft',
    ask: o.ask ?? 'Is the opening too slow?',
    revises: o.revises ?? null,
    files: o.files ?? [file('chapters/04.md', CHAPTER, 'Chapter 4'), file('notes.txt', 'Notes\r\n')],
  };
}

const submit = (k: Conn, body: unknown) => decideCall(k.base, '/hooks/review', { method: 'POST', token: k.token, host: k.host, body });
const poll = (k: Conn, id: string, q = '', signal?: AbortSignal) => decideCall(k.base, `/hooks/review/${id}${q}`, { token: k.token, host: k.host, signal });
const gone = (k: Conn, id: string) => decideCall(k.base, `/hooks/review/${id}/gone`, { method: 'POST', token: k.token, host: k.host });
const fileOf = (k: Conn, id: string, p: string) => decideCall(k.base, `/hooks/review/${id}/file?path=${encodeURIComponent(p)}`, { token: k.token, host: k.host });
const folder = (k: Conn, q: string) => decideCall(k.base, `/hooks/reviews${q}`, { token: k.token, host: k.host });

function event(c: LiveCtx, sid: string, name: string, extra: Record<string, unknown> = {}) {
  return post(c.base, E(sid, name, extra), { Authorization: `Bearer ${PYRA_TOKEN}`, 'X-Bridge-Host': 'pyra' });
}

async function get(c: LiveCtx, p: string, headers: Record<string, string> = { Cookie: c.cookie }) {
  const r = await httpReq(c.base, p, { headers });
  return { status: r.status, raw: r.body, body: r.body ? JSON.parse(r.body) : null };
}

async function act(c: LiveCtx, method: string, p: string, action: string, body: unknown = {}, headers: Record<string, string> = {}) {
  const r = await httpReq(c.base, p, {
    method,
    headers: { Cookie: c.cookie, 'X-Bridge-Action': action, Origin: LIVE_PUBLIC, 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: r.status, body: r.body ? JSON.parse(r.body) : null };
}

const verdict = (c: LiveCtx, id: string, v: unknown) => act(c, 'POST', `/api/reviews/${id}/verdict`, 'verdict', v);
const comment = (c: LiveCtx, id: string, body: unknown) => act(c, 'POST', `/api/reviews/${id}/comments`, 'review', body);
const putFile = (c: LiveCtx, id: string, pos: number | string, body: unknown) => act(c, 'PUT', `/api/reviews/${id}/files/${pos}`, 'review', body);

async function sseCollect(base: string, headers: Record<string, string>, ms: number, opened?: () => void): Promise<Array<[string, string]>> {
  const ac = new AbortController();
  const res = await fetch(base + '/api/events', { signal: ac.signal, headers });
  assert.equal(res.status, 200);
  opened?.();
  const out: Array<[string, string]> = [];
  const timer = setTimeout(() => ac.abort(), ms);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const name = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (name && data) out.push([name, data]);
      }
    }
  } catch (e) {
    if ((e as Error).name !== 'AbortError') throw e;
  } finally {
    clearTimeout(timer);
  }
  return out;
}

// ---- the submission's limits ----------------------------------------------------------------

test('submission: the limits of 2.4 re-checked, each with its code (and the path when it is one file\'s)', () => {
  const ok = reviewBody();
  assert.ok(parseReview(JSON.stringify(ok)).ok);
  assert.ok(parseReview(JSON.stringify({ ...ok, later: 1 })).ok, 'unknown top-level keys ignored');
  const big = 'x'.repeat(512 * 1024);
  const cases: Array<[string, unknown, string, string?]> = [
    ['v', { ...ok, v: 2 }, 'bad_request'],
    ['id', { ...ok, id: 'abc' }, 'bad_request'],
    ['title empty', { ...ok, title: '' }, 'bad_request'],
    ['title 121', { ...ok, title: 'x'.repeat(121) }, 'bad_request'],
    ['ask 2001', { ...ok, ask: 'x'.repeat(2001) }, 'bad_request'],
    ['no files', { ...ok, files: [] }, 'bad_request'],
    ['11 files', { ...ok, files: Array.from({ length: 11 }, (_, i) => file(`f${i}.md`, 'x')) }, 'too_many'],
    ['label 81', { ...ok, files: [file('a.md', 'x', 'l'.repeat(81))] }, 'bad_request', 'a.md'],
    ['sha', { ...ok, files: [{ ...file('a.md', 'x'), sha256: 'nope' }] }, 'bad_request', 'a.md'],
    ['eol', { ...ok, files: [{ ...file('a.md', 'x'), eol: 'cr' }] }, 'bad_request', 'a.md'],
    ['file too large', { ...ok, files: [file('big.md', big + 'y')] }, 'too_large', 'big.md'],
    ['bytes too large', { ...ok, files: [{ ...file('big.md', 'x'), bytes: 512 * 1024 + 1 }] }, 'too_large', 'big.md'],
    ['total too large', { ...ok, files: [1, 2, 3, 4, 5].map((i) => file(`p${i}.md`, 'x'.repeat(450 * 1024))) }, 'too_large'],
    ['NUL', { ...ok, files: [file('a.md', 'a\u0000b')] }, 'not_text', 'a.md'],
    ['lone surrogate', { ...ok, files: [file('a.md', 'a\ud800b')] }, 'not_text', 'a.md'],
    ['duplicate', { ...ok, files: [file('a.md', 'x'), file('a.md', 'y')] }, 'duplicate', 'a.md'],
    ['..', { ...ok, files: [file('../secrets.md', 'x')] }, 'outside_folder', '../secrets.md'],
    ['absolute', { ...ok, files: [file('/etc/passwd', 'x')] }, 'outside_folder', '/etc/passwd'],
    ['drive', { ...ok, files: [file('C:/x.md', 'x')] }, 'outside_folder', 'C:/x.md'],
    ['backslash', { ...ok, files: [file('a\\b.md', 'x')] }, 'outside_folder', 'a\\b.md'],
    ['.git', { ...ok, files: [file('sub/.git/config', 'x')] }, 'outside_folder', 'sub/.git/config'],
    ['empty segment', { ...ok, files: [file('a//b.md', 'x')] }, 'bad_request', 'a//b.md'],
  ];
  for (const [name, b, code, p] of cases) {
    const r = parseReview(JSON.stringify(b));
    assert.deepEqual(r, { ok: false, error: code, ...(p !== undefined ? { path: p } : {}) }, name);
  }
  // Exactly at the limits is fine: 512 KB in one file, astral characters, CRLF.
  assert.ok(parseReview(JSON.stringify({ ...ok, files: [file('max.md', big), file('emoji.md', 'a \ud83d\ude00 b\r\n')] })).ok);
});

test('POST /hooks/review: 400 with the code and path, 413 above 3 MB while reading, 429 past 20 an hour per session', async () => {
  const c = await start();
  try {
    const k = conn(c);
    assert.deepEqual(await submit(k, reviewBody({ files: [file('../x.md', 'x')] })), { status: 400, body: { error: 'outside_folder', path: '../x.md' } });
    assert.equal((await submit(k, { ...reviewBody(), pad: 'x'.repeat(3 * 1024 * 1024) })).status, 413);
    // Two MB of text is accepted (the 3 MB limit is for this path only).
    const two = [1, 2, 3, 4].map((i) => file(`p${i}.md`, 'y'.repeat(500 * 1024)));
    assert.equal((await submit(k, reviewBody({ files: two }))).status, 200);
    for (let i = 1; i < 20; i++) assert.equal((await submit(k, reviewBody({ files: [file('a.md', `v${i}`)] }))).status, 200);
    assert.deepEqual(await submit(k, reviewBody()), { status: 429, body: { error: 'rate_limited' } });
    assert.equal((await submit(k, reviewBody({ session_id: SID2 }))).status, 200, 'per session');
    // Every other path keeps its own limit.
    assert.equal((await decideCall(c.base, '/hooks/report', { method: 'POST', token: PYRA_TOKEN, host: 'pyra', body: { pad: 'x'.repeat(100 * 1024) } })).status, 413);
  } finally {
    await c.close();
  }
});

// ---- ids, versions, threads -----------------------------------------------------------------

test('same id twice is harmless; revises numbers versions in a thread; unknown or another host\'s id starts a thread and leaks nothing', async () => {
  const c = await start();
  try {
    const k = conn(c);
    const feng = conn(c, 'feng');
    const v1 = reviewBody();
    assert.deepEqual((await submit(k, v1)).body, { state: 'pending', id: v1.id, version: 1, need: [] });
    assert.deepEqual((await submit(k, v1)).body, { state: 'pending', id: v1.id, version: 1, need: [] }, 'again');
    const v2 = reviewBody({ revises: v1.id, title: 'Chapter 4, third draft' });
    assert.deepEqual((await submit(k, v2)).body, { state: 'pending', id: v2.id, version: 2, need: [] });
    const v3 = reviewBody({ revises: v2.id });
    assert.equal((await submit(k, v3)).body.version, 3, 'revising any version of the thread');
    const unknown = reviewBody({ revises: crypto.randomUUID() });
    assert.deepEqual((await submit(k, unknown)).body, { state: 'pending', id: unknown.id, version: 1, need: [], revises: 'unknown' });
    const junk = reviewBody({ revises: 'not-an-id' });
    assert.deepEqual((await submit(k, junk)).body, { state: 'pending', id: junk.id, version: 1, need: [], revises: 'unknown' });
    // Another host's id: exactly as unknown.
    const theirs = reviewBody({ revises: v1.id });
    assert.deepEqual((await submit(feng, theirs)).body, { state: 'pending', id: theirs.id, version: 1, need: [], revises: 'unknown' });
    // The same id from another host is refused like a foreign id.
    const unknownPoll = await poll(feng, crypto.randomUUID(), '?wait=0');
    assert.deepEqual(unknownPoll, { status: 404, body: { error: 'not_found' } });
    assert.deepEqual(await submit(feng, v1), unknownPoll);
    assert.deepEqual(await poll(feng, v1.id, '?wait=0'), unknownPoll);
    assert.deepEqual(await gone(feng, v1.id), unknownPoll);
    assert.deepEqual(await fileOf(feng, v1.id, 'notes.txt'), unknownPoll);
    assert.equal(c.app.reviews.stats().pending, 6, 'feng could not end pyra\'s review');
    // The thread, as the person sees it.
    const full = (await get(c, `/api/reviews/${v2.id}`)).body;
    assert.equal(full.thread, v1.id);
    assert.deepEqual(full.versions.map((x: any) => [x.id, x.version, x.state]), [
      [v1.id, 1, 'pending'],
      [v2.id, 2, 'pending'],
      [v3.id, 3, 'pending'],
    ]);
  } finally {
    await c.close();
  }
});

// ---- the long poll and delivery -------------------------------------------------------------

test('long poll: held, woken by the verdict; ?wait=0 answers at once; the answer marks it delivered and repeats', async () => {
  const c = await start({ timings: { holdMs: 5000 } });
  try {
    const k = conn(c);
    const b = reviewBody();
    await submit(k, b);
    let t0 = Date.now();
    assert.deepEqual((await poll(k, b.id, '?wait=0')).body, { state: 'pending' });
    assert.ok(Date.now() - t0 < 1000);
    assert.equal((await poll(k, b.id, '?wait=1')).status, 400);
    const held = poll(k, b.id);
    await waitUntil(() => c.app.reviews.stats().held === 1);
    // A comment, an edit, then the verdict.
    const cm = await comment(c, b.id, { path: 'chapters/04.md', start: 11, end: 51, text: 'Too slow here.' });
    assert.equal(cm.status, 201);
    assert.equal((await putFile(c, b.id, 0, { edited_text: CHAPTER.replace('three', 'four') })).status, 200);
    assert.equal((await get(c, `/api/reviews/${b.id}`)).body.delivered, false);
    t0 = Date.now();
    const v = await verdict(c, b.id, { verdict: 'changes', note: 'Tighten the opening.' });
    assert.deepEqual(v, { status: 200, body: { ok: true, delivered: true, waiting: true } });
    const got = await held;
    assert.ok(Date.now() - t0 < 1000, 'woken at once');
    assert.deepEqual(got.body, {
      state: 'answered',
      title: 'Chapter 4, second draft',
      verdict: 'changes',
      note: 'Tighten the opening.',
      comments: [{ path: 'chapters/04.md', line: 3, quote: 'The rain had not stopped for three days.', text: 'Too slow here.' }],
      files: [
        { kind: 'text', path: 'chapters/04.md', sha256: sha(CHAPTER), edited: true, text: CHAPTER, edited_text: CHAPTER.replace('three', 'four') },
        { kind: 'text', path: 'notes.txt', sha256: sha('Notes\r\n'), edited: false },
      ],
    });
    assert.equal((await get(c, `/api/reviews/${b.id}`)).body.delivered, true);
    assert.deepEqual((await poll(k, b.id, '?wait=0')).body, got.body, 'repeats');
    assert.ok(c.logs.some((l) => l === `review delivered: pyra ${b.id.slice(0, 8)}`));
    // review_file: his text, now fixed.
    assert.deepEqual((await fileOf(k, b.id, 'chapters/04.md')).body, { edited: true, edited_text: CHAPTER.replace('three', 'four') });
    assert.deepEqual((await fileOf(k, b.id, 'notes.txt')).body, { edited: false });
    assert.deepEqual(await fileOf(k, b.id, 'nope.md'), { status: 404, body: { error: 'no_such_file' } });
  } finally {
    await c.close();
  }
});

test('silence, the server going and SessionEnd do not end a review: waiting turns false, the verdict waits for the next poll', async () => {
  const c = await start({ timings: { holdMs: 5000, waitingMs: 300 } });
  try {
    const k = conn(c);
    await event(c, SID, 'SessionStart', { cwd: CWD });
    const b = reviewBody();
    await submit(k, b);
    assert.equal((await get(c, '/api/sessions')).body.sessions[0].review.waiting, false, 'no poll yet');
    const ac = new AbortController();
    const held = poll(k, b.id, '', ac.signal).catch(() => null);
    await waitUntil(() => c.app.reviews.stats().held === 1);
    assert.equal((await get(c, '/api/sessions')).body.sessions[0].review.waiting, true);
    ac.abort();
    await held;
    await event(c, SID, 'SessionEnd');
    await event(c, SID, 'Stop');
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(c.app.reviews.stats().pending, 1, 'still pending');
    const item = (await get(c, '/api/reviews')).body.items[0];
    assert.deepEqual([item.state, item.waiting], ['pending', false]);
    assert.deepEqual((await verdict(c, b.id, { verdict: 'approved' })).body, { ok: true, delivered: false, waiting: false });
    const got = (await poll(k, b.id, '?wait=0')).body;
    assert.deepEqual([got.state, got.verdict, got.note], ['answered', 'approved', '']);
  } finally {
    await c.close();
  }
});

test('GET /hooks/reviews?cwd=&undelivered=1: this host\'s reviews of that folder, pending or uncollected, oldest first', async () => {
  const c = await start();
  try {
    const k = conn(c);
    const a = reviewBody();
    const b = reviewBody({ session_id: null });
    const d = reviewBody();
    const other = reviewBody({ cwd: '/home/joe/other' });
    for (const x of [a, b, d, other]) await submit(k, x);
    await submit(conn(c, 'feng'), reviewBody());
    await verdict(c, b.id, { verdict: 'approved' }); // answered, not delivered
    await verdict(c, d.id, { verdict: 'approved' });
    await poll(k, d.id, '?wait=0'); // delivered
    const r = await folder(k, `?cwd=${encodeURIComponent(CWD)}&undelivered=1`);
    assert.deepEqual(r.body, {
      items: [
        { id: a.id, title: a.title, state: 'pending' },
        { id: b.id, title: b.title, state: 'answered' },
      ],
    });
    assert.deepEqual((await folder(conn(c, 'feng'), `?cwd=${encodeURIComponent('/nowhere')}&undelivered=1`)).body, { items: [] });
    for (const q of ['', '?cwd=/x', '?undelivered=1', `?cwd=${CWD}&undelivered=0`, `?cwd=a&cwd=b&undelivered=1`]) assert.equal((await folder(k, q)).status, 400, q);
    assert.equal((await decideCall(c.base, '/hooks/reviews?cwd=/x&undelivered=1', { method: 'POST', token: PYRA_TOKEN, host: 'pyra' })).status, 405);
  } finally {
    await c.close();
  }
});

// ---- drafts, comments, the verdict, dismiss -------------------------------------------------

test('drafts: PUT edited text (null or the submitted text clears it, 1 MB, position checked); comments with range, line and quote computed by the hub', async () => {
  const c = await start();
  try {
    const k = conn(c);
    const text = 'One\nTwo \ud83d\ude00 three\nFour';
    const b = reviewBody({ files: [file('a.md', text), file('b.md', 'B')] });
    await submit(k, b);
    assert.deepEqual(await putFile(c, b.id, 0, { edited_text: 'One\nTwo' }), { status: 200, body: { ok: true, edited: true } });
    assert.equal((await get(c, `/api/reviews/${b.id}`)).body.files[0].edited_text, 'One\nTwo');
    assert.deepEqual(await putFile(c, b.id, 0, { edited_text: text }), { status: 200, body: { ok: true, edited: false } }, 'equal clears');
    assert.equal((await get(c, `/api/reviews/${b.id}`)).body.files[0].edited_text, null);
    await putFile(c, b.id, 1, { edited_text: 'BB' });
    assert.deepEqual(await putFile(c, b.id, 1, { edited_text: null }), { status: 200, body: { ok: true, edited: false } });
    assert.deepEqual(await putFile(c, b.id, 0, { edited_text: 'x'.repeat(1024 * 1024 + 1) }), { status: 400, body: { error: 'too_large' } });
    assert.equal((await putFile(c, b.id, 0, { edited_text: 'x'.repeat(1024 * 1024) })).status, 200);
    assert.deepEqual(await putFile(c, b.id, 0, { edited_text: 'a\u0000' }), { status: 400, body: { error: 'not_text' } });
    assert.deepEqual(await putFile(c, b.id, 2, { edited_text: 'x' }), { status: 404, body: { error: 'no_such_file' } });
    assert.equal((await putFile(c, b.id, 'x', { edited_text: 'x' })).status, 404);
    assert.equal((await putFile(c, b.id, 0, { edited_text: 3 })).status, 400);
    assert.equal((await putFile(c, b.id, 0, { text: 'x' })).status, 400);
    assert.equal((await act(c, 'POST', `/api/reviews/${b.id}/files/0`, 'review', { edited_text: 'x' })).status, 405);
    // Comments. 'Two 😀 three' starts at 4; the emoji is two UTF-16 units at 8..10.
    const c1 = await comment(c, b.id, { path: 'a.md', start: 4, end: 16, text: 'Nice line.' });
    assert.equal(c1.status, 201);
    assert.deepEqual({ ...c1.body, id: undefined, created_at: undefined, updated_at: undefined }, {
      id: undefined, path: 'a.md', start: 4, end: 16, line: 2, quote: 'Two \ud83d\ude00 three', text: 'Nice line.', created_at: undefined, updated_at: undefined, by: 'joe',
    });
    for (const [body, code] of [
      [{ path: 'a.md', start: 9, end: 12, text: 'x' }, 'bad_range'], // inside the surrogate pair
      [{ path: 'a.md', start: 3, end: 3, text: 'x' }, 'bad_range'],
      [{ path: 'a.md', start: -1, end: 2, text: 'x' }, 'bad_range'],
      [{ path: 'a.md', start: 0, end: text.length + 1, text: 'x' }, 'bad_range'],
      [{ path: 'a.md', start: 0.5, end: 2, text: 'x' }, 'bad_range'],
      [{ path: 'nope.md', start: 0, end: 1, text: 'x' }, 'no_such_file'],
      [{ path: 'a.md', start: 0, end: 1, text: '' }, 'bad_text'],
      [{ path: 'a.md', start: 0, end: 1, text: 'x'.repeat(2001) }, 'bad_text'],
      [{ path: 'a.md', start: 0, end: 1, text: 'x', line: 9 }, 'bad_request'],
    ] as Array<[unknown, string]>) {
      assert.deepEqual(await comment(c, b.id, body), { status: 400, body: { error: code } }, JSON.stringify(body));
    }
    // A long passage: the quote is cut to 200.
    const long = reviewBody({ files: [file('long.md', 'y'.repeat(500))] });
    await submit(k, long);
    assert.equal((await comment(c, long.id, { path: 'long.md', start: 0, end: 500, text: 'All of it.' })).body.quote.length, 200);
    // Edit and delete.
    const e = await act(c, 'PUT', `/api/reviews/${b.id}/comments/${c1.body.id}`, 'review', { text: 'Nicer line.' });
    assert.deepEqual([e.status, e.body.text, e.body.start], [200, 'Nicer line.', 4]);
    assert.equal((await act(c, 'PUT', `/api/reviews/${b.id}/comments/nope`, 'review', { text: 'x' })).status, 404);
    assert.equal((await act(c, 'PUT', `/api/reviews/${b.id}/comments/${c1.body.id}`, 'review', { text: '' })).status, 400);
    assert.deepEqual(await act(c, 'DELETE', `/api/reviews/${b.id}/comments/${c1.body.id}`, 'review', ''), { status: 200, body: { ok: true } });
    assert.equal((await get(c, `/api/reviews/${b.id}`)).body.comments.length, 0);
    // At most 200 (long.md already has one).
    for (let i = 0; i < 199; i++) assert.equal((await comment(c, long.id, { path: 'long.md', start: i, end: i + 1, text: `c${i}` })).status, 201, String(i));
    assert.deepEqual(await comment(c, long.id, { path: 'long.md', start: 0, end: 1, text: 'one more' }), { status: 400, body: { error: 'too_many' } });
  } finally {
    await c.close();
  }
});

test('verdict 200/409/410; nothing editable after it; dismiss tells a waiting poll "gone: dismissed" and leaves the lists', async () => {
  const c = await start({ timings: { holdMs: 5000 } });
  try {
    const k = conn(c);
    const a = reviewBody();
    await submit(k, a);
    const cm = await comment(c, a.id, { path: 'notes.txt', start: 0, end: 5, text: 'Hm.' });
    for (const bad of [{ verdict: 'maybe' }, { verdict: 'approved', note: 'x'.repeat(4001) }, { verdict: 'approved', extra: 1 }, 'nope']) {
      assert.deepEqual(await verdict(c, a.id, bad), { status: 400, body: { error: 'bad_verdict' } });
    }
    assert.equal((await verdict(c, a.id, { verdict: 'approved', note: 'x'.repeat(4000) })).status, 200);
    assert.deepEqual(await verdict(c, a.id, { verdict: 'rejected' }), { status: 409, body: { error: 'already_answered' } });
    assert.deepEqual(await putFile(c, a.id, 0, { edited_text: 'late' }), { status: 409, body: { error: 'not_pending', state: 'answered' } });
    assert.equal((await comment(c, a.id, { path: 'notes.txt', start: 0, end: 1, text: 'late' })).status, 409);
    assert.equal((await act(c, 'PUT', `/api/reviews/${a.id}/comments/${cm.body.id}`, 'review', { text: 'late' })).status, 409);
    assert.equal((await act(c, 'DELETE', `/api/reviews/${a.id}/comments/${cm.body.id}`, 'review', '')).status, 409);
    assert.equal((await verdict(c, crypto.randomUUID(), { verdict: 'approved' })).status, 404);
    // Dismiss a pending review with a poll waiting.
    const b = reviewBody();
    await submit(k, b);
    const held = poll(k, b.id);
    await waitUntil(() => c.app.reviews.stats().held === 1);
    assert.deepEqual(await act(c, 'POST', `/api/reviews/${b.id}/dismiss`, 'dismiss'), { status: 200, body: { ok: true } });
    assert.deepEqual((await held).body, { state: 'gone', reason: 'dismissed' });
    assert.deepEqual(await verdict(c, b.id, { verdict: 'approved' }), { status: 410, body: { error: 'gone', reason: 'dismissed' } });
    assert.ok(c.logs.some((l) => l === `review gone: pyra ${b.id.slice(0, 8)} dismissed`));
    // Both leave the lists (the answered one too, once dismissed) but stay readable by id.
    await act(c, 'POST', `/api/reviews/${a.id}/dismiss`, 'dismiss');
    assert.deepEqual((await get(c, '/api/reviews')).body.items, []);
    const ga = (await get(c, `/api/reviews/${a.id}`)).body;
    assert.deepEqual([ga.state, ga.dismissed, ga.verdict], ['answered', true, 'approved']);
    // The server's own cancel.
    const d = reviewBody();
    await submit(k, d);
    assert.deepEqual((await gone(k, d.id)).body, { state: 'gone', id: d.id, reason: 'cancelled' });
    assert.deepEqual((await poll(k, d.id, '?wait=0')).body, { state: 'gone', reason: 'cancelled' });
  } finally {
    await c.close();
  }
});

test('person API: cookie only (host tokens 403), the action header and Origin on writes; list paging and filters; no text in the list', async () => {
  const c = await start();
  try {
    const k = conn(c);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const b = reviewBody({ title: `T${i}` });
      await submit(k, b);
      ids.push(b.id);
    }
    await verdict(c, ids[0], { verdict: 'approved' });
    const list = (await get(c, '/api/reviews')).body.items;
    assert.deepEqual(list.map((x: any) => x.title), ['T2', 'T1', 'T0']);
    assert.deepEqual(Object.keys(list[0]), ['id', 'thread', 'version', 'host', 'session_id', 'label', 'cwd', 'project_id', 'project_name', 'workspace_id', 'workspace_name', 'colour', 'slot', 'agent', 'title', 'ask', 'state', 'waiting', 'verdict', 'files', 'audio', 'comments', 'at', 'answered_at']);
    assert.deepEqual(list[0].files, [
      { position: 0, kind: 'text', path: 'chapters/04.md', label: 'Chapter 4', bytes: Buffer.byteLength(CHAPTER), edited: false },
      { position: 1, kind: 'text', path: 'notes.txt', label: null, bytes: 7, edited: false },
    ]);
    assert.ok(!JSON.stringify(list).includes('The rain'), 'no file text in the list');
    assert.deepEqual((await get(c, '/api/reviews?state=pending')).body.items.map((x: any) => x.title), ['T2', 'T1']);
    assert.deepEqual((await get(c, `/api/reviews?before=${ids[2]}&limit=1`)).body.items.map((x: any) => x.title), ['T1']);
    for (const q of ['?state=open', '?limit=0', '?limit=201', '?before=nope', '?state=all&state=pending']) assert.equal((await get(c, '/api/reviews' + q)).status, 400, q);
    const full = (await get(c, `/api/reviews/${ids[1]}`)).body;
    assert.deepEqual(full.files[0], { position: 0, kind: 'text', path: 'chapters/04.md', label: 'Chapter 4', bytes: Buffer.byteLength(CHAPTER), sha256: sha(CHAPTER), eol: 'lf', edited: false, text: CHAPTER, edited_text: null });
    assert.equal((await get(c, `/api/reviews/${crypto.randomUUID()}`)).status, 404);
    // Host tokens: 403 on every route; no cookie: 401.
    for (const p of ['/api/reviews', `/api/reviews/${ids[1]}`]) {
      assert.equal((await get(c, p, HOST)).status, 403, p);
      assert.equal((await get(c, p, {})).status, 401, p);
    }
    const writes: Array<[string, string, string, unknown]> = [
      ['POST', `/api/reviews/${ids[1]}/verdict`, 'verdict', { verdict: 'approved' }],
      ['POST', `/api/reviews/${ids[1]}/dismiss`, 'dismiss', {}],
      ['POST', `/api/reviews/${ids[1]}/comments`, 'review', { path: 'notes.txt', start: 0, end: 1, text: 'x' }],
      ['PUT', `/api/reviews/${ids[1]}/files/0`, 'review', { edited_text: 'x' }],
    ];
    for (const [m, p, a, b] of writes) {
      assert.equal((await act(c, m, p, a, b, { Cookie: '', Authorization: `Bearer ${PYRA_TOKEN}` })).status, 403, `${p} host`);
      assert.equal((await act(c, m, p, 'nope', b)).status, 403, `${p} action`);
      assert.equal((await act(c, m, p, a, b, { Origin: '' })).status, 403, `${p} no Origin`);
      assert.equal((await act(c, m, p, a, b, { Origin: 'http://evil.example' })).status, 403, `${p} bad Origin`);
    }
    assert.equal((await get(c, `/api/reviews/${ids[1]}`)).body.state, 'pending', 'nothing of that decided anything');
  } finally {
    await c.close();
  }
});

// ---- sessions, counts, events --------------------------------------------------------------

test('sessions carry review for a person only; needing you for both; the SSE review event to persons only', async () => {
  const c = await start();
  try {
    await event(c, SID, 'SessionStart', { cwd: CWD });
    await event(c, SID, 'Stop', { last_assistant_message: 'Submitted.' });
    const before = await get(c, '/api/waiting', HOST);
    assert.deepEqual([before.body.blocking, before.body.yourTurn], [0, 1]);
    const k = conn(c);
    const b = reviewBody({ title: 'R-TITLE', ask: 'R-ASK' });
    let pf: Array<[string, string]> = [];
    let hf: Array<[string, string]> = [];
    await Promise.all([
      sseCollect(c.base, { Cookie: c.cookie }, 1200).then((x) => (pf = x)),
      sseCollect(c.base, HOST, 1200, () => {
        setTimeout(() => void submit(k, b).then(() => verdict(c, b.id, { verdict: 'changes' })), 200);
      }).then((x) => (hf = x)),
    ]);
    const evs = pf.filter(([n]) => n === 'review').map(([, d]) => JSON.parse(d));
    assert.deepEqual(evs, [
      { id: b.id, thread: b.id, version: 1, session_id: SID, host: 'pyra', title: 'R-TITLE', state: 'pending' },
      { id: b.id, thread: b.id, version: 1, session_id: SID, host: 'pyra', title: 'R-TITLE', state: 'answered' },
    ]);
    for (const [n, d] of hf) {
      assert.notEqual(n, 'review');
      for (const t of ['R-TITLE', 'R-ASK', '"review"', 'reviews_pending']) assert.ok(!d.includes(t), `${t} on a host stream`);
    }
    // A pending one, read through the APIs.
    const b2 = reviewBody({ title: 'R2' });
    const b3 = reviewBody({ title: 'R3' });
    await submit(k, b2);
    await submit(k, b3);
    const ps = (await get(c, '/api/sessions')).body.sessions[0];
    assert.deepEqual(ps.review, { id: b2.id, title: 'R2', version: 1, files: 2, audio: 0, duration: null, agent: null, since: ps.review.since, waiting: false });
    assert.equal(ps.reviews_pending, 2);
    assert.equal(ps.needs_you, true);
    assert.equal(ps.status, 'done', 'a person sees the hook status');
    for (const p of ['/api/sessions', '/api/waiting']) {
      const h = await get(c, p, HOST);
      // (the one word "review" as `bridge_need` is allowed: no review field, title or count)
      assert.ok(!h.raw.includes('"review":') && !h.raw.includes('R2') && !h.raw.includes('reviews_pending'), p);
      const s = h.body.sessions[0];
      assert.deepEqual([s.status, s.needs_you, s.bridge_need], ['needs_input', true, 'review'], p);
    }
    for (const h of [HOST, { Cookie: c.cookie }]) assert.equal((await get(c, '/api/waiting', h)).body.blocking, 1);
    // A pending review with no session counts too.
    await submit(k, reviewBody({ session_id: null }));
    for (const h of [HOST, { Cookie: c.cookie }]) assert.equal((await get(c, '/api/waiting', h)).body.blocking, 2);
  } finally {
    await c.close();
  }
});

// ---- restart, pruning, off, secrets ---------------------------------------------------------

test('a pending review survives a hub restart (waiting false until a poll); the verdict reaches the next poll', async () => {
  const dataDir = tmp();
  let c = await start({ timings: { holdMs: 5000 }, app: { dataDir } });
  const b = reviewBody();
  try {
    await submit(conn(c), b);
    const held = poll(conn(c), b.id);
    await waitUntil(() => c.app.reviews.stats().held === 1);
    await c.close();
    assert.deepEqual((await held).body, { state: 'pending' }, 'told pending at shutdown');
  } catch (e) {
    await c.close();
    throw e;
  }
  c = await start({ timings: { holdMs: 5000 }, app: { dataDir } });
  try {
    assert.equal(c.app.reviews.stats().pending, 1);
    const item = (await get(c, '/api/reviews')).body.items[0];
    assert.deepEqual([item.id, item.state, item.waiting], [b.id, 'pending', false]);
    assert.deepEqual((await submit(conn(c), b)).body, { state: 'pending', id: b.id, version: 1, need: [] }, 're-POST');
    const held = poll(conn(c), b.id);
    await waitUntil(() => c.app.reviews.stats().held === 1);
    await verdict(c, b.id, { verdict: 'approved' });
    assert.equal((await held).body.verdict, 'approved');
  } finally {
    await c.close();
  }
});

test('pruning: answered and gone reviews older than 90 days go with their files and comments; a pending one never', async () => {
  const dataDir = tmp();
  let clock = Date.now();
  let c = await start({ app: { dataDir, now: () => clock } });
  const old = reviewBody();
  const pend = reviewBody();
  try {
    await submit(conn(c), old);
    await comment(c, old.id, { path: 'notes.txt', start: 0, end: 1, text: 'x' });
    await verdict(c, old.id, { verdict: 'approved' });
    await submit(conn(c), pend);
  } finally {
    await c.close();
  }
  clock += 89 * 86400_000;
  c = await start({ app: { dataDir, now: () => clock } });
  try {
    assert.equal((await get(c, `/api/reviews/${old.id}`)).status, 200);
  } finally {
    await c.close();
  }
  clock += 2 * 86400_000;
  c = await start({ app: { dataDir, now: () => clock } });
  try {
    assert.equal((await get(c, `/api/reviews/${old.id}`)).status, 404);
    assert.equal((await get(c, `/api/reviews/${pend.id}`)).body.state, 'pending');
    assert.ok(c.logs.some((l) => l === 'review: pruned 1'));
  } finally {
    await c.close();
  }
});

test('sign-in mode off: {"state":"off"} on the host endpoints and nothing stored; the person API is 403', async () => {
  const c = await start({ signin: false });
  try {
    const k = conn(c);
    const b = reviewBody();
    assert.deepEqual(await submit(k, b), { status: 200, body: { state: 'off' } });
    assert.deepEqual((await poll(k, b.id)).body, { state: 'off' });
    assert.deepEqual((await gone(k, b.id)).body, { state: 'off' });
    assert.deepEqual((await fileOf(k, b.id, 'a.md')).body, { state: 'off' });
    assert.deepEqual((await folder(k, `?cwd=${CWD}&undelivered=1`)).body, { state: 'off' });
    assert.equal(c.app.reviews.stats().pending, 0);
    for (const p of ['/api/reviews', `/api/reviews/${b.id}`]) assert.deepEqual((await get(c, p, {})).body, { error: 'sign_in_required' }, p);
    const r = await httpReq(c.base, `/api/reviews/${b.id}/verdict`, { method: 'POST', headers: { 'X-Bridge-Action': 'verdict', Origin: LIVE_PUBLIC }, body: '{}' });
    assert.equal(r.status, 403);
    assert.equal((await submit({ ...k, token: 'nope-0123456789abcdefghijkl' }, b)).status, 401);
  } finally {
    await c.close();
  }
});

test('the text of a review (title, ask, file text, paths, note, comments, drafts) appears in no log line', async () => {
  const SECRET = 'S3CRET-review-horse-battery-3141';
  const c = await start({ timings: { holdMs: 5000 } });
  const dataDir = c.dataDir;
  try {
    const k = conn(c);
    const text = `Opening ${SECRET} line.\nSecond line.`;
    const b = reviewBody({ title: `t ${SECRET}`, ask: `a ${SECRET}`, files: [file(`dir/${SECRET}.md`, text, `l ${SECRET}`)] });
    assert.equal((await submit(k, b)).status, 200);
    await comment(c, b.id, { path: `dir/${SECRET}.md`, start: 0, end: 7, text: `c ${SECRET}` });
    await putFile(c, b.id, 0, { edited_text: `edited ${SECRET}` });
    await verdict(c, b.id, { verdict: 'changes', note: `n ${SECRET}` });
    const got = (await poll(k, b.id, '?wait=0')).body;
    assert.ok(JSON.stringify(got).includes(SECRET), 'the host gets the text back');
  } finally {
    await c.close();
  }
  for (const l of c.logs) assert.ok(!l.includes(SECRET), `leaked into a log line: ${l}`);
  assert.ok(c.logs.some((l) => /^review: pyra [0-9a-f]{8} v1 1 files \d+ bytes session 0123abcd$/.test(l)));
  assert.ok(c.logs.some((l) => /^review verdict: pyra [0-9a-f]{8} changes comments 1 edited 1 by joe$/.test(l)));
  void dataDir;
});

test('agent attribution joins on tool_use_id, as questions do', async () => {
  const c = await start();
  try {
    await event(c, SID, 'SessionStart', { cwd: CWD });
    await event(c, SID, 'PreToolUse', { tool_name: 'mcp__bridge__submit_for_review', tool_use_id: 'toolu_R1', agent_id: 'sub-1', agent_type: 'writer' });
    const b = reviewBody({ tool_use_id: 'toolu_R1' });
    await submit(conn(c), b);
    assert.deepEqual((await get(c, '/api/sessions')).body.sessions[0].review.agent, { id: 'sub-1', type: 'writer' });
    const late = reviewBody({ tool_use_id: 'toolu_R2' });
    await submit(conn(c), late);
    await event(c, SID, 'PreToolUse', { tool_name: 'mcp__bridge__submit_for_review', tool_use_id: 'toolu_R2', agent_id: 'sub-2', agent_type: 'editor' });
    assert.deepEqual((await get(c, `/api/reviews/${late.id}`)).body.agent, { id: 'sub-2', type: 'editor' });
  } finally {
    await c.close();
  }
});
