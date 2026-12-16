import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import { startApp, safeEqual } from './app';

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-test-'));
}

async function boot(extra: Partial<Parameters<typeof startApp>[0]> = {}, dataDir = tmp()) {
  const app = await startApp({ port: 0, dataDir, log: () => {}, ...extra });
  return { app, dataDir, base: `http://127.0.0.1:${app.port}` };
}

function post(base: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(base + '/hooks/claude', {
    method: 'POST',
    headers: { 'X-Bridge-Host': 'pyra', 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const E = (session_id: string, hook_event_name: string, extra: Record<string, unknown> = {}) => ({
  session_id, hook_event_name, cwd: '/home/joe/lattice', ...extra,
});

test('intake: 200 with an empty body, and sessions appear in the API', async () => {
  const { app, base } = await boot();
  try {
    const r = await post(base, E('a', 'UserPromptSubmit', { prompt: 'hello' }), { 'X-Bridge-Label': 'lattice/tester' });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), '');
    assert.equal(r.headers.get('content-length'), '0');
    const j = (await (await fetch(base + '/api/sessions')).json()) as { sessions: Array<Record<string, unknown>> };
    assert.equal(j.sessions.length, 1);
    assert.equal(j.sessions[0].project, 'lattice');
    assert.equal(j.sessions[0].role, 'tester');
    assert.equal(j.sessions[0].status, 'working');
    assert.equal(j.sessions[0].stale, false);
  } finally {
    await app.close();
  }
});

test('intake: every response, including errors, has an empty body', async () => {
  const { app, base } = await boot({ token: 'sekrit' });
  try {
    const auth = { Authorization: 'Bearer sekrit' };
    const cases: Array<[Promise<Response>, number]> = [
      [post(base, E('a', 'Stop')), 401],
      [post(base, E('a', 'Stop'), { Authorization: 'Bearer nope' }), 401],
      [post(base, E('a', 'Stop'), { Authorization: 'sekrit' }), 401],
      [post(base, E('a', 'Stop'), { ...auth, 'X-Bridge-Host': '' }), 400],
      [post(base, '{not json', auth), 400],
      [post(base, '[1,2]', auth), 400],
      [post(base, '"str"', auth), 400],
      [post(base, { hook_event_name: 'Stop' }, auth), 400],
      [post(base, { session_id: 'a' }, auth), 400],
      [post(base, { session_id: 5, hook_event_name: 'Stop' }, auth), 400],
      [post(base, E('a', 'TotallyUnknownEvent'), auth), 200],
      [post(base, E('a', 'Stop'), auth), 200],
      [fetch(base + '/hooks/claude', { headers: auth }), 405],
    ];
    for (const [p, code] of cases) {
      const r = await p;
      assert.equal(r.status, code);
      assert.equal(await r.text(), '');
    }
  } finally {
    await app.close();
  }
});

test('intake: missing X-Bridge-Host is 400; no token configured means no auth needed', async () => {
  const { app, base } = await boot();
  try {
    const r = await fetch(base + '/hooks/claude', { method: 'POST', body: JSON.stringify(E('a', 'Stop')) });
    assert.equal(r.status, 400);
    assert.equal(await r.text(), '');
    const ok = await post(base, E('a', 'Stop'));
    assert.equal(ok.status, 200);
  } finally {
    await app.close();
  }
});

test('intake: unknown event is stored but changes no state', async () => {
  const { app, base } = await boot();
  try {
    await post(base, E('a', 'UserPromptSubmit'));
    const before = ((await (await fetch(base + '/api/sessions')).json()) as any).sessions[0];
    await post(base, E('a', 'BrandNewEvent'));
    const after = ((await (await fetch(base + '/api/sessions')).json()) as any).sessions[0];
    assert.equal(after.status, before.status);
    assert.equal(after.status_since, before.status_since);
  } finally {
    await app.close();
  }
});

test('intake: body over 1 MB is rejected without crashing', async () => {
  const { app, base } = await boot();
  try {
    const big = JSON.stringify(E('a', 'Stop', { last_assistant_message: 'x'.repeat(1024 * 1024 + 10) }));
    let status = 0;
    try {
      const r = await post(base, big);
      status = r.status;
      assert.equal(await r.text(), '');
    } catch {
      status = -1; // connection closed early is acceptable
    }
    assert.ok(status === 413 || status === -1, `status ${status}`);
    const r2 = await post(base, E('b', 'Stop'));
    assert.equal(r2.status, 200);
  } finally {
    await app.close();
  }
});

test('read API: healthz, waiting ordering and counts', async () => {
  const { app, base } = await boot();
  try {
    assert.deepEqual(await (await fetch(base + '/healthz')).json(), { ok: true });
    await post(base, E('done1', 'Stop', { last_assistant_message: 'finished' }));
    await new Promise((r) => setTimeout(r, 15));
    await post(base, E('perm', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'make' } }));
    await new Promise((r) => setTimeout(r, 15));
    await post(base, E('work', 'UserPromptSubmit'));
    await new Promise((r) => setTimeout(r, 15));
    await post(base, E('q', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Why?' }] } }));
    const w = (await (await fetch(base + '/api/waiting')).json()) as any;
    assert.equal(w.blocking, 2);
    assert.equal(w.yourTurn, 1);
    assert.deepEqual(w.sessions.map((s: any) => s.id), ['perm', 'q', 'done1']);
    assert.equal('working' in w, false);
  } finally {
    await app.close();
  }
});

test('read token: required for read endpoints, healthz stays open, ?token= sets an HttpOnly cookie', async () => {
  const { app, base } = await boot({ readToken: 'rt' });
  try {
    assert.equal((await fetch(base + '/healthz')).status, 200);
    assert.equal((await fetch(base + '/api/sessions')).status, 401);
    assert.equal((await fetch(base + '/')).status, 401);
    assert.equal((await fetch(base + '/list/')).status, 401);
    assert.equal((await fetch(base + '/api/sessions', { headers: { Authorization: 'Bearer rt' } })).status, 200);
    const q = await fetch(base + '/api/sessions?token=rt');
    assert.equal(q.status, 200);
    const cookie = q.headers.get('set-cookie') ?? '';
    assert.match(cookie, /HttpOnly/);
    const c = await fetch(base + '/api/sessions', { headers: { Cookie: cookie.split(';')[0] } });
    assert.equal(c.status, 200);
    const redirect = await fetch(base + '/?token=rt', { redirect: 'manual' });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('location'), '/');
    // intake is not covered by the read token
    assert.equal((await post(base, E('a', 'Stop'))).status, 200);
  } finally {
    await app.close();
  }
});

test('safeEqual compares correctly', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
  assert.equal(safeEqual('', ''), true);
});

