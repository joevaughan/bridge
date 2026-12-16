// Increment 1.3, the hub (PHASE1.md section 12): agents, inventory merge,
// transcripts, terminals, limits, audit and clean-up. A fake agent and a fake
// browser (src/fake-agent.ts, src/testkit.ts); the OpenID provider runs in-process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as net from 'node:net';
import { WebSocket } from 'ws';
import {
  startLive,
  LiveCtx,
  FakeAgent,
  FakeBrowser,
  httpReq,
  waitUntil,
  post,
  E,
  readSse,
  LIVE_PUBLIC,
  PYRA_TOKEN,
  FENG_TOKEN,
  SHARED_TOKEN,
} from './testkit';
import { DEFAULT_TRANSCRIPT } from './fake-agent';
import { linkSession } from './live';
import { parseAgentFrame, parseBrowserFrame } from './wire';
import type { Inventory } from './wire';

const SID = '0123abcd-0000-4000-8000-000000000001';
const SID2 = '0123abcd-0000-4000-8000-000000000002';
const FAWKES_TOKEN = 'fawkes-token-0123456789abcdefghij';

function hook(base: string, id: string, extra: Record<string, unknown> = {}, host = 'pyra', label = 'demo') {
  const token = host === 'feng' ? FENG_TOKEN : host === 'fawkes' ? FAWKES_TOKEN : PYRA_TOKEN;
  return post(base, E(id, 'SessionStart', extra), { Authorization: `Bearer ${token}`, 'X-Bridge-Host': host, 'X-Bridge-Label': label });
}

async function api(c: LiveCtx, p: string, headers: Record<string, string> = { Cookie: c.cookie }) {
  const r = await httpReq(c.base, p, { headers });
  return { status: r.status, body: r.body ? JSON.parse(r.body) : null, raw: r.body, headers: r.headers };
}

function stats(c: LiveCtx) {
  return c.app.live.stats();
}

/** Raw upgrade on any path; returns the status line. */
function rawUpgrade(base: string, p: string, upgrade = 'websocket'): Promise<string> {
  const u = new URL(base);
  return new Promise((resolve) => {
    const s = net.connect(Number(u.port), u.hostname, () => {
      s.write(
        `GET ${p} HTTP/1.1\r\nHost: localhost:8700\r\nConnection: Upgrade\r\nUpgrade: ${upgrade}\r\n` +
          'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
      );
    });
    let b = '';
    s.on('data', (d) => (b += d));
    s.on('close', () => resolve(b.split('\r\n')[0]));
    s.on('error', () => resolve(b.split('\r\n')[0]));
    setTimeout(() => {
      s.destroy();
    }, 2000).unref();
  });
}

async function liveWith(o: Parameters<typeof startLive>[0] = {}): Promise<LiveCtx> {
  const c = await startLive({ ...o, app: { hostTokens: `pyra=${PYRA_TOKEN},feng=${FENG_TOKEN},fawkes=${FAWKES_TOKEN}`, ...(o.app ?? {}) } });
  return c;
}

/** An open terminal on pyra's `demo` session: agent, browser, and the hub's term id. */
async function openOne(c: LiveCtx, agentOpts: Parameters<LiveCtx['agent']>[0] = {}) {
  await hook(c.base, SID);
  const agent = await c.agent(agentOpts);
  const br = await c.browser();
  const opened = await br.openTerm({ session_id: SID });
  const open = await agent.next((f) => f.t === 'term.open');
  return { agent, br, opened, term: open.term as string };
}

// ---- wire --------------------------------------------------------------------------

test('wire: agent frames are checked and rebuilt; anything else is malformed', () => {
  assert.equal(parseAgentFrame('nope'), null);
  assert.equal(parseAgentFrame('[]'), null);
  assert.equal(parseAgentFrame('{"t":"what"}'), null);
  assert.equal(parseAgentFrame('{"t":"hello","v":2}'), null);
  const hello = parseAgentFrame(
    JSON.stringify({ t: 'hello', v: 1, host: 'pyra', agent_version: '1', node: 'v26', os: { platform: 'linux', release: '6' }, tmux: null, claude: '2', caps: ['terminals', 'bogus'], extra: 1 }),
  );
  assert.deepEqual(hello, { t: 'hello', v: 1, host: 'pyra', agent_version: '1', node: 'v26', os: { platform: 'linux', release: '6' }, tmux: null, claude: '2', caps: ['terminals'] });
  assert.equal(parseAgentFrame('{"t":"term.data","term":"a","data":"not base64!"}'), null);
  assert.equal(parseAgentFrame('{"t":"term.data","term":"a","data":"aGk="}')!.t, 'term.data');
  assert.equal(parseAgentFrame('{"t":"term.mode","term":"a","mode":"root"}'), null);
  assert.equal(parseAgentFrame('{"t":"inventory","at":"x","tmux":[{"name":"a","panes":[{"id":"%1"}]}],"claude":[]}'), null, 'pane without active');
  assert.equal(parseAgentFrame('{"t":"inventory","at":"x","tmux":[{"name":"a","panes":[]},{"name":"a","panes":[]}],"claude":[]}'), null, 'duplicate names');
  const nullCwd = parseAgentFrame('{"t":"inventory","at":"x","tmux":[],"claude":[{"pid":7,"cwd":null,"tty":null,"started_at":null,"pane":null,"tmux":null}]}');
  assert.equal(nullCwd && nullCwd.t === 'inventory' && !nullCwd.same && nullCwd.inventory.claude[0].cwd, null, 'a process whose cwd could not be read');
  assert.equal(parseAgentFrame('{"t":"res","id":"1","ok":true,"found":true,"items":[{"i":1,"role":"hacker","kind":"text","text":""}],"next":null}'), null);
  assert.deepEqual(parseAgentFrame('{"t":"res","id":"1","ok":false,"error":{"code":"Not Found!","message":"x"}}'), { t: 'res', id: '1', res: { ok: false, code: 'agent_error' } });
});

