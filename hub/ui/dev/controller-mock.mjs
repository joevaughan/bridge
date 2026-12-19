// Phase 4.1 for the mock hub (docs/PHASE4.md section 4): the controller as a person sees it.
// GET /api/controller, POST /api/controller/pause, GET/POST /api/controller/chat (a scripted
// reply after a delay), GET /api/controller/activity, and the interrupt of the controller's own
// session (the Stop button). One controller for the whole stand-in; the world passes in the
// session objects so the state event carries its status. Not part of the bundle.
import { attachLine, bind, checkIds, listOf } from './attach-mock.mjs';

const MIN = 60_000;
export const CTL_SID = 'ctl-agent';
const DEFAULT = { state: 'ready', deliver: 'ok', delayMs: 2500 };
export const ctlDev = { ...DEFAULT };
export let ctlLog = [];

const LIMITS = { launches: 6, prompts: 30, answers: 30, open_sessions: 4 };
/** 8,000 less the `[From Joe, on the Bridge] ` prefix, as the hub has it. */
const CHAT_MAX = 7974;

function seedChat(now) {
  const out = [];
  let id = 1000;
  const pairs = [
    ['What needs me?', 'Two things.\n\n**Tinteán on pyra** asked whether a realm transfer keeps attendance history.\n**Quills & Swoon on pyra** wants permission for an `rsync --delete`.\n\nBoth are yours to decide.'],
    ['Start a tester in lattice on fyre and have it write the regression tests for the aura pool.', 'Started a session in *lattice* on fyre (plan mode) and gave it the brief.'],
    ['Is the songs arranger done?', 'Yes. It finished the second verse in D, pipes kept in. Nothing is waiting on you there.'],
  ];
  // Thirty older exchanges, then the three above: enough for two pages.
  for (let k = 0; k < 30; k++) {
    const at = now - (26 * 60 - k * 40) * MIN;
    out.push({ id: String(++id), from: 'joe', text: `Placeholder question ${k + 1} from earlier in the week.`, at: new Date(at).toISOString(), state: 'answered' });
    out.push({ id: String(++id), from: 'controller', text: `Placeholder reply ${k + 1}. Nothing needed you then.`, at: new Date(at + 40_000).toISOString(), state: 'answered' });
  }
  pairs.forEach(([q, a], k) => {
    const at = now - (50 - k * 15) * MIN;
    out.push({ id: String(++id), from: 'joe', text: q, at: new Date(at).toISOString(), state: 'answered' });
    out.push({ id: String(++id), from: 'controller', text: a, at: new Date(at + 35_000).toISOString(), state: 'answered' });
  });
  return { list: out, next: id };
}

function seedActivity(now) {
  const out = [];
  let id = 500;
  const add = (min, o) => out.push({ id: String(++id), at: new Date(now - min * MIN).toISOString(), outcome: 'ok', text: '', ...o });
  // Older routine acts, for a second page.
  for (let k = 0; k < 48; k++) add(30 * 60 - k * 20, { action: 'prompt', host: 'pyra', session_id: 'tintean-lead', label: 'tintean/lead-dev', text: `Placeholder prompt ${k + 1}: carry on with the roster work.` });
  add(130, { action: 'hello', host: 'fyre', session_id: CTL_SID });
  add(95, { action: 'launch', host: 'fyre', session_id: 'lattice-test', project: 'lattice', cwd: 'E:\\src\\veoj\\lattice', text: 'Write regression tests for the pooled aura frames. Plan first; do not change the tracker itself.' });
  add(80, { action: 'launch', host: 'pyra', project: 'tintean', cwd: '/home/joe/src/tintean', outcome: 'mode_not_allowed', text: 'Fix the roster sync (asked for acceptEdits).' });
  add(64, { action: 'prompt', host: 'pyra', session_id: 'tintean-lead', label: 'tintean/lead-dev', text: 'Keep the attendance history on a realm transfer; Joe decided that last week.\nWrite it up in the PR.' });
  add(60, { action: 'interrupt', host: 'fyre', session_id: 'lattice-lead', label: 'lattice/lead-dev' });
  add(42, { action: 'answer', host: 'feng', session_id: 'aether-tester', label: 'aetherui/tester', target: 'ask-ctl-1', option: 0, option_label: '11.0.7 only', text: 'Joe said not to support 10.x any more.' });
  add(40, { action: 'prompt', host: 'fyre', session_id: CTL_SID, outcome: 'self', text: 'Summarise.' });
  add(33, { action: 'answer', host: 'pyra', session_id: 'tintean-lead', label: 'tintean/lead-dev', outcome: 'not_pending', text: 'Keep it.' });
  add(30, { action: 'pause', host: '' });
  add(29, { action: 'prompt', host: 'pyra', session_id: 'songs-arranger', label: 'songs/arranger', outcome: 'paused', text: 'Try it in G as well.' });
  add(25, { action: 'resume', host: '' });
  add(12, { action: 'launch', host: 'feng', project: 'aetherui', cwd: '/Users/joe/src/aetherui', outcome: 'limit', limit: 'launches', text: 'Start a second tester for the options panel.' });
  return { list: out, next: id };
}

