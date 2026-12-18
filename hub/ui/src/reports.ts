// Phase 2.2: reports and questions from agents (docs/PHASE2.md sections 8 to 10). Pure.
// Everything an agent wrote is untrusted text: shape is checked here, display escapes it.
export type ReportKind = 'done' | 'review' | 'blocked' | 'progress';
export const KINDS: ReportKind[] = ['blocked', 'review', 'done', 'progress'];

export const KIND_LABEL: Record<ReportKind, string> = {
  done: 'Done',
  review: 'To review',
  blocked: 'Blocked',
  progress: 'Progress',
};

export interface Artifact {
  path: string;
  what: string;
}

export interface Report {
  id: string;
  session_id: string | null;
  host: string;
  label: string;
  kind: ReportKind;
  title: string;
  summary: string;
  artifacts: Artifact[];
  next: string;
  at: string;
  unread: boolean;
  /** Present only when the whole report has been read from /api/reports (not from SSE). */
  full: boolean;
  // Optional display fields a hub may add.
  project_name: string;
  role: string;
  colour: string | null;
  agent_type: string;
  cwd: string;
}

/** The latest report as a session carries it. */
export interface SessionReport {
  id: string;
  kind: ReportKind;
  title: string;
  at: string;
  unread: boolean;
}

export interface AskOption {
  label: string;
  description: string;
}

