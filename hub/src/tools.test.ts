// Increment 2.2, the hub (docs/PHASE2.md section 9): the agents' report and ask
// tools. A fake MCP server client (src/fake-mcp.ts) and a fake person.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as crypto from 'node:crypto';
import { startLive, LiveCtx, httpReq, waitUntil, post, E, LIVE_PUBLIC, PYRA_TOKEN, FENG_TOKEN, SHARED_TOKEN, tmp } from './testkit';
import { reportBody, askBody, postReport, postAsk, pollAsk, goneAsk, runAsk, resultText, Conn } from './fake-mcp';
import { parseReport, parseAsk, parseAnswer } from './tools';
import type { AppOptions } from './app';

const SID = '0123abcd-0000-4000-8000-00000000a001';
const SID2 = '0123abcd-0000-4000-8000-00000000a002';
const FAST = { holdMs: 300, goneMs: 800, joinMs: 2000 };

async function start(o: { signin?: boolean; timings?: Partial<typeof FAST>; app?: Partial<AppOptions> } = {}): Promise<LiveCtx> {
  return startLive({ signin: o.signin, app: { toolTimings: { ...FAST, ...(o.timings ?? {}) }, ...(o.app ?? {}) } });
}

function conn(c: LiveCtx, host = 'pyra', token?: string): Conn {
  return { base: c.base, host, token: token ?? (host === 'feng' ? FENG_TOKEN : PYRA_TOKEN) };
}

function event(c: LiveCtx, sid: string, name: string, extra: Record<string, unknown> = {}, host = 'pyra') {
  return post(c.base, E(sid, name, extra), { Authorization: `Bearer ${host === 'feng' ? FENG_TOKEN : PYRA_TOKEN}`, 'X-Bridge-Host': host });
}

async function get(c: LiveCtx, p: string, headers: Record<string, string> = { Cookie: c.cookie }) {
  const r = await httpReq(c.base, p, { headers });
  return { status: r.status, raw: r.body, body: r.body ? JSON.parse(r.body) : null };
}