test('wire: browser frames: sizes 2..500, input at most 4096 bytes, open by session or by host+tmux', () => {
  assert.equal(parseBrowserFrame('{"t":"open","session_id":"x","cols":2,"rows":500}')!.t, 'open');
  assert.equal(parseBrowserFrame('{"t":"open","session_id":"x","cols":1,"rows":24}'), null);
  assert.equal(parseBrowserFrame('{"t":"open","session_id":"x","cols":80,"rows":501}'), null);
  assert.equal(parseBrowserFrame('{"t":"open","session_id":"x","host":"h","tmux":"t","cols":80,"rows":24}'), null);
  assert.equal(parseBrowserFrame('{"t":"open","host":"h","cols":80,"rows":24}'), null);
  assert.equal(parseBrowserFrame('{"t":"open","host":"h","tmux":"t","cols":80.5,"rows":24}'), null);
  const ok = Buffer.alloc(4096, 65).toString('base64');
  const big = Buffer.alloc(4097, 65).toString('base64');
  assert.equal(parseBrowserFrame(JSON.stringify({ t: 'input', data: ok }))!.t, 'input');
  assert.equal(parseBrowserFrame(JSON.stringify({ t: 'input', data: big })), null);
  assert.equal(parseBrowserFrame('{"t":"keys","on":"yes"}'), null);
  assert.equal(parseBrowserFrame('{"t":"resize","cols":500,"rows":2}')!.t, 'resize');
  assert.equal(parseBrowserFrame('{"t":"resize","cols":0,"rows":2}'), null);
});

test('linkSession: label first; else exactly one Claude process in a pane with the same cwd', () => {
  const inv: Inventory = {
    at: 'x',
    tmux: [
      { name: 'lattice/dev', id: null, created: null, attached: 0, panes: [{ id: '%1', window: null, active: true, tty: null, cwd: '/a', command: null, pid: null, cols: null, rows: null }] },
      { name: 'other', id: null, created: null, attached: 0, panes: [{ id: '%2', window: null, active: true, tty: null, cwd: '/b', command: null, pid: null, cols: null, rows: null }] },
    ],
    claude: [
      { pid: 1, cwd: '/b', tty: null, started_at: null, pane: '%2', tmux: null },
      { pid: 2, cwd: '/c', tty: null, started_at: null, pane: '%1', tmux: 'lattice/dev' },
      { pid: 3, cwd: '/c', tty: null, started_at: null, pane: '%2', tmux: 'other' },
      { pid: 4, cwd: '/d', tty: null, started_at: null, pane: null, tmux: null },
    ],
  };
  assert.equal(linkSession({ label: 'lattice/dev', cwd: '/zzz' }, inv), 'lattice/dev');
  assert.equal(linkSession({ label: '', cwd: '/b' }, inv), 'other', 'pane id resolves the tmux session');
  assert.equal(linkSession({ label: 'nope', cwd: '/c' }, inv), null, 'two candidates: no link');
  assert.equal(linkSession({ label: '', cwd: '/d' }, inv), null, 'not in a pane');
  assert.equal(linkSession({ label: '', cwd: '' }, inv), null);
});

// ---- nothing changes ------------------------------------------------------------------

test('no agent: sessions, waiting, hosts and the SSE state carry no 1.3 fields; non-WebSocket upgrades are served as before', async () => {
  const c = await liveWith();
  try {
    await hook(c.base, SID);
    const s = await api(c, '/api/sessions');
    assert.ok(!('terminal' in s.body.sessions[0]) && !('transcript' in s.body.sessions[0]));
    const w = await api(c, '/api/waiting');
    for (const x of w.body.sessions) assert.ok(!('terminal' in x));
    const h = await api(c, '/api/hosts');
    assert.ok(!('agent' in h.body.hosts[0]));
    let state: any = null;
    await readSse(c.base, (n, d) => ((state = n === 'state' ? d : state), state !== null), { Cookie: c.cookie, Host: 'localhost:8700' });
    assert.ok(!('agent' in state.hosts[0]) && !('terminal' in state.sessions[0]));
    // An h2c upgrade header is not a WebSocket: served as a plain request.
    const line = await rawUpgrade(c.base, '/healthz', 'h2c');
    assert.match(line, /^HTTP\/1\.1 200/);
    assert.deepEqual(stats(c), { agents: 0, terms: 0, sockets: 0, pending: 0 });
  } finally {
    await c.close();
  }
});

// ---- who may connect --------------------------------------------------------------------

test('/agent: own host token with matching X-Bridge-Host only; shared token, mismatches, browsers and other paths refused', async () => {
  const c = await liveWith();
  try {
    const st = (o: Partial<Parameters<typeof FakeAgent.status>[0]>) => FakeAgent.status({ url: c.base, host: 'pyra', token: PYRA_TOKEN, ...o });
    assert.equal(await st({ token: '' }), 401);
    assert.equal(await st({ token: 'not-a-token-0123456789abcdef' }), 401);
    assert.equal(await st({ token: SHARED_TOKEN }), 403, 'the shared token is refused');
    assert.equal(await st({ headerHost: 'feng' }), 403, 'pyra token as feng');
    assert.equal(await st({ token: FENG_TOKEN }), 403, 'feng token as pyra');
    assert.equal(await st({ protocol: null }), 400, 'subprotocol required');
    assert.equal(await st({ headerHost: 'PYRA' }), 101, 'host compared ignoring case');
    // A browser cannot use an agent socket.
    const ws = new WebSocket(c.base.replace('http', 'ws') + '/agent', 'bridge-agent.v1', { headers: { Authorization: `Bearer ${PYRA_TOKEN}`, 'X-Bridge-Host': 'pyra' }, origin: LIVE_PUBLIC });
    const code = await new Promise<number>((r) => {
      ws.once('unexpected-response', (_q, res) => r(res.statusCode ?? 0));
      ws.once('open', () => r(101));
      ws.on('error', () => {});
    });
    assert.equal(code, 403);
    for (const p of ['/', '/api/sessions', '/api/events', '/hooks/claude', '/agentx', '/api/terminal/']) {
      assert.match(await rawUpgrade(c.base, p), /^HTTP\/1\.1 404/, p);
    }
    assert.ok(c.logs.some((l) => l.includes('shared BRIDGE_TOKEN')));
    await waitUntil(() => stats(c).sockets === 0);
  } finally {
    await c.close();
  }
});

