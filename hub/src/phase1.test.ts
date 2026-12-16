// Phase 1.1 hub tests: registry in the API, need_options, the timeline, static serving.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as http from 'node:http';
import { boot, post, E, getJson, readSse, tmp, FakeTimers, REGISTRY_YAML } from './testkit';

function regFile(text = REGISTRY_YAML): string {
  const f = path.join(tmp(), 'registry.yaml');
  fs.writeFileSync(f, text);
  return f;
}

let bump = 0;
function rewrite(file: string, text: string): void {
  fs.writeFileSync(file, text);
  const t = new Date(Date.now() + ++bump * 5000);
  fs.utimesSync(file, t, t);
}

const NONE = { project_id: null, workspace_id: null, workspace_name: null, colour: null, slot: null };

// ---- registry in the API -----------------------------------------------------

test('registry API: no registry configured', async () => {
  const { app, base } = await boot();
  try {
    assert.deepEqual(await getJson(base, '/api/registry'), { source: null, loaded_at: null, error: null, workspaces: [], projects: [] });
    await post(base, E('a', 'UserPromptSubmit'), { 'X-Bridge-Label': 'lattice/dev' });
    const s = (await getJson(base, '/api/sessions')).sessions[0];
    assert.deepEqual([s.project_id, s.project_name, s.workspace_id, s.workspace_name, s.colour, s.slot], [null, 'lattice', null, null, null, null]);
  } finally {
    await app.close();
  }
});

test('registry API: shape, order and no paths', async () => {
  const { app, base } = await boot({ registry: { file: regFile() } });
  try {
    const r = await getJson(base, '/api/registry');
    assert.equal(r.source, 'file');
    assert.match(r.loaded_at, /^\d{4}-\d\d-\d\dT.*Z$/);
    assert.equal(r.error, null);
    assert.deepEqual(r.workspaces, [{ id: 'drveoj', name: 'DrVeoj' }, { id: 'studio', name: 'Studio' }]);
    assert.deepEqual(r.projects, [
      { id: 'lattice', name: 'Lattice', workspace: 'drveoj', colour: '#A3E635', slot: 0 },
      { id: 'sparks', name: 'Sparks & Shrapnel', workspace: 'studio', colour: '#E879F9', slot: 1 },
    ]);
    assert.doesNotMatch(JSON.stringify(r), /paths|\/home\/joe/);
  } finally {
    await app.close();
  }
});

test('session fields: label match, path-only match, unregistered, in sessions, waiting and SSE', async () => {
  const { app, base } = await boot({ registry: { file: regFile() } });
  try {
    await post(base, E('lab', 'PermissionRequest', { cwd: '/elsewhere', tool_name: 'Bash', tool_input: { command: 'x' } }), { 'X-Bridge-Label': 'sparks/producer' });
    await post(base, E('path', 'Stop', { cwd: '/home/joe/src/lattice/sub', last_assistant_message: 'ok' }));
    await post(base, E('winpath', 'UserPromptSubmit', { cwd: 'e:\\SRC\\veoj\\Lattice' }), { 'X-Bridge-Host': 'fyre' });
    await post(base, E('wrong-host', 'UserPromptSubmit', { cwd: 'E:\\src\\veoj\\lattice' }), { 'X-Bridge-Host': 'pyra' });
    await post(base, E('none', 'UserPromptSubmit', { cwd: '/tmp/scratch' }), { 'X-Bridge-Label': 'scratch/x' });
    const check = (list: any[]) => {
      const by = (id: string) => list.find((s) => s.id === id);
      assert.deepEqual(
        [by('lab').project_id, by('lab').project_name, by('lab').workspace_id, by('lab').workspace_name, by('lab').colour, by('lab').slot],
        ['sparks', 'Sparks & Shrapnel', 'studio', 'Studio', '#E879F9', 1],
      );
      assert.equal(by('lab').project, 'sparks', 'the Phase 0 field is unchanged');
      assert.equal(by('lab').role, 'producer');
      assert.deepEqual([by('path').project_id, by('path').colour, by('path').slot, by('path').project], ['lattice', '#A3E635', 0, 'sub']);
      assert.equal(by('winpath').project_id, 'lattice');
      assert.equal(by('wrong-host').project_id, null);
      assert.deepEqual({ ...by('none'), id: 1 }.project_name, 'scratch');
      for (const k of Object.keys(NONE)) assert.equal(by('none')[k], (NONE as any)[k], k);
    };
    check((await getJson(base, '/api/sessions')).sessions);
    const w = (await getJson(base, '/api/waiting')).sessions;
    assert.deepEqual(w.map((s: any) => s.id).sort(), ['lab', 'path']);
    assert.equal(w.find((s: any) => s.id === 'lab').colour, '#E879F9');
    let state: any;
    await readSse(base, (_n, d) => ((state = d), true));
    check(state.sessions);
  } finally {
    await app.close();
  }
});

