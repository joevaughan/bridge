// Increment 2.3, the hub (docs/PHASE2.md sections 14 to 16): launching and
// steering sessions through the host agent. The fake agent (src/fake-agent.ts)
// refuses as the real agent does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { startLive, LiveCtx, httpReq, waitUntil, post, E, LIVE_PUBLIC, PYRA_TOKEN, FENG_TOKEN, REGISTRY_YAML, tmp, FakeAgent } from './testkit';
import { checkText, isAbsolute, paneOf } from './steer';
import { FAKE_SOCKET } from './fake-agent';
import type { AppOptions } from './app';

const SID = '0123abcd-0000-4000-8000-00000000c001';
const SID2 = '0123abcd-0000-4000-8000-00000000c002';
const CAPS = ['inventory', 'transcripts', 'terminals', 'keys', 'launch', 'steer'];
const ROOTS = ['/home/joe'];

async function start(o: { signin?: boolean; app?: Partial<AppOptions> } = {}): Promise<LiveCtx> {
  const dir = tmp();
  const reg = path.join(dir, 'registry.yaml');
  fs.writeFileSync(reg, REGISTRY_YAML);
  return startLive({ signin: o.signin, app: { registry: { file: reg }, ...(o.app ?? {}) } });
}

function agent(c: LiveCtx, extra: Parameters<LiveCtx['agent']>[0] = {}) {
  return c.agent({ caps: CAPS, launch: { modes: ['default', 'acceptEdits', 'plan', 'auto'], default_mode: 'acceptEdits', roots: ROOTS }, hookEvents: true, ...extra });
}

/** A reporting-hook event, with the pane fields of section 15 unless `pane` is null. */
function event(c: LiveCtx, sid: string, name: string, extra: Record<string, unknown> = {}, pane: string | null = '%7', host = 'pyra') {
  return post(c.base, E(sid, name, { ...(pane ? { tmux_pane: pane, tmux_socket: FAKE_SOCKET } : {}), ...extra }), {
    Authorization: `Bearer ${host === 'feng' ? FENG_TOKEN : PYRA_TOKEN}`,
    'X-Bridge-Host': host,
  });
}

