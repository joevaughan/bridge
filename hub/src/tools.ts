// Increment 2.2 (docs/PHASE2.md section 9): the hub side of the agents' `ask`
// and `report` tools. Reports and questions are stored (with their text, for
// 30 days); a pending question survives a restart and is long-polled by the
// host's MCP server. Text never reaches a log line or a host-token reader.
import type * as http from 'node:http';
import * as crypto from 'node:crypto';
import type { Store, ReportRow, AskRow } from './db';
import { joinLine } from './attachments';

export interface ToolTimings {
  /** How long `GET /hooks/ask/<id>` is held (50 s). */
  holdMs: number;
  /** No poll in flight and none arriving for this long: `gone: server_gone` (90 s). */
  goneMs: number;
  /** A report or question whose PreToolUse event has not arrived yet waits this long for it. */
  joinMs: number;
}

export const DEFAULT_TOOL_TIMINGS: ToolTimings = { holdMs: 50_000, goneMs: 90_000, joinMs: 60_000 };

export const TOOL_BODY_MAX = 64 * 1024;
export const ANSWER_BODY_MAX = 16 * 1024;
export const REPORTS_PER_HOUR = 30;
export const KINDS = ['done', 'review', 'blocked', 'progress'] as const;
export type Kind = (typeof KINDS)[number];