test('/agent: hello within the time-out and as its own host; welcome carries features', async () => {
  const c = await liveWith({ app: { liveTimings: { helloMs: 150 } } });
  try {
    const quiet = new FakeAgent({ url: c.base, host: 'pyra', token: PYRA_TOKEN, noHello: true });
    await quiet.closed();
    assert.equal(quiet.closeCode, 1008);
    const liar = new FakeAgent({ url: c.base, host: 'pyra', token: PYRA_TOKEN, helloHost: 'feng' });
    await liar.closed();
    assert.equal(liar.closeCode, 1008);
    const a = await c.agent();
    assert.deepEqual(a.welcome, { t: 'welcome', v: 1, inventory_interval_s: 15, features: { transcripts: true, terminals: true } });
  } finally {
    await c.close();
  }
});

test('/api/terminal: needs a person cookie, Origin equal to PUBLIC_URL and the subprotocol', async () => {
  const c = await liveWith();
  try {
    const st = (o: Parameters<typeof FakeBrowser.status>[1]) => FakeBrowser.status(c.base, { cookie: c.cookie, ...o });
    assert.equal(await st({}), 101);
    assert.equal(await st({ cookie: '' }), 401);
    assert.equal(await st({ cookie: '__Host-bridge=forged' }), 401);
    assert.equal(await st({ cookie: '', headers: { Authorization: `Bearer ${PYRA_TOKEN}` } }), 403, 'host tokens may not');
    assert.equal(await st({ origin: 'http://evil.example' }), 403);
    assert.equal(await st({ origin: null }), 403, 'missing Origin');
    assert.equal(await st({ origin: 'http://localhost:8701' }), 403);
    assert.equal(await st({ protocol: null }), 400);
    await waitUntil(() => stats(c).sockets === 0);
  } finally {
    await c.close();
  }
});

test('sign-in mode off: the agent connects and reports inventory; terminals, transcripts, inventory and the log are refused', async () => {
  const c = await liveWith({ signin: false });
  try {
    await hook(c.base, SID);
    const a = await c.agent();
    assert.deepEqual(a.welcome.features, { transcripts: false, terminals: false });
    const h = await getOff(c, '/api/hosts');
    await waitUntil(() => true);
    assert.equal(h.hosts[0].agent.connected, true);
    const s = await getOff(c, '/api/sessions');
    assert.equal(s.sessions[0].terminal, null);
    assert.equal(s.sessions[0].transcript, false);
    assert.equal(await FakeBrowser.status(c.base, { cookie: '' }), 403);
    for (const p of [`/api/sessions/${SID}/transcript`, '/api/inventory', '/api/terminal-log']) {
      const r = await httpReq(c.base, p);
      assert.equal(r.status, 403, p);
      assert.deepEqual(JSON.parse(r.body), { error: 'sign_in_required' });
    }
    assert.equal(a.received.filter((f) => f.t === 'req').length, 0);
  } finally {
    await c.close();
  }
});

async function getOff(c: LiveCtx, p: string) {
  const r = await httpReq(c.base, p);
  assert.equal(r.status, 200);
  return JSON.parse(r.body);
}

// ---- inventory merge ----------------------------------------------------------------------

