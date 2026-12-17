// Increment 2.1, the hub (docs/PHASE2.md sections 3.2 and 4, and the Phase 2
// safety rules): the decide hook's endpoints, the long-poll, who sees a request,
// the decision API, the ending rules, limits and the audit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as http from 'node:http';
import { startLive, LiveCtx, httpReq, waitUntil, post, E, LIVE_PUBLIC, PYRA_TOKEN, FENG_TOKEN, SHARED_TOKEN } from './testkit';
import { bashInput, questionInput, decideCall, runFakeDecide, hookOutput, HookInput } from './fake-decide';
import { parseHookRequest, parseDecisionShape, checkDecision, inputSummary } from './decide';
import type { AppOptions } from './app';

const SID = '0123abcd-0000-4000-8000-0000000000d1';
const SID2 = '0123abcd-0000-4000-8000-0000000000d2';
const FAST = { holdMs: 300, goneMs: 600, deliveredMs: 400 };

async function start(o: { signin?: boolean; timings?: Partial<typeof FAST> & { tombstoneMs?: number }; app?: Partial<AppOptions> } = {}): Promise<LiveCtx> {
  return startLive({ signin: o.signin, app: { decideTimings: { ...FAST, ...(o.timings ?? {}) }, ...(o.app ?? {}) } });
}

function token(host: string): string {
  return host === 'feng' ? FENG_TOKEN : PYRA_TOKEN;
}

/** A reporting-hook event (section 2: unchanged, posted to /hooks/claude). */
function event(c: LiveCtx, sid: string, name: string, extra: Record<string, unknown> = {}, host = 'pyra') {
  return post(c.base, E(sid, name, extra), { Authorization: `Bearer ${token(host)}`, 'X-Bridge-Host': host });
}

function call(c: LiveCtx, p: string, o: { method?: string; body?: unknown; host?: string; tok?: string; signal?: AbortSignal } = {}) {
  const host = o.host ?? 'pyra';
  return decideCall(c.base, p, { method: o.method, body: o.body, token: o.tok ?? token(host), host, signal: o.signal });
}

/** Starts the fake hook's loop for `input`; resolves when it ends. */
function hook(c: LiveCtx, input: HookInput, host = 'pyra', sessionRules = true) {
  return runFakeDecide(c.base, input, { token: token(host), host, sessionRules });
}

async function sessionsAs(c: LiveCtx, headers: Record<string, string>, p = '/api/sessions') {
  const r = await httpReq(c.base, p, { headers });
  assert.equal(r.status, 200);
  return { raw: r.body, body: JSON.parse(r.body) };
}

async function requestOf(c: LiveCtx, sid = SID): Promise<any> {
  const s = await sessionsAs(c, { Cookie: c.cookie });
  return s.body.sessions.find((x: any) => x.id === sid)?.request;
}

/** Waits until the person sees a request on `sid` (optionally a different one than `not`). */
async function waitRequest(c: LiveCtx, sid = SID, not?: string): Promise<any> {
  let r: any;
  const t0 = Date.now();
  for (;;) {
    r = await requestOf(c, sid);
    if (r && r.id !== not) return r;
    if (Date.now() - t0 > 5000) throw new Error('no request appeared');
    await new Promise((x) => setTimeout(x, 15));
  }
}

