// Increment 3.1 (docs/PHASE3.md section 3): text review. A host's tool server
// submits files for Joe to judge and long-polls for his verdict; Joe reads,
// comments, edits drafts and sends a verdict from the screen.
//
// Safety rules kept here (PHASE3.md "Safety rules for 3.1"):
// - A review id is visible only to the host token that submitted it; another
//   host gets the same 404 as for an unknown id.
// - Host tokens never see review text: sessions carry `review` for a person
//   only, and a host-token reader gets only the needing-you count.
// - No text, title or path ever reaches a log line: ids, sizes and outcomes.
// - Unlike a question, silence, the server's input closing and SessionEnd do
//   not end a review; only the server's cancel (`/gone`) or Joe's dismiss do.
//
// Offsets: a comment's `start` and `end` are UTF-16 code unit offsets into the
// submitted text as a JavaScript string (what the browser has), end exclusive;
// `line` is 1-based, counting `\n` before `start`.
import type * as http from 'node:http';
import * as crypto from 'node:crypto';
import type { Store, ReviewRow, ReviewFileRow, ReviewCommentRow } from './db';

export interface ReviewTimings {
  /** How long `GET /hooks/review/<id>` is held (50 s). */
  holdMs: number;
  /** A review with no poll in flight and none for this long is `waiting: false` (90 s). */
  waitingMs: number;
  /** A review whose PreToolUse event has not arrived yet waits this long for it. */
  joinMs: number;
}

export const DEFAULT_REVIEW_TIMINGS: ReviewTimings = { holdMs: 50_000, waitingMs: 90_000, joinMs: 60_000 };

/** The body limit of `POST /hooks/review` only (PHASE3.md 3.1). */
export const REVIEW_BODY_MAX = 3 * 1024 * 1024;
/** `PUT /api/reviews/<id>/files/<position>`: the draft is at most 1 MB; the body may carry JSON escapes. */
export const REVIEW_EDIT_BODY_MAX = 7 * 1024 * 1024;
export const REVIEW_SMALL_BODY_MAX = 32 * 1024;
export const REVIEWS_PER_HOUR = 20;