test('static: /list/ serves the Phase 0 page, blocks traversal, 404s unknown files', async () => {
  const pub = tmp();
  fs.writeFileSync(path.join(pub, 'index.html'), '<!doctype html><title>t</title>');
  const { app, base } = await boot({ publicDir: pub, uiDir: path.join(pub, 'no-ui') });
  try {
    const r = await fetch(base + '/list/');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') ?? '', /text\/html/);
    assert.equal((await fetch(base + '/list/nope.js')).status, 404);
    assert.equal((await fetch(base + '/list/..%2f..%2fetc/passwd')).status, 404);
    assert.equal((await fetch(base + '/list/%2e%2e/%2e%2e/etc/passwd')).status, 404);
    const raw = await new Promise<number>((resolve) => {
      http.get({ host: '127.0.0.1', port: app.port, path: '/list/../../etc/passwd' }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    });
    assert.equal(raw, 404);
  } finally {
    await app.close();
  }
});

test('real public/index.html is served at /list/ and makes no external requests', async () => {
  const { app, base } = await boot();
  try {
    const html = await (await fetch(base + '/list/')).text();
    assert.match(html, /Bridge/);
    assert.doesNotMatch(html, /https?:\/\//);
    for (const f of ['app.js', 'style.css']) {
      const r = await fetch(base + '/list/' + f);
      assert.equal(r.status, 200);
      const t = await r.text();
      assert.doesNotMatch(t, /https?:\/\/(?!www\.w3\.org)/);
      assert.doesNotMatch(t, /innerHTML/);
    }
  } finally {
    await app.close();
  }
});

test('persistence: sessions survive a restart', async () => {
  const dir = tmp();
  let { app, base } = await boot({}, dir);
  await post(base, E('s1', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } }), { 'X-Bridge-Label': 'tintean/lead-dev', 'X-Bridge-Host': 'feng' });
  await post(base, E('s2', 'SubagentStart', { agent_id: 'a' }));
  await post(base, E('s3', 'Stop', { last_assistant_message: 'ok' }));
  await post(base, E('s3', 'Notification', { notification_type: 'idle_prompt' }));
  const before = ((await (await fetch(base + '/api/sessions')).json()) as any).sessions;
  await app.close();

  ({ app, base } = await boot({}, dir));
  try {
    const after = ((await (await fetch(base + '/api/sessions')).json()) as any).sessions;
    const key = (l: any[]) => JSON.stringify([...l].sort((a, b) => a.id.localeCompare(b.id)));
    assert.equal(key(after), key(before));
    const s1 = after.find((s: any) => s.id === 's1');
    assert.equal(s1.status, 'needs_permission');
    assert.equal(s1.host, 'feng');
    assert.equal(s1.label, 'tintean/lead-dev');
    assert.equal(after.find((s: any) => s.id === 's2').subagents, 1);
    assert.equal(after.find((s: any) => s.id === 's3').idle, true);
    // a new event continues from the restored state
    await post(base, E('s2', 'SubagentStop', { agent_id: 'a' }));
    const s2 = ((await (await fetch(base + '/api/sessions')).json()) as any).sessions.find((s: any) => s.id === 's2');
    assert.equal(s2.subagents, 0);
    assert.ok(fs.existsSync(path.join(dir, 'bridge.db')));
  } finally {
    await app.close();
  }
});

