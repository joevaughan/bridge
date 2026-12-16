#!/usr/bin/env node
// A stand-in for the Bridge hub, for developing and reviewing the UI.
// Node standard library only. Serves hub/ui/dist with the hub's exact CSP and
// implements the read API of docs/CONTRACT.md 1.4 and docs/PHASE1.md 1.3 and 2.
//
//   node dev/mock-hub.mjs                     # http://localhost:8790, scenario "rich"
//   PORT=8791 SCENARIO=allclear node dev/mock-hub.mjs
//
// Pick a scenario per browser with /?scenario=rich|allclear|noregistry|empty|many|regerror
// (remembered in a cookie). /?freeze=1 stops the slow scripted changes (screenshots).
// Sign-in (docs/PHASE1.md 1.2) is faked per browser with /?auth=off|signedin|signedout|nohold
// (cookie `auth`, also accepted on /list/): off = an older hub (/api/me says auth none, no
// tokens), signedin = Joe Vaughan, signedout = 401 everywhere until /auth/login is visited
// (which signs in and sends you back), nohold = always 401, even after /auth/login.
// /auth/logout (needs X-Bridge-Action: logout) signs out; /auth/signed-out is a stub page.
// /list/ serves hub/public so the plain page can be tried too.
// Dev-only endpoints: POST /__dev/offline?on=1|0 drops every event stream and refuses
// new ones, to review the disconnected state.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostsFor, itemFor, registryFor, sessionsFor, timelineFor } from './fixtures.mjs';

const PORT = Number(process.env.PORT || 8790);
const DEFAULT_SCENARIO = process.env.SCENARIO || 'rich';
const DIST = resolve(fileURLToPath(new URL('../dist/', import.meta.url)));
const PUBLIC = resolve(fileURLToPath(new URL('../../public/', import.meta.url)));
const AUTH_MODES = new Set(['off', 'signedin', 'signedout', 'nohold']);
export const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const SCENARIOS = new Set(['rich', 'allclear', 'noregistry', 'empty', 'many', 'regerror']);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json' };

// ---- one world per scenario ---------------------------------------------------
const worlds = new Map();
let offline = false;

function world(name) {
  if (!worlds.has(name)) {
    const now = Date.now();
    const registry = registryFor(name, now);
    const sessions = sessionsFor(name, registry, now);
    const timeline = timelineFor(name, sessions, now);
    worlds.set(name, { name, registry, sessions, hosts: hostsFor(name, now), timeline, clients: new Set(), step: 0, frozen: false });
  }
  return worlds.get(name);
}

const blockingOf = (s) => !s.stale && (s.status === 'needs_permission' || s.status === 'needs_input');
// With sign-in faked, hosts carry the 1.2 `token` field (feng is still on the shared token).
const withTokens = (hosts, mode) => (mode === 'off' ? hosts : hosts.map((h) => ({ ...h, token: h.host === 'feng' ? 'shared' : 'own' })));
function stateJson(w, mode = 'off') {
  const open = w.sessions.filter((s) => s.status !== 'ended');
  return JSON.stringify({
    blocking: open.filter(blockingOf).length,
    yourTurn: open.filter((s) => !s.stale && s.status === 'done').length,
    working: open.filter((s) => !s.stale && s.status === 'working').length,
    sessions: w.sessions,
    hosts: withTokens(w.hosts, mode),
  });
}

function send(w, event, data) {
  for (const res of w.clients) res.write(`event: ${event}\ndata: ${data}\n\n`);
}

function transition(w, s, to, extra = {}) {
  const from = s.status;
  const now = new Date().toISOString();
  Object.assign(s, extra, { status: to, status_since: now, last_event_at: now });
  if (to !== 'needs_permission' && to !== 'needs_input') Object.assign(s, { need_kind: '', need_tool: '', need_agent: '', need_options: [] });
  if (to === 'working') s.idle = false;
  const kind = extra.kind || (to === 'working' ? 'working' : to === 'done' ? 'finished' : to === 'ended' ? 'ended' : 'asked');
  const summary = kind === 'working' ? s.last_prompt : kind === 'ended' ? s.end_reason : kind === 'dismissed' ? '' : s.detail;
  delete s.kind;
  const id = (w.timeline.at(-1)?.id ?? 0) + 1;
  const it = itemFor(id, now, kind, from, to, summary, s);
  w.timeline.push(it);
  const h = w.hosts.find((x) => x.host === s.host);
  if (h) h.last_seen = now;
  send(w, 'state', stateJson(w));
  send(w, 'timeline', JSON.stringify(it));
}