let C = null;
function ctl(now = Date.now()) {
  if (!C) {
    const chat = seedChat(now);
    const act = seedActivity(now);
    C = { paused: false, chat: chat.list, chatNext: chat.next, act: act.list, actNext: act.next, seenAt: now - 20_000, used: { launches: 2, prompts: 5, answers: 1, open_sessions: 1 }, timer: null, session: null };
  }
  return C;
}

export function resetCtl() {
  if (C?.timer) clearTimeout(C.timer);
  C = null;
  Object.assign(ctlDev, DEFAULT);
  ctlLog = [];
}

/** Bind the world's controller session object (its status moves with the chat). */
export function bindCtlSession(s) {
  ctl().session = s;
}

export function ctlOn() {
  return ctlDev.state !== 'off';
}

/** Fields for the session list: which sessions are the controller's or were started by it. */
export function ctlMarks(s) {
  if (s.id === CTL_SID && ctlOn()) return { controller: true };
  return {};
}

function info() {
  const c = ctl();
  if (!ctlOn()) return { state: 'off' };
  const away = ctlDev.state === 'away';
  const s = c.session;
  return {
    state: 'on',
    paused: c.paused,
    session: away || !s ? null : { id: s.id, host: s.host, status: s.status, steer: ctlDev.state !== 'not_steerable' },
    seen_s: away ? null : Math.round((Date.now() - c.seenAt) / 1000),
    limits: LIMITS,
    used: c.used,
    chat_max: CHAT_MAX,
    attach_line_max: 400,
  };
}

// As the hub: only Joe's messages carry a state (and a code when failed).
const pub = (m) => ({ id: m.id, from: m.from, text: m.text, at: m.at, ...(m.from === 'joe' ? { state: m.state, ...(m.code ? { code: m.code } : {}) } : {}), ...(m.att && m.att.length ? { attachments: listOf(m.att) } : {}) });

function page(list, before, n = 50) {
  const sorted = [...list].sort((a, b) => Number(b.id) - Number(a.id));
  const from = before ? sorted.filter((x) => Number(x.id) < Number(before)) : sorted;
  return from.slice(0, n);
}

function reply(text) {
  if (/needs? me|waiting/i.test(text)) return 'One thing needs you: **Tinteán on pyra** has a question about realm transfers.\n\nNothing else is blocked.';
  if (/start|launch/i.test(text)) return 'Started a session in *lattice* on fyre, in plan mode.\n\nIt has the brief; I will tell you when it asks for anything.';
  return `I read your message (${text.length} characters).\n\n> ${text.split('\n')[0].slice(0, 80)}\n\nNothing was sent to any session.`;
}

/**
 * The person routes. `emit(event)` sends `controller` or `chat` to every signed-in stream and,
 * for `controller`, a fresh state. Returns [status, body] or null when the path is not one of them.
 */
