// Increment 2.1 (docs/PHASE2.md sections 3.2 and 4): pending tool requests
// from the hosts' decide hooks, the long-poll that hands a person's decision to
// the hook, and the decision audit.
//
// Safety rules kept here (PHASE2.md "Safety rules for all of Phase 2"):
// - Only a signed-in person's decision is ever handed to a hook. Nothing is
//   decided by default, by time-out or by a rule: every time-out here ends a
//   request as `gone`, which leaves the terminal dialog in charge.
// - The hub never alters a request: the decision carries only behaviour, the
//   index of a suggestion the hook itself offered, answers to the questions the
//   agent asked, and a deny message. The hook applies its own input.
// - Pending requests live in memory only. Tool input, answers and messages are
//   never stored or logged; the audit keeps a short input summary (for
//   AskUserQuestion the question texts only).
import type * as http from 'node:http';
import * as crypto from 'node:crypto';
import type { Store, DecisionLogRow } from './db';

export interface DecideTimings {
  /** How long a poll (`GET /hooks/decide/<id>`) is held (section 3.2: 50 s). The POST is never held. */
  holdMs: number;
  /** No poll in flight and none arriving for this long: `gone: hook_gone` (section 4: 20 s). */
  goneMs: number;
  /** A delivered request is dropped after this long, or at the session's next event (30 s). */
  deliveredMs: number;
  /** Ended and delivered requests are remembered this long, so late polls and decisions get gone/409/410, not 404. */
  tombstoneMs: number;
}

export const DEFAULT_DECIDE_TIMINGS: DecideTimings = {
  holdMs: 50_000,
  goneMs: 20_000,
  deliveredMs: 30_000,
  tombstoneMs: 10 * 60_000,
};

export const DECIDE_BODY_MAX = 256 * 1024;
export const DECISION_BODY_MAX = 16 * 1024;
export const PENDING_PER_SESSION = 4;
export const PENDING_PER_HOST = 64;
export const SUGGESTIONS_MAX = 8;
export const SUGGESTION_TEXT_MAX = 2000;
export const ANSWER_MAX = 2000;
export const MESSAGE_MAX = 1000;
export const SUMMARY_MAX = 500;
const TOMBSTONES_MAX = 2000;
const QUESTIONS_MAX = 8;
const OPTIONS_MAX = 32;

export type GoneReason = 'superseded' | 'answered_elsewhere' | 'session_ended' | 'hook_gone' | 'hub_shutdown';

export interface Suggestion {
  kind: 'rule' | 'directory';
  text: string;
}

export interface Decision {
  behavior: 'allow' | 'deny';
  always: number | null;
  answers: Record<string, string> | null;
  message: string | null;
}

/** The body of `POST /hooks/decide` after validation (section 3.2). */
export interface HookRequest {
  session_id: string;
  cwd: string;
  permission_mode: string;
  agent_id: string | null;
  agent_type: string | null;
  tool_name: string;
  tool_input: Record<string, unknown>;
  suggestions: Suggestion[];
  can_always: boolean;
  /** For AskUserQuestion: the question texts, in order (validated, unique). */
  questionTexts: string[] | null;
}

/** What `/api/sessions` shows a signed-in person (section 4). */
export interface RequestField {
  id: string;
  tool: string;
  agent: { id: string; type: string | null } | null;
  input: Record<string, unknown>;
  suggestions: Array<{ index: number; kind: Suggestion['kind']; text: string }>;
  can_always: boolean;
  questions: unknown[] | null;
  state: 'pending' | 'delivered';
  since: string;
}

interface Req {
  id: string;
  host: string;
  r: HookRequest;
  since: string;
  sinceMs: number;
  state: 'pending' | 'delivered' | 'gone';
  /** Shown on the session (pending, or delivered and not yet dropped). */
  visible: boolean;
  reason: GoneReason | null;
  decision: Decision | null;
  decidedBy: string | null;
  holder: http.ServerResponse | null;
  holdTimer: NodeJS.Timeout | null;
  goneTimer: NodeJS.Timeout | null;
  dropTimer: NodeJS.Timeout | null;
  /** When the tombstone may be forgotten. */
  expires: number;
}

