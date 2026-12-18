// Phase 3.1: reviews (docs/PHASE3.md sections 3.3, 3.4 and 4). Pure: the hub's shapes, the
// draft-saving state, the verdict countdown, and the words. 3.2 adds audio files (audio.ts).
import { AUDIO_EXT, formatOfPath, parseEdits, parsePeaks, parseTimeline, type AudioEdit, type Cue, type Peaks } from './audio';

export type ReviewState = 'pending' | 'answered' | 'gone';
export type Verdict = 'approved' | 'changes' | 'rejected';

export interface ReviewFileMeta {
  /** The file's place in the review, as the hub numbers it (see `position` in the PUT path). */
  position: number;
  path: string;
  label: string;
  bytes: number;
  edited: boolean;
  /** 3.2: `audio` files carry no text. */
  kind: 'text' | 'audio';
  format: string;
  /** Seconds, when known (audio only). */
  duration: number | null;
}

export interface ReviewItem {
  id: string;
  thread: string;
  version: number;
  host: string;
  session_id: string | null;
  label: string;
  cwd: string;
  project_id: string | null;
  project_name: string;
  role: string;
  colour: string | null;
  agent: { id: string; type: string } | null;
  title: string;
  ask: string;
  state: ReviewState;
  reason: string;
  waiting: boolean;
  verdict: Verdict | null;
  note: string;
  files: ReviewFileMeta[];
  /** A count in lists, the full list in a whole review. */
  commentCount: number;
  at: string;
  answered_at: string;
}

export interface ReviewFile extends ReviewFileMeta {
  text: string;
  eol: string;
  edited_text: string | null;
  /** Audio only (section 10.2). */
  peaks: Peaks | null;
  timeline: Cue[] | null;
  has_audio: boolean;
  edits: AudioEdit[];
}

export interface ReviewComment {
  id: string;
  path: string;
  start: number;
  end: number;
  line: number;
  quote: string;
  text: string;
  at: string;
}

export interface VersionRef {
  id: string;
  version: number;
  state: ReviewState;
  verdict: Verdict | null;
  at: string;
}

export interface Review extends Omit<ReviewItem, 'files'> {
  files: ReviewFile[];
  comments: ReviewComment[];
  versions: VersionRef[];
}

/** A session's pending review (section 3.4). */
export interface SessionReview {
  id: string;
  title: string;
  version: number;
  files: number;
  /** 3.2: how many of the files are audio. */
  audio: number;
  agent: { id: string; type: string } | null;
  since: string;
  waiting: boolean;
  /** `reviews_pending` on the session: how many are pending in all. */
  pending: number;
}

