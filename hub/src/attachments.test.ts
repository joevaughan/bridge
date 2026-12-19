// Increment 4.1b, the hub (docs/PHASE4.md sections 13 to 15): attachments from
// the Bridge to a session. A person (cookie) uploads, sends with a prompt, an
// answer, a launch or a chat message; the session's host (its own token)
// fetches. The fake host agent types prompts; hook events are posted by hand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import { startLive, LiveCtx, httpReq, waitUntil, post, E, LIVE_PUBLIC, PYRA_TOKEN, FENG_TOKEN, REGISTRY_YAML, tmp, FakeAgent } from './testkit';
import { decideCall } from './fake-decide';
import { FAKE_SOCKET } from './fake-agent';
import { safeName, attachmentLine, joinLine, sniffImage, ATTACH_LINE_MAX, ATTACH_MAX_BYTES } from './attachments';
import { CHAT_PREFIX, promptCarries } from './control';
import type { AppOptions } from './app';

const CTRL = 'controller-token-0123456789-abcdefghijklmnop';
const SID = '0123abcd-0000-4000-8000-00000000a701';
const SID2 = '0123abcd-0000-4000-8000-00000000a702';
const CSID = '0123abcd-0000-4000-8000-00000000ac01';
const CAPS = ['inventory', 'transcripts', 'terminals', 'keys', 'launch', 'steer'];
const LAUNCH_HELLO = { modes: ['default', 'acceptEdits', 'plan', 'auto'], default_mode: 'acceptEdits', roots: ['/home/joe'] };
const SECRET_NAME = 'S3CRET-name-quokka.png';
const SECRET_BYTES = 'S3CRET-content-wombat';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`${SECRET_BYTES} png body`)]);
const PDF = Buffer.from(`%PDF-1.7 ${SECRET_BYTES} a document`);

interface Ctx extends LiveCtx {
  clock: { t: number };
}

async function start(o: { app?: Partial<AppOptions>; clock?: { t: number }; dataDir?: string; controller?: boolean } = {}): Promise<Ctx> {
  const dir = tmp();
  const reg = path.join(dir, 'registry.yaml');
  fs.writeFileSync(reg, REGISTRY_YAML);
  const clock = o.clock ?? { t: Date.now() };
  const c = await startLive({
    app: {
      registry: { file: reg },
      now: () => clock.t,
      ...(o.controller ? { controller: { BRIDGE_CONTROLLER_TOKEN: CTRL, BRIDGE_CONTROLLER_HOST: 'feng' } } : {}),
      ...(o.dataDir ? { dataDir: o.dataDir } : {}),
      ...(o.app ?? {}),
    },
  });
  return Object.assign(c, { clock });
}

/** `POST /api/attachments` with the body as given; `length` overrides Content-Length (null: none, chunked). */
function upload(c: LiveCtx, body: Buffer, o: { name?: string | null; type?: string; length?: number | null; headers?: Record<string, string> } = {}): Promise<{ status: number; body: any }> {
  const u = new URL(c.base);
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Host: 'localhost:8700',
      Cookie: c.cookie,
      'X-Bridge-Action': 'attach',
      Origin: LIVE_PUBLIC,
      ...(o.name === null ? {} : { 'X-Attachment-Name': o.name ?? encodeURIComponent('screenshot.png') }),
      ...(o.type ? { 'Content-Type': o.type } : {}),
      ...(o.length === null ? {} : { 'Content-Length': String(o.length ?? body.length) }),
      ...(o.headers ?? {}),
    };
    const r = http.request({ host: u.hostname, port: u.port, path: '/api/attachments', method: 'POST', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (x: Buffer) => chunks.push(x));
      res.on('end', () => {
        const t = Buffer.concat(chunks).toString('utf8');
        let b: any = null;
        try {
          b = t ? JSON.parse(t) : null;
        } catch {
          b = t;
        }
        resolve({ status: res.statusCode ?? 0, body: b });
      });
    });
    r.on('error', reject);
    if (o.length === null) {
      r.write(body);
      r.end();
    } else r.end(body);
  });
}

/** A body that ends short of its Content-Length (raw socket: Node's client would refuse to send it). */
function shortUpload(c: LiveCtx, declared: number, sent: Buffer): Promise<string> {
  const u = new URL(c.base);
  return new Promise((resolve) => {
    const s = net.connect(Number(u.port), u.hostname);
    let out = '';
    s.on('data', (d) => (out += d));
    s.on('error', () => {});
    s.on('close', () => resolve(out));
    s.write(
      `POST /api/attachments HTTP/1.1\r\nHost: localhost:8700\r\nCookie: ${c.cookie}\r\nX-Bridge-Action: attach\r\nOrigin: ${LIVE_PUBLIC}\r\nX-Attachment-Name: a.bin\r\nContent-Length: ${declared}\r\nConnection: close\r\n\r\n`,
    );
    s.write(sent);
    s.end();
  });
}

