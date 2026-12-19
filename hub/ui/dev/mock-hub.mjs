#!/usr/bin/env node
// A stand-in for the Bridge hub, for developing and reviewing the UI.
// Node standard library plus `ws` (a devDependency, for /api/terminal). Serves hub/ui/dist
// with the hub's exact CSP and implements the read API of docs/CONTRACT.md 1.4 and
// docs/PHASE1.md 1.3, 2 and 12 (the screen's side of increment 1.3).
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
//
// Increment 1.3 (only when signed in, as on the real hub): sessions on pyra and feng carry
// `terminal` / `transcript`, /api/hosts carries `agent`, GET /api/sessions/<id>/transcript
// serves a canned transcript (paging: newest page first, `after=`, `before=`), and the
// WebSocket /api/terminal (subprotocol bridge-term.v1) is a pretend terminal: a coloured
// snapshot, a line every second, echo only in keys mode, keys / resize / close honoured,
// keys mode dropped after `idle` ms without input (default 5 min).
//   POST /__dev/term?refuse=1|0     the host refuses keys (answers mode watch)
//   POST /__dev/term?agent=0|1      the agents disconnect (503 agent_offline, open terminals exit)
//   POST /__dev/term?exit=<s>       new terminals send `exit` after s seconds (0 = never)
//   POST /__dev/term?idle=<ms>      keys-mode idle limit
//   POST /__dev/term?size=<c>x<r>   open terminals get {"t":"size"} (the real pane was resized)
//   POST /__dev/term?reset=1        all of the above back to defaults, logs cleared
//   GET  /__dev/term-log            every frame the browser sent ({frames:[{ts,term,mode,t,…}]})
//   POST /__dev/transcript-add?sid=<id>&n=<n>  append n transcript items
//
// Phase 2.1 (scenario "decide", signed in): sessions carry `request`; POST
// /api/requests/<id>/decision is recorded.
//   POST /__dev/decide?answer=ok|409|410|500  how the decision endpoint answers
//   POST /__dev/decide?delay=<ms>             hold each decision answer that long
//   POST /__dev/decide?vanish=<session id>    the request ends (answered at the terminal); &moveon=1 also sets it working
//   POST /__dev/decide?reset=1                defaults, log cleared, scenario rebuilt
//   GET  /__dev/decisions                     every decision POST: {decisions:[{id,status,body,…}]}
//
// Phase 2.2 (scenario "rich", signed in): sessions carry `ask` and `report`; /api/reports,
// /api/reports/<id>/read, /api/reports/read-all and /api/asks/<id>/answer are served.
//   POST /__dev/asks?answer=ok|409|410|500    how the answer endpoint answers
//   POST /__dev/asks?vanish=<session id>      the question ends
//   POST /__dev/asks?reset=1                  defaults, logs cleared, "rich" rebuilt
//   POST /__dev/report?sid=<id>&kind=<k>&title=<t>   push a report live (SSE `report`)
//   POST /__dev/prompt?sid=<id>               a new prompt: clears needs_you for a blocked report
//   GET  /__dev/answers, GET /__dev/reads     what the browser sent
//
// Phase 3.1 (scenarios "rich" and "review", signed in): the editor on fyre (session rv-editor)
// waits on v2 of a chapter (v1 answered "changes" with two comments and an edit); a review from
// back-issues has no session. GET/PUT/POST/DELETE under /api/reviews as PHASE3.md 3.3; the
// session field `review` (+ `reviews_pending`) and the SSE `review` event as 3.4.
//   POST /__dev/review?verdict=ok|409|410|500   how the verdict endpoint answers
//   POST /__dev/review?save=fail|ok             draft saves (PUT …/files/<n>) fail with 500
//   POST /__dev/review?comment=fail|ok          new comments fail with 500
//   POST /__dev/review?reset=1                  defaults, log cleared, worlds rebuilt
//   GET  /__dev/reviews                         {log:[what the browser sent], reviews:[as stored]}
// Phase 3.2 (scenarios "rich" and "audio"): the producer on fyre (session au-producer) waits on v2
// of an episode's mix (v1 answered with a cut, a note and a re-render). v2 holds the mix (no peaks:
// the browser makes them), the script as text, and stings.wav (no timeline). The audio is a WAV
// synthesised in review-audio.mjs. GET …/files/<n>/audio (Range), PUT …/media, edits as 10.2.
//   POST /__dev/review?edit=fail|ok             edit saves (POST/PUT/DELETE …/edits) fail with 500
// Phase 4.1 (scenario "rich", signed in): the controller (session ctl-agent on fyre), its chat
// with a scripted reply, pause, activity (two pages), marks on cards and the ribbon.
//   POST /__dev/controller?state=ready|off|away|paused|not_steerable
//   POST /__dev/controller?deliver=ok|fail|offline|unanswered&delay=<ms>   how the next message goes
//   POST /__dev/controller?reset=1                defaults, chat and activity rebuilt
//   GET  /__dev/controller                         {log, chat, paused}
// Phase 4.1b (signed in): POST /api/attachments (streamed), DELETE and GET …/content; the four sends
// take "attachments":[ids]; each bound one is "fetched" after a delay (SSE `attachment` {id}).
//   POST /__dev/attach?slow=<ms per chunk>          read uploads slowly (progress shows)
//   POST /__dev/attach?upload=ok|fail|store_full|net how uploads answer
//   POST /__dev/attach?fetch=ok|never&fetchms=<ms>   whether and when sessions fetch them
//   GET  /__dev/attach                               {log, store}
//   POST /__dev/review?audio=404|bad|ok         audio answered 404 (as pruned), or bytes no browser plays
//
// Phase 2.3 (signed in): hosts carry `can` / `launch` (pyra launches and steers, feng steers,
// fyre neither); sessions on pyra and feng carry `steer`. Launches: a folder under
// /home/joe/src/new-* asks for trust, one with "broken" in it fails, others run.
//   POST /__dev/steer?refuse=<code>[&op=prompt|interrupt|end|mode][&once=1]   refuse with a code
//   POST /__dev/steer?answer=504[&op=…]       the host does not answer
//   POST /__dev/steer?delay=<ms>              hold each steer answer
//   POST /__dev/steer?launch_refuse=<code>    POST /api/launches refuses
//   POST /__dev/steer?nolaunch=1              no host can launch
//   POST /__dev/steer?reset=1                 all of it back, logs and launches cleared
//   GET  /__dev/steers                        {steers:[…], launches:[…]}: what the browser sent
//   GET /api/asks also lists two questions that belong to no session the hub knows.
//   HUB_LIKE=1 (environment): transcripts answer only found/items/next and ignore `before`,
//   as the 1.3 hub does today (the agent itself sends more/first and honours before).
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { hostsFor, itemFor, registryFor, sessionsFor, timelineFor } from './fixtures.mjs';
import { decideScenario } from './decide-fixtures.mjs';
import { session as makeSession } from './fixtures.mjs';
import { attachDevSet, attachDump, attachRoute, bind as bindAttach, checkIds, recentFor, setAttachEmit, upload as uploadAttachment } from './attach-mock.mjs';
import { bindCtlSession, ctlAnswers, ctlApi, ctlDevSet, ctlDump, ctlMarks, CTL_SID, CTL_TIMELINE } from './controller-mock.mjs';
import { audioDev, audioReviewsFor, resetAudioDev, serveAudio } from './review-audio.mjs';
import { pendingCount, resetReviewDev, reviewApi, reviewDev, reviewLog, reviewsFor, sessionReview } from './review-mock.mjs';
import { capsFor, dirs, folders, launch, launches, launchLog, publicLaunch, resetSteer, STEER_HOSTS, steerDev, steerLog, steerOp, trust } from './steer-mock.mjs';
import { askSessions, asksFor, liveReport, orphanAsksFor, reportsFor, requestsFor, undeliveredFor } from './ask-fixtures.mjs';
import { agentFor, nextItem, page, snapshotFor, termFields, tickLine, transcriptFor } from './term-fixtures.mjs';