function act(c: LiveCtx, p: string, action: string, body: unknown = {}, headers: Record<string, string> = {}) {
  return httpReq(c.base, p, {
    method: 'POST',
    headers: { Cookie: c.cookie, 'X-Bridge-Action': action, Origin: LIVE_PUBLIC, 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function call(c: LiveCtx, p: string, action: string, body: unknown = {}, headers: Record<string, string> = {}) {
  const r = await act(c, p, action, body, headers);
  return { status: r.status, body: r.body ? JSON.parse(r.body) : null };
}

async function get(c: LiveCtx, p: string, headers: Record<string, string> = { Cookie: c.cookie }) {
  const r = await httpReq(c.base, p, { headers });
  return { status: r.status, raw: r.body, body: r.body ? JSON.parse(r.body) : null };
}

const HOST = { Authorization: `Bearer ${PYRA_TOKEN}` };

async function sessionAs(c: LiveCtx, headers: Record<string, string>, sid = SID) {
  return (await get(c, '/api/sessions', headers)).body.sessions.find((x: any) => x.id === sid);
}

const LAUNCH = { host: 'pyra', cwd: '/home/joe/src/lattice', mode: 'acceptEdits', project: 'lattice', role: 'dev', prompt: 'Read the README and summarise it.' };

// ---- pure rules ----------------------------------------------------------------------------

test('text rules: 2..8000 after trimming, no control characters or ESC, no leading ! or / after whitespace, zero-width or BOM', () => {
  assert.deepEqual(checkText('hi'), { ok: true, text: 'hi' });
  assert.deepEqual(checkText('one\r\ntwo\rthree'), { ok: true, text: 'one\ntwo\nthree' });
  assert.equal(checkText('x'.repeat(8000)).ok, true);
  for (const bad of ['x'.repeat(8001), 'a', '   a   ', '', 'tab\there', 'esc\u001b[2J', 'nul\u0000', 'bell\u0007', 'c1\u0085', 3, null]) {
    assert.deepEqual(checkText(bad), { ok: false, code: 'bad_text' }, JSON.stringify(bad));
  }
  for (const bad of ['!rm -rf /', '/exit', '  /exit', '\n!ls', '\u200b!ls', '\ufeff/help', '\u2060\u200d /clear']) {
    assert.deepEqual(checkText(bad), { ok: false, code: 'refused_prefix' }, JSON.stringify(bad));
  }
  assert.equal(checkText('run ! later / ok').ok, true);
  assert.equal(isAbsolute('/home/joe', 'linux'), true);
  assert.equal(isAbsolute('home/joe', 'linux'), false);
  assert.equal(isAbsolute('C:\\src', 'linux'), false);
  assert.equal(isAbsolute('C:\\src', 'win32'), true);
  assert.equal(isAbsolute('/src', 'win32'), false);
  assert.equal(isAbsolute('/a\nb', 'linux'), false);
  assert.equal(isAbsolute('/' + 'x'.repeat(4096), 'linux'), false);
  assert.deepEqual(paneOf({ tmux_pane: '%12', tmux_socket: '/tmp/tmux-1000/default' }), { pane: '%12', socket: '/tmp/tmux-1000/default' });
  assert.deepEqual(paneOf({ tmux_pane: '%12', tmux_socket: 'relative' }), { pane: '%12', socket: null });
  for (const p of ['12', '%', '%1a', '%1;ls', '$1', '=demo', 7]) assert.equal(paneOf({ tmux_pane: p }), null, String(p));
  assert.equal(paneOf({ tmux_pane: '%1', tmux_socket: '/' + 'x'.repeat(255) })!.socket, null);
});

// ---- nothing changes without the caps ----------------------------------------------------------

test('without the launch/steer caps nothing changes: no can/launch on hosts, no steer on sessions, even with pane fields', async () => {
  const c = await start();
  try {
    await event(c, SID, 'SessionStart');
    await c.agent(); // the 1.3 caps only
    const h = (await get(c, '/api/hosts')).body.hosts[0];
    assert.ok(!('can' in h) && !('launch' in h));
    const s = await sessionAs(c, { Cookie: c.cookie });
    assert.ok(!('steer' in s));
    assert.ok(!(await get(c, '/api/sessions')).raw.includes('tmux_pane'));
    // Routes answer, but refuse.
    assert.deepEqual(await call(c, `/api/sessions/${SID}/interrupt`, 'steer'), { status: 403, body: { error: 'not_allowed' } });
    assert.deepEqual(await call(c, '/api/launches', 'launch', LAUNCH), { status: 403, body: { error: 'not_allowed' } });
  } finally {
    await c.close();
  }
});

test('hosts gain can and launch, sessions gain steer: for a person only, and only while the hub holds the pane', async () => {
  const c = await start();
  try {
    await event(c, SID, 'SessionStart');
    await event(c, SID2, 'SessionStart', {}, null);
    await agent(c);
    const ph = (await get(c, '/api/hosts')).body.hosts[0];
    assert.deepEqual(ph.can, { launch: true, steer: true });
    assert.deepEqual(ph.launch, { modes: ['default', 'acceptEdits', 'plan', 'auto'], default_mode: 'acceptEdits', roots: ROOTS });
    const hh = (await get(c, '/api/hosts', HOST)).body.hosts[0];
    assert.ok(!('can' in hh) && !('launch' in hh), 'not for a host token');
    assert.equal((await sessionAs(c, { Cookie: c.cookie })).steer, true);
    assert.ok(!('steer' in (await sessionAs(c, { Cookie: c.cookie }, SID2))), 'no pane, no steer');
    assert.ok(!('steer' in (await sessionAs(c, HOST))));
    // An invalid pane is not stored; a valid later one replaces; SessionEnd clears.
    await event(c, SID2, 'Notification', { notification_type: 'idle_prompt' }, '%9;kill');
    assert.ok(!('steer' in (await sessionAs(c, { Cookie: c.cookie }, SID2))));
    await event(c, SID, 'SessionEnd');
    assert.ok(!('steer' in (await sessionAs(c, { Cookie: c.cookie }))));
    // Steer only: can.launch false, no launch block.
    const c2 = await start();
    try {
      await event(c2, SID, 'SessionStart');
      await c2.agent({ caps: ['inventory', 'steer'] });
      const h2 = (await get(c2, '/api/hosts')).body.hosts[0];
      assert.deepEqual(h2.can, { launch: false, steer: true });
      assert.ok(!('launch' in h2));
    } finally {
      await c2.close();
    }
  } finally {
    await c.close();
  }
});

// ---- who may call ---------------------------------------------------------------------------

test('every route: person session, the right X-Bridge-Action, Origin = PUBLIC_URL, sign-in mode; host tokens 403', async () => {
  const c = await start();
  try {
    await event(c, SID, 'SessionStart');
    const a = await agent(c);
    const posts: Array<[string, string, unknown]> = [
      ['/api/launches', 'launch', LAUNCH],
      ['/api/launches/00000000-0000-4000-8000-000000000000/trust', 'trust', { trust: true }],
      [`/api/sessions/${SID}/prompt`, 'steer', { text: 'hello there' }],
      [`/api/sessions/${SID}/interrupt`, 'steer', {}],
      [`/api/sessions/${SID}/end`, 'steer', {}],
      [`/api/sessions/${SID}/mode`, 'steer', { mode: 'plan' }],
    ];
    for (const [p, action, body] of posts) {
      assert.equal((await call(c, p, action, body, { Cookie: '' })).status, 401, p);
      assert.equal((await call(c, p, action, body, { Cookie: '', Authorization: `Bearer ${PYRA_TOKEN}` })).status, 403, `${p} host token`);
      assert.equal((await call(c, p, 'decide', body)).status, 403, `${p} wrong action`);
      assert.equal((await call(c, p, action, body, { 'X-Bridge-Action': '' })).status, 403, `${p} no action`);
      assert.equal((await call(c, p, action, body, { Origin: '' })).status, 403, `${p} no Origin`);
      assert.equal((await call(c, p, action, body, { Origin: 'http://evil.example' })).status, 403, `${p} bad Origin`);
    }
    for (const p of ['/api/launches', '/api/steer-log', '/api/hosts/pyra/folders', '/api/hosts/pyra/dirs?path=/home/joe']) {
      assert.equal((await get(c, p, HOST)).status, 403, p);
      assert.equal((await get(c, p, {})).status, 401, p);
    }
    assert.equal(a.ops.length, 0, 'nothing reached the agent');
  } finally {
    await c.close();
  }
  const off = await start({ signin: false });
  try {
    for (const p of ['/api/launches', `/api/sessions/${SID}/prompt`, '/api/launches/x/trust']) {
      const r = await httpReq(off.base, p, { method: 'POST', headers: { 'X-Bridge-Action': 'launch', Origin: LIVE_PUBLIC }, body: '{}' });
      assert.equal(r.status, 403, p);
    }
    for (const p of ['/api/launches', '/api/hosts/pyra/folders', '/api/steer-log']) assert.equal((await httpReq(off.base, p)).status, 403, p);
  } finally {
    await off.close();
  }
});

// ---- launches ---------------------------------------------------------------------------------

test('launch: checked, relayed with the hub\'s launch id, followed to running; SSE launch events; linked by the first hook event', async () => {
  const c = await start();
  try {
    const a = await agent(c);
    const events: any[] = [];
    const ac = new AbortController();
    const sse = fetch(c.base + '/api/events', { headers: { Cookie: c.cookie }, signal: ac.signal }).then(async (res) => {
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          for (const m of buf.matchAll(/event: launch\ndata: (.*)\n\n/g)) events.push(JSON.parse(m[1]));
          buf = buf.slice(buf.lastIndexOf('\n\n') + 2);
        }
      } catch {
        /* aborted */
      }
    });
    const r = await call(c, '/api/launches', 'launch', LAUNCH);
    assert.equal(r.status, 201);
    const l = r.body.launch;
    assert.deepEqual(Object.keys(l), ['id', 'host', 'cwd', 'mode', 'label', 'state', 'session_id']);
    assert.match(l.id, /^[0-9a-f-]{36}$/);
    assert.deepEqual([l.host, l.cwd, l.mode, l.label, l.state], ['pyra', '/home/joe/src/lattice', 'acceptEdits', 'lattice/dev', 'starting']);
    const op = a.ops.find((x) => x.op === 'session.launch');
    assert.deepEqual({ ...op, id: undefined, t: undefined }, { ...op, id: undefined, t: undefined, launch: l.id, cwd: LAUNCH.cwd, mode: 'acceptEdits', label: 'lattice/dev', prompt: LAUNCH.prompt });
    assert.equal(l.session_id, a.launches.get(l.id)!.session_id);
    // The fake agent says running and posts the session's first hook event (with its pane).
    await waitUntil(() => events.some((e) => e.id === l.id && e.state === 'running'), 3000);
    await waitUntil(() => c.logs.some((x) => x.includes(`launch: ${l.id.slice(0, 8)} linked`)), 3000);
    const list = (await get(c, '/api/launches')).body.launches;
    // fyre addition: `folder` once the hub has checked the session's folder at its first hook event.
    assert.deepEqual(Object.keys(list[0]), ['id', 'host', 'cwd', 'mode', 'label', 'project', 'session_id', 'tmux', 'state', 'code', 'by', 'at', 'updated_at', 'prompt_length', 'linked', 'folder']);
    assert.deepEqual([list[0].state, list[0].by, list[0].project, list[0].linked, list[0].prompt_length, list[0].tmux], ['running', 'joe', 'lattice', true, LAUNCH.prompt.length, `bridge-${l.id.slice(0, 8)}`]);
    const s = await sessionAs(c, { Cookie: c.cookie }, l.session_id);
    assert.equal(s.label, 'lattice/dev');
    assert.equal(s.steer, true);
    assert.deepEqual(events[0], { id: l.id, host: 'pyra', state: 'starting', cwd: LAUNCH.cwd });
    ac.abort();
    await sse;
  } finally {
    await c.close();
  }
});

test('launch refusals: the hub\'s own checks (400) before anything is relayed; the agent\'s codes passed through', async () => {
  const c = await start();
  try {
    const a = await agent(c, { launch: { modes: ['default', 'plan'], default_mode: 'default', roots: ROOTS } });
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ ...LAUNCH, mode: 'plan', cwd: 'src/lattice' }, 400, 'bad_cwd'],
      [{ ...LAUNCH, mode: 'plan', cwd: '/home/joe/\u001b' }, 400, 'bad_cwd'],
      [{ ...LAUNCH, mode: 'acceptEdits' }, 400, 'bad_mode'],
      [{ ...LAUNCH, mode: 'bypassPermissions' }, 400, 'bad_mode'],
      [{ ...LAUNCH, mode: 'plan', project: 'nope' }, 400, 'bad_project'],
      [{ ...LAUNCH, mode: 'plan', role: 'Dev' }, 400, 'bad_role'],
      [{ ...LAUNCH, mode: 'plan', project: null, role: 'dev' }, 400, 'bad_role'],
      [{ ...LAUNCH, mode: 'plan', prompt: '!rm -rf ~' }, 400, 'refused_prefix'],
      [{ ...LAUNCH, mode: 'plan', prompt: ' \u200b/exit' }, 400, 'refused_prefix'],
      [{ ...LAUNCH, mode: 'plan', prompt: 'x'.repeat(8001) }, 400, 'bad_text'],
      [{ ...LAUNCH, mode: 'plan', prompt: 'a\u001b[Ab' }, 400, 'bad_text'],
      [{ ...LAUNCH, mode: 'plan', pane: '%1' }, 400, 'bad_request'],
      [{ ...LAUNCH, host: 'feng', mode: 'plan' }, 409, 'host_offline'],
    ];
    for (const [b, code, err] of cases) {
      const r = await call(c, '/api/launches', 'launch', b);
      assert.deepEqual([r.status, r.body.error], [code, err], JSON.stringify(b).slice(0, 90));
    }
    assert.equal(a.ops.length, 0, 'none relayed');
    // The agent's own refusal, passed through.
    const r = await call(c, '/api/launches', 'launch', { ...LAUNCH, mode: 'plan', cwd: '/etc', project: null, role: null });
    assert.deepEqual(r, { status: 400, body: { error: 'outside_roots' } });
    assert.equal((await get(c, '/api/launches')).body.launches[0].state, 'failed');
    // No project: empty label; no prompt.
    const ok = await call(c, '/api/launches', 'launch', { host: 'pyra', cwd: '/home/joe/x', mode: 'default' });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.launch.label, '');
  } finally {
    await c.close();
  }
});