export interface Ask {
  id: string;
  question: string;
  context: string;
  options: AskOption[];
  agent: { id: string; type: string } | null;
  since: string;
  // From GET /api/asks (a question may belong to no session the hub knows).
  host: string;
  session_id: string | null;
  label: string;
  cwd: string;
  /** 4.1: who answered it (`controller`), when the hub still shows an answered question. */
  by: string;
  answer: { text: string; option: number | null } | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const idOf = (v: unknown) => (typeof v === 'string' && v ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');

export function isKind(v: unknown): v is ReportKind {
  return v === 'done' || v === 'review' || v === 'blocked' || v === 'progress';
}

export function parseReport(v: unknown, full = true): Report | null {
  if (!isObj(v)) return null;
  const id = idOf(v.id);
  if (!id || !isKind(v.kind)) return null;
  const artifacts = Array.isArray(v.artifacts)
    ? v.artifacts.filter(isObj).filter((a) => typeof a.path === 'string' && a.path).slice(0, 20).map((a) => ({ path: a.path as string, what: str(a.what) }))
    : [];
  const agent = isObj(v.agent) ? str(v.agent.type) || str(v.agent.id) : str(v.agent_type);
  return {
    id,
    session_id: typeof v.session_id === 'string' && v.session_id ? v.session_id : null,
    host: str(v.host),
    label: str(v.label),
    kind: v.kind,
    title: str(v.title),
    summary: str(v.summary),
    artifacts,
    next: str(v.next),
    at: str(v.at),
    unread: v.unread === true || (v.read !== undefined && v.read !== true && v.unread === undefined),
    full,
    project_name: str(v.project_name),
    role: str(v.role),
    colour: typeof v.colour === 'string' ? v.colour : null,
    agent_type: agent,
    cwd: str(v.cwd),
  };
}

/** `GET /api/reports`: `{reports:[…]}` (or `items`), newest first. */
export function parseReports(json: unknown): Report[] {
  const o = isObj(json) ? json : {};
  const list = Array.isArray(o.reports) ? o.reports : Array.isArray(o.items) ? o.items : [];
  return list.map((x) => parseReport(x)).filter((x): x is Report => x !== null);
}

export function parseSessionReport(v: unknown): SessionReport | null {
  if (!isObj(v)) return null;
  const id = idOf(v.id);
  if (!id || !isKind(v.kind)) return null;
  return { id, kind: v.kind, title: str(v.title), at: str(v.at), unread: v.unread === true };
}

export function parseAsk(v: unknown): Ask | null {
  if (!isObj(v)) return null;
  const id = idOf(v.id);
  if (!id || typeof v.question !== 'string') return null;
  const options = Array.isArray(v.options)
    ? v.options.filter(isObj).filter((o) => typeof o.label === 'string' && o.label).slice(0, 6).map((o) => ({ label: o.label as string, description: str(o.description) }))
    : [];
  const agent = isObj(v.agent) && (typeof v.agent.id === 'string' || typeof v.agent.type === 'string') ? { id: str(v.agent.id), type: str(v.agent.type) } : null;
  return {
    id, question: v.question, context: str(v.context), options, agent, since: str(v.since),
    host: str(v.host), session_id: typeof v.session_id === 'string' && v.session_id ? v.session_id : null, label: str(v.label), cwd: str(v.cwd),
    by: str(v.by) || str(v.answered_by),
    answer: isObj(v.answer) ? { text: str(v.answer.text), option: Number.isInteger(v.answer.option) ? (v.answer.option as number) : null } : typeof v.answer === 'string' ? { text: v.answer, option: null } : null,
  };
}

/** 4.1: the answer the controller gave, in words ("Option 2: Keep both", or its text). */
export function answerWords(a: Pick<Ask, 'answer' | 'options'>): string {
  if (!a.answer) return '';
  const o = a.answer.option !== null ? a.options[a.answer.option] : undefined;
  const opt = a.answer.option !== null ? (o ? o.label : `Option ${a.answer.option + 1}`) : '';
  return [opt, a.answer.text].filter(Boolean).join(' · ');
}

/** An answer stored but never picked up, because the asking session went away first. */
export interface Undelivered {
  id: string;
  host: string;
  session_id: string | null;
  label: string;
  question: string;
  answer: { text: string; option: number | null };
  answered_by: string;
  answered_at: string;
  reason: string;
}

export function parseUndelivered(json: unknown): Undelivered[] {
  const o = isObj(json) ? json : {};
  if (!Array.isArray(o.undelivered)) return [];
  const out: Undelivered[] = [];
  for (const v of o.undelivered) {
    if (!isObj(v)) continue;
    const id = idOf(v.id);
    if (!id) continue;
    const a = isObj(v.answer) ? v.answer : {};
    out.push({
      id, host: str(v.host), session_id: typeof v.session_id === 'string' && v.session_id ? v.session_id : null, label: str(v.label),
      question: str(v.question), answer: { text: str(a.text), option: Number.isInteger(a.option) ? (a.option as number) : null },
      answered_by: str(v.answered_by), answered_at: str(v.answered_at), reason: str(v.reason),
    });
  }
  return out;
}

/** The line for an undelivered answer: 'Your answer to "<question, cut>" was not delivered: …'. */
export function undeliveredLine(u: Pick<Undelivered, 'question' | 'reason'> & { answered_by?: string }, max = 70): string {
  const q = u.question.length > max ? u.question.slice(0, max - 1).trimEnd() + '…' : u.question;
  const why =
    u.reason === 'session_ended' ? 'the session ended' : u.reason === 'cancelled' ? 'the agent stopped waiting' : u.reason === 'expired' ? 'it waited too long' : 'the session stopped waiting';
  return `${u.answered_by === 'controller' ? "The controller's answer" : 'Your answer'} to “${q}” was not delivered: ${why}.`;
}

/** `GET /api/asks`: every pending question, `{asks:[…]}` (or `items`). */
export function parseAsks(json: unknown): Ask[] {
  const o = isObj(json) ? json : {};
  const list = Array.isArray(o.asks) ? o.asks : Array.isArray(o.items) ? o.items : [];
  return list.map(parseAsk).filter((x): x is Ask => x !== null);
}

/** Questions that belong to no session the screen knows: shown in their own group. */
export function orphanAsks(asks: Ask[], sessionIds: Set<string>, onCards: Set<string>): Ask[] {
  return asks.filter((a) => !onCards.has(a.id) && (!a.session_id || !sessionIds.has(a.session_id)));
}

/** The last part of a folder path, for a compact label ("" when none). */
export function folderName(cwd: string): string {
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/** A report from the `report` SSE event (title only, no summary yet). */
export function parseReportEvent(v: unknown): Report | null {
  const r = parseReport(v, false);
  return r ? { ...r, unread: true } : null;
}

const time = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
};

/** Merge by id (the fuller copy wins), newest first; ties by id, newest id first. Stable: no re-sorting by unread. */
export function mergeReports(a: Report[], b: Report[]): Report[] {
  const m = new Map<string, Report>();
  for (const r of [...a, ...b]) {
    const old = m.get(r.id);
    // Read anywhere means read; the full copy (from /api/reports) wins over an SSE stub.
    if (!old) m.set(r.id, r);
    else m.set(r.id, { ...(r.full || !old.full ? r : old), unread: old.unread && r.unread });
  }
  return [...m.values()].sort((x, y) => time(y.at) - time(x.at) || (x.id < y.id ? 1 : x.id > y.id ? -1 : 0));
}

export function markRead(list: Report[], id: string | null): Report[] {
  return list.map((r) => (id === null || r.id === id ? (r.unread ? { ...r, unread: false } : r) : r));
}

/**
 * The rows the Reports list shows. `kind` null is every kind. `keep` null is read and unread alike;
 * a set means "unread only": the reports that were unread at some moment since the filter was
 * switched on (see keepUnread), so a row read while the filter is on stays where it is.
 */
export function shownReports(list: Report[], kind: ReportKind | null, keep: ReadonlySet<string> | null): Report[] {
  return list.filter((r) => (kind === null || r.kind === kind) && (keep === null || keep.has(r.id)));
}

/** The list without the dismissed reports (the same array when there are none). */
export function withoutReports(list: Report[], gone: ReadonlySet<string>): Report[] {
  return gone.size === 0 ? list : list.filter((r) => !gone.has(r.id));
}

/** Adds every report that is unread now to `keep` (never removes one), and returns it. */
export function keepUnread(keep: Set<string>, list: Report[]): Set<string> {
  for (const r of list) if (r.unread) keep.add(r.id);
  return keep;
}

export function countByKind(list: Report[]): Record<ReportKind | 'all', { n: number; unread: number }> {
  const out = { all: { n: 0, unread: 0 }, done: { n: 0, unread: 0 }, review: { n: 0, unread: 0 }, blocked: { n: 0, unread: 0 }, progress: { n: 0, unread: 0 } };
  for (const r of list) {
    out.all.n++;
    out[r.kind].n++;
    if (r.unread) {
      out.all.unread++;
      out[r.kind].unread++;
    }
  }
  return out;
}

/** "project · role · host" for a report row, from the hub's fields, else its label. */
export function reportWho(r: Pick<Report, 'project_name' | 'role' | 'label' | 'host'>): { project: string; role: string; host: string } {
  const slash = r.label.indexOf('/');
  const project = r.project_name || (slash > 0 ? r.label.slice(0, slash) : r.label) || 'no session';
  const role = r.role || (slash > 0 ? r.label.slice(slash + 1) : '');
  return { project, role, host: r.host };
}

/** "now", "4 min", "2 h", "3 d" for a row. */
export function ago(iso: string, now: number): string {
  const t = time(iso);
  if (!t) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return 'now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h`;
  return `${Math.floor(h / 24)} d`;
}

/** The query for a page of reports. */
export function reportsQuery(o: { limit: number; before?: string | null; kind?: ReportKind | null; session_id?: string | null }): string {
  const q = new URLSearchParams();
  q.set('limit', String(o.limit));
  if (o.before) q.set('before', o.before);
  if (o.kind) q.set('kind', o.kind);
  if (o.session_id) q.set('session_id', o.session_id);
  return '?' + q.toString();
}

/**
 * Is a session waiting on you beyond its hook status (2.1, 2.2)? A pending request always is.
 * Otherwise the hub's `needs_you` when it sends it (a pending question or an unread blocked
 * report that no new prompt has cleared), else worked out from `ask` and `report`.
 */
export function waitsOnYou(s: { request?: unknown; ask?: unknown; report?: SessionReport | null; needs_you?: boolean; review?: unknown }): boolean {
  // A pending request or review (3.1) waits on you whatever needs_you says.
  if (s.request || s.review) return true;
  if (typeof s.needs_you === 'boolean') return s.needs_you;
  return !!s.ask || blockedUnread(s.report);
}

/** Does a session's latest report keep it in Needs you? An unread `blocked` one does. */
export function blockedUnread(r: SessionReport | null | undefined): boolean {
  return !!r && r.kind === 'blocked' && r.unread;
}

// ---- answering a question -------------------------------------------------------------

export const ANSWER_TEXT_MAX = 4000;

export interface AnswerBody {
  option: number | null;
  text: string | null;
}

/** Body of `POST /api/asks/<id>/answer`; null when there is nothing to send. */
export function answerBody(option: number | null, text: string): AnswerBody | null {
  const t = text.trim() ? text.slice(0, ANSWER_TEXT_MAX) : '';
  if (option === null && !t) return null;
  return { option, text: t ? t : null };
}

/** Ctrl+Enter or Cmd+Enter sends from the text box; plain Enter is a new line. */
export function isSendKey(e: { key: string; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean; isComposing?: boolean }): boolean {
  return e.key === 'Enter' && !e.isComposing && !!(e.ctrlKey || e.metaKey) && !e.altKey;
}

export type AskOutcome = { kind: 'sent' } | { kind: 'final'; text: string } | { kind: 'failed'; text: string } | { kind: 'signin' };

/** Plain words for why a question ended (the hub's gone reasons). */
export function goneWords(reason: string): string {
  switch (reason) {
    case 'session_ended':
      return 'No longer waiting for an answer: the session ended.';
    case 'cancelled':
      return 'No longer waiting for an answer: the agent stopped waiting.';
    default: // server_gone, expired, or anything new
      return 'No longer waiting for an answer.';
  }
}

/*
 * PLACEHOLDER (2.2, shape not settled yet): an answer that was stored but never delivered,
 * because the question went away first. When the hub's shape is known, recognise it here and
 * return { kind: 'final', text: NOT_DELIVERED }.
 */
export const NOT_DELIVERED = 'Your answer was not delivered: the question went away before the agent picked it up.';
export function notDelivered(_status: number, _body: unknown): boolean {
  return false;
}

export function askOutcome(status: number, body: unknown): AskOutcome {
  if (notDelivered(status, body)) return { kind: 'final', text: NOT_DELIVERED };
  // 200 {"ok":true,"state":"delivered"|"waiting"}: "Sent to <host>…" either way.
  if (status === 200) return { kind: 'sent' };
  if (status === 410) return { kind: 'final', text: goneWords(isObj(body) ? str(body.reason) : '') };
  if (status === 409) return { kind: 'final', text: 'Already answered.' };
  if (status === 401) return { kind: 'signin' };
  const err = isObj(body) ? str(body.error) : '';
  if (status === 0) return { kind: 'failed', text: 'Could not reach the hub. Your answer is still here.' };
  if (status === 400) return { kind: 'failed', text: 'The hub could not take that answer (it may be too long). Your answer is still here.' };
  return { kind: 'failed', text: `The hub answered ${status}${err ? ` (${err})` : ''}. Your answer is still here.` };
}

/** Collapse a context longer than this many lines (or the character equivalent). */
export const CONTEXT_LINES = 6;

export function contextLong(text: string): boolean {
  if (text.length > CONTEXT_LINES * 90) return true;
  return text.split('\n').length > CONTEXT_LINES;
}