const PORT = Number(process.env.PORT || 8790);
const DEFAULT_SCENARIO = process.env.SCENARIO || 'rich';
const DIST = resolve(fileURLToPath(new URL('../dist/', import.meta.url)));
const PUBLIC = resolve(fileURLToPath(new URL('../../public/', import.meta.url)));
const AUTH_MODES = new Set(['off', 'signedin', 'signedout', 'nohold']);
export const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const SCENARIOS = new Set(['rich', 'allclear', 'noregistry', 'empty', 'many', 'regerror', 'decide', 'review', 'audio']);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json' };

// ---- one world per scenario ---------------------------------------------------
const worlds = new Map();
let offline = false;
const DEV_DEFAULT = { refuse: false, agentUp: true, exitAfter: 0, idleMs: 5 * 60_000 };
const dev = { ...DEV_DEFAULT };
const agentSince = new Date().toISOString();
/** Every frame a browser sent on /api/terminal, for shoot.py to check. */
let termLog = [];
const terms = new Set();

function world(name) {
  if (!worlds.has(name)) {
    const now = Date.now();
    const registry = registryFor(name, now);
    const decide = name === 'decide' ? decideScenario(registry, now) : null;
    const rich = name === 'rich';
    const sessions = decide ? decide.sessions : [...sessionsFor(name, registry, now), ...(rich ? askSessions(registry, now) : [])];
    const timeline = timelineFor(name, sessions, now);
    // 2.1: pending requests by session id ("decide", plus one beside a question in "rich").
    const requests = decide ? decide.requests : rich ? requestsFor(now) : new Map();
    // 2.2: questions by session id, and the reports, in scenario "rich".
    const asks = rich ? asksFor(now) : new Map();
    const reports = rich ? reportsFor(now) : [];
    const orphans = rich ? orphanAsksFor(now) : [];
    // 2.3: sessions on hosts that steer carry a pane the hub knows.
    if (rich) {
      for (const s of sessions) if (STEER_HOSTS.has(s.host) && s.status !== 'ended' && !s.stale) s.steerable = true;
      const iv = sessions.find((x) => x.id === 'qs-author');
      if (iv) Object.assign(iv, { status: 'interrupted', permission_mode: 'plan' });
      const sa = sessions.find((x) => x.id === 'songs-arranger');
      if (sa) sa.permission_mode = 'acceptEdits';
    }
    const undelivered = rich ? undeliveredFor(now) : [];
    // 4.1: the controller's own session on fyre, a session it started, its prompt and interrupt on
    // the timeline, and the questions it answered (`answered_by_controller` on the asking sessions).
    if (rich) {
      const cs = makeSession(registry, now, { id: CTL_SID, host: 'fyre', label: 'agent', project: 'agent', cwd: 'C:\\Users\\joe\\agent', status: 'ready', since: 2, detail: 'Waiting for Joe' });
      sessions.push(cs);
      bindCtlSession(cs);
      for (const id of ['lattice-test', 'lattice-lead']) {
        const x = sessions.find((y) => y.id === id);
        if (x) x.started_by = 'controller';
      }
      let tid = 9000;
      for (const [min, sid, kind, from, to, summary] of CTL_TIMELINE) {
        const x = sessions.find((y) => y.id === sid);
        if (x) timeline.push({ ...itemFor(++tid, new Date(now - min * 60_000).toISOString(), kind, from, to, summary, x), by: 'controller' });
      }
      for (const [sid, a] of ctlAnswers(now)) {
        const x = sessions.find((y) => y.id === sid);
        if (x) x.answered_by_controller = a;
      }
    }
    // 3.1: the editor on fyre waits on v2 of a chapter; another review has no session ("rich" and "review").
    let reviews = [];
    if (rich || name === 'review') {
      const ed = makeSession(registry, now, { id: 'rv-editor', pid: 'quills-and-swoon', host: 'fyre', label: 'quills-and-swoon/editor', cwd: 'E:\\src\\veoj\\quills-and-swoon', status: 'done', since: 14, prompt: 'Revise chapter 4 from the notes and submit it for review', detail: 'Submitted chapter 4 (v2) for review.' });
      sessions.push(ed);
      reviews = reviewsFor(now, ed.id);
    }
    // 3.2: the producer on fyre waits on v2 of an episode's mix ("rich" and "audio").
    if (rich || name === 'audio') {
      const pr = makeSession(registry, now, { id: 'au-producer', pid: 'sparks-and-shrapnel', host: 'fyre', label: 'sparks-and-shrapnel/producer', cwd: 'E:\\src\\veoj\\Lattice-Studio', status: 'done', since: 6, prompt: 'Apply the edit list to S01E01 and submit the new mix', detail: 'Submitted the S01E01 mix (v2) for review.' });
      sessions.push(pr);
      reviews = [...reviews, ...audioReviewsFor(now, pr.id)];
    }
    worlds.set(name, { name, registry, sessions, requests, asks, reports, orphans, undelivered, reviews, hosts: hostsFor(name, now), timeline, clients: new Set(), step: 0, frozen: false });
  }
  return worlds.get(name);
}