test('events older than 14 days are pruned at startup; fresh ones stay', async () => {
  const dir = tmp();
  let t = Date.parse('2026-01-01T00:00:00Z');
  let { app, base } = await boot({ now: () => t }, dir);
  await post(base, E('old', 'Stop'));
  t += 10 * 24 * 3600 * 1000;
  await post(base, E('mid', 'Stop'));
  await app.close();
  const { DatabaseSync } = await import('node:sqlite');
  const count = () => {
    const db = new DatabaseSync(path.join(dir, 'bridge.db'));
    const n = Number((db.prepare('SELECT COUNT(*) AS n FROM events').get() as any).n);
    db.close();
    return n;
  };
  assert.equal(count(), 2);
  t += 5 * 24 * 3600 * 1000; // 'old' is now 15 days old, 'mid' 5
  ({ app, base } = await boot({ now: () => t }, dir));
  await app.close();
  assert.equal(count(), 1);
});

test('raw event JSON is truncated to 16 KB in the log', async () => {
  const dir = tmp();
  const { app, base } = await boot({}, dir);
  await post(base, E('a', 'Stop', { last_assistant_message: 'z'.repeat(100000) }));
  await app.close();
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(dir, 'bridge.db'));
  const row = db.prepare('SELECT length(raw) AS n FROM events').get() as any;
  db.close();
  assert.equal(Number(row.n), 16 * 1024);
});

async function readSse(base: string, onEvent: (name: string, data: any) => boolean): Promise<void> {
  const ac = new AbortController();
  const res = await fetch(base + '/api/events', { signal: ac.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const timeout = setTimeout(() => ac.abort(), 5000);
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
        if (name && data && onEvent(name, JSON.parse(data))) {
          ac.abort();
          return;
        }
      }
    }
  } catch (e) {
    if ((e as Error).name !== 'AbortError') throw e;
  } finally {
    clearTimeout(timeout);
  }
}

test('SSE: state on connect and again on change', async () => {
  const { app, base } = await boot();
  try {
    await post(base, E('a', 'UserPromptSubmit'));
    const seen: any[] = [];
    let posted = false;
    await readSse(base, (name, data) => {
      if (name !== 'state') return false; // `timeline` events are covered in phase1.test.ts
      seen.push(data);
      if (!posted) {
        posted = true;
        post(base, E('a', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'x' } }));
        return false;
      }
      return true;
    });
    assert.equal(seen.length, 2);
    assert.deepEqual([seen[0].blocking, seen[0].yourTurn, seen[0].working], [0, 0, 1]);
    assert.deepEqual([seen[1].blocking, seen[1].yourTurn, seen[1].working], [1, 0, 0]);
    assert.equal(seen[1].sessions[0].status, 'needs_permission');
  } finally {
    await app.close();
  }
});

test('graceful close ends SSE clients', async () => {
  const { app, base } = await boot();
  const res = await fetch(base + '/api/events');
  const reader = res.body!.getReader();
  await reader.read();
  const closing = app.close();
  const end = await Promise.race([
    (async () => { for (;;) { const { done } = await reader.read(); if (done) return 'done'; } })().catch(() => 'done'),
    new Promise((r) => setTimeout(() => r('timeout'), 3000)),
  ]);
  await closing;
  assert.equal(end, 'done');
});