async function get(c: LiveCtx, p: string, headers: Record<string, string> = { Cookie: c.cookie }) {
  const r = await httpReq(c.base, p, { headers });
  let body: any = null;
  try {
    body = r.body ? JSON.parse(r.body) : null;
  } catch {
    body = r.body;
  }
  return { status: r.status, raw: r.body, body, headers: r.headers };
}

async function bin(c: LiveCtx, p: string, headers: Record<string, string>): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  const u = new URL(c.base);
  return new Promise((resolve, reject) => {
    const r = http.request({ host: u.hostname, port: u.port, path: p, headers: { Host: 'localhost:8700', ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (x: Buffer) => chunks.push(x));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    r.end();
  });
}

async function act(c: LiveCtx, method: string, p: string, action: string, body: unknown = {}) {
  const r = await httpReq(c.base, p, {
    method,
    headers: { Cookie: c.cookie, 'X-Bridge-Action': action, Origin: LIVE_PUBLIC, 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: r.status, body: r.body ? JSON.parse(r.body) : null };
}

function event(c: LiveCtx, sid: string, name: string, extra: Record<string, unknown> = {}, host = 'pyra', pane: string | null = null) {
  return post(c.base, E(sid, name, { ...(pane ? { tmux_pane: pane, tmux_socket: FAKE_SOCKET } : {}), ...extra }), {
    Authorization: `Bearer ${host === 'feng' ? FENG_TOKEN : PYRA_TOKEN}`,
    'X-Bridge-Host': host,
  });
}

const HOSTS: Record<string, string> = { pyra: PYRA_TOKEN, feng: FENG_TOKEN };
const hookList = (c: LiveCtx, sid: string, host = 'pyra') => decideCall(c.base, `/hooks/attachments?session_id=${sid}`, { token: HOSTS[host], host });
const hookFetched = (c: LiveCtx, id: string, sid: string, host = 'pyra') => decideCall(c.base, `/hooks/attachments/${id}/fetched`, { method: 'POST', token: HOSTS[host], host, body: { session_id: sid } });
const hookContent = (c: LiveCtx, id: string, sid: string, host = 'pyra', extra: Record<string, string> = {}) =>
  bin(c, `/hooks/attachments/${id}/content?session_id=${sid}`, { Authorization: `Bearer ${HOSTS[host]}`, 'X-Bridge-Host': host, ...extra });

/** pyra's agent with SID steerable on pane %7. */
async function pyra(c: LiveCtx): Promise<FakeAgent> {
  await event(c, SID, 'SessionStart', { cwd: '/home/joe/src/lattice' }, 'pyra', '%7');
  const a = await c.agent({ caps: CAPS, launch: LAUNCH_HELLO, hookEvents: true });
  a.setPane('%7', { state: 'idle', mode: 'default', input: '' });
  return a;
}

async function staged(c: LiveCtx, body = PNG, name = 'shot.png'): Promise<string> {
  const r = await upload(c, body, { name: encodeURIComponent(name), type: body === PNG ? 'image/png' : undefined });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.attachment.id;
}

const stateOf = (c: LiveCtx, id: string) => (c.app as any).attachments.d.store.getAttachment(id)?.state ?? null;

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

// ---- pure ----------------------------------------------------------------------------------------

test('the line: names made safe, 1 file / 2 files, on a line of its own, the line alone for empty text; its largest size; sniffing', () => {
  assert.equal(safeName('shot [1] (final) {x} <y>.png'), 'shot 1 final x y.png');
  assert.equal(safeName('a\u0000b\nc\td\u202Ee'), 'abcde');
  assert.equal(safeName('x'.repeat(100)).length, 60);
  assert.equal(safeName(`${'x'.repeat(59)}😀`).length, 59, 'never half a surrogate pair');
  assert.equal(safeName('[]()'), 'file');
  assert.equal(attachmentLine(['a.png']), '[Joe attached 1 file through the Bridge: a.png. Call the bridge tool get_attachments to receive them.]');
  assert.equal(attachmentLine(['a.png', 'b [draft].pdf']), '[Joe attached 2 files through the Bridge: a.png, b draft.pdf. Call the bridge tool get_attachments to receive them.]');
  assert.equal(joinLine('Look at this', 'L'), 'Look at this\nL');
  assert.equal(joinLine('  \n', 'L'), 'L');
  assert.equal(joinLine('', 'L'), 'L');
  assert.equal(ATTACH_LINE_MAX, attachmentLine(Array(5).fill('y'.repeat(80))).length + 1);
  assert.equal(ATTACH_LINE_MAX, 407);
  assert.equal(sniffImage(PNG), 'image/png');
  assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1])), 'image/jpeg');
  assert.equal(sniffImage(Buffer.from('GIF89a....')), 'image/gif');
  assert.equal(sniffImage(Buffer.from('GIF87a....')), 'image/gif');
  assert.equal(sniffImage(Buffer.from('RIFF\u0000\u0000\u0000\u0000WEBPVP8 ')), 'image/webp');
  assert.equal(sniffImage(Buffer.from('RIFF\u0000\u0000\u0000\u0000WAVEfmt ')), null);
  assert.equal(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null, 'SVG is never an image here');
  assert.equal(sniffImage(Buffer.from([0x89, 0x50])), null);
  // With attachments, chat pairing finds the prefix and the line when his text is empty.
  const line = attachmentLine(['a.png']);
  assert.equal(promptCarries(`${CHAT_PREFIX}${line}`, line), true);
  assert.equal(promptCarries(`\n\n<pasted_content id="1">\n${CHAT_PREFIX}Look\n${line}\n</pasted_content id="1">\n`, 'Look'), true);
});

