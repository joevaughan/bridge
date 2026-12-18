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
//
// Increment 3.2 (PHASE3.md sections 8 to 10): audio files. Safety rules kept here:
// - Audio is stored as files and served only to a signed-in person (app.ts
//   routes it in the person-only section), with a fixed media type, nosniff and
//   an inline disposition with a fixed name; never to a host token.
// - The hub never decodes or runs anything on audio: it stores bytes, checks
//   their length and SHA-256, and serves ranges.
// - A file name in the store is made only from the review id (a UUID checked
//   at submit) and the numeric position, with the format from a fixed list.
//   Nothing from a request path reaches the filesystem.
// - The store is bounded: per file, per review, a cap on the whole store
//   (507 store_full) and audio removed 30 days after a review closed.
// - A review is `uploading` until every needed file has arrived. Until then
//   it is in no list, session, count or event, and no person can open it.
// - Log lines carry ids, positions, sizes, formats, durations and outcomes;
//   never a path, a cue, a note or an edit's text.
import type * as http from 'node:http';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { REVIEW_AUDIO_RETAIN_MS } from './db';
import type { Store, ReviewRow, ReviewFileRow, ReviewCommentRow, ReviewEditRow } from './db';

export interface ReviewTimings {
  /** How long `GET /hooks/review/<id>` is held (50 s). */
  holdMs: number;
  /** A review with no poll in flight and none for this long is `waiting: false` (90 s). */
  waitingMs: number;
  /** A review whose PreToolUse event has not arrived yet waits this long for it. */
  joinMs: number;
  /** 3.2: a review still `uploading` this long after it was posted is dropped whole (30 minutes). */
  uploadMs: number;
  /** 3.2: an upload that receives nothing for this long is abandoned (60 s). */
  uploadIdleMs: number;
}

export const DEFAULT_REVIEW_TIMINGS: ReviewTimings = { holdMs: 50_000, waitingMs: 90_000, joinMs: 60_000, uploadMs: 30 * 60_000, uploadIdleMs: 60_000 };

/** 3.2 (PHASE3.md 10.3): the whole audio store, 20 GiB unless REVIEW_STORE_MAX_GB says otherwise. */
export const DEFAULT_REVIEW_STORE_MAX = 20 * 1024 ** 3;

/** `REVIEW_STORE_MAX_GB` (GiB, a positive number). Unset: the default; anything else invalid: the default and a reason. */
export function storeMaxFromEnv(v: string | undefined): { bytes: number; error?: string } {
  if (v === undefined || v.trim() === '') return { bytes: DEFAULT_REVIEW_STORE_MAX };
  const n = Number(v.trim());
  if (!Number.isFinite(n) || n <= 0) return { bytes: DEFAULT_REVIEW_STORE_MAX, error: 'REVIEW_STORE_MAX_GB is not a positive number; using 20' };
  return { bytes: Math.floor(n * 1024 ** 3) };
}

/** `PUT /api/reviews/<id>/files/<position>/media`: 2,000 peaks a side fit easily. */
export const REVIEW_MEDIA_BODY_MAX = 64 * 1024;

/** The seven audio formats (PHASE3.md 9.1) and the fixed media type each is served with (10.2). */
export const AUDIO_TYPES: Readonly<Record<string, string>> = {
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
};

const STRETCH_KINDS = ['note', 'cut', 'fade_in', 'fade_out'];
const LINE_KINDS = ['line_note', 'rerender'];
const CUE_KINDS = ['line', 'sfx', 'music', 'other'];

const LA = {
  audioFiles: 4,
  audioFile: 256 * 1024 * 1024,
  audioTotal: 512 * 1024 * 1024,
  duration: 6 * 3600,
  cues: 2000,
  cueText: 2000,
  who: 80,
  peaks: 2000,
  edits: 200,
  editText: 2000,
  uploadsPerHost: 2,
};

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
/** A stored audio file's name: `<review id>/<position>.<format>`, nothing else. */
const STORE_NAME_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9]{1,2})\.(wav|ogg|oga|opus|mp3|flac|m4a)$/;
const CUE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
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

export interface TextFileIn {
  kind: 'text';
  path: string;
  label: string | null;
  sha256: string;
  bytes: number;
  eol: 'lf' | 'crlf' | 'mixed';
  text: string;
}

/** A cue of a timeline, as stored and handed out: absent `id`, `who` and `text` are null. */
export interface Cue {
  id: string | null;
  start: number;
  end: number;
  kind: string;
  who: string | null;
  text: string | null;
}

export interface Peaks {
  v: 1;
  n: number;
  min: number[];
  max: number[];
}

export interface AudioFileIn {
  kind: 'audio';
  path: string;
  label: string | null;
  sha256: string;
  bytes: number;
  format: string;
  duration: number | null;
  peaks: Peaks | null;
  timeline: Cue[] | null;
}

export type ReviewFileIn = TextFileIn | AudioFileIn;

function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** `duration`: null, or 0 < d <= 6 hours. */
export function durationOk(v: unknown): v is number | null {
  return v === null || (isNum(v) && v > 0 && v <= LA.duration);
}

/** Peaks exactly as PHASE3.md 9.1: `{"v":1,"n":2000,"min":[2000 ints],"max":[2000 ints]}`, -127..127, min <= max. */
export function checkPeaks(v: unknown): Peaks | null {
  if (!isObj(v)) return null;
  const keys = Object.keys(v).sort().join(',');
  if (keys !== 'max,min,n,v' || v.v !== 1 || v.n !== LA.peaks) return null;
  const { min, max } = v;
  if (!Array.isArray(min) || !Array.isArray(max) || min.length !== LA.peaks || max.length !== LA.peaks) return null;
  for (let i = 0; i < LA.peaks; i++) {
    const a = min[i];
    const b = max[i];
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < -127 || b > 127 || a > b) return null;
  }
  return { v: 1, n: LA.peaks, min: min as number[], max: max as number[] };
}

/**
 * A timeline as PHASE3.md 9.1, re-checked: at most 2,000 cues; `0 <= start < end`; `kind` one of four;
 * `text` at most 2,000 and `who` at most 80 characters; `id` at most 64 of `[A-Za-z0-9._-]`, unique.
 * Unknown keys in a cue are dropped. Returned sorted by `start` (stable).
 */