const blockingOf = (s) => !s.stale && (s.status === 'needs_permission' || s.status === 'needs_input');
// With sign-in faked, hosts carry the 1.2 `token` field (feng is still on the shared token).
const withTokens = (hosts, mode) => (mode === 'off' ? hosts : hosts.map((h) => ({ ...h, token: h.host === 'feng' ? 'shared' : 'own' })));
// 1.3 fields exist only in sign-in mode for a signed-in person (as on the real hub).
const withAgents = (hosts, mode) => (mode !== 'signedin' ? hosts : hosts.map((h) => {
  const agent = agentFor(h.host, dev.agentUp, agentSince);
  return withCaps(agent ? { ...h, agent } : h, mode);
}));
// 2.3: what each host lets the Bridge do (signed in only).
function withCaps(h, mode) {
  const c = mode === 'signedin' ? capsFor(h.host) : null;
  return c ? { ...h, ...c } : h;
}
// 2.1: `request` only for a signed-in person, never for a host token or with sign-in off.
const sessionsOut = (w, mode) =>
  mode !== 'signedin'
    ? w.sessions.map(({ answered_by_controller, ...s }) => s)
    : w.sessions.map((s) => ({ ...s, ...termFields(s, dev.agentUp), request: publicRequest(w.requests.get(s.id)), ask: publicAsk(w.asks.get(s.id)), report: sessionReport(w, s.id), needs_you: needsYou(w, s), ...sessionReview(w.reviews, s.id), ...ctlMarks(s), ...(recentFor(s.id).length ? { attachments_recent: recentFor(s.id) } : {}), steer: !!s.steerable && s.status !== 'ended', ...(s.tmux ? { terminal: { host: s.host, tmux: s.tmux }, transcript: true } : {}) }));
/** The hub's text-free flag: a pending question, or an unread blocked report no new prompt has cleared. */
function needsYou(w, s) {
  const r = latestReport(w, s.id);
  return w.asks.has(s.id) || (!!r && r.kind === 'blocked' && r.unread && !r.cleared) || !!sessionReview(w.reviews, s.id).review;
}
function publicAsk(a) {
  if (!a) return null;
  const { answered, ...pub } = a;
  return pub;
}
function latestReport(w, sid) {
  let best = null;
  for (const r of w.reports) if (r.session_id === sid && (!best || r.at > best.at)) best = r;
  return best;
}
function sessionReport(w, sid) {
  const r = latestReport(w, sid);
  return r ? { id: r.id, kind: r.kind, title: r.title, at: r.at, unread: r.unread } : null;
}
// ---- 2.2 answers and reads ------------------------------------------------------------
const ASK_DEFAULT = { answer: 'ok' };
const askDev = { ...ASK_DEFAULT };
let answerLog = [];
let readLog = [];
let dismissFails = false;
function publicRequest(r) {
  if (!r) return null;
  const { decided, ...pub } = r;
  return pub;
}
// ---- 2.1 decisions: what the browser sent, and how the mock answers --------------------
const DECIDE_DEFAULT = { answer: 'ok', delayMs: 0 };
const decideDev = { ...DECIDE_DEFAULT };
let decisionLog = [];
function stateJson(w, mode = 'off') {
  const open = w.sessions.filter((s) => s.status !== 'ended');
  // Signed in (2.1, 2.2): a request, a question or an unread blocked report is waiting on you too.
  const waits = (s) => mode === 'signedin' && !s.stale && (w.requests.has(s.id) || needsYou(w, s));
  // Questions and reviews with no session count too (a pending review is waiting on you, 3.4).
  const known = new Set(w.sessions.map((x) => x.id));
  const loneReviews = w.reviews.filter((r) => r.state === 'pending' && !r.dismissed && (!r.session_id || !known.has(r.session_id))).length;
  const orphans = mode === 'signedin' ? w.orphans.filter((a) => !a.answered).length + loneReviews : 0;
  return JSON.stringify({
    blocking: open.filter((s) => blockingOf(s) || waits(s)).length + orphans,
    yourTurn: open.filter((s) => !s.stale && !waits(s) && (s.status === 'done' || s.status === 'interrupted')).length,
    working: open.filter((s) => !s.stale && !waits(s) && s.status === 'working').length,
    sessions: sessionsOut(w, mode),
    hosts: withTokens(w.hosts, mode).map((h) => withCaps(h, mode)),
  });
}