function act(c: LiveCtx, p: string, action: string, body: unknown = {}, headers: Record<string, string> = {}) {
  return httpReq(c.base, p, {
    method: 'POST',
    headers: { Cookie: c.cookie, 'X-Bridge-Action': action, Origin: LIVE_PUBLIC, 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function answer(c: LiveCtx, id: string, body: unknown, headers: Record<string, string> = {}) {
  return act(c, `/api/asks/${id}/answer`, 'answer', body, headers);
}

const HOST = { Authorization: `Bearer ${PYRA_TOKEN}` };

async function sessionOf(c: LiveCtx, headers: Record<string, string>, sid = SID, p = '/api/sessions') {
  const r = await get(c, p, headers);
  return { raw: r.raw, all: r.body, s: r.body.sessions.find((x: any) => x.id === sid) };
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

// ---- validation ---------------------------------------------------------------------------

test('report and ask bodies: the limits of 8.2 and 8.3 re-checked; over-long is refused, never cut', () => {
  const r = reportBody({ session_id: SID });
  assert.ok(parseReport(JSON.stringify(r)));
  assert.ok(parseReport(JSON.stringify({ ...r, artifacts: undefined, next: undefined })), 'artifacts and next are optional');
  assert.ok(parseReport(JSON.stringify({ ...r, session_id: null, tool_use_id: 'toolu_1' })));
  assert.ok(parseReport(JSON.stringify({ ...r, title: 'x'.repeat(120), summary: 'y'.repeat(2000), next: 'z'.repeat(500) })));
  const artifacts20 = Array.from({ length: 20 }, (_, i) => ({ path: `/p/${i}`, what: 'w'.repeat(200) }));
  assert.ok(parseReport(JSON.stringify({ ...r, artifacts: artifacts20 })));
  for (const [name, b] of [
    ['v', { ...r, v: 2 }],
    ['kind', { ...r, kind: 'fyi' }],
    ['title empty', { ...r, title: '' }],
    ['title 121', { ...r, title: 'x'.repeat(121) }],
    ['summary 2001', { ...r, summary: 'x'.repeat(2001) }],
    ['next 501', { ...r, next: 'x'.repeat(501) }],
    ['21 artifacts', { ...r, artifacts: [...artifacts20, { path: '/x', what: '' }] }],
    ['artifact path 1001', { ...r, artifacts: [{ path: 'x'.repeat(1001), what: '' }] }],
    ['artifact what 201', { ...r, artifacts: [{ path: '/x', what: 'x'.repeat(201) }] }],
    ['artifact extra key', { ...r, artifacts: [{ path: '/x', what: '', open: true }] }],
    ['session_id missing', { ...r, session_id: undefined }],
    ['label missing', { ...r, label: undefined }],
    ['tool_use_id number', { ...r, tool_use_id: 3 }],
  ] as Array<[string, unknown]>) {
    assert.equal(parseReport(JSON.stringify(b)), null, name);
  }
  const a = askBody({ session_id: SID });
  assert.ok(parseAsk(JSON.stringify(a)));
  assert.ok(parseAsk(JSON.stringify({ ...a, options: undefined })), 'options absent');
  assert.ok(parseAsk(JSON.stringify({ ...a, question: 'q'.repeat(500), context: 'c'.repeat(4000) })));
  const opt = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `o${i}`, description: 'd' }));
  assert.ok(parseAsk(JSON.stringify({ ...a, options: opt(6) })));
  assert.ok(parseAsk(JSON.stringify({ ...a, options: [{ label: 'x'.repeat(80), description: 'y'.repeat(300) }, { label: 'b' }] })));
  for (const [name, b] of [
    ['id not a uuid', { ...a, id: 'abc' }],
    ['question empty', { ...a, question: '' }],
    ['question 501', { ...a, question: 'x'.repeat(501) }],
    ['context 4001', { ...a, context: 'x'.repeat(4001) }],
    ['one option', { ...a, options: opt(1) }],
    ['seven options', { ...a, options: opt(7) }],
    ['label 81', { ...a, options: [{ label: 'x'.repeat(81) }, { label: 'b' }] }],
    ['description 301', { ...a, options: [{ label: 'a', description: 'x'.repeat(301) }, { label: 'b' }] }],
    ['option extra key', { ...a, options: [{ label: 'a', value: 1 }, { label: 'b' }] }],
  ] as Array<[string, unknown]>) {
    assert.equal(parseAsk(JSON.stringify(b)), null, name);
  }
  assert.deepEqual(parseAnswer('{"option":1,"text":null}'), { option: 1, text: null });
  assert.deepEqual(parseAnswer('{"option":0,"text":""}'), { option: 0, text: null }, 'empty text counts as none');
  assert.deepEqual(parseAnswer('{"text":"mine"}'), { option: null, text: 'mine' });
  for (const b of ['{}', '{"option":null,"text":null}', '{"text":""}', '{"option":-1}', '{"option":"1"}', `{"text":"${'x'.repeat(4001)}"}`, '{"option":0,"extra":1}', 'nope']) {
    assert.equal(parseAnswer(b), null, b.slice(0, 40));
  }
});

// ---- off, auth, isolation ----------------------------------------------------------------------

test('sign-in mode off: the four hook endpoints answer {"state":"off"} and store nothing; the person API is 403', async () => {
  const c = await start({ signin: false });
  try {
    const k = conn(c);
    const id = askBody({ session_id: SID }).id;
    assert.deepEqual(await postReport(k, reportBody({ session_id: SID })), { status: 200, body: { state: 'off' } });
    assert.deepEqual(await postAsk(k, askBody({ session_id: SID }, { id })), { status: 200, body: { state: 'off' } });
    assert.deepEqual((await pollAsk(k, id)).body, { state: 'off' });
    assert.deepEqual((await goneAsk(k, id)).body, { state: 'off' });
    assert.equal((await postReport({ ...k, token: 'nope-0123456789abcdefghijkl' }, {})).status, 401);
    assert.equal(c.app.tools.stats().pending, 0);
    for (const p of ['/api/reports', '/api/asks']) assert.deepEqual((await get(c, p, {})).body, { error: 'sign_in_required' });
    for (const p of [`/api/asks/${id}/answer`, '/api/reports/x/read', '/api/reports/read-all']) {
      const r = await httpReq(c.base, p, { method: 'POST', headers: { 'X-Bridge-Action': 'answer', Origin: LIVE_PUBLIC }, body: '{}' });
      assert.equal(r.status, 403, p);
    }
    const s = await get(c, '/api/sessions', {});
    assert.ok(!s.raw.includes('"report"') && !s.raw.includes('"ask"'));
  } finally {
    await c.close();
  }
});

test('hook endpoints: own host token, matching X-Bridge-Host; ids seen only by their host (404 identical to unknown); 64 KB cap while reading', async () => {
  const c = await start({ timings: { holdMs: 2000, goneMs: 5000 } });
  try {
    const k = conn(c);
    const body = askBody({ session_id: SID });
    assert.equal((await postAsk({ ...k, token: '' }, body)).status, 401);
    assert.equal((await postAsk({ ...k, token: SHARED_TOKEN }, body)).status, 403);
    assert.equal((await postReport({ ...k, token: FENG_TOKEN }, reportBody({ session_id: SID }))).status, 403);
    assert.equal((await pollAsk(k, body.id)).status, 404, 'not created yet');
    assert.deepEqual((await postAsk(k, body)).body, { state: 'pending', id: body.id });
    const feng = conn(c, 'feng');
    const unknown = await pollAsk(feng, crypto.randomUUID());
    assert.deepEqual(await pollAsk(feng, body.id), unknown);
    assert.deepEqual(unknown, { status: 404, body: { error: 'not_found' } });
    assert.deepEqual(await goneAsk(feng, body.id), unknown);
    assert.deepEqual(await postAsk(feng, body), unknown, 'the same id from another host is refused like a foreign id');
    assert.equal((await pollAsk(k, 'not-a-uuid')).status, 404);
    assert.equal(c.app.tools.stats().pending, 1);
    assert.equal((await postAsk(k, { ...askBody({ session_id: SID }), id: 'abc' })).status, 400);
    assert.equal((await postReport(k, { ...reportBody({ session_id: SID }), summary: 'x'.repeat(70 * 1024) })).status, 413);
    // Chunked, never finished: refused once 64 KB have arrived.
    const u = new URL(c.base);
    const status = await new Promise<number>((resolve, reject) => {
      const r = http.request(
        { host: u.hostname, port: u.port, path: '/hooks/report', method: 'POST', headers: { Authorization: `Bearer ${PYRA_TOKEN}`, 'X-Bridge-Host': 'pyra', 'Transfer-Encoding': 'chunked' } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      r.on('error', reject);
      r.write('{"v":1,"pad":"');
      for (let i = 0; i < 5; i++) r.write('y'.repeat(16 * 1024));
    });
    assert.equal(status, 413);
    assert.equal((await pollAsk(k, body.id, undefined)).body.state, 'pending');
  } finally {
    await c.close();
  }
});

// ---- who sees what ------------------------------------------------------------------------------

test('nothing changes without a report or question; with them, persons get the text and host tokens only the count', async () => {
  const c = await start({ timings: { holdMs: 5000, goneMs: 20000 } });
  try {
    await event(c, SID, 'SessionStart');
    await event(c, SID, 'Stop', { last_assistant_message: 'Waiting.' }); // status done: "your turn", not blocking
    const before = { person: await get(c, '/api/waiting'), host: await get(c, '/api/waiting', HOST) };
    assert.equal(before.person.raw, before.host.raw, 'identical without any');
    assert.equal(before.person.body.blocking, 0);
    assert.equal(before.person.body.yourTurn, 1);

    let created = false;
    const pf = sseCollect(c.base, { Cookie: c.cookie }, 1500);
    const hf = sseCollect(c.base, HOST, 1500, () => {
      setTimeout(() => {
        created = true;
        void postAsk(conn(c), askBody({ session_id: SID }, { question: 'Q-TEXT?', context: 'C-TEXT' }));
        void postReport(conn(c), reportBody({ session_id: SID }, { kind: 'review', title: 'R-TITLE', summary: 'R-SUMMARY' }));
      }, 200);
    });
    const [p, h] = await Promise.all([pf, hf]);
    assert.ok(created);
    const lastPerson = JSON.parse(p.filter(([n]) => n === 'state').pop()![1]);
    const lastHost = JSON.parse(h.filter(([n]) => n === 'state').pop()![1]);
    const ps = lastPerson.sessions.find((x: any) => x.id === SID);
    assert.equal(ps.ask.question, 'Q-TEXT?');
    assert.deepEqual(Object.keys(ps.ask), ['id', 'question', 'context', 'options', 'agent', 'since']);
    assert.deepEqual(Object.keys(ps.report), ['id', 'kind', 'title', 'at', 'unread']);
    assert.equal(ps.report.title, 'R-TITLE');
    assert.equal(lastPerson.blocking, 1, 'a pending question counts as needing you');
    assert.equal(lastHost.blocking, 1, 'host readers get the count');
    assert.ok(p.some(([n, d]) => n === 'report' && JSON.parse(d).title === 'R-TITLE'), 'report event to persons');
    for (const [n, d] of h) {
      assert.notEqual(n, 'report', 'no report event on a host stream');
      for (const t of ['Q-TEXT', 'C-TEXT', 'R-TITLE', 'R-SUMMARY', '"ask"', '"report"']) assert.ok(!d.includes(t), `${t} on a host stream`);
    }
    // The same through /api/sessions and /api/waiting.
    for (const path of ['/api/sessions', '/api/waiting']) {
      const asHost = await sessionOf(c, HOST, SID, path);
      for (const t of ['Q-TEXT', 'C-TEXT', 'R-TITLE', 'R-SUMMARY', '"ask"', '"report"']) assert.ok(!asHost.raw.includes(t), `${t} in ${path} as host`);
      assert.equal(asHost.s.status, 'needs_input', 'a host token sees it as needs_input');
      assert.equal(asHost.s.needs_you, true);
      assert.equal(asHost.s.bridge_need, 'question', 'a pending question comes before a blocked report');
      assert.equal(asHost.s.detail, 'Waiting.', 'detail as Phase 1 would show it');
      const asPerson = await sessionOf(c, { Cookie: c.cookie }, SID, path);
      assert.equal(asPerson.s.ask.question, 'Q-TEXT?');
    }
    const w = await get(c, '/api/waiting', HOST);
    assert.equal(w.body.blocking, 1);
    assert.equal(w.body.yourTurn, 0);
    assert.equal(w.body.sessions[0].id, SID);
  } finally {
    await c.close();
  }
});

test('a session that is "working" or unknown to its hook still needs you while a question waits', async () => {
  const c = await start({ timings: { holdMs: 5000, goneMs: 20000 } });
  try {
    await event(c, SID, 'SessionStart');
    await event(c, SID, 'UserPromptSubmit', { prompt: 'go' });
    assert.deepEqual((await get(c, '/api/waiting', HOST)).body.sessions, [], 'working sessions are not waiting');
    const a = askBody({ session_id: SID });
    await postAsk(conn(c), a);
    const w = await get(c, '/api/waiting', HOST);
    assert.equal(w.body.blocking, 1);
    assert.deepEqual(w.body.sessions.map((x: any) => x.id), [SID]);
    assert.equal((await get(c, '/api/sessions', HOST)).body.sessions[0].status, 'needs_input');
    assert.equal((await get(c, '/api/sessions')).body.sessions[0].status, 'working', 'a person sees the hook status');
    // A question with no session: listed under its host for persons, counted on no session.
    const loose = askBody({ session_id: null });
    await postAsk(conn(c), loose);
    const list = (await get(c, '/api/asks')).body.asks;
    assert.deepEqual(list.map((x: any) => [x.id, x.host, x.session_id]), [
      [a.id, 'pyra', SID],
      [loose.id, 'pyra', null],
    ]);
    assert.equal((await get(c, '/api/asks', HOST)).status, 403);
    assert.equal((await get(c, '/api/waiting', HOST)).body.blocking, 2, 'the question with no session counts too');
    // Another host's question for this session id is not shown on it, but it is counted.
    await postAsk(conn(c, 'feng'), askBody({ session_id: SID }));
    assert.equal((await sessionOf(c, { Cookie: c.cookie })).s.ask.id, a.id);
    assert.equal((await get(c, '/api/waiting')).body.blocking, 3);
  } finally {
    await c.close();
  }
});

// ---- questions -----------------------------------------------------------------------------------

test('ask: pending at once; an answer (option + text) wakes the held poll; delivered set; a second answer 409; the poll repeats the answer', async () => {
  const c = await start({ timings: { holdMs: 5000, goneMs: 20000 } });
  try {
    await event(c, SID, 'SessionStart');
    const k = conn(c);
    const a = askBody({ session_id: SID });
    const t0 = Date.now();
    assert.deepEqual((await postAsk(k, a)).body, { state: 'pending', id: a.id });
    assert.ok(Date.now() - t0 < 1000, 'not held');
    const held = pollAsk(k, a.id);
    await waitUntil(() => c.app.tools.stats().held === 1);
    const t1 = Date.now();
    const r = await answer(c, a.id, { option: 1, text: 'but only the orders table' });
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.body), { ok: true, state: 'delivered' });
    const got = await held;
    assert.ok(Date.now() - t1 < 500);
    assert.deepEqual(got.body, { state: 'answered', answer: { text: 'but only the orders table', option: 1, by: 'joe' } });
    assert.equal(resultText(a.options as any, got.body.answer), "Joe's answer (from the Bridge): Production — but only the orders table");
    const again = await answer(c, a.id, { option: 0, text: null });
    assert.equal(again.status, 409);
    assert.deepEqual(JSON.parse(again.body), { error: 'already_answered' });
    assert.deepEqual((await pollAsk(k, a.id)).body, got.body, 'the poll repeats it');
    assert.deepEqual((await postAsk(k, a)).body, { state: 'answered', id: a.id, answer: { text: 'but only the orders table', option: 1, by: 'joe' } }, 're-POST: current state');
    assert.equal((await sessionOf(c, { Cookie: c.cookie })).s.ask, undefined, 'no longer pending');
    assert.ok(c.logs.some((l) => l.includes(`${a.id.slice(0, 8)} answer delivered`)));
  } finally {
    await c.close();
  }
});

test('ask: answered with no poll in flight waits; the next poll gets it; answer checks; concurrent answers, exactly one wins', async () => {
  const c = await start({ timings: { holdMs: 5000, goneMs: 20000 } });
  try {
    const k = conn(c);
    const a = askBody({ session_id: SID });
    await postAsk(k, a);
    assert.equal((await answer(c, a.id, { option: 2 })).status, 400, 'no such option');
    assert.equal((await answer(c, a.id, {})).status, 400);
    assert.equal((await answer(c, a.id, { text: 'x'.repeat(4001) })).status, 400);
    assert.equal((await answer(c, a.id, { option: 0 }, { Origin: '' })).status, 403);
    assert.equal((await answer(c, a.id, { option: 0 }, { 'X-Bridge-Action': 'read' })).status, 403);
    assert.equal((await answer(c, a.id, { option: 0 }, { Cookie: '', Authorization: `Bearer ${PYRA_TOKEN}` })).status, 403);
    assert.equal((await answer(c, a.id, { option: 0 }, { Cookie: '' })).status, 401);
    assert.equal((await answer(c, crypto.randomUUID(), { option: 0 })).status, 404);
    assert.deepEqual(JSON.parse((await answer(c, a.id, { text: 'staging, please' })).body), { ok: true, state: 'waiting' });
    assert.deepEqual((await pollAsk(k, a.id)).body, { state: 'answered', answer: { text: 'staging, please', option: null, by: 'joe' } });
    // No options: only text.
    const b = askBody({ session_id: SID }, { options: null });
    await postAsk(k, b);
    assert.equal((await answer(c, b.id, { option: 0 })).status, 400);
    // Concurrent.
    for (let i = 0; i < 3; i++) {
      const q = askBody({ session_id: SID });
      await postAsk(k, q);
      const rs = await Promise.all([answer(c, q.id, { option: 0 }), answer(c, q.id, { option: 1 }), answer(c, q.id, { text: 'mine' })]);
      assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409, 409]);
    }
  } finally {
    await c.close();
  }
});

