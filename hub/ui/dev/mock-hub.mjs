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
function stateJson(w) {
  const open = w.sessions.filter((s) => s.status !== 'ended');
  return JSON.stringify({
    blocking: open.filter(blockingOf).length,
    yourTurn: open.filter((s) => !s.stale && s.status === 'done').length,
    working: open.filter((s) => !s.stale && s.status === 'working').length,
    sessions: w.sessions,
    hosts: w.hosts,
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
function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : decodeURIComponent(pathname);
  const file = normalize(join(DIST, rel));
  if (!file.startsWith(DIST)) return json(res, 404, { error: 'not found' });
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

  if (p === '/' && (url.searchParams.has('scenario') || url.searchParams.has('freeze'))) {
    const sc = url.searchParams.get('scenario');
    const set = [];
    if (sc && SCENARIOS.has(sc)) set.push(`scenario=${sc}; Path=/; SameSite=Strict`);
    const w = world(sc && SCENARIOS.has(sc) ? sc : scenarioOf(req));
    if (url.searchParams.has('freeze')) w.frozen = url.searchParams.get('freeze') !== '0';
    if (url.searchParams.has('reset')) worlds.delete(w.name);
    if (set.length) res.setHeader('Set-Cookie', set);
  }

  if (p === '/__dev/offline' && req.method === 'POST') {
    offline = url.searchParams.get('on') !== '0';
    if (offline) for (const w of worlds.values()) for (const c of w.clients) c.destroy();
    return json(res, 200, { offline });
  }

  if (p.startsWith('/api/')) {
    const w = world(scenarioOf(req));
    if (p === '/api/registry' && req.method === 'GET') return json(res, 200, w.registry);
    if (p === '/api/sessions' && req.method === 'GET') return json(res, 200, { sessions: w.sessions });
    if (p === '/api/hosts' && req.method === 'GET') return json(res, 200, { hosts: w.hosts });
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
      res.write(`event: state\ndata: ${stateJson(w)}\n\n`);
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

  if (p === '/list/' || p.startsWith('/list/')) {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Security-Policy': CSP });
    return res.end('The Phase 0 list page is served here by the real hub.\n');
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method' });
  return serveStatic(req, res, p);
});

server.listen(PORT, () => {
  console.log(`mock hub on http://localhost:${PORT}  (scenario ${DEFAULT_SCENARIO}; dist ${DIST})`);
});
