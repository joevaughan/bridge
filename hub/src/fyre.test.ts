// fyre (Windows, psmux): the 2.3 hub for a host whose agent says platform win32
// (docs/SPIKE-fyre-psmux.md). Same protocol; Windows paths; psmux's pane ids are
// not unique across sessions, so the hook also sends `tmux_session`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { startLive, LiveCtx, httpReq, post, E, LIVE_PUBLIC, PYRA_TOKEN, FENG_TOKEN, tmp } from './testkit';
import { isAbsolute, paneOf, sameFolder } from './steer';
import { waitUntil } from './testkit';
import type { AppOptions } from './app';

const FYRE_TOKEN = 'fyre-token-0123456789abcdefghijkl';
const SID = '0123abcd-0000-4000-8000-00000000f001';
const SID2 = '0123abcd-0000-4000-8000-00000000f002';
const PSMUX_SOCKET = '/tmp/psmux-38308/bridgeprobe';
const ROOTS = ['E:\\src', 'C:\\Users\\joev.8TY20'];
const CAPS = ['inventory', 'transcripts', 'terminals', 'keys', 'launch', 'steer'];

const REGISTRY = `
version: 1
workspaces:
  - id: drveoj
    name: DrVeoj
projects:
  - id: quills
    name: Quills and Swoon
    workspace: drveoj
    colour: "#A3E635"
    paths:
      - { host: fyre, path: 'E:\\src\\veoj\\quills-and-swoon' }
      - { host: pyra, path: /home/joe/src/quills }
  - id: tintean
    name: Tintean
    workspace: drveoj
    colour: "#E879F9"
    paths:
      - { host: fyre, path: 'C:\\Users\\joev.8TY20\\My Projects\\tintean' }
`;

async function start(o: { app?: Partial<AppOptions> } = {}): Promise<LiveCtx> {
  const dir = tmp();
  const reg = path.join(dir, 'registry.yaml');
  fs.writeFileSync(reg, REGISTRY);
  return startLive({
    app: { registry: { file: reg }, hostTokens: `pyra=${PYRA_TOKEN},feng=${FENG_TOKEN},fyre=${FYRE_TOKEN}`, ...(o.app ?? {}) },
  });
}

function fyre(c: LiveCtx, extra: Parameters<LiveCtx['agent']>[0] = {}) {
  return c.agent({
    host: 'fyre',
    token: FYRE_TOKEN,
    caps: CAPS,
    platform: 'win32',
    launch: { modes: ['default', 'acceptEdits', 'plan', 'auto'], default_mode: 'default', roots: ROOTS },
    socket: PSMUX_SOCKET,
    ...extra,
  });
}

function event(c: LiveCtx, sid: string, name: string, extra: Record<string, unknown> = {}, host = 'fyre') {
  const token = host === 'fyre' ? FYRE_TOKEN : PYRA_TOKEN;
  return post(c.base, E(sid, name, extra), { Authorization: `Bearer ${token}`, 'X-Bridge-Host': host, 'X-Bridge-Label': 'tintean/lead' });
}

