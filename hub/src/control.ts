// Increment 4.1 (docs/PHASE4.md sections 2 to 4): the controller. Joe's own
// agent (in agent-shell on fyre) gets a token of its own and a fixed list of
// acts on the hub: read what needs Joe, start a session, prompt or interrupt a
// session, answer an agent's `ask` question. Everything else (permission
// decisions, trust, modes, ending, verdicts, dismissing) has no route here.
//
// Safety rules kept here (PHASE4.md "Safety rules for Phase 4"):
// - The controller is its own principal (app.ts: /control/* takes only its
//   token; its token is refused everywhere else).
// - Its acts go through the very code the person routes use (Steering.launch,
//   Steering.steer, AgentTools.answerAsk), with actor `controller`.
// - Pause (persisted) refuses every act with 423; reading and chat still work.
// - Limits are sliding one-hour windows counted from control_log rows, so they
//   survive a restart; open sessions it started are capped.
// - Every act is recorded with its text in control_log (the database only).
//   Log lines carry lengths and outcomes, never text.
// - An answer it gives reaches the asking agent under a line saying it came
//   from the controller, not from Joe (tools.ts adds the line at hand-over).
//
// Chat (4.1): a message Joe types on the Bridge is typed into the marked
// session as `[From Joe, on the Bridge] <text>`; the next Stop of that session
// after its UserPromptSubmit is the reply.
import * as crypto from 'node:crypto';
import type { Store, ControlLogRow, ChatRow, LaunchRow } from './db';
import type { Steering } from './steer';
import { checkText, TEXT_MAX } from './steer';
import type { AgentTools } from './tools';
import type { Reviews } from './review';
import type { Decisions } from './decide';
import type { Live } from './live';
import type { Registry } from './registry';
import { excerpt, deriveProjectRole, isBlocking, DETAIL_MAX } from './state';
import type { Session } from './state';
import type { Transition } from './timeline';
import { joinLine, ATTACH_LINE_MAX } from './attachments';
import type { Attachments } from './attachments';

type Obj = Record<string, unknown>;
type Reply = { status: number; body: unknown };

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown, max: number, min = 0): v is string {
  return typeof v === 'string' && v.length >= min && v.length <= max;
}

function logSafe(s: string): string {
  return s.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, '?').slice(0, 80);
}

function parse(raw: string): Obj | null {
  if (raw.trim() === '') return {};
  try {
    const o: unknown = JSON.parse(raw);
    return isObj(o) ? o : null;
  } catch {
    return null;
  }
}

// ---- configuration (section 2) ---------------------------------------------------------------

export interface ControlLimits {
  launches: number;
  prompts: number;
  answers: number;
  open_sessions: number;
}

export const DEFAULT_CONTROL_LIMITS: ControlLimits = { launches: 6, prompts: 30, answers: 30, open_sessions: 4 };

export interface ControlConfig {
  token: string;
  host: string;
  limits: ControlLimits;
}

/** The environment of section 2, as server.ts reads it. */
export interface ControlEnv {
  BRIDGE_CONTROLLER_TOKEN?: string;
  BRIDGE_CONTROLLER_HOST?: string;
  BRIDGE_CONTROLLER_LAUNCHES_PER_HOUR?: string;
  BRIDGE_CONTROLLER_PROMPTS_PER_HOUR?: string;
  BRIDGE_CONTROLLER_ANSWERS_PER_HOUR?: string;
  BRIDGE_CONTROLLER_OPEN_SESSIONS?: string;
}

export const TOKEN_MIN = 32;

/**
 * Section 2. `unset`: no token, 4.1 off quietly. `fault`: a token but something wrong; 4.1 stays off and the
 * reasons are logged once (never the token). `notes` are limits that were not positive integers (defaults used).
 */
export function parseControlEnv(
  env: ControlEnv,
  isHostToken: (t: string) => boolean,
): { state: 'unset' } | { state: 'fault'; reasons: string[] } | { state: 'ok'; config: ControlConfig; notes: string[] } {
  const token = (env.BRIDGE_CONTROLLER_TOKEN ?? '').trim();
  if (token === '') return { state: 'unset' };
  const reasons: string[] = [];
  const host = (env.BRIDGE_CONTROLLER_HOST ?? '').trim().toLowerCase();
  if (host === '') reasons.push('BRIDGE_CONTROLLER_TOKEN is set but BRIDGE_CONTROLLER_HOST is not');
  else if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(host)) reasons.push('BRIDGE_CONTROLLER_HOST is not a host name');
  if (token.length < TOKEN_MIN) reasons.push(`BRIDGE_CONTROLLER_TOKEN is shorter than ${TOKEN_MIN} characters`);
  if (isHostToken(token)) reasons.push('BRIDGE_CONTROLLER_TOKEN is the same as a host token');
  if (reasons.length > 0) return { state: 'fault', reasons };
  const notes: string[] = [];
  const lim = (name: keyof ControlEnv, def: number): number => {
    const v = (env[name] ?? '').trim();
    if (v === '') return def;
    if (!/^[0-9]{1,6}$/.test(v) || Number(v) < 1) {
      notes.push(`${name} is not a positive whole number; using ${def}`);
      return def;
    }
    return Number(v);
  };
  return {
    state: 'ok',
    config: {
      token,
      host,
      limits: {
        launches: lim('BRIDGE_CONTROLLER_LAUNCHES_PER_HOUR', DEFAULT_CONTROL_LIMITS.launches),
        prompts: lim('BRIDGE_CONTROLLER_PROMPTS_PER_HOUR', DEFAULT_CONTROL_LIMITS.prompts),
        answers: lim('BRIDGE_CONTROLLER_ANSWERS_PER_HOUR', DEFAULT_CONTROL_LIMITS.answers),
        open_sessions: lim('BRIDGE_CONTROLLER_OPEN_SESSIONS', DEFAULT_CONTROL_LIMITS.open_sessions),
      },
    },
    notes,
  };
}