const L = {
  title: 120,
  summary: 2000,
  next: 500,
  artifacts: 20,
  path: 1000,
  what: 200,
  question: 500,
  context: 4000,
  optionsMin: 2,
  optionsMax: 6,
  optionLabel: 80,
  optionDescription: 300,
  answer: 4000,
  label: 120,
  cwd: 4096,
  sessionId: 200,
  toolUseId: 200,
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

/** 4.1 (PHASE4.md 3.3): the first line of an answer the controller gave, as the asking session receives it. */
export const CONTROLLER_ANSWER_LINE = "Answer from the Bridge's controller (Joe's agent), not typed by Joe:";

export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

// ---- validation (limits of 8.2 and 8.3, re-checked: over-long is refused, never cut) ----

export interface Identity {
  session_id: string | null;
  label: string;
  cwd: string;
  tool_use_id: string | null;
}

export interface ReportBody extends Identity {
  kind: Kind;
  title: string;
  summary: string;
  artifacts: Array<{ path: string; what: string }>;
  next: string | null;
}

export interface Option {
  label: string;
  description: string;
}

export interface AskBody extends Identity {
  id: string;
  question: string;
  context: string;
  options: Option[] | null;
}

function parse(raw: string): Obj | null {
  try {
    const o: unknown = JSON.parse(raw);
    return isObj(o) ? o : null;
  } catch {
    return null;
  }
}

function identity(o: Obj): Identity | null {
  if (o.v !== 1) return null;
  if (!(o.session_id === null || str(o.session_id, L.sessionId, 1))) return null;
  if (!str(o.label, L.label) || !str(o.cwd, L.cwd)) return null;
  if (!(o.tool_use_id === null || str(o.tool_use_id, L.toolUseId, 1))) return null;
  return { session_id: o.session_id as string | null, label: o.label, cwd: o.cwd, tool_use_id: o.tool_use_id as string | null };
}

/** `POST /hooks/report` body. Unknown top-level keys are ignored; `artifacts` and `next` may be absent. */
export function parseReport(raw: string): ReportBody | null {
  const o = parse(raw);
  if (!o) return null;
  const id = identity(o);
  if (!id) return null;
  if (typeof o.kind !== 'string' || !(KINDS as readonly string[]).includes(o.kind)) return null;
  if (!str(o.title, L.title, 1) || !str(o.summary, L.summary)) return null;
  const next = o.next ?? null;
  if (next !== null && !str(next, L.next)) return null;
  const arts = o.artifacts ?? [];
  if (!Array.isArray(arts) || arts.length > L.artifacts) return null;
  const artifacts: Array<{ path: string; what: string }> = [];
  for (const a of arts) {
    if (!isObj(a) || Object.keys(a).length !== 2 || !str(a.path, L.path, 1) || !str(a.what, L.what)) return null;
    artifacts.push({ path: a.path, what: a.what });
  }
  return { ...id, kind: o.kind as Kind, title: o.title, summary: o.summary, artifacts, next: next as string | null };
}

/** `POST /hooks/ask` body. `options` absent or null means none. */
export function parseAsk(raw: string): AskBody | null {
  const o = parse(raw);
  if (!o) return null;
  const id = identity(o);
  if (!id || !isUuid(o.id)) return null;
  if (!str(o.question, L.question, 1) || !str(o.context, L.context)) return null;
  let options: Option[] | null = null;
  if (o.options !== undefined && o.options !== null) {
    if (!Array.isArray(o.options) || o.options.length < L.optionsMin || o.options.length > L.optionsMax) return null;
    options = [];
    for (const x of o.options) {
      if (!isObj(x) || !str(x.label, L.optionLabel, 1)) return null;
      const d = x.description ?? '';
      if (!str(d, L.optionDescription)) return null;
      for (const k of Object.keys(x)) if (k !== 'label' && k !== 'description') return null;
      options.push({ label: x.label, description: d });
    }
  }
  return { ...id, id: o.id.toLowerCase(), question: o.question, context: o.context, options };
}

export interface Answer {
  option: number | null;
  text: string | null;
}

/**
 * `POST /api/asks/<id>/answer` body: `{"option","text"}`, absent keys null, unknown keys refused.
 * An empty `text` counts as none. At least one of the two.
 */
export function parseAnswer(raw: string, allowEmpty = false): Answer | null {
  const o = parse(raw);
  if (!o) return null;
  for (const k of Object.keys(o)) if (k !== 'option' && k !== 'text') return null;
  const option = o.option ?? null;
  if (option !== null && !(typeof option === 'number' && Number.isInteger(option) && option >= 0)) return null;
  let text = o.text ?? null;
  if (text !== null && !str(text, L.answer)) return null;
  if (text === '') text = null;
  if (option === null && text === null && !allowEmpty) return null;
  return { option: option as number | null, text: text as string | null };
}

// ---- what persons see ------------------------------------------------------------------

export interface AskField {
  id: string;
  question: string;
  context: string;
  options: Option[] | null;
  agent: { id: string; type: string | null } | null;
  since: string;
}

export interface ReportField {
  id: string;
  kind: Kind;
  title: string;
  at: string;
  unread: boolean;
}

export interface ReportItem {
  id: string;
  host: string;
  session_id: string | null;
  label: string;
  cwd: string;
  agent: { id: string; type: string | null } | null;
  kind: Kind;
  title: string;
  summary: string;
  artifacts: Array<{ path: string; what: string }>;
  next: string | null;
  at: string;
  unread: boolean;
}

function agentOf(r: { agent_id: string | null; agent_type: string | null }): AskField['agent'] {
  return r.agent_id ? { id: r.agent_id, type: r.agent_type } : null;
}

export function reportItem(r: ReportRow): ReportItem {
  let artifacts: ReportItem['artifacts'] = [];
  try {
    artifacts = JSON.parse(r.artifacts);
  } catch {
    /* stored by us */
  }
  return {
    id: r.id,
    host: r.host,
    session_id: r.session_id,
    label: r.label,
    cwd: r.cwd,
    agent: agentOf(r),
    kind: r.kind,
    title: r.title,
    summary: r.summary,
    artifacts,
    next: r.next,
    at: r.created_at,
    unread: r.read_at === null,
  };
}

function askField(a: AskRow): AskField {
  let options: Option[] | null = null;
  if (a.options) {
    try {
      options = JSON.parse(a.options);
    } catch {
      options = null;
    }
  }
  return { id: a.id, question: a.question, context: a.context, options, agent: agentOf(a), since: a.created_at };
}

// ---- the store --------------------------------------------------------------------------

interface Live {
  row: AskRow;
  holder: http.ServerResponse | null;
  holdTimer: NodeJS.Timeout | null;
  goneTimer: NodeJS.Timeout | null;
}

export interface ToolDeps {
  store: Store;
  log: (line: string) => void;
  now: () => number;
  /** What a person's `state` shows changed. */
  changed: () => void;
  /** A report arrived: the SSE `report` event (persons only). */
  reported: (ev: { id: string; session_id: string | null; host: string; kind: Kind; title: string; at: string }) => void;
  /** A person dismissed a report: the SSE `report_gone` event (persons only), so other open pages drop it. */
  reportGone: (id: string) => void;
  timings?: Partial<ToolTimings>;
}

function skey(host: string, sessionId: string): string {
  return host + '\u0000' + sessionId;
}

export class AgentTools {
  private readonly t: ToolTimings;
  /** Pending questions, by id (loaded from the database at start). */
  private readonly pending = new Map<string, Live>();
  /**
   * Answered questions not yet handed to their server: if no poll comes for goneMs they end as
   * `gone: server_gone`, the answer kept and marked undelivered (loaded at start with a fresh grace).
   */
  private readonly awaiting = new Map<string, NodeJS.Timeout>();
  /** Latest report per (host, session). */
  private readonly latest = new Map<string, ReportRow>();
  /** Unread, uncleared blocked reports: report id -> session key. */
  private readonly blocked = new Map<string, string>();
  /** PreToolUse events seen: tool_use_id -> who. */
  private readonly pre = new Map<string, { host: string; session: string; agentId: string | null; agentType: string | null; at: number }>();
  /** Reports and questions still waiting for their PreToolUse event. */
  private readonly unjoined = new Map<string, { kind: 'ask' | 'report'; id: string; host: string; session: string | null; at: number }>();
  private closed = false;

  constructor(private readonly d: ToolDeps) {
    this.t = { ...DEFAULT_TOOL_TIMINGS, ...(d.timings ?? {}) };
    this.reload();
    // A question pending when the hub stopped gets a fresh grace from now; so does an undelivered answer.
    for (const l of this.pending.values()) this.armGone(l);
    for (const row of this.d.store.undeliveredAsks()) this.await(row.id);
  }

  /** Starts (or restarts) the clock of an answer waiting for its server. */
  private await(id: string): void {
    const old = this.awaiting.get(id);
    if (old) clearTimeout(old);
    if (this.closed) return;
    const timer = setTimeout(() => {
      this.awaiting.delete(id);
      if (this.d.store.goneUndelivered(id, 'server_gone', this.iso())) {
        this.d.log(`ask: ${id.slice(0, 8)} gone (server_gone) with its answer undelivered`);
        this.d.changed();
      }
    }, this.t.goneMs);
    this.awaiting.set(id, timer);
  }

  private delivered(id: string): void {
    const t = this.awaiting.get(id);
    if (t) clearTimeout(t);
    this.awaiting.delete(id);
  }

  /** (Re)reads what is kept in memory from the database (at start, and after pruning). */
  reload(): void {
    const keep = new Set<string>();
    for (const row of this.d.store.pendingAsks()) {
      keep.add(row.id);
      const l = this.pending.get(row.id);
      if (l) l.row = row;
      else this.pending.set(row.id, { row, holder: null, holdTimer: null, goneTimer: null });
    }
    for (const [id, l] of this.pending) {
      if (keep.has(id)) continue;
      this.clearTimers(l);
      if (l.holder) this.answer(l.holder, { state: 'gone', reason: 'expired' });
      this.pending.delete(id);
    }
    const st = this.d.store.reportState();
    this.latest.clear();
    for (const r of st.latest) this.latest.set(skey(r.host, r.session_id!), r);
    this.blocked.clear();
    for (const r of st.blocked) this.blocked.set(r.id, skey(r.host, r.session_id!));
  }

  private iso(): string {
    return new Date(this.d.now()).toISOString();
  }

  stats(): { pending: number; held: number } {
    let held = 0;
    for (const l of this.pending.values()) if (l.holder) held++;
    return { pending: this.pending.size, held };
  }

  // ---- for sessions ----

  /** Anything that changes what sessions show. */
  get anyFields(): boolean {
    return this.pending.size > 0 || this.latest.size > 0;
  }

  get anyNeeds(): boolean {
    return this.pending.size > 0 || this.blocked.size > 0;
  }

  /** "Needing you": a pending question, or an unread blocked report not yet followed by a new prompt. */
  needsYou(sessionId: string, host: string): boolean {
    return this.needKind(sessionId, host) !== null;
  }

  /** Why the session needs you, without any text: a pending question first, else an unread blocked report. */
  needKind(sessionId: string, host: string): 'question' | 'blocked' | null {
    const k = skey(host.toLowerCase(), sessionId);
    for (const l of this.pending.values()) if (l.row.session_id === sessionId && l.row.host === host.toLowerCase()) return 'question';
    for (const v of this.blocked.values()) if (v === k) return 'blocked';
    return null;
  }

  /** For a signed-in person only. A question or report shows only on a session of the host that made it. */
  fieldsFor(sessionId: string, host: string): { ask?: AskField; report?: ReportField } {
    const h = host.toLowerCase();
    const out: { ask?: AskField; report?: ReportField } = {};
    let first: AskRow | null = null;
    for (const l of this.pending.values()) {
      if (l.row.session_id !== sessionId || l.row.host !== h) continue;
      if (!first || l.row.created_at < first.created_at) first = l.row;
    }
    if (first) out.ask = askField(first);
    const r = this.latest.get(skey(h, sessionId));
    if (r) out.report = { id: r.id, kind: r.kind, title: r.title, at: r.created_at, unread: r.read_at === null };
    return out;
  }

  /**
   * Pending questions not shown on any session: no session id, or no session of their host with that
   * id (yet). `has(host, sessionId)` says whether the hub shows such a session.
   */
  orphans(has: (host: string, sessionId: string) => boolean): number {
    let n = 0;
    for (const l of this.pending.values()) if (l.row.session_id === null || !has(l.row.host, l.row.session_id)) n++;
    return n;
  }

  /** `GET /api/asks` `undelivered`: answers whose question went away before its server took them. */
  lostList(limit = 50): Array<{ id: string; host: string; session_id: string | null; label: string; question: string; answer: { text: string | null; option: number | null }; answered_by: string; answered_at: string; reason: string; by?: 'controller' }> {
    return this.d.store.lostAnswers(limit).map((a) => ({
      id: a.id,
      host: a.host,
      session_id: a.session_id,
      label: a.label,
      question: a.question,
      answer: { text: a.answer_text, option: a.answer_option },
      answered_by: a.answered_by ?? '',
      answered_at: a.answered_at ?? '',
      reason: a.reason ?? '',
      ...(a.answered_actor === 'controller' ? { by: 'controller' as const } : {}),
    }));
  }

  /** 4.1: questions answered in the last 24 hours, newest first; `by: "controller"` on the controller's. */
  answeredList(limit = 50): Array<{ id: string; host: string; session_id: string | null; label: string; question: string; answer: { text: string | null; option: number | null }; answered_by: string; answered_at: string; by?: 'controller' }> {
    return this.d.store.answeredAsks(new Date(this.d.now() - 24 * 3600_000).toISOString(), limit).map((a) => ({
      id: a.id,
      host: a.host,
      session_id: a.session_id,
      label: a.label,
      question: a.question,
      answer: { text: a.answer_text, option: a.answer_option },
      answered_by: a.answered_by ?? '',
      answered_at: a.answered_at ?? '',
      ...(a.answered_actor === 'controller' ? { by: 'controller' as const } : {}),
    }));
  }

  /** 4.1: one question as stored (any state), or null. */
  getAsk(id: string): AskRow | null {
    return isUuid(id) ? this.d.store.getAsk(id.toLowerCase()) : null;
  }

  /** 4.1: the options of a question (parsed), or null. */
  static optionsOf(a: AskRow): Option[] | null {
    return askField(a).options;
  }

  /** `GET /api/asks`: every pending question, oldest first (including ones with no session). */
  pendingList(): Array<AskField & { host: string; session_id: string | null; label: string; cwd: string }> {
    return [...this.pending.values()]
      .map((l) => l.row)
      .sort((a, b) => (a.created_at < b.created_at ? -1 : 1))
      .map((a) => ({ ...askField(a), host: a.host, session_id: a.session_id, label: a.label, cwd: a.cwd }));
  }

  // ---- attribution (section 9: "Identity") ----

  private prunejoins(): void {
    const t = Date.now();
    for (const [k, v] of this.pre) if (t - v.at > 10 * 60_000) this.pre.delete(k);
    for (const [k, v] of this.unjoined) if (t - v.at > this.t.joinMs) this.unjoined.delete(k);
    while (this.pre.size > 5000) this.pre.delete(this.pre.keys().next().value as string);
    while (this.unjoined.size > 5000) this.unjoined.delete(this.unjoined.keys().next().value as string);
  }

  /** The agent for a tool_use_id if its PreToolUse has arrived; otherwise remembers it for a late join. */
  private attribute(kind: 'ask' | 'report', id: string, host: string, b: Identity): { agent_id: string | null; agent_type: string | null } {
    this.prunejoins();
    if (!b.tool_use_id) return { agent_id: null, agent_type: null };
    const p = this.pre.get(b.tool_use_id);
    if (p) {
      if (p.host === host && p.session === b.session_id && p.agentId) return { agent_id: p.agentId, agent_type: p.agentType };
      return { agent_id: null, agent_type: null };
    }
    this.unjoined.set(b.tool_use_id, { kind, id, host, session: b.session_id, at: Date.now() });
    return { agent_id: null, agent_type: null };
  }

  // ---- events from the reporting hook ----

  onEvent(host: string, sessionId: string, event: string, ev: Record<string, unknown>): void {
    const h = host.toLowerCase();
    if (event === 'PreToolUse' && typeof ev.tool_use_id === 'string' && ev.tool_use_id.length <= L.toolUseId) {
      const agentId = typeof ev.agent_id === 'string' && ev.agent_id ? ev.agent_id.slice(0, 100) : null;
      const agentType = agentId && typeof ev.agent_type === 'string' ? ev.agent_type.slice(0, 100) : null;
      this.prunejoins();
      this.pre.set(ev.tool_use_id, { host: h, session: sessionId, agentId, agentType, at: Date.now() });
      const u = this.unjoined.get(ev.tool_use_id);
      if (u) {
        this.unjoined.delete(ev.tool_use_id);
        if (agentId && u.host === h && u.session === sessionId) this.lateJoin(u.kind, u.id, agentId, agentType);
      }
      return;
    }
    if (event === 'SessionEnd') {
      for (const l of [...this.pending.values()]) if (l.row.host === h && l.row.session_id === sessionId) this.end(l, 'session_ended');
      return;
    }
    if (event === 'UserPromptSubmit') {
      // The session moved on: its blocked reports stop keeping it in "needing you" (they stay unread).
      const k = skey(h, sessionId);
      let changed = false;
      for (const [id, v] of this.blocked) {
        if (v === k) {
          this.blocked.delete(id);
          changed = true;
        }
      }
      if (changed) {
        this.d.store.clearBlocked(h, sessionId);
        this.d.changed();
      }
    }
  }

  private lateJoin(kind: 'ask' | 'report', id: string, agentId: string, agentType: string | null): void {
    if (kind === 'ask') {
      this.d.store.setAskAgent(id, agentId, agentType);
      const l = this.pending.get(id);
      if (l) {
        l.row.agent_id = agentId;
        l.row.agent_type = agentType;
      }
    } else {
      this.d.store.setReportAgent(id, agentId, agentType);
      for (const r of this.latest.values()) {
        if (r.id === id) {
          r.agent_id = agentId;
          r.agent_type = agentType;
        }
      }
    }
    this.d.changed();
  }

  // ---- reports ----

  /** `POST /hooks/report`. */
  report(host: string, b: ReportBody): { status: number; body: unknown } {
    const now = this.d.now();
    if (this.d.store.countReportsSince(host, b.session_id, new Date(now - 3_600_000).toISOString()) >= REPORTS_PER_HOUR) {
      this.d.log(`report: ${logSafe(host)} rate limited (session ${logSafe((b.session_id ?? 'none').slice(0, 8))})`);
      return { status: 429, body: { error: 'rate_limited' } };
    }
    const id = crypto.randomUUID();
    const agent = this.attribute('report', id, host, b);
    const at = new Date(now).toISOString();
    const row = {
      id,
      host,
      session_id: b.session_id,
      label: b.label,
      cwd: b.cwd,
      tool_use_id: b.tool_use_id,
      ...agent,
      kind: b.kind,
      title: b.title,
      summary: b.summary,
      artifacts: JSON.stringify(b.artifacts),
      next: b.next,
      created_at: at,
    };
    this.d.store.addReport(row);
    if (b.session_id) {
      const full = this.d.store.getReport(id)!;
      this.latest.set(skey(host, b.session_id), full);
      if (b.kind === 'blocked') this.blocked.set(id, skey(host, b.session_id));
    }
    this.d.log(`report: ${logSafe(host)} ${id.slice(0, 8)} ${b.kind} session ${logSafe((b.session_id ?? 'none').slice(0, 8))}${agent.agent_id ? ` agent ${logSafe(agent.agent_id)}` : ''}`);
    this.d.reported({ id, session_id: b.session_id, host, kind: b.kind, title: b.title, at });
    this.d.changed();
    return { status: 200, body: { ok: true, id } };
  }

  /** `POST /api/reports/<id>/read`. */
  read(id: string, username: string): { status: number; body: unknown } {
    const r = this.d.store.getReport(id);
    if (!r) return { status: 404, body: { error: 'not_found' } };
    const changed = this.d.store.readReport(id, this.iso(), username);
    if (changed) this.afterRead();
    return { status: 200, body: { ok: true, changed } };
  }

  readAll(username: string): { status: number; body: unknown } {
    const count = this.d.store.readAllReports(this.iso(), username);
    if (count > 0) this.afterRead();
    return { status: 200, body: { ok: true, count } };
  }

  /**
   * `POST /api/reports/<id>/dismiss`: the report is deleted, for everyone and for good. Its session
   * falls back to its previous report, and a blocked one stops keeping the session in "needing you".
   * A second dismiss of the same id is a 404.
   */
  dismiss(id: string, username: string): { status: number; body: unknown } {
    const r = this.d.store.getReport(id);
    if (!r || !this.d.store.deleteReport(id)) return { status: 404, body: { error: 'not_found' } };
    this.d.log(`report dismissed: ${logSafe(r.host)} ${id.slice(0, 8)} ${r.kind} by ${logSafe(username)}`);
    this.d.reportGone(id);
    this.afterRead();
    return { status: 200, body: { ok: true } };
  }

  private afterRead(): void {
    const st = this.d.store.reportState();
    this.latest.clear();
    for (const r of st.latest) this.latest.set(skey(r.host, r.session_id!), r);
    this.blocked.clear();
    for (const r of st.blocked) this.blocked.set(r.id, skey(r.host, r.session_id!));
    this.d.changed();
  }

  // ---- questions: the MCP server's side ----

  private answer(res: http.ServerResponse, body: unknown): void {
    if (res.headersSent || res.destroyed) return;
    const data = Buffer.from(JSON.stringify(body));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(data.length), 'Cache-Control': 'no-store' });
    res.end(data);
  }

  /** The state of an ask as the server sees it. Handing over an answer marks it delivered. */
  private stateOf(row: AskRow, withId: boolean): unknown {
    const id = withId ? { id: row.id } : {};
    if (row.state === 'gone') return { state: 'gone', ...id, reason: row.reason };
    if (row.state === 'answered') {
      if (!row.delivered) {
        this.delivered(row.id);
        this.d.store.markAskDelivered(row.id, this.iso());
        this.d.log(`ask: ${logSafe(row.host)} ${row.id.slice(0, 8)} answer delivered`);
      }
      // 4.1: an answer from the controller says so to the asking agent; the stored text stays its own.
      // `by` lets a tool server word the result itself (and drop the line); older ones just show the text.
      const ctl = row.answered_actor === 'controller';
      // 4.1b: the attachments line ends the text the asking session receives (the stored answer keeps his own).
      const own = row.answer_line ? joinLine(row.answer_text ?? '', row.answer_line) : row.answer_text;
      const text = ctl ? `${CONTROLLER_ANSWER_LINE}\n${own ?? ''}` : own;
      return { state: 'answered', ...id, answer: { text, option: row.answer_option, by: ctl ? 'controller' : 'joe' } };
    }
    return { state: 'pending', ...id };
  }

  /** `POST /hooks/ask`. Answered at once. The same id again from the same host: its current state. */
  ask(host: string, b: AskBody, res: http.ServerResponse, notFound: () => void): void {
    const prev = this.d.store.getAsk(b.id);
    if (prev) {
      if (prev.host !== host) return notFound();
      const l = this.pending.get(prev.id);
      if (l && !l.holder) {
        // Re-registered (e.g. after a hub restart): the no-poll clock starts again.
        if (l.goneTimer) clearTimeout(l.goneTimer);
        l.goneTimer = null;
        this.armGone(l);
      }
      return this.answer(res, this.stateOf(prev, true));
    }
    const agent = this.attribute('ask', b.id, host, b);
    const row: AskRow = {
      id: b.id,
      host,
      session_id: b.session_id,
      label: b.label,
      cwd: b.cwd,
      tool_use_id: b.tool_use_id,
      ...agent,
      question: b.question,
      context: b.context,
      options: b.options ? JSON.stringify(b.options) : null,
      state: 'pending',
      reason: null,
      created_at: this.iso(),
      ended_at: null,
      answer_text: null,
      answer_option: null,
      answered_by: null,
      answered_at: null,
      delivered: 0,
      delivered_at: null,
    };
    this.d.store.addAsk(row);
    const l: Live = { row, holder: null, holdTimer: null, goneTimer: null };
    this.pending.set(row.id, l);
    this.armGone(l);
    this.d.log(`ask: ${logSafe(host)} ${row.id.slice(0, 8)} asked session ${logSafe((b.session_id ?? 'none').slice(0, 8))}${agent.agent_id ? ` agent ${logSafe(agent.agent_id)}` : ''}`);
    this.d.changed();
    this.answer(res, { state: 'pending', id: row.id });
  }

  /** `GET /hooks/ask/<id>`: held up to holdMs while pending. Unknown or another host's: 404 (the same either way). */
  poll(host: string, id: string, res: http.ServerResponse, notFound: () => void): void {
    const row = isUuid(id) ? this.d.store.getAsk(id.toLowerCase()) : null;
    if (!row || row.host !== host) return notFound();
    const l = this.pending.get(row.id);
    if (row.state !== 'pending' || !l || this.closed) return this.answer(res, this.stateOf(row, false));
    if (l.holder) this.release(l);
    if (l.goneTimer) clearTimeout(l.goneTimer);
    l.goneTimer = null;
    l.holder = res;
    l.holdTimer = setTimeout(() => this.release(l), this.t.holdMs);
    res.on('close', () => {
      // A disconnect is not "gone": the server reconnects. Only no poll for goneMs is.
      if (l.holder !== res) return;
      l.holder = null;
      if (l.holdTimer) clearTimeout(l.holdTimer);
      l.holdTimer = null;
      this.armGone(l);
    });
  }

  /** `POST /hooks/ask/<id>/gone`: the server stopped waiting (cancelled, or its session closed). */
  gone(host: string, id: string, res: http.ServerResponse, notFound: () => void): void {
    const row = isUuid(id) ? this.d.store.getAsk(id.toLowerCase()) : null;
    if (!row || row.host !== host) return notFound();
    const l = this.pending.get(row.id);
    if (l) this.end(l, 'cancelled');
    const now = this.d.store.getAsk(row.id)!;
    this.answer(res, now.state === 'answered' ? { state: 'answered', id: now.id } : { state: 'gone', id: now.id, reason: now.reason });
  }

  private release(l: Live): void {
    const res = l.holder;
    if (l.holdTimer) clearTimeout(l.holdTimer);
    l.holdTimer = null;
    l.holder = null;
    if (res) this.answer(res, { state: 'pending' });
    this.armGone(l);
  }

  private armGone(l: Live): void {
    if (l.holder || l.goneTimer || this.closed || !this.pending.has(l.row.id)) return;
    l.goneTimer = setTimeout(() => {
      l.goneTimer = null;
      if (!l.holder && this.pending.get(l.row.id) === l) this.end(l, 'server_gone');
    }, this.t.goneMs);
  }

  private clearTimers(l: Live): void {
    if (l.holdTimer) clearTimeout(l.holdTimer);
    if (l.goneTimer) clearTimeout(l.goneTimer);
    l.holdTimer = l.goneTimer = null;
  }

  private end(l: Live, reason: string): void {
    if (this.pending.get(l.row.id) !== l) return;
    this.pending.delete(l.row.id);
    this.clearTimers(l);
    this.d.store.endAsk(l.row.id, reason, this.iso());
    const res = l.holder;
    l.holder = null;
    if (res) this.answer(res, { state: 'gone', reason });
    this.d.log(`ask: ${logSafe(l.row.host)} ${l.row.id.slice(0, 8)} gone (${reason})`);
    this.d.changed();
  }

  // ---- questions: the person's side ----

  /** `POST /api/asks/<id>/answer`, body already read. One answer per question. */
  answerAsk(id: string, raw: string, username: string, actor: 'controller' | null = null, line: string | null = null): { status: number; body: unknown } {
    // 4.1b: with attachments the answer may be empty (the line alone is sent); the line counts against the limit.
    const a = parseAnswer(raw, line !== null);
    if (!a) return { status: 400, body: { error: 'bad_answer' } };
    if (line !== null && joinLine(a.text ?? '', line).length > L.answer) return { status: 400, body: { error: 'bad_answer', reason: 'too long with the attachments line' } };
    const row = isUuid(id) ? this.d.store.getAsk(id.toLowerCase()) : null;
    if (!row) return { status: 404, body: { error: 'not_found' } };
    if (row.state === 'gone') return { status: 410, body: { error: 'gone', reason: row.reason } };
    if (row.state === 'answered') return { status: 409, body: { error: 'already_answered' } };
    const options: Option[] | null = row.options ? JSON.parse(row.options) : null;
    if (a.option !== null && (!options || a.option >= options.length)) return { status: 400, body: { error: 'bad_answer', reason: 'option is not one of the question\'s options' } };
    if (!this.d.store.answerAsk(row.id, a.text, a.option, username, this.iso(), actor, line)) return { status: 409, body: { error: 'already_answered' } };
    this.d.log(`ask: ${logSafe(username)}${actor ? ' (controller)' : ''} answered ${logSafe(row.host)} ${row.id.slice(0, 8)}${a.option !== null ? ` (option ${a.option})` : ''}`);
    const l = this.pending.get(row.id);
    this.pending.delete(row.id);
    let state: 'delivered' | 'waiting' = 'waiting';
    if (l) {
      this.clearTimers(l);
      const res = l.holder;
      l.holder = null;
      if (res && !res.destroyed) {
        this.answer(res, this.stateOf(this.d.store.getAsk(row.id)!, false));
        state = 'delivered';
      }
    }
    if (state === 'waiting') this.await(row.id);
    this.d.changed();
    return { status: 200, body: { ok: true, state } };
  }

  /** Hub shutdown: held polls are told "pending" (the question survives the restart); nothing ends. */
  close(): void {
    this.closed = true;
    for (const t of this.awaiting.values()) clearTimeout(t);
    this.awaiting.clear();
    for (const l of this.pending.values()) {
      const res = l.holder;
      l.holder = null;
      this.clearTimers(l);
      if (res) this.answer(res, { state: 'pending' });
    }
  }
}