// ---- uploading ---------------------------------------------------------------------------------

test('upload: streamed to disk, 201 with the attachment; the type sniffed, not taken from the name; a person reads it back with the headers of 15.1', async () => {
  const c = await start();
  try {
    const r = await upload(c, PNG, { name: encodeURIComponent('Screen shot 2026.txt'), type: 'text/plain' });
    assert.equal(r.status, 201);
    const a = r.body.attachment;
    assert.deepEqual(Object.keys(a), ['id', 'name', 'size', 'type', 'sha256', 'image']);
    assert.deepEqual([a.name, a.size, a.type, a.sha256, a.image], ['Screen shot 2026.txt', PNG.length, 'image/png', crypto.createHash('sha256').update(PNG).digest('hex'), true]);
    assert.deepEqual(fs.readdirSync(path.join(c.dataDir, 'attachments')), [a.id], 'stored under its id only');
    const img = await bin(c, `/api/attachments/${a.id}/content`, { Cookie: c.cookie });
    assert.equal(img.status, 200);
    assert.ok(img.body.equals(PNG));
    assert.equal(img.headers['content-type'], 'image/png');
    assert.match(String(img.headers['content-disposition']), /^inline; filename="attachment"; filename\*=UTF-8''Screen%20shot%202026\.txt$/);
    assert.equal(img.headers['x-content-type-options'], 'nosniff');
    assert.equal(img.headers['content-security-policy'], "default-src 'none'; sandbox");
    // Not an image: declared type kept, served as a download whatever was declared.
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>x</script></svg>');
    const s = (await upload(c, svg, { name: 'pic.svg', type: 'image/svg+xml' })).body.attachment;
    assert.deepEqual([s.type, s.image], ['application/octet-stream', false], 'SVG declared as an image is not one here');
    const g = await bin(c, `/api/attachments/${s.id}/content`, { Cookie: c.cookie, Range: 'bytes=0-3' });
    assert.deepEqual([g.status, g.headers['content-type'], g.body.toString(), String(g.headers['content-disposition']).split(';')[0]], [206, 'application/octet-stream', '<svg', 'attachment']);
    // A declared image type on a file that is not an image: octet-stream, in every listing alike.
    const fake = (await upload(c, Buffer.from('just text'), { name: 'fake.png', type: 'image/png' })).body.attachment;
    assert.deepEqual([fake.type, fake.image], ['application/octet-stream', false]);
    await event(c, SID, 'SessionStart', { cwd: '/home/joe/src/lattice' }, 'pyra', '%7');
    const ag = await c.agent({ caps: CAPS, launch: LAUNCH_HELLO });
    ag.setPane('%7', { state: 'idle', mode: 'default', input: '' });
    assert.equal((await act(c, 'POST', `/api/sessions/${SID}/prompt`, 'steer', { text: 'see', attachments: [fake.id] })).status, 200);
    assert.equal((await hookList(c, SID)).body.attachments[0].type, 'application/octet-stream');
    assert.equal((await get(c, '/api/sessions')).body.sessions.find((x: any) => x.id === SID).attachments_recent[0].type, 'application/octet-stream');
    const txt = (await upload(c, Buffer.from('notes'), { name: 'n.txt', type: 'text/plain' })).body.attachment;
    assert.equal(txt.type, 'text/plain', 'any other declared type is kept');
    const d = (await upload(c, PDF, { name: 'doc.pdf' })).body.attachment;
    assert.equal(d.type, 'application/octet-stream', 'no Content-Type: octet-stream');
    // Who may read: a person; not a host token; not signed out.
    assert.equal((await get(c, `/api/attachments/${a.id}/content`, { Authorization: `Bearer ${PYRA_TOKEN}` })).status, 403);
    assert.equal((await get(c, `/api/attachments/${a.id}/content`, {})).status, 401);
    assert.equal((await get(c, `/api/attachments/${crypto.randomUUID()}/content`)).status, 404);
    // The CSP of the page allows blob: images and nothing new besides.
    const csp = String((await httpReq(c.base, '/api/me', { headers: { Cookie: c.cookie } })).headers['content-security-policy']);
    assert.match(csp, /img-src 'self' data: blob:;/);
    // DELETE: own and staged only.
    assert.deepEqual(await act(c, 'DELETE', `/api/attachments/${d.id}`, 'attach', ''), { status: 200, body: { ok: true } });
    assert.equal((await act(c, 'DELETE', `/api/attachments/${d.id}`, 'attach', '')).status, 404);
    assert.ok(!fs.existsSync(path.join(c.dataDir, 'attachments', d.id)));
    assert.equal((await act(c, 'DELETE', `/api/attachments/${a.id}`, 'nope', '')).status, 403);
  } finally {
    await c.close();
  }
});