test('launch needing trust: trust only while waiting (409 otherwise), yes -> running, no -> declined; failed with its code', async () => {
  const c = await start();
  try {
    const a = await agent(c, { launchBehavior: 'trust' });
    const r1 = (await call(c, '/api/launches', 'launch', LAUNCH)).body.launch;
    await waitUntil(() => c.logs.some((x) => x.includes(`${r1.id.slice(0, 8)} pyra -> needs_trust`)));
    assert.equal((await call(c, `/api/launches/${r1.id}/trust`, 'trust', { trust: 'yes' })).status, 400);
    assert.equal((await call(c, `/api/launches/${r1.id}/trust`, 'trust', { trust: true, extra: 1 })).status, 400);
    assert.deepEqual(await call(c, `/api/launches/${r1.id}/trust`, 'trust', { trust: true }), { status: 200, body: { ok: true } });
    await waitUntil(() => c.logs.some((x) => x.includes(`${r1.id.slice(0, 8)} pyra -> running`)));
    assert.deepEqual(await call(c, `/api/launches/${r1.id}/trust`, 'trust', { trust: true }), { status: 409, body: { error: 'not_waiting', state: 'running' } });
    const r2 = (await call(c, '/api/launches', 'launch', LAUNCH)).body.launch;
    await waitUntil(() => c.logs.some((x) => x.includes(`${r2.id.slice(0, 8)} pyra -> needs_trust`)));
    await call(c, `/api/launches/${r2.id}/trust`, 'trust', { trust: false });
    await waitUntil(() => c.logs.some((x) => x.includes(`${r2.id.slice(0, 8)} pyra -> declined`)));
    // After declined, further frames are ignored.
    a.launchFrame(r2.id, 'running');
    await new Promise((r) => setTimeout(r, 100));
    const list = (await get(c, '/api/launches')).body.launches;
    assert.equal(list.find((x: any) => x.id === r2.id).state, 'declined');
    assert.equal(list.find((x: any) => x.id === r1.id).state, 'running');
    assert.equal((await call(c, '/api/launches/00000000-0000-4000-8000-000000000000/trust', 'trust', { trust: true })).status, 404);
  } finally {
    await c.close();
  }
  const c2 = await start();
  try {
    await agent(c2, { launchBehavior: 'fail', launchFailCode: 'claude_not_found' });
    const l = (await call(c2, '/api/launches', 'launch', LAUNCH)).body.launch;
    await waitUntil(() => c2.logs.some((x) => x.includes(`${l.id.slice(0, 8)} pyra -> failed (claude_not_found)`)));
    const row = (await get(c2, '/api/launches')).body.launches[0];
    assert.deepEqual([row.state, row.code], ['failed', 'claude_not_found']);
  } finally {
    await c2.close();
  }
});