export function checkTimeline(v: unknown): { ok: true; cues: Cue[] } | { ok: false; why: string } {
  if (!Array.isArray(v)) return { ok: false, why: 'not a list' };
  if (v.length > LA.cues) return { ok: false, why: 'too many cues' };
  const ids = new Set<string>();
  const cues: Cue[] = [];
  for (const c of v) {
    if (!isObj(c)) return { ok: false, why: 'a cue is not an object' };
    if (!isNum(c.start) || !isNum(c.end) || c.start < 0 || c.end <= c.start) return { ok: false, why: 'a cue\'s times' };
    if (typeof c.kind !== 'string' || !CUE_KINDS.includes(c.kind)) return { ok: false, why: 'a cue\'s kind' };
    const text = c.text ?? null;
    if (!(text === null || (str(text, LA.cueText) && isText(text)))) return { ok: false, why: 'a cue\'s text' };
    const who = c.who ?? null;
    if (!(who === null || (str(who, LA.who) && isText(who)))) return { ok: false, why: 'a cue\'s who' };
    const id = c.id ?? null;
    if (!(id === null || (typeof id === 'string' && CUE_ID_RE.test(id)))) return { ok: false, why: 'a cue\'s id' };
    if (id !== null) {
      if (ids.has(id)) return { ok: false, why: 'a repeated cue id' };
      ids.add(id);
    }
    cues.push({ id, start: c.start, end: c.end, kind: c.kind, who, text });
  }
  cues.sort((a, b) => a.start - b.start);
  return { ok: true, cues };
}

function extOf(p: string): string {
  const base = p.slice(p.lastIndexOf('/') + 1);
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i + 1).toLowerCase() : '';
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
  let audioTotal = 0;
  let audioCount = 0;
  for (const f of o.files) {
    if (!isObj(f)) return bad('bad_request');
    const pe = pathError(f.path);
    if (pe) return bad(pe, typeof f.path === 'string' ? f.path : undefined);
    const path = f.path as string;
    const label = f.label ?? null;
    if (!(label === null || str(label, L.label))) return bad('bad_request', path);
    if (typeof f.sha256 !== 'string' || !SHA_RE.test(f.sha256)) return bad('bad_request', path);
    if (typeof f.bytes !== 'number' || !Number.isInteger(f.bytes) || f.bytes < 0) return bad('bad_request', path);
    // 3.2: a 3.1 tool server sends no `kind`; such an entry is text.
    const kind = f.kind ?? 'text';
    if (kind !== 'text' && kind !== 'audio') return bad('bad_request', path);
    if (kind === 'audio') {
      if (++audioCount > LA.audioFiles) return bad('too_many');
      // An audio entry carries no text (absent or null).
      if ((f.text ?? null) !== null || (f.eol ?? null) !== null) return bad('bad_request', path);
      if (typeof f.format !== 'string' || !(f.format in AUDIO_TYPES) || extOf(path) !== f.format) return bad('bad_request', path);
      if (f.bytes === 0) return bad('bad_request', path);
      if (f.bytes > LA.audioFile) return bad('too_large', path);
      const duration = f.duration ?? null;
      if (!durationOk(duration)) return bad('bad_request', path);
      const pk = f.peaks ?? null;
      const peaks = pk === null ? null : checkPeaks(pk);
      if (pk !== null && !peaks) return bad('bad_peaks', path);
      const tl = f.timeline ?? null;
      let timeline: Cue[] | null = null;
      if (tl !== null) {
        const t = checkTimeline(tl);
        if (!t.ok) return bad('bad_timeline', path);
        timeline = t.cues;
      }
      if (seen.has(path)) return bad('duplicate', path);
      seen.add(path);
      audioTotal += f.bytes;
      files.push({ kind: 'audio', path, label: label as string | null, sha256: f.sha256, bytes: f.bytes, format: f.format, duration, peaks, timeline });
      continue;
    }
    if (f.eol !== 'lf' && f.eol !== 'crlf' && f.eol !== 'mixed') return bad('bad_request', path);
    if (typeof f.text !== 'string') return bad('bad_request', path);
    if (!isText(f.text)) return bad('not_text', path);
    const size = Buffer.byteLength(f.text, 'utf8');
    if (f.bytes > L.file || size > L.file) return bad('too_large', path);
    if (seen.has(path)) return bad('duplicate', path);
    seen.add(path);
    total += Math.max(size, f.bytes);
    files.push({ kind: 'text', path, label: label as string | null, sha256: f.sha256, bytes: f.bytes, eol: f.eol, text: f.text });
  }
  if (total > L.total || audioTotal > LA.audioTotal) return bad('too_large');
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

/** An edit as a person sees it (PHASE3.md 10.2), plus `cue_id` (the line's id, for line kinds). */
function editOut(e: ReviewEditRow) {
  return { id: e.id, position: e.position, kind: e.kind, start: e.start_s, end: e.end_s, cue: e.cue, cue_id: e.cue_id, text: e.text, created_at: e.created_at, updated_at: e.updated_at, by: e.by };
}

function jsonOf<T>(s: string | null): T | null {
  if (s === null) return null;
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
}

/**
 * One `Range` header against a file of `size` bytes (single range only): `bytes=a-b`, `bytes=a-`, `bytes=-n`.
 * Anything else (several ranges, another unit, malformed, b < a) is ignored, as RFC 9110 allows: the whole file.
 */
export function parseRange(h: string | undefined, size: number): { start: number; end: number } | 'none' | 'unsatisfiable' {
  if (h === undefined) return 'none';
  const m = /^bytes=([0-9]*)-([0-9]*)$/.exec(h.trim());
  if (!m || (m[1] === '' && m[2] === '')) return 'none';
  if (m[1].length > 15 || m[2].length > 15) return 'none';
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const a = Number(m[1]);
  if (m[2] !== '' && Number(m[2]) < a) return 'none';
  if (a >= size) return 'unsatisfiable';
  const b = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  return { start: a, end: b };
}