export interface DecideDeps {
  store: Store;
  log: (line: string) => void;
  now: () => number;
  /** A request was created, ended, decided or dropped: sessions' `request` changed. */
  changed: () => void;
  timings?: Partial<DecideTimings>;
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown, max: number, min = 0): v is string {
  return typeof v === 'string' && v.length >= min && v.length <= max;
}

function logSafe(s: string): string {
  return s.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, '?').slice(0, 80);
}

// ---- validation ------------------------------------------------------------------

/** Checks AskUserQuestion's `questions`; returns the question texts, or null when unusable. */
function questionTexts(input: Obj): string[] | null {
  const qs = input.questions;
  if (!Array.isArray(qs) || qs.length === 0 || qs.length > QUESTIONS_MAX) return null;
  const texts: string[] = [];
  for (const q of qs) {
    if (!isObj(q) || !str(q.question, 2000, 1)) return null;
    if (q.multiSelect !== undefined && typeof q.multiSelect !== 'boolean') return null;
    if (q.options !== undefined) {
      if (!Array.isArray(q.options) || q.options.length > OPTIONS_MAX) return null;
      for (const o of q.options) if (!isObj(o) || !str(o.label, 2000, 1)) return null;
    }
    if (texts.includes(q.question)) return null; // answers are keyed by the text
    texts.push(q.question);
  }
  return texts;
}

/** Section 3.2's body, field by field. Unknown top-level keys are ignored; anything else wrong is null. */
export function parseHookRequest(raw: string): HookRequest | null {
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(o) || o.v !== 1) return null;
  if (!str(o.session_id, 200, 1) || !str(o.cwd, 4096) || !str(o.permission_mode, 40)) return null;
  if (!(o.agent_id === null || str(o.agent_id, 100, 1))) return null;
  if (!(o.agent_type === null || str(o.agent_type, 100))) return null;
  if (!str(o.tool_name, 100, 1) || !isObj(o.tool_input)) return null;
  if (!Array.isArray(o.suggestions) || o.suggestions.length > SUGGESTIONS_MAX) return null;
  const suggestions: Suggestion[] = [];
  for (const s of o.suggestions) {
    if (!isObj(s) || Object.keys(s).length !== 2) return null;
    if ((s.kind !== 'rule' && s.kind !== 'directory') || !str(s.text, SUGGESTION_TEXT_MAX, 1)) return null;
    suggestions.push({ kind: s.kind, text: s.text });
  }
  if (typeof o.can_always !== 'boolean') return null;
  // 3.2: can_always is true only if the list is not empty.
  if (o.can_always && suggestions.length === 0) return null;
  let texts: string[] | null = null;
  if (o.tool_name === 'AskUserQuestion') {
    texts = questionTexts(o.tool_input);
    if (!texts) return null;
  }
  return {
    session_id: o.session_id,
    cwd: o.cwd,
    permission_mode: o.permission_mode,
    agent_id: o.agent_id as string | null,
    agent_type: o.agent_type as string | null,
    tool_name: o.tool_name,
    tool_input: o.tool_input,
    suggestions,
    can_always: o.can_always,
    questionTexts: texts,
  };
}

const DECISION_KEYS = new Set(['behavior', 'always', 'answers', 'message']);

/** The decision's own shape (section 3.3), before it is checked against its request. Absent keys are null. */
export function parseDecisionShape(raw: string): Decision | null {
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(o)) return null;
  for (const k of Object.keys(o)) if (!DECISION_KEYS.has(k)) return null;
  if (o.behavior !== 'allow' && o.behavior !== 'deny') return null;
  const always = o.always ?? null;
  if (always !== null && !(typeof always === 'number' && Number.isInteger(always) && always >= 0)) return null;
  const answers = o.answers ?? null;
  if (answers !== null) {
    if (!isObj(answers)) return null;
    for (const v of Object.values(answers)) if (!str(v, ANSWER_MAX, 1)) return null;
  }
  const message = o.message ?? null;
  if (message !== null && !str(message, MESSAGE_MAX)) return null;
  return { behavior: o.behavior, always: always as number | null, answers: answers as Record<string, string> | null, message: message as string | null };
}