test('launch frames from another host or for unknown ids are ignored; a host gone mid-launch makes it unknown after unknownMs', async () => {
  const c = await start({ app: { steerTimings: { unknownMs: 300 } } });
  try {
    const a = await agent(c, { launchBehavior: 'trust' });
    const feng = await c.agent({ host: 'feng', token: FENG_TOKEN, caps: CAPS, hookEvents: true });
    const l = (await call(c, '/api/launches', 'launch', LAUNCH)).body.launch;
    await waitUntil(() => c.logs.some((x) => x.includes('-> needs_trust')));
    feng.launchFrame(l.id, 'running');
    a.launchFrame('00000000-0000-4000-8000-000000000000', 'running');
    a.launchFrame('not-a-uuid', 'failed');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await get(c, '/api/launches')).body.launches[0].state, 'needs_trust');
    // The host comes back within unknownMs: unchanged.
    a.ws.terminate();
    await new Promise((r) => setTimeout(r, 100));
    const back = await agent(c, { launchBehavior: 'trust' });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal((await get(c, '/api/launches')).body.launches[0].state, 'needs_trust');
    // Gone for longer: unknown.
    back.ws.terminate();
    await waitUntil(() => c.logs.some((x) => x.includes(`${l.id.slice(0, 8)} pyra unknown (host gone)`)), 3000);
    assert.equal((await get(c, '/api/launches')).body.launches[0].state, 'unknown');
    assert.deepEqual(await call(c, `/api/launches/${l.id}/trust`, 'trust', { trust: true }), { status: 409, body: { error: 'not_waiting', state: 'unknown' } });
  } finally {
    await c.close();
  }
});