function send(w, event, data) {
  for (const res of w.clients) res.write(`event: ${event}\ndata: ${data}\n\n`);
}
/** State goes to each stream in its own sign-in mode. */
function sendState(w) {
  for (const res of w.clients) res.write(`event: state\ndata: ${stateJson(w, res.bridgeMode)}\n\n`);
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
  sendState(w);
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

  if (p === '/__dev/term' && req.method === 'POST') {
    const q = url.searchParams;
    if (q.get('reset') === '1') {
      Object.assign(dev, DEV_DEFAULT);
      termLog = [];
    }
    if (q.has('refuse')) dev.refuse = q.get('refuse') === '1';
    if (q.has('exit')) dev.exitAfter = Math.max(0, Number(q.get('exit')) || 0);
    if (q.has('idle')) dev.idleMs = Math.max(200, Number(q.get('idle')) || DEV_DEFAULT.idleMs);
    if (q.has('size')) {
      // The real pane is resized on the host: every open terminal hears {"t":"size"}.
      const m = /^(\d+)x(\d+)$/.exec(q.get('size') || '');
      if (m) for (const t of terms) t.size(Number(m[1]), Number(m[2]));
    }
    if (q.has('agent')) {
      dev.agentUp = q.get('agent') !== '0';
      if (!dev.agentUp) for (const t of [...terms]) t.end('the agent on ' + t.host + ' disconnected');
      for (const w of worlds.values()) sendState(w);
    }
    return json(res, 200, { ...dev });
  }
  if (p === '/__dev/term-log' && req.method === 'GET') return json(res, 200, { frames: termLog });
  if (p === '/__dev/decide' && req.method === 'POST') {
    const q = url.searchParams;
    if (q.get('reset') === '1') {
      Object.assign(decideDev, DECIDE_DEFAULT);
      decisionLog = [];
      worlds.delete('decide');
    }
    if (q.has('answer')) decideDev.answer = ['ok', '409', '410', '500'].includes(q.get('answer')) ? q.get('answer') : 'ok';
    if (q.has('delay')) decideDev.delayMs = Math.max(0, Number(q.get('delay')) || 0);
    if (q.has('vanish')) {
      // The request ends (answered at the terminal): the session carries on working.
      const w = world('decide');
      const sid = q.get('vanish');
      const s = w.sessions.find((x) => x.id === sid);
      if (w.requests.delete(sid) && s) {
        // &moveon=1: the session also carries on working (otherwise only the request ends).
        if (q.get('moveon') === '1') Object.assign(s, { status: 'working', status_since: new Date().toISOString(), last_prompt: s.last_prompt || 'Carrying on' });
        sendState(w);
      }
    }
    return json(res, 200, { ...decideDev });
  }
  if (p === '/__dev/decisions' && req.method === 'GET') return json(res, 200, { decisions: decisionLog });
  if (p === '/__dev/review' && req.method === 'POST') {
    const q = url.searchParams;
    if (q.get('reset') === '1') {
      resetReviewDev();
      resetAudioDev();
      worlds.delete('rich');
      worlds.delete('review');
      worlds.delete('audio');
    }
    if (q.has('edit')) audioDev.edit = q.get('edit') === 'fail' ? 'fail' : 'ok';
    if (q.has('audio')) audioDev.audio = ['404', 'bad'].includes(q.get('audio')) ? q.get('audio') : 'ok';
    if (q.has('verdict')) reviewDev.verdict = ['ok', '409', '410', '500'].includes(q.get('verdict')) ? q.get('verdict') : 'ok';
    if (q.has('save')) reviewDev.save = q.get('save') === 'fail' ? 'fail' : 'ok';
    if (q.has('comment')) reviewDev.comment = q.get('comment') === 'fail' ? 'fail' : 'ok';
    return json(res, 200, { ...reviewDev, ...audioDev });
  }
  if (p === '/__dev/controller' && req.method === 'POST') {
    const out = ctlDevSet(url.searchParams);
    if (url.searchParams.get('reset') === '1') worlds.delete('rich');
    ctlEmit('controller');
    return json(res, 200, out);
  }
  if (p === '/__dev/controller' && req.method === 'GET') return json(res, 200, ctlDump());
  if (p === '/__dev/attach' && req.method === 'POST') return json(res, 200, attachDevSet(url.searchParams));
  if (p === '/__dev/attach' && req.method === 'GET') return json(res, 200, attachDump());
  if (p === '/__dev/reviews' && req.method === 'GET') {
    const w = world(url.searchParams.get('scenario') || scenarioOf(req));
    return json(res, 200, { log: reviewLog, reviews: w.reviews.map((r) => ({ ...r, files: r.files.map(({ _bytes, ...f }) => f) })) });
  }
  if (p === '/__dev/steer' && req.method === 'POST') {
    const q = url.searchParams;
    if (q.get('reset') === '1') {
      resetSteer();
      launches.length = 0;
    }
    if (q.has('refuse')) steerDev.refuse = q.get('refuse');
    if (q.has('op')) steerDev.op = q.get('op');
    if (q.has('once')) steerDev.once = q.get('once') === '1';
    if (q.has('answer')) steerDev.answer = q.get('answer');
    if (q.has('delay')) steerDev.delayMs = Number(q.get('delay')) || 0;
    if (q.has('launch_refuse')) steerDev.launchRefuse = q.get('launch_refuse');
    if (q.has('nolaunch')) {
      steerDev.noLaunch = q.get('nolaunch') === '1';
      for (const w of worlds.values()) sendState(w);
    }
    return json(res, 200, { ...steerDev });
  }
  if (p === '/__dev/steers' && req.method === 'GET') return json(res, 200, { steers: steerLog, launches: launchLog });
  if (p === '/__dev/asks' && req.method === 'POST') {
    const q = url.searchParams;
    if (q.get('reset') === '1') {
      Object.assign(askDev, ASK_DEFAULT);
      answerLog = [];
      readLog = [];
      worlds.delete('rich');
    }
    if (q.has('answer')) askDev.answer = ['ok', '409', '410', '500'].includes(q.get('answer')) ? q.get('answer') : 'ok';
    if (q.has('vanish')) {
      const w = world('rich');
      if (w.asks.delete(q.get('vanish'))) sendState(w);
    }
    return json(res, 200, { ...askDev });
  }
  if (p === '/__dev/answers' && req.method === 'GET') return json(res, 200, { answers: answerLog });
  if (p === '/__dev/prompt' && req.method === 'POST') {
    // A new prompt in a session: clears "needs you" for a blocked report, leaves it unread.
    const w = world('rich');
    for (const r of w.reports) if (r.session_id === url.searchParams.get('sid')) r.cleared = true;
    sendState(w);
    return json(res, 200, { ok: true });
  }
  if (p === '/__dev/reads' && req.method === 'GET') return json(res, 200, { reads: readLog });
  if (p === '/__dev/dismiss-fails' && req.method === 'POST') {
    dismissFails = url.searchParams.get('on') === '1';
    return json(res, 200, { ok: true, on: dismissFails });
  }
  if (p === '/__dev/report' && req.method === 'POST') {
    // Push a report live: stored, then the SSE `report` event (persons only) and a new state.
    const w = world('rich');
    const q = url.searchParams;
    const s = w.sessions.find((x) => x.id === (q.get('sid') || 'lattice-lead'));
    const r = liveReport(Date.now(), s, q.get('kind'), q.get('title'));
    w.reports.push(r);
    const ev = JSON.stringify({ id: r.id, session_id: r.session_id, host: r.host, kind: r.kind, title: r.title, at: r.at });
    for (const c of w.clients) if (c.bridgeMode === 'signedin') c.write(`event: report\ndata: ${ev}\n\n`);
    sendState(w);
    return json(res, 200, { id: r.id });
  }
  if (p === '/__dev/transcript-add' && req.method === 'POST') {
    const w = world(scenarioOf(req));
    const t = transcriptOf(w, url.searchParams.get('sid') || '');
    const n = Math.max(1, Math.min(50, Number(url.searchParams.get('n')) || 1));
    for (let k = 0; k < n; k++) t.items.push(nextItem(t.items, Date.now()));
    return json(res, 200, { last: t.items.at(-1)?.i ?? null });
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
    if (p === '/api/sessions' && req.method === 'GET') return json(res, 200, { sessions: sessionsOut(w, mode) });
    if (p === '/api/hosts' && req.method === 'GET') return json(res, 200, { hosts: withAgents(withTokens(w.hosts, mode), mode) });
    if (p === '/api/reports' && req.method === 'GET') {
      if (mode !== 'signedin') return json(res, 403, { error: 'sign_in_required' });
      const q = url.searchParams;
      const limit = Math.max(1, Math.min(200, Number(q.get('limit')) || 50));
      let list = [...w.reports].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? 1 : -1));
      if (q.get('kind')) list = list.filter((r) => r.kind === q.get('kind'));
      if (q.get('session_id')) list = list.filter((r) => r.session_id === q.get('session_id'));
      if (q.get('before')) {
        const i = list.findIndex((r) => r.id === q.get('before'));
        list = i >= 0 ? list.slice(i + 1) : list;
      }
      const shape = (r) => {
        const { cleared, ...pub } = r;
        const s = w.sessions.find((x) => x.id === r.session_id);
        return { agent: null, cwd: s?.cwd ?? '', ...pub };
      };
      return json(res, 200, { reports: list.slice(0, limit).map(shape) });
    }
    if (p === '/api/reports/read-all' && req.method === 'POST') {
      if (mode !== 'signedin') return json(res, 403, { error: 'sign_in_required' });
      readLog.push({ ts: new Date().toISOString(), id: '*', action: req.headers['x-bridge-action'] || null });
      if (req.headers['x-bridge-action'] !== 'read') return json(res, 403, { error: 'missing X-Bridge-Action' });
      let count = 0;
      for (const r of w.reports) if (r.unread) (r.unread = false), count++;
      sendState(w);
      return json(res, 200, { ok: true, count });
    }
    const rr = /^\/api\/reports\/([^/]+)\/read$/.exec(p);
    if (rr && req.method === 'POST') {
      if (mode !== 'signedin') return json(res, 403, { error: 'sign_in_required' });
      const id = decodeURIComponent(rr[1]);
      readLog.push({ ts: new Date().toISOString(), id, action: req.headers['x-bridge-action'] || null });
      if (req.headers['x-bridge-action'] !== 'read') return json(res, 403, { error: 'missing X-Bridge-Action' });
      const r = w.reports.find((x) => x.id === id);
      if (!r) return json(res, 404, { error: 'unknown report' });
      const changed = r.unread;
      r.unread = false;
      sendState(w);
      return json(res, 200, { ok: true, changed });
    }
    // Dismiss a report: deleted, and every signed-in page is told.
    // POST /__dev/dismiss-fails?on=1|0 makes it answer 500 instead (the row must come back).
    const rd = /^\/api\/reports\/([^/]+)\/dismiss$/.exec(p);
    if (rd && req.method === 'POST') {
      if (mode !== 'signedin') return json(res, 403, { error: 'sign_in_required' });
      const id = decodeURIComponent(rd[1]);
      readLog.push({ ts: new Date().toISOString(), id, action: req.headers['x-bridge-action'] || null });
      if (req.headers['x-bridge-action'] !== 'dismiss') return json(res, 403, { error: 'missing X-Bridge-Action' });
      if (dismissFails) return json(res, 500, { error: 'dev: dismiss fails' });
      const i = w.reports.findIndex((x) => x.id === id);
      if (i < 0) return json(res, 404, { error: 'not_found' });
      w.reports.splice(i, 1);
      for (const c of w.clients) if (c.bridgeMode === 'signedin') c.write(`event: report_gone\ndata: ${JSON.stringify({ id })}\n\n`);
      sendState(w);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/asks' && req.method === 'GET') {
      // Every pending question, including those that belong to no session the hub knows.
      if (mode !== 'signedin') return json(res, 403, { error: 'sign_in_required' });
      const onSessions = [...w.asks.entries()].filter(([, a]) => !a.answered).map(([sid, a]) => {
        const s = w.sessions.find((x) => x.id === sid);
        return { ...publicAsk(a), session_id: sid, host: s?.host ?? '', label: s?.label ?? '', cwd: s?.cwd ?? '' };
      });
      return json(res, 200, { asks: [...onSessions, ...w.orphans.filter((a) => !a.answered).map(publicAsk)], undelivered: w.undelivered });
    }
    // ---- 2.3 ----
    if (p === '/api/launches' && (req.method === 'GET' || req.method === 'POST')) {
      if (mode !== 'signedin') return json(res, 403, { error: 'sign_in_required' });
      if (req.method === 'GET') return json(res, 200, { launches: launches.slice(0, 50).map(publicLaunch) });
      if (req.headers['x-bridge-action'] !== 'launch') return json(res, 403, { error: 'missing X-Bridge-Action' });
      const body = await readJson(req);
      const [st, out] = launch(body, emitLaunch, (l) => addLaunched(l));
      return json(res, st, out);
    }
    const lt = /^\/api\/launches\/([^/]+)\/trust$/.exec(p);
    if (lt && req.method === 'POST') {
      if (mode !== 'signedin') return json(res, 403, { error: 'sign_in_required' });
      if (req.headers['x-bridge-action'] !== 'trust') return json(res, 403, { error: 'missing X-Bridge-Action' });
      const [st, out] = trust(decodeURIComponent(lt[1]), await readJson(req));
      return json(res, st, out);
    }
    const hd = /^\/api\/hosts\/([^/]+)\/(dirs|folders)$/.exec(p);
    if (hd && req.method === 'GET') {
      if (mode !== 'signedin') return json(res, 403, { error: 'sign_in_required' });
      const host = decodeURIComponent(hd[1]);
      const [st, out] = hd[2] === 'dirs' ? dirs(host, url.searchParams.get('path') || '/') : folders(host);
      return json(res, st, out);
    }
    // ---- 4.1b attachments ----
    if (p === '/api/attachments' || p.startsWith('/api/attachments/')) {
      if (mode !== 'signedin') return json(res, 403, { error: 'sign_in_required' });
      if (p === '/api/attachments' && req.method === 'POST') return uploadAttachment(req, res, json);
      if (attachRoute(req, res, p, json)) return;
    }
    // ---- 4.1 the controller ----
    if (p === '/api/controller' || p.startsWith('/api/controller/') || p === `/api/sessions/${CTL_SID}/interrupt`) {
      if (mode !== 'signedin') return json(res, 403, { error: 'sign_in_required' });
      const body = req.method === 'GET' ? { before: url.searchParams.get('before') } : await readJson(req);
      const out = ctlApi(req.method, p, body, req.headers['x-bridge-action'], ctlEmit);
      if (out) return json(res, out[0], out[1]);
    }
    const so = /^\/api\/sessions\/([^/]+)\/(prompt|interrupt|end|mode)$/.exec(p);
    if (so && req.method === 'POST') {
      if (mode !== 'signedin') return json(res, 403, { error: 'sign_in_required' });
      const s = w.sessions.find((x) => x.id === decodeURIComponent(so[1]));
      const [st, out] = await steerOp(s, so[2], await readJson(req), req.headers['x-bridge-action'], () => sendState(w));
      return json(res, st, out);
    }
    // ---- 3.1 reviews ----
    if (p === '/api/reviews' || p.startsWith('/api/reviews/')) {
      if (mode !== 'signedin') return json(res, 403, { error: 'sign_in_required' });
      // 3.2: the audio bytes, with Range.
      if (serveAudio(w.reviews, p, req, res)) return;
      const body = req.method === 'GET' || req.method === 'DELETE' ? null : await readJson(req);
      const emit = (ev) => {
        const data = JSON.stringify(ev);
        for (const c of w.clients) if (c.bridgeMode === 'signedin') c.write(`event: review\ndata: ${data}\n\n`);
        sendState(w);
      };
      const out = reviewApi(w.reviews, req.method, p, url.searchParams, body, req.headers['x-bridge-action'], emit);
      if (out) return json(res, out[0], out[1]);
    }
    const am = /^\/api\/asks\/([^/]+)\/answer$/.exec(p);
    if (am && req.method === 'POST') return answer(req, res, w, mode, decodeURIComponent(am[1]));
    const dm = /^\/api\/requests\/([^/]+)\/decision$/.exec(p);
    if (dm && req.method === 'POST') return decide(req, res, w, mode, decodeURIComponent(dm[1]));
    const tx = /^\/api\/sessions\/([^/]+)\/transcript$/.exec(p);
    if (tx && req.method === 'GET') {
      if (mode !== 'signedin') return json(res, 403, { error: 'sign_in_required' });
      const s = w.sessions.find((x) => x.id === decodeURIComponent(tx[1]));
      if (!s) return json(res, 404, { error: 'unknown session' });
      if (!dev.agentUp) return json(res, 503, { error: 'agent_offline' });
      if (!termFields(s, true).transcript) return json(res, 200, { found: false, items: [], next: null });
      const t = transcriptOf(w, s.id);
      // Not frozen: the session goes on, one new item every few seconds.
      if (!w.frozen && Date.now() - t.grownAt > 4000) {
        t.items.push(nextItem(t.items, Date.now()));
        t.grownAt = Date.now();
      }
      return json(res, 200, page(t.items, url.searchParams, process.env.HUB_LIKE === '1'));
    }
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
      res.bridgeMode = mode;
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