// A slow script so transitions can be seen: one change every 8 s.
const SCRIPT = [
  (w) => {
    const s = w.sessions.find((x) => x.id === 'songs-arranger' || x.id === 'ac-songs-arr');
    if (s && s.status === 'working') transition(w, s, 'needs_input', { need_kind: 'plan', need_tool: 'ExitPlanMode', detail: 'Plan ready for approval' });
  },
  (w) => {
    const s = w.sessions.find((x) => x.id === 'lattice-test' || x.id === 'ac-lattice-lead');
    if (s && s.status === 'working') transition(w, s, 'done', { detail: 'Regression tests pass: 42 new cases for pooled aura frames.' });
  },
  (w) => {
    const s = w.sessions.find((x) => x.id === 'songs-arranger' || x.id === 'ac-songs-arr');
    if (s && s.status === 'needs_input') transition(w, s, 'working', { last_prompt: 'Approved: go ahead with the plan' });
  },
  (w) => {
    const s = w.sessions.find((x) => x.id === 'lattice-test' || x.id === 'ac-lattice-lead');
    if (s && s.status === 'done') transition(w, s, 'working', { last_prompt: 'Now cover the edge case where the pool is empty' });
  },
];
setInterval(() => {
  for (const w of worlds.values()) {
    if (w.frozen || !w.clients.size) continue;
    SCRIPT[w.step % SCRIPT.length](w);
    w.step++;
  }
}, 8000).unref();