const L = {
  files: 10,
  file: 512 * 1024,
  total: 2 * 1024 * 1024,
  edit: 1024 * 1024,
  title: 120,
  ask: 2000,
  label: 80,
  path: 1000,
  comments: 200,
  comment: 2000,
  quote: 200,
  note: 4000,
  undelivered: 20,
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA_RE = /^[0-9a-f]{64}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
export const VERDICTS = ['approved', 'changes', 'rejected'] as const;
export type Verdict = (typeof VERDICTS)[number];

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

function isText(s: string): boolean {
  return !s.includes('\u0000') && !LONE_SURROGATE_RE.test(s);
}

function parse(raw: string): Obj | null {
  try {
    const o: unknown = JSON.parse(raw);
    return isObj(o) ? o : null;
  } catch {
    return null;
  }
}

// ---- the submission (PHASE3.md 2.4 and 3.1), re-checked ----------------------------------

export interface ReviewFileIn {
  path: string;
  label: string | null;
  sha256: string;
  bytes: number;
  eol: 'lf' | 'crlf' | 'mixed';
  text: string;
}

export interface ReviewBody {
  session_id: string | null;
  label: string;
  cwd: string;
  tool_use_id: string | null;
  id: string;
  title: string;
  ask: string;
  revises: string | null;
  files: ReviewFileIn[];
}

/**
 * A file path as the server sends it: relative to the session's folder, forward slashes,
 * no `.`/`..`/empty segment, nothing inside `.git`. Anything leaving the folder is `outside_folder`.
 */
function pathError(p: unknown): 'bad_request' | 'outside_folder' | null {
  if (!str(p, L.path, 1) || CONTROL_RE.test(p)) return 'bad_request';
  if (p.includes('\\') || p.startsWith('/') || /^[A-Za-z]:/.test(p)) return 'outside_folder';
  const segs = p.split('/');
  if (segs.some((s) => s === '..' || s === '.git')) return 'outside_folder';
  if (segs.some((s) => s === '' || s === '.')) return 'bad_request';
  return null;
}

/** `POST /hooks/review`. Unknown top-level keys are ignored; anything else wrong is refused with its code. */
export function parseReview(raw: string): { ok: true; body: ReviewBody } | { ok: false; error: string; path?: string } {
  const bad = (error: string, path?: string) => ({ ok: false as const, error, ...(path !== undefined ? { path } : {}) });
  const o = parse(raw);
  if (!o || o.v !== 1) return bad('bad_request');
  if (!(o.session_id === null || str(o.session_id, 200, 1))) return bad('bad_request');
  if (!str(o.label, 120) || !str(o.cwd, 4096)) return bad('bad_request');
  if (!(o.tool_use_id === null || str(o.tool_use_id, 200, 1))) return bad('bad_request');
  if (typeof o.id !== 'string' || !UUID_RE.test(o.id)) return bad('bad_request');
  if (!str(o.title, L.title, 1) || !str(o.ask, L.ask)) return bad('bad_request');
  const revises = o.revises ?? null;
  if (!(revises === null || str(revises, 64, 1))) return bad('bad_request');
  if (!Array.isArray(o.files) || o.files.length === 0) return bad('bad_request');
  if (o.files.length > L.files) return bad('too_many');
  const files: ReviewFileIn[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const f of o.files) {
    if (!isObj(f)) return bad('bad_request');
    const pe = pathError(f.path);
    if (pe) return bad(pe, typeof f.path === 'string' ? f.path : undefined);
    const path = f.path as string;
    const label = f.label ?? null;
    if (!(label === null || str(label, L.label))) return bad('bad_request', path);
    if (typeof f.sha256 !== 'string' || !SHA_RE.test(f.sha256)) return bad('bad_request', path);
    if (typeof f.bytes !== 'number' || !Number.isInteger(f.bytes) || f.bytes < 0) return bad('bad_request', path);
    if (f.eol !== 'lf' && f.eol !== 'crlf' && f.eol !== 'mixed') return bad('bad_request', path);
    if (typeof f.text !== 'string') return bad('bad_request', path);
    if (!isText(f.text)) return bad('not_text', path);
    const size = Buffer.byteLength(f.text, 'utf8');
    if (f.bytes > L.file || size > L.file) return bad('too_large', path);
    if (seen.has(path)) return bad('duplicate', path);
    seen.add(path);
    total += Math.max(size, f.bytes);
    files.push({ path, label: label as string | null, sha256: f.sha256, bytes: f.bytes, eol: f.eol, text: f.text });
  }
  if (total > L.total) return bad('too_large');
  return {
    ok: true,
    body: {
      session_id: o.session_id as string | null,
      label: o.label,
      cwd: o.cwd,
      tool_use_id: o.tool_use_id as string | null,
      id: o.id.toLowerCase(),
      title: o.title,
      ask: o.ask,
      revises: revises as string | null,
      files,
    },
  };
}

/** Is `i` inside a surrogate pair (between its two halves)? */
function splitsPair(s: string, i: number): boolean {
  if (i <= 0 || i >= s.length) return false;
  const a = s.charCodeAt(i - 1);
  const b = s.charCodeAt(i);
  return a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff;
}

/** The stored quote: at most 200 UTF-16 units, never ending inside a surrogate pair. */
function quoteOf(s: string): string {
  if (s.length <= L.quote) return s;
  let end = L.quote;
  if (splitsPair(s, end)) end--;
  return s.slice(0, end);
}

// ---- what persons see --------------------------------------------------------------------

export interface ProjectLike {
  project_id: string | null;
  project_name: string;
  workspace_id: string | null;
  workspace_name: string | null;
  colour: string | null;
  slot: number | null;
}

function agentOf(r: { agent_id: string | null; agent_type: string | null }): { id: string; type: string | null } | null {
  return r.agent_id ? { id: r.agent_id, type: r.agent_type } : null;
}

function commentOut(c: ReviewCommentRow) {
  return { id: c.id, path: c.path, start: c.start_off, end: c.end_off, line: c.line, quote: c.quote, text: c.text, created_at: c.created_at, updated_at: c.updated_at, by: c.by };
}

// ---- the store ------------------------------------------------------------------------------

interface Live {
  row: ReviewRow;
  files: number;
  holder: http.ServerResponse | null;
  holdTimer: NodeJS.Timeout | null;
  waitTimer: NodeJS.Timeout | null;
  lastPoll: number;
  waiting: boolean;
}

export interface ReviewEvent {
  id: string;
  thread: string;
  version: number;
  session_id: string | null;
  host: string;
  title: string;
  state: string;
  dismissed?: true;
}

export interface ReviewDeps {
  store: Store;
  log: (line: string) => void;
  now: () => number;
  /** What a person's `state` shows changed (sessions, counts). */
  changed: () => void;
  /** SSE `review` event, persons only. */
  event: (ev: ReviewEvent) => void;
  /** Project fields for a review, as sessions get them. */
  project: (r: { host: string; label: string; cwd: string }) => ProjectLike;
  timings?: Partial<ReviewTimings>;
}

export class Reviews {
  private readonly t: ReviewTimings;
  private readonly pending = new Map<string, Live>();
  private readonly pre = new Map<string, { host: string; session: string; agentId: string | null; agentType: string | null; at: number }>();
  private readonly unjoined = new Map<string, { id: string; host: string; session: string | null; at: number }>();
  private closed = false;

  constructor(private readonly d: ReviewDeps) {
    this.t = { ...DEFAULT_REVIEW_TIMINGS, ...(d.timings ?? {}) };
    // Pending reviews survive a restart. Nobody is on the line until a poll arrives.
    for (const row of d.store.pendingReviews()) {
      if (row.waiting) d.store.setReviewWaiting(row.id, false);
      this.pending.set(row.id, { row: { ...row, waiting: 0 }, files: d.store.reviewFiles(row.id).length, holder: null, holdTimer: null, waitTimer: null, lastPoll: 0, waiting: false });
    }
  }

  private iso(): string {
    return new Date(this.d.now()).toISOString();
  }

  stats(): { pending: number; held: number } {
    let held = 0;
    for (const l of this.pending.values()) if (l.holder) held++;
    return { pending: this.pending.size, held };
  }

  private ev(r: ReviewRow, state: string, dismissed = false): void {
    this.d.event({ id: r.id, thread: r.thread, version: r.version, session_id: r.session_id, host: r.host, title: r.title, state, ...(dismissed ? { dismissed: true as const } : {}) });
  }

  // ---- sessions and counts (section 3.4) ----

  get anyPending(): boolean {
    return this.pending.size > 0;
  }

  needsYou(sessionId: string, host: string): boolean {
    const h = host.toLowerCase();
    for (const l of this.pending.values()) if (l.row.session_id === sessionId && l.row.host === h) return true;
    return false;
  }

  /** Pending reviews no session shows (no session id, or no session of their host with that id). */
  orphans(has: (host: string, sessionId: string) => boolean): number {
    let n = 0;
    for (const l of this.pending.values()) if (l.row.session_id === null || !has(l.row.host, l.row.session_id)) n++;
    return n;
  }

  /** For a signed-in person only: the oldest pending review of the session, and how many are pending. */
  fieldsFor(sessionId: string, host: string): { review?: Obj; reviews_pending?: number } {
    const h = host.toLowerCase();
    const mine = [...this.pending.values()].filter((l) => l.row.session_id === sessionId && l.row.host === h);
    if (mine.length === 0) return {};
    const first = mine.reduce((a, b) => (b.row.seq < a.row.seq ? b : a));
    return {
      review: {
        id: first.row.id,
        title: first.row.title,
        version: first.row.version,
        files: first.files,
        agent: agentOf(first.row),
        since: first.row.created_at,
        waiting: first.waiting,
      },
      reviews_pending: mine.length,
    };
  }

  // ---- attribution (as questions) ----

  private prunejoins(): void {
    const t = Date.now();
    for (const [k, v] of this.pre) if (t - v.at > 10 * 60_000) this.pre.delete(k);
    for (const [k, v] of this.unjoined) if (t - v.at > this.t.joinMs) this.unjoined.delete(k);
    while (this.pre.size > 5000) this.pre.delete(this.pre.keys().next().value as string);
    while (this.unjoined.size > 5000) this.unjoined.delete(this.unjoined.keys().next().value as string);
  }

  /** Only PreToolUse matters here: a review is not ended by any hook event (not even SessionEnd). */
  onEvent(host: string, sessionId: string, event: string, ev: Obj): void {
    if (event !== 'PreToolUse' || typeof ev.tool_use_id !== 'string' || ev.tool_use_id.length > 200) return;
    const h = host.toLowerCase();
    const agentId = typeof ev.agent_id === 'string' && ev.agent_id ? ev.agent_id.slice(0, 100) : null;
    const agentType = agentId && typeof ev.agent_type === 'string' ? ev.agent_type.slice(0, 100) : null;
    this.prunejoins();
    this.pre.set(ev.tool_use_id, { host: h, session: sessionId, agentId, agentType, at: Date.now() });
    const u = this.unjoined.get(ev.tool_use_id);
    if (!u) return;
    this.unjoined.delete(ev.tool_use_id);
    if (!agentId || u.host !== h || u.session !== sessionId) return;
    this.d.store.setReviewAgent(u.id, agentId, agentType);
    const l = this.pending.get(u.id);
    if (l) {
      l.row.agent_id = agentId;
      l.row.agent_type = agentType;
    }
    this.d.changed();
  }

  // ---- the host's side (section 3.1) ----

  private answer(res: http.ServerResponse, body: unknown): void {
    if (res.headersSent || res.destroyed) return;
    const data = Buffer.from(JSON.stringify(body));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(data.length), 'Cache-Control': 'no-store' });
    res.end(data);
  }

  /** `POST /hooks/review`. Answered at once. The same id again from the same host: its current state. */
  submit(host: string, b: ReviewBody, res: http.ServerResponse, notFound: () => void, tooMany: () => void): void {
    const prev = this.d.store.getReview(b.id);
    if (prev) {
      if (prev.host !== host) return notFound();
      return this.answer(res, { state: prev.state, id: prev.id, version: prev.version });
    }
    const now = this.d.now();
    if (this.d.store.countReviewsSince(host, b.session_id, new Date(now - 3_600_000).toISOString()) >= REVIEWS_PER_HOUR) {
      this.d.log(`review: ${logSafe(host)} rate limited (session ${logSafe((b.session_id ?? 'none').slice(0, 8))})`);
      return tooMany();
    }
    // `revises` must name a review of the same host; anything else (unknown, malformed, another host's) starts a thread.
    let thread = b.id;
    let version = 1;
    let unknownRevises = false;
    if (b.revises !== null) {
      const r = UUID_RE.test(b.revises) ? this.d.store.getReview(b.revises.toLowerCase()) : null;
      if (r && r.host === host) {
        thread = r.thread;
        version = this.d.store.maxVersion(r.thread) + 1;
      } else unknownRevises = true;
    }
    let agent = { agent_id: null as string | null, agent_type: null as string | null };
    if (b.tool_use_id) {
      this.prunejoins();
      const p = this.pre.get(b.tool_use_id);
      if (p) {
        if (p.host === host && p.session === b.session_id && p.agentId) agent = { agent_id: p.agentId, agent_type: p.agentType };
      } else this.unjoined.set(b.tool_use_id, { id: b.id, host, session: b.session_id, at: Date.now() });
    }
    const row: Omit<ReviewRow, 'seq'> = {
      id: b.id,
      thread,
      version,
      host,
      session_id: b.session_id,
      label: b.label,
      cwd: b.cwd,
      tool_use_id: b.tool_use_id,
      ...agent,
      title: b.title,
      ask: b.ask,
      state: 'pending',
      reason: null,
      waiting: 0,
      verdict: null,
      note: null,
      created_at: new Date(now).toISOString(),
      answered_at: null,
      answered_by: null,
      delivered_at: null,
      dismissed_at: null,
      dismissed_by: null,
    };
    this.d.store.addReview(
      row,
      b.files.map((f, position) => ({ review: b.id, position, path: f.path, label: f.label, sha256: f.sha256, bytes: f.bytes, eol: f.eol, text: f.text })),
    );
    const full = this.d.store.getReview(b.id)!;
    const l: Live = { row: full, files: b.files.length, holder: null, holdTimer: null, waitTimer: null, lastPoll: 0, waiting: false };
    this.pending.set(b.id, l);
    const bytes = b.files.reduce((n, f) => n + Buffer.byteLength(f.text, 'utf8'), 0);
    this.d.log(`review: ${logSafe(host)} ${b.id.slice(0, 8)} v${version} ${b.files.length} files ${bytes} bytes session ${logSafe((b.session_id ?? 'none').slice(0, 8))}`);
    this.ev(full, 'pending');
    this.d.changed();
    this.answer(res, { state: 'pending', id: b.id, version, ...(unknownRevises ? { revises: 'unknown' } : {}) });
  }

  /** The verdict as the server gets it. Handing it over marks it delivered. */
  private answered(row: ReviewRow): unknown {
    if (!row.delivered_at) {
      this.d.store.markReviewDelivered(row.id, this.iso());
      this.d.log(`review delivered: ${logSafe(row.host)} ${row.id.slice(0, 8)}`);
    }
    const files = this.d.store.reviewFiles(row.id);
    const order = new Map(files.map((f) => [f.path, f.position]));
    const comments = this.d.store
      .reviewComments(row.id)
      .sort((a, b) => (order.get(a.path) ?? 0) - (order.get(b.path) ?? 0) || a.start_off - b.start_off)
      .map((c) => ({ path: c.path, line: c.line, quote: c.quote, text: c.text }));
    return {
      state: 'answered',
      title: row.title,
      verdict: row.verdict,
      note: row.note ?? '',
      comments,
      files: files.map((f) => {
        const edited = f.edited_text !== null;
        return { path: f.path, sha256: f.sha256, edited, ...(edited ? { text: f.text, edited_text: f.edited_text } : {}) };
      }),
    };
  }

  /** `GET /hooks/review/<id>` (`?wait=0` answers at once). Unknown or another host's: the same 404. */
  poll(host: string, id: string, wait: boolean, res: http.ServerResponse, notFound: () => void): void {
    const row = UUID_RE.test(id) ? this.d.store.getReview(id.toLowerCase()) : null;
    if (!row || row.host !== host) return notFound();
    if (row.state === 'gone') return this.answer(res, { state: 'gone', reason: row.reason });
    if (row.state === 'answered') return this.answer(res, this.answered(row));
    const l = this.pending.get(row.id);
    if (!l || this.closed) return this.answer(res, { state: 'pending' });
    this.polled(l);
    if (!wait) {
      this.armWaiting(l);
      return this.answer(res, { state: 'pending' });
    }
    if (l.holder) this.release(l);
    l.holder = res;
    l.holdTimer = setTimeout(() => this.release(l), this.t.holdMs);
    res.on('close', () => {
      // A disconnect is not the end: the server polls again (or, if it is gone, the review simply waits).
      if (l.holder !== res) return;
      l.holder = null;
      if (l.holdTimer) clearTimeout(l.holdTimer);
      l.holdTimer = null;
      this.armWaiting(l);
    });
  }

  private polled(l: Live): void {
    l.lastPoll = Date.now();
    if (l.waitTimer) clearTimeout(l.waitTimer);
    l.waitTimer = null;
    if (!l.waiting) {
      l.waiting = true;
      this.d.store.setReviewWaiting(l.row.id, true);
      this.d.changed();
    }
  }

  private release(l: Live): void {
    const res = l.holder;
    if (l.holdTimer) clearTimeout(l.holdTimer);
    l.holdTimer = null;
    l.holder = null;
    if (res) this.answer(res, { state: 'pending' });
    this.armWaiting(l);
  }

  /** `waiting` turns false waitingMs after the last poll, while none is held. */
  private armWaiting(l: Live): void {
    if (l.holder || this.closed || this.pending.get(l.row.id) !== l) return;
    if (l.waitTimer) clearTimeout(l.waitTimer);
    l.waitTimer = setTimeout(() => {
      l.waitTimer = null;
      if (l.holder || this.pending.get(l.row.id) !== l || !l.waiting) return;
      l.waiting = false;
      this.d.store.setReviewWaiting(l.row.id, false);
      this.d.changed();
    }, this.t.waitingMs);
  }

  private clearTimers(l: Live): void {
    if (l.holdTimer) clearTimeout(l.holdTimer);
    if (l.waitTimer) clearTimeout(l.waitTimer);
    l.holdTimer = l.waitTimer = null;
  }

  /** `GET /hooks/review/<id>/file?path=`: Joe's edited text, once the verdict has fixed it. */
  file(host: string, id: string, path: string | null, res: http.ServerResponse, notFound: () => void): Reply | void {
    const row = UUID_RE.test(id) ? this.d.store.getReview(id.toLowerCase()) : null;
    if (!row || row.host !== host) return notFound();
    if (path === null) return { status: 400, body: { error: 'bad_request' } };
    const f = this.d.store.reviewFiles(row.id).find((x) => x.path === path);
    if (!f) return { status: 404, body: { error: 'no_such_file' } };
    // Before the verdict an edit is Joe's unsent draft: not handed to the host.
    if (row.state !== 'answered' || f.edited_text === null) return this.answer(res, { edited: false });
    return this.answer(res, { edited: true, edited_text: f.edited_text });
  }

  /** `POST /hooks/review/<id>/gone`: the server's call was cancelled. */
  gone(host: string, id: string, res: http.ServerResponse, notFound: () => void): void {
    const row = UUID_RE.test(id) ? this.d.store.getReview(id.toLowerCase()) : null;
    if (!row || row.host !== host) return notFound();
    if (row.state === 'pending') this.end(row.id, 'cancelled');
    const now = this.d.store.getReview(row.id)!;
    this.answer(res, now.state === 'gone' ? { state: 'gone', id: now.id, reason: now.reason } : { state: now.state, id: now.id });
  }

  private end(id: string, reason: string): void {
    const l = this.pending.get(id);
    this.d.store.endReview(id, reason);
    this.pending.delete(id);
    if (l) {
      this.clearTimers(l);
      const res = l.holder;
      l.holder = null;
      if (res) this.answer(res, { state: 'gone', reason });
    }
    const row = this.d.store.getReview(id)!;
    this.d.log(`review gone: ${logSafe(row.host)} ${id.slice(0, 8)} ${reason}`);
    this.ev(row, 'gone', reason === 'dismissed');
    this.d.changed();
  }

  /** `GET /hooks/reviews?cwd=&undelivered=1`: this host's reviews of that folder, pending or with an uncollected verdict. */
  folder(host: string, cwd: string): Reply {
    const rows = this.d.store.undeliveredReviews(host, cwd, L.undelivered);
    return { status: 200, body: { items: rows.map((r) => ({ id: r.id, title: r.title, state: r.state })) } };
  }

  // ---- a person's side (section 3.3) ----

  private item(r: ReviewRow, files: ReviewFileRow[], comments: number): Obj {
    const live = this.pending.get(r.id);
    return {
      id: r.id,
      thread: r.thread,
      version: r.version,
      host: r.host,
      session_id: r.session_id,
      label: r.label,
      cwd: r.cwd,
      ...this.d.project(r),
      agent: agentOf(r),
      title: r.title,
      ask: r.ask,
      state: r.state,
      waiting: live ? live.waiting : false,
      verdict: r.verdict,
      files: files.map((f) => ({ position: f.position, path: f.path, label: f.label, bytes: f.bytes, edited: f.edited_text !== null })),
      comments,
      at: r.created_at,
      answered_at: r.answered_at,
    };
  }

  /** `GET /api/reviews?state=pending|all&limit=&before=<id>`: newest first, no text, dismissed ones left out. */
  list(state: string | undefined, limit: number, before: string | undefined): Reply {
    if (state !== undefined && state !== 'pending' && state !== 'all') return { status: 400, body: { error: 'bad_request' } };
    let beforeSeq: number | undefined;
    if (before !== undefined) {
      const r = UUID_RE.test(before) ? this.d.store.getReview(before.toLowerCase()) : null;
      if (!r) return { status: 400, body: { error: 'bad_request' } };
      beforeSeq = r.seq;
    }
    const rows = this.d.store.listReviews({ limit, beforeSeq, pendingOnly: state === 'pending' });
    return { status: 200, body: { items: rows.map((r) => this.item(r, this.d.store.reviewFiles(r.id), this.d.store.countReviewComments(r.id))) } };
  }

  /** `GET /api/reviews/<id>`: everything, with the thread's versions. */
  get(id: string): Reply {
    const r = UUID_RE.test(id) ? this.d.store.getReview(id.toLowerCase()) : null;
    if (!r) return { status: 404, body: { error: 'not_found' } };
    const files = this.d.store.reviewFiles(r.id);
    const comments = this.d.store.reviewComments(r.id);
    const base = this.item(r, files, comments.length);
    return {
      status: 200,
      body: {
        ...base,
        reason: r.reason,
        note: r.note,
        answered_by: r.answered_by,
        delivered: r.delivered_at !== null,
        dismissed: r.dismissed_at !== null,
        files: files.map((f) => ({ position: f.position, path: f.path, label: f.label, bytes: f.bytes, sha256: f.sha256, eol: f.eol, edited: f.edited_text !== null, text: f.text, edited_text: f.edited_text })),
        comments: comments.map(commentOut),
        versions: this.d.store.threadVersions(r.thread).map((v) => ({ id: v.id, version: v.version, state: v.state, verdict: v.verdict, at: v.created_at })),
      },
    };
  }

  /** The review, if Joe may still change it (pending). */
  private editable(id: string): { ok: true; row: ReviewRow } | { ok: false; reply: Reply } {
    const r = UUID_RE.test(id) ? this.d.store.getReview(id.toLowerCase()) : null;
    if (!r) return { ok: false, reply: { status: 404, body: { error: 'not_found' } } };
    if (r.state !== 'pending') return { ok: false, reply: { status: 409, body: { error: 'not_pending', state: r.state } } };
    return { ok: true, row: r };
  }

  /** `PUT /api/reviews/<id>/files/<position>` `{"edited_text"}`: Joe's draft; null or the submitted text clears it. */
  putFile(id: string, position: string, raw: string): Reply {
    const e = this.editable(id);
    if (!e.ok) return e.reply;
    const o = parse(raw);
    if (!o || Object.keys(o).length !== 1 || !('edited_text' in o)) return { status: 400, body: { error: 'bad_request' } };
    const v = o.edited_text;
    if (v !== null && typeof v !== 'string') return { status: 400, body: { error: 'bad_request' } };
    if (!/^[0-9]{1,2}$/.test(position)) return { status: 404, body: { error: 'no_such_file' } };
    const f = this.d.store.reviewFiles(e.row.id).find((x) => x.position === Number(position));
    if (!f) return { status: 404, body: { error: 'no_such_file' } };
    if (typeof v === 'string') {
      if (!isText(v)) return { status: 400, body: { error: 'not_text' } };
      if (Buffer.byteLength(v, 'utf8') > L.edit) return { status: 400, body: { error: 'too_large' } };
    }
    const clear = v === null || v === f.text;
    this.d.store.setEditedText(e.row.id, f.position, clear ? null : (v as string), clear ? null : this.iso());
    return { status: 200, body: { ok: true, edited: !clear } };
  }

  /** `POST /api/reviews/<id>/comments` `{"path","start","end","text"}`: the hub checks the range and computes line and quote. */
  addComment(id: string, raw: string, username: string): Reply {
    const e = this.editable(id);
    if (!e.ok) return e.reply;
    const o = parse(raw);
    if (!o) return { status: 400, body: { error: 'bad_request' } };
    for (const k of Object.keys(o)) if (!['path', 'start', 'end', 'text'].includes(k)) return { status: 400, body: { error: 'bad_request' } };
    if (typeof o.path !== 'string') return { status: 400, body: { error: 'bad_request' } };
    const f = this.d.store.reviewFiles(e.row.id).find((x) => x.path === o.path);
    if (!f) return { status: 400, body: { error: 'no_such_file' } };
    const s = o.start;
    const en = o.end;
    if (typeof s !== 'number' || typeof en !== 'number' || !Number.isInteger(s) || !Number.isInteger(en) || s < 0 || en <= s || en > f.text.length || splitsPair(f.text, s) || splitsPair(f.text, en)) {
      return { status: 400, body: { error: 'bad_range' } };
    }
    if (!str(o.text, L.comment, 1) || !isText(o.text)) return { status: 400, body: { error: 'bad_text' } };
    if (this.d.store.countReviewComments(e.row.id) >= L.comments) return { status: 400, body: { error: 'too_many' } };
    const at = this.iso();
    let line = 1;
    for (let i = 0; i < s; i++) if (f.text.charCodeAt(i) === 10) line++;
    const c: ReviewCommentRow = { id: crypto.randomUUID(), review: e.row.id, path: f.path, start_off: s, end_off: en, line, quote: quoteOf(f.text.slice(s, en)), text: o.text, created_at: at, updated_at: at, by: username };
    this.d.store.addReviewComment(c);
    return { status: 201, body: commentOut(c) };
  }

  /** `PUT /api/reviews/<id>/comments/<cid>` `{"text"}`. */
  editComment(id: string, cid: string, raw: string): Reply {
    const e = this.editable(id);
    if (!e.ok) return e.reply;
    const c = this.d.store.getReviewComment(e.row.id, cid);
    if (!c) return { status: 404, body: { error: 'not_found' } };
    const o = parse(raw);
    if (!o || Object.keys(o).length !== 1 || !str(o.text, L.comment, 1) || !isText(o.text)) return { status: 400, body: { error: 'bad_text' } };
    const at = this.iso();
    this.d.store.updateReviewComment(c.id, o.text, at);
    return { status: 200, body: commentOut({ ...c, text: o.text, updated_at: at }) };
  }

  deleteComment(id: string, cid: string): Reply {
    const e = this.editable(id);
    if (!e.ok) return e.reply;
    const c = this.d.store.getReviewComment(e.row.id, cid);
    if (!c) return { status: 404, body: { error: 'not_found' } };
    this.d.store.deleteReviewComment(c.id);
    return { status: 200, body: { ok: true } };
  }

  /** `POST /api/reviews/<id>/verdict` `{"verdict","note"}`. Fixes verdict, note, comments and edits; wakes the held poll. */
  verdict(id: string, raw: string, username: string): Reply {
    const o = parse(raw);
    if (!o) return { status: 400, body: { error: 'bad_verdict' } };
    for (const k of Object.keys(o)) if (k !== 'verdict' && k !== 'note') return { status: 400, body: { error: 'bad_verdict' } };
    if (typeof o.verdict !== 'string' || !(VERDICTS as readonly string[]).includes(o.verdict)) return { status: 400, body: { error: 'bad_verdict' } };
    const note = o.note ?? '';
    if (!str(note, L.note) || !isText(note)) return { status: 400, body: { error: 'bad_verdict' } };
    const r = UUID_RE.test(id) ? this.d.store.getReview(id.toLowerCase()) : null;
    if (!r) return { status: 404, body: { error: 'not_found' } };
    if (r.state === 'gone') return { status: 410, body: { error: 'gone', reason: r.reason } };
    if (r.state === 'answered') return { status: 409, body: { error: 'already_answered' } };
    if (!this.d.store.answerReview(r.id, o.verdict, note, username, this.iso())) return { status: 409, body: { error: 'already_answered' } };
    const l = this.pending.get(r.id);
    this.pending.delete(r.id);
    const files = this.d.store.reviewFiles(r.id);
    const edited = files.filter((f) => f.edited_text !== null).length;
    this.d.log(`review verdict: ${logSafe(r.host)} ${r.id.slice(0, 8)} ${o.verdict} comments ${this.d.store.countReviewComments(r.id)} edited ${edited} by ${logSafe(username)}`);
    const row = this.d.store.getReview(r.id)!;
    let delivered = false;
    const waiting = l ? l.waiting : false;
    if (l) {
      this.clearTimers(l);
      const res = l.holder;
      l.holder = null;
      if (res && !res.destroyed) {
        this.answer(res, this.answered(row));
        delivered = true;
      }
    }
    this.ev(row, 'answered');
    this.d.changed();
    return { status: 200, body: { ok: true, delivered, waiting } };
  }

  /** `POST /api/reviews/<id>/dismiss`: a pending review goes (`dismissed`, a waiting server is told); any review leaves the lists. */
  dismiss(id: string, username: string): Reply {
    const r = UUID_RE.test(id) ? this.d.store.getReview(id.toLowerCase()) : null;
    if (!r) return { status: 404, body: { error: 'not_found' } };
    this.d.store.dismissReview(r.id, username, this.iso());
    if (r.state === 'pending') this.end(r.id, 'dismissed');
    else {
      this.d.log(`review dismissed: ${logSafe(r.host)} ${r.id.slice(0, 8)} by ${logSafe(username)}`);
      this.ev(r, r.state, true);
      this.d.changed();
    }
    return { status: 200, body: { ok: true } };
  }

  /** Pruning (90 days; never a pending review). */
  prune(nowMs: number): void {
    const n = this.d.store.pruneReviews(nowMs);
    if (n > 0) this.d.log(`review: pruned ${n}`);
  }

  /** Hub shutdown: held polls are told `pending` (the review survives); nothing ends. */
  close(): void {
    this.closed = true;
    for (const l of this.pending.values()) {
      const res = l.holder;
      l.holder = null;
      this.clearTimers(l);
      if (res) this.answer(res, { state: 'pending' });
    }
  }
}