/** 4.1: `controller` (with a fresh state, the session's status may have moved) or `chat` to every signed-in stream. */
/** 4.1b: a session fetched an attachment: `attachment` {id} to every signed-in stream, then state. */
setAttachEmit((id) => {
  for (const w of worlds.values()) {
    for (const c of w.clients) if (c.bridgeMode === 'signedin') c.write(`event: attachment\ndata: ${JSON.stringify({ id })}\n\n`);
    sendState(w);
  }
});

function ctlEmit(event) {
  for (const w of worlds.values()) {
    if (event === 'state') {
      sendState(w);
      continue;
    }
    for (const c of w.clients) if (c.bridgeMode === 'signedin') c.write(`event: ${event}\ndata: ${event === 'chat' ? '{"id":"x"}' : '{}'}\n\n`);
    if (event === 'controller') sendState(w);
  }
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** 2.3: the SSE `launch` event, to every signed-in stream. */
function emitLaunch(ev) {
  const data = JSON.stringify(ev);
  for (const w of worlds.values()) for (const c of w.clients) if (c.bridgeMode === 'signedin') c.write(`event: launch\ndata: ${data}\n\n`);
}

/** 2.3: a launch reached running: its session appears in the rich world. */
function addLaunched(l) {
  const w = world('rich');
  const now = new Date().toISOString();
  const p = w.registry.projects.find((x) => x.id === l.project);
  const role = l.role || '';
  w.sessions.push({
    id: l.session_id, host: l.host, label: l.label, project: l.project || l.cwd.split('/').pop(), role, cwd: l.cwd, title: '', model: 'claude-opus-4-5',
    permission_mode: l.mode, status: l.prompt ? 'working' : 'ready', status_since: now, detail: '', last_prompt: l.prompt || '', idle: false, subagents: 0,
    need_kind: '', need_tool: '', need_agent: '', need_options: [], started_at: now, last_event_at: now, ended_at: null, end_reason: null, stale: false,
    project_id: p ? p.id : null, project_name: p ? p.name : l.cwd.split('/').pop(), workspace_id: p ? p.workspace : null, workspace_name: null,
    colour: p ? p.colour : null, slot: p ? w.registry.projects.indexOf(p) : null, steerable: true, tmux: 'bridge-' + l.id.slice(0, 8),
  });
  sendState(w);
}

/** POST /api/asks/<id>/answer (PHASE2.md section 9), recorded for shoot.py. */
async function answer(req, res, w, mode, id) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  let body = null;
  try {
    body = JSON.parse(raw);
  } catch {
    body = raw;
  }
  const entry = (status) => answerLog.push({ ts: new Date().toISOString(), id, status, action: req.headers['x-bridge-action'] || null, body });
  if (mode !== 'signedin') return entry(403), json(res, 403, { error: 'sign_in_required' });
  if (req.headers['x-bridge-action'] !== 'answer') return entry(403), json(res, 403, { error: 'missing X-Bridge-Action' });
  if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return entry(403), json(res, 403, { error: 'origin' });
  const a = [...w.asks.values(), ...w.orphans].find((x) => x.id === id);
  if (askDev.answer === '500') return entry(500), json(res, 500, { error: 'internal' });
  if (askDev.answer === '410' || !a) return entry(410), json(res, 410, { error: 'gone', reason: 'session_ended' });
  if (askDev.answer === '409' || a.answered) return entry(409), json(res, 409, { error: 'already_answered' });
  if (body && typeof body === 'object' && !checkIds(body.attachments)) return entry(400), json(res, 400, { error: 'bad_attachments' });
  const withFiles = !!(body && Array.isArray(body.attachments) && body.attachments.length);
  const ok =
    body && typeof body === 'object' && (Number.isInteger(body.option) || (typeof body.text === 'string' && body.text.trim()) || withFiles) &&
    (body.option === null || (body.option >= 0 && body.option < a.options.length)) && (body.text === null || String(body.text).length <= 4000);
  if (!ok) return entry(400), json(res, 400, { error: 'bad_answer' });
  a.answered = true; // a session's question stays on it (as "Sent to …") until /__dev/asks?vanish=<sid>
  // A session's question is kept under its session's id; a question with no session carries its own.
  if (withFiles) {
    const sid = [...w.asks.entries()].find(([, v]) => v === a)?.[0] ?? a.session_id;
    const host = w.sessions.find((x) => x.id === sid)?.host ?? a.host;
    bindAttach(body.attachments, host, sid);
  }
  entry(200);
  sendState(w);
  return json(res, 200, { ok: true, state: 'delivered' });
}