function decide(c: LiveCtx, id: string, body: unknown, headers: Record<string, string> = {}) {
  return httpReq(c.base, `/api/requests/${id}/decision`, {
    method: 'POST',
    headers: { Cookie: c.cookie, 'X-Bridge-Action': 'decide', Origin: LIVE_PUBLIC, 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const ALLOW = { behavior: 'allow', always: null, answers: null, message: null };

function stats(c: LiveCtx) {
  return c.app.decisions.stats();
}

/** Collects every SSE frame for `ms`. */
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

// ---- validation (pure) ---------------------------------------------------------------

test('hook body: validated field by field; v must be 1; suggestions strict; unknown top-level keys ignored', () => {
  const ok = bashInput(SID).body;
  assert.ok(parseHookRequest(JSON.stringify(ok)));
  assert.ok(parseHookRequest(JSON.stringify({ ...ok, later: 1 })), 'unknown top-level key');
  assert.ok(parseHookRequest(JSON.stringify(questionInput(SID).body)));
  const bad: Array<[string, unknown]> = [
    ['v 2', { ...ok, v: 2 }],
    ['v missing', { ...ok, v: undefined }],
    ['session_id empty', { ...ok, session_id: '' }],
    ['session_id long', { ...ok, session_id: 'x'.repeat(201) }],
    ['cwd number', { ...ok, cwd: 3 }],
    ['agent_id missing', { ...ok, agent_id: undefined }],
    ['agent_id empty', { ...ok, agent_id: '' }],
    ['tool_name empty', { ...ok, tool_name: '' }],
    ['tool_input array', { ...ok, tool_input: [] }],
    ['tool_input string', { ...ok, tool_input: 'ls' }],
    ['suggestions not array', { ...ok, suggestions: {} }],
    ['suggestion kind', { ...ok, suggestions: [{ kind: 'mode', text: 'x' }] }],
    ['suggestion extra key', { ...ok, suggestions: [{ kind: 'rule', text: 'x', destination: 'session' }] }],
    ['suggestion text long', { ...ok, suggestions: [{ kind: 'rule', text: 'x'.repeat(2001) }] }],
    ['suggestion text empty', { ...ok, suggestions: [{ kind: 'rule', text: '' }] }],
    ['9 suggestions', { ...ok, suggestions: Array.from({ length: 9 }, () => ({ kind: 'rule', text: 'x' })) }],
    ['can_always string', { ...ok, can_always: 'yes' }],
    ['can_always with no suggestions', { ...ok, suggestions: [], can_always: true }],
    ['question without questions', { ...questionInput(SID).body, tool_input: {} }],
    ['duplicate question texts', { ...questionInput(SID).body, tool_input: { questions: [{ question: 'Q?', options: [] }, { question: 'Q?', options: [] }] } }],
    ['option without label', { ...questionInput(SID).body, tool_input: { questions: [{ question: 'Q?', options: [{}] }] } }],
  ];
  for (const [name, b] of bad) assert.equal(parseHookRequest(JSON.stringify(b)), null, name);
  assert.equal(parseHookRequest('not json'), null);
  assert.equal(parseHookRequest('[]'), null);
  const allowed = parseHookRequest(JSON.stringify(ok))!;
  assert.equal(inputSummary(allowed), 'curl -s https://example.test/status');
  assert.equal(inputSummary(parseHookRequest(JSON.stringify(questionInput(SID).body))!), 'Which colour should the button be?');
  assert.equal(inputSummary(parseHookRequest(JSON.stringify({ ...ok, tool_input: { command: 'y'.repeat(900) } }))!).length, 500);
});

test('decision: shape is checked strictly and against its request; nothing is repaired', () => {
  const bash = parseHookRequest(JSON.stringify(bashInput(SID).body))!;
  const noAlways = parseHookRequest(JSON.stringify(bashInput(SID, { canAlways: false }).body))!;
  const q = parseHookRequest(JSON.stringify(questionInput(SID).body))!;
  const QT = 'Which colour should the button be?';
  const shape = (o: unknown) => parseDecisionShape(JSON.stringify(o));
  assert.deepEqual(shape({ behavior: 'deny' }), { behavior: 'deny', always: null, answers: null, message: null }, 'absent keys are null');
  for (const b of [{}, { behavior: 'maybe' }, { ...ALLOW, extra: 1 }, { ...ALLOW, always: -1 }, { ...ALLOW, always: 0.5 }, { ...ALLOW, always: '0' }, { ...ALLOW, answers: [] }, { ...ALLOW, answers: { a: 1 } }, { ...ALLOW, answers: { a: '' } }, { ...ALLOW, answers: { a: 'x'.repeat(2001) } }, { behavior: 'deny', message: 'x'.repeat(1001) }, { behavior: 'deny', message: 3 }]) {
    assert.equal(shape(b), null, JSON.stringify(b).slice(0, 80));
  }
  const check = (o: unknown, r = bash) => checkDecision(shape(o)!, r);
  assert.equal(check(ALLOW), null);
  assert.equal(check({ behavior: 'deny', message: 'no' }), null);
  assert.equal(check({ ...ALLOW, always: 0 }), null);
  assert.match(check({ ...ALLOW, always: 1 })!, /index the hook offered/);
  assert.match(check({ ...ALLOW, always: 0 }, noAlways)!, /does not allow always/);
  assert.match(check({ behavior: 'deny', always: 0 })!, /only for allow/);
  assert.match(check({ ...ALLOW, message: 'x' })!, /only for deny/);
  assert.match(check({ ...ALLOW, answers: { [QT]: 'Red' } })!, /only for AskUserQuestion/);
  assert.equal(check({ ...ALLOW, answers: { [QT]: 'Red' } }, q), null);
  assert.equal(check({ ...ALLOW, answers: { [QT]: 'something of my own' } }, q), null, 'free text is allowed');
  assert.match(check(ALLOW, q)!, /required/);
  assert.match(check({ ...ALLOW, answers: { 'Other?': 'Red' } }, q)!, /one entry per question/);
  assert.match(check({ ...ALLOW, answers: { [QT]: 'Red', extra: 'x' } }, q)!, /one entry per question/);
  assert.match(check({ behavior: 'deny', answers: { [QT]: 'Red' } }, q)!, /only for allow/);
  assert.equal(check({ behavior: 'deny' }, q), null);
});

test('fake hook output (3.3): always applies its own addRules entry with destination session; never setMode', () => {
  const input = bashInput(SID);
  assert.deepEqual(hookOutput(input, { ...ALLOW, always: 0 }, true), {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'allow', updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'curl -s:*' }], behavior: 'allow', destination: 'session' }] },
    },
  });
  assert.equal(hookOutput(input, { ...ALLOW, always: 0 }, false), null, 'session rules off on the host');
  assert.equal(hookOutput(input, { ...ALLOW, always: 1 }, true), null);
});

// ---- off, auth, visibility of ids ---------------------------------------------------------