function fmtDur(d: number | null): string {
  return d === null ? '?' : `${Math.round(d * 10) / 10}s`;
}

// ---- the store ------------------------------------------------------------------------------

interface Live {
  row: ReviewRow;
  files: number;
  /** 3.2: how many of the files are audio, and their known length together (null when none is known). */
  audio: number;
  duration: number | null;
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
  /** 3.2: `<DATA_DIR>/reviews`, where audio is stored. */
  storeDir: string;
  /** 3.2: the cap on the whole audio store, bytes (REVIEW_STORE_MAX_GB; 20 GiB). */
  storeMax?: number;
}

export class Reviews {
  private readonly t: ReviewTimings;
  private readonly pending = new Map<string, Live>();
  private readonly pre = new Map<string, { host: string; session: string; agentId: string | null; agentType: string | null; at: number }>();
  private readonly unjoined = new Map<string, { id: string; host: string; session: string | null; at: number }>();
  private closed = false;
  /** 3.2: reviews still `uploading`, each with the timer that drops it at 30 minutes. */
  private readonly uploading = new Map<string, NodeJS.Timeout>();
  /** 3.2: uploads in flight per host (at most 2), and by `<id>/<position>`. */
  private readonly slots = new Map<string, number>();
  private readonly inflight = new Set<string>();
  private readonly storeMax: number;

  constructor(private readonly d: ReviewDeps) {
    this.t = { ...DEFAULT_REVIEW_TIMINGS, ...(d.timings ?? {}) };
    this.storeMax = d.storeMax ?? DEFAULT_REVIEW_STORE_MAX;
    // Pending reviews survive a restart. Nobody is on the line until a poll arrives.
    for (const row of d.store.pendingReviews()) {
      if (row.waiting) d.store.setReviewWaiting(row.id, false);
      this.pending.set(row.id, this.liveOf({ ...row, waiting: 0 }));
    }
    // An upload cut by the restart is not resumed: the review waits for the rest until its 30 minutes are up.
    for (const row of d.store.uploadingReviews()) this.armDrop(row);
    this.sweep();
  }

  private liveOf(row: ReviewRow): Live {
    const files = this.d.store.reviewFiles(row.id);
    const audio = files.filter((f) => f.kind === 'audio');
    const known = audio.filter((f) => f.duration !== null);
    return {
      row,
      files: files.length,
      audio: audio.length,
      duration: known.length ? known.reduce((n, f) => n + (f.duration as number), 0) : null,
      holder: null,
      holdTimer: null,
      waitTimer: null,
      lastPoll: 0,
      waiting: false,
    };
  }

  // ---- 3.2: the audio store (PHASE3.md 10.3) ----

  /** The file for a stored name, or null if the name is not exactly `<uuid>/<position>.<format>`. */
  private storePath(name: string | null): string | null {
    if (name === null || !STORE_NAME_RE.test(name)) return null;
    const [dir, file] = name.split('/');
    return path.join(this.d.storeDir, dir, file);
  }

  /** Removes stored files no row holds any more. */
  private removeUnreferenced(names: string[]): { files: number; bytes: number } {
    let files = 0;
    let bytes = 0;
    for (const name of new Set(names)) {
      if (this.d.store.storeRefs(name) > 0) continue;
      const p = this.storePath(name);
      if (!p) continue;
      try {
        bytes += fs.statSync(p).size;
        fs.unlinkSync(p);
        files++;
      } catch {
        // already gone
      }
      this.rmdirQuiet(path.dirname(p));
    }
    return { files, bytes };
  }

  private rmdirQuiet(dir: string): void {
    try {
      fs.rmdirSync(dir);
    } catch {
      // not empty, or gone
    }
  }

  /** At start: anything in the store no row holds (partial uploads, leftovers) is removed. Only `<uuid>/` folders are looked at. */
  private sweep(): void {
    let dirs: string[];
    try {
      dirs = fs.readdirSync(this.d.storeDir);
    } catch {
      return;
    }
    const held = new Set(this.d.store.heldStoreNames());
    let removed = 0;
    for (const dir of dirs) {
      if (!UUID_RE.test(dir) || dir !== dir.toLowerCase()) continue;
      const full = path.join(this.d.storeDir, dir);
      let names: string[];
      try {
        names = fs.readdirSync(full);
      } catch {
        continue;
      }
      for (const n of names) {
        if (held.has(`${dir}/${n}`)) continue;
        try {
          fs.unlinkSync(path.join(full, n));
          removed++;
        } catch {
          // a folder or gone: left alone
        }
      }
      this.rmdirQuiet(full);
    }
    if (removed > 0) this.d.log(`review store: removed ${removed} unheld files at start`);
  }

  /** Positions of a review's audio files still needed. */
  private needOf(id: string): number[] {
    return this.d.store
      .reviewFiles(id)
      .filter((f) => f.kind === 'audio' && f.content === 'needed')
      .map((f) => f.position);
  }

  private armDrop(row: ReviewRow): void {
    const old = this.uploading.get(row.id);
    if (old) clearTimeout(old);
    const due = Date.parse(row.created_at) + this.t.uploadMs - this.d.now();
    const timer = setTimeout(() => this.dropUploading(row.id, 'upload timed out'), Math.max(0, due));
    timer.unref?.();
    this.uploading.set(row.id, timer);
  }

  /** An `uploading` review goes whole: it was never shown to anyone. */
  private dropUploading(id: string, why: string): void {
    const timer = this.uploading.get(id);
    if (timer) clearTimeout(timer);
    this.uploading.delete(id);
    const row = this.d.store.getReview(id);
    if (!row || row.state !== 'uploading') return;
    const names = this.d.store.dropReview(id);
    this.removeUnreferenced(names);
    this.rmdirQuiet(path.join(this.d.storeDir, id));
    this.d.log(`review dropped: ${logSafe(row.host)} ${id.slice(0, 8)} ${why}`);
  }

  /** uploading -> pending: now it is shown, and the wait begins. */
  private becomePending(id: string): void {
    const timer = this.uploading.get(id);
    if (timer) clearTimeout(timer);
    this.uploading.delete(id);
    if (!this.d.store.setReviewPending(id)) return;
    const row = this.d.store.getReview(id)!;
    const l = this.liveOf(row);
    this.pending.set(id, l);
    this.d.log(`review: ${logSafe(row.host)} ${id.slice(0, 8)} uploaded, pending`);
    this.ev(row, 'pending');
    this.d.changed();
  }