test('ask ends only by SessionEnd, the server\'s /gone, or no poll for goneMs; PostToolUse, Stop, UserPromptSubmit, SubagentStop do not end it', async () => {
  const c = await start({ timings: { holdMs: 5000, goneMs: 700 } });
  try {
    const k = conn(c);
    await event(c, SID, 'SessionStart');
    const a = askBody({ session_id: SID, tool_use_id: 'toolu_keep' });
    await postAsk(k, a);
    const ac = new AbortController();
    const held = pollAsk(k, a.id, ac.signal).catch(() => null);
    await waitUntil(() => c.app.tools.stats().held === 1);
    for (const [name, extra] of [
      ['PostToolUse', { tool_name: 'mcp__bridge__ask', tool_use_id: 'toolu_keep' }],
      ['Stop', {}],
      ['UserPromptSubmit', { prompt: 'meanwhile' }],
      ['SubagentStop', { agent_id: 'sub-1' }],
      ['PermissionDenied', { tool_name: 'Bash' }],
    ] as Array<[string, Record<string, unknown>]>) {
      await event(c, SID, name, extra);
    }
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(c.app.tools.stats().pending, 1, 'still pending (a held poll keeps it past goneMs)');
    // A disconnect is not gone; the server reconnects within goneMs.
    ac.abort();
    await held;
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(c.app.tools.stats().pending, 1);
    const again = pollAsk(k, a.id);
    await waitUntil(() => c.app.tools.stats().held === 1);
    await event(c, SID, 'SessionEnd');
    assert.deepEqual((await again).body, { state: 'gone', reason: 'session_ended' });
    const late = await answer(c, a.id, { option: 0 });
    assert.equal(late.status, 410);
    assert.deepEqual(JSON.parse(late.body), { error: 'gone', reason: 'session_ended' });

    // The server's /gone.
    const b = askBody({ session_id: SID2 });
    await postAsk(k, b);
    assert.deepEqual((await goneAsk(k, b.id)).body, { state: 'gone', id: b.id, reason: 'cancelled' });
    assert.equal((await answer(c, b.id, { option: 0 })).status, 410);
    assert.deepEqual((await postAsk(k, b)).body, { state: 'gone', id: b.id, reason: 'cancelled' }, 're-POST of an ended question');

    // No poll for goneMs.
    const d = askBody({ session_id: SID2 });
    await postAsk(k, d);
    await waitUntil(() => c.app.tools.stats().pending === 0, 3000);
    assert.deepEqual((await pollAsk(k, d.id)).body, { state: 'gone', reason: 'server_gone' });
  } finally {
    await c.close();
  }
});