test('sign-in mode off: the hook gets {"state":"off"} and nothing is stored; the decision API and log are 403', async () => {
  const c = await start({ signin: false });
  try {
    const r = await call(c, '/hooks/decide', { method: 'POST', body: bashInput(SID).body });
    assert.deepEqual(r, { status: 200, body: { state: 'off' } });
    assert.deepEqual((await call(c, '/hooks/decide/abcdefgh')).body, { state: 'off' });
    assert.equal((await call(c, '/hooks/decide', { method: 'POST', tok: 'nope-0123456789abcdefghijkl', body: {} })).status, 401);
    assert.deepEqual(stats(c), { active: 0, remembered: 0, held: 0 });
    const d = await httpReq(c.base, '/api/requests/abc/decision', { method: 'POST', headers: { 'X-Bridge-Action': 'decide', Origin: LIVE_PUBLIC }, body: '{}' });
    assert.equal(d.status, 403);
    assert.deepEqual(JSON.parse(d.body), { error: 'sign_in_required' });
    assert.equal((await httpReq(c.base, '/api/decision-log')).status, 403);
    assert.ok(!c.logs.some((l) => l.startsWith('decide:')));
  } finally {
    await c.close();
  }
});

test('hook endpoints: own host token with matching X-Bridge-Host only; another host\'s request id is a 404 identical to an unknown one', async () => {
  const c = await start({ timings: { holdMs: 2000, goneMs: 5000 } });
  try {
    const body = bashInput(SID).body;
    assert.equal((await call(c, '/hooks/decide', { method: 'POST', body, tok: '' })).status, 401);
    assert.equal((await call(c, '/hooks/decide', { method: 'POST', body, tok: SHARED_TOKEN })).status, 403, 'shared token refused');
    assert.equal((await call(c, '/hooks/decide', { method: 'POST', body, tok: FENG_TOKEN, host: 'pyra' })).status, 403, 'mismatch');
    assert.equal((await call(c, '/hooks/decide', { method: 'GET' })).status, 405);
    assert.equal((await call(c, '/hooks/decide/abc', { method: 'POST' })).status, 405);
    assert.equal((await call(c, '/hooks/decide/abc/gone', { method: 'GET' })).status, 405);
    assert.equal(stats(c).remembered, 0);
    await event(c, SID, 'SessionStart');
    const run = hook(c, bashInput(SID));
    const rq = await waitRequest(c);
    const unknown = await call(c, '/hooks/decide/AAAAAAAAAAAAAAAAAAAAAA', { host: 'feng' });
    const other = await call(c, `/hooks/decide/${rq.id}`, { host: 'feng' });
    assert.deepEqual(other, unknown);
    assert.deepEqual(other, { status: 404, body: { error: 'not_found' } });
    assert.deepEqual(await call(c, `/hooks/decide/${rq.id}/gone`, { method: 'POST', host: 'feng' }), unknown);
    assert.equal(stats(c).active, 1, 'feng could not end it');
    assert.equal((await call(c, '/hooks/decide/bad id!', { host: 'pyra' })).status, 404);
    // pyra's own /gone ends it.
    const g = await call(c, `/hooks/decide/${rq.id}/gone`, { method: 'POST' });
    assert.deepEqual(g.body, { state: 'gone', id: rq.id, reason: 'answered_elsewhere' });
    const done = await run;
    assert.equal(done.final, 'gone');
    assert.equal(done.printed, null);
  } finally {
    await c.close();
  }
});