test('editing the registry file re-homes sessions: SSE `registry` then a fresh `state`', async () => {
  const file = regFile();
  const timers = new FakeTimers();
  const { app, base } = await boot({ registry: { file, timers } });
  try {
    await post(base, E('a', 'UserPromptSubmit', { cwd: '/tmp/x' }), { 'X-Bridge-Label': 'sparks/dev' });
    const seen: Array<[string, any]> = [];
    let edited = false;
    await readSse(base, (name, data) => {
      seen.push([name, data]);
      if (!edited) {
        edited = true;
        rewrite(file, REGISTRY_YAML.replace('id: sparks', 'id: other').replace('colour: "#E879F9"', 'colour: "#2DD4BF"'));
        timers.tick();
        return false;
      }
      return name === 'state';
    });
    assert.deepEqual(seen.map(([n]) => n), ['state', 'registry', 'state']);
    assert.equal(seen[0][1].sessions[0].project_id, 'sparks');
    assert.match(seen[1][1].loaded_at, /^\d{4}-/);
    assert.deepEqual(Object.keys(seen[1][1]), ['loaded_at']);
    assert.equal(seen[2][1].sessions[0].project_id, null, 'the label no longer matches');
    assert.equal(seen[2][1].sessions[0].colour, null);
    assert.equal((await getJson(base, '/api/registry')).projects[1].id, 'other');
  } finally {
    await app.close();
  }
});

test('a bad registry edit keeps the last good one and reports the error', async () => {
  const file = regFile();
  const timers = new FakeTimers();
  const { app, base } = await boot({ registry: { file, timers } });
  try {
    const before = await getJson(base, '/api/registry');
    rewrite(file, REGISTRY_YAML.replace('"#E879F9"', '"E879F9"'));
    timers.tick();
    const after = await getJson(base, '/api/registry');
    assert.equal(after.error, 'projects[1].colour: expected #RRGGBB');
    assert.deepEqual(after.projects, before.projects);
    assert.equal(after.loaded_at, before.loaded_at);
    await post(base, E('a', 'UserPromptSubmit'), { 'X-Bridge-Label': 'sparks/dev' });
    assert.equal((await getJson(base, '/api/sessions')).sessions[0].project_id, 'sparks');
  } finally {
    await app.close();
  }
});

test('registry from GitHub: fetched in the background with the injected fetch', async () => {
  const calls: string[] = [];
  const timers = new FakeTimers();
  const { app, base } = await boot({
    registry: {
      repo: 'joevaughan/bridge-registry', token: 't0k', timers,
      fetch: (async (u: string) => { calls.push(u); return new Response(REGISTRY_YAML, { status: 200, headers: { etag: '"x"' } }); }) as unknown as typeof fetch,
    },
  });
  try {
    for (let i = 0; i < 50 && (await getJson(base, '/api/registry')).source === null; i++) await new Promise((r) => setTimeout(r, 10));
    const r = await getJson(base, '/api/registry');
    assert.equal(r.source, 'github');
    assert.equal(r.projects.length, 2);
    assert.equal(calls.length, 1);
  } finally {
    await app.close();
  }
});

// ---- need_options ----------------------------------------------------------------

const ask = (options: unknown, extra: Record<string, unknown> = {}) =>
  E('q', 'PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which?', options }, { question: 'Second', options: [{ label: 'nope' }] }] }, ...extra });