test('ask survives a hub restart and gets a fresh grace; a held poll is told "pending" at shutdown; answerable after', async () => {
  const dataDir = tmp();
  let c = await start({ timings: { holdMs: 50_000, goneMs: 600 }, app: { dataDir } });
  const a = askBody({ session_id: SID });
  try {
    await event(c, SID, 'SessionStart');
    await postAsk(conn(c), a);
    const held = pollAsk(conn(c), a.id);
    await waitUntil(() => c.app.tools.stats().held === 1);
    const t0 = Date.now();
    await c.close();
    assert.ok(Date.now() - t0 < 2000);
    assert.deepEqual((await held).body, { state: 'pending' });
  } catch (e) {
    await c.close();
    throw e;
  }
  await new Promise((r) => setTimeout(r, 900)); // longer than goneMs while the hub is down
  c = await start({ timings: { holdMs: 50_000, goneMs: 600 }, app: { dataDir } });
  try {
    assert.equal(c.app.tools.stats().pending, 1, 'still pending after the restart');
    assert.equal((await sessionOf(c, { Cookie: c.cookie })).s.ask.id, a.id);
    // The server re-registers (same id): harmless.
    assert.deepEqual((await postAsk(conn(c), a)).body, { state: 'pending', id: a.id });
    const held = pollAsk(conn(c), a.id);
    await waitUntil(() => c.app.tools.stats().held === 1);
    assert.equal((await answer(c, a.id, { option: 0 })).status, 200);
    assert.deepEqual((await held).body, { state: 'answered', answer: { text: null, option: 0, by: 'joe' } });
  } finally {
    await c.close();
  }
  // Fresh grace, then server_gone when nobody comes back.
  const b = askBody({ session_id: SID2 });
  c = await start({ timings: { goneMs: 600 }, app: { dataDir } });
  try {
    await postAsk(conn(c), b);
  } finally {
    await c.close();
  }
  c = await start({ timings: { goneMs: 600 }, app: { dataDir } });
  try {
    assert.equal(c.app.tools.stats().pending, 1);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(c.app.tools.stats().pending, 1, 'within the fresh grace');
    await waitUntil(() => c.app.tools.stats().pending === 0, 3000);
    assert.deepEqual((await pollAsk(conn(c), b.id)).body, { state: 'gone', reason: 'server_gone' });
  } finally {
    await c.close();
  }
});