/** POST /api/requests/<id>/decision (PHASE2.md section 4), recorded for shoot.py. */
async function decide(req, res, w, mode, id) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  let body = null;
  try {
    body = JSON.parse(raw);
  } catch {
    body = raw;
  }
  const entry = (status) => decisionLog.push({ ts: new Date().toISOString(), id, status, action: req.headers['x-bridge-action'] || null, origin: req.headers.origin || null, body });
  if (mode !== 'signedin') return entry(403), json(res, 403, { error: 'sign_in_required' });
  if (req.headers['x-bridge-action'] !== 'decide') return entry(403), json(res, 403, { error: 'missing X-Bridge-Action' });
  if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return entry(403), json(res, 403, { error: 'origin' });
  if (decideDev.delayMs) await new Promise((r) => setTimeout(r, decideDev.delayMs));
  const sid = [...w.requests.entries()].find(([, r]) => r.id === id)?.[0];
  const r = sid ? w.requests.get(sid) : null;
  if (decideDev.answer === '500') return entry(500), json(res, 500, { error: 'internal' });
  // An ended request (vanished, or switched to 410) answers as the hub does for one that ended first.
  if (decideDev.answer === '410' || !r) return entry(410), json(res, 410, { error: 'gone', reason: 'answered_elsewhere' });
  if (decideDev.answer === '409' || r.decided) return entry(409), json(res, 409, { error: 'already_decided' });
  r.decided = true;
  r.state = 'delivered';
  sendState(w);
  entry(200);
  return json(res, 200, { ok: true, state: 'delivered' });
}