// ---- steering ----------------------------------------------------------------------------------

async function steerable(c: LiveCtx, extra: Parameters<LiveCtx['agent']>[0] = {}): Promise<FakeAgent> {
  await event(c, SID, 'SessionStart', {}, '%7');
  const a = await agent(c, extra);
  a.setPane('%7', { state: 'idle', mode: 'default', input: '' });
  return a;
}

test('prompt: sent when idle, queued when working; refused with a dialog, unknown, unsent text (clear sends); the hub\'s pane and socket only', async () => {
  const c = await start();
  try {
    const a = await steerable(c);
    const p = `/api/sessions/${SID}/prompt`;
    assert.deepEqual(await call(c, p, 'steer', { text: 'Run the tests.' }), { status: 200, body: { ok: true, outcome: 'sent' } });
    const op = a.ops[a.ops.length - 1];
    assert.deepEqual([op.op, op.pane, op.socket, op.text, op.clear], ['session.prompt', '%7', FAKE_SOCKET, 'Run the tests.', false]);
    assert.equal(op.session_id, SID, '4.1: the session meant is named, for a host that types into its own terminal');
    assert.deepEqual(await call(c, p, 'steer', { text: 'And then the lint.' }), { status: 200, body: { ok: true, outcome: 'queued' } });
    a.setPane('%7', { state: 'permission', mode: null });
    assert.deepEqual(await call(c, p, 'steer', { text: 'hello' }), { status: 409, body: { error: 'dialog_open', state: 'permission' } });
    a.setPane('%7', { state: 'unknown' });
    assert.deepEqual(await call(c, p, 'steer', { text: 'hello' }), { status: 409, body: { error: 'unknown_state' } });
    a.setPane('%7', { state: 'idle', mode: 'default', input: 'half-typed' });
    assert.deepEqual(await call(c, p, 'steer', { text: 'hello' }), { status: 409, body: { error: 'input_not_empty' } });
    assert.deepEqual(await call(c, p, 'steer', { text: 'hello', clear: true }), { status: 200, body: { ok: true, outcome: 'sent' } });
    const n = a.ops.length;
    for (const [b, err] of [
      [{ text: '/exit' }, 'refused_prefix'],
      [{ text: '\u200b !ls' }, 'refused_prefix'],
      [{ text: 'x' }, 'bad_text'],
      [{ text: 'a\u001bb' }, 'bad_text'],
      [{ text: 'fine', pane: '%1' }, 'bad_request'],
      [{ text: 'fine', socket: '/tmp/other' }, 'bad_request'],
      [{ text: 'fine', clear: 'yes' }, 'bad_request'],
    ] as Array<[unknown, string]>) {
      assert.deepEqual(await call(c, p, 'steer', b), { status: 400, body: { error: err } }, JSON.stringify(b));
    }
    assert.equal(a.ops.length, n, 'none relayed');
    assert.equal((await call(c, `/api/sessions/nope/prompt`, 'steer', { text: 'hello' })).status, 404);
  } finally {
    await c.close();
  }
});