// ---- attribution -----------------------------------------------------------------------------------

test('agent attribution: joined on tool_use_id with the PreToolUse event, in either order; no match is the main agent', async () => {
  const c = await start({ timings: { holdMs: 5000, goneMs: 20000, joinMs: 3000 } });
  try {
    await event(c, SID, 'SessionStart');
    const k = conn(c);
    // Event first.
    await event(c, SID, 'PreToolUse', { tool_name: 'mcp__bridge__ask', tool_use_id: 'toolu_A', agent_id: 'sub-1', agent_type: 'general-purpose' });
    const a = askBody({ session_id: SID, tool_use_id: 'toolu_A' });
    await postAsk(k, a);
    assert.deepEqual((await sessionOf(c, { Cookie: c.cookie })).s.ask.agent, { id: 'sub-1', type: 'general-purpose' });
    await goneAsk(k, a.id);
    // Event after.
    const b = askBody({ session_id: SID, tool_use_id: 'toolu_B' });
    await postAsk(k, b);
    assert.equal((await sessionOf(c, { Cookie: c.cookie })).s.ask.agent, null);
    await event(c, SID, 'PreToolUse', { tool_name: 'mcp__bridge__ask', tool_use_id: 'toolu_B', agent_id: 'sub-2', agent_type: 'Explore' });
    assert.deepEqual((await sessionOf(c, { Cookie: c.cookie })).s.ask.agent, { id: 'sub-2', type: 'Explore' });
    await goneAsk(k, b.id);
    // A report, event after.
    const r = await postReport(k, reportBody({ session_id: SID, tool_use_id: 'toolu_C' }));
    await event(c, SID, 'PreToolUse', { tool_name: 'mcp__bridge__report', tool_use_id: 'toolu_C', agent_id: 'sub-3', agent_type: 'Plan' });
    const list = (await get(c, '/api/reports')).body.items;
    assert.equal(list[0].id, r.body.id);
    assert.deepEqual(list[0].agent, { id: 'sub-3', type: 'Plan' });
    // The main agent's event, another session's event, no event: no agent.
    await event(c, SID, 'PreToolUse', { tool_name: 'mcp__bridge__ask', tool_use_id: 'toolu_D' });
    await event(c, SID2, 'PreToolUse', { tool_name: 'mcp__bridge__ask', tool_use_id: 'toolu_E', agent_id: 'sub-9', agent_type: 'x' });
    for (const t of ['toolu_D', 'toolu_E', null]) {
      const q = askBody({ session_id: SID, tool_use_id: t });
      await postAsk(k, q);
      assert.equal((await get(c, '/api/asks')).body.asks.find((x: any) => x.id === q.id).agent, null, String(t));
      await goneAsk(k, q.id);
    }
  } finally {
    await c.close();
  }
});

// ---- reports ----------------------------------------------------------------------------------------

test('reports: stored, listed newest first with filters and paging, read and read-all; 30 an hour per session (429)', async () => {
  const c = await start();
  try {
    await event(c, SID, 'SessionStart');
    const k = conn(c);
    const ids: string[] = [];
    for (const kind of ['done', 'review', 'blocked', 'progress']) {
      const r = await postReport(k, reportBody({ session_id: SID, label: 'demo' }, { kind, title: `T-${kind}` }));
      assert.equal(r.status, 200);
      assert.equal(r.body.ok, true);
      ids.push(r.body.id);
    }
    await postReport(k, reportBody({ session_id: null }, { title: 'loose' }));
    let list = (await get(c, '/api/reports')).body.items;
    assert.deepEqual(list.map((x: any) => x.title), ['loose', 'T-progress', 'T-blocked', 'T-review', 'T-done']);
    assert.deepEqual(Object.keys(list[1]), ['id', 'host', 'session_id', 'label', 'cwd', 'agent', 'kind', 'title', 'summary', 'artifacts', 'next', 'at', 'unread']);
    assert.deepEqual(list[1].artifacts, [{ path: '/home/dev/demo/src/importer.ts', what: 'the importer' }]);
    assert.equal(list[0].session_id, null);
    assert.deepEqual((await get(c, '/api/reports?kind=review')).body.items.map((x: any) => x.title), ['T-review']);
    assert.deepEqual((await get(c, `/api/reports?session_id=${SID}&limit=2`)).body.items.map((x: any) => x.title), ['T-progress', 'T-blocked']);
    assert.deepEqual((await get(c, `/api/reports?before=${ids[2]}`)).body.items.map((x: any) => x.title), ['T-review', 'T-done']);
    for (const q of ['?kind=fyi', '?limit=0', '?limit=201', '?before=nope', '?kind=done&kind=review']) assert.equal((await get(c, '/api/reports' + q)).status, 400, q);
    assert.equal((await get(c, '/api/reports', HOST)).status, 403);
    // The session shows the latest report, unread.
    assert.deepEqual((await sessionOf(c, { Cookie: c.cookie })).s.report, { id: ids[3], kind: 'progress', title: 'T-progress', at: list[1].at, unread: true });
    // Read one: action header and Origin required.
    assert.equal((await act(c, `/api/reports/${ids[3]}/read`, 'answer')).status, 403);
    assert.equal((await act(c, `/api/reports/${ids[3]}/read`, 'read', {}, { Origin: '' })).status, 403);
    assert.equal((await act(c, `/api/reports/${ids[3]}/read`, 'read', {}, { Cookie: '', Authorization: `Bearer ${PYRA_TOKEN}` })).status, 403);
    assert.deepEqual(JSON.parse((await act(c, `/api/reports/${ids[3]}/read`, 'read')).body), { ok: true, changed: true });
    assert.deepEqual(JSON.parse((await act(c, `/api/reports/${ids[3]}/read`, 'read')).body), { ok: true, changed: false });
    assert.equal((await act(c, '/api/reports/nope/read', 'read')).status, 404);
    assert.equal((await sessionOf(c, { Cookie: c.cookie })).s.report.unread, false);
    assert.deepEqual(JSON.parse((await act(c, '/api/reports/read-all', 'read')).body), { ok: true, count: 4 });
    list = (await get(c, '/api/reports')).body.items;
    assert.ok(list.every((x: any) => !x.unread));
    // Rate limit: 30 an hour per (host, session); another session is not affected.
    for (let i = 4; i < 30; i++) assert.equal((await postReport(k, reportBody({ session_id: SID }))).status, 200);
    const over = await postReport(k, reportBody({ session_id: SID }));
    assert.deepEqual(over, { status: 429, body: { error: 'rate_limited' } });
    assert.equal((await postReport(k, reportBody({ session_id: SID2 }))).status, 200);
    assert.equal((await postReport(conn(c, 'feng'), reportBody({ session_id: SID }))).status, 200, 'per host');
  } finally {
    await c.close();
  }
});