export interface ReviewEvent {
  id: string;
  thread: string;
  version: number;
  session_id: string | null;
  host: string;
  title: string;
  state: ReviewState;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const idOf = (v: unknown) => (typeof v === 'string' && v ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
const stateOf = (v: unknown): ReviewState => (v === 'answered' || v === 'gone' ? v : 'pending');
const verdictOf = (v: unknown): Verdict | null => (v === 'approved' || v === 'changes' || v === 'rejected' ? v : null);
const agentOf = (v: unknown) => (isObj(v) && (typeof v.id === 'string' || typeof v.type === 'string') ? { id: str(v.id), type: str(v.type) } : null);

function fileMeta(v: unknown, k: number): ReviewFileMeta | null {
  if (!isObj(v) || typeof v.path !== 'string' || !v.path) return null;
  // `kind` is sent by a 3.2 hub; without it, a file with no text and an audio `format` is audio too.
  const audio = v.kind === 'audio' || (v.kind === undefined && typeof v.text !== 'string' && typeof v.format === 'string' && AUDIO_EXT.includes(v.format.toLowerCase()));
  const format = typeof v.format === 'string' && v.format ? v.format.toLowerCase() : audio ? formatOfPath(v.path) : '';
  const d = typeof v.duration === 'number' && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : null;
  return { position: Number.isInteger(v.position) ? (v.position as number) : k, path: v.path, label: str(v.label), bytes: num(v.bytes), edited: v.edited === true || typeof v.edited_text === 'string', kind: audio ? 'audio' : 'text', format, duration: audio ? d : null };
}

/** One item of `GET /api/reviews` (no text). */
export function parseReviewItem(v: unknown): ReviewItem | null {
  if (!isObj(v)) return null;
  const id = idOf(v.id);
  if (!id) return null;
  const files = Array.isArray(v.files) ? v.files.map(fileMeta).filter((x): x is ReviewFileMeta => x !== null) : [];
  return {
    id,
    thread: idOf(v.thread) || id,
    version: Math.max(1, num(v.version, 1)),
    host: str(v.host),
    session_id: typeof v.session_id === 'string' && v.session_id ? v.session_id : null,
    label: str(v.label),
    cwd: str(v.cwd),
    project_id: typeof v.project_id === 'string' && v.project_id ? v.project_id : typeof v.project === 'string' && v.project ? v.project : null,
    project_name: str(v.project_name),
    role: str(v.role),
    colour: typeof v.colour === 'string' ? v.colour : null,
    agent: agentOf(v.agent),
    title: str(v.title),
    ask: str(v.ask),
    state: stateOf(v.state),
    reason: str(v.reason),
    waiting: v.waiting !== false,
    verdict: verdictOf(v.verdict),
    note: str(v.note),
    files,
    commentCount: Array.isArray(v.comments) ? v.comments.length : num(v.comments),
    at: str(v.at) || str(v.created_at),
    answered_at: str(v.answered_at),
  };
}

export function parseReviewList(json: unknown): ReviewItem[] {
  const o = isObj(json) ? json : {};
  const l = Array.isArray(o.items) ? o.items : Array.isArray(o.reviews) ? o.reviews : [];
  return l.map(parseReviewItem).filter((x): x is ReviewItem => x !== null);
}

export function parseComment(v: unknown): ReviewComment | null {
  const o = isObj(v) && isObj(v.comment) ? v.comment : v;
  if (!isObj(o)) return null;
  const id = idOf(o.id);
  if (!id || typeof o.path !== 'string' || !Number.isInteger(o.start) || !Number.isInteger(o.end)) return null;
  return { id, path: o.path, start: o.start as number, end: o.end as number, line: num(o.line, 1), quote: str(o.quote), text: str(o.text), at: str(o.created_at) || str(o.at) };
}

/** `GET /api/reviews/<id>`: the whole review. */
export function parseReview(json: unknown): Review | null {
  const o = isObj(json) && isObj(json.review) ? json.review : json;
  const base = parseReviewItem(o);
  if (!base || !isObj(o)) return null;
  const files: ReviewFile[] = [];
  (Array.isArray(o.files) ? o.files : []).forEach((f, k) => {
    const m = fileMeta(f, k);
    if (!m || !isObj(f)) return;
    const edited = m.kind === 'text' && typeof f.edited_text === 'string' ? f.edited_text : null;
    const audio = m.kind === 'audio';
    files.push({
      ...m,
      text: audio ? '' : str(f.text),
      eol: str(f.eol) || 'lf',
      edited_text: edited,
      edited: audio ? m.edited : edited !== null,
      peaks: audio ? parsePeaks(f.peaks) : null,
      timeline: audio ? parseTimeline(f.timeline) : null,
      has_audio: audio && f.has_audio !== false,
      edits: audio ? parseEdits(f.edits, m.position) : [],
    });
  });
  const comments = (Array.isArray(o.comments) ? o.comments : []).map(parseComment).filter((x): x is ReviewComment => x !== null);
  const versions = (Array.isArray(o.versions) ? o.versions : [])
    .filter(isObj)
    .map((x) => ({ id: idOf(x.id), version: num(x.version, 1), state: stateOf(x.state), verdict: verdictOf(x.verdict), at: str(x.at) }))
    .filter((x) => x.id)
    .sort((a, b) => a.version - b.version);
  if (!versions.some((x) => x.id === base.id)) versions.push({ id: base.id, version: base.version, state: base.state, verdict: base.verdict, at: base.at });
  return { ...base, files, comments, versions, commentCount: comments.length };
}

export function parseSessionReview(v: unknown, pending?: unknown): SessionReview | null {
  if (!isObj(v)) return null;
  const id = idOf(v.id);
  if (!id) return null;
  return {
    id,
    title: str(v.title),
    version: Math.max(1, num(v.version, 1)),
    files: num(v.files, Array.isArray(v.files) ? v.files.length : 1),
    audio: Math.max(0, num(v.audio)),
    agent: agentOf(v.agent),
    since: str(v.since),
    waiting: v.waiting !== false,
    pending: Math.max(1, num(pending, 1)),
  };
}

export function parseReviewEvent(v: unknown): ReviewEvent | null {
  if (!isObj(v)) return null;
  const id = idOf(v.id);
  if (!id) return null;
  return { id, thread: idOf(v.thread) || id, version: num(v.version, 1), session_id: typeof v.session_id === 'string' && v.session_id ? v.session_id : null, host: str(v.host), title: str(v.title), state: stateOf(v.state) };
}

// ---- where a pending review shows ---------------------------------------------------------

/** The ids of the sessions that have a card: every session the hub lists except ended ones. */
export function cardSessionIds(sessions: ReadonlyArray<{ id: string; status: string }>): Set<string> {
  return new Set(sessions.filter((s) => s.status !== 'ended').map((s) => s.id));
}

/**
 * The pending reviews that must be shown by themselves in Needs you: no session, a session the
 * hub no longer lists, or one that has ended (a review outlives its session, and an ended
 * session has no card to carry it). Seen on fyre, 18 December 2026: such a review was counted
 * but shown nowhere in the bar.
 */
export function loneReviewsOf(list: ReviewItem[], cardIds: ReadonlySet<string>): ReviewItem[] {
  return list.filter((r) => r.state === 'pending' && !(r.session_id && cardIds.has(r.session_id)));
}

// ---- words -------------------------------------------------------------------------------

export function stateWords(r: Pick<ReviewItem, 'state' | 'verdict' | 'reason'>): string {
  if (r.state === 'pending') return 'waiting for you';
  if (r.state === 'gone') return r.reason === 'dismissed' ? 'dismissed' : 'withdrawn';
  return r.verdict === 'approved' ? 'approved' : r.verdict === 'rejected' ? 'rejected' : 'changes requested';
}

export function goneWords(reason: string): string {
  switch (reason) {
    case 'dismissed':
      return 'This review was dismissed without a verdict.';
    case 'cancelled':
      return 'The session stopped waiting for this review (the call was cancelled).';
    default:
      return 'This review is no longer open' + (reason ? ` (${reason}).` : '.');
  }
}

/** File tab label: its label, else its file name. */
export function fileLabel(f: Pick<ReviewFileMeta, 'label' | 'path'>): string {
  if (f.label) return f.label;
  const parts = f.path.split(/[\\/]/);
  return parts[parts.length - 1] || f.path;
}

/** "<who> asks you to check": the role (the editor), else the agent type, else "The agent". */
export function askerWords(r: Pick<ReviewItem, 'role' | 'label' | 'agent'>): string {
  const role = r.role || (r.label.includes('/') ? r.label.slice(r.label.indexOf('/') + 1) : '');
  if (role) return `the ${role}`;
  if (r.agent?.type) return `the ${r.agent.type}`;
  return 'the agent';
}

const VERB: Record<Verdict, string> = { approved: 'Approved', changes: 'Changes requested', rejected: 'Rejected' };

export function verdictWord(v: Verdict): string {
  return VERB[v];
}

/**
 * What happens to the marks on the audio, said in the five second countdown so a wrong click can
 * still be undone knowingly: ", with your 2 marks" / ", as it is: your 2 marks ask for nothing".
 */
export function marksCountingWords(v: Verdict, marks: number): string {
  if (marks <= 0) return '';
  const n = marks === 1 ? 'your 1 mark' : `your ${marks} marks`;
  if (v === 'changes') return `, with ${n} as the edit list`;
  if (v === 'approved') return `, as it is: ${n} ask${marks === 1 ? 's' : ''} for no new mix`;
  return `, with ${n} listed`;
}

// ---- drafts --------------------------------------------------------------------------------

/**
 * One file's draft on its way to the hub. `pending`: changed, waiting for the debounce;
 * `saving`: a PUT is out (`again` when it changed meanwhile); `failed`: the last PUT failed.
 */
export interface DraftState {
  status: 'saved' | 'pending' | 'saving' | 'failed';
  again: boolean;
  why: string;
}

export const DRAFT_SAVED: DraftState = { status: 'saved', again: false, why: '' };

export type DraftEvent = { t: 'edit' } | { t: 'send' } | { t: 'ok' } | { t: 'fail'; why: string };

export function draftStep(s: DraftState, e: DraftEvent): DraftState {
  switch (e.t) {
    case 'edit':
      return s.status === 'saving' ? { ...s, again: true } : { status: 'pending', again: false, why: '' };
    case 'send':
      return { status: 'saving', again: false, why: '' };
    case 'ok':
      return s.again ? { status: 'pending', again: false, why: '' } : DRAFT_SAVED;
    case 'fail':
      return { status: 'failed', again: false, why: e.why };
  }
}

/** The header's line for all files together: the worst state wins. */
export function draftWords(states: DraftState[]): { text: string; cls: 'ok' | 'busy' | 'bad' } {
  const bad = states.find((x) => x.status === 'failed');
  if (bad) return { text: `Not saved: ${bad.why}`, cls: 'bad' };
  if (states.some((x) => x.status === 'saving' || x.status === 'pending')) return { text: 'Saving…', cls: 'busy' };
  return { text: 'Saved', cls: 'ok' };
}

export function saveFailure(status: number, body: unknown): string {
  const err = isObj(body) ? str(body.error) : '';
  if (status === 0) return 'the hub cannot be reached';
  if (status === 409) return 'the review is no longer open';
  if (status === 413 || err === 'too_large') return 'the file is over 1 MB';
  if (status === 401) return 'signed out';
  return `the hub answered ${status}${err ? ` (${err})` : ''}`;
}

// ---- the verdict, with five seconds to undo --------------------------------------------------

export const UNDO_MS = 5000;

export type VerdictState =
  | { phase: 'idle'; error: string }
  | { phase: 'counting'; verdict: Verdict; note: string; deadline: number }
  | { phase: 'sending'; verdict: Verdict; note: string }
  | { phase: 'sent'; verdict: Verdict; text: string }
  | { phase: 'final'; text: string };

export const VERDICT_IDLE: VerdictState = { phase: 'idle', error: '' };

export type VerdictEvent =
  | { t: 'choose'; verdict: Verdict; note: string; now: number }
  | { t: 'undo' }
  | { t: 'tick'; now: number }
  | { t: 'leave' }
  | { t: 'result'; status: number; body: unknown; host: string; waiting: boolean };

/** One step. `post` is true when the caller must now send the verdict (exactly once). */
export function verdictStep(s: VerdictState, e: VerdictEvent): { state: VerdictState; post: boolean } {
  const same = { state: s, post: false };
  switch (e.t) {
    case 'choose':
      if (s.phase !== 'idle') return same;
      return { state: { phase: 'counting', verdict: e.verdict, note: e.note, deadline: e.now + UNDO_MS }, post: false };
    case 'undo':
      return s.phase === 'counting' ? { state: VERDICT_IDLE, post: false } : same;
    case 'tick':
      if (s.phase !== 'counting' || e.now < s.deadline) return same;
      return { state: { phase: 'sending', verdict: s.verdict, note: s.note }, post: true };
    case 'leave':
      if (s.phase !== 'counting') return same;
      return { state: { phase: 'sending', verdict: s.verdict, note: s.note }, post: true };
    case 'result': {
      if (s.phase !== 'sending') return same;
      if (e.status === 200 || e.status === 201 || e.status === 204) {
        const b = isObj(e.body) ? e.body : {};
        // `delivered` is the fact (a held poll took the verdict); `waiting` is only "a poll came in the last 90 s".
        const waiting = typeof b.delivered === 'boolean' ? b.delivered : typeof b.waiting === 'boolean' ? b.waiting : e.waiting;
        const head = `${VERB[s.verdict]}.`;
        return { state: { phase: 'sent', verdict: s.verdict, text: waiting ? `${head} Sent to the session on ${e.host}.` : `${head} The session will get it when it next checks.` }, post: false };
      }
      if (e.status === 409) return { state: { phase: 'final', text: 'Already answered.' }, post: false };
      if (e.status === 410) return { state: { phase: 'final', text: 'This review is no longer open.' }, post: false };
      const err = isObj(e.body) ? str(e.body.error) : '';
      const why = e.status === 0 ? 'Could not reach the hub. Nothing was sent.' : e.status === 401 ? 'Signed out. Sign in, then send it again.' : `The hub answered ${e.status}${err ? ` (${err})` : ''}. Nothing was sent.`;
      return { state: { phase: 'idle', error: why }, post: false };
    }
  }
}

/** Seconds left, for "Sending to fyre in 4 s". */
export function secondsLeft(s: VerdictState, now: number): number {
  return s.phase === 'counting' ? Math.max(0, Math.ceil((s.deadline - now) / 1000)) : 0;
}

/** The body of `POST /api/reviews/<id>/verdict`. */
export function verdictBody(verdict: Verdict, note: string): { verdict: Verdict; note: string } {
  return { verdict, note: note.trim().slice(0, 4000) };
}

// ---- the address ---------------------------------------------------------------------------

/** `#review=<id>` → the id, else null. */
export function reviewFromHash(hash: string): string | null {
  const m = /^#review=([^&]+)/.exec(hash);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]) || null;
  } catch {
    return null;
  }
}

export function hashFor(id: string): string {
  return '#review=' + encodeURIComponent(id);
}