test('need_options: first question, at most 4, each cut to 60 characters, else []', async () => {
  const { app, base } = await boot();
  try {
    const opt = (label: unknown) => ({ label, description: 'd' });
    const long = 'L'.repeat(80);
    await post(base, ask([opt('One'), opt(long), opt('Three'), opt('Four'), opt('Five')]));
    let s = (await getJson(base, '/api/sessions')).sessions[0];
    assert.equal(s.status, 'needs_input');
    assert.equal(s.need_options.length, 4);
    assert.deepEqual([s.need_options[0], s.need_options[2], s.need_options[3]], ['One', 'Three', 'Four']);
    assert.equal(s.need_options[1].length, 60);
    assert.match(s.need_options[1], /^L+…$/);

    await post(base, ask([opt(1), 'str', null, opt(''), opt('Ok')]));
    s = (await getJson(base, '/api/sessions')).sessions[0];
    assert.deepEqual(s.need_options, ['Ok']);

    await post(base, ask(undefined));
    assert.deepEqual((await getJson(base, '/api/sessions')).sessions[0].need_options, []);
    await post(base, ask('not a list'));
    assert.deepEqual((await getJson(base, '/api/sessions')).sessions[0].need_options, []);

    // permission, plan and notification needs have none
    await post(base, E('p', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'x' } }));
    await post(base, E('n', 'Notification', { notification_type: 'elicitation_dialog', message: 'm' }));
    await post(base, E('x', 'PreToolUse', { tool_name: 'ExitPlanMode', tool_input: { questions: [{ options: [{ label: 'a' }] }] } }));
    for (const id of ['p', 'n', 'x']) {
      assert.deepEqual((await getJson(base, '/api/sessions')).sessions.find((q: any) => q.id === id).need_options, [], id);
    }
  } finally {
    await app.close();
  }
});

test('need_options: persisted across a restart; cleared with the other need fields; replaced by a new need', async () => {
  const dir = tmp();
  let { app, base } = await boot({}, dir);
  await post(base, ask([{ label: 'A' }, { label: 'B' }, { label: 'C' }]));
  await app.close();
  ({ app, base } = await boot({}, dir));
  try {
    const get = async () => (await getJson(base, '/api/sessions')).sessions[0];
    assert.deepEqual((await get()).need_options, ['A', 'B', 'C']);
    await post(base, E('q', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'x' } }));
    assert.deepEqual((await get()).need_options, [], 'a new need replaces the old one');
    await post(base, ask([{ label: 'A' }]));
    assert.deepEqual((await get()).need_options, ['A']);
    await post(base, E('q', 'UserPromptSubmit', { prompt: 'answered' }));
    const s = await get();
    assert.deepEqual([s.status, s.need_kind, s.need_tool, s.need_agent, s.need_options], ['working', '', '', '', []]);
    await post(base, ask([{ label: 'A' }]));
    await post(base, E('q', 'Stop', { last_assistant_message: 'x' }));
    assert.deepEqual((await get()).need_options, []);
    // the cleared value is what was stored
    await app.close();
    ({ app, base } = await boot({}, dir));
    assert.deepEqual((await get()).need_options, []);
  } finally {
    await app.close();
  }
});

test('need_options: a database from before this column is migrated', async () => {
  const dir = tmp();
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(dir, 'bridge.db'));
  db.exec(`CREATE TABLE sessions (
    id TEXT PRIMARY KEY, host TEXT NOT NULL, label TEXT NOT NULL, project TEXT NOT NULL, role TEXT NOT NULL,
    cwd TEXT NOT NULL, title TEXT NOT NULL, model TEXT NOT NULL, permission_mode TEXT NOT NULL,
    status TEXT NOT NULL, status_since TEXT NOT NULL, detail TEXT NOT NULL,
    last_prompt TEXT NOT NULL, idle INTEGER NOT NULL, subagents INTEGER NOT NULL,
    started_at TEXT NOT NULL, last_event_at TEXT NOT NULL, ended_at TEXT, end_reason TEXT,
    need_kind TEXT NOT NULL DEFAULT '', need_tool TEXT NOT NULL DEFAULT '', need_agent TEXT NOT NULL DEFAULT '')`);
  const now = new Date().toISOString();
  db.prepare("INSERT INTO sessions VALUES ('old','pyra','','x','','/x','','','','working',?,'','',0,0,?,?,NULL,NULL,'','','')").run(now, now, now);
  db.close();
  const { app, base } = await boot({}, dir);
  try {
    const s = (await getJson(base, '/api/sessions')).sessions[0];
    assert.equal(s.id, 'old');
    assert.deepEqual(s.need_options, []);
    await post(base, ask([{ label: 'A' }]));
    assert.deepEqual((await getJson(base, '/api/sessions')).sessions.find((x: any) => x.id === 'q').need_options, ['A']);
  } finally {
    await app.close();
  }
});