test('inventory merge: terminal and transcript per session, pushed on the SSE state; /api/hosts agent; /api/inventory person only', async () => {
  const c = await liveWith();
  try {
    await hook(c.base, SID, { cwd: '/home/dev/demo' }, 'pyra', 'demo');
    await hook(c.base, SID2, { cwd: '/home/dev/other' }, 'feng', '');
    const states: any[] = [];
    let agentPromise: Promise<FakeAgent> | null = null;
    await readSse(
      c.base,
      (n, d) => {
        if (n !== 'state') return false;
        states.push(d);
        if (states.length === 1) agentPromise = c.agent();
        const s = d.sessions.find((x: any) => x.id === SID);
        return s?.terminal?.tmux === 'demo';
      },
      { Cookie: c.cookie, Host: 'localhost:8700' },
    );
    await agentPromise;
    const last = states[states.length - 1];
    const pyra = last.sessions.find((x: any) => x.id === SID);
    assert.deepEqual(pyra.terminal, { host: 'pyra', tmux: 'demo' });
    assert.equal(pyra.transcript, true);
    const feng = last.sessions.find((x: any) => x.id === SID2);
    assert.equal(feng.terminal, null, 'no agent on feng');
    assert.equal(feng.transcript, false);
    const ph = last.hosts.find((h: any) => h.host === 'pyra');
    assert.equal(ph.agent.connected, true);
    assert.deepEqual(Object.keys(ph.agent), ['connected', 'since', 'version', 'node', 'tmux', 'claude', 'caps', 'node_ok']);
    assert.ok(!('agent' in last.hosts.find((h: any) => h.host === 'feng')));

    // By cwd (label does not match): one Claude process in a pane.
    const b = await c.agent({ host: 'feng', token: FENG_TOKEN, caps: ['inventory', 'terminals'], tmux: [{ name: 'work', cwd: '/home/dev/other', claude: true }] });
    await waitUntil(() => true);
    let s = await api(c, '/api/sessions');
    let f = s.body.sessions.find((x: any) => x.id === SID2);
    await waitUntil(() => b.received.length > 0);
    for (let i = 0; i < 50 && !f.terminal; i++) {
      await new Promise((r) => setTimeout(r, 20));
      s = await api(c, '/api/sessions');
      f = s.body.sessions.find((x: any) => x.id === SID2);
    }
    assert.deepEqual(f.terminal, { host: 'feng', tmux: 'work' });
    assert.equal(f.transcript, false, 'no transcripts cap');
    // Two processes with that cwd: no link.
    b.sendInventory([
      { name: 'work', cwd: '/home/dev/other', claude: true },
      { name: 'work2', cwd: '/home/dev/other', claude: true },
    ]);
    await waitUntil(() => true);
    for (let i = 0; i < 50; i++) {
      s = await api(c, '/api/sessions');
      f = s.body.sessions.find((x: any) => x.id === SID2);
      if (f.terminal === null) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(f.terminal, null);

    const inv = await api(c, '/api/inventory');
    assert.equal(inv.status, 200);
    assert.deepEqual(inv.body.hosts.map((h: any) => h.host), ['feng', 'pyra']);
    assert.deepEqual(Object.keys(inv.body.hosts[1]), ['host', 'at', 'tmux', 'claude']);
    assert.equal(inv.body.hosts[1].tmux[0].panes[0].id, '%0');
    const asHost = await api(c, '/api/inventory', { Authorization: `Bearer ${PYRA_TOKEN}` });
    assert.equal(asHost.status, 403);
    assert.equal((await api(c, '/api/inventory', {})).status, 401);

    // The agent goes: the session loses its links; the host keeps `agent` with connected false.
    await b.close();
    for (let i = 0; i < 50; i++) {
      const h = await api(c, '/api/hosts');
      if (h.body.hosts.find((x: any) => x.host === 'feng').agent.connected === false) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const h = await api(c, '/api/hosts');
    assert.equal(h.body.hosts.find((x: any) => x.host === 'feng').agent.connected, false);
  } finally {
    await c.close();
  }
});

// ---- terminals --------------------------------------------------------------------------------

test('terminal: open, data, input dropped while watching, keys after the agent confirms, echo, release, close; audit rows', async () => {
  const c = await liveWith();
  try {
    const { agent, br, opened, term } = await openOne(c);
    assert.equal(opened.host, 'pyra');
    assert.equal(opened.tmux, 'demo');
    assert.equal(opened.pane, '%0');
    assert.equal(opened.cols, 80);
    assert.match(Buffer.from(opened.snapshot, 'base64').toString(), /fake terminal/);
    assert.deepEqual(await agent.next((f) => f.t === 'term.open'), { t: 'term.open', term, session: 'demo', cols: 80, rows: 24 });

    agent.data(term, 'hello from tmux');
    const d = await br.next((f) => f.t === 'data');
    assert.equal(Buffer.from(d.data, 'base64').toString(), 'hello from tmux');

    // Watching: input never reaches the agent.
    const before = agent.received.length;
    br.send({ t: 'input', data: Buffer.from('ls\r').toString('base64') });
    br.send({ t: 'resize', cols: 100, rows: 30 });
    await agent.next((f) => f.t === 'term.resize');
    // The real agent answers with term.size (not in 11.6): accepted quietly.
    agent.send({ t: 'term.size', term, cols: 100, rows: 30 });
    assert.equal(agent.received.slice(before).filter((f) => f.t === 'term.input').length, 0);

    br.send({ t: 'keys', on: true });
    assert.deepEqual(await br.next((f) => f.t === 'mode'), { t: 'mode', mode: 'keys' });
    br.send({ t: 'input', data: Buffer.from('echo hi\r').toString('base64') });
    const echo = await br.next((f) => f.t === 'data' && Buffer.from(f.data, 'base64').toString().includes('echo hi'));
    assert.ok(echo);
    assert.equal(agent.inputs.get(term), 'echo hi\r');

    const n = br.received.length;
    br.send({ t: 'keys', on: false });
    assert.deepEqual(await br.next((f) => f.t === 'mode', 5000, n), { t: 'mode', mode: 'watch' });
    await agent.next((f) => f.t === 'term.mode' && f.mode === 'watch');
    br.send({ t: 'input', data: Buffer.from('rm -rf /\r').toString('base64') });
    br.send({ t: 'close' });
    assert.deepEqual(await br.next((f) => f.t === 'exit'), { t: 'exit', reason: 'closed' });
    await br.closed();
    assert.deepEqual(await agent.next((f) => f.t === 'term.close'), { t: 'term.close', term, reason: 'browser_closed' });
    assert.equal(agent.inputs.get(term), 'echo hi\r', 'nothing typed after release arrived');
    await waitUntil(() => stats(c).terms === 0);

    const log = await api(c, '/api/terminal-log');
    assert.equal(log.status, 200);
    assert.deepEqual(log.body.items.map((x: any) => x.action), ['close', 'keys_off', 'keys_on', 'open']);
    for (const x of log.body.items) {
      assert.equal(x.username, 'joe');
      assert.equal(x.host, 'pyra');
      assert.equal(x.tmux, 'demo');
      assert.equal(x.term, term);
    }
    assert.equal(log.body.items[1].detail, 'released');
    assert.equal((await api(c, '/api/terminal-log?limit=1')).body.items.length, 1);
    assert.equal((await api(c, '/api/terminal-log?limit=0')).status, 400);
    assert.equal((await api(c, '/api/terminal-log?limit=501')).status, 400);
    assert.equal((await api(c, '/api/terminal-log', { Authorization: `Bearer ${PYRA_TOKEN}` })).status, 403);
    assert.ok(c.logs.some((l) => /^terminal: joe open pyra\/demo term=/.test(l)));
    assert.ok(!c.logs.some((l) => l.includes('malformed')), 'term.size is not malformed');
  } finally {
    await c.close();
  }
});

test('terminal: open by host+tmux; unknown names, offline hosts, unknown sessions and hosts without the cap are refused', async () => {
  const c = await liveWith();
  try {
    const agent = await c.agent();
    const ok = await c.browser();
    const o = await ok.openTerm({ host: 'PYRA', tmux: 'demo' });
    assert.equal(o.tmux, 'demo');
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ host: 'pyra', tmux: 'nope' }, 'no_such_session'],
      [{ host: 'feng', tmux: 'demo' }, 'agent_offline'],
      [{ session_id: 'unknown' }, 'not_found'],
    ];
    for (const [f, code] of cases) {
      const b = await c.browser();
      await assert.rejects(b.openTerm(f), new RegExp(code));
      await b.closed();
    }
    await c.agent({ host: 'feng', token: FENG_TOKEN, caps: ['inventory', 'transcripts'] });
    const b = await c.browser();
    await assert.rejects(b.openTerm({ host: 'feng', tmux: 'demo' }), /not_allowed/);
    assert.equal(agent.received.filter((f) => f.t === 'term.open').length, 1);
  } finally {
    await c.close();
  }
});

