// Phase 4.1b for the mock hub (docs/PHASE4.md section 15): attachments a person uploads, then
// binds to a session by sending them with a chat message, a prompt, an answer or a launch. The
// session "fetches" each one after a delay (as its tool server would), and every signed-in page
// hears the SSE `attachment` {id}. Not part of the bundle.
import { createHash, randomUUID } from 'node:crypto';

const MAX = 100 * 1024 * 1024;
const DEFAULT = { upload: 'ok', slowMs: 0, fetchMs: 1500, fetch: 'ok', garbage: false };
export const attachDev = { ...DEFAULT };
export let attachLog = [];
const store = new Map();
let emitter = () => {};
/** The mock hub tells the pages (SSE `attachment` {id}, then a fresh state). */
export function setAttachEmit(fn) {
  emitter = fn;
}

export function resetAttach() {
  Object.assign(attachDev, DEFAULT);
  attachLog = [];
  store.clear();
}

export function attachDevSet(q) {
  if (q.get('reset') === '1') resetAttach();
  if (q.has('upload')) attachDev.upload = ['ok', 'fail', 'store_full', 'net'].includes(q.get('upload')) ? q.get('upload') : 'ok';
  if (q.has('slow')) attachDev.slowMs = Math.max(0, Number(q.get('slow')) || 0);
  if (q.has('fetch')) attachDev.fetch = q.get('fetch') === 'never' ? 'never' : 'ok';
  if (q.has('fetchms')) attachDev.fetchMs = Math.max(0, Number(q.get('fetchms')) || 0);
  // The next upload is taken as a JPEG (as the hub's sniff would, from its first bytes) but served
  // as bytes no browser can draw.
  if (q.has('garbage')) attachDev.garbage = q.get('garbage') === '1';
  return { ...attachDev };
}

export function attachDump() {
  return { log: attachLog, store: [...store.values()].map(({ bytes, ...a }) => a) };
}

function sniff(b) {
  if (b.length >= 8 && b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

const pub = (a) => ({ id: a.id, name: a.name, size: a.size, type: a.type, image: a.image, fetched_at: a.fetched_at });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** POST /api/attachments: streamed body, read slowly with the slow switch. */
export async function upload(req, res, json) {
  const log = (status, extra = {}) => attachLog.push({ ts: new Date().toISOString(), method: 'POST', path: '/api/attachments', status, action: req.headers['x-bridge-action'] || null, ...extra });
  if (req.headers['x-bridge-action'] !== 'attach') return log(403), json(res, 403, { error: 'missing X-Bridge-Action' });
  const len = Number(req.headers['content-length']);
  if (!Number.isFinite(len)) return log(411), json(res, 411, { error: 'length_required' });
  if (len > MAX) return log(413), json(res, 413, { error: 'too_large' });
  let name = '';
  try {
    name = decodeURIComponent(String(req.headers['x-attachment-name'] || ''));
  } catch {
    name = '';
  }
  if (!name || name.length > 255) return log(400), json(res, 400, { error: 'bad_name' });
  const chunks = [];
  let got = 0;
  for await (const c of req) {
    chunks.push(c);
    got += c.length;
    if (attachDev.slowMs) await sleep(attachDev.slowMs);
  }
  if (attachDev.upload === 'net') {
    log(0);
    return req.socket.destroy();
  }
  if (attachDev.upload === 'fail') return log(500), json(res, 500, { error: 'internal' });
  if (attachDev.upload === 'store_full') return log(507), json(res, 507, { error: 'store_full' });
  const bytes = Buffer.concat(chunks);
  const img = sniff(bytes);
  const a = {
    id: randomUUID(), name, size: got, type: img || String(req.headers['content-type'] || 'application/octet-stream').slice(0, 100), sha256: createHash('sha256').update(bytes).digest('hex'),
    image: !!img, bytes, state: 'staged', session_id: null, host: null, fetched_at: null, at: new Date().toISOString(),
  };
  if (attachDev.garbage) {
    Object.assign(a, { image: true, type: 'image/jpeg', bytes: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('not really a picture'.repeat(20))]) });
    attachDev.garbage = false;
  }
  store.set(a.id, a);
  log(201, { id: a.id, size: got, type: a.type });
  const { bytes: _b, state: _s, session_id: _i, host: _h, fetched_at: _f, at: _a, ...out } = a;
  return json(res, 201, { attachment: out });
}

/** DELETE /api/attachments/<id> and GET …/content. Returns true when it answered. */
export function attachRoute(req, res, p, json) {
  const m = /^\/api\/attachments\/([^/]+)(\/content)?$/.exec(p);
  if (!m) return false;
  const a = store.get(decodeURIComponent(m[1]));
  if (m[2] && req.method === 'GET') {
    if (!a) return json(res, 404, { error: 'not_found' }), true;
    res.writeHead(200, {
      'Content-Type': a.image ? a.type : 'application/octet-stream',
      'Content-Disposition': `${a.image ? 'inline' : 'attachment'}; filename="attachment"`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Length': a.bytes.length,
    });
    res.end(a.bytes);
    return true;
  }
  if (!m[2] && req.method === 'DELETE') {
    attachLog.push({ ts: new Date().toISOString(), method: 'DELETE', path: p, action: req.headers['x-bridge-action'] || null, status: a && a.state === 'staged' ? 200 : 404 });
    if (req.headers['x-bridge-action'] !== 'attach') return json(res, 403, { error: 'missing X-Bridge-Action' }), true;
    if (!a || a.state !== 'staged') return json(res, 404, { error: 'not_found' }), true;
    store.delete(a.id);
    return json(res, 200, { ok: true }), true;
  }
  return false;
}

/** Are these all staged? (else `400 bad_attachments`). */
export function checkIds(ids) {
  if (ids === undefined) return true;
  return Array.isArray(ids) && ids.length <= 5 && ids.every((id) => store.get(id)?.state === 'staged');
}

/** Bind to a session; the session fetches each after a delay and `emit(id)` tells the pages. */
export function bind(ids, host, sessionId, emit = emitter) {
  const out = [];
  for (const id of ids || []) {
    const a = store.get(id);
    if (!a) continue;
    Object.assign(a, { state: 'bound', host, session_id: sessionId });
    out.push(pub(a));
    if (attachDev.fetch === 'ok')
      setTimeout(() => {
        a.fetched_at = new Date().toISOString();
        emit(a.id);
      }, attachDev.fetchMs);
  }
  return out;
}

/** The line the hub adds to the text. */
export function attachLine(ids) {
  const names = (ids || []).map((id) => store.get(id)?.name.replace(/[\u0000-\u001f\u007f[\]]/g, '').slice(0, 60)).filter(Boolean);
  return names.length ? `[Joe attached ${names.length} file(s) through the Bridge: ${names.join(', ')}. Call the bridge tool get_attachments to receive them.]` : '';
}

/** Current view of attachments, for a message or session. */
export function listOf(ids) {
  return (ids || []).map((id) => store.get(id)).filter(Boolean).map(pub);
}

/** `attachments_recent` on a session: bound to it, newest last. */
export function recentFor(sessionId) {
  return [...store.values()].filter((a) => a.state === 'bound' && a.session_id === sessionId).map(pub);
}
