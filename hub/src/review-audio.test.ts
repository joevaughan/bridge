// Increment 3.2, the hub (docs/PHASE3.md sections 8 to 10): audio review. A fake
// tool server (host token) submits a review with audio, uploads the bytes it is
// asked for and polls; a fake person (sign-in cookie) plays ranges, marks edits
// and gives the verdict.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startLive, LiveCtx, httpReq, waitUntil, post, E, LIVE_PUBLIC, PYRA_TOKEN, FENG_TOKEN, tmp } from './testkit';
import { decideCall } from './fake-decide';
import { parseReview, parseRange, AUDIO_TYPES, storeMaxFromEnv } from './review';
import type { AppOptions } from './app';

const SID = '0123abcd-0000-4000-8000-000000000a01';
const CWD = '/home/joe/src/lattice/shows/sparks';
const HOST = { Authorization: `Bearer ${PYRA_TOKEN}` };
const DAY = 86400_000;

async function start(o: { timings?: Record<string, number>; app?: Partial<AppOptions> } = {}): Promise<LiveCtx> {
  return startLive({ app: { reviewTimings: { holdMs: 300, waitingMs: 500, ...(o.timings ?? {}) }, ...(o.app ?? {}) } });
}

interface Conn {
  base: string;
  token: string;
  host: string;
}

function conn(c: LiveCtx, host = 'pyra'): Conn {
  return { base: c.base, host, token: host === 'feng' ? FENG_TOKEN : PYRA_TOKEN };
}

const sha = (b: string | Buffer) => crypto.createHash('sha256').update(b).digest('hex');

/** Bytes that look like a WAV to a person; the hub never looks inside. */
function wav(n: number, seed = 1): Buffer {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + seed * 17) & 255;
  b.write('RIFF', 0);
  if (n >= 12) b.write('WAVE', 8);
  return b;
}

const TIMELINE = [
  { id: 'l1', start: 1, end: 3, kind: 'line', who: 'Marv', text: 'Hello there.' },
  { start: 0, end: 1, kind: 'sfx', text: 'THEME STING: brass, gears.', extra: 'dropped' },
  { id: 'l2', start: 4, end: 6.5, kind: 'line', who: 'Gimbolt', text: 'It is a very good drawing of a sword, Marv.' },
  { start: 7, end: 12, kind: 'music', text: 'Theme' },
];
/** As stored: sorted by start, unknown keys dropped, absent fields null. */
const SORTED = [
  { id: null, start: 0, end: 1, kind: 'sfx', who: null, text: 'THEME STING: brass, gears.' },
  { id: 'l1', start: 1, end: 3, kind: 'line', who: 'Marv', text: 'Hello there.' },
  { id: 'l2', start: 4, end: 6.5, kind: 'line', who: 'Gimbolt', text: 'It is a very good drawing of a sword, Marv.' },
  { id: null, start: 7, end: 12, kind: 'music', who: null, text: 'Theme' },
];

function peaks(v = 5) {
  return { v: 1, n: 2000, min: Array(2000).fill(-v), max: Array(2000).fill(v) };
}

function audio(p: string, bytes: Buffer, o: { format?: string; duration?: number | null; peaks?: unknown; timeline?: unknown; label?: string | null } = {}) {
  return {
    kind: 'audio',
    path: p,
    label: o.label ?? null,
    sha256: sha(bytes),
    bytes: bytes.length,
    format: o.format ?? p.slice(p.lastIndexOf('.') + 1),
    duration: o.duration === undefined ? 12.5 : o.duration,
    peaks: o.peaks === undefined ? null : o.peaks,
    timeline: o.timeline === undefined ? TIMELINE : o.timeline,
  };
}

const SCRIPT = '# S01E01\n\nMARV: Hello there.\n';

function text(p: string, t: string) {
  return { kind: 'text', path: p, label: null, sha256: sha(t), bytes: Buffer.byteLength(t), eol: 'lf', text: t };
}

function body(files: unknown[], o: Partial<{ id: string; revises: string | null; title: string; ask: string; session_id: string | null }> = {}) {
  return {
    v: 1,
    session_id: o.session_id === undefined ? SID : o.session_id,
    label: 'lattice/studio',
    cwd: CWD,
    tool_use_id: null,
    id: o.id ?? crypto.randomUUID(),
    title: o.title ?? 'S01E01 mix',
    ask: o.ask ?? 'Does the cold open land?',
    revises: o.revises ?? null,
    files,
  };
}

const submit = (k: Conn, b: unknown) => decideCall(k.base, '/hooks/review', { method: 'POST', token: k.token, host: k.host, body: b });
const poll = (k: Conn, id: string, q = '') => decideCall(k.base, `/hooks/review/${id}${q}`, { token: k.token, host: k.host });
const gone = (k: Conn, id: string) => decideCall(k.base, `/hooks/review/${id}/gone`, { method: 'POST', token: k.token, host: k.host });
const fileOf = (k: Conn, id: string, p: string) => decideCall(k.base, `/hooks/review/${id}/file?path=${encodeURIComponent(p)}`, { token: k.token, host: k.host });