test('terminal: the host refuses keys -> mode stays watch and input is dropped; a host without the keys cap is refused at once', async () => {
  const c = await liveWith();
  try {
    const { agent, br, term } = await openOne(c, { refuseKeys: true });
    br.send({ t: 'keys', on: true });
    assert.deepEqual(await br.next((f) => f.t === 'mode'), { t: 'mode', mode: 'watch' });
    br.send({ t: 'input', data: Buffer.from('x').toString('base64') });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(agent.received.filter((f) => f.t === 'term.input').length, 0);
    assert.equal(agent.inputs.get(term), undefined);
    assert.ok(!(await api(c, '/api/terminal-log')).body.items.some((x: any) => x.action === 'keys_on'));

    const b = await c.agent({ host: 'feng', token: FENG_TOKEN, caps: ['inventory', 'terminals'] });
    const br2 = await c.browser();
    await br2.openTerm({ host: 'feng', tmux: 'demo' });
    br2.send({ t: 'keys', on: true });
    assert.deepEqual(await br2.next((f) => f.t === 'mode'), { t: 'mode', mode: 'watch' });
    assert.equal(b.received.filter((f) => f.t === 'term.mode').length, 0, 'never asked');
  } finally {
    await c.close();
  }
});

test('terminal: the hub keeps the mode; an unasked keys report is answered with watch; keys fall back to watch after the idle time', async () => {
  const c = await liveWith({ app: { liveTimings: { keysIdleMs: 300 } } });
  try {
    const { agent, br, term } = await openOne(c);
    const n0 = agent.received.length;
    agent.send({ t: 'term.mode', term, mode: 'keys' });
    assert.deepEqual(await agent.next((f) => f.t === 'term.mode', 5000, n0), { t: 'term.mode', term, mode: 'watch' });
    br.send({ t: 'input', data: Buffer.from('x').toString('base64') });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(agent.received.filter((f) => f.t === 'term.input').length, 0);
    assert.equal(br.received.filter((f) => f.t === 'mode').length, 0, 'the browser was never told keys');

    br.send({ t: 'keys', on: true });
    await br.next((f) => f.t === 'mode' && f.mode === 'keys');
    // Input keeps it alive...
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 150));
      br.send({ t: 'input', data: Buffer.from('k').toString('base64') });
    }
    assert.equal(br.received.filter((f) => f.t === 'mode' && f.mode === 'watch').length, 0);
    // ...silence ends it.
    const n1 = agent.received.length;
    assert.deepEqual(await br.next((f) => f.t === 'mode' && f.mode === 'watch', 2000), { t: 'mode', mode: 'watch' });
    assert.ok(await agent.next((f) => f.t === 'term.mode' && f.mode === 'watch', 2000, n1));
    const items = (await api(c, '/api/terminal-log')).body.items;
    assert.equal(items[0].action, 'keys_off');
    assert.equal(items[0].detail, 'idle');
    // An agent reporting watch on its own is believed.
    br.send({ t: 'keys', on: true });
    await br.next((f) => f.t === 'mode' && f.mode === 'keys', 5000, br.received.length);
    const n2 = br.received.length;
    agent.send({ t: 'term.mode', term, mode: 'watch' });
    assert.deepEqual(await br.next((f) => f.t === 'mode', 2000, n2), { t: 'mode', mode: 'watch' });
  } finally {
    await c.close();
  }
});

test('limits: 4 terminals per host, 8 per person', async () => {
  const c = await liveWith({ users: 'joe,ann' });
  try {
    await c.agent();
    await c.agent({ host: 'feng', token: FENG_TOKEN });
    await c.agent({ host: 'fawkes', token: FAWKES_TOKEN });
    const open: FakeBrowser[] = [];
    for (let i = 0; i < 4; i++) {
      const b = await c.browser();
      await b.openTerm({ host: 'pyra', tmux: 'demo' });
      open.push(b);
    }
    const fifth = await c.browser();
    await assert.rejects(fifth.openTerm({ host: 'pyra', tmux: 'demo' }), /too_many/);
    // Another person (another sub) is held to the host limit too.
    c.prov!.user.sub = 'dev-ann';
    c.prov!.user.preferred_username = 'ann';
    const other = await c.signIn();
    const b2 = await c.browser({ cookie: other });
    await assert.rejects(b2.openTerm({ host: 'pyra', tmux: 'demo' }), /too_many/);
    for (let i = 0; i < 4; i++) {
      const b = await c.browser();
      await b.openTerm({ host: 'feng', tmux: 'demo' });
      open.push(b);
    }
    const ninth = await c.browser();
    await assert.rejects(ninth.openTerm({ host: 'fawkes', tmux: 'demo' }), /too_many/);
    const b3 = await c.browser({ cookie: other });
    await b3.openTerm({ host: 'fawkes', tmux: 'demo' });
    // Closing one makes room again.
    open[0].send({ t: 'close' });
    await open[0].closed();
    await waitUntil(() => stats(c).terms === 8);
    const again = await c.browser();
    await again.openTerm({ host: 'pyra', tmux: 'demo' });
  } finally {
    await c.close();
  }
});