  private iso(): string {
    return new Date(this.d.now()).toISOString();
  }

  stats(): { pending: number; held: number; uploading: number; uploads: number; store: number } {
    let held = 0;
    for (const l of this.pending.values()) if (l.holder) held++;
    return { pending: this.pending.size, held, uploading: this.uploading.size, uploads: this.inflight.size, store: this.d.store.storeUsage() };
  }

  private ev(r: ReviewRow, state: string, dismissed = false): void {
    this.d.event({ id: r.id, thread: r.thread, version: r.version, session_id: r.session_id, host: r.host, title: r.title, state, ...(dismissed ? { dismissed: true as const } : {}) });
  }

  // ---- sessions and counts (section 3.4) ----

  /** 4.1: the pending reviews, oldest first (title and ask only; never file text). */
  pendingItems(): Array<{ id: string; host: string; session_id: string | null; label: string; cwd: string; title: string; ask: string; version: number; since: string }> {
    return [...this.pending.values()]
      .map((l) => l.row)
      .sort((a, b) => a.seq - b.seq)
      .map((r) => ({ id: r.id, host: r.host, session_id: r.session_id, label: r.label, cwd: r.cwd, title: r.title, ask: r.ask, version: r.version, since: r.created_at }));
  }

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
        audio: first.audio,
        duration: first.duration,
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

  /**
   * `POST /hooks/review`. Answered at once. The same id again from the same host: its current state.
   * 3.2: the answer carries `need`, the positions of audio files the hub still needs; with any, the
   * review is `uploading` (and shown to nobody) until they have arrived.
   */
  submit(host: string, b: ReviewBody, res: http.ServerResponse, notFound: () => void, tooMany: () => void, storeFull: () => void): void {
    const prev = this.d.store.getReview(b.id);
    if (prev) {
      if (prev.host !== host) return notFound();
      return this.answer(res, { state: prev.state, id: prev.id, version: prev.version, need: prev.state === 'uploading' ? this.needOf(prev.id) : [] });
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
    // 3.2: bytes this host already holds for this thread (same SHA-256) are not sent again.
    const reuse = b.files.map((f) => (f.kind === 'audio' && thread !== b.id ? this.d.store.heldFileFor(host, thread, f.sha256, f.bytes) : null));
    const needed = b.files.map((f, i) => (f.kind === 'audio' && reuse[i] === null ? i : -1)).filter((i) => i >= 0);
    const neededBytes = needed.reduce((n, i) => n + b.files[i].bytes, 0);
    if (neededBytes > 0) {
      const used = this.d.store.storeUsage() + this.d.store.reservedBytes();
      if (used + neededBytes > this.storeMax) {
        this.d.log(`review store full: ${logSafe(host)} ${b.id.slice(0, 8)} needs ${neededBytes} bytes, ${used} of ${this.storeMax} in use`);
        return storeFull();
      }
    }
    const state = needed.length > 0 ? 'uploading' : 'pending';
    const row: Omit<ReviewRow, 'seq' | 'closed_at'> = {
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
      state,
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
      b.files.map((f, position) =>
        f.kind === 'text'
          ? { review: b.id, position, path: f.path, label: f.label, sha256: f.sha256, bytes: f.bytes, eol: f.eol, text: f.text, kind: 'text' as const, format: null, duration: null, peaks: null, timeline: null, content: null, store_name: null }
          : {
              review: b.id,
              position,
              path: f.path,
              label: f.label,
              sha256: f.sha256,
              bytes: f.bytes,
              eol: '' as 'lf',
              text: '',
              kind: 'audio' as const,
              format: f.format,
              duration: f.duration,
              peaks: f.peaks ? JSON.stringify(f.peaks) : null,
              timeline: f.timeline ? JSON.stringify(f.timeline) : null,
              content: reuse[position] !== null ? ('held' as const) : ('needed' as const),
              store_name: reuse[position],
            },
      ),
    );
    const full = this.d.store.getReview(b.id)!;
    const bytes = b.files.reduce((n, f) => n + (f.kind === 'text' ? Buffer.byteLength(f.text, 'utf8') : f.bytes), 0);
    const audio = b.files.filter((f) => f.kind === 'audio').length;
    this.d.log(
      `review: ${logSafe(host)} ${b.id.slice(0, 8)} v${version} ${b.files.length} files ${bytes} bytes session ${logSafe((b.session_id ?? 'none').slice(0, 8))}${audio ? ` audio ${audio} need ${needed.length}` : ''}`,
    );
    b.files.forEach((f, i) => {
      if (f.kind === 'audio') this.d.log(`review audio: ${logSafe(host)} ${b.id.slice(0, 8)} #${i} ${f.format} ${f.bytes} bytes ${fmtDur(f.duration)} ${reuse[i] !== null ? 'reused' : 'needed'}`);
    });
    if (state === 'uploading') this.armDrop(full);
    else {
      this.pending.set(b.id, this.liveOf(full));
      this.ev(full, 'pending');
      this.d.changed();
    }
    this.answer(res, { state, id: b.id, version, need: needed, ...(unknownRevises ? { revises: 'unknown' } : {}) });
  }

  /**
   * `PUT /hooks/review/<id>/files/<position>/content` (PHASE3.md 9.2, 10.1): the raw bytes of a needed audio
   * file, streamed to a temporary file in the store while hashed. Refused as soon as it runs past the declared
   * length, and at the end if the length or SHA-256 differs (`400 mismatch`, the partial file removed).
   */
  upload(host: string, id: string, posStr: string, req: http.IncomingMessage, res: http.ServerResponse, notFound: () => void, streaming: () => void = () => {}): void {
    const reply = (status: number, body: unknown, close = false) => {
      if (res.headersSent || res.destroyed) return;
      const data = Buffer.from(JSON.stringify(body));
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(data.length), 'Cache-Control': 'no-store', ...(close ? { Connection: 'close' } : {}) });
      res.end(data);
    };
    const refuse = (status: number, body: unknown) => {
      req.resume();
      reply(status, body);
    };
    const row = UUID_RE.test(id) ? this.d.store.getReview(id.toLowerCase()) : null;
    if (!row || row.host !== host) return notFound();
    const pos = Number(posStr);
    const f = this.d.store.reviewFile(row.id, pos);
    if (!f) return refuse(404, { error: 'no_such_file' });
    if (row.state !== 'uploading' || f.kind !== 'audio' || f.content !== 'needed' || !f.format || !(f.format in AUDIO_TYPES)) return refuse(409, { error: 'not_needed' });
    const ct = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (ct !== 'application/octet-stream') return refuse(415, { error: 'bad_content_type' });
    if (String(req.headers['x-bridge-sha256'] ?? '').trim().toLowerCase() !== f.sha256) return refuse(400, { error: 'mismatch' });
    const cl = req.headers['content-length'];
    if (cl === undefined) return refuse(411, { error: 'length_required' });
    if (!/^[0-9]{1,15}$/.test(cl) || Number(cl) !== f.bytes) return refuse(400, { error: 'mismatch' });
    const key = `${row.id}/${pos}`;
    if (this.inflight.has(key)) return refuse(409, { error: 'in_progress' });
    if ((this.slots.get(host) ?? 0) >= LA.uploadsPerHost) return refuse(429, { error: 'too_many_uploads' });
    this.inflight.add(key);
    this.slots.set(host, (this.slots.get(host) ?? 0) + 1);
    // Accepted: from here the upload's own idle limit applies, not the 30 s every request gets to arrive.
    streaming();