// ---- timeline -----------------------------------------------------------------------

const items = async (base: string, qs = '') => (await getJson(base, '/api/timeline' + qs)).items as any[];

test('timeline: a full lifecycle, newest first, with all kinds', async () => {
  const { app, base } = await boot({ registry: { file: regFile() } });
  try {
    const L = { 'X-Bridge-Label': 'lattice/tester' };
    await post(base, E('a', 'SessionStart', { cwd: '/x' }), L);
    await post(base, E('a', 'UserPromptSubmit', { prompt: 'Run the sweep' }), L);
    await post(base, E('a', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'make test' } }), L);
    await post(base, E('a', 'PostToolUse', { tool_name: 'Bash' }), L);
    await post(base, E('a', 'Stop', { last_assistant_message: 'All green.' }), L);
    await post(base, E('a', 'SessionEnd', { reason: 'logout' }), L);
    await post(base, E('a', 'SessionStart', { source: 'resume' }), L);
    await post(base, E('b', 'UserPromptSubmit', { prompt: 'p' }));
    assert.equal((await fetch(base + '/api/sessions/b/dismiss', { method: 'POST', headers: { 'X-Bridge-Action': 'dismiss' } })).status, 200);
    const all = await items(base);
    assert.deepEqual(
      all.map((i) => [i.session_id, i.kind]).reverse(),
      [['a', 'started'], ['a', 'working'], ['a', 'asked'], ['a', 'working'], ['a', 'finished'], ['a', 'ended'], ['a', 'started'], ['b', 'started'], ['b', 'dismissed']],
    );
    const ids = all.map((i) => i.id);
    assert.deepEqual(ids, [...ids].sort((x, y) => y - x));
    const by = (k: string) => all.find((i) => i.session_id === 'a' && i.kind === k);
    assert.equal(by('asked').summary, 'Bash: make test');
    assert.equal(by('finished').summary, 'All green.');
    assert.equal(by('ended').summary, 'logout');
    assert.deepEqual([by('ended').from_status, by('ended').to_status], ['done', 'ended']);
    assert.deepEqual(all.find((i) => i.kind === 'started' && i.session_id === 'a' && i.from_status === 'ended').to_status, 'ready');
    const dis = all.find((i) => i.kind === 'dismissed');
    assert.deepEqual([dis.from_status, dis.to_status, dis.summary, dis.host], ['working', 'ended', '', 'pyra']);
    assert.deepEqual(Object.keys(all[0]), ['id', 'ts', 'kind', 'from_status', 'to_status', 'summary', 'session_id', 'host', 'project', 'role', 'project_id', 'project_name', 'colour']);
    assert.match(all[0].ts, /^\d{4}-\d\d-\d\dT.*Z$/);
  } finally {
    await app.close();
  }
});

test('timeline: a need that changes within the same status adds nothing', async () => {
  const { app, base } = await boot();
  try {
    await post(base, E('a', 'UserPromptSubmit', { prompt: 'p' }));
    await post(base, E('a', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'one' } }));
    await post(base, E('a', 'PermissionRequest', { tool_name: 'Edit', tool_input: { file_path: '/two' } }));
    await post(base, E('a', 'Notification', { notification_type: 'permission_prompt', message: 'm' }));
    await post(base, E('a', 'PostToolUse', { tool_name: 'Read' })); // unrelated: still blocked
    await post(base, E('a', 'Whatever'));
    assert.deepEqual((await items(base)).map((i) => i.kind), ['asked', 'started']);
  } finally {
    await app.close();
  }
});