/** `PUT …/files/<pos>/content` with a consistent Content-Length (the body sent is exactly `bytes`). */
function upload(k: Conn, id: string, pos: number, bytes: Buffer, o: { sha?: string; type?: string; noLength?: boolean } = {}): Promise<{ status: number; body: any }> {
  const u = new URL(k.base);
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${k.token}`,
      'X-Bridge-Host': k.host,
      'Content-Type': o.type ?? 'application/octet-stream',
      'X-Bridge-Sha256': o.sha ?? sha(bytes),
    };
    if (!o.noLength) headers['Content-Length'] = String(bytes.length);
    const r = http.request({ host: u.hostname, port: u.port, path: `/hooks/review/${id}/files/${pos}/content`, method: 'PUT', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const t = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, body: t ? JSON.parse(t) : null });
      });
    });
    r.on('error', reject);
    // Without a Content-Length, Node frames the body chunked.
    if (o.noLength) {
      r.write(bytes);
      r.end();
    } else r.end(bytes);
  });
}

/** An upload held open on a raw socket: the head and `first` are sent now, the rest later (or never). */
function rawUpload(k: Conn, id: string, pos: number, whole: Buffer, first: number) {
  const u = new URL(k.base);
  const sock = net.connect(Number(u.port), u.hostname);
  const chunks: Buffer[] = [];
  const done = new Promise<{ status: number; body: any }>((resolve) => {
    sock.on('data', (c: Buffer) => chunks.push(c));
    sock.on('error', () => {});
    sock.on('close', () => {
      const all = Buffer.concat(chunks).toString('utf8');
      const m = /^HTTP\/1\.1 (\d+)/.exec(all);
      const i = all.indexOf('\r\n\r\n');
      const b = i >= 0 ? all.slice(i + 4) : '';
      let parsed: any = null;
      try {
        parsed = b ? JSON.parse(b) : null;
      } catch {
        parsed = b;
      }
      resolve({ status: m ? Number(m[1]) : 0, body: parsed });
    });
  });
  const head =
    `PUT /hooks/review/${id}/files/${pos}/content HTTP/1.1\r\nHost: x\r\nConnection: close\r\nAuthorization: Bearer ${k.token}\r\nX-Bridge-Host: ${k.host}\r\n` +
    `Content-Type: application/octet-stream\r\nContent-Length: ${whole.length}\r\nX-Bridge-Sha256: ${sha(whole)}\r\n\r\n`;
  sock.write(head);
  sock.write(whole.subarray(0, first));
  return { sock, done, finish: () => sock.write(whole.subarray(first)) };
}

async function bin(c: LiveCtx, p: string, headers: Record<string, string> = { Cookie: c.cookie }, method = 'GET'): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  const u = new URL(c.base);
  return new Promise((resolve, reject) => {
    const r = http.request({ host: u.hostname, port: u.port, path: p, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (x: Buffer) => chunks.push(x));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    r.end();
  });
}

async function get(c: LiveCtx, p: string, headers: Record<string, string> = { Cookie: c.cookie }) {
  const r = await httpReq(c.base, p, { headers });
  return { status: r.status, raw: r.body, body: r.body ? JSON.parse(r.body) : null };
}

async function act(c: LiveCtx, method: string, p: string, action: string, b: unknown = {}, headers: Record<string, string> = {}) {
  const r = await httpReq(c.base, p, {
    method,
    headers: { Cookie: c.cookie, 'X-Bridge-Action': action, Origin: LIVE_PUBLIC, 'Content-Type': 'application/json', ...headers },
    body: typeof b === 'string' ? b : JSON.stringify(b),
  });
  return { status: r.status, body: r.body ? JSON.parse(r.body) : null };
}

const verdict = (c: LiveCtx, id: string, v: unknown) => act(c, 'POST', `/api/reviews/${id}/verdict`, 'verdict', v);
const addEdit = (c: LiveCtx, id: string, e: unknown) => act(c, 'POST', `/api/reviews/${id}/edits`, 'review', e);
const media = (c: LiveCtx, id: string, pos: number, b: unknown) => act(c, 'PUT', `/api/reviews/${id}/files/${pos}/media`, 'review', b);

function storeFiles(dataDir: string): string[] {
  const root = path.join(dataDir, 'reviews');
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  for (const d of fs.readdirSync(root, { withFileTypes: true })) if (d.isDirectory()) for (const f of fs.readdirSync(path.join(root, d.name))) out.push(`${d.name}/${f}`);
  return out.sort();
}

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

/** Submits a script and a mix and uploads the mix: a pending review ready for the desk. */
async function ready(c: LiveCtx, o: { mix?: Buffer; extra?: Partial<Parameters<typeof body>[1]>; audioOpts?: Parameters<typeof audio>[2] } = {}) {
  const mix = o.mix ?? wav(1000);
  const b = body([text('script.md', SCRIPT), audio('mix.wav', mix, o.audioOpts)], o.extra);
  const r = await submit(conn(c), b);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.need, [1]);
  assert.deepEqual(await upload(conn(c), b.id, 1, mix), { status: 200, body: { ok: true, need: [] } });
  return { b, mix };
}

// ---- the submission's checks (PHASE3.md 9.1, 10.1) ------------------------------------------

test('submission: audio entries are checked (format, sizes, duration, peaks, timeline) each with its code and path', () => {
  const mix = wav(100);
  const ok = body([text('script.md', SCRIPT), audio('mix.wav', mix, { peaks: peaks() })]);
  const parsed = parseReview(JSON.stringify(ok));
  assert.ok(parsed.ok);
  if (parsed.ok) {
    const a = parsed.body.files[1];
    assert.equal(a.kind, 'audio');
    if (a.kind === 'audio') assert.deepEqual(a.timeline, SORTED, 'sorted by start, unknown keys dropped, absent fields null');
  }
  // A 3.1 entry (no kind) is text.
  const legacy = { ...text('a.md', 'x') } as Record<string, unknown>;
  delete legacy.kind;
  assert.ok(parseReview(JSON.stringify(body([legacy]))).ok);
  assert.ok(parseReview(JSON.stringify(body([audio('mix.wav', mix, { duration: null, timeline: null })]))).ok, 'duration, peaks and timeline may be null');
  assert.ok(parseReview(JSON.stringify(body([{ ...audio('mix.wav', mix), text: null }]))).ok, 'a null text is no text');

  const one = (f: unknown) => body([f]);
  const big = 256 * 1024 * 1024;
  const cue = (x: Record<string, unknown>) => audio('mix.wav', mix, { timeline: [{ start: 0, end: 1, kind: 'line', text: 'x', ...x }] });
  const p = peaks();
  const cases: Array<[string, unknown, string, string?]> = [
    ['unknown kind', one({ ...audio('mix.wav', mix), kind: 'video' }), 'bad_request', 'mix.wav'],
    ['audio with text', one({ ...audio('mix.wav', mix), text: 'x' }), 'bad_request', 'mix.wav'],
    ['format unknown', one(audio('mix.aiff', mix, { format: 'aiff' })), 'bad_request', 'mix.aiff'],
    ['format not the extension', one(audio('mix.wav', mix, { format: 'ogg' })), 'bad_request', 'mix.wav'],
    ['empty', one({ ...audio('mix.wav', mix), bytes: 0 }), 'bad_request', 'mix.wav'],
    ['256 MiB + 1', one({ ...audio('mix.wav', mix), bytes: big + 1 }), 'too_large', 'mix.wav'],
    ['512 MiB together', body([0, 1, 2].map((i) => ({ ...audio(`m${i}.wav`, mix), bytes: 200 * 1024 * 1024 }))), 'too_large'],
    ['5 audio files', body([0, 1, 2, 3, 4].map((i) => audio(`m${i}.wav`, wav(10, i)))), 'too_many'],
    ['duration 0', one(audio('mix.wav', mix, { duration: 0 })), 'bad_request', 'mix.wav'],
    ['duration > 6 h', one(audio('mix.wav', mix, { duration: 6 * 3600 + 1 })), 'bad_request', 'mix.wav'],
    ['duration text', one({ ...audio('mix.wav', mix), duration: '12' }), 'bad_request', 'mix.wav'],
    ['peaks not an object', one(audio('mix.wav', mix, { peaks: [1] })), 'bad_peaks', 'mix.wav'],
    ['peaks v', one(audio('mix.wav', mix, { peaks: { ...p, v: 2 } })), 'bad_peaks', 'mix.wav'],
    ['peaks n', one(audio('mix.wav', mix, { peaks: { ...p, n: 1000 } })), 'bad_peaks', 'mix.wav'],
    ['peaks extra key', one(audio('mix.wav', mix, { peaks: { ...p, rate: 8000 } })), 'bad_peaks', 'mix.wav'],
    ['peaks missing max', one(audio('mix.wav', mix, { peaks: { v: 1, n: 2000, min: p.min } })), 'bad_peaks', 'mix.wav'],
    ['peaks short', one(audio('mix.wav', mix, { peaks: { ...p, min: p.min.slice(1) } })), 'bad_peaks', 'mix.wav'],
    ['peaks 128', one(audio('mix.wav', mix, { peaks: { ...p, max: [128, ...p.max.slice(1)] } })), 'bad_peaks', 'mix.wav'],
    ['peaks -128', one(audio('mix.wav', mix, { peaks: { ...p, min: [-128, ...p.min.slice(1)] } })), 'bad_peaks', 'mix.wav'],
    ['peaks 1.5', one(audio('mix.wav', mix, { peaks: { ...p, max: [1.5, ...p.max.slice(1)] } })), 'bad_peaks', 'mix.wav'],
    ['peaks min > max', one(audio('mix.wav', mix, { peaks: { ...p, min: [9, ...p.min.slice(1)] } })), 'bad_peaks', 'mix.wav'],
    ['timeline not a list', one(audio('mix.wav', mix, { timeline: { cues: [] } })), 'bad_timeline', 'mix.wav'],
    ['2,001 cues', one(audio('mix.wav', mix, { timeline: Array.from({ length: 2001 }, (_, i) => ({ start: i, end: i + 1, kind: 'sfx', text: 'x' })) })), 'bad_timeline', 'mix.wav'],
    ['cue not an object', one(audio('mix.wav', mix, { timeline: ['x'] })), 'bad_timeline', 'mix.wav'],
    ['start < 0', one(cue({ start: -1 })), 'bad_timeline', 'mix.wav'],
    ['end = start', one(cue({ start: 1, end: 1 })), 'bad_timeline', 'mix.wav'],
    ['end text', one(cue({ end: '2' })), 'bad_timeline', 'mix.wav'],
    ['kind', one(cue({ kind: 'speech' })), 'bad_timeline', 'mix.wav'],
    ['text 2,001', one(cue({ text: 'x'.repeat(2001) })), 'bad_timeline', 'mix.wav'],
    ['who 81', one(cue({ who: 'w'.repeat(81) })), 'bad_timeline', 'mix.wav'],
    ['id characters', one(cue({ id: 'a b' })), 'bad_timeline', 'mix.wav'],
    ['id 65', one(cue({ id: 'a'.repeat(65) })), 'bad_timeline', 'mix.wav'],
    ['id repeated', one(audio('mix.wav', mix, { timeline: [{ id: 'a', start: 0, end: 1, kind: 'line', text: 'x' }, { id: 'a', start: 2, end: 3, kind: 'line', text: 'y' }] })), 'bad_timeline', 'mix.wav'],
    ['duplicate path across kinds', body([text('mix.wav', 'x'), audio('mix.wav', mix)]), 'duplicate', 'mix.wav'],
  ];
  for (const [name, b, error, p2] of cases) {
    const r = parseReview(JSON.stringify(b));
    assert.deepEqual(r, { ok: false, error, ...(p2 ? { path: p2 } : {}) }, name);
  }
  // Media types and Range parsing.
  assert.deepEqual(AUDIO_TYPES, { wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', mp3: 'audio/mpeg', flac: 'audio/flac', m4a: 'audio/mp4' });
  assert.deepEqual(parseRange('bytes=0-99', 1000), { start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=900-', 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRange('bytes=-10', 1000), { start: 990, end: 999 });
  assert.deepEqual(parseRange('bytes=-5000', 1000), { start: 0, end: 999 });
  assert.deepEqual(parseRange('bytes=10-5000', 1000), { start: 10, end: 999 });
  assert.equal(parseRange('bytes=1000-', 1000), 'unsatisfiable');
  assert.equal(parseRange('bytes=-0', 1000), 'unsatisfiable');
  for (const h of [undefined, 'bytes=5-2', 'bytes=0-1,5-9', 'items=0-1', 'bytes=-', 'bytes=x-1']) assert.equal(parseRange(h, 1000), 'none', String(h));
  // REVIEW_STORE_MAX_GB.
  assert.deepEqual(storeMaxFromEnv(undefined), { bytes: 20 * 1024 ** 3 });
  assert.deepEqual(storeMaxFromEnv('0.5'), { bytes: 512 * 1024 ** 2 });
  assert.equal(storeMaxFromEnv('lots').bytes, 20 * 1024 ** 3);
  assert.ok(storeMaxFromEnv('-1').error);
});

// ---- uploading ------------------------------------------------------------------------------

test('a mixed submit: need lists the audio, the review is uploading and visible to nobody until the last upload, then pending', async () => {
  const c = await start();
  try {
    const k = conn(c);
    await post(c.base, E(SID, 'SessionStart', { cwd: CWD }), { ...HOST, 'X-Bridge-Host': 'pyra' });
    const mix = wav(3000, 1);
    const master = wav(2000, 2);
    const b = body([text('script.md', SCRIPT), audio('mix.wav', mix), audio('master.ogg', master, { duration: null, timeline: null })]);
    let pf: Array<[string, string]> = [];
    let r: { status: number; body: any } = { status: 0, body: null };
    await sseCollect(c.base, { Cookie: c.cookie }, 700, () => {
      setTimeout(() => void submit(k, b).then((x) => (r = x)), 100);
    }).then((x) => (pf = x));
    assert.deepEqual(r, { status: 200, body: { state: 'uploading', id: b.id, version: 1, need: [1, 2] } });
    assert.ok(!pf.some(([n]) => n === 'review'), 'no event while uploading');
    // Nothing visible: lists, the review, sessions, counts, the folder list, a person's writes, the audio.
    assert.deepEqual((await get(c, '/api/reviews')).body.items, []);
    assert.deepEqual(await get(c, `/api/reviews/${b.id}`).then((x) => [x.status, x.body]), [404, { error: 'not_found' }]);
    const s = (await get(c, '/api/sessions')).body.sessions[0];
    assert.equal(s.review, undefined);
    assert.equal((await get(c, '/api/waiting')).body.blocking, 0);
    assert.equal((await get(c, '/api/waiting', HOST)).body.blocking, 0);
    assert.deepEqual((await decideCall(c.base, `/hooks/reviews?cwd=${encodeURIComponent(CWD)}&undelivered=1`, { token: PYRA_TOKEN, host: 'pyra' })).body, { items: [] });
    assert.equal((await verdict(c, b.id, { verdict: 'approved' })).status, 404);
    assert.equal((await act(c, 'POST', `/api/reviews/${b.id}/dismiss`, 'dismiss')).status, 404);
    assert.equal((await addEdit(c, b.id, { position: 1, kind: 'cut', start: 0, end: 1 })).status, 404);
    assert.equal((await bin(c, `/api/reviews/${b.id}/files/1/audio`)).status, 404);
    // The host sees its own state; the same id again says what is still needed.
    assert.deepEqual((await poll(k, b.id)).body, { state: 'uploading', need: [1, 2] });
    assert.deepEqual((await submit(k, b)).body, { state: 'uploading', id: b.id, version: 1, need: [1, 2] });
    // The first upload; still uploading.
    assert.deepEqual(await upload(k, b.id, 2, master), { status: 200, body: { ok: true, need: [1] } });
    assert.deepEqual((await get(c, '/api/reviews')).body.items, []);
    // The last: pending, shown, an event, needing you.
    let up: { status: number; body: any } = { status: 0, body: null };
    await sseCollect(c.base, { Cookie: c.cookie }, 600, () => {
      setTimeout(() => void upload(k, b.id, 1, mix).then((x) => (up = x)), 100);
    }).then((x) => (pf = x));
    assert.deepEqual(up, { status: 200, body: { ok: true, need: [] } });
    assert.deepEqual(
      pf.filter(([n]) => n === 'review').map(([, d]) => JSON.parse(d)),
      [{ id: b.id, thread: b.id, version: 1, session_id: SID, host: 'pyra', title: 'S01E01 mix', state: 'pending' }],
    );
    assert.deepEqual((await poll(k, b.id, '?wait=0')).body, { state: 'pending' });
    const sess = (await get(c, '/api/sessions')).body.sessions[0];
    assert.deepEqual(sess.review, { id: b.id, title: 'S01E01 mix', version: 1, files: 3, audio: 2, duration: 12.5, agent: null, since: sess.review.since, waiting: true });
    assert.equal((await get(c, '/api/waiting', HOST)).body.blocking, 1);
    // The list: kind per file, audio count; no text.
    const item = (await get(c, '/api/reviews')).body.items[0];
    assert.equal(item.audio, 2);
    assert.deepEqual(item.files, [
      { position: 0, kind: 'text', path: 'script.md', label: null, bytes: Buffer.byteLength(SCRIPT), edited: false },
      { position: 1, kind: 'audio', path: 'mix.wav', label: null, bytes: 3000, edited: false, format: 'wav', duration: 12.5 },
      { position: 2, kind: 'audio', path: 'master.ogg', label: null, bytes: 2000, edited: false, format: 'ogg', duration: null },
    ]);
    // The whole review.
    const full = (await get(c, `/api/reviews/${b.id}`)).body;
    assert.equal(full.files[0].text, SCRIPT);
    assert.deepEqual(full.files[1], {
      position: 1, kind: 'audio', path: 'mix.wav', label: null, bytes: 3000, sha256: sha(mix), edited: false,
      format: 'wav', duration: 12.5, peaks: null, timeline: SORTED, has_audio: true, edits: [],
    });
    assert.equal(full.files[2].timeline, null);
    // Stored once each, named by id and position only.
    assert.deepEqual(storeFiles(c.dataDir), [`${b.id}/1.wav`, `${b.id}/2.ogg`]);
    // The tools: review_file on an audio path; a comment or a draft on audio is refused.
    assert.deepEqual((await fileOf(k, b.id, 'mix.wav')).body, { edited: false, kind: 'audio' });
    assert.deepEqual(await act(c, 'POST', `/api/reviews/${b.id}/comments`, 'review', { path: 'mix.wav', start: 0, end: 1, text: 'x' }), { status: 400, body: { error: 'not_text' } });
    assert.deepEqual(await act(c, 'PUT', `/api/reviews/${b.id}/files/1`, 'review', { edited_text: 'x' }), { status: 400, body: { error: 'not_text' } });
    assert.ok(c.logs.some((l) => l === `review: pyra ${b.id.slice(0, 8)} v1 3 files ${Buffer.byteLength(SCRIPT) + 5000} bytes session 0123abcd audio 2 need 2`));
    assert.ok(c.logs.some((l) => l === `review audio: pyra ${b.id.slice(0, 8)} #1 wav 3000 bytes 12.5s needed`));
    assert.ok(c.logs.some((l) => l === `review audio: pyra ${b.id.slice(0, 8)} #2 ogg 2000 bytes ? needed`));
    assert.ok(c.logs.some((l) => l === `review: pyra ${b.id.slice(0, 8)} uploaded, pending`));
  } finally {
    await c.close();
  }
});