    const id8 = row.id.slice(0, 8);
    const dir = path.join(this.d.storeDir, row.id);
    const tmp = path.join(dir, `.${pos}.${crypto.randomBytes(6).toString('hex')}.part`);
    let ws: fs.WriteStream;
    try {
      fs.mkdirSync(dir, { recursive: true });
      ws = fs.createWriteStream(tmp, { flags: 'wx' });
    } catch {
      this.inflight.delete(key);
      this.slots.set(host, (this.slots.get(host) ?? 1) - 1);
      this.d.log(`review upload: ${logSafe(host)} ${id8} #${pos} store error`);
      return refuse(500, { error: 'store_error' });
    }
    const hash = crypto.createHash('sha256');
    let n = 0;
    let done = false;
    let ended = false;
    let idle: NodeJS.Timeout | null = null;
    const release = () => {
      done = true;
      if (idle) clearTimeout(idle);
      idle = null;
      this.inflight.delete(key);
      const left = (this.slots.get(host) ?? 1) - 1;
      if (left > 0) this.slots.set(host, left);
      else this.slots.delete(host);
    };
    /** The partial file is removed before the refusal is answered. */
    const removeTmp = (then: () => void) => {
      const rm = () =>
        fs.unlink(tmp, () => {
          this.rmdirQuiet(dir);
          then();
        });
      if (ws.closed) rm();
      else ws.once('close', rm);
    };
    const fail = (status: number | null, body: unknown, why: string) => {
      if (done) return;
      release();
      ws.destroy();
      if (!ended) req.pause();
      this.d.log(`review upload: ${logSafe(host)} ${id8} #${pos} ${n} of ${f.bytes} bytes ${why}`);
      removeTmp(() => {
        if (status === null) return;
        reply(status, body, !ended);
        if (!ended) req.resume();
      });
    };
    const armIdle = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => {
        res.once('finish', () => req.socket?.destroy());
        fail(408, { error: 'timeout' }, 'stalled');
      }, this.t.uploadIdleMs);
    };
    armIdle();
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      n += chunk.length;
      if (n > f.bytes) return fail(400, { error: 'mismatch' }, 'too long');
      hash.update(chunk);
      armIdle();
      if (!ws.write(chunk)) {
        req.pause();
        ws.once('drain', () => {
          if (!done) req.resume();
        });
      }
    });
    req.on('end', () => {
      if (done) return;
      ended = true;
      if (idle) clearTimeout(idle);
      idle = null;
      ws.end();
    });
    req.on('close', () => {
      if (!ended) fail(null, null, 'aborted');
    });
    ws.on('error', () => fail(500, { error: 'store_error' }, 'store error'));
    ws.on('close', () => {
      if (done || !ended) return;
      const digest = hash.digest('hex');
      if (n !== f.bytes) return fail(400, { error: 'mismatch' }, 'too short');
      if (digest !== f.sha256) return fail(400, { error: 'mismatch' }, 'sha256 differs');
      const cur = this.d.store.getReview(row.id);
      const cf = this.d.store.reviewFile(row.id, pos);
      if (!cur || cur.state !== 'uploading' || !cf || cf.content !== 'needed') return fail(404, { error: 'not_found' }, 'review gone meanwhile');
      const name = `${row.id}/${pos}.${f.format}`;
      try {
        fs.renameSync(tmp, path.join(this.d.storeDir, name));
      } catch {
        return fail(500, { error: 'store_error' }, 'store error');
      }
      release();
      this.d.store.markFileHeld(row.id, pos, name);
      this.d.log(`review upload: ${logSafe(host)} ${id8} #${pos} ${n} bytes ok`);
      const need = this.needOf(row.id);
      if (need.length === 0) this.becomePending(row.id);
      reply(200, { ok: true, need });
    });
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
    const edits = this.d.store.reviewEdits(row.id);
    return {
      state: 'answered',
      title: row.title,
      verdict: row.verdict,
      note: row.note ?? '',
      comments,
      files: files.map((f) => {
        if (f.kind === 'audio') {
          // 3.2 (PHASE3.md 10.2): the edit list and the timeline; never the audio.
          const timeline = jsonOf<Cue[]>(f.timeline);
          return {
            kind: 'audio',
            path: f.path,
            sha256: f.sha256,
            timeline,
            edits: edits
              .filter((e) => e.position === f.position)
              .map((e) => {
                const cue = e.cue !== null && timeline ? timeline[e.cue] : undefined;
                return {
                  kind: e.kind,
                  start: e.start_s,
                  end: e.end_s,
                  text: e.text,
                  cue: e.cue === null ? null : { index: e.cue, id: e.cue_id, who: cue?.who ?? null, text: cue?.text ?? null },
                };
              }),
          };
        }
        const edited = f.edited_text !== null;
        return { kind: 'text', path: f.path, sha256: f.sha256, edited, ...(edited ? { text: f.text, edited_text: f.edited_text } : {}) };
      }),
    };
  }

  /** `GET /hooks/review/<id>` (`?wait=0` answers at once). Unknown or another host's: the same 404. */
  poll(host: string, id: string, wait: boolean, res: http.ServerResponse, notFound: () => void): void {
    const row = UUID_RE.test(id) ? this.d.store.getReview(id.toLowerCase()) : null;
    if (!row || row.host !== host) return notFound();
    if (row.state === 'gone') return this.answer(res, { state: 'gone', reason: row.reason });
    if (row.state === 'answered') return this.answer(res, this.answered(row));
    // 3.2: still uploading: nothing to wait for yet.
    if (row.state === 'uploading') return this.answer(res, { state: 'uploading', need: this.needOf(row.id) });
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
    // 3.2: an audio file has no text; its edit list is in the result.
    if (f.kind === 'audio') return this.answer(res, { edited: false, kind: 'audio' });
    // Before the verdict an edit is Joe's unsent draft: not handed to the host.
    if (row.state !== 'answered' || f.edited_text === null) return this.answer(res, { edited: false });
    return this.answer(res, { edited: true, edited_text: f.edited_text });
  }

  /** `POST /hooks/review/<id>/gone`: the server's call was cancelled. */
  gone(host: string, id: string, res: http.ServerResponse, notFound: () => void): void {
    const row = UUID_RE.test(id) ? this.d.store.getReview(id.toLowerCase()) : null;
    if (!row || row.host !== host) return notFound();
    // 3.2: an upload given up on: the review goes whole (nobody ever saw it).
    if (row.state === 'uploading') {
      this.dropUploading(row.id, 'cancelled');
      return this.answer(res, { state: 'gone', id: row.id, reason: 'cancelled' });
    }
    if (row.state === 'pending') this.end(row.id, 'cancelled');
    const now = this.d.store.getReview(row.id)!;
    this.answer(res, now.state === 'gone' ? { state: 'gone', id: now.id, reason: now.reason } : { state: now.state, id: now.id });
  }

  private end(id: string, reason: string): void {
    const l = this.pending.get(id);
    this.d.store.endReview(id, reason, this.iso());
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
      files: files.map((f) => ({
        position: f.position,
        kind: f.kind,
        path: f.path,
        label: f.label,
        bytes: f.bytes,
        edited: f.edited_text !== null,
        ...(f.kind === 'audio' ? { format: f.format, duration: f.duration } : {}),
      })),
      audio: files.filter((f) => f.kind === 'audio').length,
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
    const r = this.visible(id);
    if (!r) return { status: 404, body: { error: 'not_found' } };
    const files = this.d.store.reviewFiles(r.id);
    const comments = this.d.store.reviewComments(r.id);
    const edits = this.d.store.reviewEdits(r.id);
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
        files: files.map((f) =>
          f.kind === 'audio'
            ? {
                position: f.position,
                kind: 'audio',
                path: f.path,
                label: f.label,
                bytes: f.bytes,
                sha256: f.sha256,
                edited: false,
                format: f.format,
                duration: f.duration,
                peaks: jsonOf<Peaks>(f.peaks),
                timeline: jsonOf<Cue[]>(f.timeline),
                has_audio: f.content === 'held',
                edits: edits.filter((e) => e.position === f.position).map(editOut),
              }
            : { position: f.position, kind: 'text', path: f.path, label: f.label, bytes: f.bytes, sha256: f.sha256, eol: f.eol, edited: f.edited_text !== null, text: f.text, edited_text: f.edited_text },
        ),
        comments: comments.map(commentOut),
        versions: this.d.store.threadVersions(r.thread).map((v) => ({ id: v.id, version: v.version, state: v.state, verdict: v.verdict, at: v.created_at })),
      },
    };
  }

  /** A review a person may see: not one still `uploading` (that is the same 404 as an unknown id). */
  private visible(id: string): ReviewRow | null {
    const r = UUID_RE.test(id) ? this.d.store.getReview(id.toLowerCase()) : null;
    return r && r.state !== 'uploading' ? r : null;
  }

  /** The review, if Joe may still change it (pending). */
  private editable(id: string): { ok: true; row: ReviewRow } | { ok: false; reply: Reply } {
    const r = this.visible(id);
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
    if (f.kind === 'audio') return { status: 400, body: { error: 'not_text' } };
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
    // 3.2: an audio file is commented through its edit list.
    if (f.kind === 'audio') return { status: 400, body: { error: 'not_text' } };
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
    const r = this.visible(id);
    if (!r) return { status: 404, body: { error: 'not_found' } };
    if (r.state === 'gone') return { status: 410, body: { error: 'gone', reason: r.reason } };
    if (r.state === 'answered') return { status: 409, body: { error: 'already_answered' } };
    if (!this.d.store.answerReview(r.id, o.verdict, note, username, this.iso())) return { status: 409, body: { error: 'already_answered' } };
    const l = this.pending.get(r.id);
    this.pending.delete(r.id);
    const files = this.d.store.reviewFiles(r.id);
    const edited = files.filter((f) => f.edited_text !== null).length;
    const audioEdits = files.some((f) => f.kind === 'audio') ? ` edits ${this.d.store.countReviewEdits(r.id)}` : '';
    this.d.log(`review verdict: ${logSafe(r.host)} ${r.id.slice(0, 8)} ${o.verdict} comments ${this.d.store.countReviewComments(r.id)} edited ${edited}${audioEdits} by ${logSafe(username)}`);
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
    const r = this.visible(id);
    if (!r) return { status: 404, body: { error: 'not_found' } };
    this.d.store.dismissReview(r.id, username, this.iso());
    // 3.2: a dismissed review's audio goes with it.
    const gone = this.removeUnreferenced(this.d.store.releaseReviewAudio(r.id));
    if (gone.files > 0) this.d.log(`review store: ${r.id.slice(0, 8)} dismissed, removed ${gone.files} files ${gone.bytes} bytes`);
    if (r.state === 'pending') this.end(r.id, 'dismissed');
    else {
      this.d.log(`review dismissed: ${logSafe(r.host)} ${r.id.slice(0, 8)} by ${logSafe(username)}`);
      this.ev(r, r.state, true);
      this.d.changed();
    }
    return { status: 200, body: { ok: true } };
  }

  // ---- 3.2: audio, a person's side (PHASE3.md 10.2) ----

  /** An audio file of a review a person may see, by position. */
  private audioFile(r: ReviewRow, posStr: string): { ok: true; f: ReviewFileRow } | { ok: false; reply: Reply } {
    const f = /^[0-9]{1,2}$/.test(posStr) ? this.d.store.reviewFile(r.id, Number(posStr)) : null;
    if (!f) return { ok: false, reply: { status: 404, body: { error: 'no_such_file' } } };
    if (f.kind !== 'audio') return { ok: false, reply: { status: 400, body: { error: 'not_audio' } } };
    return { ok: true, f };
  }

  /**
   * `GET|HEAD /api/reviews/<id>/files/<position>/audio` (a person only; app.ts refuses host tokens): the stored
   * bytes, one range at a time, with a fixed media type, nosniff and an inline disposition with a fixed name.
   */
  audio(id: string, posStr: string, req: http.IncomingMessage, res: http.ServerResponse): Reply | void {
    const r = this.visible(id);
    if (!r) return { status: 404, body: { error: 'not_found' } };
    const a = this.audioFile(r, posStr);
    if (!a.ok) return a.reply.status === 400 ? { status: 404, body: { error: 'not_found' } } : a.reply;
    const f = a.f;
    const type = f.format ? AUDIO_TYPES[f.format] : undefined;
    const p = f.content === 'held' ? this.storePath(f.store_name) : null;
    if (!type || !p) return { status: 404, body: { error: 'not_found' } };
    let size: number;
    try {
      const st = fs.statSync(p);
      if (!st.isFile()) return { status: 404, body: { error: 'not_found' } };
      size = st.size;
    } catch {
      return { status: 404, body: { error: 'not_found' } };
    }
    const base: Record<string, string> = {
      'Content-Type': type,
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `inline; filename="review-audio.${f.format}"`,
      'Cache-Control': 'private, max-age=3600',
      'Accept-Ranges': 'bytes',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Referrer-Policy': 'no-referrer',
    };
    const range = parseRange(typeof req.headers.range === 'string' ? req.headers.range : undefined, size);
    if (range === 'unsatisfiable') {
      res.writeHead(416, { ...base, 'Content-Range': `bytes */${size}`, 'Content-Length': '0', 'Content-Type': 'application/octet-stream' });
      res.end();
      return;
    }
    const start = range === 'none' ? 0 : range.start;
    const end = range === 'none' ? size - 1 : range.end;
    const headers = { ...base, 'Content-Length': String(end - start + 1), ...(range === 'none' ? {} : { 'Content-Range': `bytes ${start}-${end}/${size}` }) };
    res.writeHead(range === 'none' ? 200 : 206, headers);
    if (req.method === 'HEAD' || size === 0) {
      res.end();
      return;
    }
    const rs = fs.createReadStream(p, { start, end });
    rs.on('error', () => res.destroy());
    res.on('close', () => rs.destroy());
    rs.pipe(res);
  }

  /** `PUT /api/reviews/<id>/files/<position>/media` `{"duration"?, "peaks"?}`: each stored only if the hub has none. */
  putMedia(id: string, posStr: string, raw: string): Reply {
    const r = this.visible(id);
    if (!r) return { status: 404, body: { error: 'not_found' } };
    const a = this.audioFile(r, posStr);
    if (!a.ok) return a.reply;
    const o = parse(raw);
    if (!o || Object.keys(o).some((k) => k !== 'duration' && k !== 'peaks')) return { status: 400, body: { error: 'bad_request' } };
    const duration = o.duration ?? null;
    if (!durationOk(duration)) return { status: 400, body: { error: 'bad_request' } };
    const pk = o.peaks ?? null;
    const peaks = pk === null ? null : checkPeaks(pk);
    if (pk !== null && !peaks) return { status: 400, body: { error: 'bad_peaks' } };
    const set: string[] = [];
    if (duration !== null && a.f.duration === null) set.push('duration');
    if (peaks !== null && a.f.peaks === null) set.push('peaks');
    if (set.length === 0) return { status: 200, body: { ok: true, set } };
    this.d.store.setFileMedia(r.id, a.f.position, set.includes('duration') ? duration : null, set.includes('peaks') ? JSON.stringify(peaks) : null);
    this.d.log(`review media: ${logSafe(r.host)} ${r.id.slice(0, 8)} #${a.f.position} ${set.join(' ')}${set.includes('duration') ? ` ${fmtDur(duration)}` : ''}`);
    const l = this.pending.get(r.id);
    if (l && set.includes('duration')) {
      const fresh = this.liveOf(l.row);
      l.duration = fresh.duration;
      this.d.changed();
    }
    return { status: 200, body: { ok: true, set } };
  }

  /** The checks every edit passes (PHASE3.md 10.2), on the edit as it would be stored. */
  private checkEdit(f: ReviewFileRow, e: { kind: string; start: unknown; end: unknown; text: unknown }): string | null {
    if (STRETCH_KINDS.includes(e.kind)) {
      if (!isNum(e.start) || !isNum(e.end) || e.start < 0 || e.end <= e.start) return 'bad_range';
      if (e.end > (f.duration ?? LA.duration) + 1) return 'bad_range';
      if (e.text !== null && !(str(e.text, LA.editText) && isText(e.text))) return 'bad_text';
      if (e.kind === 'note' && (e.text === null || e.text === '')) return 'bad_text';
      return null;
    }
    if (!str(e.text, LA.editText, 1) || !isText(e.text)) return 'bad_text';
    return null;
  }

  /** `POST /api/reviews/<id>/edits` `{"position","kind","start"?,"end"?,"cue"?,"text"?}` → 201 the edit. */
  addEdit(id: string, raw: string, username: string): Reply {
    const ed = this.editable(id);
    if (!ed.ok) return ed.reply;
    const o = parse(raw);
    if (!o || Object.keys(o).some((k) => !['position', 'kind', 'start', 'end', 'cue', 'text'].includes(k))) return { status: 400, body: { error: 'bad_request' } };
    if (typeof o.position !== 'number' || !Number.isInteger(o.position)) return { status: 400, body: { error: 'no_such_file' } };
    const f = this.d.store.reviewFile(ed.row.id, o.position);
    if (!f) return { status: 400, body: { error: 'no_such_file' } };
    if (f.kind !== 'audio') return { status: 400, body: { error: 'not_audio' } };
    const kind = o.kind;
    if (typeof kind !== 'string' || !(STRETCH_KINDS.includes(kind) || LINE_KINDS.includes(kind))) return { status: 400, body: { error: 'bad_kind' } };
    const text = o.text ?? null;
    let start: unknown = o.start;
    let end: unknown = o.end;
    let cue: number | null = null;
    let cueId: string | null = null;
    if (LINE_KINDS.includes(kind)) {
      // The hub takes the line's times from the timeline; times sent with a line kind are refused.
      if (o.start !== undefined || o.end !== undefined) return { status: 400, body: { error: 'bad_request' } };
      const tl = jsonOf<Cue[]>(f.timeline);
      const c = o.cue;
      if (!tl || typeof c !== 'number' || !Number.isInteger(c) || c < 0 || c >= tl.length || tl[c].kind !== 'line') return { status: 400, body: { error: 'bad_cue' } };
      cue = c;
      cueId = tl[c].id;
      start = tl[c].start;
      end = tl[c].end;
    } else if ((o.cue ?? null) !== null) return { status: 400, body: { error: 'bad_request' } };
    const why = this.checkEdit(f, { kind, start, end, text });
    if (why) return { status: 400, body: { error: why } };
    if (this.d.store.countReviewEdits(ed.row.id) >= LA.edits) return { status: 400, body: { error: 'too_many' } };
    const at = this.iso();
    const row: ReviewEditRow = {
      id: crypto.randomUUID(),
      review: ed.row.id,
      position: f.position,
      kind,
      start_s: start as number,
      end_s: end as number,
      cue,
      cue_id: cueId,
      text: text === '' ? null : (text as string | null),
      created_at: at,
      updated_at: at,
      by: username,
    };
    this.d.store.addReviewEdit(row);
    return { status: 201, body: editOut(row) };
  }

  /** `PUT /api/reviews/<id>/edits/<eid>`: any of `start`, `end` (stretch kinds), `text`, `kind` (within its family). */
  editEdit(id: string, eid: string, raw: string): Reply {
    const ed = this.editable(id);
    if (!ed.ok) return ed.reply;
    const e = this.d.store.getReviewEdit(ed.row.id, eid);
    if (!e) return { status: 404, body: { error: 'not_found' } };
    const o = parse(raw);
    const keys = o ? Object.keys(o) : [];
    if (!o || keys.length === 0 || keys.some((k) => !['start', 'end', 'text', 'kind'].includes(k))) return { status: 400, body: { error: 'bad_request' } };
    const line = LINE_KINDS.includes(e.kind);
    const kind = o.kind ?? e.kind;
    if (typeof kind !== 'string' || !(line ? LINE_KINDS : STRETCH_KINDS).includes(kind)) return { status: 400, body: { error: 'bad_kind' } };
    if (line && (o.start !== undefined || o.end !== undefined)) return { status: 400, body: { error: 'bad_request' } };
    const f = this.d.store.reviewFile(ed.row.id, e.position)!;
    const next = { kind, start: o.start ?? e.start_s, end: o.end ?? e.end_s, text: 'text' in o ? (o.text ?? null) : e.text };
    const why = this.checkEdit(f, next);
    if (why) return { status: 400, body: { error: why } };
    const row: ReviewEditRow = { ...e, kind, start_s: next.start as number, end_s: next.end as number, text: next.text === '' ? null : (next.text as string | null), updated_at: this.iso() };
    this.d.store.updateReviewEdit(row);
    return { status: 200, body: editOut(row) };
  }

  deleteEdit(id: string, eid: string): Reply {
    const ed = this.editable(id);
    if (!ed.ok) return ed.reply;
    const e = this.d.store.getReviewEdit(ed.row.id, eid);
    if (!e) return { status: 404, body: { error: 'not_found' } };
    this.d.store.deleteReviewEdit(e.id);
    return { status: 200, body: { ok: true } };
  }

  /**
   * Pruning, with the hub's hourly pass: uploads past their 30 minutes are dropped; audio goes 30 days after its
   * review was answered or went (the review stays); reviews go at 90 days. Never a pending review's audio.
   */
  prune(nowMs: number): void {
    for (const row of this.d.store.uploadingReviews()) if (Date.parse(row.created_at) + this.t.uploadMs <= nowMs) this.dropUploading(row.id, 'upload timed out');
    const ids = this.d.store.reviewsWithAudioClosedBefore(new Date(nowMs - REVIEW_AUDIO_RETAIN_MS).toISOString());
    if (ids.length > 0) {
      const names: string[] = [];
      for (const id of ids) names.push(...this.d.store.releaseReviewAudio(id));
      const gone = this.removeUnreferenced(names);
      this.d.log(`review store: audio of ${ids.length} reviews pruned, removed ${gone.files} files ${gone.bytes} bytes`);
    }
    const r = this.d.store.pruneReviews(nowMs);
    if (r.count > 0) {
      this.removeUnreferenced(r.names);
      this.d.log(`review: pruned ${r.count}`);
    }
  }

  /** Hub shutdown: held polls are told `pending` (the review survives); nothing ends. */
  close(): void {
    this.closed = true;
    for (const t of this.uploading.values()) clearTimeout(t);
    for (const l of this.pending.values()) {
      const res = l.holder;
      l.holder = null;
      this.clearTimers(l);
      if (res) this.answer(res, { state: 'pending' });
    }
  }
}