test('timeline: paging with limit and before; validation', async () => {
  const { app, base } = await boot();
  try {
    for (let i = 0; i < 7; i++) await post(base, E(`s${i}`, 'UserPromptSubmit', { prompt: `p${i}` }));
    const all = await items(base);
    assert.equal(all.length, 7);
    const p1 = await items(base, '?limit=3');
    assert.deepEqual(p1.map((i) => i.id), all.slice(0, 3).map((i) => i.id));
    const p2 = await items(base, `?limit=3&before=${p1[2].id}`);
    assert.deepEqual(p2.map((i) => i.id), all.slice(3, 6).map((i) => i.id));
    const p3 = await items(base, `?limit=3&before=${p2[2].id}`);
    assert.deepEqual(p3.map((i) => i.id), all.slice(6).map((i) => i.id));
    assert.deepEqual(await items(base, `?before=${p3[0].id}`), []);
    assert.equal((await items(base, '?limit=200')).length, 7);
    assert.equal((await items(base, '?limit=1&before=999999999')).length, 1);

    for (const qs of ['?limit=0', '?limit=201', '?limit=-1', '?limit=abc', '?limit=', '?limit=1.5', '?limit=1&limit=2', '?before=x', '?before=-1', '?before=', '?before=1e3', '?limit=%20']) {
      const r = await fetch(base + '/api/timeline' + qs);
      assert.equal(r.status, 400, qs);
      assert.equal(await r.text(), '', qs);
    }
  } finally {
    await app.close();
  }
});

test('timeline: items carry the project resolved now, and a gone session has an empty project_name', async () => {
  const file = regFile();
  const timers = new FakeTimers();
  const { app, base } = await boot({ registry: { file, timers } });
  try {
    await post(base, E('a', 'UserPromptSubmit', { cwd: '/tmp/zzz' }), { 'X-Bridge-Label': 'sparks/dev' });
    await post(base, E('u', 'UserPromptSubmit', { cwd: '/tmp/zzz' }), { 'X-Bridge-Label': 'free/range' });
    await post(base, E('e', 'SessionEnd', { cwd: '/tmp/zzz', reason: 'other' }), { 'X-Bridge-Label': 'sparks/gone' });
    let list = await items(base);
    const a = list.find((i) => i.session_id === 'a');
    assert.deepEqual([a.project, a.role, a.project_id, a.project_name, a.colour], ['sparks', 'dev', 'sparks', 'Sparks & Shrapnel', '#E879F9']);
    const u = list.find((i) => i.session_id === 'u');
    assert.deepEqual([u.project, u.project_id, u.project_name, u.colour], ['free', null, 'free', null]);

    // re-homing changes old items too
    rewrite(file, REGISTRY_YAML.replace('name: Sparks & Shrapnel', 'name: Renamed'));
    timers.tick();
    list = await items(base);
    assert.equal(list.find((i) => i.session_id === 'a').project_name, 'Renamed');

  } finally {
    await app.close();
  }
});

test('timeline: items of a session that no longer exists', async () => {
  const dataDir = tmp();
  const t0 = Date.parse('2026-12-16T10:00:00Z');
  let clock = t0;
  let { app, base } = await boot({ now: () => clock }, dataDir);
  await post(base, E('gone', 'SessionEnd', { reason: 'other' }), { 'X-Bridge-Label': 'lattice/dev' });
  await post(base, E('here', 'UserPromptSubmit', { prompt: 'p' }), { 'X-Bridge-Label': 'lattice/dev' });
  await app.close();
  clock = t0 + 31 * 60 * 1000;
  ({ app, base } = await boot({ now: () => clock }, dataDir));
  try {
    assert.deepEqual((await getJson(base, '/api/sessions')).sessions.map((s: any) => s.id), ['here']);
    const list = await items(base);
    const gone = list.find((i) => i.session_id === 'gone');
    assert.deepEqual([gone.project_name, gone.project, gone.role, gone.project_id, gone.colour, gone.host, gone.kind], ['', '', '', null, null, 'pyra', 'started']);
    const here = list.find((i) => i.session_id === 'here');
    assert.equal(here.project_name, 'lattice');
  } finally {
    await app.close();
  }
});