test('PUT content: wrong sha (header or bytes), too long, too short, not needed, wrong type, no length, another host (the same 404); nothing partial is kept', async () => {
  const c = await start();
  try {
    const k = conn(c);
    const feng = conn(c, 'feng');
    const mix = wav(4000);
    const b = body([text('script.md', SCRIPT), audio('mix.wav', mix)]);
    await submit(k, b);
    const unknown = await upload(feng, crypto.randomUUID(), 1, mix);
    assert.deepEqual(unknown, { status: 404, body: { error: 'not_found' } });
    assert.deepEqual(await upload(feng, b.id, 1, mix), unknown, 'another host: as unknown');
    assert.deepEqual(await upload(k, b.id, 1, mix, { sha: sha('other') }), { status: 400, body: { error: 'mismatch' } });
    assert.deepEqual(await upload(k, b.id, 1, Buffer.concat([mix, Buffer.from('x')])), { status: 400, body: { error: 'mismatch' } }, 'longer than declared');
    assert.deepEqual(await upload(k, b.id, 1, mix.subarray(1)), { status: 400, body: { error: 'mismatch' } }, 'shorter than declared');
    // The right length and header, other bytes: refused at the end, the partial file removed.
    const forged = wav(4000, 9);
    assert.deepEqual(await upload(k, b.id, 1, forged, { sha: sha(mix) }), { status: 400, body: { error: 'mismatch' } });
    assert.deepEqual(storeFiles(c.dataDir), []);
    assert.deepEqual(await upload(k, b.id, 1, mix, { type: 'audio/wav' }), { status: 415, body: { error: 'bad_content_type' } });
    assert.deepEqual(await upload(k, b.id, 1, mix, { noLength: true }), { status: 411, body: { error: 'length_required' } });
    assert.deepEqual(await upload(k, b.id, 0, Buffer.from(SCRIPT)), { status: 409, body: { error: 'not_needed' } }, 'a text file');
    assert.deepEqual(await upload(k, b.id, 7, mix), { status: 404, body: { error: 'no_such_file' } });
    assert.equal((await upload(k, b.id, 1, mix)).status, 200);
    assert.deepEqual(await upload(k, b.id, 1, mix), { status: 409, body: { error: 'not_needed' } }, 'already held');
    assert.deepEqual(storeFiles(c.dataDir), [`${b.id}/1.wav`]);
    assert.ok(c.logs.some((l) => l === `review upload: pyra ${b.id.slice(0, 8)} #1 4000 of 4000 bytes sha256 differs`));
    assert.ok(c.logs.some((l) => l === `review upload: pyra ${b.id.slice(0, 8)} #1 4000 bytes ok`));
  } finally {
    await c.close();
  }
});