/** The decision against its request (section 4). Returns the reason it is refused, or null. */
export function checkDecision(d: Decision, r: HookRequest): string | null {
  if (d.message !== null && d.behavior !== 'deny') return 'message is only for deny';
  if (d.always !== null) {
    if (d.behavior !== 'allow') return 'always is only for allow';
    if (!r.can_always) return 'this host does not allow always';
    if (d.always >= r.suggestions.length) return 'always is not an index the hook offered';
  }
  if (r.tool_name === 'AskUserQuestion') {
    if (d.behavior === 'deny') {
      if (d.answers !== null) return 'answers are only for allow';
    } else {
      if (d.answers === null) return 'answers are required for AskUserQuestion';
      const keys = Object.keys(d.answers);
      const want = r.questionTexts ?? [];
      if (keys.length !== want.length || !want.every((q) => Object.prototype.hasOwnProperty.call(d.answers, q))) {
        return 'answers must have exactly one entry per question';
      }
    }
  } else if (d.answers !== null) {
    return 'answers are only for AskUserQuestion';
  }
  return null;
}

/** The audit's input summary: never answers; for AskUserQuestion the question texts only. */
export function inputSummary(r: HookRequest): string {
  let s: string;
  if (r.questionTexts) s = r.questionTexts.join(' | ');
  else {
    const i = r.tool_input;
    if (typeof i.command === 'string') s = i.command;
    else if (typeof i.file_path === 'string') s = i.file_path;
    else if (typeof i.path === 'string') s = i.path;
    else if (typeof i.url === 'string') s = i.url;
    else if (typeof i.pattern === 'string') s = i.pattern;
    else s = JSON.stringify(i);
  }
  s = s.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ');
  return s.length > SUMMARY_MAX ? s.slice(0, SUMMARY_MAX - 1) + '…' : s;
}

// ---- the store of requests ----------------------------------------------------------

export class Decisions {
  private readonly t: DecideTimings;
  /** Every request still remembered (active and tombstones), by id. */
  private readonly reqs = new Map<string, Req>();
  private readonly sweeper: NodeJS.Timeout;
  private closed = false;

  constructor(private readonly d: DecideDeps) {
    this.t = { ...DEFAULT_DECIDE_TIMINGS, ...(d.timings ?? {}) };
    this.sweeper = setInterval(() => this.sweep(), Math.min(60_000, this.t.tombstoneMs));
    this.sweeper.unref();
  }

  private iso(): string {
    return new Date(this.d.now()).toISOString();
  }

  /** Requests in memory, for tests. */
  stats(): { active: number; remembered: number; held: number } {
    let active = 0;
    let held = 0;
    for (const r of this.reqs.values()) {
      if (r.state !== 'gone' && r.visible) active++;
      if (r.holder) held++;
    }
    return { active, remembered: this.reqs.size, held };
  }

  private sweep(): void {
    const t = Date.now();
    for (const [id, r] of this.reqs) if (!r.visible && r.state !== 'pending' && r.expires <= t) this.reqs.delete(id);
  }

  private remember(r: Req): void {
    r.expires = Date.now() + this.t.tombstoneMs;
    // Cap what a host could make the hub hold: forget the oldest tombstones first.
    if (this.reqs.size > TOMBSTONES_MAX + PENDING_PER_HOST * 16) {
      for (const [id, x] of this.reqs) {
        if (this.reqs.size <= TOMBSTONES_MAX) break;
        if (!x.visible && x.state !== 'pending') this.reqs.delete(id);
      }
    }
  }

  private active(): Req[] {
    return [...this.reqs.values()].filter((r) => r.state === 'pending');
  }

  // ---- the hook's side ----