test('hook body: refused with 400 when invalid and 413 above 256 KB, while reading (chunked) or from Content-Length', async () => {
  const c = await start();
  try {
    assert.equal((await call(c, '/hooks/decide', { method: 'POST', body: { ...bashInput(SID).body, v: 2 } })).status, 400);
    assert.equal((await call(c, '/hooks/decide', { method: 'POST', body: 'nope' })).status, 400);
    const big = { ...bashInput(SID).body, tool_input: { command: 'x'.repeat(300 * 1024) } };
    assert.equal((await call(c, '/hooks/decide', { method: 'POST', body: big })).status, 413);
    // Chunked, no Content-Length: refused once 256 KB have arrived, before the end.
    const u = new URL(c.base);
    const status = await new Promise<number>((resolve, reject) => {
      const r = http.request(
        { host: u.hostname, port: u.port, path: '/hooks/decide', method: 'POST', headers: { Authorization: `Bearer ${PYRA_TOKEN}`, 'X-Bridge-Host': 'pyra', 'Transfer-Encoding': 'chunked' } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      r.on('error', reject);
      r.write('{"v":1,"pad":"');
      const chunk = 'y'.repeat(64 * 1024);
      let n = 0;
      const more = () => {
        while (n < 8) {
          n++;
          if (!r.write(chunk)) return r.once('drain', more);
        }
        // Never finished: the hub must answer without the end.
      };
      more();
    });
    assert.equal(status, 413);
    assert.equal(stats(c).remembered, 0);
  } finally {
    await c.close();
  }
});

// ---- the long-poll -------------------------------------------------------------------------

test('long-poll: the POST answers at once; a poll is held up to holdMs then pending; a decision answers the held poll at once; handed over exactly once', async () => {
  const c = await start({ timings: { holdMs: 400, goneMs: 3000 } });
  try {
    await event(c, SID, 'SessionStart');
    let t0 = Date.now();
    const first = await call(c, '/hooks/decide', { method: 'POST', body: bashInput(SID).body });
    assert.ok(Date.now() - t0 < 300, 'the POST is not held');
    assert.equal(first.body.state, 'pending');
    const id = first.body.id;
    assert.match(id, /^[A-Za-z0-9_-]{22}$/);
    t0 = Date.now();
    const held = await call(c, `/hooks/decide/${id}`);
    assert.ok(Date.now() - t0 >= 350, 'the poll is held');
    assert.deepEqual(held.body, { state: 'pending', id });
    t0 = Date.now();
    const p = call(c, `/hooks/decide/${id}`);
    await waitUntil(() => stats(c).held === 1);
    const d = await decide(c, id, ALLOW);
    assert.equal(d.status, 200);
    assert.deepEqual(JSON.parse(d.body), { ok: true, state: 'delivered' });
    const got = await p;
    assert.ok(Date.now() - t0 < 350, 'answered at once');
    assert.deepEqual(got.body, { state: 'decided', id, decision: ALLOW });
    // Never a second time.
    assert.deepEqual((await call(c, `/hooks/decide/${id}`)).body, { state: 'gone', id, reason: 'delivered' });
    const rq = await requestOf(c);
    assert.equal(rq.state, 'delivered');
  } finally {
    await c.close();
  }
});

test('long-poll: a decision with no poll in flight waits, and the next poll gets it at once', async () => {
  const c = await start({ timings: { holdMs: 200, goneMs: 3000 } });
  try {
    await event(c, SID, 'SessionStart');
    const first = await call(c, '/hooks/decide', { method: 'POST', body: bashInput(SID).body });
    const id = first.body.id;
    const d = await decide(c, id, { behavior: 'deny', message: 'not now' });
    assert.deepEqual(JSON.parse(d.body), { ok: true, state: 'waiting' });
    const t0 = Date.now();
    const got = await call(c, `/hooks/decide/${id}`);
    assert.ok(Date.now() - t0 < 150);
    assert.deepEqual(got.body.decision, { behavior: 'deny', always: null, answers: null, message: 'not now' });
  } finally {
    await c.close();
  }
});

test('long-poll: a disconnect mid-hold is not gone; no poll for goneMs is (hook_gone); a later decision is 410', async () => {
  const c = await start({ timings: { holdMs: 5000, goneMs: 500 } });
  try {
    await event(c, SID, 'SessionStart');
    const rq = (await call(c, '/hooks/decide', { method: 'POST', body: bashInput(SID).body })).body;
    const ac = new AbortController();
    const p = call(c, `/hooks/decide/${rq.id}`, { signal: ac.signal }).catch(() => null);
    await waitUntil(() => stats(c).held === 1);
    ac.abort();
    await p;
    await waitUntil(() => stats(c).held === 0);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(stats(c).active, 1, 'still pending after the disconnect');
    // The hook reconnects: held again, and the gone clock stops.
    const ac2 = new AbortController();
    const p2 = call(c, `/hooks/decide/${rq.id}`, { signal: ac2.signal }).catch(() => null);
    await waitUntil(() => stats(c).held === 1);
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(stats(c).active, 1, 'a held poll keeps it alive past goneMs');
    ac2.abort();
    await p2;
    await waitUntil(() => stats(c).active === 0, 3000);
    assert.deepEqual((await call(c, `/hooks/decide/${rq.id}`)).body, { state: 'gone', id: rq.id, reason: 'hook_gone' });
    const late = await decide(c, rq.id, ALLOW);
    assert.equal(late.status, 410);
    assert.deepEqual(JSON.parse(late.body), { error: 'gone', reason: 'hook_gone' });
    assert.equal(await requestOf(c), undefined);
    const log = JSON.parse((await httpReq(c.base, '/api/decision-log', { headers: { Cookie: c.cookie } })).body).items;
    assert.equal(log[0].outcome, 'not_delivered');
  } finally {
    await c.close();
  }
});

test('long-poll: a second poll replaces a held one (answered pending); app.close() answers held polls at once and resolves', async () => {
  const c = await start({ timings: { holdMs: 50_000, goneMs: 50_000 } });
  await event(c, SID, 'SessionStart');
  const rq = (await call(c, '/hooks/decide', { method: 'POST', body: bashInput(SID).body })).body;
  const p1 = call(c, `/hooks/decide/${rq.id}`);
  await waitUntil(() => stats(c).held === 1);
  const p2 = call(c, `/hooks/decide/${rq.id}`);
  assert.deepEqual((await p1).body, { state: 'pending', id: rq.id });
  await waitUntil(() => stats(c).held === 1);
  const t0 = Date.now();
  await c.app.close();
  assert.ok(Date.now() - t0 < 2000, 'close did not wait for the 50 s hold');
  assert.deepEqual((await p2).body, { state: 'gone', id: rq.id, reason: 'hub_shutdown' });
  await c.prov?.close();
});

// ---- who sees a request ------------------------------------------------------------------------

test('visibility: request only for a person (sessions, waiting, SSE incl. streams already open), never for a host token; nothing changes without one', async () => {
  const c = await start({ timings: { holdMs: 5000, goneMs: 10000 } });
  try {
    await event(c, SID, 'SessionStart');
    await event(c, SID, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'curl -s https://example.test/status' } });
    const host = { Authorization: `Bearer ${PYRA_TOKEN}` };
    const person = { Cookie: c.cookie };
    const before = (await sessionsAs(c, person)).raw;
    assert.equal(before, (await sessionsAs(c, host)).raw, 'no request: identical for both');
    assert.ok(!before.includes('"request"'));

    let created = false;
    const personFrames = sseCollect(c.base, person, 1500);
    const hostFrames = sseCollect(c.base, host, 1500, () => {
      setTimeout(() => {
        created = true;
        void call(c, '/hooks/decide', { method: 'POST', body: bashInput(SID).body }).catch(() => null);
      }, 200);
    });
    const [pf, hf] = await Promise.all([personFrames, hostFrames]);
    assert.ok(created);
    const personStates = pf.filter(([n]) => n === 'state').map(([, d]) => JSON.parse(d));
    const withReq = personStates.find((s) => s.sessions.some((x: any) => x.request));
    assert.ok(withReq, 'the open person stream got the request');
    const rq = withReq.sessions.find((x: any) => x.id === SID).request;
    assert.deepEqual(Object.keys(rq), ['id', 'tool', 'agent', 'input', 'suggestions', 'can_always', 'questions', 'state', 'since']);
    assert.deepEqual(rq.suggestions, [{ index: 0, kind: 'rule', text: 'Bash(curl -s …)' }]);
    assert.equal(rq.input.command, 'curl -s https://example.test/status');
    assert.equal(rq.agent, null);
    assert.equal(rq.questions, null);
    assert.equal(rq.state, 'pending');
    assert.ok(hf.filter(([n]) => n === 'state').length >= 2, 'the host stream got states after the request too');
    // (The command itself is in the session's `detail` from the reporting hook's PermissionRequest event, as in Phase 1.)
    for (const [, d] of hf) assert.ok(!d.includes('"request"') && !d.includes(rq.id) && !d.includes('Bash(curl -s'), 'nothing of the request on a host stream');

    // A stream opened while it is pending.
    const late = await sseCollect(c.base, host, 300);
    for (const [, d] of late) assert.ok(!d.includes('"request"'));
    const latePerson = await sseCollect(c.base, person, 300);
    assert.ok(latePerson.some(([n, d]) => n === 'state' && d.includes('"request"')));

    for (const p of ['/api/sessions', '/api/waiting']) {
      const asHost = await sessionsAs(c, host, p);
      assert.ok(!asHost.raw.includes('"request"'), p);
      const asPerson = await sessionsAs(c, person, p);
      assert.ok(asPerson.body.sessions.find((x: any) => x.id === SID).request, p);
    }
  } finally {
    await c.close();
  }
});