// ---- the module ----------------------------------------------------------------------------

export interface ControlTimings {
  /** No UserPromptSubmit for a chat message within this: `failed`, `not_delivered` (30 s). */
  deliverMs: number;
  /** No Stop within this after delivery: `unanswered`, chat free again (30 minutes). */
  replyMs: number;
  /** The mark ends after this long with no /control request (24 hours). */
  markMs: number;
}

export const DEFAULT_CONTROL_TIMINGS: ControlTimings = { deliverMs: 30_000, replyMs: 30 * 60_000, markMs: 24 * 3600_000 };

/** Section 4.1: the line put before Joe's text when it is typed into the controller's session. */
export const CHAT_PREFIX = '[From Joe, on the Bridge] ';
/** A chat message, with the prefix, must fit the characters a prompt may have (steer.ts TEXT_MAX): 7,974. */
export const CHAT_MAX = TEXT_MAX - CHAT_PREFIX.length;
export const CHAT_BODY_MAX = 64 * 1024;
export const CONTROL_BODY_MAX = 64 * 1024;
/** The reply stored from `last_assistant_message`: at most 32 KiB of UTF-8. */
export const REPLY_MAX_BYTES = 32 * 1024;
export const PAGE = 50;
const HOUR = 3600_000;
const ACT_TEXT_MAX = 8000;
const ALLOWED_MODES = ['default', 'plan'];
const OPEN_LAUNCH_STATES = new Set(['starting', 'needs_trust', 'running', 'unknown']);
const TIMELINE_TAG_MS = 2 * 60_000;

/** The longest prefix of `s` whose UTF-8 encoding fits `max` bytes, never splitting a character. */
export function cutUtf8(s: string, max: number): string {
  if (Buffer.byteLength(s, 'utf8') <= max) return s;
  let bytes = 0;
  let i = 0;
  for (const ch of s) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n > max) break;
    bytes += n;
    i += ch.length;
  }
  return s.slice(0, i);
}

function norm(s: string): string {
  return s.replace(/\r\n?/g, '\n').trim();
}

/**
 * Is this prompt, as the session's hook reports it, his chat message `text` typed by the hub?
 *
 * Not "ends with": Claude Code wraps a long paste in the prompt it reports, the prefix included:
 * `\n\n<pasted_content id="…">\n[From Joe, on the Bridge] …text…\n</pasted_content id="…">\n` (read
 * from the live session on fyre, 19 December 2026; a 2,014 character message was typed, answered, and
 * shown as not delivered). So: the prompt contains the prefix followed by his text, with white space
 * left out of the comparison on both sides.
 */
export function promptCarries(prompt: string, text: string): boolean {
  const squash = (s: string) => s.replace(/\s+/g, '');
  return squash(prompt).includes(squash(CHAT_PREFIX + text));
}

export interface ControlDeps {
  store: Store;
  log: (line: string) => void;
  now: () => number;
  config: ControlConfig;
  steering: Steering;
  tools: AgentTools;
  reviews: Reviews;
  decisions: Decisions;
  live: Live;
  registry: () => Registry | null;
  /** Sessions the hub still shows (not dropped). */
  sessions: () => Session[];
  session: (id: string) => Session | undefined;
  /** Every host the hub has heard from. */
  hosts: () => string[];
  /** SSE to persons only: `controller` (no text) or `chat` `{"id"}`. */
  event: (name: 'controller' | 'chat', data: Obj) => void;
  /** Sessions shown to persons changed (`controller`, `started_by`). */
  changed: () => void;
  timings?: Partial<ControlTimings>;
  /** 4.1b: attachments (chat messages may carry them). */
  attachments?: Attachments | null;
}

type ActAction = 'launch' | 'prompt' | 'interrupt' | 'answer';
type LimitName = 'launches' | 'prompts' | 'answers';
const LIMIT_ACTIONS: Record<LimitName, string[]> = { launches: ['launch'], prompts: ['prompt', 'interrupt'], answers: ['answer'] };

export class Control {
  private readonly t: ControlTimings;
  /** Sessions the controller started (from launches with actor `controller`). */
  private readonly started = new Set<string>();
  /** A controller prompt waits for the `working` transition it causes: session id -> until (ms). */
  private readonly tagWorking = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  /** No events until the hub's streams exist (the constructor's sweep runs before). */
  private ready = false;

  constructor(private readonly d: ControlDeps) {
    this.t = { ...DEFAULT_CONTROL_TIMINGS, ...(d.timings ?? {}) };
    for (const l of d.store.controllerLaunches('')) if (l.session_id) this.started.add(l.session_id);
    // Chat timers are recomputed from the stored times (they survive a restart).
    this.sweep();
    this.ready = true;
  }

  private iso(): string {
    return new Date(this.d.now()).toISOString();
  }

  /** The controller's token (compared in app.ts, constant-time). Never logged. */
  get token(): string {
    return this.d.config.token;
  }

  get limits(): ControlLimits {
    return { ...this.d.config.limits };
  }

  // ---- state: pause and the mark ----

  get paused(): boolean {
    return this.d.store.getControllerState('paused') === '1';
  }

  /** The marked session, if the mark still holds (section 3.1). */
  mark(): { host: string; session_id: string } | null {
    const sid = this.d.store.getControllerState('mark_session');
    const host = this.d.store.getControllerState('mark_host');
    if (!sid || !host) return null;
    const seen = this.d.store.getControllerState('seen');
    if (!seen || this.d.now() - Date.parse(seen) > this.t.markMs) return null;
    // An ended session keeps the mark (see onEvent): its status is reported as it is.
    return { host, session_id: sid };
  }