  /** `POST /hooks/decide`, body already validated. Answers `res` at once with the new id. */
  create(host: string, body: HookRequest, res: http.ServerResponse): void {
    const agentKey = body.agent_id ?? '';
    // One pending request per (host, session, agent); a delivered one for the same three stops showing.
    for (const o of [...this.reqs.values()]) {
      if (o.host !== host || o.r.session_id !== body.session_id || (o.r.agent_id ?? '') !== agentKey) continue;
      if (o.state === 'pending') this.end(o, 'superseded');
      else if (o.visible) this.drop(o);
    }
    const id = crypto.randomBytes(16).toString('base64url');
    const now = this.d.now();
    const r: Req = {
      id,
      host,
      r: body,
      since: new Date(now).toISOString(),
      sinceMs: now,
      state: 'pending',
      visible: true,
      reason: null,
      decision: null,
      decidedBy: null,
      holder: null,
      holdTimer: null,
      goneTimer: null,
      dropTimer: null,
      expires: Infinity,
    };
    this.reqs.set(id, r);
    // Limits: 4 per session, 64 per host; the oldest ends as superseded.
    const pending = this.active();
    const sameSession = pending.filter((x) => x.host === host && x.r.session_id === body.session_id).sort((a, b) => a.sinceMs - b.sinceMs);
    while (sameSession.length > PENDING_PER_SESSION) this.end(sameSession.shift()!, 'superseded');
    const sameHost = this.active().filter((x) => x.host === host).sort((a, b) => a.sinceMs - b.sinceMs);
    while (sameHost.length > PENDING_PER_HOST) this.end(sameHost.shift()!, 'superseded');
    this.d.log(`decide: ${logSafe(host)} request ${id.slice(0, 8)} ${logSafe(body.tool_name)} session ${logSafe(body.session_id.slice(0, 8))}${body.agent_id ? ` agent ${logSafe(body.agent_id)}` : ''}`);
    this.d.changed();
    // Section 3.2 step 3 (as changed): answered at once, so the hook knows its id (and can say `/gone`)
    // from the start; only polls are held. The hook-gone clock runs until the first poll arrives.
    this.answer(res, { state: 'pending', id });
    this.armGone(r);
  }

  /** `GET /hooks/decide/<id>`. Unknown, or another host's: 404 (same answer either way). */
  poll(host: string, id: string, res: http.ServerResponse, notFound: () => void): void {
    const r = this.reqs.get(id);
    if (!r || r.host !== host) return notFound();
    if (r.state === 'gone') return this.answer(res, { state: 'gone', id, reason: r.reason });
    // Handed over already: never a second time.
    if (r.state === 'delivered') return this.answer(res, { state: 'gone', id, reason: 'delivered' });
    if (r.decision) return this.deliver(r, res);
    this.hold(r, res);
  }

  /** `POST /hooks/decide/<id>/gone`: the hook was stopped (a denial at the terminal, or its time-out). */
  hookGone(host: string, id: string, res: http.ServerResponse, notFound: () => void): void {
    const r = this.reqs.get(id);
    if (!r || r.host !== host) return notFound();
    if (r.state === 'pending') this.end(r, 'answered_elsewhere');
    this.answer(res, { state: 'gone', id, reason: r.state === 'delivered' ? 'delivered' : r.reason });
  }