test('visibility: a request shows only on a session of the host whose token made it', async () => {
  const c = await start({ timings: { holdMs: 5000, goneMs: 10000 } });
  try {
    await event(c, SID, 'SessionStart'); // pyra's session
    const feng = call(c, '/hooks/decide', { method: 'POST', host: 'feng', body: bashInput(SID).body }).catch(() => null);
    await waitUntil(() => stats(c).active === 1);
    assert.equal(await requestOf(c), undefined);
    void feng;
  } finally {
    await c.close();
  }
});

// ---- the decision API ----------------------------------------------------------------------------

test('decision API: person cookie, X-Bridge-Action: decide, Origin = PUBLIC_URL (missing refused), 16 KB, strict shape', async () => {
  const c = await start({ timings: { holdMs: 5000, goneMs: 20000 } });
  try {
    await event(c, SID, 'SessionStart');
    const run = hook(c, bashInput(SID));
    const rq = await waitRequest(c);
    const id = rq.id;
    const refuse = async (headers: Record<string, string>, code: number, body: unknown = ALLOW) => {
      const r = await decide(c, id, body, headers);
      assert.equal(r.status, code, `${JSON.stringify(headers)} -> ${r.status} ${r.body}`);
    };
    await refuse({ Cookie: '' }, 401);
    await refuse({ Cookie: '', Authorization: `Bearer ${PYRA_TOKEN}` }, 403);
    await refuse({ 'X-Bridge-Action': '' }, 403);
    await refuse({ 'X-Bridge-Action': 'dismiss' }, 403);
    await refuse({ Origin: '' }, 403);
    await refuse({ Origin: 'http://evil.example' }, 403);
    await refuse({ Origin: 'http://localhost:8701' }, 403);
    await refuse({}, 413, JSON.stringify({ ...ALLOW, pad: 'x'.repeat(17 * 1024) }));
    for (const b of [{ ...ALLOW, extra: 1 }, { behavior: 'yes' }, { ...ALLOW, always: 1 }, { ...ALLOW, message: 'x' }, { ...ALLOW, answers: { a: 'b' } }, 'not json']) {
      await refuse({}, 400, b);
    }
    assert.equal(stats(c).active, 1, 'none of that decided anything');
    // GET is not a way in.
    assert.equal((await httpReq(c.base, `/api/requests/${id}/decision`, { headers: { Cookie: c.cookie } })).status, 405);
    assert.equal((await decide(c, 'unknown', ALLOW)).status, 404);
    const ok = await decide(c, id, { ...ALLOW, always: 0 });
    assert.equal(ok.status, 200);
    const again = await decide(c, id, { ...ALLOW, always: 0 });
    assert.equal(again.status, 409, 'even identical');
    assert.deepEqual(JSON.parse(again.body), { error: 'already_decided' });
    const done = await run;
    assert.equal(done.final, 'decided');
    assert.deepEqual(done.decision, { ...ALLOW, always: 0 });
    assert.deepEqual((done.printed as any).hookSpecificOutput.decision.updatedPermissions[0].destination, 'session');
  } finally {
    await c.close();
  }
});