test('timeline: transitions are pruned with events (14 days) and survive a restart', async () => {
  const dir = tmp();
  const t0 = Date.parse('2026-12-01T00:00:00Z');
  let clock = t0;
  let { app, base } = await boot({ now: () => clock, allowBackdate: true }, dir);
  await post(base, E('old', 'UserPromptSubmit', { prompt: 'old' }), { 'X-Bridge-Time': new Date(t0 - 15 * 86400000).toISOString() });
  await post(base, E('new', 'UserPromptSubmit', { prompt: 'new' }), { 'X-Bridge-Time': new Date(t0 - 13 * 86400000).toISOString() });
  assert.equal((await items(base)).length, 2);
  await app.close();
  ({ app, base } = await boot({ now: () => clock, allowBackdate: true }, dir));
  try {
    assert.deepEqual((await items(base)).map((i) => i.session_id), ['new']);
  } finally {
    await app.close();
  }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(dir, 'bridge.db'));
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM transitions').get() as any).n), 1);
  db.close();
});

test('timeline: SSE `timeline` event, one Item per new transition, none for a need change', async () => {
  const { app, base } = await boot({ registry: { file: regFile() } });
  try {
    const got: Array<[string, any]> = [];
    let step = 0;
    await readSse(base, (name, data) => {
      got.push([name, data]);
      if (step === 0) {
        step++;
        void (async () => {
          await post(base, E('a', 'UserPromptSubmit', { prompt: 'Go go' }), { 'X-Bridge-Label': 'sparks/dev' });
          await post(base, E('a', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'a' } }), { 'X-Bridge-Label': 'sparks/dev' });
          await post(base, E('a', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'b' } }));
          await post(base, E('a', 'Stop', { last_assistant_message: 'fin' }));
        })();
      }
      return name === 'timeline' && data.kind === 'finished';
    });
    const tl = got.filter(([n]) => n === 'timeline').map(([, d]) => d);
    assert.deepEqual(tl.map((i) => i.kind), ['started', 'asked', 'finished']);
    assert.deepEqual([tl[0].project_id, tl[0].project_name, tl[0].colour, tl[0].host], ['sparks', 'Sparks & Shrapnel', '#E879F9', 'pyra']);
    assert.equal(tl[1].summary, 'Bash: a');
    const http = await items(base);
    assert.deepEqual(tl.slice().reverse(), http, 'the SSE item is the same as the API item');
    assert.equal(got[0][0], 'state');
  } finally {
    await app.close();
  }
});

// ---- static serving -----------------------------------------------------------------