test('at most 2 uploads at a time per host; the same file twice is in_progress; a dropped connection frees its slot and leaves nothing', async () => {
  const c = await start();
  try {
    const k = conn(c);
    const files = [wav(5000, 1), wav(5000, 2), wav(5000, 3)];
    const b = body(files.map((f, i) => audio(`m${i}.wav`, f)));
    assert.deepEqual((await submit(k, b)).body.need, [0, 1, 2]);
    const a = rawUpload(k, b.id, 0, files[0], 100);
    const bb = rawUpload(k, b.id, 1, files[1], 100);
    await waitUntil(() => c.app.reviews.stats().uploads === 2);
    assert.deepEqual(await upload(k, b.id, 2, files[2]), { status: 429, body: { error: 'too_many_uploads' } });
    // Another host has its own two.
    const fb = body([audio('f.wav', wav(10, 7))]);
    await submit(conn(c, 'feng'), fb);
    assert.equal((await upload(conn(c, 'feng'), fb.id, 0, wav(10, 7))).status, 200);
    const again = rawUpload(k, b.id, 0, files[0], 10);
    assert.deepEqual(await again.done, { status: 409, body: { error: 'in_progress' } });
    // One finishes, one is cut off.
    a.finish();
    assert.deepEqual(await a.done, { status: 200, body: { ok: true, need: [1, 2] } });
    bb.sock.destroy();
    await waitUntil(() => c.app.reviews.stats().uploads === 0);
    assert.ok(c.logs.some((l) => l === `review upload: pyra ${b.id.slice(0, 8)} #1 100 of 5000 bytes aborted`));
    await waitUntil(() => storeFiles(c.dataDir).filter((f) => f.startsWith(b.id)).length === 1);
    assert.deepEqual(storeFiles(c.dataDir).filter((f) => f.startsWith(b.id)), [`${b.id}/0.wav`], 'no partial file left');
    assert.equal((await upload(k, b.id, 1, files[1])).status, 200);
    assert.deepEqual((await upload(k, b.id, 2, files[2])).body, { ok: true, need: [] });
    assert.equal((await poll(k, b.id, '?wait=0')).body.state, 'pending');
  } finally {
    await c.close();
  }
});

test('stalled upload: abandoned after the idle limit with 408', async () => {
  const c = await start({ timings: { uploadIdleMs: 300 } });
  try {
    const k = conn(c);
    const mix = wav(5000);
    const b = body([audio('mix.wav', mix)]);
    await submit(k, b);
    const s = rawUpload(k, b.id, 0, mix, 50);
    assert.deepEqual(await s.done, { status: 408, body: { error: 'timeout' } });
    await waitUntil(() => c.app.reviews.stats().uploads === 0);
    await waitUntil(() => storeFiles(c.dataDir).length === 0);
    assert.equal((await upload(k, b.id, 0, mix)).status, 200, 'it can be sent again');
  } finally {
    await c.close();
  }
});

test('a revises resubmit reuses bytes already held for the thread (same host and SHA-256); another host or thread sends them again', async () => {
  const c = await start();
  try {
    const k = conn(c);
    const { b: v1, mix } = await ready(c);
    const v2 = body([text('script.md', SCRIPT + 'more\n'), audio('mix.wav', mix)], { revises: v1.id });
    assert.deepEqual((await submit(k, v2)).body, { state: 'pending', id: v2.id, version: 2, need: [] });
    assert.ok(c.logs.some((l) => l === `review audio: pyra ${v2.id.slice(0, 8)} #1 wav 1000 bytes 12.5s reused`));
    const played = await bin(c, `/api/reviews/${v2.id}/files/1/audio`);
    assert.deepEqual([played.status, played.body.equals(mix)], [200, true]);
    assert.deepEqual(storeFiles(c.dataDir), [`${v1.id}/1.wav`], 'one file for the thread');
    // Changed bytes are needed; a new thread or another host do not reuse.
    const v3 = body([audio('mix.wav', wav(1000, 5))], { revises: v1.id });
    assert.deepEqual((await submit(k, v3)).body.need, [0]);
    assert.deepEqual((await submit(k, body([audio('mix.wav', mix)]))).body.need, [0], 'no revises: a new thread');
    assert.deepEqual((await submit(conn(c, 'feng'), body([audio('mix.wav', mix)], { revises: v1.id }))).body.need, [0], 'another host');
    // Dismissing v1 keeps the file while v2 holds it.
    await act(c, 'POST', `/api/reviews/${v1.id}/dismiss`, 'dismiss');
    assert.equal((await get(c, `/api/reviews/${v1.id}`)).body.files[1].has_audio, false);
    assert.equal((await bin(c, `/api/reviews/${v2.id}/files/1/audio`)).status, 200);
    assert.ok(storeFiles(c.dataDir).includes(`${v1.id}/1.wav`));
    await act(c, 'POST', `/api/reviews/${v2.id}/dismiss`, 'dismiss');
    assert.ok(!storeFiles(c.dataDir).includes(`${v1.id}/1.wav`), 'gone with the last holder');
  } finally {
    await c.close();
  }
});