// ---- http -------------------------------------------------------------------------
function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p[0]).map(([k, v]) => [k, decodeURIComponent(v || '')]));
}
function scenarioOf(req) {
  const c = cookies(req).scenario;
  return SCENARIOS.has(c) ? c : DEFAULT_SCENARIO;
}
function authOf(req) {
  const c = cookies(req).auth;
  return AUTH_MODES.has(c) ? c : 'off';
}
function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function serveStatic(req, res, pathname, root = DIST) {
  let rel = pathname === '/' ? '/index.html' : decodeURIComponent(pathname);
  const file = normalize(join(root, rel));
  if (!file.startsWith(root)) return json(res, 404, { error: 'not found' });
  try {
    const st = await stat(file);
    if (!st.isFile()) throw new Error('not a file');
    const body = await readFile(file);
    const hashed = rel.startsWith('/assets/');
    res.writeHead(200, {
      'Content-Type': TYPES[extname(file)] || 'application/octet-stream',
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    res.end(body);
  } catch {
    if (rel === '/index.html') {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      return res.end('dist/ is missing: run `npm run build` first.\n');
    }
    res.writeHead(404, { 'Content-Type': 'text/plain', 'Content-Security-Policy': CSP });
    res.end('not found\n');
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const auth = authOf(req);
  const setAuth = (mode) => res.setHeader('Set-Cookie', `auth=${mode}; Path=/; SameSite=Lax`);
  if (url.searchParams.has('auth') && AUTH_MODES.has(url.searchParams.get('auth')) && !p.startsWith('/api/')) {
    setAuth(url.searchParams.get('auth'));
    req.headers.cookie = (req.headers.cookie || '') + `; auth=${url.searchParams.get('auth')}`;
  }
  const mode = authOf(req);

  if (p === '/auth/login') {
    // A fake sign-in: signs in (except "nohold"), then back to `return`.
    let back = url.searchParams.get('return') || '/';
    if (!back.startsWith('/') || back.startsWith('//') || back.includes('\\')) back = '/';
    // Drop the dev-only ?auth= from the way back, or it would undo the sign-in.
    try {
      const u = new URL(back, 'http://x');
      u.searchParams.delete('auth');
      back = u.pathname + u.search;
    } catch {
      back = '/';
    }
    if (mode !== 'nohold') setAuth('signedin');
    res.writeHead(302, { Location: back, 'Cache-Control': 'no-store', ...(res.getHeader('Set-Cookie') ? { 'Set-Cookie': res.getHeader('Set-Cookie') } : {}) });
    return res.end();
  }
  if (p === '/auth/logout' && req.method === 'POST') {
    if (req.headers['x-bridge-action'] !== 'logout') return json(res, 403, { error: 'missing X-Bridge-Action' });
    setAuth('signedout');
    return json(res, 200, { ok: true, redirect: '/auth/signed-out' });
  }
  if (p === '/auth/signed-out') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Security-Policy': CSP });
    return res.end('Signed out (mock). Open /auth/login to sign in.\n');
  }

  if (p === '/' && (url.searchParams.has('scenario') || url.searchParams.has('freeze'))) {
    const sc = url.searchParams.get('scenario');
    const set = [];
    if (sc && SCENARIOS.has(sc)) set.push(`scenario=${sc}; Path=/; SameSite=Strict`);
    const w = world(sc && SCENARIOS.has(sc) ? sc : scenarioOf(req));
    if (url.searchParams.has('freeze')) w.frozen = url.searchParams.get('freeze') !== '0';
    if (url.searchParams.has('reset')) worlds.delete(w.name);
    if (set.length) res.setHeader('Set-Cookie', [...[res.getHeader('Set-Cookie') ?? []].flat(), ...set]);
  }

  if (p === '/__dev/offline' && req.method === 'POST') {
    offline = url.searchParams.get('on') !== '0';
    if (offline) for (const w of worlds.values()) for (const c of w.clients) c.destroy();
    return json(res, 200, { offline });
  }

  if (p.startsWith('/api/')) {
    if (p === '/api/me' && (mode === 'off')) return json(res, 200, { auth: 'none' });
    if (mode === 'signedout' || mode === 'nohold') return json(res, 401, { error: 'unauthorized', login: '/auth/login' });
    if (p === '/api/me') return json(res, 200, { auth: 'oidc', user: { name: 'Joe Vaughan', username: 'joe', email: 'joe@example.com' }, expires_at: new Date(Date.now() + 864e5).toISOString() });
    const w = world(scenarioOf(req));
    if (p === '/api/registry' && req.method === 'GET') return json(res, 200, w.registry);
    if (p === '/api/sessions' && req.method === 'GET') return json(res, 200, { sessions: w.sessions });
    if (p === '/api/hosts' && req.method === 'GET') return json(res, 200, { hosts: withTokens(w.hosts, mode) });
    if (p === '/api/timeline' && req.method === 'GET') {
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 50));
      const before = Number(url.searchParams.get('before')) || Infinity;
      const items = w.timeline.filter((i) => i.id < before).sort((a, b) => b.id - a.id).slice(0, limit);
      return json(res, 200, { items });
    }
    if (p === '/api/events' && req.method === 'GET') {
      if (offline) {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(`event: state\ndata: ${stateJson(w, mode)}\n\n`);
      w.clients.add(res);
      const hb = setInterval(() => res.write(': hb\n\n'), 20000);
      req.on('close', () => {
        clearInterval(hb);
        w.clients.delete(res);
      });
      return;
    }
    const m = /^\/api\/sessions\/([^/]+)\/dismiss$/.exec(p);
    if (m && req.method === 'POST') {
      if (req.headers['x-bridge-action'] !== 'dismiss') return json(res, 403, { error: 'missing X-Bridge-Action' });
      const s = w.sessions.find((x) => x.id === decodeURIComponent(m[1]));
      if (!s) return json(res, 404, { error: 'unknown session' });
      if (s.status === 'ended') return json(res, 200, { ok: true, changed: false });
      s.end_reason = 'dismissed';
      s.ended_at = new Date().toISOString();
      transition(w, s, 'ended', { kind: 'dismissed', stale: false });
      return json(res, 200, { ok: true, changed: true });
    }
    return json(res, 404, { error: 'not found' });
  }

  if (p === '/list' || p.startsWith('/list/')) {
    if (p === '/list') {
      res.writeHead(302, { Location: '/list/' });
      return res.end();
    }
    return serveStatic(req, res, p === '/list/' ? '/' : p.slice(5), PUBLIC);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method' });
  return serveStatic(req, res, p);
});

server.listen(PORT, () => {
  console.log(`mock hub on http://localhost:${PORT}  (scenario ${DEFAULT_SCENARIO}; dist ${DIST})`);
});