function makeUi(): string {
  const ui = tmp();
  fs.mkdirSync(path.join(ui, 'assets'));
  fs.writeFileSync(path.join(ui, 'index.html'), '<!doctype html><title>Bridge UI</title><script type="module" src="/assets/app-abc123.js"></script>');
  fs.writeFileSync(path.join(ui, 'assets', 'app-abc123.js'), 'console.log(1)');
  fs.writeFileSync(path.join(ui, 'assets', 'app-abc123.css'), 'body{}');
  fs.writeFileSync(path.join(ui, 'assets', 'inter-latin-400.woff2'), Buffer.from([0x77, 0x4f, 0x46, 0x32]));
  fs.writeFileSync(path.join(ui, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  return ui;
}

test('static: / serves the built UI with the right types and cache headers', async () => {
  const ui = makeUi();
  const { app, base } = await boot({ uiDir: ui });
  try {
    for (const p of ['/', '/index.html']) {
      const r = await fetch(base + p, { redirect: 'manual' });
      assert.equal(r.status, 200, p);
      assert.match(r.headers.get('content-type') ?? '', /^text\/html/);
      assert.equal(r.headers.get('cache-control'), 'no-cache');
      assert.match(await r.text(), /Bridge UI/);
    }
    const imm = 'public, max-age=31536000, immutable';
    const js = await fetch(base + '/assets/app-abc123.js');
    assert.equal(js.status, 200);
    assert.equal(js.headers.get('cache-control'), imm);
    assert.match(js.headers.get('content-type') ?? '', /^text\/javascript/);
    const css = await fetch(base + '/assets/app-abc123.css');
    assert.equal(css.headers.get('cache-control'), imm);
    assert.match(css.headers.get('content-type') ?? '', /^text\/css/);
    const font = await fetch(base + '/assets/inter-latin-400.woff2');
    assert.equal(font.status, 200);
    assert.equal(font.headers.get('content-type'), 'font/woff2');
    assert.equal(font.headers.get('cache-control'), imm);
    assert.equal(Buffer.from(await font.arrayBuffer()).length, 4);
    const fav = await fetch(base + '/favicon.svg');
    assert.equal(fav.headers.get('cache-control'), 'no-cache', 'only assets/ is immutable');
    assert.equal((await fetch(base + '/assets/missing.js')).status, 404);
    assert.equal((await fetch(base + '/assets/')).status, 404);
    // the CSP allows own fonts and nothing external
    const csp = js.headers.get('content-security-policy') ?? '';
    assert.match(csp, /font-src 'self'/);
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'self'/);
    assert.doesNotMatch(csp, /unsafe|https?:/);
    // /list/ files are never immutable
    const list = await fetch(base + '/list/app.js');
    assert.equal(list.headers.get('cache-control'), 'no-cache');
  } finally {
    await app.close();
  }
});

test('static: / redirects to /list/ when the UI is not built; /list redirects to /list/', async () => {
  const none = path.join(tmp(), 'dist-missing');
  const { app, base } = await boot({ uiDir: none });
  try {
    const r = await fetch(base + '/', { redirect: 'manual' });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/list/');
    const l = await fetch(base + '/list', { redirect: 'manual' });
    assert.equal(l.status, 302);
    assert.equal(l.headers.get('location'), '/list/');
    const followed = await fetch(base + '/');
    assert.equal(followed.status, 200);
    assert.match(await followed.text(), /<title>Bridge<\/title>/);
    assert.equal((await fetch(base + '/assets/x.js')).status, 404);
    // an empty dist folder (no index.html) counts as not built
    const empty = tmp();
    const second = await boot({ uiDir: empty });
    try {
      assert.equal((await fetch(second.base + '/', { redirect: 'manual' })).status, 302);
    } finally {
      await second.app.close();
    }
  } finally {
    await app.close();
  }
});

test('static: the UI appears as soon as it is built (no restart)', async () => {
  const ui = path.join(tmp(), 'dist');
  const { app, base } = await boot({ uiDir: ui });
  try {
    assert.equal((await fetch(base + '/', { redirect: 'manual' })).status, 302);
    fs.mkdirSync(ui);
    fs.writeFileSync(path.join(ui, 'index.html'), 'UI');
    assert.equal(await (await fetch(base + '/', { redirect: 'manual' })).text(), 'UI');
  } finally {
    await app.close();
  }
});

test('static: /list/ serves the Phase 0 page and its relative files; its API URLs are root-relative and still work', async () => {
  const { app, base } = await boot();
  try {
    const html = await (await fetch(base + '/list/')).text();
    assert.match(html, /href="style\.css"/);
    assert.match(html, /src="app\.js"/);
    assert.match(html, /href="favicon\.svg"/);
    for (const f of ['style.css', 'app.js', 'favicon.svg', 'index.html']) assert.equal((await fetch(base + '/list/' + f)).status, 200, f);
    const js = await (await fetch(base + '/list/app.js')).text();
    assert.match(js, /'\/api\/events'/);
    assert.match(js, /'\/api\/sessions'/);
    // the old root-level files are gone; they belong to /list/ now
    const noUi = await boot({ uiDir: path.join(tmp(), 'x') });
    try {
      assert.equal((await fetch(noUi.base + '/app.js')).status, 404);
    } finally {
      await noUi.app.close();
    }
  } finally {
    await app.close();
  }
});

test('static: path traversal is refused in both roots', async () => {
  const ui = makeUi();
  const pub = tmp();
  fs.writeFileSync(path.join(pub, 'index.html'), 'pub');
  // a secret next to both roots' parent
  const parent = tmp();
  const uiIn = path.join(parent, 'ui');
  const pubIn = path.join(parent, 'pub');
  fs.cpSync(ui, uiIn, { recursive: true });
  fs.cpSync(pub, pubIn, { recursive: true });
  fs.writeFileSync(path.join(parent, 'secret.txt'), 'SECRET');
  const { app } = await boot({ uiDir: uiIn, publicDir: pubIn });
  const raw = (p: string) =>
    new Promise<{ status: number; body: string }>((resolve) => {
      http.get({ host: '127.0.0.1', port: app.port, path: p }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
      });
    });
  try {
    for (const p of [
      '/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/assets/../../secret.txt', '/assets/%2e%2e/%2e%2e/secret.txt', '/%2e%2e%2fsecret.txt',
      '/list/../secret.txt', '/list/%2e%2e/secret.txt', '/list/..%2fsecret.txt', '/list/%2e%2e%2f%2e%2e%2fsecret.txt', '/list/..%5csecret.txt', '/..%5csecret.txt',
      '/%00', '/list/%00', '/list/%',
    ]) {
      const r = await raw(p);
      assert.ok([400, 404].includes(r.status), `${p} -> ${r.status}`);
      assert.doesNotMatch(r.body, /SECRET/, p);
    }
    // sibling folder with the same name prefix is not inside the root
    fs.mkdirSync(path.join(parent, 'ui-evil'));
    fs.writeFileSync(path.join(parent, 'ui-evil', 'x.txt'), 'EVIL');
    assert.notEqual((await raw('/../ui-evil/x.txt')).status, 200);
    assert.notEqual((await raw('/list/../../pub-evil/x.txt')).status, 200);
  } finally {
    await app.close();
  }
});