test('interrupt, end, mode: each succeeds in its state and refuses in another; interrupted and the mode read back are stored', async () => {
  const c = await start();
  try {
    const a = await steerable(c);
    const base = `/api/sessions/${SID}`;
    assert.deepEqual(await call(c, `${base}/interrupt`, 'steer'), { status: 409, body: { error: 'not_working' } });
    a.setPane('%7', { state: 'working' });
    assert.deepEqual(await call(c, `${base}/interrupt`, 'steer', ''), { status: 200, body: { ok: true, outcome: 'interrupted' } });
    // Interrupted: a person sees it, a host token sees `done`; it counts as your turn, never blocking or working.
    const ps = await sessionAs(c, { Cookie: c.cookie });
    assert.deepEqual([ps.status, ps.detail], ['interrupted', 'Interrupted from the Bridge']);
    const hs = await sessionAs(c, HOST);
    assert.deepEqual([hs.status, hs.detail], ['done', 'Interrupted from the Bridge']);
    for (const h of [{ Cookie: c.cookie }, HOST]) {
      const w = (await get(c, '/api/waiting', h)).body;
      assert.deepEqual([w.blocking, w.yourTurn], [0, 1]);
    }
    await event(c, SID, 'UserPromptSubmit', { prompt: 'go on' });
    assert.equal((await sessionAs(c, { Cookie: c.cookie })).status, 'working', 'the next hook event replaces it');
    // Mode.
    a.setPane('%7', { state: 'idle', mode: 'default' });
    assert.deepEqual(await call(c, `${base}/mode`, 'steer', { mode: 'plan' }), { status: 200, body: { ok: true, mode: 'plan' } });
    assert.equal((await sessionAs(c, { Cookie: c.cookie })).permission_mode, 'plan');
    assert.deepEqual(await call(c, `${base}/mode`, 'steer', { mode: 'bypassPermissions' }), { status: 400, body: { error: 'bad_mode' } });
    assert.deepEqual(await call(c, `${base}/mode`, 'steer', { mode: 'dontAsk' }), { status: 400, body: { error: 'bad_mode' } });
    a.setPane('%7', { mode: 'dontAsk' });
    assert.deepEqual(await call(c, `${base}/mode`, 'steer', { mode: 'auto' }), { status: 409, body: { error: 'mode_fixed' } });
    a.setPane('%7', { state: 'question', mode: null });
    assert.deepEqual(await call(c, `${base}/mode`, 'steer', { mode: 'auto' }), { status: 409, body: { error: 'dialog_open', state: 'question' } });
    // End.
    a.setPane('%7', { state: 'working', mode: 'plan' });
    assert.deepEqual(await call(c, `${base}/end`, 'steer', {}), { status: 409, body: { error: 'work_running', stops: ['1 shell: npm test'] } });
    assert.deepEqual(await call(c, `${base}/end`, 'steer', { force: 'yes' }), { status: 400, body: { error: 'bad_request' } });
    assert.deepEqual(await call(c, `${base}/end`, 'steer', { force: true }), { status: 200, body: { ok: true, outcome: 'ended' } });
    // The log: every attempt, never text.
    const log = (await get(c, '/api/steer-log')).body.items;
    assert.deepEqual(Object.keys(log[0]), ['ts', 'username', 'host', 'session_id', 'action', 'outcome', 'detail', 'prompt_length']);
    assert.deepEqual(
      log.map((x: any) => [x.action, x.outcome, x.detail]).reverse(),
      [
        ['interrupt', 'not_working', ''],
        ['interrupt', 'interrupted', ''],
        ['mode', 'plan', 'plan'],
        ['mode', 'bad_mode', 'bypassPermissions'],
        ['mode', 'bad_mode', 'dontAsk'],
        ['mode', 'mode_fixed', 'auto'],
        ['mode', 'dialog_open', 'auto'],
        ['end', 'work_running', ''],
        ['end', 'ended', 'force'],
      ],
    );
  } finally {
    await c.close();
  }
  const c2 = await start();
  try {
    const a = await steerable(c2, { modeSticks: false });
    const r = await call(c2, `/api/sessions/${SID}/mode`, 'steer', { mode: 'auto' });
    assert.deepEqual(r, { status: 409, body: { error: 'mode_not_set', mode: 'acceptEdits' } });
    assert.equal((await sessionAs(c2, { Cookie: c2.cookie })).permission_mode, 'acceptEdits', 'the mode the agent read');
    void a;
  } finally {
    await c2.close();
  }
});