test('upload refusals: no length, too large (before reading), a body that differs from its length, a bad name or type, store full, action, Origin, host and controller tokens', async () => {
  const c = await start({ controller: true, app: { reviewStoreMax: 1000 } });
  try {
    assert.deepEqual(await upload(c, PDF, { length: null }), { status: 411, body: { error: 'length_required' } });
    const big = await upload(c, Buffer.alloc(0), { length: ATTACH_MAX_BYTES + 1 });
    assert.deepEqual(big, { status: 413, body: { error: 'too_large' } });
    // A body that ends before its Content-Length: refused (by the HTTP parser here), nothing kept.
    assert.match(await shortUpload(c, 50, Buffer.from('only ten b')), /^HTTP\/1\.1 400/);
    for (const name of ['%E0%A4%A', '%FF', '', encodeURIComponent('x'.repeat(256)), '%00evil']) {
      assert.deepEqual(await upload(c, PDF, { name }), { status: 400, body: { error: 'bad_name' } }, name);
    }
    assert.deepEqual(await upload(c, PDF, { name: null }), { status: 400, body: { error: 'bad_name' } });
    assert.deepEqual(await upload(c, PDF, { type: 'x'.repeat(101) }), { status: 400, body: { error: 'bad_type' } });
    assert.equal((await upload(c, Buffer.alloc(900))).status, 201);
    assert.deepEqual(await upload(c, Buffer.alloc(200)), { status: 507, body: { error: 'store_full' } });
    assert.equal((await upload(c, PDF, { headers: { 'X-Bridge-Action': 'chat' } })).status, 403);
    assert.equal((await upload(c, PDF, { headers: { Origin: 'http://evil.example' } })).status, 403);
    assert.equal((await upload(c, PDF, { headers: { Cookie: '', Authorization: `Bearer ${PYRA_TOKEN}` } })).status, 403);
    assert.equal((await upload(c, PDF, { headers: { Cookie: '', Authorization: `Bearer ${CTRL}` } })).status, 403);
    assert.equal((await upload(c, PDF, { headers: { Cookie: '' } })).status, 401);
    // Nothing partial is left.
    assert.equal(fs.readdirSync(path.join(c.dataDir, 'attachments')).filter((f) => f.startsWith('.')).length, 0);
  } finally {
    await c.close();
  }
});

test('keeping: staged ones go after an hour, every one after 7 days (row and bytes); a restart keeps them and sweeps partial files', async () => {
  const dataDir = tmp();
  const clock = { t: Date.now() };
  let c = await start({ dataDir, clock });
  let kept = '';
  let gone = '';
  try {
    const a = await pyra(c);
    gone = await staged(c);
    kept = await staged(c);
    assert.equal((await act(c, 'POST', `/api/sessions/${SID}/prompt`, 'steer', { text: 'see', attachments: [kept] })).status, 200);
    void a;
  } finally {
    await c.close();
  }
  fs.writeFileSync(path.join(dataDir, 'attachments', `.${crypto.randomUUID()}.abc.part`), 'partial');
  fs.writeFileSync(path.join(dataDir, 'attachments', 'stray'), 'x');
  c = await start({ dataDir, clock });
  try {
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'attachments')).sort(), [gone, kept].sort());
    assert.ok(c.logs.includes('attachment: removed 2 unheld files at start'));
    assert.equal((await hookList(c, SID)).body.attachments.length, 1);
    clock.t += 61 * 60_000;
    c.app.attachments.prune();
    assert.equal(stateOf(c, gone), null, 'staged: gone after an hour');
    assert.ok(!fs.existsSync(path.join(dataDir, 'attachments', gone)));
    assert.equal(stateOf(c, kept), 'bound');
    clock.t += 7 * 86400_000;
    c.app.attachments.prune();
    assert.equal(stateOf(c, kept), null, 'bound: gone after 7 days');
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'attachments')), []);
    assert.deepEqual((await hookList(c, SID)).body, { attachments: [] });
  } finally {
    await c.close();
  }
});