test('read token: / , /list/, UI assets and the new endpoints all need it; ?token= works for each page', async () => {
  const ui = makeUi();
  const { app, base } = await boot({ readToken: 'rt', uiDir: ui, registry: { file: regFile() } });
  try {
    for (const p of ['/', '/list/', '/list', '/assets/app-abc123.js', '/index.html', '/api/registry', '/api/timeline', '/api/timeline?limit=2', '/api/events']) {
      const r = await fetch(base + p, { redirect: 'manual' });
      assert.equal(r.status, 401, p);
      await r.arrayBuffer().catch(() => {});
    }
    const auth = { Authorization: 'Bearer rt' };
    assert.equal((await fetch(base + '/api/registry', { headers: auth })).status, 200);
    assert.equal((await fetch(base + '/api/timeline', { headers: auth })).status, 200);
    assert.equal((await fetch(base + '/api/timeline?limit=0', { headers: auth })).status, 400);
    assert.equal((await fetch(base + '/', { headers: auth })).status, 200);
    assert.equal((await fetch(base + '/list/', { headers: auth })).status, 200);
    assert.equal((await fetch(base + '/healthz')).status, 200);

    for (const [p, to] of [['/?token=rt', '/'], ['/list/?token=rt', '/list/'], ['/list?token=rt', '/list'], ['/?x=1&token=rt', '/?x=1']] as const) {
      const r = await fetch(base + p, { redirect: 'manual' });
      assert.equal(r.status, 302, p);
      assert.equal(r.headers.get('location'), to, p);
      const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0];
      assert.match(r.headers.get('set-cookie') ?? '', /HttpOnly/);
      const page = await fetch(base + to, { headers: { Cookie: cookie }, redirect: 'manual' });
      assert.ok([200, 302].includes(page.status), `${to} with cookie -> ${page.status}`);
      const tl = await fetch(base + '/api/timeline', { headers: { Cookie: cookie } });
      assert.equal(tl.status, 200);
    }
    // with the UI built, the cookie opens the UI and its assets
    const c = (await fetch(base + '/?token=rt', { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0];
    assert.equal((await fetch(base + '/assets/app-abc123.js', { headers: { Cookie: c } })).status, 200);
  } finally {
    await app.close();
  }
  // and without a built UI, `/` still honours the token, then lands on /list/
  const nu = await boot({ readToken: 'rt', uiDir: path.join(tmp(), 'none') });
  try {
    assert.equal((await fetch(nu.base + '/', { redirect: 'manual' })).status, 401);
    const r = await fetch(nu.base + '/', { redirect: 'manual', headers: { Authorization: 'Bearer rt' } });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/list/');
  } finally {
    await nu.app.close();
  }
});

test('the startup default for the UI folder is ui/dist beside the compiled server', async () => {
  // Without uiDir the hub looks at hub/ui/dist (dist/.. = hub); the result depends on whether the UI was built.
  const { startApp } = await import('./app');
  const app = await startApp({ port: 0, dataDir: tmp(), log: () => {} });
  try {
    const built = fs.existsSync(path.join(__dirname, '..', 'ui', 'dist', 'index.html'));
    const r = await fetch(`http://127.0.0.1:${app.port}/`, { redirect: 'manual' });
    assert.equal(r.status, built ? 200 : 302);
  } finally {
    await app.close();
  }
});