test('steering: not_steerable without a pane, host_offline, not_allowed, one request in flight per session (busy), 504 on silence; extra fields whitelisted', async () => {
  const c = await start({ app: { liveTimings: { relayMs: 300 } } });
  try {
    await event(c, SID2, 'SessionStart', {}, null);
    assert.deepEqual(await call(c, `/api/sessions/${SID2}/interrupt`, 'steer'), { status: 409, body: { error: 'host_offline' } });
    const a = await steerable(c, { opDelayMs: 150 });
    assert.deepEqual(await call(c, `/api/sessions/${SID2}/interrupt`, 'steer'), { status: 409, body: { error: 'not_steerable' } });
    a.setPane('%7', { state: 'working' });
    const [r1, r2] = await Promise.all([call(c, `/api/sessions/${SID}/prompt`, 'steer', { text: 'one' + '!' }), call(c, `/api/sessions/${SID}/interrupt`, 'steer')]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);
    assert.deepEqual((r1.status === 409 ? r1 : r2).body, { error: 'busy' });
    // Silence.
    a.opts.silentOps = ['session.interrupt'];
    assert.deepEqual(await call(c, `/api/sessions/${SID}/interrupt`, 'steer'), { status: 504, body: { error: 'timeout' } });
    // A late answer is dropped quietly.
    a.opts.silentOps = [];
    a.send({ t: 'res', id: a.ops[a.ops.length - 1].id, ok: true, outcome: 'interrupted' });
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!c.logs.some((l) => l.includes('malformed')));
    // Only whitelisted error fields reach the person; a malformed ok answer is not relayed.
    a.opts.opDelayMs = 0;
    a.setPane('%7', { state: 'permission', mode: null });
    const orig = (a as any).refuse.bind(a);
    (a as any).refuse = (f: any, code: string, extra: Record<string, unknown> = {}) => orig(f, code, { ...extra, pane_text: 'SECRET PANE', state: 'not-a-state', stops: 'x' });
    assert.deepEqual(await call(c, `/api/sessions/${SID}/interrupt`, 'steer'), { status: 409, body: { error: 'dialog_open' } });
    (a as any).refuse = orig;
    // Steer cap off: not_allowed.
    a.ws.terminate();
    await c.agent({ caps: ['inventory', 'launch'], hookEvents: true });
    assert.deepEqual(await call(c, `/api/sessions/${SID}/interrupt`, 'steer'), { status: 403, body: { error: 'not_allowed' } });
  } finally {
    await c.close();
  }
});