// ---- sending ------------------------------------------------------------------------------------

test('prompt: the line after his text; bound to that session; on the timeline item and the card; a refusal leaves them staged; empty text; bad ids', async () => {
  const c = await start();
  try {
    const a = await pyra(c);
    const id1 = await staged(c, PNG, 'one.png');
    const id2 = await staged(c, PDF, 'two [v2].pdf');
    // A refusal by the host: back to staged.
    a.setPane('%7', { state: 'permission' });
    assert.deepEqual((await act(c, 'POST', `/api/sessions/${SID}/prompt`, 'steer', { text: 'Look', attachments: [id1, id2] })).body.error, 'dialog_open');
    assert.deepEqual([stateOf(c, id1), stateOf(c, id2)], ['staged', 'staged']);
    a.setPane('%7', { state: 'idle' });
    const r = await act(c, 'POST', `/api/sessions/${SID}/prompt`, 'steer', { text: 'Look', attachments: [id1, id2] });
    assert.deepEqual(r, { status: 200, body: { ok: true, outcome: 'sent' } });
    const op = a.ops[a.ops.length - 1];
    assert.equal(op.text, 'Look\n[Joe attached 2 files through the Bridge: one.png, two v2.pdf. Call the bridge tool get_attachments to receive them.]');
    assert.deepEqual([stateOf(c, id1), stateOf(c, id2)], ['bound', 'bound']);
    // Bound ones cannot be sent again or removed.
    assert.deepEqual(await act(c, 'POST', `/api/sessions/${SID}/prompt`, 'steer', { text: 'again', attachments: [id1] }), { status: 400, body: { error: 'bad_attachments' } });
    assert.equal((await act(c, 'DELETE', `/api/attachments/${id1}`, 'attach', '')).status, 409);
    // The timeline item it caused, and the card.
    await event(c, SID, 'UserPromptSubmit', { prompt: op.text });
    const item = (await get(c, '/api/timeline')).body.items[0];
    assert.equal(item.kind, 'working');
    assert.deepEqual(item.attachments.map((x: any) => [x.id, x.name, x.size, x.type, x.image, x.fetched_at]), [
      [id1, 'one.png', PNG.length, 'image/png', true, null],
      [id2, 'two [v2].pdf', PDF.length, 'application/octet-stream', false, null],
    ]);
    assert.ok(!('attachments' in (await get(c, '/api/timeline', { Authorization: `Bearer ${PYRA_TOKEN}` })).body.items[0]), 'persons only');
    const card = (await get(c, '/api/sessions')).body.sessions.find((x: any) => x.id === SID);
    assert.deepEqual(card.attachments_recent.map((x: any) => x.id).sort(), [id1, id2].sort());
    const hcard = (await get(c, '/api/sessions', { Authorization: `Bearer ${PYRA_TOKEN}` })).body.sessions.find((x: any) => x.id === SID);
    assert.ok(!('attachments_recent' in hcard));
    // Empty text: the line alone.
    const id3 = await staged(c);
    a.setPane('%7', { state: 'idle' });
    assert.equal((await act(c, 'POST', `/api/sessions/${SID}/prompt`, 'steer', { text: '', attachments: [id3] })).status, 200);
    assert.equal(a.ops[a.ops.length - 1].text, attachmentLine(['shot.png']));
    // Bad ids: another person's? (one person here) unknown, too many, repeated, not a list, on interrupt.
    const ids = await Promise.all([1, 2, 3, 4, 5, 6].map(() => staged(c)));
    for (const bad of [[crypto.randomUUID()], ids, [ids[0], ids[0]], 'x', [7]]) {
      assert.deepEqual(await act(c, 'POST', `/api/sessions/${SID}/prompt`, 'steer', { text: 'x y', attachments: bad }), { status: 400, body: { error: 'bad_attachments' } }, JSON.stringify(bad));
    }
    assert.equal((await act(c, 'POST', `/api/sessions/${SID}/interrupt`, 'steer', { attachments: [ids[0]] })).status, 400);
    assert.ok(ids.every((i) => stateOf(c, i) === 'staged'));
    // Too long with the line: the line counts against the limit.
    a.setPane('%7', { state: 'idle' });
    assert.deepEqual(await act(c, 'POST', `/api/sessions/${SID}/prompt`, 'steer', { text: 'x'.repeat(7990), attachments: [ids[0]] }), { status: 400, body: { error: 'bad_text' } });
    assert.equal(stateOf(c, ids[0]), 'staged');
  } finally {
    await c.close();
  }
});