test('an uploading review is dropped whole at 30 minutes (timer, or at start after a restart), and by /gone; its bytes go with it', async () => {
  const c = await start({ timings: { uploadMs: 400 } });
  const k = conn(c);
  try {
    const one = wav(800, 1);
    const b = body([audio('a.wav', one), audio('b.wav', wav(800, 2))]);
    await submit(k, b);
    assert.equal((await upload(k, b.id, 0, one)).status, 200);
    assert.deepEqual(storeFiles(c.dataDir), [`${b.id}/0.wav`]);
    await waitUntil(() => c.app.reviews.stats().uploading === 0);
    assert.deepEqual(await poll(k, b.id, '?wait=0'), { status: 404, body: { error: 'not_found' } });
    assert.deepEqual(storeFiles(c.dataDir), []);
    assert.ok(c.logs.some((l) => l === `review dropped: pyra ${b.id.slice(0, 8)} upload timed out`));
    // /gone while uploading: dropped at once, never shown.
    const g = body([audio('a.wav', one)]);
    await submit(k, g);
    assert.deepEqual((await gone(k, g.id)).body, { state: 'gone', id: g.id, reason: 'cancelled' });
    assert.equal((await poll(k, g.id, '?wait=0')).status, 404);
    assert.ok(c.logs.some((l) => l === `review dropped: pyra ${g.id.slice(0, 8)} cancelled`));
  } finally {
    await c.close();
  }
  // Across a restart: the clock decides.
  const dataDir = tmp();
  let clock = Date.now();
  let d = await start({ app: { dataDir, now: () => clock } });
  const b2 = body([audio('a.wav', wav(500))]);
  const kept = body([audio('a.wav', wav(500, 3))]);
  try {
    await submit(conn(d), b2);
    clock += 10 * 60_000;
    await submit(conn(d), kept);
  } finally {
    await d.close();
  }
  clock += 21 * 60_000;
  d = await start({ app: { dataDir, now: () => clock } });
  try {
    await waitUntil(() => d.app.reviews.stats().uploading === 1);
    assert.equal((await poll(conn(d), b2.id, '?wait=0')).status, 404, '31 minutes old: dropped');
    assert.deepEqual((await poll(conn(d), kept.id, '?wait=0')).body, { state: 'uploading', need: [0] }, '21 minutes old: still waiting');
    assert.equal((await upload(conn(d), kept.id, 0, wav(500, 3))).status, 200);
    assert.equal((await get(d, `/api/reviews/${kept.id}`)).body.state, 'pending');
  } finally {
    await d.close();
  }
});

// ---- the audio, served ---------------------------------------------------------------------

test('GET audio: whole, each Range form, 416, HEAD, fixed headers; host token 403 (even its own), signed out 401', async () => {
  const c = await start();
  try {
    const { b, mix } = await ready(c);
    const p = `/api/reviews/${b.id}/files/1/audio`;
    const whole = await bin(c, p);
    assert.equal(whole.status, 200);
    assert.ok(whole.body.equals(mix));
    assert.equal(whole.headers['content-type'], 'audio/wav');
    assert.equal(whole.headers['x-content-type-options'], 'nosniff');
    assert.equal(whole.headers['content-disposition'], 'inline; filename="review-audio.wav"');
    assert.equal(whole.headers['cache-control'], 'private, max-age=3600');
    assert.equal(whole.headers['accept-ranges'], 'bytes');
    assert.equal(whole.headers['content-length'], '1000');
    const ranged = async (h: string) => bin(c, p, { Cookie: c.cookie, Range: h });
    let r = await ranged('bytes=0-99');
    assert.deepEqual([r.status, r.headers['content-range'], r.headers['content-length'], r.body.equals(mix.subarray(0, 100))], [206, 'bytes 0-99/1000', '100', true]);
    r = await ranged('bytes=900-');
    assert.deepEqual([r.status, r.headers['content-range'], r.body.equals(mix.subarray(900))], [206, 'bytes 900-999/1000', true]);
    r = await ranged('bytes=-10');
    assert.deepEqual([r.status, r.headers['content-range'], r.body.equals(mix.subarray(990))], [206, 'bytes 990-999/1000', true]);
    r = await ranged('bytes=1000-');
    assert.deepEqual([r.status, r.headers['content-range'], r.body.length], [416, 'bytes */1000', 0]);
    r = await ranged('bytes=0-1,5-9');
    assert.deepEqual([r.status, r.body.length], [200, 1000], 'several ranges: the whole file');
    const head = await bin(c, p, { Cookie: c.cookie, Range: 'bytes=10-19' }, 'HEAD');
    assert.deepEqual([head.status, head.headers['content-length'], head.headers['content-range'], head.body.length], [206, '10', 'bytes 10-19/1000', 0]);
    // Who may hear it.
    assert.equal((await bin(c, p, HOST)).status, 403, 'the host that sent it');
    assert.equal((await bin(c, p, {})).status, 401);
    // Not audio, not a file, not a review.
    assert.equal((await bin(c, `/api/reviews/${b.id}/files/0/audio`)).status, 404);
    assert.equal((await bin(c, `/api/reviews/${b.id}/files/9/audio`)).status, 404);
    assert.equal((await bin(c, `/api/reviews/${crypto.randomUUID()}/files/1/audio`)).status, 404);
    assert.equal((await bin(c, `/api/reviews/${b.id}/files/..%2f..%2fbridge.db/audio`)).status, 404, 'no path from a request reaches the store');
    // Other formats get their own fixed type and name.
    const ogg = wav(64, 4);
    const opus = wav(64, 5);
    const m4a = wav(64, 6);
    const o = body([audio('a.ogg', ogg), audio('b.opus', opus), audio('c.m4a', m4a)]);
    await submit(conn(c), o);
    for (const [i, x] of [ogg, opus, m4a].entries()) await upload(conn(c), o.id, i, x);
    for (const [i, t, f] of [[0, 'audio/ogg', 'ogg'], [1, 'audio/ogg', 'opus'], [2, 'audio/mp4', 'm4a']] as const) {
      const g = await bin(c, `/api/reviews/${o.id}/files/${i}/audio`);
      assert.deepEqual([g.status, g.headers['content-type'], g.headers['content-disposition']], [200, t, `inline; filename="review-audio.${f}"`]);
    }
    // The page may play media from itself.
    const csp = String((await httpReq(c.base, '/api/me', { headers: { Cookie: c.cookie } })).headers['content-security-policy']);
    assert.match(csp, /media-src 'self'/);
  } finally {
    await c.close();
  }
});

test('PUT media: duration and peaks from the browser, each stored only if the hub has none', async () => {
  const c = await start();
  try {
    const { b } = await ready(c, { audioOpts: { duration: null } });
    const pk = peaks(9);
    assert.deepEqual(await media(c, b.id, 1, { duration: 553.2 }), { status: 200, body: { ok: true, set: ['duration'] } });
    assert.deepEqual(await media(c, b.id, 1, { duration: 1, peaks: pk }), { status: 200, body: { ok: true, set: ['peaks'] } });
    assert.deepEqual(await media(c, b.id, 1, { duration: 2, peaks: peaks(1) }), { status: 200, body: { ok: true, set: [] } });
    const f = (await get(c, `/api/reviews/${b.id}`)).body.files[1];
    assert.deepEqual([f.duration, f.peaks], [553.2, pk]);
    assert.equal((await get(c, '/api/sessions')).body.sessions[0]?.review?.duration ?? 553.2, 553.2);
    assert.deepEqual(await media(c, b.id, 1, { peaks: { ...pk, n: 10 } }), { status: 400, body: { error: 'bad_peaks' } });
    assert.deepEqual(await media(c, b.id, 1, { duration: -1 }), { status: 400, body: { error: 'bad_request' } });
    assert.deepEqual(await media(c, b.id, 1, { other: 1 }), { status: 400, body: { error: 'bad_request' } });
    assert.deepEqual(await media(c, b.id, 0, { duration: 3 }), { status: 400, body: { error: 'not_audio' } });
    assert.deepEqual(await media(c, b.id, 5, { duration: 3 }), { status: 404, body: { error: 'no_such_file' } });
    assert.equal((await act(c, 'PUT', `/api/reviews/${b.id}/files/1/media`, 'review', { duration: 3 }, { Cookie: '', Authorization: `Bearer ${PYRA_TOKEN}` })).status, 403);
    assert.equal((await act(c, 'PUT', `/api/reviews/${b.id}/files/1/media`, 'nope', { duration: 3 })).status, 403);
    assert.ok(c.logs.some((l) => l === `review media: pyra ${b.id.slice(0, 8)} #1 duration 553.2s`));
  } finally {
    await c.close();
  }
});