test('limits: input frames up to 4096 bytes pass; larger, bad sizes and malformed frames close that terminal on both sides', async () => {
  const c = await liveWith();
  try {
    const { agent, br, term } = await openOne(c);
    br.send({ t: 'keys', on: true });
    await br.next((f) => f.t === 'mode' && f.mode === 'keys');
    br.send({ t: 'input', data: Buffer.alloc(4096, 97).toString('base64') });
    await waitUntil(() => (agent.inputs.get(term) ?? '').length === 4096);
    br.send({ t: 'input', data: Buffer.alloc(4097, 97).toString('base64') });
    const err = await br.next((f) => f.t === 'error');
    assert.equal(err.code, 'bad_request');
    await br.closed();
    assert.equal(br.closeCode, 1008);
    assert.deepEqual(await agent.next((f) => f.t === 'term.close'), { t: 'term.close', term, reason: 'browser_error' });
    assert.equal((agent.inputs.get(term) ?? '').length, 4096);

    for (const bad of [
      { t: 'resize', cols: 501, rows: 24 },
      { t: 'resize', cols: 80, rows: 1 },
      { t: 'what' },
      'not json',
      { t: 'open', session_id: SID, cols: 80, rows: 24 },
    ]) {
      const b = await c.browser();
      await b.openTerm({ host: 'pyra', tmux: 'demo' });
      b.send(bad);
      await b.closed();
      assert.equal(b.closeCode, 1008, JSON.stringify(bad));
    }
    for (const size of [{ cols: 1, rows: 24 }, { cols: 80, rows: 501 }]) {
      const b = await c.browser();
      b.send({ t: 'open', host: 'pyra', tmux: 'demo', ...size });
      await b.closed();
      assert.equal(b.closeCode, 1008);
    }
    const edge = await c.browser();
    const o = await edge.openTerm({ host: 'pyra', tmux: 'demo', cols: 500, rows: 2 });
    assert.equal(o.cols, 500);
    await waitUntil(() => stats(c).terms === 1);
  } finally {
    await c.close();
  }
});

test('agent: malformed frames are ignored and counted; the 20th closes the connection', async () => {
  const c = await liveWith();
  try {
    const a = await c.agent();
    for (let i = 0; i < 19; i++) a.send(i % 2 ? 'garbage' : { t: 'term.mode', term: 'x', mode: 'root' });
    a.sendInventory([{ name: 'still-works', cwd: '/x' }]);
    await waitUntil(() => {
      return c.logs.some((l) => l.includes('(19/20)'));
    });
    const inv = await api(c, '/api/inventory');
    assert.equal(inv.body.hosts[0].tmux[0].name, 'still-works');
    assert.equal(a.ws.readyState, WebSocket.OPEN);
    a.send('{}');
    await a.closed();
    assert.equal(a.closeCode, 1008);
    // Frames for terminals the hub does not know are not malformed, but anything left open there is told to close.
    const b = await c.agent();
    b.send({ t: 'term.data', term: 'ghost', data: '' });
    assert.deepEqual(await b.next((f) => f.t === 'term.close'), { t: 'term.close', term: 'ghost', reason: 'unknown_term' });
    assert.ok(!c.logs.some((l) => l.includes('(1/20)') && c.logs.indexOf(l) > c.logs.findIndex((x) => x.includes('closed after 20'))));
  } finally {
    await c.close();
  }
});

// ---- clean-up: every way a terminal ends --------------------------------------------------

async function gone(c: LiveCtx): Promise<void> {
  await waitUntil(() => stats(c).terms === 0);
}

test('clean-up: the browser socket closes -> the agent is told, nothing left', async () => {
  const c = await liveWith();
  try {
    const { agent, br, term } = await openOne(c);
    br.ws.terminate();
    assert.deepEqual(await agent.next((f) => f.t === 'term.close'), { t: 'term.close', term, reason: 'browser_closed' });
    await gone(c);
    assert.equal(agent.terms.size, 0);
    const items = (await api(c, '/api/terminal-log')).body.items;
    assert.equal(items[0].action, 'close');
    assert.equal(items[0].detail, 'browser_closed');
  } finally {
    await c.close();
  }
});

test('clean-up: the agent socket closes -> the browser gets exit agent_disconnected and is closed; pending transcripts fail', async () => {
  const c = await liveWith();
  try {
    const { agent, br } = await openOne(c, { silentTranscripts: true });
    const pending = api(c, `/api/sessions/${SID}/transcript`);
    await agent.next((f) => f.t === 'req');
    agent.ws.terminate();
    assert.deepEqual(await br.next((f) => f.t === 'exit'), { t: 'exit', reason: 'agent_disconnected' });
    await br.closed();
    const r = await pending;
    assert.equal(r.status, 503);
    assert.deepEqual(r.body, { error: 'agent_offline' });
    await gone(c);
    assert.deepEqual({ ...stats(c), sockets: 0 }, { agents: 0, terms: 0, sockets: 0, pending: 0 });
  } finally {
    await c.close();
  }
});

test('clean-up: a new connection from the same host replaces the old one; its terminals end on both sides', async () => {
  const c = await liveWith();
  try {
    const { agent, br, term } = await openOne(c);
    const fresh = await c.agent();
    assert.deepEqual(await agent.next((f) => f.t === 'term.close'), { t: 'term.close', term, reason: 'agent_replaced' });
    await agent.closed();
    assert.equal(agent.closeCode, 4001);
    assert.deepEqual(await br.next((f) => f.t === 'exit'), { t: 'exit', reason: 'agent_replaced' });
    await br.closed();
    await gone(c);
    assert.equal(stats(c).agents, 1);
    // The new connection serves.
    const b2 = await c.browser();
    await b2.openTerm({ session_id: SID });
    assert.ok(await fresh.next((f) => f.t === 'term.open'));
    const h = await api(c, '/api/hosts');
    assert.equal(h.body.hosts[0].agent.connected, true);
  } finally {
    await c.close();
  }
});

test('clean-up: logout ends the terminals of that sign-in session (and not of another session)', async () => {
  const c = await liveWith();
  try {
    const { agent, br, term } = await openOne(c);
    const other = await c.signIn();
    const theirs = await c.browser({ cookie: other });
    await theirs.openTerm({ session_id: SID });
    const out = await httpReq(c.base, '/auth/logout', { method: 'POST', headers: { Cookie: c.cookie, 'X-Bridge-Action': 'logout', Origin: LIVE_PUBLIC } });
    assert.equal(out.status, 200);
    assert.deepEqual(await br.next((f) => f.t === 'exit'), { t: 'exit', reason: 'signed_out' });
    await br.closed();
    assert.deepEqual(await agent.next((f) => f.t === 'term.close' && f.term === term), { t: 'term.close', term, reason: 'signed_out' });
    await waitUntil(() => stats(c).terms === 1);
    assert.equal(theirs.ws.readyState, WebSocket.OPEN);
    assert.equal(await FakeBrowser.status(c.base, { cookie: c.cookie }), 401, 'the old cookie no longer opens one');
  } finally {
    await c.close();
  }
});