  private answer(res: http.ServerResponse, body: unknown): void {
    if (res.headersSent || res.destroyed) return;
    const data = Buffer.from(JSON.stringify(body));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(data.length), 'Cache-Control': 'no-store' });
    res.end(data);
  }

  private hold(r: Req, res: http.ServerResponse): void {
    if (this.closed) return this.answer(res, { state: 'gone', id: r.id, reason: 'hub_shutdown' });
    // A newer poll replaces a held one (the hook reconnected).
    if (r.holder) this.release(r, { state: 'pending', id: r.id });
    if (r.goneTimer) clearTimeout(r.goneTimer);
    r.goneTimer = null;
    r.holder = res;
    r.holdTimer = setTimeout(() => this.release(r, { state: 'pending', id: r.id }), this.t.holdMs);
    res.on('close', () => {
      // A disconnect is not "gone" by itself: the hook reconnects. Only no poll for goneMs is.
      if (r.holder !== res) return;
      r.holder = null;
      if (r.holdTimer) clearTimeout(r.holdTimer);
      r.holdTimer = null;
      this.armGone(r);
    });
  }

  /** Answers the held poll (if any) and starts waiting for the next one. */
  private release(r: Req, body: unknown): void {
    const res = r.holder;
    if (r.holdTimer) clearTimeout(r.holdTimer);
    r.holdTimer = null;
    r.holder = null;
    if (res) this.answer(res, body);
    if (r.state === 'pending') this.armGone(r);
  }

  private armGone(r: Req): void {
    if (r.state !== 'pending' || r.holder || r.goneTimer || this.closed) return;
    r.goneTimer = setTimeout(() => {
      r.goneTimer = null;
      if (r.state === 'pending' && !r.holder) this.end(r, 'hook_gone');
    }, this.t.goneMs);
  }

  private clearTimers(r: Req): void {
    for (const k of ['holdTimer', 'goneTimer', 'dropTimer'] as const) {
      const t = r[k];
      if (t) clearTimeout(t);
      r[k] = null;
    }
  }

  /** Hands the stored decision to `res` (exactly once) and audits it. */
  private deliver(r: Req, res: http.ServerResponse): void {
    const d = r.decision!;
    if (r.holder === res) r.holder = null;
    this.clearTimers(r);
    r.state = 'delivered';
    this.answer(res, { state: 'decided', id: r.id, decision: { behavior: d.behavior, always: d.always, answers: d.answers, message: d.message } });
    this.audit(r, d, r.decidedBy ?? '', 'delivered');
    r.dropTimer = setTimeout(() => this.drop(r), this.t.deliveredMs);
    this.d.changed();
  }

  /** A delivered request stops showing on its session. */
  private drop(r: Req): void {
    if (!r.visible) return;
    this.clearTimers(r);
    r.visible = false;
    this.remember(r);
    this.d.changed();
  }

  /** Ends a pending request as gone. The held poll (if any) is told; an undelivered decision is audited as not delivered. */
  private end(r: Req, reason: GoneReason): void {
    if (r.state !== 'pending') return;
    r.state = 'gone';
    r.reason = reason;
    r.visible = false;
    const res = r.holder;
    r.holder = null;
    this.clearTimers(r);
    if (res) this.answer(res, { state: 'gone', id: r.id, reason });
    if (r.decision) this.audit(r, r.decision, r.decidedBy ?? '', 'not_delivered');
    this.remember(r);
    this.d.log(`decide: ${logSafe(r.host)} request ${r.id.slice(0, 8)} gone (${reason})`);
    this.d.changed();
  }

  // ---- the reporting hook's events (section 4) ----

  /** An event from the reporting hook. Ends pending requests it shows are over; drops delivered ones. */
  onEvent(host: string, sessionId: string, event: string, agentId: string, toolName: string): void {
    const h = host.toLowerCase();
    const sessionWide = event === 'UserPromptSubmit' || event === 'SessionEnd';
    for (const r of [...this.reqs.values()]) {
      if (r.host !== h || r.r.session_id !== sessionId || (r.state !== 'pending' && !r.visible)) continue;
      const sameAgent = (r.r.agent_id ?? '') === agentId;
      if (r.state === 'delivered') {
        // Dropped at the session's next event (from its own agent context, or session-wide).
        if (sameAgent || sessionWide) this.drop(r);
        continue;
      }
      // A new prompt does NOT end a pending request: Claude Code lets a message be typed and
      // queued while its dialog is still open, and submits it then (seen on pyra, 17 Dec 2026:
      // the card vanished nine seconds before the dialog was answered). Every way a request
      // really ends at the terminal is covered without it: an approval or an answer by the
      // tool's PostToolUse, a denial or Esc by the hook's own "gone", anything else by the
      // 20 s without a poll.
      let reason: GoneReason | null = null;
      if (event === 'SessionEnd') reason = 'session_ended';
      else if (sameAgent) {
        if ((event === 'PostToolUse' || event === 'PostToolUseFailure') && toolName === r.r.tool_name) reason = 'answered_elsewhere';
        else if (event === 'PermissionDenied' || event === 'Stop' || event === 'SubagentStop') reason = 'answered_elsewhere';
      }
      if (reason) this.end(r, reason);
    }
  }

  // ---- the person's side ----

  /** The `request` field of a session (section 4): the oldest pending one, else the newest delivered one still showing. */
  requestFor(sessionId: string, sessionHost: string): RequestField | undefined {
    const h = sessionHost.toLowerCase();
    let pick: Req | undefined;
    for (const r of this.reqs.values()) {
      // A request shows only on a session of the host whose token made it.
      if (!r.visible || r.r.session_id !== sessionId || r.host !== h) continue;
      if (!pick) pick = r;
      else if (r.state === 'pending' && (pick.state !== 'pending' || r.sinceMs < pick.sinceMs)) pick = r;
      else if (r.state === 'delivered' && pick.state === 'delivered' && r.sinceMs > pick.sinceMs) pick = r;
    }
    if (!pick || pick.state === 'gone') return undefined;
    const b = pick.r;
    return {
      id: pick.id,
      tool: b.tool_name,
      agent: b.agent_id ? { id: b.agent_id, type: b.agent_type } : null,
      input: b.tool_input,
      suggestions: b.suggestions.map((s, index) => ({ index, kind: s.kind, text: s.text })),
      can_always: b.can_always,
      questions: b.questionTexts ? (b.tool_input.questions as unknown[]) : null,
      state: pick.state,
      since: pick.since,
    };
  }

  /** 4.1: every pending, visible request (for the controller's status: what needs Joe). */
  pendingList(): Array<{ id: string; host: string; session_id: string; tool: string; since: string }> {
    const out: Array<{ id: string; host: string; session_id: string; tool: string; since: string }> = [];
    for (const r of this.reqs.values()) if (r.visible && r.state === 'pending') out.push({ id: r.id, host: r.host, session_id: r.r.session_id, tool: r.r.tool_name, since: r.since });
    return out.sort((a, b) => (a.since < b.since ? -1 : 1));
  }

  get any(): boolean {
    for (const r of this.reqs.values()) if (r.visible) return true;
    return false;
  }

  /** `POST /api/requests/<id>/decision`, body already read. */
  decide(id: string, raw: string, username: string): { status: number; body: unknown } {
    const shape = parseDecisionShape(raw);
    if (!shape) return { status: 400, body: { error: 'bad_decision' } };
    const r = this.reqs.get(id);
    if (!r) return { status: 404, body: { error: 'not_found' } };
    if (r.state === 'gone') {
      // Ended before this decision: recorded (who tried to decide what) as not delivered.
      if (!checkDecision(shape, r.r)) this.audit(r, shape, username, 'not_delivered');
      return { status: 410, body: { error: 'gone', reason: r.reason } };
    }
    if (r.decision || r.state !== 'pending') return { status: 409, body: { error: 'already_decided' } };
    const why = checkDecision(shape, r.r);
    if (why) return { status: 400, body: { error: 'bad_decision', reason: why } };
    r.decision = shape;
    r.decidedBy = username;
    this.d.log(`decide: ${logSafe(username)} decided request ${r.id.slice(0, 8)} on ${logSafe(r.host)}: ${shape.behavior}${shape.always !== null ? ' always' : ''}`);
    if (r.holder) {
      this.deliver(r, r.holder);
      return { status: 200, body: { ok: true, state: 'delivered' } };
    }
    this.d.changed();
    return { status: 200, body: { ok: true, state: 'waiting' } };
  }

  private audit(r: Req, d: Decision, username: string, outcome: DecisionLogRow['outcome']): void {
    const row: DecisionLogRow = {
      ts: this.iso(),
      username,
      host: r.host,
      session_id: r.r.session_id,
      agent_id: r.r.agent_id,
      tool: r.r.tool_name,
      summary: inputSummary(r.r),
      behavior: d.behavior,
      always_rule: d.always !== null ? (r.r.suggestions[d.always]?.text ?? null) : null,
      outcome,
    };
    try {
      this.d.store.addDecisionLog(row);
    } catch (e) {
      this.d.log(`decide: audit write failed: ${logSafe((e as Error).message)}`);
    }
    // One line per decision: the same fields, without the input summary (and never answers or messages).
    this.d.log(
      `decision: ${logSafe(row.username)} ${row.behavior}${row.always_rule !== null ? ` always [${logSafe(row.always_rule)}]` : ''} ${logSafe(row.tool)} on ${logSafe(row.host)} session ${logSafe(row.session_id)}${row.agent_id ? ` agent ${logSafe(row.agent_id)}` : ''}: ${outcome}`,
    );
  }

  /** Hub shutdown: every pending request ends (`gone: hub_shutdown`), every held poll is answered. */
  close(): void {
    if (this.closed) return;
    for (const r of [...this.reqs.values()]) {
      if (r.state === 'pending') this.end(r, 'hub_shutdown');
      this.clearTimers(r);
    }
    this.closed = true;
    clearInterval(this.sweeper);
  }
}