test('stale sessions leave waiting counts (injected clock)', async () => {
  let t = Date.parse('2026-03-01T00:00:00Z');
  const { app, base } = await boot({ now: () => t });
  try {
    await post(base, E('a', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'x' } }));
    assert.equal(((await (await fetch(base + '/api/waiting')).json()) as any).blocking, 1);
    t += 13 * 3600 * 1000;
    const w = (await (await fetch(base + '/api/waiting')).json()) as any;
    assert.equal(w.blocking, 0);
    assert.equal(w.sessions.length, 0);
    const all = ((await (await fetch(base + '/api/sessions')).json()) as any).sessions;
    assert.equal(all[0].stale, true);
  } finally {
    await app.close();
  }
});

test('ended sessions drop from /api/sessions after 30 minutes (injected clock)', async () => {
  let t = Date.parse('2026-03-01T00:00:00Z');
  const { app, base } = await boot({ now: () => t });
  try {
    await post(base, E('a', 'SessionEnd', { reason: 'logout' }));
    assert.equal(((await (await fetch(base + '/api/sessions')).json()) as any).sessions.length, 1);
    t += 31 * 60 * 1000;
    assert.equal(((await (await fetch(base + '/api/sessions')).json()) as any).sessions.length, 0);
  } finally {
    await app.close();
  }
});

test('intake log lines carry no prompt text or tokens', async () => {
  const lines: string[] = [];
  const { app, base } = await boot({ token: 'topsecret', log: (l) => lines.push(l) });
  try {
    await post(base, E('a', 'UserPromptSubmit', { prompt: 'my private prompt' }), { Authorization: 'Bearer topsecret', 'X-Bridge-Label': 'p/r' });
    assert.equal(lines.length, 1);
    assert.match(lines[0], /pyra p\/r UserPromptSubmit -> working/);
    assert.doesNotMatch(lines.join('\n'), /private prompt|topsecret/);
  } finally {
    await app.close();
  }
});


test('X-Bridge-Time is honoured only with allowBackdate', async () => {
  const when = new Date(Date.now() - 12 * 60000).toISOString();
  for (const allow of [false, true]) {
    const { app, base } = await boot({ allowBackdate: allow });
    try {
      await post(base, E('a', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'x' } }), { 'X-Bridge-Time': when });
      const s = ((await (await fetch(base + '/api/sessions')).json()) as any).sessions[0];
      if (allow) assert.equal(s.status_since, when);
      else assert.notEqual(s.status_since, when);
    } finally {
      await app.close();
    }
  }
});

test('need_agent is persisted across a restart', async () => {
  const dir = tmp();
  let { app, base } = await boot({}, dir);
  await post(base, E('a', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'x' }, agent_id: 'sub7' }));
  await app.close();
  ({ app, base } = await boot({}, dir));
  try {
    const s = ((await (await fetch(base + '/api/sessions')).json()) as any).sessions[0];
    assert.equal(s.need_agent, 'sub7');
  } finally {
    await app.close();
  }
});

test('hosts: every accepted event records the host; BridgePing records it and nothing else', async () => {
  const t0 = Date.parse('2026-12-16T10:00:00.000Z');
  let clock = t0;
  const dataDir = tmp();
  let { app, base } = await boot({ token: 'sekrit', now: () => clock }, dataDir);
  const auth = { Authorization: 'Bearer sekrit' };
  try {
    // A ping needs the token, has an empty 200 body, and needs no session_id.
    assert.equal((await post(base, { hook_event_name: 'BridgePing' }, { 'X-Bridge-Host': 'fyre' })).status, 401);
    const r = await post(base, { hook_event_name: 'BridgePing' }, { ...auth, 'X-Bridge-Host': 'fyre' });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), '');
    clock += 60_000;
    await post(base, E('a', 'Stop'), { ...auth, 'X-Bridge-Host': 'pyra' });
    const sessions = (await (await fetch(base + '/api/sessions')).json()) as { sessions: Array<{ host: string }> };
    assert.deepEqual(sessions.sessions.map((s) => s.host), ['pyra']); // the ping made no session
    const j = (await (await fetch(base + '/api/hosts')).json()) as { hosts: unknown[] };
    assert.deepEqual(j.hosts, [
      { host: 'fyre', last_seen: '2026-12-16T10:00:00.000Z', last_kind: 'ping' },
      { host: 'pyra', last_seen: '2026-12-16T10:01:00.000Z', last_kind: 'event' },
    ]);
    // Rejected requests do not count as hearing from a host.
    await post(base, E('b', 'Stop'), { 'X-Bridge-Host': 'feng' });
    await post(base, '{bad', { ...auth, 'X-Bridge-Host': 'feng' });
    // Survives a restart, and is part of the SSE state.
    await app.close();
    ({ app, base } = await boot({ token: 'sekrit', now: () => clock }, dataDir));
    let state: any;
    await readSse(base, (_name, data) => {
      state = data;
      return true;
    });
    assert.deepEqual(state.hosts.map((h: { host: string }) => h.host), ['fyre', 'pyra']);
  } finally {
    await app.close();
  }
});