async function call(c: LiveCtx, p: string, action: string, body: unknown = {}) {
  const r = await httpReq(c.base, p, {
    method: 'POST',
    headers: { Cookie: c.cookie, 'X-Bridge-Action': action, Origin: LIVE_PUBLIC, 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: r.status, body: r.body ? JSON.parse(r.body) : null };
}

async function get(c: LiveCtx, p: string) {
  const r = await httpReq(c.base, p, { headers: { Cookie: c.cookie } });
  return { status: r.status, body: r.body ? JSON.parse(r.body) : null };
}

test('fyre: absolute paths for win32 are drive paths (either slash, spaces fine); UNC and POSIX refused', () => {
  for (const p of ['E:\\src\\veoj\\quills-and-swoon', 'C:\\Users\\joev.8TY20\\My Projects\\x', 'C:/Users/x', 'c:\\', 'E:\\a&b;c$d(e)#f\'g']) assert.equal(isAbsolute(p, 'win32'), true, p);
  for (const p of ['\\\\server\\share\\x', '//server/share/x', '/home/joe', 'E:relative', 'src\\x', 'C:\\a\nb', '\\\\?\\C:\\x']) assert.equal(isAbsolute(p, 'win32'), false, p);
  // Linux hosts are unchanged.
  assert.equal(isAbsolute('/home/joe', 'linux'), true);
  assert.equal(isAbsolute('C:\\x', 'linux'), false);
});

test('fyre: launches with Windows folders are relayed as given; UNC and POSIX folders refused (bad_cwd)', async () => {
  const c = await start();
  try {
    const a = await fyre(c);
    for (const cwd of ['E:\\src\\veoj\\quills-and-swoon', 'C:\\Users\\joev.8TY20\\My Projects\\x', 'C:/Users/joev.8TY20/x']) {
      const r = await call(c, '/api/launches', 'launch', { host: 'fyre', cwd, mode: 'default', project: 'tintean', role: 'lead' });
      assert.equal(r.status, 201, `${cwd}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.launch.cwd, cwd, 'not normalised by the hub');
      assert.equal(r.body.launch.label, 'tintean/lead');
      assert.equal(a.ops[a.ops.length - 1].cwd, cwd);
    }
    const n = a.ops.length;
    for (const cwd of ['\\\\server\\share\\x', '//server/share/x', '/home/joe/src']) {
      assert.deepEqual(await call(c, '/api/launches', 'launch', { host: 'fyre', cwd, mode: 'default' }), { status: 400, body: { error: 'bad_cwd' } }, cwd);
    }
    assert.equal(a.ops.length, n, 'none relayed');
    // Outside the roots: the agent's refusal.
    assert.deepEqual(await call(c, '/api/launches', 'launch', { host: 'fyre', cwd: 'D:\\games', mode: 'default' }), { status: 400, body: { error: 'outside_roots' } });
  } finally {
    await c.close();
  }
});

test('fyre: hello roots, registry folders and recent folders come out unchanged (also once fyre has gone away)', async () => {
  const c = await start();
  try {
    await event(c, SID, 'SessionStart', { cwd: 'E:\\src\\joev\\bridge' });
    await event(c, SID2, 'SessionStart', { cwd: 'C:\\Users\\joev.8TY20\\My Projects\\tintean' });
    const want = {
      host: 'fyre',
      projects: [
        { id: 'quills', name: 'Quills and Swoon', cwd: 'E:\\src\\veoj\\quills-and-swoon' },
        { id: 'tintean', name: 'Tintean', cwd: 'C:\\Users\\joev.8TY20\\My Projects\\tintean' },
      ],
    };
    // Before fyre's agent has ever said hello, the hub takes a host as POSIX (as before).
    assert.deepEqual((await get(c, '/api/hosts/fyre/folders')).body.projects, []);
    const a = await fyre(c);
    const on = (await get(c, '/api/hosts/fyre/folders')).body;
    assert.deepEqual(on.projects, want.projects);
    assert.deepEqual(on.recent.map((x: any) => x.cwd), ['C:\\Users\\joev.8TY20\\My Projects\\tintean', 'E:\\src\\joev\\bridge']);
    const h = (await get(c, '/api/hosts')).body.hosts.find((x: any) => x.host === 'fyre');
    assert.deepEqual(h.launch.roots, ROOTS);
    // fyre goes away: its platform is remembered, its folders still listed.
    await a.close();
    await new Promise((r) => setTimeout(r, 100));
    const off = (await get(c, '/api/hosts/fyre/folders')).body;
    assert.deepEqual(off.projects, want.projects);
    assert.equal(off.recent.length, 2);
    // A Linux host still gets only its POSIX folders.
    assert.deepEqual((await get(c, '/api/hosts/pyra/folders')).body.projects, [{ id: 'quills', name: 'Quills and Swoon', cwd: '/home/joe/src/quills' }]);
  } finally {
    await c.close();
  }
});

test('fyre: dirs relays Windows names (spaces, & ; $ ( ) # \') and refuses any with a separator or a reserved character', async () => {
  const c = await start({ app: { liveTimings: { relayMs: 300 } } });
  try {
    const legal = ['My Projects', 'a&b', 'semi;colon', '$money', 'x (1)', '#tag', "joe's", 'café', '.git'];
    const a = await fyre(c, { dirs: legal });
    assert.deepEqual((await get(c, '/api/hosts/fyre/dirs?path=' + encodeURIComponent('E:\\src'))).body, { path: 'E:\\src', dirs: legal, truncated: false });
    assert.equal((await get(c, '/api/hosts/fyre/dirs?path=' + encodeURIComponent('\\\\server\\share'))).status, 400);
    assert.equal((await get(c, '/api/hosts/fyre/dirs?path=/home')).status, 400);
    for (const bad of ['a\\b', 'a/b', 'C:', 'a:b', 'a*', 'a?', 'a"b', 'a<b', 'a>b', 'a|b']) {
      a.opts.dirs = ['ok', bad];
      assert.equal((await get(c, '/api/hosts/fyre/dirs?path=' + encodeURIComponent('E:\\src'))).status, 504, `${bad} must not be relayed`);
    }
  } finally {
    await c.close();
  }
  // On a Linux host, `:` and the like are legal names; `/` is not.
  const c2 = await start();
  try {
    const a = await c2.agent({ caps: CAPS, launch: { modes: ['default'], default_mode: 'default', roots: ['/home'] }, dirs: ['a:b', 'what?', 'x|y'] });
    assert.deepEqual((await get(c2, '/api/hosts/pyra/dirs?path=/home')).body.dirs, ['a:b', 'what?', 'x|y']);
    void a;
  } finally {
    await c2.close();
  }
});

test('fyre: psmux pane, socket and session are stored from the hook and sent in every steering op; never from the browser', async () => {
  const c = await start();
  try {
    const a = await fyre(c);
    a.setPane('%1', { state: 'idle', mode: 'default', input: '' });
    await event(c, SID, 'SessionStart', { cwd: 'E:\\src\\x', tmux_pane: '%1', tmux_socket: PSMUX_SOCKET, tmux_session: 'tintean/lead' });
    const s = (await get(c, '/api/sessions')).body.sessions.find((x: any) => x.id === SID);
    assert.equal(s.steer, true);
    assert.equal(s.label, 'tintean/lead');
    assert.equal(s.project, 'tintean');
    assert.equal(s.role, 'lead');
    const ops: Array<[string, unknown]> = [
      ['prompt', { text: 'Carry on, please.' }],
      ['mode', { mode: 'plan' }],
      ['interrupt', {}],
      ['end', { force: true }],
    ];
    for (const [op, body] of ops) {
      if (op === 'interrupt') a.setPane('%1', { state: 'working' });
      if (op === 'end') a.setPane('%1', { state: 'idle', mode: 'plan', input: '' });
      const r = await call(c, `/api/sessions/${SID}/${op}`, 'steer', body);
      assert.equal(r.status, 200, `${op}: ${JSON.stringify(r.body)}`);
      const sent = a.ops[a.ops.length - 1];
      assert.equal(sent.op, `session.${op}`);
      assert.deepEqual([sent.pane, sent.socket, sent.session], ['%1', PSMUX_SOCKET, 'tintean/lead'], op);
    }
    // From the browser: refused, never relayed.
    const n = a.ops.length;
    await event(c, SID2, 'SessionStart', { tmux_pane: '%1', tmux_socket: PSMUX_SOCKET, tmux_session: 'other' });
    for (const body of [{ text: 'hello there', session: 'tintean/lead' }, { text: 'hello there', pane: '%9' }]) {
      assert.deepEqual(await call(c, `/api/sessions/${SID2}/prompt`, 'steer', body), { status: 400, body: { error: 'bad_request' } });
    }
    assert.equal(a.ops.length, n);
    // The same pane id in another session goes with that session's name.
    a.setPane('%1', { state: 'idle', mode: 'default', input: '' });
    await call(c, `/api/sessions/${SID2}/prompt`, 'steer', { text: 'hello there' });
    assert.deepEqual([a.ops[a.ops.length - 1].pane, a.ops[a.ops.length - 1].session], ['%1', 'other']);
  } finally {
    await c.close();
  }
});

test('tmux_session: absent (real tmux) sends no session; malformed is dropped alone, the pair kept; SessionEnd clears all three', async () => {
  assert.deepEqual(paneOf({ tmux_pane: '%3', tmux_socket: '/tmp/tmux-1000/default' }), { pane: '%3', socket: '/tmp/tmux-1000/default' });
  assert.deepEqual(paneOf({ tmux_pane: '%3', tmux_socket: PSMUX_SOCKET, tmux_session: 'tintean/lead' }), { pane: '%3', socket: PSMUX_SOCKET, session: 'tintean/lead' });
  for (const bad of ['', 'x'.repeat(129), 'a\u001bb', 'a\nb', 7, null]) {
    assert.deepEqual(paneOf({ tmux_pane: '%3', tmux_socket: PSMUX_SOCKET, tmux_session: bad }), { pane: '%3', socket: PSMUX_SOCKET }, JSON.stringify(bad));
  }
  assert.deepEqual((paneOf({ tmux_pane: '%3', tmux_socket: PSMUX_SOCKET, tmux_session: 'x'.repeat(128) }) as any).session, 'x'.repeat(128));
  const c = await start();
  try {
    const a = await c.agent({ caps: CAPS });
    a.setPane('%3', { state: 'idle', mode: 'default', input: '' });
    // Real tmux on pyra: no tmux_session, no `session` in the op.
    await event(c, SID, 'SessionStart', { tmux_pane: '%3', tmux_socket: '/tmp/tmux-1000/default' }, 'pyra');
    await call(c, `/api/sessions/${SID}/prompt`, 'steer', { text: 'hello there' });
    assert.ok(!('session' in a.ops[a.ops.length - 1]));
    // Malformed: dropped alone.
    await event(c, SID, 'Notification', { notification_type: 'idle_prompt', tmux_pane: '%3', tmux_socket: '/tmp/tmux-1000/default', tmux_session: 'bad\u0007name' }, 'pyra');
    a.setPane('%3', { state: 'idle', mode: 'default', input: '' });
    await call(c, `/api/sessions/${SID}/prompt`, 'steer', { text: 'hello again' });
    const sent = a.ops[a.ops.length - 1];
    assert.deepEqual([sent.pane, sent.socket, 'session' in sent], ['%3', '/tmp/tmux-1000/default', false]);
    // Stored across a restart, cleared by SessionEnd.
    await event(c, SID2, 'SessionStart', { tmux_pane: '%3', tmux_socket: PSMUX_SOCKET, tmux_session: 'kept' }, 'pyra');
    const rows = c.app.steering as any;
    assert.equal(rows.panes.get(SID2).session, 'kept');
    // 4.1: an end reported from outside the pane (agent-shell's voice shares the Chat's session id) keeps it;
    // the session's own end, which carries its pane, clears it.
    await event(c, SID2, 'SessionEnd', {}, 'pyra');
    assert.equal(rows.panes.get(SID2).session, 'kept');
    await event(c, SID2, 'SessionEnd', { tmux_pane: '%3', tmux_socket: PSMUX_SOCKET, tmux_session: 'kept' }, 'pyra');
    assert.equal(rows.panes.get(SID2), undefined);
    assert.deepEqual(await call(c, `/api/sessions/${SID2}/prompt`, 'steer', { text: 'hello there' }), { status: 409, body: { error: 'not_steerable' } });
  } finally {
    await c.close();
  }
});

test('tmux_session survives a hub restart', async () => {
  const dataDir = tmp();
  let c = await start({ app: { dataDir } });
  try {
    await event(c, SID, 'SessionStart', { tmux_pane: '%4', tmux_socket: PSMUX_SOCKET, tmux_session: 'tintean/lead' });
  } finally {
    await c.close();
  }
  c = await start({ app: { dataDir } });
  try {
    const a = await fyre(c);
    a.setPane('%4', { state: 'idle', mode: 'default', input: '' });
    const r = await call(c, `/api/sessions/${SID}/prompt`, 'steer', { text: 'after the restart' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([a.ops[a.ops.length - 1].pane, a.ops[a.ops.length - 1].session], ['%4', 'tintean/lead']);
  } finally {
    await c.close();
  }
});

test('agent.platform: linux, darwin or win32 beside can/launch, for a person only; a junk platform is omitted; none without the caps', async () => {
  const c = await start();
  try {
    await event(c, SID, 'SessionStart');
    await event(c, SID2, 'SessionStart', {}, 'pyra');
    await post(c.base, E('feng-1', 'SessionStart'), { Authorization: `Bearer ${FENG_TOKEN}`, 'X-Bridge-Host': 'feng' });
    await fyre(c);
    await c.agent({ caps: CAPS, platform: 'linux' });
    await c.agent({ host: 'feng', token: FENG_TOKEN, caps: CAPS, platform: 'Windows 11; rm -rf' });
    const hosts = (await get(c, '/api/hosts')).body.hosts;
    const by = (h: string) => hosts.find((x: any) => x.host === h);
    assert.equal(by('fyre').agent.platform, 'win32');
    assert.equal(by('pyra').agent.platform, 'linux');
    assert.ok(by('feng').can && !('platform' in by('feng').agent), 'junk omitted');
    const asHost = (await httpReq(c.base, '/api/hosts', { headers: { Authorization: `Bearer ${PYRA_TOKEN}` } })).body;
    assert.ok(!asHost.includes('"platform"'), 'not for host tokens');
  } finally {
    await c.close();
  }
  // An agent without launch/steer: no platform (as before).
  const c2 = await start();
  try {
    await event(c2, SID, 'SessionStart', {}, 'pyra');
    await c2.agent({ platform: 'linux' });
    const a = (await get(c2, '/api/hosts')).body.hosts[0].agent;
    assert.ok(!('platform' in a));
  } finally {
    await c2.close();
  }
});

// ---- the launched session's folder, checked by the hub (the agent may answer "folder":"unverified") ----

test('sameFolder: by platform, no realpath; Windows case and slashes; POSIX exact; macOS /private only', () => {
  assert.equal(sameFolder('C:\\Users\\joev.8TY20\\My Projects\\x', 'c:/users/joev.8ty20/my projects/x/', 'win32'), true);
  assert.equal(sameFolder('E:\\src\\a', 'E:\\src\\b', 'win32'), false);
  assert.equal(sameFolder('E:\\src\\a', 'E:\\src\\a\\b', 'win32'), false);
  assert.equal(sameFolder('/home/joe/x/', '/home/joe/x', 'linux'), true);
  assert.equal(sameFolder('/home/joe/X', '/home/joe/x', 'linux'), false);
  assert.equal(sameFolder('/', '/', 'linux'), true);
  assert.equal(sameFolder('/private/tmp/x', '/tmp/x', 'darwin'), true);
  assert.equal(sameFolder('/tmp/x', '/private/tmp/x/', 'darwin'), true);
  assert.equal(sameFolder('/private/tmp/x', '/tmp/x', 'linux'), false);
  assert.equal(sameFolder('/private/var/x', '/tmp/x', 'darwin'), false);
  assert.equal(sameFolder('/Users/joe/x', '/users/joe/x', 'darwin'), false, 'no case folding on macOS');
});

async function launchList(c: LiveCtx) {
  return (await get(c, '/api/launches')).body.launches;
}

async function launched(c: LiveCtx, host: string, cwd: string, prompt: string | null = 'Read the README.') {
  const r = await call(c, '/api/launches', 'launch', { host, cwd, mode: 'default', ...(prompt ? { prompt } : {}) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.launch;
}

test('launch folder on a tmux host: equal -> verified; different -> failed wrong_folder, logged, the session not ended', async () => {
  const c = await start();
  try {
    const a = await c.agent({ caps: CAPS, launch: { modes: ['default'], default_mode: 'default', roots: ['/home/joe'] }, hookEvents: true });
    const l1 = await launched(c, 'pyra', '/home/joe/src/x/');
    assert.ok(!('folder' in l1), 'the agent did not say unverified');
    await waitUntil(() => c.logs.some((x) => x.includes(`${l1.id.slice(0, 8)} linked`)));
    let row = (await launchList(c)).find((x: any) => x.id === l1.id);
    assert.deepEqual([row.state, row.folder], ['running', 'verified']);
    a.opts.hookCwd = () => '/home/joe/elsewhere';
    const l2 = await launched(c, 'pyra', '/home/joe/src/y');
    await waitUntil(() => c.logs.some((x) => x.includes(`${l2.id.slice(0, 8)} pyra -> failed (wrong_folder)`)));
    row = (await launchList(c)).find((x: any) => x.id === l2.id);
    assert.deepEqual([row.state, row.code, 'folder' in row, row.linked], ['failed', 'wrong_folder', false, true]);
    const log = (await get(c, '/api/steer-log')).body.items;
    assert.deepEqual([log[0].action, log[0].outcome, log[0].session_id, log[0].username], ['launch', 'wrong_folder', l2.session_id, 'joe']);
    assert.ok(!a.ops.some((o) => o.op === 'session.end'), 'the hub does not end it');
    // A later `running` frame does not undo it.
    a.launchFrame(l2.id, 'running');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await launchList(c)).find((x: any) => x.id === l2.id).state, 'failed');
  } finally {
    await c.close();
  }
});

test('launch folder on Windows: "unverified" from the agent until the first event; the two spellings Claude Code uses are equal', async () => {
  const c = await start();
  try {
    const a = await fyre(c, { launchFolderUnverified: true, hookEvents: true, launchDelayMs: 300, hookCwd: (cwd) => cwd.replace(/\\/g, '/').toLowerCase() });
    const l = await launched(c, 'fyre', 'C:\\Users\\joev.8TY20\\My Projects\\x', null);
    assert.equal(l.folder, 'unverified');
    assert.equal((await launchList(c))[0].folder, 'unverified', 'before the first hook event');
    await waitUntil(() => c.logs.some((x) => x.includes(`${l.id.slice(0, 8)} linked`) && x.includes('(folder verified)')), 3000);
    assert.deepEqual([(await launchList(c))[0].state, (await launchList(c))[0].folder], ['running', 'verified']);
    // Another folder on Windows: failed.
    a.opts.hookCwd = () => 'E:\\src\\other';
    const l2 = await launched(c, 'fyre', 'E:\\src\\veoj\\quills-and-swoon');
    await waitUntil(() => c.logs.some((x) => x.includes(`${l2.id.slice(0, 8)} fyre -> failed (wrong_folder)`)), 3000);
    // A folder value other than "unverified" is not kept.
    a.opts.launchFolderUnverified = false;
    const orig = (a as any).reply.bind(a);
    (a as any).reply = (f: any, body: any) => orig(f, f.op === 'session.launch' ? { ...body, folder: 'trust me' } : body);
    const l3 = await launched(c, 'fyre', 'E:\\src\\z');
    assert.ok(!('folder' in l3));
  } finally {
    await c.close();
  }
});

test('launch folder on macOS: /private/tmp equals /tmp; the event before the running frame; on Linux the same pair differs', async () => {
  const c = await start();
  try {
    await c.agent({ caps: CAPS, platform: 'darwin', launch: { modes: ['default'], default_mode: 'default', roots: ['/tmp'] }, hookEvents: true, hookBeforeRunning: true, hookCwd: (cwd) => '/private' + cwd });
    const l = await launched(c, 'pyra', '/tmp/x');
    await waitUntil(() => c.logs.some((x) => x.includes(`${l.id.slice(0, 8)} pyra -> running`) || x.includes(`${l.id.slice(0, 8)} linked`)), 3000);
    await new Promise((r) => setTimeout(r, 100));
    const row = (await launchList(c))[0];
    assert.deepEqual([row.state, row.folder, row.linked], ['running', 'verified', true]);
  } finally {
    await c.close();
  }
  const c2 = await start();
  try {
    await c2.agent({ caps: CAPS, platform: 'linux', launch: { modes: ['default'], default_mode: 'default', roots: ['/tmp'] }, hookEvents: true, hookBeforeRunning: true, hookCwd: (cwd) => '/private' + cwd });
    const l = await launched(c2, 'pyra', '/tmp/x', null);
    await waitUntil(() => c2.logs.some((x) => x.includes(`${l.id.slice(0, 8)} pyra -> failed (wrong_folder)`)), 3000);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await launchList(c2))[0].state, 'failed', 'the later running frame does not undo it');
  } finally {
    await c2.close();
  }
});