export function ctlApi(method, p, body, action, emit) {
  const log = (status) => ctlLog.push({ ts: new Date().toISOString(), method, path: p, action, body, status });
  const c = ctl();
  if (p === '/api/controller' && method === 'GET') return [200, info()];
  if (!p.startsWith('/api/controller/') && !(p === `/api/sessions/${CTL_SID}/interrupt`)) return null;
  if (!ctlOn()) return log(404), [404, { error: 'not_found' }];

  if (p === '/api/controller/pause' && method === 'POST') {
    if (action !== 'controller') return log(403), [403, { error: 'missing X-Bridge-Action' }];
    if (!body || typeof body.paused !== 'boolean') return log(400), [400, { error: 'bad_request' }];
    if (c.paused !== body.paused) c.act.push({ id: String(++c.actNext), at: new Date().toISOString(), action: body.paused ? 'pause' : 'resume', host: '', outcome: 'ok', text: '' });
    c.paused = body.paused;
    log(200);
    emit('controller');
    return [200, info()];
  }
  if (p === '/api/controller/activity' && method === 'GET') return [200, { items: page(c.act, body?.before) }];
  if (p === '/api/controller/chat' && method === 'GET') return [200, { messages: page(c.chat, body?.before).map(pub) }];
  if (p === '/api/controller/chat' && method === 'POST') {
    if (action !== 'chat') return log(403), [403, { error: 'missing X-Bridge-Action' }];
    const text = body && typeof body.text === 'string' ? body.text : '';
    const ids = body && body.attachments;
    if (!checkIds(ids)) return log(400), [400, { error: 'bad_attachments' }];
    const line = attachLine(ids);
    if ((text.trim().length < 1 && !line) || text.length > CHAT_MAX - (line ? 400 : 0)) return log(400), [400, { error: 'bad_text' }];
    const i = info();
    if (!i.session) return log(409), [409, { error: 'no_session' }];
    if (!i.session.steer) return log(409), [409, { error: 'not_steerable' }];
    if (c.chat.some((m) => m.from === 'joe' && (m.state === 'sent' || m.state === 'delivered'))) return log(409), [409, { error: 'busy' }];
    const m = { id: String(++c.chatNext), from: 'joe', text, at: new Date().toISOString(), state: 'sent', att: ids || [] };
    if (ids && ids.length) bind(ids, c.session.host, CTL_SID);
    c.chat.push(m);
    log(201);
    // Delivery, then the reply, as the hub pairs them with the session's events.
    c.timer = setTimeout(() => {
      if (ctlDev.deliver === 'fail') {
        Object.assign(m, { state: 'failed', code: 'not_delivered' });
        return emit('chat');
      }
      if (ctlDev.deliver === 'offline') {
        Object.assign(m, { state: 'failed', code: 'host_offline' });
        return emit('chat');
      }
      m.state = 'delivered';
      Object.assign(c.session, { status: 'working', status_since: new Date().toISOString(), last_prompt: '[From Joe, on the Bridge] ' + text.slice(0, 120) });
      c.seenAt = Date.now();
      emit('chat');
      // As the hub: a status change sends a state event, not `controller`.
      emit('state');
      c.timer = setTimeout(() => {
        if (ctlDev.deliver === 'unanswered') {
          m.state = 'unanswered';
        } else {
          m.state = 'answered';
          c.chat.push({ id: String(++c.chatNext), from: 'controller', text: reply(text), at: new Date().toISOString(), state: 'answered' });
        }
        Object.assign(c.session, { status: 'ready', status_since: new Date().toISOString() });
        c.timer = null;
        emit('chat');
        emit('state');
      }, ctlDev.delayMs);
    }, 500);
    return [201, { message: pub(m) }];
  }
  if (p === `/api/sessions/${CTL_SID}/interrupt` && method === 'POST') {
    if (action !== 'steer') return log(403), [403, { error: 'missing X-Bridge-Action' }];
    const m = c.chat.find((x) => x.from === 'joe' && (x.state === 'sent' || x.state === 'delivered'));
    log(200);
    if (!m) return [200, { ok: true, outcome: 'no_effect' }];
    clearTimeout(c.timer);
    c.timer = null;
    m.state = 'answered';
    c.chat.push({ id: String(++c.chatNext), from: 'controller', text: '_Interrupted before it finished._', at: new Date().toISOString(), state: 'answered' });
    Object.assign(c.session, { status: 'ready', status_since: new Date().toISOString() });
    emit('chat');
    emit('controller');
    return [200, { ok: true, outcome: 'interrupted' }];
  }
  return log(405), [405, { error: 'method' }];
}

export function ctlDevSet(q) {
  if (q.get('reset') === '1') resetCtl();
  if (q.has('state')) ctlDev.state = ['ready', 'off', 'away', 'paused', 'not_steerable'].includes(q.get('state')) ? q.get('state') : 'ready';
  if (ctlDev.state === 'paused') {
    ctl().paused = true;
    ctlDev.state = 'ready';
  }
  if (q.has('deliver')) ctlDev.deliver = ['ok', 'fail', 'offline', 'unanswered'].includes(q.get('deliver')) ? q.get('deliver') : 'ok';
  if (q.has('delay')) ctlDev.delayMs = Math.max(100, Number(q.get('delay')) || DEFAULT.delayMs);
  return { ...ctlDev, paused: ctl().paused };
}

export function ctlDump() {
  const c = ctl();
  return { log: ctlLog, chat: c.chat, paused: c.paused, activity: c.act.length };
}

/** Timeline items of the controller's acts, for the rich world (minutes ago, session id, kind, from, to, summary). */
export const CTL_TIMELINE = [
  [7, 'tintean-lead', 'working', 'needs_input', 'working', 'Keep the attendance history on a realm transfer'],
  // An interrupt arrives as an ordinary item whose status is `interrupted`.
  [5, 'lattice-test', 'finished', 'working', 'interrupted', ''],
];

/** `answered_by_controller` on the asking sessions (persons only). */
export function ctlAnswers(now) {
  const ago = (m) => new Date(now - m * MIN).toISOString();
  return new Map([
    ['aether-tester', { id: 'ask-ctl-1', question: 'Target the 11.0.7 API only, or keep 10.x working too?', answer: { text: 'Joe said not to support 10.x any more.', option: 0, option_label: '11.0.7 only' }, at: ago(42) }],
    ['lattice-test', { id: 'ask-ctl-2', question: 'Should the regression tests cover the pooled frames under combat log replay as well?\nIt doubles the run time.', answer: { text: 'Yes, but mark them slow so they run nightly.', option: null, option_label: '' }, at: ago(4) }],
  ]);
}