test('decision API: two simultaneous decisions, exactly one wins and only it is handed over', async () => {
  const c = await start({ timings: { holdMs: 5000, goneMs: 20000 } });
  try {
    await event(c, SID, 'SessionStart');
    for (let round = 0; round < 3; round++) {
      const run = hook(c, bashInput(SID));
      const rq = await waitRequest(c, SID, undefined);
      await waitUntil(() => stats(c).held === 1);
      const [a, b] = await Promise.all([decide(c, rq.id, ALLOW), decide(c, rq.id, { behavior: 'deny', message: 'no' })]);
      const codes = [a.status, b.status].sort();
      assert.deepEqual(codes, [200, 409]);
      const winner = a.status === 200 ? 'allow' : 'deny';
      const done = await run;
      assert.equal(done.decision.behavior, winner);
      await event(c, SID, 'PostToolUse', { tool_name: 'Bash' }); // drops the delivered one
      await waitUntil(() => stats(c).active === 0);
    }
    const log = JSON.parse((await httpReq(c.base, '/api/decision-log', { headers: { Cookie: c.cookie } })).body).items;
    assert.equal(log.length, 3, 'one audit row per request');
  } finally {
    await c.close();
  }
});

test('questions: answered with one entry per question; the hook prints its own input plus answers', async () => {
  const c = await start({ timings: { holdMs: 5000, goneMs: 20000 } });
  try {
    await event(c, SID, 'SessionStart');
    const input = questionInput(SID, {
      questions: [
        { question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Blue' }], multiSelect: false },
        { question: 'Which sizes?', options: [{ label: 'S' }, { label: 'M' }, { label: 'L' }], multiSelect: true },
      ],
    });
    const run = hook(c, input);
    const rq = await waitRequest(c);
    assert.equal(rq.tool, 'AskUserQuestion');
    assert.equal(rq.questions.length, 2);
    assert.equal(rq.can_always, false);
    assert.equal((await decide(c, rq.id, { ...ALLOW, answers: { 'Which colour?': 'Red' } })).status, 400, 'one answer missing');
    assert.equal((await decide(c, rq.id, ALLOW)).status, 400, 'no answers');
    const r = await decide(c, rq.id, { ...ALLOW, answers: { 'Which colour?': 'Red', 'Which sizes?': 'S, L' } });
    assert.equal(r.status, 200);
    const done = await run;
    const out = (done.printed as any).hookSpecificOutput.decision;
    assert.deepEqual(out.updatedInput.answers, { 'Which colour?': 'Red', 'Which sizes?': 'S, L' });
    assert.deepEqual(out.updatedInput.questions, input.body.tool_input.questions);
    const log = JSON.parse((await httpReq(c.base, '/api/decision-log', { headers: { Cookie: c.cookie } })).body).items;
    assert.equal(log[0].summary, 'Which colour? | Which sizes?');
  } finally {
    await c.close();
  }
});

// ---- ending rules and limits ------------------------------------------------------------------

test('ending: events of the same agent context end the request; other agent contexts and unrelated events do not', async () => {
  const c = await start({ timings: { holdMs: 5000, goneMs: 30000 } });
  try {
    await event(c, SID, 'SessionStart');
    const cases: Array<{ name: string; agent: string | null; ev: [string, Record<string, unknown>]; ends: boolean; reason?: string }> = [
      { name: 'PostToolUse same tool', agent: null, ev: ['PostToolUse', { tool_name: 'Bash' }], ends: true, reason: 'answered_elsewhere' },
      { name: 'PostToolUseFailure same tool', agent: null, ev: ['PostToolUseFailure', { tool_name: 'Bash' }], ends: true, reason: 'answered_elsewhere' },
      { name: 'PostToolUse other tool', agent: null, ev: ['PostToolUse', { tool_name: 'Read' }], ends: false },
      { name: 'PermissionDenied', agent: null, ev: ['PermissionDenied', { tool_name: 'Bash' }], ends: true, reason: 'answered_elsewhere' },
      { name: 'Stop', agent: null, ev: ['Stop', {}], ends: true, reason: 'answered_elsewhere' },
      { name: 'SubagentStop for that agent', agent: 'sub-1', ev: ['SubagentStop', { agent_id: 'sub-1' }], ends: true, reason: 'answered_elsewhere' },
      { name: 'SubagentStop for another agent', agent: 'sub-1', ev: ['SubagentStop', { agent_id: 'sub-2' }], ends: false },
      { name: 'PostToolUse from the main agent, request from a subagent', agent: 'sub-1', ev: ['PostToolUse', { tool_name: 'Bash' }], ends: false },
      { name: 'PostToolUse from a subagent, request from the main agent', agent: null, ev: ['PostToolUse', { tool_name: 'Bash', agent_id: 'sub-9' }], ends: false },
      { name: 'Stop from the main agent, request from a subagent', agent: 'sub-1', ev: ['Stop', {}], ends: false },
      { name: 'PermissionRequest event (the reporting hook, same request)', agent: null, ev: ['PermissionRequest', { tool_name: 'Bash' }], ends: false },
      { name: 'Notification', agent: null, ev: ['Notification', { notification_type: 'permission_prompt', message: 'x' }], ends: false },
      // A message typed while the dialog is open is queued and submitted: the request is still waiting.
      { name: 'UserPromptSubmit while the dialog is open (main agent)', agent: null, ev: ['UserPromptSubmit', { prompt: 'x' }], ends: false },
      { name: 'UserPromptSubmit while a subagent waits', agent: 'sub-1', ev: ['UserPromptSubmit', { prompt: 'x' }], ends: false },
      { name: 'SessionEnd', agent: 'sub-1', ev: ['SessionEnd', {}], ends: true, reason: 'session_ended' },
      { name: 'same event for another session', agent: null, ev: ['__other', {}], ends: false },
    ];
    for (const k of cases) {
      const run = hook(c, bashInput(SID, { agentId: k.agent, agentType: k.agent ? 'general-purpose' : null }));
      const rq = await waitRequest(c);
      if (k.ev[0] === '__other') await event(c, SID2, 'Stop');
      else await event(c, SID, k.ev[0], k.ev[1]);
      if (k.ends) {
        const done = await run;
        assert.equal(done.final, 'gone', k.name);
        assert.equal(done.states[done.states.length - 1].reason, k.reason, k.name);
        assert.equal((await decide(c, rq.id, ALLOW)).status, 410, k.name);
      } else {
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(stats(c).active, 1, k.name);
        await call(c, `/hooks/decide/${rq.id}/gone`, { method: 'POST' });
        await run;
      }
      await waitUntil(() => stats(c).active === 0);
    }
  } finally {
    await c.close();
  }
});

test('ending: a new request for the same (host, session, agent) supersedes; another agent context does not; limits 4 per session, 64 per host', async () => {
  const c = await start({ timings: { holdMs: 5000, goneMs: 30000 } });
  try {
    await event(c, SID, 'SessionStart');
    const r1 = hook(c, bashInput(SID));
    const a = await waitRequest(c);
    const r2 = hook(c, bashInput(SID, { command: 'curl -s https://example.test/other' }));
    const done1 = await r1;
    assert.equal(done1.states[done1.states.length - 1].reason, 'superseded');
    const b = await waitRequest(c, SID, a.id);
    assert.equal(b.input.command, 'curl -s https://example.test/other');
    const r3 = hook(c, bashInput(SID, { agentId: 'sub-1' }));
    await waitUntil(() => stats(c).active === 2);
    assert.equal((await requestOf(c)).id, b.id, 'the oldest pending is shown');
    // Two more agents: 4 in the session. A fifth ends the oldest (b).
    const more = [hook(c, bashInput(SID, { agentId: 'sub-2' })), hook(c, bashInput(SID, { agentId: 'sub-3' }))];
    await waitUntil(() => stats(c).active === 4);
    const r6 = hook(c, bashInput(SID, { agentId: 'sub-4' }));
    const done2 = await r2;
    assert.equal(done2.states[done2.states.length - 1].reason, 'superseded');
    await waitUntil(() => stats(c).active === 4);
    for (const r of [r3, ...more, r6]) void r;
    await event(c, SID, 'SessionEnd');
    await waitUntil(() => stats(c).active === 0);

    // 64 per host.
    const runs: Array<ReturnType<typeof hook>> = [];
    for (let i = 0; i < 65; i++) runs.push(hook(c, bashInput(`host-limit-${i}`)));
    await waitUntil(() => stats(c).active === 64 && c.logs.filter((l) => l.includes('gone (superseded)')).length >= 3, 8000);
    const first = await Promise.race(runs.map((r, i) => r.then((d) => ({ i, d }))));
    assert.equal(first.d.states[first.d.states.length - 1].reason, 'superseded');
  } finally {
    await c.close();
  }
});

test('delivered: shown as delivered until the session\'s next event or deliveredMs, then gone from the session', async () => {
  const c = await start({ timings: { holdMs: 5000, goneMs: 20000, deliveredMs: 400 } });
  try {
    await event(c, SID, 'SessionStart');
    let run = hook(c, bashInput(SID));
    let rq = await waitRequest(c);
    await decide(c, rq.id, ALLOW);
    await run;
    assert.equal((await requestOf(c)).state, 'delivered');
    await event(c, SID, 'PostToolUse', { tool_name: 'Bash' });
    assert.equal(await requestOf(c), undefined, 'dropped at the next event');
    run = hook(c, bashInput(SID));
    rq = await waitRequest(c, SID, rq.id);
    await decide(c, rq.id, ALLOW);
    await run;
    assert.equal((await requestOf(c)).state, 'delivered');
    await waitUntil(() => stats(c).active === 0, 3000);
    assert.equal(await requestOf(c), undefined, 'dropped after deliveredMs');
    assert.equal((await decide(c, rq.id, ALLOW)).status, 409, 'still remembered as decided');
  } finally {
    await c.close();
  }
});

// ---- audit ---------------------------------------------------------------------------------------

test('audit: decision_log rows (delivered, not_delivered, always rule), person only, newest first, limit checked', async () => {
  const c = await start({ timings: { holdMs: 200, goneMs: 20000 } });
  try {
    await event(c, SID, 'SessionStart');
    // Delivered, with an always rule.
    let run = hook(c, bashInput(SID));
    let rq = await waitRequest(c);
    await decide(c, rq.id, { ...ALLOW, always: 0 });
    await run;
    await event(c, SID, 'PostToolUse', { tool_name: 'Bash' });
    // Decided while no poll is in flight, then answered at the terminal first: not delivered.
    const first = await call(c, '/hooks/decide', { method: 'POST', body: bashInput(SID).body });
    rq = { id: first.body.id };
    assert.deepEqual(JSON.parse((await decide(c, rq.id, { behavior: 'deny', message: 'nope' })).body), { ok: true, state: 'waiting' });
    await event(c, SID, 'PostToolUse', { tool_name: 'Bash' });
    assert.deepEqual((await call(c, `/hooks/decide/${rq.id}`)).body, { state: 'gone', id: rq.id, reason: 'answered_elsewhere' });
    const r = await httpReq(c.base, '/api/decision-log', { headers: { Cookie: c.cookie } });
    const items = JSON.parse(r.body).items;
    assert.deepEqual(Object.keys(items[0]), ['ts', 'username', 'host', 'session_id', 'agent_id', 'tool', 'summary', 'behavior', 'always_rule', 'outcome']);
    assert.deepEqual(
      items.map((x: any) => [x.behavior, x.always_rule, x.outcome]),
      [
        ['deny', null, 'not_delivered'],
        ['allow', 'Bash(curl -s …)', 'delivered'],
      ],
    );
    assert.equal(items[1].username, 'joe');
    assert.equal(items[1].host, 'pyra');
    assert.equal(items[1].session_id, SID);
    assert.equal(items[1].summary, 'curl -s https://example.test/status');
    assert.ok(c.logs.some((l) => l === `decision: joe allow always [Bash(curl -s …)] Bash on pyra session ${SID}: delivered`));
    assert.equal((await httpReq(c.base, '/api/decision-log?limit=1', { headers: { Cookie: c.cookie } })).body.includes('not_delivered'), true);
    assert.equal((await httpReq(c.base, '/api/decision-log?limit=0', { headers: { Cookie: c.cookie } })).status, 400);
    assert.equal((await httpReq(c.base, '/api/decision-log', { headers: { Authorization: `Bearer ${PYRA_TOKEN}` } })).status, 403);
    assert.equal((await httpReq(c.base, '/api/decision-log')).status, 401);
  } finally {
    await c.close();
  }
});

test('secrets: tool input, answers and deny messages appear in no log line and nowhere in the database files', async () => {
  const SECRET = 'S3CRET-decide-horse-battery-4711';
  const c = await start({ timings: { holdMs: 5000, goneMs: 20000 } });
  const dataDir = c.dataDir;
  try {
    await event(c, SID, 'SessionStart');
    // In a part of the input the summary does not use (the summary of a Bash request is its command).
    let run = hook(c, bashInput(SID, { extra: { description: `uses ${SECRET}`, env: { TOKEN: SECRET } } }));
    let rq = await waitRequest(c);
    assert.ok(JSON.stringify(rq).includes(SECRET), 'the person sees the input as sent');
    await decide(c, rq.id, { behavior: 'deny', message: `because ${SECRET}` });
    const done = await run;
    assert.ok(JSON.stringify(done.printed).includes(SECRET), 'the message reached the hook');
    await event(c, SID, 'PostToolUse', { tool_name: 'Bash' });
    run = hook(c, questionInput(SID, { questions: [{ question: 'Which one?', options: [{ label: `opt ${SECRET}` }] }] }));
    rq = await waitRequest(c, SID, rq.id);
    await decide(c, rq.id, { ...ALLOW, answers: { 'Which one?': `typed ${SECRET}` } });
    await run;
    // And a request that ends undelivered.
    void call(c, '/hooks/decide', { method: 'POST', body: bashInput(SID2, { extra: { note: SECRET } }).body }).catch(() => null);
    await waitUntil(() => stats(c).active >= 1 && c.logs.some((l) => l.includes('session 0123abcd') && l.includes('request')));
  } finally {
    await c.close();
  }
  for (const l of c.logs) assert.ok(!l.includes(SECRET), `leaked into a log line: ${l}`);
  for (const f of fs.readdirSync(dataDir)) {
    const buf = fs.readFileSync(path.join(dataDir, f));
    assert.ok(!buf.includes(SECRET), `leaked into ${f}`);
  }
});

test('a hook stopped right after its POST can say /gone at once: the card clears immediately and a later decision is 410', async () => {
  const c = await start({ timings: { holdMs: 50_000, goneMs: 50_000 } });
  try {
    await event(c, SID, 'SessionStart');
    const t0 = Date.now();
    const first = await call(c, '/hooks/decide', { method: 'POST', body: bashInput(SID).body });
    assert.ok(Date.now() - t0 < 1000);
    const id = first.body.id;
    assert.equal((await requestOf(c)).id, id, 'the card is up');
    // Stopped before any poll (a denial at the terminal, or Esc): the hook knows its id already.
    const g = await call(c, `/hooks/decide/${id}/gone`, { method: 'POST' });
    assert.deepEqual(g.body, { state: 'gone', id, reason: 'answered_elsewhere' });
    assert.equal(await requestOf(c), undefined, 'the card cleared at once, not after goneMs');
    const late = await decide(c, id, ALLOW);
    assert.equal(late.status, 410);
    assert.deepEqual(JSON.parse(late.body), { error: 'gone', reason: 'answered_elsewhere' });
    assert.equal(stats(c).held, 0);
  } finally {
    await c.close();
  }
});