test('a blocked report keeps its session needing you until read, or until a new prompt (it stays unread)', async () => {
  const c = await start();
  try {
    await event(c, SID, 'SessionStart');
    await event(c, SID, 'Stop');
    const k = conn(c);
    const r1 = await postReport(k, reportBody({ session_id: SID }, { kind: 'blocked', title: 'B-TITLE', summary: 'B-SUMMARY' }));
    for (const h of [{ Cookie: c.cookie }, HOST]) assert.equal((await get(c, '/api/waiting', h)).body.blocking, 1);
    const hostView = await get(c, '/api/waiting', HOST);
    assert.ok(!hostView.raw.includes('B-TITLE') && !hostView.raw.includes('"report"'));
    // 4.1: a host is told why in one word (for agent-shell's spoken sentence), a person is not sent the field.
    assert.equal(hostView.body.sessions[0].bridge_need, 'blocked');
    assert.ok(!(await get(c, '/api/sessions')).raw.includes('bridge_need'));
    await act(c, `/api/reports/${r1.body.id}/read`, 'read');
    assert.equal((await get(c, '/api/waiting', HOST)).body.blocking, 0);
    await postReport(k, reportBody({ session_id: SID }, { kind: 'blocked' }));
    assert.equal((await get(c, '/api/waiting', HOST)).body.blocking, 1);
    await event(c, SID, 'UserPromptSubmit', { prompt: 'try this' });
    assert.equal((await get(c, '/api/waiting', HOST)).body.blocking, 0);
    assert.equal((await sessionOf(c, { Cookie: c.cookie })).s.report.unread, true, 'still unread');
    // Other kinds never count.
    await event(c, SID, 'Stop');
    for (const kind of ['done', 'review', 'progress']) await postReport(k, reportBody({ session_id: SID }, { kind }));
    assert.equal((await get(c, '/api/waiting', HOST)).body.blocking, 0);
  } finally {
    await c.close();
  }
});

test('dismiss: a report is deleted for good; the session falls back to its previous report; a blocked one stops blocking; persons are told, hosts are not', async () => {
  const c = await start();
  try {
    await event(c, SID, 'SessionStart');
    await event(c, SID, 'Stop');
    const k = conn(c);
    const first = (await postReport(k, reportBody({ session_id: SID }, { kind: 'done', title: 'FIRST' }))).body.id;
    const blocked = (await postReport(k, reportBody({ session_id: SID }, { kind: 'blocked', title: 'SECRET-BLOCKED-TITLE' }))).body.id;
    const loose = (await postReport(k, reportBody({ session_id: null }, { title: 'loose' }))).body.id;
    assert.equal((await get(c, '/api/waiting', HOST)).body.blocking, 1);
    assert.equal((await sessionOf(c, { Cookie: c.cookie })).s.report.id, blocked);
    // Only a signed-in person, with the action header and the origin.
    assert.equal((await act(c, `/api/reports/${blocked}/dismiss`, 'read')).status, 403);
    assert.equal((await act(c, `/api/reports/${blocked}/dismiss`, 'dismiss', {}, { Origin: '' })).status, 403);
    assert.equal((await act(c, `/api/reports/${blocked}/dismiss`, 'dismiss', {}, { Cookie: '', Authorization: `Bearer ${PYRA_TOKEN}` })).status, 403);
    assert.equal((await get(c, '/api/reports')).body.items.length, 3, 'a refused dismiss removes nothing');
    let ok: { status: number; body: string } | undefined;
    const [hf, pf] = await Promise.all([
      sseCollect(c.base, HOST, 1200),
      sseCollect(c.base, { Cookie: c.cookie }, 1200, () => void act(c, `/api/reports/${blocked}/dismiss`, 'dismiss').then((r) => (ok = r))),
    ]);
    assert.deepEqual(JSON.parse(ok!.body), { ok: true });
    assert.deepEqual(pf.filter(([e]) => e === 'report_gone').map(([, d]) => JSON.parse(d)), [{ id: blocked }]);
    assert.equal(hf.filter(([e]) => e === 'report_gone').length, 0, 'a host token is not told');
    assert.deepEqual((await get(c, '/api/reports')).body.items.map((x: any) => x.id), [loose, first]);
    assert.equal((await get(c, '/api/waiting', HOST)).body.blocking, 0, 'the dismissed blocked report no longer blocks');
    assert.equal((await sessionOf(c, { Cookie: c.cookie })).s.report.id, first, 'the card shows the previous report');
    // Gone is gone: a second dismiss and a read are 404.
    assert.equal((await act(c, `/api/reports/${blocked}/dismiss`, 'dismiss')).status, 404);
    assert.equal((await act(c, `/api/reports/${blocked}/read`, 'read')).status, 404);
    assert.equal((await act(c, '/api/reports/nope/dismiss', 'dismiss')).status, 404);
    // A report with no session, and the last report of a session.
    assert.equal((await act(c, `/api/reports/${loose}/dismiss`, 'dismiss')).status, 200);
    assert.equal((await act(c, `/api/reports/${first}/dismiss`, 'dismiss')).status, 200);
    assert.deepEqual((await get(c, '/api/reports')).body.items, []);
    assert.ok(!(await sessionOf(c, { Cookie: c.cookie })).s.report, 'no report left on the card');
    // The log says who dismissed what, never the text.
    const lines = c.logs.filter((l) => l.includes('report dismissed'));
    assert.equal(lines.length, 3);
    assert.match(lines[0], new RegExp(`report dismissed: pyra ${blocked.slice(0, 8)} blocked by \\S+`));
    for (const l of c.logs) assert.ok(!l.includes('SECRET-BLOCKED-TITLE'), l);
  } finally {
    await c.close();
  }
});