  private clearMark(why: string): void {
    if (!this.d.store.getControllerState('mark_session')) return;
    this.d.store.setControllerState('mark_session', null);
    this.d.store.setControllerState('mark_host', null);
    this.d.log(`control: mark ended (${why})`);
    this.d.event('controller', { paused: this.paused });
    this.d.changed();
  }

  /** Any authenticated /control request: the controller was seen. */
  touch(): void {
    this.markHeldBefore = this.mark() !== null;
    this.d.store.setControllerState('seen', this.iso());
  }

  /** Set by touch(): whether the mark held before this request renewed the last-seen time. */
  private markHeldBefore = false;

  seenS(): number | null {
    const seen = this.d.store.getControllerState('seen');
    return seen ? Math.max(0, Math.floor((this.d.now() - Date.parse(seen)) / 1000)) : null;
  }

  /** Session fields for a signed-in person: `controller: true` and `started_by: "controller"`. */
  fieldsFor(s: { id: string; host: string }, answered: Map<string, Obj>): { controller?: true; started_by?: 'controller'; answered_by_controller: Obj | null } {
    const m = this.mark();
    return {
      ...(m && m.session_id === s.id && m.host === s.host.toLowerCase() ? { controller: true as const } : {}),
      ...(this.started.has(s.id) ? { started_by: 'controller' as const } : {}),
      answered_by_controller: answered.get(s.host.toLowerCase() + '\u0000' + s.id) ?? null,
    };
  }

  /** Each session's most recent question the controller answered in the last 24 hours (host + session id -> it). */
  answeredBySession(): Map<string, Obj> {
    const out = new Map<string, Obj>();
    for (const a of this.d.store.answeredAsks(new Date(this.d.now() - 24 * HOUR).toISOString(), 1000)) {
      if (a.answered_actor !== 'controller' || a.session_id === null) continue;
      const k = a.host + '\u0000' + a.session_id;
      if (out.has(k)) continue;
      out.set(k, {
        id: a.id,
        question: excerpt(a.question, DETAIL_MAX),
        answer: { text: a.answer_text, option: a.answer_option, option_label: this.optionLabel(a.options, a.answer_option) },
        at: a.answered_at,
      });
    }
    return out;
  }

  private optionLabel(options: string | null, i: number | null): string | null {
    if (options === null || i === null) return null;
    try {
      const o = JSON.parse(options) as Array<{ label?: unknown }>;
      return typeof o[i]?.label === 'string' ? (o[i].label as string) : null;
    } catch {
      return null;
    }
  }

  get anyFields(): boolean {
    return this.started.size > 0 || this.d.store.getControllerState('mark_session') !== null;
  }

  // ---- the record ----