// ---- edits ----------------------------------------------------------------------------------

test('edits: each kind, their checks, the 200 limit, PUT within the family, DELETE; fixed by the verdict (409)', async () => {
  const c = await start();
  try {
    const { b } = await ready(c);
    const id = b.id;
    const ok = async (e: unknown) => {
      const r = await addEdit(c, id, e);
      assert.equal(r.status, 201, JSON.stringify([e, r.body]));
      return r.body;
    };
    const cut = await ok({ position: 1, kind: 'cut', start: 0, end: 1.5 });
    assert.deepEqual(Object.keys(cut), ['id', 'position', 'kind', 'start', 'end', 'cue', 'cue_id', 'text', 'created_at', 'updated_at', 'by']);
    assert.deepEqual([cut.kind, cut.start, cut.end, cut.cue, cut.cue_id, cut.text, cut.by], ['cut', 0, 1.5, null, null, null, 'joe']);
    await ok({ position: 1, kind: 'note', start: 2, end: 3, text: 'Too long a pause' });
    await ok({ position: 1, kind: 'fade_in', start: 0, end: 0.5 });
    await ok({ position: 1, kind: 'fade_out', start: 11, end: 13.5, text: '' });
    const rr = await ok({ position: 1, kind: 'rerender', cue: 2, text: 'More weary.' });
    assert.deepEqual([rr.start, rr.end, rr.cue, rr.cue_id], [4, 6.5, 2, 'l2'], 'the line\'s times and id, from the timeline');
    await ok({ position: 1, kind: 'line_note', cue: 1, text: 'Lovely.' });
    const bad: Array<[unknown, string]> = [
      [{ position: 1, kind: 'cut', start: -1, end: 1 }, 'bad_range'],
      [{ position: 1, kind: 'cut', start: 2, end: 2 }, 'bad_range'],
      [{ position: 1, kind: 'cut', start: 3, end: 1 }, 'bad_range'],
      [{ position: 1, kind: 'cut', start: 0, end: 13.6 }, 'bad_range'],
      [{ position: 1, kind: 'cut', start: '0', end: 1 }, 'bad_range'],
      [{ position: 1, kind: 'cut', end: 1 }, 'bad_range'],
      [{ position: 1, kind: 'note', start: 0, end: 1 }, 'bad_text'],
      [{ position: 1, kind: 'note', start: 0, end: 1, text: 'x'.repeat(2001) }, 'bad_text'],
      [{ position: 1, kind: 'rerender', cue: 0, text: 'x' }, 'bad_cue'],
      [{ position: 1, kind: 'rerender', cue: 3, text: 'x' }, 'bad_cue'],
      [{ position: 1, kind: 'rerender', cue: 4, text: 'x' }, 'bad_cue'],
      [{ position: 1, kind: 'rerender', cue: 1.5, text: 'x' }, 'bad_cue'],
      [{ position: 1, kind: 'rerender', text: 'x' }, 'bad_cue'],
      [{ position: 1, kind: 'line_note', cue: 1 }, 'bad_text'],
      [{ position: 1, kind: 'line_note', cue: 1, start: 0, text: 'x' }, 'bad_request'],
      [{ position: 1, kind: 'cut', start: 0, end: 1, cue: 1 }, 'bad_request'],
      [{ position: 1, kind: 'trim', start: 0, end: 1 }, 'bad_kind'],
      [{ position: 1, kind: 'cut', start: 0, end: 1, colour: 'red' }, 'bad_request'],
      [{ position: 0, kind: 'cut', start: 0, end: 1 }, 'not_audio'],
      [{ position: 4, kind: 'cut', start: 0, end: 1 }, 'no_such_file'],
    ];
    for (const [e, error] of bad) assert.deepEqual(await addEdit(c, id, e), { status: 400, body: { error } }, JSON.stringify(e));
    // A file with no timeline has no lines; with no duration, any stretch up to 6 hours.
    const nt = body([audio('raw.wav', wav(100), { timeline: null, duration: null })]);
    await submit(conn(c), nt);
    await upload(conn(c), nt.id, 0, wav(100));
    assert.deepEqual(await addEdit(c, nt.id, { position: 0, kind: 'rerender', cue: 0, text: 'x' }), { status: 400, body: { error: 'bad_cue' } });
    assert.equal((await addEdit(c, nt.id, { position: 0, kind: 'cut', start: 0, end: 3600 })).status, 201);
    // PUT: times and text; kind within its family only.
    const ep = (eid: string, x: unknown) => act(c, 'PUT', `/api/reviews/${id}/edits/${eid}`, 'review', x);
    const moved = await ep(cut.id, { start: 0.2, end: 1.2, kind: 'fade_out', text: 'gentler' });
    assert.deepEqual([moved.status, moved.body.kind, moved.body.start, moved.body.end, moved.body.text], [200, 'fade_out', 0.2, 1.2, 'gentler']);
    assert.deepEqual(await ep(cut.id, { kind: 'rerender' }), { status: 400, body: { error: 'bad_kind' } });
    assert.deepEqual(await ep(cut.id, { end: 0.1 }), { status: 400, body: { error: 'bad_range' } });
    assert.deepEqual(await ep(cut.id, { kind: 'note', text: null }), { status: 400, body: { error: 'bad_text' } });
    assert.deepEqual(await ep(rr.id, { kind: 'line_note', text: 'Keep it.' }).then((x) => [x.status, x.body.kind, x.body.start]), [200, 'line_note', 4]);
    assert.deepEqual(await ep(rr.id, { kind: 'cut' }), { status: 400, body: { error: 'bad_kind' } });
    assert.deepEqual(await ep(rr.id, { start: 1 }), { status: 400, body: { error: 'bad_request' } });
    assert.deepEqual(await ep(rr.id, {}), { status: 400, body: { error: 'bad_request' } });
    assert.deepEqual(await ep(crypto.randomUUID(), { text: 'x' }), { status: 404, body: { error: 'not_found' } });
    assert.deepEqual(await act(c, 'DELETE', `/api/reviews/${id}/edits/${cut.id}`, 'review', ''), { status: 200, body: { ok: true } });
    assert.equal((await act(c, 'DELETE', `/api/reviews/${id}/edits/${cut.id}`, 'review', '')).status, 404);
    // The whole review lists them in order of time.
    const edits = (await get(c, `/api/reviews/${id}`)).body.files[1].edits;
    assert.deepEqual(edits.map((e: any) => [e.kind, e.start]), [['fade_in', 0], ['line_note', 1], ['note', 2], ['line_note', 4], ['fade_out', 11]]);
    // The limit is 200 a review.
    for (let i = edits.length; i < 200; i++) await ok({ position: 1, kind: 'cut', start: 0, end: 0.1 });
    assert.deepEqual(await addEdit(c, id, { position: 1, kind: 'cut', start: 0, end: 0.1 }), { status: 400, body: { error: 'too_many' } });
    // Host tokens and missing headers are refused.
    assert.equal((await act(c, 'POST', `/api/reviews/${id}/edits`, 'review', { position: 1, kind: 'cut', start: 0, end: 1 }, { Cookie: '', Authorization: `Bearer ${PYRA_TOKEN}` })).status, 403);
    assert.equal((await act(c, 'POST', `/api/reviews/${id}/edits`, 'review', { position: 1, kind: 'cut', start: 0, end: 1 }, { Origin: 'http://evil.example' })).status, 403);
    // The verdict fixes them.
    await verdict(c, id, { verdict: 'changes' });
    const stuck = { status: 409, body: { error: 'not_pending', state: 'answered' } };
    assert.deepEqual(await addEdit(c, id, { position: 1, kind: 'cut', start: 0, end: 1 }), stuck);
    assert.deepEqual(await ep(rr.id, { text: 'x' }), stuck);
    assert.deepEqual(await act(c, 'DELETE', `/api/reviews/${id}/edits/${rr.id}`, 'review', ''), stuck);
    assert.ok(c.logs.some((l) => l === `review verdict: pyra ${id.slice(0, 8)} changes comments 0 edited 0 edits 200 by joe`));
  } finally {
    await c.close();
  }
});