test('clean-up: an expired sign-in session ends its terminals within the check interval', async () => {
  let clock = Date.now();
  const c = await liveWith({ app: { now: () => clock, sessionCheckMs: 50 } });
  try {
    const { agent, br, term } = await openOne(c);
    clock += 30 * 86400_000;
    assert.deepEqual(await br.next((f) => f.t === 'exit'), { t: 'exit', reason: 'signed_out' });
    await br.closed();
    assert.deepEqual(await agent.next((f) => f.t === 'term.close'), { t: 'term.close', term, reason: 'signed_out' });
    await gone(c);
  } finally {
    await c.close();
  }
});

test('clean-up: term.exit from the agent -> the browser gets exit and is closed; no term.close back', async () => {
  const c = await liveWith();
  try {
    const { agent, br, term } = await openOne(c);
    agent.exit(term, 'session_killed');
    assert.deepEqual(await br.next((f) => f.t === 'exit'), { t: 'exit', reason: 'session_killed' });
    await br.closed();
    await gone(c);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(agent.received.filter((f) => f.t === 'term.close').length, 0);
    // Late data for it is dropped quietly (no malformed count).
    agent.data(term, 'late');
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(!c.logs.some((l) => l.includes('malformed')));
  } finally {
    await c.close();
  }
});

test('clean-up: app.close() ends terminals on both sides, closes every socket and resolves', async () => {
  const c = await liveWith();
  const { agent, br, term } = await openOne(c);
  const idle = await c.browser();
  const t0 = Date.now();
  await c.app.close();
  assert.ok(Date.now() - t0 < 3000);
  await br.closed();
  await idle.closed();
  await agent.closed();
  assert.deepEqual(br.received.find((f) => f.t === 'exit'), { t: 'exit', reason: 'hub_shutdown' });
  assert.ok(agent.received.some((f) => f.t === 'term.close' && f.term === term && f.reason === 'hub_shutdown'));
  assert.equal(agent.closeCode, 1001);
  await c.prov?.close();
});

test('time-outs: term.open the agent never answers, a browser that never opens, an agent that stops answering pings', async () => {
  const c = await liveWith({ app: { liveTimings: { openMs: 200, pingMs: 50, silenceMs: 300 } } });
  try {
    await hook(c.base, SID);
    const agent = await c.agent({ silentOpen: true });
    const br = await c.browser();
    br.send({ t: 'open', session_id: SID, cols: 80, rows: 24 });
    const e = await br.next((f) => f.t === 'error');
    assert.equal(e.code, 'timeout');
    await br.closed();
    const open = await agent.next((f) => f.t === 'term.open');
    assert.deepEqual(await agent.next((f) => f.t === 'term.close'), { t: 'term.close', term: open.term, reason: 'open_timeout' });
    // A late answer is told to close.
    const n = agent.received.length;
    agent.send({ t: 'term.opened', term: open.term, pane: '%0', cols: 80, rows: 24, snapshot: '' });
    await agent.next((f) => f.t === 'term.close', 2000, n);

    const lazy = await c.browser();
    await lazy.closed();
    assert.equal(lazy.received[0]?.code, 'timeout');
    await gone(c);

    // No pong for longer than the silence limit: dropped.
    const raw = new WebSocket(c.base.replace('http', 'ws') + '/agent', 'bridge-agent.v1', {
      headers: { Authorization: `Bearer ${FENG_TOKEN}`, 'X-Bridge-Host': 'feng' },
      autoPong: false,
    } as any);
    raw.on('error', () => {});
    await new Promise((r) => raw.once('open', r));
    const code = await new Promise<number>((r) => raw.once('close', (k) => r(k)));
    assert.equal(code, 1006, 'terminated, not closed politely');
    assert.equal(agent.ws.readyState, WebSocket.OPEN, 'the answering agent stays');
  } finally {
    await c.close();
  }
});

// ---- transcripts ----------------------------------------------------------------------------