test('retention: reports and questions older than 30 days are pruned', async () => {
  const dataDir = tmp();
  let clock = Date.now();
  let c = await start({ app: { dataDir, now: () => clock } });
  const a = askBody({ session_id: SID });
  try {
    await postReport(conn(c), reportBody({ session_id: SID }));
    await postAsk(conn(c), a);
    await answer(c, a.id, { option: 0 });
  } finally {
    await c.close();
  }
  clock += 29 * 86400_000;
  c = await start({ app: { dataDir, now: () => clock } });
  try {
    assert.equal((await get(c, '/api/reports')).body.items.length, 1);
  } finally {
    await c.close();
  }
  clock += 2 * 86400_000;
  c = await start({ app: { dataDir, now: () => clock } });
  try {
    assert.equal((await get(c, '/api/reports')).body.items.length, 0);
    assert.equal((await pollAsk(conn(c), a.id)).status, 404);
  } finally {
    await c.close();
  }
});

test('text of reports, questions, contexts and answers appears in no log line', async () => {
  const SECRET = 'S3CRET-tools-horse-battery-0815';
  const c = await start({ timings: { holdMs: 5000, goneMs: 20000 } });
  try {
    await event(c, SID, 'SessionStart');
    const k = conn(c);
    await postReport(k, reportBody({ session_id: SID }, { kind: 'blocked', title: `t ${SECRET}`, summary: `s ${SECRET}`, next: `n ${SECRET}`, artifacts: [{ path: `/x/${SECRET}`, what: SECRET }] }));
    const a = askBody({ session_id: SID }, { question: `q ${SECRET}?`, context: `c ${SECRET}`, options: [{ label: `l ${SECRET}`, description: SECRET }, { label: 'b' }] });
    const run = runAsk(k, a);
    await waitUntil(() => c.app.tools.stats().held === 1);
    await answer(c, a.id, { option: 0, text: `a ${SECRET}` });
    const done = await run;
    assert.equal(done.answer!.text, `a ${SECRET}`);
    const rp = await get(c, '/api/reports');
    assert.ok(rp.raw.includes(SECRET), 'the person reads the text');
  } finally {
    await c.close();
  }
  for (const l of c.logs) assert.ok(!l.includes(SECRET), `leaked into a log line: ${l}`);
});

// ---- follow-up: needs_you, orphans, undelivered answers --------------------------------------------

/** What agent-shell 0.1.10 counts from a payload with sessions. */
function hostCount(sessions: any[]): number {
  return sessions.filter((x) => x.status === 'needs_permission' || x.status === 'needs_input').length;
}

test('needs_you for every reader; host tokens see status needs_input with the Phase 1 detail; blocking agrees on sessions, waiting and SSE', async () => {
  const c = await start({ timings: { holdMs: 5000, goneMs: 20000 } });
  try {
    await event(c, SID, 'SessionStart');
    await event(c, SID, 'Stop', { last_assistant_message: 'Done with step one.' });
    await event(c, SID2, 'SessionStart');
    await event(c, SID2, 'UserPromptSubmit', { prompt: 'go' });
    const k = conn(c);
    const states: { host: any[]; person: any[] } = { host: [], person: [] };
    const a = askBody({ session_id: SID }, { question: 'Q-NEEDS?', context: 'C-NEEDS' });
    const b = askBody({ session_id: SID2 });
    const steps = async () => {
      await new Promise((r) => setTimeout(r, 200));
      await postAsk(k, a); // arrives
      await new Promise((r) => setTimeout(r, 300));
      await postAsk(k, b);
      await new Promise((r) => setTimeout(r, 300));
      await answer(c, a.id, { option: 0 }); // answered
      await new Promise((r) => setTimeout(r, 300));
      await goneAsk(k, b.id); // goes
    };
    const [hf, pf] = await Promise.all([sseCollect(c.base, HOST, 2200, () => void steps()), sseCollect(c.base, { Cookie: c.cookie }, 2200)]);
    for (const [n, d] of hf) if (n === 'state') states.host.push(JSON.parse(d));
    for (const [n, d] of pf) if (n === 'state') states.person.push(JSON.parse(d));
    // Every host state: blocking equals what a status-counting reader counts; no text.
    for (const st of states.host) {
      assert.equal(st.blocking, hostCount(st.sessions), JSON.stringify(st.sessions.map((x: any) => [x.status, x.needs_you])));
      const raw = JSON.stringify(st);
      for (const t of ['Q-NEEDS', 'C-NEEDS', '"ask"', '"report"']) assert.ok(!raw.includes(t));
    }
    const seen = states.host.map((st) => st.blocking);
    assert.ok(seen.includes(1) && seen.includes(2), `host blocking over time: ${seen}`);
    assert.equal(seen[seen.length - 1], 0, 'answered and gone: nothing needs you');
    const both = states.host.find((st) => st.blocking === 2)!;
    const s1 = both.sessions.find((x: any) => x.id === SID);
    assert.equal(s1.status, 'needs_input');
    assert.equal(s1.needs_you, true);
    assert.equal(s1.detail, 'Done with step one.');
    // Persons: the real hook status, needs_you, and the question.
    const pboth = states.person.find((st) => st.blocking === 2)!;
    const p1 = pboth.sessions.find((x: any) => x.id === SID);
    assert.equal(p1.status, 'done');
    assert.equal(p1.needs_you, true);
    assert.equal(p1.ask.question, 'Q-NEEDS?');
    assert.equal(pboth.sessions.find((x: any) => x.id === SID2).status, 'working');
    // After: no needs_you anywhere, statuses back.
    const after = await get(c, '/api/sessions', HOST);
    assert.ok(!after.raw.includes('needs_you'));
    assert.deepEqual(after.body.sessions.map((x: any) => x.status).sort(), ['done', 'working']);
    // /api/sessions and /api/waiting with a question pending.
    await postAsk(k, askBody({ session_id: SID }));
    for (const p of ['/api/sessions', '/api/waiting']) {
      const h = await get(c, p, HOST);
      const s = h.body.sessions.find((x: any) => x.id === SID);
      assert.deepEqual([s.status, s.needs_you, s.detail, 'ask' in s], ['needs_input', true, 'Done with step one.', false], p);
      const per = (await get(c, p)).body.sessions.find((x: any) => x.id === SID);
      assert.deepEqual([per.status, per.needs_you, 'ask' in per], ['done', true, true], p);
    }
    const w = await get(c, '/api/waiting', HOST);
    assert.equal(w.body.blocking, hostCount(w.body.sessions));
    const ss = await get(c, '/api/sessions', HOST);
    assert.equal(hostCount(ss.body.sessions), 1);
    // A blocked report does the same, and the stored status is untouched.
    await postReport(k, reportBody({ session_id: SID2 }, { kind: 'blocked' }));
    const w2 = await get(c, '/api/waiting', HOST);
    assert.equal(w2.body.blocking, 2);
    assert.equal(w2.body.blocking, hostCount(w2.body.sessions));
    assert.equal((await get(c, '/api/sessions')).body.sessions.find((x: any) => x.id === SID2).status, 'working');
  } finally {
    await c.close();
  }
});

