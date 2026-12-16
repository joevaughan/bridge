import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { RegistryLoader, FILE_POLL_MS, GITHUB_POLL_MS } from './registry-loader';
import { tmp, FakeTimers } from './testkit';

const V1 = `version: 1
workspaces: [ { id: w, name: W } ]
projects:
  - { id: a, name: A, workspace: w, colour: "#B197FC" }
`;
const V2 = V1 + `  - { id: b, name: B, workspace: w, colour: "#38BDF8" }\n`;
const BAD = V1.replace('#B197FC', 'nope');

function fileLoader(file: string, timers = new FakeTimers()) {
  let changes = 0;
  const logs: string[] = [];
  let now = Date.parse('2026-12-16T10:00:00Z');
  const loader = new RegistryLoader({
    file, timers, now: () => now, log: (l) => logs.push(l), onChange: () => changes++,
  });
  return { loader, timers, logs, changes: () => changes, advance: (ms: number) => (now += ms) };
}

/** Writes a file and moves its mtime so a poll sees a change even within one clock tick. */
let bump = 0;
function write(file: string, text: string) {
  fs.writeFileSync(file, text);
  const t = new Date(Date.parse('2026-12-16T10:00:00Z') + ++bump * 1000);
  fs.utimesSync(file, t, t);
}

test('no source: no registry, no error, no timers', () => {
  const timers = new FakeTimers();
  const l = new RegistryLoader({ timers });
  l.start();
  assert.deepEqual(l.state, { source: null, loaded_at: null, error: null, registry: null });
  assert.equal(timers.fns.length, 0);
});

test('file: loaded at start, polled every 10 s, reloaded only when it changed', () => {
  const file = path.join(tmp(), 'registry.yaml');
  write(file, V1);
  const f = fileLoader(file);
  f.loader.start();
  assert.equal(f.timers.fns.length, 1);
  assert.equal(f.timers.fns[0].ms, FILE_POLL_MS);
  assert.equal(f.loader.state.source, 'file');
  assert.equal(f.loader.state.error, null);
  assert.equal(f.loader.state.loaded_at, '2026-12-16T10:00:00.000Z');
  assert.equal(f.loader.state.registry?.projects.length, 1);
  assert.equal(f.changes(), 1);

  f.advance(10_000);
  f.timers.tick();
  assert.equal(f.changes(), 1, 'unchanged file: nothing to report');
  assert.equal(f.loader.state.loaded_at, '2026-12-16T10:00:00.000Z');

  write(file, V2);
  f.advance(10_000);
  f.timers.tick();
  assert.equal(f.changes(), 2);
  assert.equal(f.loader.state.registry?.projects.length, 2);
  assert.equal(f.loader.state.loaded_at, '2026-12-16T10:00:20.000Z');

  // touched, same content: no change event, loaded_at stays
  write(file, V2);
  f.advance(10_000);
  f.timers.tick();
  assert.equal(f.changes(), 2);
  assert.equal(f.loader.state.loaded_at, '2026-12-16T10:00:20.000Z');
});

test('file: a bad edit is rejected whole, the last good registry stays, and fixing it recovers', () => {
  const file = path.join(tmp(), 'registry.yaml');
  write(file, V2);
  const f = fileLoader(file);
  f.loader.start();
  const good = f.loader.state.registry;
  write(file, BAD);
  f.timers.tick();
  assert.equal(f.loader.state.error, 'projects[0].colour: expected #RRGGBB');
  assert.equal(f.loader.state.registry, good);
  assert.equal(f.loader.state.loaded_at, '2026-12-16T10:00:00.000Z');
  assert.equal(f.changes(), 2);
  assert.ok(f.logs.some((l) => l.includes('projects[0].colour')));
  f.timers.tick();
  assert.equal(f.changes(), 2, 'the same error is reported once');
  write(file, V1);
  f.advance(5000);
  f.timers.tick();
  assert.equal(f.loader.state.error, null);
  assert.equal(f.loader.state.registry?.projects.length, 1);
  assert.equal(f.changes(), 3);
});

test('file: starting on a bad or missing file reports the error and holds no registry', () => {
  const dir = tmp();
  const missing = fileLoader(path.join(dir, 'nope.yaml'));
  missing.loader.start();
  assert.match(missing.loader.state.error ?? '', /cannot read .*nope\.yaml: ENOENT/);
  assert.equal(missing.loader.state.registry, null);
  assert.equal(missing.loader.state.source, 'file');
  write(path.join(dir, 'nope.yaml'), V1);
  missing.timers.tick();
  const recovered = missing.loader.state;
  assert.equal(recovered.error, null);
  assert.equal(recovered.registry?.projects.length, 1);

  const file = path.join(dir, 'bad.yaml');
  write(file, BAD);
  const bad = fileLoader(file);
  bad.loader.start();
  assert.equal(bad.loader.state.error, 'projects[0].colour: expected #RRGGBB');
  assert.equal(bad.loader.state.registry, null);
  assert.equal(bad.loader.state.loaded_at, null);
});

test('file: a file that disappears keeps the last good registry and reports the error', () => {
  const file = path.join(tmp(), 'registry.yaml');
  write(file, V1);
  const f = fileLoader(file);
  f.loader.start();
  fs.unlinkSync(file);
  f.timers.tick();
  assert.match(f.loader.state.error ?? '', /ENOENT/);
  assert.equal(f.loader.state.registry?.projects.length, 1);
  write(file, V1);
  f.timers.tick();
  assert.equal(f.loader.state.error, null);
});