// ---- folders and dirs ----------------------------------------------------------------------------

test('folders: the host\'s registry project folders and recent session folders; dirs relayed and its answer checked', async () => {
  const c = await start({ app: { liveTimings: { relayMs: 300 } } });
  try {
    await event(c, SID, 'SessionStart', { cwd: '/home/joe/src/tintean' }, null);
    await event(c, SID2, 'SessionStart', { cwd: '/home/joe/lattice' }, null);
    await post(c.base, E('fyre-1', 'SessionStart', { cwd: 'E:\\src\\x' }), { Authorization: `Bearer ${FENG_TOKEN}`, 'X-Bridge-Host': 'feng' });
    const a = await agent(c);
    const f = (await get(c, '/api/hosts/pyra/folders')).body;
    assert.deepEqual(f.projects, [
      { id: 'lattice', name: 'Lattice', cwd: '/home/joe/src/lattice' },
      { id: 'sparks', name: 'Sparks & Shrapnel', cwd: '/home/joe/lattice' },
    ]);
    assert.deepEqual(f.recent.map((x: any) => x.cwd), ['/home/joe/lattice', '/home/joe/src/tintean']);
    assert.deepEqual((await get(c, '/api/hosts/feng/folders')).body.recent, [], 'not absolute for a linux host');
    assert.deepEqual((await get(c, '/api/hosts/pyra/dirs?path=/home/joe')).body, { path: '/home/joe', dirs: ['docs', 'src', 'tests'], truncated: false });
    assert.deepEqual((await get(c, '/api/hosts/pyra/dirs?path=/etc')).body, { error: 'outside_roots' });
    assert.equal((await get(c, '/api/hosts/pyra/dirs?path=relative')).status, 400);
    assert.equal((await get(c, '/api/hosts/pyra/dirs')).status, 400);
    assert.equal((await get(c, '/api/hosts/feng/dirs?path=/x')).status, 409);
    // A malformed answer (a name with a slash) is not relayed: counted, then the time-out.
    const orig = (a as any).reply.bind(a);
    (a as any).reply = (fr: any, body: any) => orig(fr, fr.op === 'fs.dirs' ? { ...body, dirs: ['ok', '../etc'] } : body);
    assert.equal((await get(c, '/api/hosts/pyra/dirs?path=/home/joe')).status, 504);
    assert.ok(c.logs.some((l) => l.includes('pyra sent a malformed answer')));
  } finally {
    await c.close();
  }
});

// ---- secrets -----------------------------------------------------------------------------------

test('prompt text (launch and steering) appears in no log line and in no database file; lengths only', async () => {
  const SECRET = 'S3CRET-steer-horse-battery-2311';
  const c = await start();
  const dataDir = c.dataDir;
  try {
    const a = await steerable(c);
    const l = await call(c, '/api/launches', 'launch', { ...LAUNCH, prompt: `start with ${SECRET}` });
    assert.equal(l.status, 201);
    assert.deepEqual(await call(c, `/api/sessions/${SID}/prompt`, 'steer', { text: `then ${SECRET}` }), { status: 200, body: { ok: true, outcome: 'sent' } });
    a.setPane('%7', { state: 'permission' });
    await call(c, `/api/sessions/${SID}/prompt`, 'steer', { text: `refused ${SECRET}` });
    await call(c, `/api/sessions/${SID}/prompt`, 'steer', { text: `/x ${SECRET}` });
    assert.ok(a.ops.some((o) => typeof o.text === 'string' && o.text.includes(SECRET)), 'the agent got the text');
    const log = (await get(c, '/api/steer-log')).body.items;
    assert.ok(log.some((x: any) => x.prompt_length === `then ${SECRET}`.length));
    await waitUntil(() => c.logs.some((x) => x.includes('linked')));
  } finally {
    await c.close();
  }
  for (const l of c.logs) assert.ok(!l.includes(SECRET), `leaked into a log line: ${l}`);
  for (const f of fs.readdirSync(dataDir)) {
    const buf = fs.readFileSync(path.join(dataDir, f));
    assert.ok(!buf.includes(SECRET), `leaked into ${f}`);
  }
});