  private record(r: Omit<ControlLogRow, 'id' | 'ts'>, extra: Obj | null = null): number {
    const clean = extra ? Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== undefined)) : null;
    const id = this.d.store.addControlLog({ ...r, ts: this.iso(), extra: clean && Object.keys(clean).length ? JSON.stringify(clean) : null });
    const len = r.text !== null ? ` (${r.text.length} characters)` : '';
    this.d.log(`control: ${r.action}${r.host ? ` ${logSafe(r.host)}` : ''}${r.session_id ? ` session ${logSafe(r.session_id.slice(0, 8))}` : ''}${r.target ? ` ${logSafe(r.target.slice(0, 8))}` : ''} -> ${logSafe(r.outcome)}${len}${r.by !== 'controller' ? ` by ${logSafe(r.by)}` : ''}`);
    this.d.event('controller', { paused: this.paused });
    return id;
  }

  // ---- limits (section 3.3) ----

  private openSessions(): number {
    const t = this.d.now();
    let n = 0;
    for (const l of this.d.store.controllerLaunches('')) {
      if (l.state === 'failed' || l.state === 'declined') continue;
      const s = l.session_id ? this.d.session(l.session_id) : undefined;
      if (s) {
        if (s.status !== 'ended') n++;
      } else if (!l.linked_at && OPEN_LAUNCH_STATES.has(l.state) && t - Date.parse(l.created_at) < 24 * HOUR) n++;
    }
    return n;
  }

  used(): ControlLimits {
    const since = new Date(this.d.now() - HOUR).toISOString();
    return {
      launches: this.d.store.countedActs(LIMIT_ACTIONS.launches, since).length,
      prompts: this.d.store.countedActs(LIMIT_ACTIONS.prompts, since).length,
      answers: this.d.store.countedActs(LIMIT_ACTIONS.answers, since).length,
      open_sessions: this.openSessions(),
    };
  }

  /** null when under the limit; else the 429 body. */
  private overLimit(name: LimitName): Reply | null {
    const max = this.d.config.limits[name];
    const times = this.d.store.countedActs(LIMIT_ACTIONS[name], new Date(this.d.now() - HOUR).toISOString());
    if (times.length < max) return null;
    const frees = Date.parse(times[times.length - max]) + HOUR;
    const retry = Math.max(1, Math.ceil((frees - this.d.now()) / 1000));
    return { status: 429, body: { error: 'limit', limit: name, retry_after_s: retry } };
  }

  /**
   * One act: refused while paused (423) or over its limit (429); `pre` may refuse first (not counted);
   * then `run`, counted. Every outcome is recorded.
   */
  private async act(
    action: ActAction,
    ctx: { host: string | null; session_id: string | null; target: string | null; text: string | null; extra?: Obj },
    limit: LimitName,
    pre: () => Reply | null,
    run: () => Promise<{ reply: Reply; session_id?: string | null; target?: string | null }>,
  ): Promise<Reply> {
    const rec = (outcome: string, counted: number, more: { session_id?: string | null; target?: string | null; limit?: string } = {}) =>
      this.record(
        { action, host: ctx.host, session_id: more.session_id ?? ctx.session_id, target: more.target ?? ctx.target, outcome, text: ctx.text, counted, by: 'controller' },
        { ...(ctx.extra ?? {}), ...(more.limit ? { limit: more.limit } : {}) },
      );
    if (this.paused) {
      rec('paused', 0);
      return { status: 423, body: { error: 'paused' } };
    }
    const p = pre();
    if (p) {
      const b = p.body as { error?: unknown; limit?: unknown };
      rec(String(b.error ?? p.status), 0, typeof b.limit === 'string' ? { limit: b.limit } : {});
      return p;
    }
    const over = this.overLimit(limit);
    if (over) {
      rec('limit', 0, { limit });
      return over;
    }
    const r = await run();
    const outcome = r.reply.status < 300 ? 'ok' : String((r.reply.body as { error?: unknown }).error ?? r.reply.status);
    // Counted only when it reached a host (2xx) or its outcome is unknown (a relay time-out, 504); a refusal
    // by the hub's checks or by the agent costs nothing (it is still recorded).
    const counted = r.reply.status < 300 || r.reply.status === 504 ? 1 : 0;
    rec(outcome, counted, { session_id: r.session_id, target: r.target });
    return r.reply;
  }

  // ---- the controller's routes (section 3) ----

  /** `POST /control/hello`. */
  hello(raw: string): Reply {
    const o = parse(raw);
    if (!o || o.v !== 1 || !str(o.host, 64, 1)) return { status: 400, body: { error: 'bad_request' } };
    const sid = o.session_id ?? null;
    if (!(sid === null || (str(sid, 200, 1) && !/[\u0000-\u001f]/.test(sid)))) return { status: 400, body: { error: 'bad_request' } };
    if (!(o.cwd === undefined || o.cwd === null || str(o.cwd, 4096))) return { status: 400, body: { error: 'bad_request' } };
    if (!(o.version === undefined || o.version === null || str(o.version, 40))) return { status: 400, body: { error: 'bad_request' } };
    const host = o.host.toLowerCase();
    if (host !== this.d.config.host) {
      this.record({ action: 'hello', host, session_id: sid, target: null, outcome: 'wrong_host', text: null, counted: 0, by: 'controller' });
      return { status: 403, body: { error: 'wrong_host' } };
    }
    // Whether the mark held before this request touched the last-seen time (app.ts touches first).
    const held = this.markHeldBefore;
    const before = held ? this.d.store.getControllerState('mark_session') : null;
    // One session at a time: a later hello replaces the mark. A null session id: no mark (and no chat).
    this.d.store.setControllerState('mark_session', sid);
    this.d.store.setControllerState('mark_host', sid === null ? null : host);
    // A hello that only confirms the current mark is not recorded (the tool server repeats its hello).
    if (before !== sid) {
      this.d.store.setControllerState('mark_at', this.iso());
      this.record({ action: 'hello', host, session_id: sid, target: null, outcome: 'ok', text: null, counted: 0, by: 'controller' });
      this.d.changed();
    }
    return { status: 200, body: { ok: true, paused: this.paused, limits: this.limits } };
  }

  private self(id: string): boolean {
    const m = this.mark();
    return m !== null && m.session_id === id;
  }

  /** A session as the controller reads it (section 3.2). Session-written text stays within its limits. */
  private sessionOut(s: Session): Obj {
    const t = this.d.now();
    return {
      id: s.id,
      host: s.host,
      project: s.project,
      role: s.role,
      label: s.label,
      cwd: s.cwd,
      status: s.status,
      since_s: Math.max(0, Math.floor((t - Date.parse(s.status_since)) / 1000)),
      detail: excerpt(s.detail, DETAIL_MAX),
      started_by: this.started.has(s.id) ? 'controller' : null,
      steer: this.d.steering.sessionSteer(s),
      ...(this.self(s.id) ? { self: true } : {}),
    };
  }

  private where(host: string, sessionId: string | null, label: string, cwd: string): { project: string; role: string } {
    const s = sessionId ? this.d.session(sessionId) : undefined;
    if (s && s.host === host) return { project: s.project, role: s.role };
    return deriveProjectRole(label, cwd);
  }

  /**
   * What needs Joe now: the same sources as the screen's "Needs you": pending permission requests (and a
   * session blocked by its hook status with no request), pending questions, pending reviews, unread blocked
   * reports not yet cleared by a new prompt.
   */
  needs(): Obj[] {
    const t = this.d.now();
    const age = (iso: string) => Math.max(0, Math.floor((t - Date.parse(iso)) / 1000));
    const out: Array<Obj & { age_s: number }> = [];
    const withRequest = new Set<string>();
    for (const r of this.d.decisions.pendingList()) {
      withRequest.add(r.host + '\u0000' + r.session_id);
      const s = this.d.session(r.session_id);
      const pr = s && s.host === r.host ? { project: s.project, role: s.role } : { project: '', role: '' };
      out.push({ kind: 'permission', id: r.id, session_id: r.session_id, host: r.host, ...pr, age_s: age(r.since), title: excerpt(s?.detail || r.tool, DETAIL_MAX) });
    }
    for (const s of this.d.sessions()) {
      if (!isBlocking(s) || withRequest.has(s.host + '\u0000' + s.id)) continue;
      out.push({ kind: 'permission', id: null, session_id: s.id, host: s.host, project: s.project, role: s.role, age_s: age(s.status_since), title: excerpt(s.detail, DETAIL_MAX) });
    }
    for (const a of this.d.tools.pendingList()) {
      out.push({ kind: 'question', id: a.id, session_id: a.session_id, host: a.host, ...this.where(a.host, a.session_id, a.label, a.cwd), age_s: age(a.since), title: excerpt(a.question, DETAIL_MAX) });
    }
    for (const r of this.d.reviews.pendingItems()) {
      out.push({ kind: 'review', id: r.id, session_id: r.session_id, host: r.host, ...this.where(r.host, r.session_id, r.label, r.cwd), age_s: age(r.since), title: excerpt(r.title, DETAIL_MAX) });
    }
    for (const r of this.d.store.unreadReports(['blocked'], 200)) {
      if (r.session_id === null) continue;
      out.push({ kind: 'report', id: r.id, session_id: r.session_id, host: r.host, ...this.where(r.host, r.session_id, r.label, r.cwd), age_s: age(r.created_at), title: excerpt(r.title, DETAIL_MAX) });
    }
    return out.sort((a, b) => b.age_s - a.age_s);
  }

  /** `GET /control/status`. */
  status(): Reply {
    const sessions = this.d
      .sessions()
      .sort((a, b) => (a.last_event_at < b.last_event_at ? 1 : -1))
      .map((s) => this.sessionOut(s));
    const hosts = this.d
      .hosts()
      .sort()
      .map((h) => {
        const a = this.d.live.hostAgent(h);
        return { host: h, online: a !== null, can: { launch: a?.caps.has('launch') === true, steer: a?.caps.has('steer') === true } };
      });
    return { status: 200, body: { paused: this.paused, needs: this.needs(), sessions, hosts } };
  }

  /** `GET /control/sessions/<id>`. */
  sessionDetail(id: string): Reply {
    const s = this.d.session(id);
    if (!s) return { status: 404, body: { error: 'not_found' } };
    const h = s.host.toLowerCase();
    const age = (iso: string) => Math.max(0, Math.floor((this.d.now() - Date.parse(iso)) / 1000));
    const requests = this.d.decisions
      .pendingList()
      .filter((r) => r.session_id === s.id && r.host === h)
      .map((r) => ({ id: r.id, tool: r.tool, since: r.since, age_s: age(r.since) }));
    const questions = this.d.tools
      .pendingList()
      .filter((a) => a.session_id === s.id && a.host === h)
      .map((a) => ({ id: a.id, question: a.question, context: a.context, options: a.options, agent: a.agent, since: a.since, age_s: age(a.since) }));
    const reports = this.d.store
      .listReports({ limit: 200, sessionId: s.id })
      .filter((r) => r.host === h && r.read_at === null)
      .map((r) => ({ id: r.id, kind: r.kind, title: r.title, summary: r.summary, next: r.next, at: r.created_at, age_s: age(r.created_at) }));
    const reviews = this.d.reviews
      .pendingItems()
      .filter((r) => r.session_id === s.id && r.host === h)
      .map((r) => ({ id: r.id, title: r.title, ask: r.ask, version: r.version, since: r.since, age_s: age(r.since) }));
    const timeline = this.d.store.sessionTransitions(s.id, 20).map((t: Transition) => ({ id: t.id, ts: t.ts, kind: t.kind, from_status: t.from_status, to_status: t.to_status, summary: t.summary, age_s: age(t.ts), ...(t.by ? { by: t.by } : {}) }));
    return { status: 200, body: { session: this.sessionOut(s), requests, questions, reports, reviews, timeline } };
  }

  /** `GET /control/questions/<id>`: one `ask` question in full. */
  question(id: string): Reply {
    const a = this.d.tools.getAsk(id);
    if (!a) return { status: 404, body: { error: 'not_found' } };
    let options: unknown = null;
    try {
      options = a.options ? JSON.parse(a.options) : null;
    } catch {
      options = null;
    }
    return {
      status: 200,
      body: {
        id: a.id,
        host: a.host,
        session_id: a.session_id,
        ...this.where(a.host, a.session_id, a.label, a.cwd),
        label: a.label,
        cwd: a.cwd,
        question: a.question,
        context: a.context,
        options,
        state: a.state,
        since: a.created_at,
        age_s: Math.max(0, Math.floor((this.d.now() - Date.parse(a.created_at)) / 1000)),
        ...(a.state === 'answered' || a.answered_at ? { answer: { text: a.answer_text, option: a.answer_option, by: a.answered_actor === 'controller' ? 'controller' : 'joe' } } : {}),
      },
    };
  }

  /** `GET /control/places`: where a session can be started, in the modes the controller may use. */
  places(): Reply {
    const hosts: Obj[] = [];
    for (const h of this.d.hosts().sort()) {
      const a = this.d.live.hostAgent(h);
      let launch: Obj | null = null;
      if (a && a.caps.has('launch') && a.hello.launch) {
        const modes = a.hello.launch.modes.filter((m) => ALLOWED_MODES.includes(m));
        if (modes.length > 0) {
          const def = modes.includes(a.hello.launch.default_mode) ? a.hello.launch.default_mode : modes.includes('default') ? 'default' : modes[0];
          launch = { modes, default_mode: def, roots: [...a.hello.launch.roots] };
        }
      }
      hosts.push({ host: h, online: a !== null, can: { launch: a?.caps.has('launch') === true, steer: a?.caps.has('steer') === true }, launch });
    }
    const reg = this.d.registry();
    // A folder with no host in the registry is for any host: `host: null`.
    const projects = (reg?.projects ?? []).map((p) => ({ id: p.id, name: p.name, hosts: p.paths.map((x) => ({ host: x.host?.toLowerCase() ?? null, folder: x.path })) }));
    return { status: 200, body: { hosts, projects } };
  }

  /** `POST /control/launches`: as `POST /api/launches`, through the same code, actor `controller`. */
  async launch(raw: string): Promise<Reply> {
    const o = parse(raw);
    const host = o && typeof o.host === 'string' ? o.host.toLowerCase().slice(0, 64) : null;
    const text = o && typeof o.prompt === 'string' ? o.prompt.slice(0, ACT_TEXT_MAX) : null;
    const mode = o && o.mode !== undefined && o.mode !== null ? o.mode : 'default';
    const s40 = (v: unknown) => (typeof v === 'string' ? v.slice(0, 40) : undefined);
    const project = s40(o?.project);
    const role = s40(o?.role);
    const extra: Obj = {
      project: project ?? null,
      role: role ?? null,
      label: project ? (role ? `${project}/${role}` : project) : '',
      cwd: o && typeof o.cwd === 'string' ? o.cwd.slice(0, 4096) : null,
    };
    return this.act(
      'launch',
      { host, session_id: null, target: null, text, extra },
      'launches',
      () => {
        if (!o) return { status: 400, body: { error: 'bad_request' } };
        if (typeof mode !== 'string' || !ALLOWED_MODES.includes(mode)) return { status: 403, body: { error: 'mode_not_allowed' } };
        const a = host ? this.d.live.hostAgent(host) : null;
        if (a && a.caps.has('launch') && !(a.hello.launch?.modes ?? []).includes(mode)) return { status: 403, body: { error: 'mode_not_allowed' } };
        if (this.openSessions() >= this.d.config.limits.open_sessions) return { status: 429, body: { error: 'limit', limit: 'open_sessions', retry_after_s: 60 } };
        return null;
      },
      async () => {
        const reply = await this.d.steering.launch(JSON.stringify({ ...o, mode }), 'controller', 'controller');
        const b = reply.body as { launch?: { id: string; session_id: string | null } } | null;
        const sid = b?.launch?.session_id ?? null;
        if (reply.status === 201 && sid) {
          this.started.add(sid);
          this.d.changed();
        }
        return { reply, session_id: sid, target: b?.launch?.id ?? null };
      },
    );
  }

  /** `POST /control/sessions/<id>/(prompt|interrupt)`: as the person routes of 2.3; never its own session. */
  async steer(id: string, action: 'prompt' | 'interrupt', raw: string): Promise<Reply> {
    const s = this.d.session(id);
    let text: string | null = null;
    if (action === 'prompt') {
      const o = parse(raw);
      text = o && typeof o.text === 'string' ? o.text.slice(0, ACT_TEXT_MAX) : null;
    }
    return this.act(
      action,
      { host: s ? s.host : null, session_id: id.slice(0, 200), target: null, text, extra: s ? { project: s.project, role: s.role, label: s.label, cwd: s.cwd } : {} },
      'prompts',
      () => {
        if (this.self(id)) return { status: 409, body: { error: 'self' } };
        return null;
      },
      async () => {
        const reply = await this.d.steering.steer(id, action, raw, 'controller');
        if (reply.status === 200 && action === 'prompt') this.tagWorking.set(id, this.d.now() + TIMELINE_TAG_MS);
        return { reply };
      },
    );
  }

  /** `POST /control/questions/<id>/answer` `{"text","option"}`: a pending `ask` question only. */
  async answer(id: string, raw: string): Promise<Reply> {
    const a = this.d.tools.getAsk(id);
    const o = parse(raw);
    const text = o && typeof o.text === 'string' ? o.text.slice(0, ACT_TEXT_MAX) : null;
    const option = o && typeof o.option === 'number' && Number.isInteger(o.option) ? o.option : null;
    const extra: Obj = a
      ? {
          ...this.where(a.host, a.session_id, a.label, a.cwd),
          label: a.label,
          cwd: a.cwd,
          option,
          ...(a.options ? { option_label: this.optionLabel(a.options, option) } : {}),
        }
      : { option };
    return this.act(
      'answer',
      { host: a ? a.host : null, session_id: a ? a.session_id : null, target: a ? a.id : id.slice(0, 100), text, extra },
      'answers',
      () => {
        if (!a) return { status: 404, body: { error: 'not_found' } };
        if (a.state !== 'pending') return { status: 409, body: { error: 'not_pending' } };
        return null;
      },
      async () => {
        const reply = this.d.tools.answerAsk(a!.id, raw, 'controller', 'controller');
        // Answered (or gone) between the check and now.
        if (reply.status === 409 || reply.status === 410) return { reply: { status: 409, body: { error: 'not_pending' } } };
        return { reply };
      },
    );
  }

  /** The `working` transition a controller prompt caused carries `by: "controller"`. */
  tagTransition(t: { session_id: string; kind: string }): string | null {
    const until = this.tagWorking.get(t.session_id);
    if (until === undefined) return null;
    if (until < this.d.now()) {
      this.tagWorking.delete(t.session_id);
      return null;
    }
    if (t.kind !== 'working') return null;
    this.tagWorking.delete(t.session_id);
    return 'controller';
  }

  // ---- a person's side (section 4) ----

  /** `GET /api/controller`. */
  info(): Obj {
    const m = this.mark();
    let session: Obj | null = null;
    if (m) {
      const s = this.d.session(m.session_id);
      session = { id: m.session_id, host: m.host, status: s ? s.status : 'unknown', steer: s ? this.d.steering.sessionSteer(s) : false };
    }
    return { state: 'on', paused: this.paused, session, seen_s: this.seenS(), limits: this.limits, used: this.used(), chat_max: CHAT_MAX, attach_line_max: ATTACH_LINE_MAX };
  }

  /** `POST /api/controller/pause` `{"paused":bool}`. */
  setPause(raw: string, username: string): Reply {
    const o = parse(raw);
    if (!o || Object.keys(o).length !== 1 || typeof o.paused !== 'boolean') return { status: 400, body: { error: 'bad_request' } };
    const was = this.paused;
    this.d.store.setControllerState('paused', o.paused ? '1' : '0');
    if (was !== o.paused) this.record({ action: o.paused ? 'pause' : 'resume', host: null, session_id: null, target: null, outcome: 'ok', text: null, counted: 0, by: username });
    return { status: 200, body: { ok: true, paused: o.paused } };
  }

  /** `GET /api/controller/activity?before=<id>`: newest first, 50 a page, with the text. */
  activity(before: number | undefined): Reply {
    const items = this.d.store.listControlLog(PAGE, before).map((r) => {
      let extra: Obj = {};
      try {
        extra = r.extra ? (JSON.parse(r.extra) as Obj) : {};
      } catch {
        extra = {};
      }
      return { id: r.id, at: r.ts, action: r.action, host: r.host, session_id: r.session_id, target: r.target, outcome: r.outcome, text: r.text, by: r.by, ...extra };
    });
    return { status: 200, body: { items } };
  }

  // ---- chat (section 4.1) ----

  private chatOut(r: ChatRow): Obj {
    return {
      id: r.id,
      from: r.sender,
      text: r.text,
      at: r.at,
      ...(r.sender === 'joe' ? { state: r.state, ...(r.code ? { code: r.code } : {}) } : {}),
      ...(r.reply_to ? { reply_to: r.reply_to } : {}),
      ...this.attachmentsOf(r),
    };
  }

  /** 4.1b: `attachments` on a message that carried any. */
  private attachmentsOf(r: ChatRow): Obj {
    if (r.sender !== 'joe' || !this.d.attachments) return {};
    const l = this.d.attachments.byRef('chat', r.id);
    return l.length ? { attachments: l } : {};
  }

  private chatChanged(id: string): void {
    if (this.ready) this.d.event('chat', { id });
  }

  /** `GET /api/controller/chat?before=<id>`. */
  chatList(before: string | undefined): Reply {
    let beforeSeq: number | undefined;
    if (before !== undefined) {
      const r = this.d.store.getChat(before);
      if (!r) return { status: 400, body: { error: 'bad_request' } };
      beforeSeq = r.seq;
    }
    this.sweep();
    return { status: 200, body: { messages: this.d.store.listChat(PAGE, beforeSeq).map((r) => this.chatOut(r)) } };
  }

  /** `POST /api/controller/chat` `{"text"}`: typed into the marked session. Answers at once with `sent`. */
  chat(raw: string, username: string): Reply {
    const o = parse(raw);
    if (!o || Object.keys(o).some((k) => k !== 'text' && k !== 'attachments') || !(typeof o.text === 'string' || (o.text === undefined && o.attachments !== undefined))) {
      return { status: 400, body: { error: 'bad_request' } };
    }
    const text = typeof o.text === 'string' ? o.text : '';
    const withFiles = Array.isArray(o.attachments) && o.attachments.length > 0;
    // His own text: 1 to CHAT_MAX characters; with attachments it may be empty (the line alone is typed).
    if ((!withFiles && text.trim().length < 1) || text.length > CHAT_MAX) return { status: 400, body: { error: 'bad_text' } };
    const id = crypto.randomUUID();
    const att = this.d.attachments;
    if (o.attachments !== undefined && !att) return { status: 400, body: { error: 'bad_attachments' } };
    const r = att ? att.reserve(o.attachments, username, 'chat', id) : { ok: true as const, ids: [] as string[], line: null };
    if (!r.ok) return r.reply;
    const refuse = (reply: Reply): Reply => {
      att?.release(r.ids);
      return reply;
    };
    const typed = r.line ? joinLine(text, r.line) : text;
    const c = checkText(CHAT_PREFIX + typed);
    if (!c.ok) return refuse({ status: 400, body: { error: 'bad_text' } });
    const m = this.mark();
    if (!m) return refuse({ status: 409, body: { error: 'no_session' } });
    const s = this.d.session(m.session_id);
    if (!s || s.host.toLowerCase() !== m.host || !this.d.steering.sessionSteer(s)) return refuse({ status: 409, body: { error: 'not_steerable' } });
    this.sweep();
    if (this.d.store.chatInStates(['sent', 'delivered']).length > 0) return refuse({ status: 409, body: { error: 'busy' } });
    const row: Omit<ChatRow, 'seq'> = {
      id,
      sender: 'joe',
      text,
      at: this.iso(),
      state: 'sent',
      code: null,
      host: m.host,
      session_id: m.session_id,
      reply_to: null,
      by: username,
      delivered_at: null,
      answered_at: null,
      line: r.line,
    };
    this.d.store.addChat(row);
    this.record({ action: 'chat_in', host: m.host, session_id: m.session_id, target: row.id, outcome: 'ok', text: null, counted: 0, by: username });
    this.d.log(`control: chat ${row.id.slice(0, 8)} sent (${text.length} characters${r.ids.length ? `, ${r.ids.length} attachments` : ''})`);
    this.arm();
    // Typed into the session through the same code as a person's prompt (2.3); his own name in the steer log.
    // The attachments are bound when the host has typed it, and go back to staged if it was refused.
    this.d.steering.steer(m.session_id, 'prompt', JSON.stringify({ text: c.text }), username).then(
      (res) => {
        if (res.status === 200) att?.bind(r.ids, m.host, m.session_id, 'chat', id);
        else {
          att?.release(r.ids);
          this.failChat(row.id, String((res.body as { error?: unknown }).error ?? res.status));
        }
      },
      () => {
        att?.release(r.ids);
        this.failChat(row.id, 'internal');
      },
    );
    this.chatChanged(row.id);
    const stored = this.d.store.getChat(row.id)!;
    return { status: 201, body: { message: this.chatOut(stored) } };
  }

  private failChat(id: string, code: string): void {
    const r = this.d.store.getChat(id);
    if (!r || r.state !== 'sent') return;
    this.d.store.updateChat(id, { state: 'failed', code });
    this.d.log(`control: chat ${id.slice(0, 8)} failed (${logSafe(code)})`);
    this.chatChanged(id);
  }

  /** Hook events: the mark ends with its session; chat pairing (UserPromptSubmit, then Stop). */
  onEvent(host: string, sessionId: string, event: string, ev: Obj): void {
    if (this.closed) return;
    const h = host.toLowerCase();
    // The mark does not end at SessionEnd. On fyre the agent's Chat and its voice are two processes on one
    // session id (measured 18 December 2026): restarting voice sends a SessionEnd while the Chat lives on,
    // and the next event revives the session. The mark ends when a later hello replaces it or after 24 hours
    // with no /control request; meanwhile the session's own status says whether it is running.
    if (event === 'SessionEnd') return;
    if (event === 'UserPromptSubmit') {
      if (typeof ev.prompt !== 'string') return;
      const prompt = norm(ev.prompt);
      const t = this.d.now();
      // His newest message to this session still waiting to land (or given up on less than replyMs ago).
      const cands = this.d.store
        .chatInStates(['sent', 'failed'])
        .filter((r) => r.session_id === sessionId && r.host === h && (r.state === 'sent' || (r.code === 'not_delivered' && t - Date.parse(r.at) < this.t.replyMs)))
        .reverse();
      for (const r of cands) {
        // 4.1b: a message that is only attachments is typed as the prefix and the line.
        if (!promptCarries(prompt, r.text.trim() === '' && r.line ? r.line : r.text)) continue;
        this.d.store.updateChat(r.id, { state: 'delivered', code: null, delivered_at: this.iso() });
        this.d.log(`control: chat ${r.id.slice(0, 8)} delivered`);
        this.chatChanged(r.id);
        this.arm();
        break;
      }
      return;
    }
    if (event === 'Stop') {
      // Sub-agents end with SubagentStop, which is never the reply.
      const waiting = this.d.store
        .chatInStates(['delivered', 'unanswered'])
        .filter((r) => r.session_id === sessionId && r.host === h && r.delivered_at !== null && r.answered_at === null);
      const r = waiting[waiting.length - 1];
      if (!r) return;
      const text = cutUtf8(typeof ev.last_assistant_message === 'string' ? ev.last_assistant_message : '', REPLY_MAX_BYTES);
      const at = this.iso();
      const reply: Omit<ChatRow, 'seq'> = {
        id: crypto.randomUUID(),
        sender: 'controller',
        text,
        at,
        state: null,
        code: null,
        host: h,
        session_id: sessionId,
        reply_to: r.id,
        by: null,
        delivered_at: null,
        answered_at: null,
      };
      this.d.store.addChat(reply);
      this.d.store.updateChat(r.id, { state: 'answered', answered_at: at });
      // Older messages still waiting stop waiting: this turn answered the newest.
      for (const old of waiting.slice(0, -1)) if (old.state === 'delivered') this.d.store.updateChat(old.id, { state: 'unanswered' });
      this.record({ action: 'chat_out', host: h, session_id: sessionId, target: reply.id, outcome: 'ok', text: null, counted: 0, by: 'controller' });
      this.d.log(`control: chat ${r.id.slice(0, 8)} answered (${text.length} characters)`);
      this.chatChanged(reply.id);
      this.chatChanged(r.id);
    }
  }

  /** Applies the chat timers from the stored times (also after a restart) and arms the next one. */
  sweep(): void {
    if (this.closed) return;
    const t = this.d.now();
    for (const r of this.d.store.chatInStates(['sent', 'delivered'])) {
      if (r.state === 'sent' && t - Date.parse(r.at) >= this.t.deliverMs) {
        this.d.store.updateChat(r.id, { state: 'failed', code: 'not_delivered' });
        this.d.log(`control: chat ${r.id.slice(0, 8)} failed (not_delivered)`);
        this.chatChanged(r.id);
      } else if (r.state === 'delivered' && r.delivered_at && t - Date.parse(r.delivered_at) >= this.t.replyMs) {
        this.d.store.updateChat(r.id, { state: 'unanswered' });
        this.d.log(`control: chat ${r.id.slice(0, 8)} unanswered`);
        this.chatChanged(r.id);
      }
    }
    this.arm();
  }

  private arm(): void {
    if (this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const t = this.d.now();
    let next = Infinity;
    for (const r of this.d.store.chatInStates(['sent', 'delivered'])) {
      const due = r.state === 'sent' ? Date.parse(r.at) + this.t.deliverMs : Date.parse(r.delivered_at ?? r.at) + this.t.replyMs;
      next = Math.min(next, due);
    }
    if (next === Infinity) return;
    this.timer = setTimeout(() => this.sweep(), Math.max(0, next - t) + 5);
    this.timer.unref();
  }

  /** The hub's prune pass: the 24 h mark, and launches no longer counted. */
  tick(): void {
    if (this.d.store.getControllerState('mark_session') && !this.mark()) this.clearMark('expired');
    this.sweep();
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

export type { LaunchRow };