test('answer: the asking session receives the line at the end; the Bridge keeps his text with the attachments; empty text; failure leaves them staged', async () => {
  const c = await start();
  try {
    const q = { v: 1, session_id: SID, label: 'lattice/dev', cwd: '/home/joe/src/lattice', tool_use_id: null, id: crypto.randomUUID(), question: 'Which logo?', context: '', options: null };
    await decideCall(c.base, '/hooks/ask', { method: 'POST', token: PYRA_TOKEN, host: 'pyra', body: q });
    const id1 = await staged(c, PNG, 'logo.png');
    const r = await act(c, 'POST', `/api/asks/${q.id}/answer`, 'answer', { text: 'This one', attachments: [id1] });
    assert.equal(r.status, 200);
    const got = (await decideCall(c.base, `/hooks/ask/${q.id}`, { token: PYRA_TOKEN, host: 'pyra' })).body;
    assert.deepEqual(got.answer, { text: `This one\n${attachmentLine(['logo.png'])}`, option: null, by: 'joe' });
    const ans = (await get(c, '/api/asks')).body.answered.find((x: any) => x.id === q.id);
    assert.equal(ans.answer.text, 'This one');
    assert.deepEqual(ans.attachments.map((x: any) => x.id), [id1]);
    assert.deepEqual((await hookList(c, SID)).body.attachments.map((x: any) => x.id), [id1]);
    // Not pending any more: refused, and the attachment stays staged.
    const id2 = await staged(c);
    assert.equal((await act(c, 'POST', `/api/asks/${q.id}/answer`, 'answer', { text: 'x', attachments: [id2] })).status, 409);
    assert.equal(stateOf(c, id2), 'staged');
    // Empty text with attachments: the line alone.
    const q2 = { ...q, id: crypto.randomUUID() };
    await decideCall(c.base, '/hooks/ask', { method: 'POST', token: PYRA_TOKEN, host: 'pyra', body: q2 });
    assert.equal((await act(c, 'POST', `/api/asks/${q2.id}/answer`, 'answer', { attachments: [id2] })).status, 200);
    assert.deepEqual((await decideCall(c.base, `/hooks/ask/${q2.id}`, { token: PYRA_TOKEN, host: 'pyra' })).body.answer, { text: attachmentLine(['shot.png']), option: null, by: 'joe' });
    assert.equal((await act(c, 'POST', `/api/asks/${crypto.randomUUID()}/answer`, 'answer', { text: 'x', attachments: [] })).status, 404);
    // A question with no session cannot receive them.
    const q3 = { ...q, id: crypto.randomUUID(), session_id: null };
    await decideCall(c.base, '/hooks/ask', { method: 'POST', token: PYRA_TOKEN, host: 'pyra', body: q3 });
    const id3 = await staged(c);
    assert.equal((await act(c, 'POST', `/api/asks/${q3.id}/answer`, 'answer', { text: 'x', attachments: [id3] })).body.error, 'bad_attachments');
    assert.equal(stateOf(c, id3), 'staged');
  } finally {
    await c.close();
  }
});

test('launch: the first prompt carries the line; bound to the session the launch creates; listed on the launch; a refusal leaves them staged; empty prompt', async () => {
  const c = await start();
  try {
    const a = await pyra(c);
    const id1 = await staged(c, PDF, 'spec.pdf');
    assert.equal((await act(c, 'POST', '/api/launches', 'launch', { host: 'pyra', cwd: '/home/joe/src/x', mode: 'nope', attachments: [id1] })).body.error, 'bad_mode');
    assert.equal(stateOf(c, id1), 'staged');
    const r = await act(c, 'POST', '/api/launches', 'launch', { host: 'pyra', cwd: '/home/joe/src/x', mode: 'default', prompt: null, attachments: [id1] });
    assert.equal(r.status, 201);
    assert.deepEqual(r.body.launch.attachments.map((x: any) => x.id), [id1]);
    const op = a.ops.find((x) => x.op === 'session.launch');
    assert.equal(op.prompt, attachmentLine(['spec.pdf']));
    const sid = r.body.launch.session_id;
    assert.deepEqual((await hookList(c, sid)).body.attachments.map((x: any) => x.id), [id1]);
    const l = (await get(c, '/api/launches')).body.launches[0];
    assert.deepEqual(l.attachments.map((x: any) => x.name), ['spec.pdf']);
  } finally {
    await c.close();
  }
});

