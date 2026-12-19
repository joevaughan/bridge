// Increment 4.1, the hub (docs/PHASE4.md sections 2 to 4): the controller.
// A fake controller (its own token) on feng; sessions and a fake host agent on
// pyra; a signed-in person on the Bridge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { startLive, LiveCtx, httpReq, waitUntil, post, E, LIVE_PUBLIC, PYRA_TOKEN, FENG_TOKEN, SHARED_TOKEN, REGISTRY_YAML, tmp, FakeAgent } from './testkit';
import { decideCall, bashInput } from './fake-decide';
import { FAKE_SOCKET } from './fake-agent';
import { parseControlEnv, cutUtf8, promptCarries, CHAT_PREFIX, CHAT_MAX } from './control';
import { CONTROLLER_ANSWER_LINE } from './tools';
import type { AppOptions } from './app';

const CTRL = 'controller-token-0123456789-abcdefghijklmnop';
const SID = '0123abcd-0000-4000-8000-00000000f001'; // a working session on pyra
const SID2 = '0123abcd-0000-4000-8000-00000000f002'; // another on pyra
const CSID = '0123abcd-0000-4000-8000-00000000fc01'; // the controller's own session, on feng
const CAPS = ['inventory', 'transcripts', 'terminals', 'keys', 'launch', 'steer'];
const LAUNCH_HELLO = { modes: ['default', 'acceptEdits', 'plan', 'auto'], default_mode: 'acceptEdits', roots: ['/home/joe'] };
const SECRET = 'S3CRET-control-teapot-1618';

interface Ctx extends LiveCtx {
  clock: { t: number };
}

async function start(o: { env?: Record<string, string>; app?: Partial<AppOptions>; signin?: boolean; clock?: { t: number }; dataDir?: string } = {}): Promise<Ctx> {
  const dir = tmp();
  const reg = path.join(dir, 'registry.yaml');
  fs.writeFileSync(reg, REGISTRY_YAML);
  const clock = o.clock ?? { t: Date.now() };
  const c = await startLive({
    signin: o.signin,
    app: {
      registry: { file: reg },
      now: () => clock.t,
      controller: { BRIDGE_CONTROLLER_TOKEN: CTRL, BRIDGE_CONTROLLER_HOST: 'feng', ...(o.env ?? {}) },
      ...(o.dataDir ? { dataDir: o.dataDir } : {}),
      ...(o.app ?? {}),
    },
  });
  return Object.assign(c, { clock });
}