test('the answer a host collects: per audio file its edit list (line kinds with the cue\'s id, who and text) and timeline; never the audio', async () => {
  const c = await start({ timings: { holdMs: 5000 } });
  try {
    const k = conn(c);
    const { b, mix } = await ready(c);
    const held = poll(k, b.id);
    await waitUntil(() => c.app.reviews.stats().held === 1);
    await addEdit(c, b.id, { position: 1, kind: 'note', start: 7, end: 12, text: 'The theme runs long' });
    await addEdit(c, b.id, { position: 1, kind: 'cut', start: 0, end: 1 });
    await addEdit(c, b.id, { position: 1, kind: 'rerender', cue: 2, text: 'More weary. He has seen this sword before.' });
    await act(c, 'POST', `/api/reviews/${b.id}/comments`, 'review', { path: 'script.md', start: 0, end: 9, text: 'Title?' });
    assert.deepEqual(await verdict(c, b.id, { verdict: 'changes', note: 'Close.' }), { status: 200, body: { ok: true, delivered: true, waiting: true } });
    const got = (await held).body;
    assert.deepEqual(got, {
      state: 'answered',
      title: 'S01E01 mix',
      verdict: 'changes',
      note: 'Close.',
      comments: [{ path: 'script.md', line: 1, quote: '# S01E01\n', text: 'Title?' }],
      files: [
        { kind: 'text', path: 'script.md', sha256: sha(SCRIPT), edited: false },
        {
          kind: 'audio',
          path: 'mix.wav',
          sha256: sha(mix),
          timeline: SORTED,
          edits: [
            { kind: 'cut', start: 0, end: 1, text: null, cue: null },
            { kind: 'rerender', start: 4, end: 6.5, text: 'More weary. He has seen this sword before.', cue: { index: 2, id: 'l2', who: 'Gimbolt', text: 'It is a very good drawing of a sword, Marv.' } },
            { kind: 'note', start: 7, end: 12, text: 'The theme runs long', cue: null },
          ],
        },
      ],
    });
    assert.deepEqual((await poll(k, b.id, '?wait=0')).body, got, 'repeats');
    assert.ok(!JSON.stringify(got).includes(mix.subarray(16, 40).toString('base64')));
  } finally {
    await c.close();
  }
});

// ---- the store ------------------------------------------------------------------------------

test('pruning: audio goes 30 days after its review closed (the review, edits and peaks stay; has_audio false); never a pending review\'s', async () => {
  const dataDir = tmp();
  let clock = Date.now();
  let c = await start({ app: { dataDir, now: () => clock } });
  let v1id = '';
  let v2id = '';
  let pend = '';
  try {
    const { b, mix } = await ready(c, { audioOpts: { peaks: peaks() } });
    v1id = b.id;
    await addEdit(c, b.id, { position: 1, kind: 'cut', start: 0, end: 1 });
    await verdict(c, b.id, { verdict: 'changes' });
    // v2 reuses the bytes and stays pending.
    const v2 = body([audio('mix.wav', mix)], { revises: b.id });
    await submit(conn(c), v2);
    v2id = v2.id;
    const p = await ready(c, { mix: wav(700, 8) });
    pend = p.b.id;
  } finally {
    await c.close();
  }
  clock += 29 * DAY;
  c = await start({ app: { dataDir, now: () => clock } });
  try {
    assert.equal((await get(c, `/api/reviews/${v1id}`)).body.files[1].has_audio, true);
  } finally {
    await c.close();
  }
  clock += 2 * DAY;
  c = await start({ app: { dataDir, now: () => clock } });
  try {
    const f = (await get(c, `/api/reviews/${v1id}`)).body.files[1];
    assert.deepEqual([f.has_audio, f.edits.length, f.peaks.n, f.timeline.length], [false, 1, 2000, 4]);
    assert.equal((await bin(c, `/api/reviews/${v1id}/files/1/audio`)).status, 404);
    assert.equal((await bin(c, `/api/reviews/${v2id}/files/0/audio`)).status, 200, 'v2 still holds the same bytes');
    assert.equal((await get(c, `/api/reviews/${pend}`)).body.files[1].has_audio, true, 'pending: never');
    assert.ok(c.logs.some((l) => /^review store: audio of 1 reviews pruned, removed 0 files 0 bytes$/.test(l)));
    // Once v2 is answered and 30 days pass, the shared file goes.
    await verdict(c, v2id, { verdict: 'approved' });
  } finally {
    await c.close();
  }
  clock += 31 * DAY;
  c = await start({ app: { dataDir, now: () => clock } });
  try {
    assert.equal((await get(c, `/api/reviews/${v2id}`)).body.files[0].has_audio, false);
    assert.ok(!storeFiles(dataDir).includes(`${v1id}/1.wav`));
    assert.ok(c.logs.some((l) => l === 'review store: audio of 1 reviews pruned, removed 1 files 1000 bytes'));
  } finally {
    await c.close();
  }
  // At 90 days the review itself goes.
  clock += 60 * DAY;
  c = await start({ app: { dataDir, now: () => clock } });
  try {
    assert.equal((await get(c, `/api/reviews/${v1id}`)).status, 404);
    assert.equal((await get(c, `/api/reviews/${pend}`)).body.state, 'pending');
    assert.deepEqual(storeFiles(dataDir), [`${pend}/1.wav`]);
  } finally {
    await c.close();
  }
});

test('the store cap: a submission that would pass it is 507 store_full (counting bytes still uploading); reused bytes cost nothing', async () => {
  const c = await start({ app: { reviewStoreMax: 1500 } });
  try {
    const k = conn(c);
    const a = wav(1000, 1);
    const b = body([audio('a.wav', a)]);
    assert.equal((await submit(k, b)).body.state, 'uploading');
    assert.deepEqual(await submit(k, body([audio('b.wav', wav(600, 2))])), { status: 507, body: { error: 'store_full' } }, 'reserved bytes count');
    await upload(k, b.id, 0, a);
    assert.deepEqual(await submit(k, body([audio('b.wav', wav(600, 2))])), { status: 507, body: { error: 'store_full' } }, 'held bytes count');
    assert.equal((await submit(k, body([text('t.md', 'x')]))).status, 200, 'text costs the store nothing');
    assert.deepEqual((await submit(k, body([audio('a.wav', a)], { revises: b.id }))).body.need, [], 'reuse');
    assert.equal((await submit(k, body([audio('c.wav', wav(500, 3))]))).status, 200, 'up to the cap');
    assert.equal(c.app.reviews.stats().store, 1000);
    assert.ok(c.logs.some((l) => /^review store full: pyra [0-9a-f]{8} needs 600 bytes, 1000 of 1500 in use$/.test(l)));
  } finally {
    await c.close();
  }
});