test('a question with no session, or for a session not seen yet, is counted; the session is attached when it turns up', async () => {
  const c = await start({ timings: { holdMs: 5000, goneMs: 20000 } });
  try {
    const k = conn(c);
    const loose = askBody({ session_id: null });
    await postAsk(k, loose);
    for (const h of [HOST, { Cookie: c.cookie }]) {
      const w = await get(c, '/api/waiting', h);
      assert.equal(w.body.blocking, 1);
      assert.deepEqual(w.body.sessions, []);
    }
    const early = askBody({ session_id: SID });
    await postAsk(k, early);
    assert.equal((await get(c, '/api/waiting')).body.blocking, 2);
    // The session turns up: the question is on it, counted once.
    await event(c, SID, 'SessionStart');
    const w = await get(c, '/api/waiting');
    assert.equal(w.body.blocking, 2);
    assert.equal(w.body.sessions.length, 1);
    assert.equal(w.body.sessions[0].ask.id, early.id);
    const hw = await get(c, '/api/waiting', HOST);
    assert.equal(hw.body.sessions[0].status, 'needs_input');
    await goneAsk(k, loose.id);
    await goneAsk(k, early.id);
    assert.equal((await get(c, '/api/waiting')).body.blocking, 0);
  } finally {
    await c.close();
  }
});

test('an answer not yet delivered is handed to the first poll after a hub restart', async () => {
  const dataDir = tmp();
  let c = await start({ timings: { goneMs: 5000 }, app: { dataDir } });
  const a = askBody({ session_id: SID });
  try {
    await postAsk(conn(c), a);
    assert.deepEqual(JSON.parse((await answer(c, a.id, { option: 1, text: 'after the restart' })).body), { ok: true, state: 'waiting' });
  } finally {
    await c.close();
  }
  c = await start({ timings: { goneMs: 5000 }, app: { dataDir } });
  try {
    assert.deepEqual((await pollAsk(conn(c), a.id)).body, { state: 'answered', answer: { text: 'after the restart', option: 1, by: 'joe' } });
    assert.deepEqual((await get(c, '/api/asks')).body.undelivered, []);
  } finally {
    await c.close();
  }
});

test('an answer whose server never comes back: gone (server_gone), the answer kept and listed as undelivered, also across a restart', async () => {
  const dataDir = tmp();
  let c = await start({ timings: { goneMs: 500 }, app: { dataDir } });
  const a = askBody({ session_id: SID }, { question: 'Lost?' });
  const b = askBody({ session_id: null }, { question: 'Lost after restart?' });
  try {
    await postAsk(conn(c), a);
    await answer(c, a.id, { option: 0, text: 'this one' });
    await postAsk(conn(c), b);
    await answer(c, b.id, { text: 'that one' });
  } finally {
    await c.close();
  }
  // a and b are answered and undelivered; each gets a fresh grace at start, then goes.
  c = await start({ timings: { goneMs: 500 }, app: { dataDir } });
  try {
    await waitUntil(() => c.logs.filter((l) => l.includes('with its answer undelivered')).length === 2, 3000);
    const lost = (await get(c, '/api/asks')).body.undelivered;
    assert.equal(lost.length, 2);
    const la = lost.find((x: any) => x.id === a.id);
    assert.deepEqual(Object.keys(la), ['id', 'host', 'session_id', 'label', 'question', 'answer', 'answered_by', 'answered_at', 'reason']);
    assert.deepEqual([la.question, la.answer, la.answered_by, la.reason], ['Lost?', { text: 'this one', option: 0 }, 'joe', 'server_gone']);
    assert.deepEqual((await pollAsk(conn(c), a.id)).body, { state: 'gone', reason: 'server_gone' });
    assert.equal((await answer(c, a.id, { text: 'again' })).status, 410);
    assert.equal((await get(c, '/api/asks', HOST)).status, 403);
  } finally {
    await c.close();
  }
});

test('a server that dies while its poll is held (the connection left open, nothing after): the question still goes gone (server_gone) holdMs + goneMs later, and stops blocking', async () => {
  const c = await start({ timings: { holdMs: 300, goneMs: 500 } });
  try {
    const k = conn(c);
    await event(c, SID, 'SessionStart');
    const a = askBody({ session_id: SID });
    await postAsk(k, a);
    // One poll, answered `pending` at holdMs; then no poll ever again.
    assert.deepEqual((await pollAsk(k, a.id)).body, { state: 'pending' });
    assert.equal((await get(c, '/api/waiting')).body.blocking, 1);
    await waitUntil(() => c.app.tools.stats().pending === 0, 3000);
    assert.equal((await get(c, '/api/waiting')).body.blocking, 0);
    assert.deepEqual((await pollAsk(k, a.id)).body, { state: 'gone', reason: 'server_gone' });
  } finally {
    await c.close();
  }
});