async function ctl(c: LiveCtx, method: string, p: string, body?: unknown, token = CTRL) {
  const r = await httpReq(c.base, p, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: r.status, body: r.body ? JSON.parse(r.body) : null };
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

function event(c: LiveCtx, sid: string, name: string, extra: Record<string, unknown> = {}, host = 'pyra', pane: string | null = null) {
  return post(c.base, E(sid, name, { ...(pane ? { tmux_pane: pane, tmux_socket: FAKE_SOCKET } : {}), ...extra }), {
    Authorization: `Bearer ${host === 'feng' ? FENG_TOKEN : PYRA_TOKEN}`,
    'X-Bridge-Host': host,
  });
}

const hello = (c: LiveCtx, sid: string | null = CSID, host = 'feng') => ctl(c, 'POST', '/control/hello', { v: 1, host, session_id: sid, cwd: 'E:\\agent', version: '0.1.0' });

/** pyra's agent (launch and steer) with SID steerable on pane %7. */
async function pyra(c: LiveCtx, extra: Parameters<LiveCtx['agent']>[0] = {}): Promise<FakeAgent> {
  await event(c, SID, 'SessionStart', { cwd: '/home/joe/src/lattice' }, 'pyra', '%7');
  const a = await c.agent({ caps: CAPS, launch: LAUNCH_HELLO, hookEvents: true, ...extra });
  a.setPane('%7', { state: 'working', mode: 'default', input: '' });
  return a;
}

/** feng's agent (steer) with the controller's session CSID steerable on pane %3, marked by hello. */
async function feng(c: LiveCtx): Promise<FakeAgent> {
  await event(c, CSID, 'SessionStart', { cwd: '/home/joe/agent' }, 'feng', '%3');
  const a = await c.agent({ host: 'feng', token: FENG_TOKEN, caps: CAPS, launch: LAUNCH_HELLO });
  a.setPane('%3', { state: 'idle', mode: 'default', input: '' });
  assert.equal((await hello(c)).status, 200);
  return a;
}

function askBody(o: { id?: string; sid?: string | null; question?: string; options?: unknown } = {}) {
  return { v: 1, session_id: o.sid === undefined ? SID : o.sid, label: 'lattice/dev', cwd: '/home/joe/src/lattice', tool_use_id: null, id: o.id ?? crypto.randomUUID(), question: o.question ?? 'Which database?', context: 'We need one.', options: o.options ?? null };
}

const ask = (c: LiveCtx, b: unknown) => decideCall(c.base, '/hooks/ask', { method: 'POST', token: PYRA_TOKEN, host: 'pyra', body: b });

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

/** The raw status line of a WebSocket upgrade to /agent with this token. */
function upgradeStatus(base: string, token: string): Promise<string> {
  const u = new URL(base);
  return new Promise((resolve) => {
    const s = net.connect(Number(u.port), u.hostname);
    let out = '';
    s.on('data', (d) => (out += d));
    s.on('error', () => {});
    s.on('close', () => resolve(out.split('\r\n')[0]));
    s.write(
      `GET /agent HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Protocol: bridge-agent.v1\r\nAuthorization: Bearer ${token}\r\nX-Bridge-Host: feng\r\n\r\n`,
    );
    setTimeout(() => s.destroy(), 1500);
  });
}

// ---- configuration ---------------------------------------------------------------------------

test('configuration: unset is off quietly; each fault logged once without the token and 4.1 stays off; limits from the environment', async () => {
  const isHost = (t: string) => t === PYRA_TOKEN;
  assert.deepEqual(parseControlEnv({}, isHost), { state: 'unset' });
  assert.deepEqual(parseControlEnv({ BRIDGE_CONTROLLER_TOKEN: CTRL }, isHost), { state: 'fault', reasons: ['BRIDGE_CONTROLLER_TOKEN is set but BRIDGE_CONTROLLER_HOST is not'] });
  assert.deepEqual(parseControlEnv({ BRIDGE_CONTROLLER_TOKEN: 'short', BRIDGE_CONTROLLER_HOST: 'fyre' }, isHost), { state: 'fault', reasons: ['BRIDGE_CONTROLLER_TOKEN is shorter than 32 characters'] });
  assert.deepEqual(parseControlEnv({ BRIDGE_CONTROLLER_TOKEN: PYRA_TOKEN, BRIDGE_CONTROLLER_HOST: 'fyre' }, isHost), { state: 'fault', reasons: ['BRIDGE_CONTROLLER_TOKEN is the same as a host token'] });
  const ok = parseControlEnv({ BRIDGE_CONTROLLER_TOKEN: CTRL, BRIDGE_CONTROLLER_HOST: 'FYRE', BRIDGE_CONTROLLER_PROMPTS_PER_HOUR: '5', BRIDGE_CONTROLLER_OPEN_SESSIONS: 'lots' }, isHost);
  assert.deepEqual(ok, { state: 'ok', config: { token: CTRL, host: 'fyre', limits: { launches: 6, prompts: 5, answers: 30, open_sessions: 4 } }, notes: ['BRIDGE_CONTROLLER_OPEN_SESSIONS is not a positive whole number; using 4'] });

  // Off (no token): /control/* 404, /api/controller off.
  const off = await start({ env: { BRIDGE_CONTROLLER_TOKEN: '' } });
  try {
    assert.equal(off.app.control, null);
    assert.deepEqual(await ctl(off, 'GET', '/control/status'), { status: 404, body: { error: 'not_found' } });
    assert.deepEqual((await get(off, '/api/controller')).body, { state: 'off' });
    assert.ok(!off.logs.some((l) => l.includes('controller')));
  } finally {
    await off.close();
  }
  // Faults: one line each start, never the token; off.
  for (const env of [{ BRIDGE_CONTROLLER_HOST: "" }, { BRIDGE_CONTROLLER_TOKEN: FENG_TOKEN }] as Array<Record<string, string>>) {
    const f = await start({ env });
    try {
      assert.equal(f.app.control, null);
      assert.equal(f.logs.filter((l) => l.startsWith('config: controller off: ')).length, 1);
      assert.equal((await ctl(f, 'GET', '/control/status')).status, 404);
      assert.deepEqual((await get(f, '/api/controller')).body, { state: 'off' });
      for (const l of f.logs) assert.ok(!l.includes(CTRL) && !l.includes(FENG_TOKEN), l);
    } finally {
      await f.close();
    }
  }
  // Sign-in mode off: off.
  const s = await start({ signin: false });
  try {
    assert.equal(s.app.control, null);
    assert.ok(s.logs.includes('config: controller off: it needs sign-in mode'));
    assert.deepEqual((await get(s, '/api/controller', {})).body, { state: 'off' });
    assert.equal((await ctl(s, 'GET', '/control/status')).status, 404);
  } finally {
    await s.close();
  }
  // On.
  const on = await start({ env: { BRIDGE_CONTROLLER_LAUNCHES_PER_HOUR: '2' } });
  try {
    assert.ok(on.logs.includes('controller: on for host feng (launches 2/h, prompts 30/h, answers 30/h, open sessions 4)'));
    const info = (await get(on, '/api/controller')).body;
    assert.deepEqual(info, { state: 'on', paused: false, session: null, seen_s: null, limits: { launches: 2, prompts: 30, answers: 30, open_sessions: 4 }, used: { launches: 0, prompts: 0, answers: 0, open_sessions: 0 }, chat_max: 7974, attach_line_max: 407 });
    assert.equal(CHAT_MAX, 8000 - CHAT_PREFIX.length);
  } finally {
    await on.close();
  }
});

// ---- who may use what --------------------------------------------------------------------------

test('the 403 matrix: /control/* takes only the controller token; the controller token is refused on every other route and the agent socket', async () => {
  const c = await start();
  try {
    // /control/*: host token, shared token, cookie: 403; nothing: 401; the controller: 200.
    assert.equal((await ctl(c, 'GET', '/control/status', undefined, PYRA_TOKEN)).status, 403);
    assert.equal((await ctl(c, 'GET', '/control/status', undefined, SHARED_TOKEN)).status, 403);
    assert.equal((await get(c, '/control/status')).status, 403, 'a person\'s cookie');
    assert.equal((await ctl(c, 'GET', '/control/status', undefined, 'nope-0123456789-0123456789-0123456789')).status, 401);
    assert.equal((await ctl(c, 'GET', '/control/status', undefined, '')).status, 401);
    assert.equal((await ctl(c, 'GET', '/control/status')).status, 200);
    assert.deepEqual(await ctl(c, 'GET', '/control/nothing'), { status: 404, body: { error: 'not_found' } });
    assert.equal((await ctl(c, 'POST', '/control/status', {})).status, 405);
    // The controller token elsewhere.
    const B = { Authorization: `Bearer ${CTRL}` };
    const reads = ['/api/sessions', '/api/me', '/api/events', '/api/waiting', '/api/timeline', '/api/asks', '/api/reviews', '/api/controller', '/api/controller/activity', '/api/controller/chat', `/api/attachments/${crypto.randomUUID()}/content`, '/healthz', '/'];
    for (const p of reads) assert.equal((await get(c, p, { ...B, 'X-Bridge-Host': 'feng' })).status, 403, p);
    const hooks: Array<[string, string]> = [
      ['POST', '/hooks/claude'],
      ['POST', '/hooks/decide'],
      ['POST', '/hooks/ask'],
      ['POST', '/hooks/report'],
      ['POST', '/hooks/review'],
      ['GET', `/hooks/ask/${crypto.randomUUID()}`],
      ['GET', '/hooks/reviews?cwd=/x&undelivered=1'],
      // 4.1b: the controller cannot attach, list or read attachments.
      ['POST', '/api/attachments'],
      ['DELETE', `/api/attachments/${crypto.randomUUID()}`],
      ['GET', `/hooks/attachments?session_id=${CSID}`],
      ['GET', `/hooks/attachments/${crypto.randomUUID()}/content?session_id=${CSID}`],
      ['POST', `/hooks/attachments/${crypto.randomUUID()}/fetched`],
    ];
    for (const [m, p] of hooks) {
      const r = await httpReq(c.base, p, { method: m, headers: { ...B, 'X-Bridge-Host': 'feng', 'Content-Type': 'application/json' }, body: m === 'POST' ? JSON.stringify(E(CSID, 'Stop')) : undefined });
      assert.equal(r.status, 403, p);
    }
    assert.match(await upgradeStatus(c.base, CTRL), /^HTTP\/1\.1 403/);
    assert.match(await upgradeStatus(c.base, 'nope-0123456789-0123456789-0123456789'), /^HTTP\/1\.1 401/, 'the socket itself still answers others');
    // Safety rule 2: the person routes for decisions, trust, modes, ending, verdicts, dismissing, answering,
    // pausing and chat refuse the controller token (with every header a page would send).
    const id = crypto.randomUUID();
    const personRoutes: Array<[string, string, string, unknown]> = [
      ['POST', `/api/requests/${id}/decision`, 'decision', { behavior: 'allow' }],
      ['POST', `/api/launches/${id}/trust`, 'trust', { trust: true }],
      ['POST', `/api/sessions/${SID}/mode`, 'steer', { mode: 'acceptEdits' }],
      ['POST', `/api/sessions/${SID}/end`, 'steer', {}],
      ['POST', `/api/sessions/${SID}/prompt`, 'steer', { text: 'hello' }],
      ['POST', `/api/sessions/${SID}/interrupt`, 'steer', {}],
      ['POST', `/api/sessions/${SID}/dismiss`, 'dismiss', {}],
      ['POST', '/api/launches', 'launch', { host: 'pyra', cwd: '/home/joe', mode: 'default' }],
      ['POST', `/api/reviews/${id}/verdict`, 'verdict', { verdict: 'approved' }],
      ['POST', `/api/reviews/${id}/dismiss`, 'dismiss', {}],
      ['POST', `/api/reports/${id}/dismiss`, 'dismiss', {}],
      ['POST', `/api/reports/${id}/read`, 'read', {}],
      ['POST', `/api/asks/${id}/answer`, 'answer', { text: 'x' }],
      ['POST', '/api/controller/pause', 'controller', { paused: false }],
      ['POST', '/api/controller/chat', 'chat', { text: 'hi' }],
    ];
    for (const [m, p, a, b] of personRoutes) {
      const r = await httpReq(c.base, p, { method: m, headers: { ...B, 'X-Bridge-Action': a, Origin: LIVE_PUBLIC, 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
      assert.equal(r.status, 403, p);
    }
    // And there is no /control route for any of them.
    for (const p of [`/control/requests/${id}/decision`, `/control/launches/${id}/trust`, `/control/sessions/${SID}/mode`, `/control/sessions/${SID}/end`, `/control/sessions/${SID}/dismiss`, `/control/reviews/${id}/verdict`, `/control/reviews/${id}/dismiss`, `/control/reports/${id}/dismiss`, '/control/pause', '/control/chat']) {
      assert.equal((await ctl(c, 'POST', p, {})).status, 404, p);
    }
    // A person's routes for the controller: cookie only.
    assert.equal((await get(c, '/api/controller', { Authorization: `Bearer ${PYRA_TOKEN}` })).status, 403);
    assert.equal((await get(c, '/api/controller', {})).status, 401);
    assert.equal((await act(c, 'POST', '/api/controller/pause', 'nope', { paused: true })).status, 403);
    assert.equal((await act(c, 'POST', '/api/controller/pause', 'controller', { paused: true }, { Origin: 'http://evil.example' })).status, 403);
    assert.equal((await act(c, 'POST', '/api/controller/chat', 'controller', { text: 'hi' })).status, 403, 'chat needs its own action');
  } finally {
    await c.close();
  }
});

// ---- hello and the mark --------------------------------------------------------------------------

test('hello: the controller host only; marks one session (replaced by a later hello); ends with the session or after 24 h without /control', async () => {
  const c = await start();
  try {
    assert.deepEqual(await hello(c, CSID, 'pyra'), { status: 403, body: { error: 'wrong_host' } });
    assert.equal((await hello(c, CSID, 'FENG')).status, 200);
    assert.deepEqual((await hello(c)).body, { ok: true, paused: false, limits: { launches: 6, prompts: 30, answers: 30, open_sessions: 4 } });
    // A hello that confirms the current mark is not recorded (it only renews the last-seen time).
    await hello(c);
    const hellos = () => (c.app as any).control.d.store.allControlLog().filter((r: any) => r.action === 'hello' && r.outcome === 'ok').length;
    assert.equal(hellos(), 1);
    for (const bad of [{ v: 2, host: 'feng', session_id: CSID }, { v: 1, session_id: CSID }, { v: 1, host: 'feng', session_id: 7 }, '[]', 'nope']) {
      assert.equal((await ctl(c, 'POST', '/control/hello', bad)).status, 400, JSON.stringify(bad));
    }
    await event(c, CSID, 'SessionStart', {}, 'feng');
    let info = (await get(c, '/api/controller')).body;
    assert.deepEqual(info.session, { id: CSID, host: 'feng', status: 'ready', steer: false });
    assert.equal(info.seen_s, 0);
    const s = (await get(c, '/api/sessions')).body.sessions.find((x: any) => x.id === CSID);
    assert.equal(s.controller, true);
    const hs = (await get(c, '/api/sessions', { Authorization: `Bearer ${PYRA_TOKEN}` })).body.sessions.find((x: any) => x.id === CSID);
    assert.ok(!('controller' in hs), 'persons only');
    // Its own session in status is `self`; it may not prompt or interrupt it.
    const st = (await ctl(c, 'GET', '/control/status')).body;
    assert.equal(st.sessions.find((x: any) => x.id === CSID).self, true);
    assert.deepEqual(await ctl(c, 'POST', `/control/sessions/${CSID}/prompt`, { text: 'hello me' }), { status: 409, body: { error: 'self' } });
    assert.deepEqual(await ctl(c, 'POST', `/control/sessions/${CSID}/interrupt`, {}), { status: 409, body: { error: 'self' } });
    // A later hello replaces it; a null session id: no mark.
    const other = '0123abcd-0000-4000-8000-00000000fc02';
    await hello(c, other);
    assert.equal(hellos(), 2, 'a different session is recorded');
    assert.equal((await get(c, '/api/controller')).body.session.id, other);
    assert.ok(!('controller' in (await get(c, '/api/sessions')).body.sessions.find((x: any) => x.id === CSID)));
    await hello(c, null);
    assert.equal((await get(c, '/api/controller')).body.session, null);
    await hello(c, null);
    assert.equal(hellos(), 3, 'a repeated hello without a session is not recorded either');
    // Does NOT end with a SessionEnd: on fyre voice and the Chat share one session id, and voice ending
    // must not unmark the Chat. The session's own status says it ended; the next event revives it.
    await hello(c, CSID);
    assert.equal(hellos(), 4);
    await event(c, CSID, 'SessionEnd', { reason: 'exit' }, 'feng');
    assert.deepEqual([(await get(c, '/api/controller')).body.session.id, (await get(c, '/api/controller')).body.session.status], [CSID, 'ended']);
    await event(c, CSID, 'UserPromptSubmit', { prompt: 'back' }, 'feng');
    assert.equal((await get(c, '/api/controller')).body.session.status, 'working');
    // Ends after 24 hours without a /control request (reading /api/controller does not count).
    await event(c, SID2, 'SessionStart', {}, 'feng');
    await hello(c, SID2);
    c.clock.t += 23 * 3600_000;
    assert.equal((await get(c, '/api/controller')).body.session.id, SID2);
    await ctl(c, 'GET', '/control/status');
    c.clock.t += 23 * 3600_000;
    assert.equal((await get(c, '/api/controller')).body.session.id, SID2, 'the status read renewed it');
    c.clock.t += 2 * 3600_000;
    info = (await get(c, '/api/controller')).body;
    assert.equal(info.session, null);
    assert.equal(info.seen_s, 25 * 3600);
    c.app.control!.tick();
    assert.ok(c.logs.includes('control: mark ended (expired)'));
    // A hello after the mark lapsed marks it again, and is recorded, even for the same session.
    await hello(c, SID2);
    assert.equal(hellos(), 6);
    assert.equal((await get(c, '/api/controller')).body.session.id, SID2);
  } finally {
    await c.close();
  }
});

// ---- reading -------------------------------------------------------------------------------

test('reads: status (needs from the same sources as Needs you, sessions, hosts), one session, one question, places', async () => {
  const c = await start();
  try {
    const a = await pyra(c);
    await event(c, SID, 'UserPromptSubmit', { prompt: 'Build the schema.' });
    // A permission request (decide), a hook-blocked session, a question, a review, a blocked report.
    const req = await decideCall(c.base, '/hooks/decide', { method: 'POST', token: PYRA_TOKEN, host: 'pyra', body: bashInput(SID).body });
    assert.equal(req.status, 200);
    await event(c, SID2, 'SessionStart', { cwd: '/home/joe/src/lattice' });
    await event(c, SID2, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'make' } });
    const q = askBody({ options: [{ label: 'Postgres' }, { label: 'SQLite' }] });
    assert.equal((await ask(c, q)).status, 200);
    const rid = crypto.randomUUID();
    const text = 'Chapter one.\n';
    const rv = await decideCall(c.base, '/hooks/review', {
      method: 'POST',
      token: PYRA_TOKEN,
      host: 'pyra',
      body: { v: 1, session_id: SID, label: 'lattice/dev', cwd: '/home/joe/src/lattice', tool_use_id: null, id: rid, title: 'Chapter 1', ask: 'Too slow?', revises: null, files: [{ path: 'c.md', label: null, sha256: crypto.createHash('sha256').update(text).digest('hex'), bytes: text.length, eol: 'lf', text }] },
    });
    assert.equal(rv.status, 200);
    const rep = await decideCall(c.base, '/hooks/report', { method: 'POST', token: PYRA_TOKEN, host: 'pyra', body: { v: 1, session_id: SID, label: 'lattice/dev', cwd: '/home/joe/src/lattice', tool_use_id: null, kind: 'blocked', title: 'Need a key', summary: 'No key.' } });
    assert.equal(rep.status, 200);
    await decideCall(c.base, '/hooks/report', { method: 'POST', token: PYRA_TOKEN, host: 'pyra', body: { v: 1, session_id: SID, label: 'lattice/dev', cwd: '/home/joe/src/lattice', tool_use_id: null, kind: 'done', title: 'Done', summary: '' } });
    const st = (await ctl(c, 'GET', '/control/status')).body;
    assert.equal(st.paused, false);
    assert.deepEqual(st.needs.map((n: any) => n.kind).sort(), ['permission', 'permission', 'question', 'report', 'review']);
    const byKind = (k: string) => st.needs.filter((n: any) => n.kind === k);
    assert.deepEqual(Object.keys(byKind('question')[0]), ['kind', 'id', 'session_id', 'host', 'project', 'role', 'age_s', 'title']);
    assert.deepEqual(byKind('question')[0], { kind: 'question', id: q.id, session_id: SID, host: 'pyra', project: 'lattice', role: '', age_s: 0, title: 'Which database?' });
    assert.deepEqual(byKind('permission').map((n: any) => [n.id === null, n.session_id]).sort(), [[false, SID], [true, SID2]]);
    assert.equal(byKind('review')[0].title, 'Chapter 1');
    assert.equal(byKind('report')[0].title, 'Need a key');
    const s1 = st.sessions.find((x: any) => x.id === SID);
    assert.deepEqual(Object.keys(s1), ['id', 'host', 'project', 'role', 'label', 'cwd', 'status', 'since_s', 'detail', 'started_by', 'steer']);
    assert.deepEqual([s1.status, s1.started_by, s1.steer], ['working', null, true]);
    assert.deepEqual(st.hosts.find((h: any) => h.host === 'pyra'), { host: 'pyra', online: true, can: { launch: true, steer: true } });
    // The screen's Needs you for the same moment: the same sessions.
    const waiting = (await get(c, '/api/waiting')).body;
    assert.equal(waiting.blocking, 2);
    // One session.
    const d = (await ctl(c, 'GET', `/control/sessions/${SID}`)).body;
    assert.deepEqual(Object.keys(d), ['session', 'requests', 'questions', 'reports', 'reviews', 'timeline']);
    assert.equal(d.requests[0].tool, 'Bash');
    assert.deepEqual(d.questions[0].options, [{ label: 'Postgres', description: '' }, { label: 'SQLite', description: '' }]);
    assert.deepEqual(d.reports.map((r: any) => r.kind).sort(), ['blocked', 'done']);
    assert.deepEqual(d.reviews, [{ id: rid, title: 'Chapter 1', ask: 'Too slow?', version: 1, since: d.reviews[0].since, age_s: 0 }]);
    c.clock.t += 90_000;
    const d2 = (await ctl(c, 'GET', `/control/sessions/${SID}`)).body;
    for (const k of ['requests', 'questions', 'reports', 'reviews', 'timeline']) assert.ok(d2[k].length > 0 && d2[k].every((x: any) => x.age_s >= 90), k);
    assert.ok(d2.requests[0].since && d2.timeline[0].ts);
    assert.equal((await ctl(c, 'GET', `/control/questions/${q.id}`)).body.age_s, 90);
    assert.ok(!JSON.stringify(d).includes('Chapter one.'), 'no review file text');
    assert.ok(d.timeline.length >= 2 && d.timeline.length <= 20);
    assert.deepEqual(await ctl(c, 'GET', '/control/sessions/nope'), { status: 404, body: { error: 'not_found' } });
    // One question.
    const qq = (await ctl(c, 'GET', `/control/questions/${q.id}`)).body;
    assert.deepEqual([qq.id, qq.question, qq.context, qq.state, qq.project, qq.role], [q.id, 'Which database?', 'We need one.', 'pending', 'lattice', '']);
    assert.equal((await ctl(c, 'GET', `/control/questions/${crypto.randomUUID()}`)).status, 404);
    // Places: modes cut to default and plan.
    const pl = (await ctl(c, 'GET', '/control/places')).body;
    assert.deepEqual(pl.hosts, [{ host: 'pyra', online: true, can: { launch: true, steer: true }, launch: { modes: ['default', 'plan'], default_mode: 'default', roots: ['/home/joe'] } }]);
    assert.deepEqual(pl.projects.find((p: any) => p.id === 'lattice'), { id: 'lattice', name: 'Lattice', hosts: [{ host: 'pyra', folder: '/home/joe/src/lattice' }, { host: 'fyre', folder: 'E:\\src\\veoj\\lattice' }] });
    assert.deepEqual(pl.projects.find((p: any) => p.id === 'sparks').hosts, [{ host: null, folder: '/home/joe/lattice' }]);
    void a;
  } finally {
    await c.close();
  }
});

// ---- acting -------------------------------------------------------------------------------------

test('launch: through the same code as a person\'s, recorded as the controller\'s; modes default and plan only; open sessions capped', async () => {
  const c = await start({ env: { BRIDGE_CONTROLLER_OPEN_SESSIONS: '2' } });
  try {
    const a = await pyra(c);
    const L = { host: 'pyra', cwd: '/home/joe/src/lattice', project: 'lattice', role: 'dev', prompt: `Write the tests ${SECRET}` };
    const r = await ctl(c, 'POST', '/control/launches', L);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.launch.mode, 'default', 'absent means default');
    const op = a.ops.find((x) => x.op === 'session.launch');
    assert.equal(op.prompt, L.prompt);
    const sid = r.body.launch.session_id;
    await waitUntil(() => c.logs.some((l) => l.includes(`launch: ${r.body.launch.id.slice(0, 8)} linked`)));
    const s = (await get(c, '/api/sessions')).body.sessions.find((x: any) => x.id === sid);
    assert.equal(s.started_by, 'controller');
    assert.equal((await ctl(c, 'GET', '/control/status')).body.sessions.find((x: any) => x.id === sid).started_by, 'controller');
    const launches = (await get(c, '/api/launches')).body.launches;
    assert.equal(launches[0].by, 'controller');
    for (const mode of ['acceptEdits', 'auto', 'bypassPermissions', 'dontAsk', 7]) {
      assert.deepEqual(await ctl(c, 'POST', '/control/launches', { ...L, mode }), { status: 403, body: { error: 'mode_not_allowed' } }, String(mode));
    }
    assert.equal((await ctl(c, 'POST', '/control/launches', { ...L, mode: 'plan' })).status, 201);
    // Two open now: the cap.
    assert.deepEqual(await ctl(c, 'POST', '/control/launches', L), { status: 429, body: { error: 'limit', limit: 'open_sessions', retry_after_s: 60 } });
    assert.equal((await get(c, '/api/controller')).body.used.open_sessions, 2);
    // One ends: room again.
    await event(c, sid, 'SessionEnd', { reason: 'exit' });
    assert.equal((await get(c, '/api/controller')).body.used.open_sessions, 1);
    // The person route's own checks still apply (here: a cwd outside the host's roots, refused by the agent).
    assert.deepEqual(await ctl(c, 'POST', '/control/launches', { ...L, cwd: '/etc' }), { status: 400, body: { error: 'outside_roots' } });
    // A host that does not allow plan.
    const b = await c.agent({ host: 'feng', token: FENG_TOKEN, caps: CAPS, launch: { modes: ['default'], default_mode: 'default', roots: ['/home/joe'] } });
    assert.deepEqual(await ctl(c, 'POST', '/control/launches', { ...L, host: 'feng', mode: 'plan' }), { status: 403, body: { error: 'mode_not_allowed' } });
    void b;
    // The record, with the text, for a person.
    const items = (await get(c, '/api/controller/activity')).body.items;
    const first = items[items.length - 1];
    assert.deepEqual([first.action, first.host, first.outcome, first.text, first.session_id], ['launch', 'pyra', 'ok', L.prompt, sid]);
    assert.ok(items.some((i: any) => i.outcome === 'mode_not_allowed'));
  } finally {
    await c.close();
  }
  for (const l of c.logs) assert.ok(!l.includes(SECRET), l);
});

test('prompt and interrupt: as the person routes; the steer log and the timeline say controller', async () => {
  const c = await start();
  try {
    const a = await pyra(c);
    a.setPane('%7', { state: 'idle' });
    assert.deepEqual(await ctl(c, 'POST', `/control/sessions/${SID}/prompt`, { text: `Run the tests ${SECRET}` }), { status: 200, body: { ok: true, outcome: 'sent' } });
    const op = a.ops[a.ops.length - 1];
    assert.deepEqual([op.op, op.text, op.pane], ['session.prompt', `Run the tests ${SECRET}`, '%7']);
    await event(c, SID, 'UserPromptSubmit', { prompt: `Run the tests ${SECRET}` });
    const tl = (await get(c, '/api/timeline')).body.items;
    assert.deepEqual([tl[0].kind, tl[0].by], ['working', 'controller']);
    // A person's prompt next: no mark.
    await event(c, SID, 'Stop', { last_assistant_message: 'ok' });
    await act(c, 'POST', `/api/sessions/${SID}/prompt`, 'steer', { text: 'And lint.' });
    await event(c, SID, 'UserPromptSubmit', { prompt: 'And lint.' });
    const tl2 = (await get(c, '/api/timeline')).body.items;
    assert.equal(tl2[0].kind, 'working');
    assert.ok(!('by' in tl2[0]));
    assert.deepEqual(await ctl(c, 'POST', `/control/sessions/${SID}/interrupt`, {}), { status: 200, body: { ok: true, outcome: 'interrupted' } });
    const ti = (await get(c, '/api/timeline')).body.items[0];
    assert.deepEqual([ti.kind, ti.to_status, ti.by], ['interrupted', 'interrupted', 'controller']);
    // A person's interrupt: by the person.
    await event(c, SID, 'UserPromptSubmit', { prompt: 'more' });
    a.setPane('%7', { state: 'working' });
    assert.equal((await act(c, 'POST', `/api/sessions/${SID}/interrupt`, 'steer', {})).status, 200);
    const tp = (await get(c, '/api/timeline')).body.items[0];
    assert.deepEqual([tp.kind, tp.by], ['interrupted', 'joe']);
    const log = (await get(c, '/api/steer-log')).body.items;
    assert.deepEqual(log.filter((x: any) => x.username === 'controller').map((x: any) => x.action).sort(), ['interrupt', 'prompt']);
    // Same answers as the person routes for the refusals.
    assert.deepEqual(await ctl(c, 'POST', `/control/sessions/${SID}/prompt`, { text: '/exit' }), { status: 400, body: { error: 'refused_prefix' } });
    assert.deepEqual(await ctl(c, 'POST', `/control/sessions/${SID}/prompt`, { text: 'x'.repeat(8001) }), { status: 400, body: { error: 'bad_text' } });
    assert.equal((await ctl(c, 'POST', '/control/sessions/nope/prompt', { text: 'hello' })).status, 404);
    assert.equal((await ctl(c, 'GET', `/control/sessions/${SID}/prompt`)).status, 405);
    const items = (await get(c, '/api/controller/activity')).body.items;
    const acts = items.map((i: any) => [i.action, i.outcome]);
    assert.deepEqual(acts.slice(0, 4), [['prompt', 'no such session'], ['prompt', 'bad_text'], ['prompt', 'refused_prefix'], ['interrupt', 'ok']]);
    assert.deepEqual([items[3].project, items[3].role, items[3].label, items[3].cwd], ['lattice', '', '', '/home/joe/lattice'], 'the session at the time');
    assert.equal((await get(c, '/api/controller')).body.used.prompts, 2, 'interrupts count with prompts; refusals do not count');
  } finally {
    await c.close();
  }
  for (const l of c.logs) assert.ok(!l.includes(SECRET), l);
});

test('answer: a pending ask only; the asking session reads the controller line first; stored and shown as by controller without it', async () => {
  const c = await start();
  try {
    const q = askBody({ options: [{ label: 'Postgres' }, { label: 'SQLite' }] });
    await ask(c, q);
    const r = await ctl(c, 'POST', `/control/questions/${q.id}/answer`, { text: `SQLite, ${SECRET}`, option: 1 });
    assert.deepEqual(r, { status: 200, body: { ok: true, state: 'waiting' } });
    const got = (await decideCall(c.base, `/hooks/ask/${q.id}`, { token: PYRA_TOKEN, host: 'pyra' })).body;
    assert.deepEqual(got, { state: 'answered', answer: { text: `${CONTROLLER_ANSWER_LINE}\nSQLite, ${SECRET}`, option: 1, by: 'controller' } });
    // The session's card can show it (persons only).
    await event(c, SID, 'SessionStart', {});
    const card = (await get(c, '/api/sessions')).body.sessions.find((x: any) => x.id === SID);
    assert.deepEqual(card.answered_by_controller, { id: q.id, question: 'Which database?', answer: { text: `SQLite, ${SECRET}`, option: 1, option_label: 'SQLite' }, at: card.answered_by_controller.at });
    const hostCard = (await get(c, '/api/sessions', { Authorization: `Bearer ${PYRA_TOKEN}` })).body.sessions.find((x: any) => x.id === SID);
    assert.ok(!('answered_by_controller' in hostCard));
    const act1 = (await get(c, '/api/controller/activity')).body.items[0];
    assert.deepEqual([act1.option, act1.option_label, act1.label, act1.cwd, act1.project, act1.role], [1, 'SQLite', 'lattice/dev', '/home/joe/src/lattice', 'lattice', 'dev']);
    assert.equal(CONTROLLER_ANSWER_LINE, "Answer from the Bridge's controller (Joe's agent), not typed by Joe:");
    const answered = (await get(c, '/api/asks')).body.answered;
    assert.deepEqual([answered[0].id, answered[0].answer.text, answered[0].by, answered[0].answered_by], [q.id, `SQLite, ${SECRET}`, 'controller', 'controller']);
    assert.deepEqual(await ctl(c, 'POST', `/control/questions/${q.id}/answer`, { text: 'again' }), { status: 409, body: { error: 'not_pending' } });
    assert.deepEqual(await ctl(c, 'POST', `/control/questions/${crypto.randomUUID()}/answer`, { text: 'x' }), { status: 404, body: { error: 'not_found' } });
    // The person's answer stays unmarked.
    const q2 = askBody();
    await ask(c, q2);
    await act(c, 'POST', `/api/asks/${q2.id}/answer`, 'answer', { text: 'Postgres' });
    const p2 = (await decideCall(c.base, `/hooks/ask/${q2.id}`, { token: PYRA_TOKEN, host: 'pyra' })).body;
    assert.deepEqual(p2.answer, { text: 'Postgres', option: null, by: 'joe' });
    // Still the controller's answer on the card (the person's does not replace it).
    assert.equal((await get(c, '/api/sessions')).body.sessions.find((x: any) => x.id === SID).answered_by_controller.id, q.id);
    assert.ok(!('by' in (await get(c, '/api/asks')).body.answered.find((x: any) => x.id === q2.id)));
    // A bad answer is the person route's code.
    const q3 = askBody();
    await ask(c, q3);
    assert.deepEqual(await ctl(c, 'POST', `/control/questions/${q3.id}/answer`, { text: 'x', option: 5 }), { status: 400, body: { error: 'bad_answer', reason: 'option is not one of the question\'s options' } });
    const act0 = (await get(c, '/api/controller/activity')).body.items.find((i: any) => i.action === 'answer' && i.outcome === 'ok');
    assert.equal(act0.text, `SQLite, ${SECRET}`);
    c.clock.t += 25 * 3600_000;
    assert.equal((await get(c, '/api/sessions')).body.sessions.find((x: any) => x.id === SID).answered_by_controller, null, 'after 24 h');
  } finally {
    await c.close();
  }
  for (const l of c.logs) assert.ok(!l.includes(SECRET), l);
});

test('limits: sliding one-hour windows from the record, kept across a restart; 429 with the name and when it frees', async () => {
  const dataDir = tmp();
  const clock = { t: Date.now() };
  let c = await start({ dataDir, clock, env: { BRIDGE_CONTROLLER_ANSWERS_PER_HOUR: '2' } });
  try {
    for (let i = 0; i < 2; i++) {
      const q = askBody();
      await ask(c, q);
      assert.equal((await ctl(c, 'POST', `/control/questions/${q.id}/answer`, { text: 'ok' })).status, 200);
      clock.t += 10 * 60_000;
    }
  } finally {
    await c.close();
  }
  c = await start({ dataDir, clock, env: { BRIDGE_CONTROLLER_ANSWERS_PER_HOUR: '2' } });
  try {
    const q = askBody();
    await ask(c, q);
    assert.deepEqual(await ctl(c, 'POST', `/control/questions/${q.id}/answer`, { text: 'ok' }), { status: 429, body: { error: 'limit', limit: 'answers', retry_after_s: 40 * 60 } });
    assert.equal((await get(c, '/api/controller')).body.used.answers, 2);
    clock.t += 40 * 60_000 + 1000;
    assert.equal((await ctl(c, 'POST', `/control/questions/${q.id}/answer`, { text: 'ok' })).status, 200);
    // Launches: no refusal counts, the hub's own or the agent's; a limit refusal names its limit in the activity list.
    assert.equal((await ctl(c, 'POST', '/control/launches', { host: 'pyra', cwd: '/x', mode: 'auto' })).status, 403);
    assert.equal((await ctl(c, 'POST', '/control/launches', { host: 'pyra', cwd: '/home/joe/x' })).status, 409, 'host_offline');
    await c.agent({ caps: CAPS, launch: LAUNCH_HELLO });
    assert.deepEqual(await ctl(c, 'POST', '/control/launches', { host: 'pyra', cwd: '/home/joe/x', project: 'lattice', role: 'Bad Role' }), { status: 400, body: { error: 'bad_role' } });
    assert.deepEqual(await ctl(c, 'POST', '/control/launches', { host: 'pyra', cwd: '/etc' }), { status: 400, body: { error: 'outside_roots' } });
    assert.equal((await get(c, '/api/controller')).body.used.launches, 0);
    assert.equal((await ctl(c, 'POST', '/control/launches', { host: 'pyra', cwd: '/home/joe/x', project: 'lattice', role: 'dev' })).status, 201);
    assert.equal((await get(c, '/api/controller')).body.used.launches, 1);
    const la = (await get(c, '/api/controller/activity')).body.items[0];
    assert.deepEqual([la.project, la.role, la.label, la.cwd], ['lattice', 'dev', 'lattice/dev', '/home/joe/x']);
    const q2 = askBody();
    await ask(c, q2);
    await ctl(c, 'POST', `/control/questions/${q2.id}/answer`, { text: 'ok' });
    const q3 = askBody();
    await ask(c, q3);
    assert.equal((await ctl(c, 'POST', `/control/questions/${q3.id}/answer`, { text: 'ok' })).status, 429);
    const lim = (await get(c, '/api/controller/activity')).body.items[0];
    assert.deepEqual([lim.outcome, lim.limit], ['limit', 'answers']);
  } finally {
    await c.close();
  }
});

test('pause: every act is 423 (reads, hello and chat still work); persisted across a restart; SSE controller events carry no text', async () => {
  const dataDir = tmp();
  let c = await start({ dataDir });
  try {
    await pyra(c);
    let sse: Array<[string, string]> = [];
    await sseCollect(c.base, { Cookie: c.cookie }, 500, () => {
      setTimeout(() => void act(c, 'POST', '/api/controller/pause', 'controller', { paused: true }), 100);
    }).then((x) => (sse = x));
    assert.deepEqual(sse.filter(([n]) => n === 'controller').map(([, d]) => JSON.parse(d)), [{ paused: true }]);
    const q = askBody();
    await ask(c, q);
    assert.deepEqual(await ctl(c, 'POST', '/control/launches', { host: 'pyra', cwd: '/home/joe' }), { status: 423, body: { error: 'paused' } });
    assert.deepEqual(await ctl(c, 'POST', `/control/sessions/${SID}/prompt`, { text: 'hello' }), { status: 423, body: { error: 'paused' } });
    assert.deepEqual(await ctl(c, 'POST', `/control/sessions/${SID}/interrupt`, {}), { status: 423, body: { error: 'paused' } });
    assert.deepEqual(await ctl(c, 'POST', `/control/questions/${q.id}/answer`, { text: 'x' }), { status: 423, body: { error: 'paused' } });
    assert.equal((await ctl(c, 'GET', '/control/status')).body.paused, true);
    assert.equal((await ctl(c, 'GET', `/control/sessions/${SID}`)).status, 200);
    assert.equal((await hello(c)).body.paused, true);
    assert.equal((await get(c, '/api/controller')).body.used.prompts, 0, 'refused acts do not count');
    assert.deepEqual(await act(c, 'POST', '/api/controller/pause', 'controller', { paused: 'yes' }), { status: 400, body: { error: 'bad_request' } });
  } finally {
    await c.close();
  }
  c = await start({ dataDir });
  try {
    assert.equal((await get(c, '/api/controller')).body.paused, true);
    assert.deepEqual(await act(c, 'POST', '/api/controller/pause', 'controller', { paused: false }), { status: 200, body: { ok: true, paused: false } });
    const acts = (await get(c, '/api/controller/activity')).body.items;
    assert.deepEqual(acts.slice(0, 1).map((i: any) => [i.action, i.by]), [['resume', 'joe']]);
    assert.ok(acts.some((i: any) => i.action === 'pause' && i.by === 'joe'));
    assert.equal(acts.filter((i: any) => i.outcome === 'paused').length, 4);
    // Paging: before=<id>.
    const page = (await get(c, `/api/controller/activity?before=${acts[1].id}`)).body.items;
    assert.equal(page[0].id, acts[2].id);
    assert.equal((await get(c, '/api/controller/activity?before=x')).status, 400);
  } finally {
    await c.close();
  }
});

// ---- chat -----------------------------------------------------------------------------------------

test('chat: refused without a marked session, an unsteerable one or while busy; typed with the prefix; paired by its prompt; the next Stop is the reply', async () => {
  const c = await start();
  try {
    assert.deepEqual(await act(c, 'POST', '/api/controller/chat', 'chat', { text: 'hi' }), { status: 409, body: { error: 'no_session' } });
    await hello(c);
    assert.deepEqual(await act(c, 'POST', '/api/controller/chat', 'chat', { text: 'hi' }), { status: 409, body: { error: 'not_steerable' } });
    const f = await feng(c);
    await act(c, 'POST', '/api/controller/pause', 'controller', { paused: true });
    assert.equal(CHAT_MAX, 7974);
    for (const bad of [{ text: '' }, { text: '   ' }, { text: 'x'.repeat(CHAT_MAX + 1) }, { text: 'esc\u001b' }, { other: 1 }, { text: 3 }]) {
      assert.equal((await act(c, 'POST', '/api/controller/chat', 'chat', bad)).status, 400, JSON.stringify(bad));
    }
    const text = `What needs me? ${SECRET}`;
    let sse: Array<[string, string]> = [];
    let r: { status: number; body: any } = { status: 0, body: null };
    await sseCollect(c.base, { Cookie: c.cookie }, 400, () => {
      setTimeout(() => void act(c, 'POST', '/api/controller/chat', 'chat', { text }).then((x) => (r = x)), 100);
    }).then((x) => (sse = x));
    assert.equal(r.status, 201, 'works while paused');
    const m = r.body.message;
    assert.deepEqual(Object.keys(m), ['id', 'from', 'text', 'at', 'state']);
    assert.deepEqual([m.from, m.text, m.state], ['joe', text, 'sent']);
    assert.deepEqual(sse.filter(([n]) => n === 'chat').map(([, d]) => JSON.parse(d)), [{ id: m.id }]);
    for (const [, d] of sse) assert.ok(!d.includes(SECRET), 'no text in an event');
    await waitUntil(() => f.ops.some((o) => o.op === 'session.prompt'));
    const op = f.ops.find((o) => o.op === 'session.prompt');
    assert.deepEqual([op.text, op.pane], [CHAT_PREFIX + text, '%3']);
    assert.deepEqual(await act(c, 'POST', '/api/controller/chat', 'chat', { text: 'another' }), { status: 409, body: { error: 'busy' } });
    // Another prompt arrives first: not his.
    await event(c, CSID, 'UserPromptSubmit', { prompt: 'something typed by voice' }, 'feng');
    await event(c, CSID, 'Stop', { last_assistant_message: 'voice reply' }, 'feng');
    let list = (await get(c, '/api/controller/chat')).body.messages;
    assert.deepEqual(list.map((x: any) => [x.from, x.state]), [['joe', 'sent']]);
    // His prompt; a sub-agent's stop is not the reply; the session's Stop is.
    await event(c, CSID, 'UserPromptSubmit', { prompt: `${CHAP(text)}` }, 'feng');
    assert.equal((await get(c, '/api/controller/chat')).body.messages[0].state, 'delivered');
    await event(c, CSID, 'SubagentStop', { last_assistant_message: 'sub-agent words' }, 'feng');
    assert.equal((await get(c, '/api/controller/chat')).body.messages[0].state, 'delivered');
    const reply = `Two things need you. ${SECRET}-reply`;
    await event(c, CSID, 'Stop', { last_assistant_message: reply }, 'feng');
    list = (await get(c, '/api/controller/chat')).body.messages;
    assert.deepEqual(list.map((x: any) => [x.from, x.state ?? null, x.text]), [['controller', null, reply], ['joe', 'answered', text]]);
    assert.equal(list[0].reply_to, m.id);
    assert.deepEqual(Object.keys(list[0]), ['id', 'from', 'text', 'at', 'reply_to']);
    // A later Stop is not paired.
    await event(c, CSID, 'Stop', { last_assistant_message: 'later' }, 'feng');
    assert.equal((await get(c, '/api/controller/chat')).body.messages.length, 2);
    // Free again; paging.
    f.setPane('%3', { state: 'idle' });
    const r2 = await act(c, 'POST', '/api/controller/chat', 'chat', { text: 'next one' });
    assert.equal(r2.status, 201);
    const page = (await get(c, `/api/controller/chat?before=${r2.body.message.id}`)).body.messages;
    assert.equal(page.length, 2);
    assert.equal((await get(c, '/api/controller/chat?before=nope')).status, 400);
    // The record: chat in and out without text; not counted.
    const acts = (await get(c, '/api/controller/activity')).body.items;
    assert.ok(!acts.some((i: any) => i.action === 'chat_in' || i.action === 'chat_out'), 'chat has its own list');
    const rows = (c.app as any).control.d.store.allControlLog();
    assert.ok(rows.some((i: any) => i.action === 'chat_in' && i.text === null && i.by === 'joe'));
    assert.ok(rows.some((i: any) => i.action === 'chat_out' && i.text === null));
    assert.equal((await get(c, '/api/controller')).body.used.prompts, 0, 'chat is Joe, not the controller');
  } finally {
    await c.close();
  }
  for (const l of c.logs) assert.ok(!l.includes(SECRET) && !l.includes('voice reply') && !l.includes('something typed'), l);
});

function CHAP(text: string): string {
  return CHAT_PREFIX + text;
}

test('chat: the agent\'s refusal fails the message with its code; the reply is cut to 32 KiB on a character boundary', async () => {
  const c = await start();
  try {
    const f = await feng(c);
    f.setPane('%3', { state: 'permission' });
    const r = await act(c, 'POST', '/api/controller/chat', 'chat', { text: 'hello' });
    assert.equal(r.status, 201);
    await waitUntil(() => c.logs.some((l) => l.includes('failed (dialog_open)')));
    assert.deepEqual([(await get(c, '/api/controller/chat')).body.messages[0].state, (await get(c, '/api/controller/chat')).body.messages[0].code], ['failed', 'dialog_open']);
    f.setPane('%3', { state: 'idle' });
    await act(c, 'POST', '/api/controller/chat', 'chat', { text: 'again' });
    await event(c, CSID, 'UserPromptSubmit', { prompt: CHAP('again') + '\r\n' }, 'feng');
    const long = 'é'.repeat(20 * 1024);
    await event(c, CSID, 'Stop', { last_assistant_message: long }, 'feng');
    const got = (await get(c, '/api/controller/chat')).body.messages[0].text;
    assert.equal(Buffer.byteLength(got, 'utf8'), 32 * 1024);
    assert.equal(got, 'é'.repeat(16 * 1024));
    assert.equal(cutUtf8('a€b', 3), 'a', 'never half a character');
    assert.equal(cutUtf8('abc', 3), 'abc');
  } finally {
    await c.close();
  }
});

test('chat timers: 30 s to land (failed, not_delivered), 30 minutes for the reply (unanswered, free again, a late reply still stored); across a restart', async () => {
  const dataDir = tmp();
  const clock = { t: Date.now() };
  let c = await start({ dataDir, clock });
  let first = '';
  try {
    await feng(c);
    first = (await act(c, 'POST', '/api/controller/chat', 'chat', { text: 'one' })).body.message.id;
    clock.t += 29_000;
    c.app.control!.sweep();
    assert.equal((await get(c, '/api/controller/chat')).body.messages[0].state, 'sent');
    clock.t += 2_000;
    c.app.control!.sweep();
    const m = (await get(c, '/api/controller/chat')).body.messages[0];
    assert.deepEqual([m.state, m.code], ['failed', 'not_delivered']);
    // A second message lands; the hub stops before its reply.
    await act(c, 'POST', '/api/controller/chat', 'chat', { text: 'two' });
    await event(c, CSID, 'UserPromptSubmit', { prompt: CHAP('two') }, 'feng');
    assert.equal((await get(c, '/api/controller/chat')).body.messages[0].state, 'delivered');
  } finally {
    await c.close();
  }
  clock.t += 31 * 60_000;
  c = await start({ dataDir, clock });
  try {
    await waitUntil(() => c.logs.some((l) => l.endsWith(' unanswered')));
    const list = (await get(c, '/api/controller/chat')).body.messages;
    assert.deepEqual(list.map((x: any) => x.state), ['unanswered', 'failed']);
    assert.equal(list[1].id, first);
    // A late reply is still stored, and answers it.
    await event(c, CSID, 'Stop', { last_assistant_message: 'late' }, 'feng');
    const after = (await get(c, '/api/controller/chat')).body.messages;
    assert.deepEqual(after.slice(0, 2).map((x: any) => [x.from, x.state ?? null]), [['controller', null], ['joe', 'answered']]);
  } finally {
    await c.close();
  }
  // Real timers too (short ones).
  const d = await start({ app: { now: Date.now, controlTimings: { deliverMs: 150 } } });
  try {
    await feng(d);
    await act(d, 'POST', '/api/controller/chat', 'chat', { text: 'quick' });
    await waitUntil(() => d.logs.some((l) => l.includes('failed (not_delivered)')), 3000);
  } finally {
    await d.close();
  }
});

test('the record is pruned at 30 days with the other pruning; the hub\'s log lines carry lengths, never text', async () => {
  const dataDir = tmp();
  const clock = { t: Date.now() };
  let c = await start({ dataDir, clock });
  try {
    await pyra(c);
    await ctl(c, 'POST', `/control/sessions/${SID}/prompt`, { text: `Note ${SECRET}` });
    assert.ok(c.logs.some((l) => /^control: prompt pyra session 0123abcd -> ok \(\d+ characters\)$/.test(l)));
  } finally {
    await c.close();
  }
  clock.t += 31 * 86400_000;
  c = await start({ dataDir, clock });
  try {
    assert.deepEqual((await get(c, '/api/controller/activity')).body.items, []);
  } finally {
    await c.close();
  }
  for (const l of c.logs) assert.ok(!l.includes(SECRET), l);
});

test('chat pairing: a long message that Claude Code wraps as pasted content is delivered and answered (fyre, 19 December 2026)', async () => {
  // What the live session reported for a 2,014 character, 36 line chat message: the prefix and the text
  // inside a wrapper, with blank lines round it. "Ends with his text" called that not delivered.
  const text = ['speak-up.js `writeRequest`: on Windows a rename over a file backtalk', '  has open fails; the sentence is lost.', '', '## After the fixes', '5. Within a minute backtalk says "<Project> on pyra has a question'].join('\n');
  const wrapped = `\n\n<pasted_content id="f011">\n${CHAT_PREFIX}${text}\n</pasted_content id="f011">\n`;
  assert.equal(promptCarries(wrapped, text), true);
  assert.equal(promptCarries(`${CHAT_PREFIX}${text}`, text), true, 'a short message, typed as it is');
  assert.equal(promptCarries(`${CHAT_PREFIX}${text.replace(/\n/g, '\r\n')}  \r\n`, text), true, 'line ends and trailing space do not matter');
  assert.equal(promptCarries(text, text), false, 'the same words typed in the Chat tab, without the prefix, are not his Bridge message');
  assert.equal(promptCarries(wrapped.replace('backtalk says', 'backtalk said'), text), false, 'another text');
  assert.equal(promptCarries(`${CHAT_PREFIX}${text.slice(0, 40)}`, text), false, 'only its start');

  const c = await start();
  try {
    await feng(c);
    const r = await act(c, 'POST', '/api/controller/chat', 'chat', { text });
    assert.equal(r.status, 201);
    await event(c, CSID, 'UserPromptSubmit', { prompt: wrapped }, 'feng');
    assert.equal((await get(c, '/api/controller/chat')).body.messages[0].state, 'delivered');
    await event(c, CSID, 'Stop', { last_assistant_message: 'Read it.' }, 'feng');
    const msgs = (await get(c, '/api/controller/chat')).body.messages;
    assert.deepEqual([msgs[0].from, msgs[0].text, msgs[1].state], ['controller', 'Read it.', 'answered']);
  } finally {
    await c.close();
  }
});