test('transcript: relayed to the host agent; found false; paging; refusals; time-out; only a log line', async () => {
  const c = await liveWith({ app: { liveTimings: { transcriptMs: 200 } } });
  try {
    await hook(c.base, SID);
    assert.deepEqual((await api(c, `/api/sessions/${SID}/transcript`)).body, { error: 'agent_offline' });
    const agent = await c.agent({ transcripts: { [SID]: DEFAULT_TRANSCRIPT } });
    let r = await api(c, `/api/sessions/${SID}/transcript`);
    assert.equal(r.status, 200);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.deepEqual(r.body, { found: true, items: DEFAULT_TRANSCRIPT, next: 4, more: false, first: 1 });
    assert.deepEqual(await agent.next((f) => f.t === 'req'), { t: 'req', id: agent.received.find((f) => f.t === 'req').id, op: 'transcript.read', session_id: SID, after: null, limit: 100 });
    r = await api(c, `/api/sessions/${SID}/transcript?after=1&limit=2`);
    assert.deepEqual(r.body.items.map((x: any) => x.i), [2, 3]);
    assert.equal(r.body.next, 3);
    assert.equal(r.body.more, true);
    assert.equal(r.body.first, 2);
    // Backwards: the page ending before line 4, passed to the agent as `before`.
    let n = agent.received.length;
    r = await api(c, `/api/sessions/${SID}/transcript?before=4&limit=2`);
    assert.deepEqual(r.body.items.map((x: any) => x.i), [2, 3]);
    assert.equal(r.body.first, 2);
    const req = await agent.next((f) => f.t === 'req', 2000, n);
    assert.equal(req.before, 4);
    assert.equal(req.after, null);
    r = await api(c, `/api/sessions/${SID}/transcript?before=${r.body.first}`);
    assert.deepEqual(r.body.items.map((x: any) => x.i), [1]);
    for (const q of ['?limit=0', '?limit=201', '?after=-1', '?after=x', '?after=1&after=2', '?before=-1', '?before=x', '?before=1&before=2', '?after=1&before=3']) {
      assert.equal((await api(c, `/api/sessions/${SID}/transcript${q}`)).status, 400, q);
    }
    assert.equal((await api(c, '/api/sessions/nope/transcript')).status, 404);
    assert.equal((await api(c, `/api/sessions/${SID}/transcript`, { Authorization: `Bearer ${PYRA_TOKEN}` })).status, 403);
    assert.equal((await api(c, `/api/sessions/${SID}/transcript`, {})).status, 401);
    // A session the agent has no file for.
    await hook(c.base, SID2);
    r = await api(c, `/api/sessions/${SID2}/transcript`);
    assert.deepEqual(r.body, { found: false, items: [], next: null, more: false, first: null });
    // An id the agent's path rule would refuse is not sent.
    await hook(c.base, 'not-a-uuid!');
    assert.equal((await api(c, '/api/sessions/not-a-uuid!/transcript')).status, 400);
    assert.ok(c.logs.some((l) => l === `transcript: joe read pyra ${SID}`));
    n = agent.received.length;
    await api(c, `/api/sessions/${SID}/transcript`);
    assert.ok(!('before' in (await agent.next((f) => f.t === 'req', 2000, n))), 'before only when asked for');

    // Time-out.
    await agent.close();
    await c.agent({ silentTranscripts: true });
    const t0 = Date.now();
    r = await api(c, `/api/sessions/${SID}/transcript`);
    assert.equal(r.status, 504);
    assert.deepEqual(r.body, { error: 'agent_timeout' });
    assert.ok(Date.now() - t0 < 2000);
    await waitUntil(() => stats(c).pending === 0);
    // No transcripts cap.
    await c.agent({ caps: ['inventory', 'terminals'] });
    assert.equal((await api(c, `/api/sessions/${SID}/transcript`)).status, 403);
  } finally {
    await c.close();
  }
});

// ---- never log or store data --------------------------------------------------------------------

test('terminal data and transcript text appear in no log line and nowhere in the database files', async () => {
  const SECRET = 'S3CRET-correct-horse-battery-staple-4711';
  const c = await liveWith();
  let dataDir = '';
  try {
    dataDir = c.dataDir;
    const transcript = [{ i: 1, ts: null, role: 'assistant' as const, kind: 'text' as const, tool: null, text: `the password is ${SECRET}`, truncated: false }];
    const { agent, br, term } = await openOne(c, { transcripts: { [SID]: transcript } });
    agent.data(term, `prompt ${SECRET}\r\n`);
    await br.next((f) => f.t === 'data');
    br.send({ t: 'keys', on: true });
    await br.next((f) => f.t === 'mode' && f.mode === 'keys');
    br.send({ t: 'input', data: Buffer.from(`${SECRET}\r`).toString('base64') });
    await waitUntil(() => (agent.inputs.get(term) ?? '').includes(SECRET));
    const r = await api(c, `/api/sessions/${SID}/transcript`);
    assert.ok(r.raw.includes(SECRET), 'the transcript reached the person');
    br.send({ t: 'close' });
    await br.closed();
    await gone(c);
  } finally {
    await c.close();
  }
  for (const l of c.logs) assert.ok(!l.includes(SECRET), `leaked into a log line: ${l}`);
  for (const f of fs.readdirSync(dataDir)) {
    const buf = fs.readFileSync(path.join(dataDir, f));
    assert.ok(!buf.includes(SECRET), `leaked into ${f}`);
    assert.ok(!buf.includes(Buffer.from(SECRET).toString('base64')), `leaked (base64) into ${f}`);
  }
});

test('transcript: more and first are relayed only when the agent sends them, and must have the right types', async () => {
  const c = await liveWith({ app: { liveTimings: { transcriptMs: 300 } } });
  try {
    await hook(c.base, SID);
    const agent = await c.agent({ silentTranscripts: true });
    const ask = async (reply: (id: string) => unknown) => {
      const n = agent.received.length;
      const p = api(c, `/api/sessions/${SID}/transcript`);
      const req = await agent.next((f) => f.t === 'req', 2000, n);
      agent.send(reply(req.id));
      return p;
    };
    let r = await ask((id) => ({ t: 'res', id, ok: true, found: true, items: [], next: null }));
    assert.deepEqual(r.body, { found: true, items: [], next: null }, 'omitted when absent');
    r = await ask((id) => ({ t: 'res', id, ok: true, found: true, items: [], next: 7, more: true, first: null }));
    assert.deepEqual(r.body, { found: true, items: [], next: 7, more: true, first: null });
    r = await ask((id) => ({ t: 'res', id, ok: true, found: true, items: [], next: 7, more: 'yes' }));
    assert.equal(r.status, 504, 'a malformed reply is ignored');
    r = await ask((id) => ({ t: 'res', id, ok: true, found: true, items: [], next: 7, first: -2 }));
    assert.equal(r.status, 504);
  } finally {
    await c.close();
  }
});

test('terminal: pane size changes are forwarded as size (2..500) and remembered', async () => {
  const c = await liveWith();
  try {
    const { agent, br, term } = await openOne(c);
    agent.size(term, 120, 40);
    assert.deepEqual(await br.next((f) => f.t === 'size'), { t: 'size', cols: 120, rows: 40 });
    const n = br.received.length;
    agent.size(term, 501, 40);
    agent.size(term, 80, 1);
    agent.size(term, 132, 50);
    assert.deepEqual(await br.next((f) => f.t === 'size', 2000, n), { t: 'size', cols: 132, rows: 50 }, 'out-of-range sizes are not forwarded');
    assert.equal(br.received.filter((f) => f.t === 'size').length, 2);
    const t = (c.app.live as any).terms.get(term);
    assert.equal(t.cols, 132);
    assert.equal(t.rows, 50);
    assert.ok(!c.logs.some((l) => l.includes('malformed')));
  } finally {
    await c.close();
  }
});