test('chat: his message keeps his text and lists its attachments; pairing finds it (wrapped as pasted content too, and with empty text); a refusal leaves them staged', async () => {
  const c = await start({ controller: true });
  try {
    await event(c, CSID, 'SessionStart', { cwd: '/home/joe/agent' }, 'feng', '%3');
    const f = await c.agent({ host: 'feng', token: FENG_TOKEN, caps: CAPS, launch: LAUNCH_HELLO });
    f.setPane('%3', { state: 'idle', mode: 'default', input: '' });
    assert.equal((await httpReq(c.base, '/control/hello', { method: 'POST', headers: { Authorization: `Bearer ${CTRL}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ v: 1, host: 'feng', session_id: CSID }) })).status, 200);
    const info = (await get(c, '/api/controller')).body;
    assert.deepEqual([info.chat_max, info.attach_line_max], [7974, 407]);
    const id1 = await staged(c, PNG, 'error.png');
    // Refused by the host: failed, the attachment staged again.
    f.setPane('%3', { state: 'permission' });
    const bad = await act(c, 'POST', '/api/controller/chat', 'chat', { text: 'What is this?', attachments: [id1] });
    assert.equal(bad.status, 201);
    await waitUntil(() => stateOf(c, id1) === 'staged' && c.logs.some((l) => l.includes('failed (dialog_open)')));
    f.setPane('%3', { state: 'idle' });
    const r = await act(c, 'POST', '/api/controller/chat', 'chat', { text: 'What is this?', attachments: [id1] });
    assert.equal(r.status, 201);
    assert.equal(r.body.message.text, 'What is this?');
    assert.deepEqual(r.body.message.attachments.map((x: any) => [x.id, x.name, x.image]), [[id1, 'error.png', true]]);
    await waitUntil(() => stateOf(c, id1) === 'bound');
    const op = f.ops.filter((o) => o.op === 'session.prompt').pop();
    assert.equal(op.text, `${CHAT_PREFIX}What is this?\n${attachmentLine(['error.png'])}`);
    // Wrapped as pasted content by Claude Code: still delivered.
    await event(c, CSID, 'UserPromptSubmit', { prompt: `\n\n<pasted_content id="7">\n${op.text}\n</pasted_content id="7">\n` }, 'feng');
    assert.equal((await get(c, '/api/controller/chat')).body.messages[0].state, 'delivered');
    await event(c, CSID, 'Stop', { last_assistant_message: 'A stack trace.' }, 'feng');
    const msgs = (await get(c, '/api/controller/chat')).body.messages;
    assert.deepEqual(msgs.map((m: any) => [m.from, 'attachments' in m]), [['controller', false], ['joe', true], ['joe', false]]);
    assert.deepEqual(msgs[2].attachments ?? [], [], 'the failed message no longer lists the attachment it handed back and the next one took');
    // Empty text, attachments only: the prefix and the line, paired on them.
    f.setPane('%3', { state: 'idle' });
    const id2 = await staged(c, PDF, 'log.txt');
    const r2 = await act(c, 'POST', '/api/controller/chat', 'chat', { attachments: [id2] });
    assert.equal(r2.status, 201);
    await waitUntil(() => stateOf(c, id2) === 'bound');
    const op2 = f.ops.filter((o) => o.op === 'session.prompt').pop();
    assert.equal(op2.text, `${CHAT_PREFIX}${attachmentLine(['log.txt'])}`);
    await event(c, CSID, 'UserPromptSubmit', { prompt: op2.text }, 'feng');
    assert.equal((await get(c, '/api/controller/chat')).body.messages[0].state, 'delivered');
    // No text and no attachments: refused.
    assert.equal((await act(c, 'POST', '/api/controller/chat', 'chat', { text: '' })).status, 400);
    assert.equal((await act(c, 'POST', '/api/controller/chat', 'chat', { attachments: [] })).status, 400);
    // Busy: the attachment stays staged.
    const id3 = await staged(c);
    assert.deepEqual(await act(c, 'POST', '/api/controller/chat', 'chat', { text: 'x', attachments: [id3] }), { status: 409, body: { error: 'busy' } });
    assert.equal(stateOf(c, id3), 'staged');
  } finally {
    await c.close();
  }
});

// ---- fetching ------------------------------------------------------------------------------------

test('host fetching: only what is bound to that session of its own host; Range; the fetched mark and the SSE event (no text)', async () => {
  const c = await start();
  try {
    const a = await pyra(c);
    const id1 = await staged(c, PNG, SECRET_NAME);
    const loose = await staged(c);
    assert.equal((await act(c, 'POST', `/api/sessions/${SID}/prompt`, 'steer', { text: 'look', attachments: [id1] })).status, 200);
    const list = (await hookList(c, SID)).body.attachments;
    assert.deepEqual(Object.keys(list[0]), ['id', 'name', 'size', 'type', 'sha256', 'image', 'fetched_at', 'sent_at']);
    assert.deepEqual([list[0].id, list[0].name, list[0].fetched_at], [id1, SECRET_NAME, null]);
    // Its own: the bytes, whole and by range, never inline.
    const whole = await hookContent(c, id1, SID);
    assert.deepEqual([whole.status, whole.body.equals(PNG), whole.headers['content-type'], String(whole.headers['content-disposition']).split(';')[0]], [200, true, 'application/octet-stream', 'attachment']);
    const part = await hookContent(c, id1, SID, 'pyra', { Range: 'bytes=0-7' });
    assert.deepEqual([part.status, part.headers['content-range'], part.body.length], [206, `bytes 0-7/${PNG.length}`, 8]);
    // Everything else: the same 404.
    assert.equal((await hookContent(c, id1, SID2)).status, 404, 'another session');
    assert.equal((await hookContent(c, id1, SID, 'feng')).status, 404, 'another host');
    assert.equal((await hookContent(c, loose, SID)).status, 404, 'not bound');
    assert.equal((await hookContent(c, crypto.randomUUID(), SID)).status, 404);
    assert.equal((await bin(c, `/hooks/attachments/${id1}/content`, { Authorization: `Bearer ${PYRA_TOKEN}`, 'X-Bridge-Host': 'pyra' })).status, 404, 'no session id');
    assert.deepEqual((await hookList(c, SID, 'feng')).body, { attachments: [] });
    assert.deepEqual((await hookList(c, SID2)).body, { attachments: [] });
    assert.equal((await decideCall(c.base, '/hooks/attachments', { token: PYRA_TOKEN, host: 'pyra' })).status, 400);
    assert.equal((await hookFetched(c, id1, SID, 'feng')).status, 404);
    assert.equal((await hookFetched(c, id1, SID2)).status, 404);
    // Fetched: marked once, persons told (no text).
    let sse: Array<[string, string]> = [];
    let first: any = null;
    await sseCollect(c.base, { Cookie: c.cookie }, 500, () => {
      setTimeout(() => void hookFetched(c, id1, SID).then((x) => (first = x)), 100);
    }).then((x) => (sse = x));
    assert.equal(first.status, 200);
    assert.ok(first.body.ok && typeof first.body.fetched_at === 'string');
    assert.deepEqual(sse.filter(([n]) => n === 'attachment').map(([, d]) => JSON.parse(d)), [{ id: id1 }]);
    for (const [, d] of sse.filter(([n]) => n === 'attachment')) assert.ok(!d.includes(SECRET_NAME));
    assert.deepEqual((await hookFetched(c, id1, SID)).body, first.body, 'the first time stays');
    assert.equal((await hookList(c, SID)).body.attachments[0].fetched_at, first.body.fetched_at);
    assert.equal((await get(c, '/api/sessions')).body.sessions.find((x: any) => x.id === SID).attachments_recent[0].fetched_at, first.body.fetched_at);
    // Deleted after 7 days: gone for the host too.
    c.clock.t += 8 * 86400_000;
    c.app.attachments.prune();
    assert.equal((await hookContent(c, id1, SID)).status, 404);
    void a;
  } finally {
    await c.close();
  }
  for (const l of c.logs) assert.ok(!l.includes(SECRET_NAME) && !l.includes(SECRET_BYTES), `leaked: ${l}`);
  assert.ok(c.logs.some((l) => /^attachment: [0-9a-f]{8} uploaded \d+ bytes image\/png by joe$/.test(l)));
});

test('sign-in mode off: the person routes are 403 and the host routes say off', async () => {
  const c = await startLive({ signin: false });
  try {
    assert.equal((await httpReq(c.base, '/api/attachments', { method: 'POST', headers: { 'X-Bridge-Action': 'attach', Origin: LIVE_PUBLIC }, body: 'x' })).status, 403);
    assert.deepEqual((await decideCall(c.base, `/hooks/attachments?session_id=${SID}`, { token: PYRA_TOKEN, host: 'pyra' })).body, { state: 'off' });
  } finally {
    await c.close();
  }
});

test('a stalled upload is abandoned after the idle limit (408), past the 30 s request deadline only while it streams; nothing is kept', async () => {
  const c = await start({ app: { attachTimings: { idleMs: 300 } } });
  try {
    const u = new URL(c.base);
    const out = await new Promise<string>((resolve) => {
      const s = net.connect(Number(u.port), u.hostname);
      let o = '';
      s.on('data', (d) => (o += d));
      s.on('error', () => {});
      s.on('close', () => resolve(o));
      s.write(
        `POST /api/attachments HTTP/1.1\r\nHost: localhost:8700\r\nCookie: ${c.cookie}\r\nX-Bridge-Action: attach\r\nOrigin: ${LIVE_PUBLIC}\r\nX-Attachment-Name: a.bin\r\nContent-Length: 1000\r\n\r\n`,
      );
      s.write('only part of it');
    });
    assert.match(out, /^HTTP\/1\.1 408[\s\S]*"error":"timeout"/);
    await waitUntil(() => fs.readdirSync(path.join(c.dataDir, 'attachments')).length === 0);
    assert.ok(c.logs.some((l) => /^attachment: [0-9a-f]{8} 15 of 1000 bytes stalled$/.test(l)));
  } finally {
    await c.close();
  }
});