function transcriptOf(w, sid) {
  w.transcripts ??= new Map();
  if (!w.transcripts.has(sid)) {
    const s = w.sessions.find((x) => x.id === sid) ?? { id: sid, last_prompt: '', title: '' };
    w.transcripts.set(sid, { items: transcriptFor(s, Date.now()), grownAt: Date.now() });
  }
  return w.transcripts.get(sid);
}

// ---- /api/terminal ---------------------------------------------------------------------
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, handleProtocols: (set) => (set.has('bridge-term.v1') ? 'bridge-term.v1' : false) });
let termSeq = 0;

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  const refuse = (code, text) => {
    socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  };
  if (url.pathname !== '/api/terminal') return refuse(404, 'Not Found');
  // The real hub: a person's session cookie, sign-in mode on, and Origin equal to PUBLIC_URL.
  if (authOf(req) !== 'signedin') return refuse(403, 'Forbidden');
  const origin = req.headers.origin || '';
  if (origin !== `http://${req.headers.host}`) return refuse(403, 'Forbidden');
  if (!String(req.headers['sec-websocket-protocol'] || '').split(',').map((x) => x.trim()).includes('bridge-term.v1')) return refuse(400, 'Bad Request');
  wss.handleUpgrade(req, socket, head, (ws) => terminal(ws, world(scenarioOf(req))));
});