test('file wins over repo; stop() stops polling', () => {
  const file = path.join(tmp(), 'registry.yaml');
  write(file, V1);
  let fetched = 0;
  const timers = new FakeTimers();
  const l = new RegistryLoader({ file, repo: 'o/r', timers, fetch: (async () => { fetched++; return new Response(''); }) as typeof fetch, log: () => {} });
  l.start();
  assert.equal(l.state.source, 'file');
  assert.equal(fetched, 0);
  l.stop();
  assert.equal(timers.fns[0].live, false);
});

// ---- GitHub -------------------------------------------------------------------

interface Call { url: string; headers: Record<string, string> }

function ghLoader(replies: Array<() => Response | Promise<Response>>, extra: { token?: string; ref?: string; path?: string } = {}) {
  const calls: Call[] = [];
  const logs: string[] = [];
  let changes = 0;
  const timers = new FakeTimers();
  const loader = new RegistryLoader({
    repo: 'joevaughan/bridge-registry',
    ...extra,
    timers,
    log: (l) => logs.push(l),
    onChange: () => changes++,
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string> });
      const next = replies.shift();
      if (!next) throw new Error('unexpected fetch');
      return next();
    }) as unknown as typeof fetch,
  });
  return { loader, calls, logs, timers, changes: () => changes };
}

const settle = () => new Promise((r) => setTimeout(r, 10));
const ok = (text: string, etag = '"e1"') => () => new Response(text, { status: 200, headers: { etag } });
const status = (n: number) => () => new Response(null, { status: n });

test('github: URL, headers, token, ETag and the 5 minute interval', async () => {
  const g = ghLoader([ok(V1), status(304), ok(V2, '"e2"')], { token: 'ghp_SECRET' });
  g.loader.start();
  await settle();
  assert.equal(g.timers.fns[0].ms, GITHUB_POLL_MS);
  assert.equal(g.loader.state.source, 'github');
  assert.equal(g.loader.state.registry?.projects.length, 1);
  const c = g.calls[0];
  assert.equal(c.url, 'https://api.github.com/repos/joevaughan/bridge-registry/contents/registry.yaml?ref=main');
  assert.equal(c.headers.Accept, 'application/vnd.github.raw+json');
  assert.equal(c.headers.Authorization, 'Bearer ghp_SECRET');
  assert.equal(c.headers['If-None-Match'], undefined);

  await g.loader.poll();
  assert.equal(g.calls.at(-1)!.headers['If-None-Match'], '"e1"');
  assert.equal(g.loader.state.registry?.projects.length, 1);
  const changesAfter304 = g.changes();

  await g.loader.poll();
  assert.equal(g.calls.at(-1)!.headers['If-None-Match'], '"e1"');
  assert.equal(g.loader.state.registry?.projects.length, 2);
  assert.ok(g.changes() > changesAfter304);
  assert.ok(g.logs.every((l) => !l.includes('ghp_SECRET')));
});

test('github: ref and path are honoured and encoded; no token means no Authorization', async () => {
  const g = ghLoader([ok(V1)], { ref: 'feature/x y', path: 'conf/my registry.yaml' });
  g.loader.start();
  await settle();
  assert.equal(
    g.calls[0].url,
    'https://api.github.com/repos/joevaughan/bridge-registry/contents/conf/my%20registry.yaml?ref=feature%2Fx%20y',
  );
  assert.equal(g.calls[0].headers.Authorization, undefined);
});

test('github: failures keep the last good registry and never leak the token', async () => {
  const g = ghLoader(
    [
      ok(V1),
      status(500),
      () => { throw new Error('connect failed for Bearer ghp_SECRET'); },
      status(404),
      ok(BAD, '"e9"'),
      status(304),
      ok(V2, '"e10"'),
    ],
    { token: 'ghp_SECRET' },
  );
  g.loader.start();
  await settle();
  const good = g.loader.state.registry;
  assert.ok(good);

  await g.loader.poll();
  assert.match(g.loader.state.error ?? '', /^github: HTTP 500/);
  assert.equal(g.loader.state.registry, good);

  await g.loader.poll();
  assert.doesNotMatch(g.loader.state.error ?? '', /ghp_SECRET/);
  assert.match(g.loader.state.error ?? '', /connect failed/);
  assert.equal(g.loader.state.registry, good);

  await g.loader.poll();
  assert.match(g.loader.state.error ?? '', /HTTP 404/);

  await g.loader.poll(); // invalid content
  assert.equal(g.loader.state.error, 'projects[0].colour: expected #RRGGBB');
  assert.equal(g.loader.state.registry, good);

  await g.loader.poll(); // 304: the content is still the invalid one
  assert.equal(g.loader.state.error, 'projects[0].colour: expected #RRGGBB');

  await g.loader.poll();
  assert.equal(g.loader.state.error, null);
  assert.equal(g.loader.state.registry?.projects.length, 2);
  for (const l of g.logs) assert.doesNotMatch(l, /ghp_SECRET/);
});

test('github: a bad REGISTRY_REPO is reported and nothing is fetched', async () => {
  const calls: string[] = [];
  const timers = new FakeTimers();
  const l = new RegistryLoader({
    repo: 'not a repo', timers, log: () => {},
    fetch: (async (u: string) => { calls.push(u); return new Response(''); }) as unknown as typeof fetch,
  });
  l.start();
  await l.poll();
  assert.equal(l.state.error, 'REGISTRY_REPO: expected owner/repo');
  assert.equal(l.state.source, null);
  assert.deepEqual(calls, []);
  assert.equal(timers.fns.length, 0);
});