test('dismiss removes a review\'s audio (pending or answered); a waiting poll is told', async () => {
  const c = await start({ timings: { holdMs: 5000 } });
  try {
    const k = conn(c);
    const { b } = await ready(c);
    const held = poll(k, b.id);
    await waitUntil(() => c.app.reviews.stats().held === 1);
    assert.deepEqual(await act(c, 'POST', `/api/reviews/${b.id}/dismiss`, 'dismiss'), { status: 200, body: { ok: true } });
    assert.deepEqual((await held).body, { state: 'gone', reason: 'dismissed' });
    assert.deepEqual(storeFiles(c.dataDir), []);
    assert.equal((await get(c, `/api/reviews/${b.id}`)).body.files[1].has_audio, false);
    assert.equal((await bin(c, `/api/reviews/${b.id}/files/1/audio`)).status, 404);
    const r2 = await ready(c, { mix: wav(300, 4) });
    await verdict(c, r2.b.id, { verdict: 'approved' });
    await act(c, 'POST', `/api/reviews/${r2.b.id}/dismiss`, 'dismiss');
    assert.deepEqual(storeFiles(c.dataDir), []);
    assert.ok(c.logs.some((l) => l === `review store: ${r2.b.id.slice(0, 8)} dismissed, removed 1 files 300 bytes`));
  } finally {
    await c.close();
  }
});

test('a hub restart keeps an uploaded pending review playable; leftovers in the store are swept', async () => {
  const dataDir = tmp();
  let c = await start({ app: { dataDir } });
  let id = '';
  let mix: Buffer = Buffer.alloc(0);
  try {
    const r = await ready(c);
    id = r.b.id;
    mix = r.mix;
  } finally {
    await c.close();
  }
  // A partial upload and a stray file, as a crash could leave them.
  fs.writeFileSync(path.join(dataDir, 'reviews', id, '.1.abc.part'), 'partial');
  fs.mkdirSync(path.join(dataDir, 'reviews', crypto.randomUUID()));
  fs.writeFileSync(path.join(dataDir, 'reviews', 'README'), 'not ours');
  c = await start({ app: { dataDir } });
  try {
    assert.equal(c.app.reviews.stats().pending, 1);
    const r = await bin(c, `/api/reviews/${id}/files/1/audio`, { Cookie: c.cookie, Range: 'bytes=500-' });
    assert.deepEqual([r.status, r.body.equals(mix.subarray(500))], [206, true]);
    assert.deepEqual(storeFiles(dataDir).filter((f) => f.includes('/')), [`${id}/1.wav`]);
    assert.ok(fs.existsSync(path.join(dataDir, 'reviews', 'README')), 'only <uuid>/ folders are touched');
    assert.ok(c.logs.some((l) => l === 'review store: removed 1 unheld files at start'));
  } finally {
    await c.close();
  }
});

test('no path, cue, note or edit text appears in a log line', async () => {
  const SECRET = 'S3CRET-audio-kettle-2718';
  const c = await start();
  try {
    const mix = wav(400);
    const b = body(
      [text(`${SECRET}/script.md`, `x ${SECRET}`), audio(`${SECRET}/mix.wav`, mix, { label: `l ${SECRET}`, timeline: [{ id: 'a1', start: 0, end: 2, kind: 'line', who: `w ${SECRET}`, text: `t ${SECRET}` }] })],
      { title: `t ${SECRET}`, ask: `a ${SECRET}` },
    );
    await submit(conn(c), b);
    await upload(conn(c), b.id, 1, mix);
    await addEdit(c, b.id, { position: 1, kind: 'note', start: 0, end: 1, text: `e ${SECRET}` });
    const e = await addEdit(c, b.id, { position: 1, kind: 'rerender', cue: 0, text: `r ${SECRET}` });
    await act(c, 'PUT', `/api/reviews/${b.id}/edits/${e.body.id}`, 'review', { text: `r2 ${SECRET}` });
    await media(c, b.id, 1, { peaks: peaks() });
    await verdict(c, b.id, { verdict: 'changes', note: `n ${SECRET}` });
    const got = (await poll(conn(c), b.id, '?wait=0')).body;
    assert.ok(JSON.stringify(got).includes(`r2 ${SECRET}`), 'the host gets the edit text back');
    await act(c, 'POST', `/api/reviews/${b.id}/dismiss`, 'dismiss');
  } finally {
    await c.close();
  }
  for (const l of c.logs) assert.ok(!l.includes(SECRET), `leaked into a log line: ${l}`);
  assert.ok(c.logs.some((l) => l.startsWith('review upload: pyra ')));
  assert.ok(c.logs.some((l) => l.startsWith('review verdict: pyra ') && l.includes(' edits 2 ')));
});

test('an old 3.1 database opens in place: its text reviews read, take comments and a verdict, and reach the host', async () => {
  const dataDir = tmp();
  const db = new DatabaseSync(path.join(dataDir, 'bridge.db'));
  // The 3.1 tables exactly as they were (no kind, format, … in review_files; no closed_at in reviews).
  db.exec(`
    CREATE TABLE reviews (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE, thread TEXT NOT NULL, version INTEGER NOT NULL,
      host TEXT NOT NULL, session_id TEXT, label TEXT NOT NULL, cwd TEXT NOT NULL,
      tool_use_id TEXT, agent_id TEXT, agent_type TEXT,
      title TEXT NOT NULL, ask TEXT NOT NULL,
      state TEXT NOT NULL, reason TEXT, waiting INTEGER NOT NULL DEFAULT 0,
      verdict TEXT, note TEXT, created_at TEXT NOT NULL, answered_at TEXT, answered_by TEXT,
      delivered_at TEXT, dismissed_at TEXT, dismissed_by TEXT
    );
    CREATE TABLE review_files (
      review TEXT NOT NULL, position INTEGER NOT NULL, path TEXT NOT NULL, label TEXT,
      sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, eol TEXT NOT NULL, text TEXT NOT NULL,
      edited_text TEXT, edited_at TEXT,
      PRIMARY KEY (review, position)
    );
    CREATE TABLE review_comments (
      id TEXT PRIMARY KEY, review TEXT NOT NULL, path TEXT NOT NULL,
      start_off INTEGER NOT NULL, end_off INTEGER NOT NULL, line INTEGER NOT NULL,
      quote TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, by TEXT NOT NULL
    );
  `);
  const id = crypto.randomUUID();
  const old = crypto.randomUUID();
  const at = new Date().toISOString();
  const ins = db.prepare('INSERT INTO reviews (id, thread, version, host, session_id, label, cwd, title, ask, state, created_at, verdict, answered_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  ins.run(id, id, 'pyra', SID, 'quills/writer', CWD, 'Chapter 9', 'Ok?', 'pending', at, null, null);
  ins.run(old, old, 'pyra', SID, 'quills/writer', CWD, 'Chapter 8', 'Ok?', 'answered', at, 'approved', at);
  const fins = db.prepare('INSERT INTO review_files (review, position, path, label, sha256, bytes, eol, text) VALUES (?, 0, ?, NULL, ?, ?, ?, ?)');
  fins.run(id, 'ch9.md', sha('Nine.\n'), 6, 'lf', 'Nine.\n');
  fins.run(old, 'ch8.md', sha('Eight.\n'), 7, 'lf', 'Eight.\n');
  db.close();
  const c = await start({ app: { dataDir } });
  try {
    assert.equal(c.app.reviews.stats().pending, 1);
    const full = (await get(c, `/api/reviews/${id}`)).body;
    assert.deepEqual(full.files, [{ position: 0, kind: 'text', path: 'ch9.md', label: null, bytes: 6, sha256: sha('Nine.\n'), eol: 'lf', edited: false, text: 'Nine.\n', edited_text: null }]);
    assert.deepEqual((await get(c, '/api/reviews')).body.items.map((x: any) => [x.title, x.audio]), [['Chapter 8', 0], ['Chapter 9', 0]]);
    assert.equal((await act(c, 'POST', `/api/reviews/${id}/comments`, 'review', { path: 'ch9.md', start: 0, end: 4, text: 'Hm' })).status, 201);
    assert.equal((await verdict(c, id, { verdict: 'approved' })).status, 200);
    const got = (await poll(conn(c), id, '?wait=0')).body;
    assert.deepEqual([got.state, got.files], ['answered', [{ kind: 'text', path: 'ch9.md', sha256: sha('Nine.\n'), edited: false }]]);
    // And new audio can sit beside it.
    await ready(c);
  } finally {
    await c.close();
  }
  // The migrated database opens again unchanged.
  const again = await start({ app: { dataDir } });
  try {
    assert.equal((await get(again, `/api/reviews/${id}`)).body.verdict, 'approved');
  } finally {
    await again.close();
  }
});