function terminal(ws, w) {
  const id = ++termSeq;
  const t = { id, host: '', mode: 'watch', lastInput: 0, timers: [], end: null };
  const out = (o) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(o));
  const b64 = (str) => Buffer.from(str, 'utf8').toString('base64');
  const stop = () => {
    for (const x of t.timers) clearInterval(x), clearTimeout(x);
    terms.delete(t);
  };
  t.size = (cols, rows) => out({ t: 'size', cols, rows });
  t.end = (reason) => {
    out({ t: 'exit', reason });
    stop();
    ws.close(1000);
  };
  ws.on('close', stop);
  ws.on('message', (raw) => {
    let f;
    try {
      f = JSON.parse(String(raw));
    } catch {
      return;
    }
    termLog.push({ ts: new Date().toISOString(), term: id, mode: t.mode, ...f, ...(f.t === 'input' ? { text: Buffer.from(String(f.data || ''), 'base64').toString('utf8') } : {}) });
    if (f.t === 'open') {
      const s = w.sessions.find((x) => x.id === f.session_id);
      if (!s) return out({ t: 'error', code: 'not_found', message: 'unknown session' });
      t.host = s.host;
      if (!dev.agentUp) return out({ t: 'error', code: 'agent_offline', message: `the agent on ${s.host} is not connected` });
      const fields = termFields(s, true);
      if (!fields.terminal) return out({ t: 'error', code: 'no_such_session', message: 'no tmux session for this session' });
      const cols = 104;
      const rows = 30;
      out({ t: 'opened', host: s.host, tmux: fields.terminal.tmux, pane: '%3', cols, rows, snapshot: b64(snapshotFor(s, cols)) });
      terms.add(t);
      let n = 0;
      t.timers.push(setInterval(() => out({ t: 'data', data: b64(tickLine(n++)) }), 1000));
      t.timers.push(setInterval(() => {
        if (t.mode === 'keys' && Date.now() - t.lastInput > dev.idleMs) {
          t.mode = 'watch';
          out({ t: 'mode', mode: 'watch' });
        }
      }, 100));
      if (dev.exitAfter > 0) t.timers.push(setTimeout(() => t.end('the tmux session ended'), dev.exitAfter * 1000));
    } else if (f.t === 'keys') {
      t.mode = f.on && !dev.refuse ? 'keys' : 'watch';
      t.lastInput = Date.now();
      out({ t: 'mode', mode: t.mode });
    } else if (f.t === 'input') {
      if (t.mode !== 'keys') return; // the hub drops input unless in keys mode
      t.lastInput = Date.now();
      const text = Buffer.from(String(f.data || ''), 'base64').toString('utf8');
      const echo = text.replace(/\r/g, '\r\n').replace(/\x7f/g, '\b \b');
      out({ t: 'data', data: b64(echo) });
    } else if (f.t === 'resize') {
      if (t.mode !== 'keys') return;
      out({ t: 'data', data: b64(`\x1b[2m[resized to ${f.cols}x${f.rows}]\x1b[0m\r\n`) });
    } else if (f.t === 'close') {
      stop();
      ws.close(1000);
    }
  });
}

server.listen(PORT, () => {
  console.log(`mock hub on http://localhost:${PORT}  (scenario ${DEFAULT_SCENARIO}; dist ${DIST})`);
});