function dismiss(base: string, id: string, headers: Record<string, string> = { 'X-Bridge-Action': 'dismiss' }) {
  return fetch(base + '/api/sessions/' + encodeURIComponent(id) + '/dismiss', { method: 'POST', headers });
}

test('dismiss: ends a stuck session, logs a BridgeDismiss event, survives a restart', async () => {
  const dataDir = tmp();
  let { app, base } = await boot({}, dataDir);
  try {
    await post(base, E('a', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'x' } }), { 'X-Bridge-Label': 'lattice/dev' });
    await post(base, E('b', 'UserPromptSubmit', { prompt: 'go' }));
    assert.equal(((await (await fetch(base + '/api/waiting')).json()) as any).blocking, 1);

    const r = await dismiss(base, 'a');
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true, changed: true });
    const w = (await (await fetch(base + '/api/waiting')).json()) as any;
    assert.equal(w.blocking, 0);
    const a = ((await (await fetch(base + '/api/sessions')).json()) as any).sessions.find((s: any) => s.id === 'a');
    assert.equal(a.status, 'ended');
    assert.equal(a.end_reason, 'dismissed');

    // a stuck working row can be dismissed too; dismissing twice is harmless
    assert.equal((await dismiss(base, 'b')).status, 200);
    assert.deepEqual(await (await dismiss(base, 'b')).json(), { ok: true, changed: false });
    assert.equal((await dismiss(base, 'nope')).status, 404);

    await app.close();
    ({ app, base } = await boot({}, dataDir));
    const after = ((await (await fetch(base + '/api/sessions')).json()) as any).sessions;
    assert.equal(after.find((s: any) => s.id === 'a').end_reason, 'dismissed');

    // the session was alive after all: its next event brings it back
    await post(base, E('a', 'PostToolUse', { tool_name: 'Bash' }));
    const back = ((await (await fetch(base + '/api/sessions')).json()) as any).sessions.find((s: any) => s.id === 'a');
    assert.equal(back.status, 'working');
  } finally {
    await app.close();
  }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(dataDir, 'bridge.db'));
  const rows = db.prepare("SELECT session_id, host FROM events WHERE event = 'BridgeDismiss' ORDER BY session_id").all() as any[];
  db.close();
  assert.deepEqual(rows.map((x) => [x.session_id, x.host]), [['a', 'pyra'], ['b', 'pyra']]);
});

test('dismiss: POST only, needs X-Bridge-Action, and the read token when one is set', async () => {
  const { app, base } = await boot({ readToken: 'rt', token: 'it' });
  try {
    await post(base, E('a', 'Stop'), { Authorization: 'Bearer it' });
    const url = base + '/api/sessions/a/dismiss';
    assert.equal((await fetch(url, { headers: { Authorization: 'Bearer rt' } })).status, 405);
    assert.equal((await dismiss(base, 'a')).status, 401);
    assert.equal((await dismiss(base, 'a', { 'X-Bridge-Action': 'dismiss', Authorization: 'Bearer it' })).status, 401, 'intake token is not enough');
    // a cross-site form post carries the cookie only on same-site; without the header it is refused anyway
    assert.equal((await dismiss(base, 'a', { Authorization: 'Bearer rt' })).status, 403);
    assert.equal((await dismiss(base, 'a', { Authorization: 'Bearer rt', 'X-Bridge-Action': 'other' })).status, 403);
    const ok = await dismiss(base, 'a', { Authorization: 'Bearer rt', 'X-Bridge-Action': 'dismiss' });
    assert.equal(ok.status, 200);
  } finally {
    await app.close();
  }
});
