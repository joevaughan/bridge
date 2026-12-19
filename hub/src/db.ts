import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Session, HostSeen, ENDED_DROP_MS, EVENT_RETAIN_MS } from './state';
import type { NewTransition, Transition } from './timeline';

export const RAW_MAX = 16 * 1024;

export type TokenKind = 'own' | 'shared' | 'none';

export interface HostAuth {
  host: string;
  token: TokenKind;
  shared_uses: number;
}

/** 1.3: one audit row per terminal open, keys change and close. Never terminal data. */
export interface TerminalLogRow {
  ts: string;
  username: string;
  host: string;
  tmux: string;
  term: string;
  action: 'open' | 'keys_on' | 'keys_off' | 'close';
  detail: string;
}

/** 2.1: one audit row per decision (PHASE2.md section 4). Never answers or messages; summary at most 500 characters. */
export interface DecisionLogRow {
  ts: string;
  username: string;
  host: string;
  session_id: string;
  agent_id: string | null;
  tool: string;
  summary: string;
  behavior: 'allow' | 'deny';
  always_rule: string | null;
  outcome: 'delivered' | 'not_delivered';
}

/** 2.2 (PHASE2.md section 9): what an agent reported. Text is stored (decided), never logged. */
export interface ReportRow {
  seq: number;
  id: string;
  host: string;
  session_id: string | null;
  label: string;
  cwd: string;
  tool_use_id: string | null;
  agent_id: string | null;
  agent_type: string | null;
  kind: 'done' | 'review' | 'blocked' | 'progress';
  title: string;
  summary: string;
  /** JSON array of {path, what}. */
  artifacts: string;
  next: string | null;
  created_at: string;
  read_at: string | null;
  read_by: string | null;
  /** A blocked report no longer keeps its session in "needing you" (a new prompt arrived). */
  cleared: number;
}

/** 2.2: a question an agent asked. */
export interface AskRow {
  id: string;
  host: string;
  session_id: string | null;
  label: string;
  cwd: string;
  tool_use_id: string | null;
  agent_id: string | null;
  agent_type: string | null;
  question: string;
  context: string;
  /** JSON array of {label, description}, or null. */
  options: string | null;
  state: 'pending' | 'answered' | 'gone';
  reason: string | null;
  created_at: string;
  ended_at: string | null;
  answer_text: string | null;
  answer_option: number | null;
  answered_by: string | null;
  answered_at: string | null;
  delivered: number;
  delivered_at: string | null;
  /** 4.1: `controller` when the controller answered; null for a person (and every row before 4.1). */
  answered_actor?: string | null;
  /** 4.1b: the attachments line added after the answer text the asking session receives. */
  answer_line?: string | null;
}

/** 2.3: a session started from the Bridge. Never the prompt's text: its length only. */
export interface LaunchRow {
  id: string;
  created_at: string;
  updated_at: string;
  username: string;
  host: string;
  cwd: string;
  mode: string;
  label: string;
  project: string | null;
  prompt_length: number;
  session_id: string | null;
  tmux: string | null;
  pane: string | null;
  state: string;
  code: string | null;
  trust_by: string | null;
  linked_at: string | null;
  /** fyre: `unverified` (from the agent), `verified` (the hub's check at the first hook event), or null. */
  folder: string | null;
  /** 4.1: `controller` for a launch the controller made; null for a person's. */
  actor?: string | null;
}

/** 4.1 (PHASE4.md 3.4): one row per act of the controller and per pause, resume and chat message. */
export interface ControlLogRow {
  id: number;
  ts: string;
  action: string;
  host: string | null;
  session_id: string | null;
  target: string | null;
  outcome: string;
  /** For launch, prompt and answer: the text sent (at most 8,000 characters). Never logged. */
  text: string | null;
  /** 1 when the act counts against its hourly limit (it got past the pause and the limit). */
  counted: number;
  /** A person's username for pause, resume and chat_in; `controller` otherwise. */
  by: string;
  /** JSON of what the activity list shows beside it (limit, project, role, label, cwd, option, option_label). */
  extra?: string | null;
}

/** 4.1 (PHASE4.md 4.1): a chat message between Joe and the controller's session. */
export interface ChatRow {
  seq: number;
  id: string;
  sender: 'joe' | 'controller';
  text: string;
  at: string;
  state: string | null;
  code: string | null;
  host: string | null;
  session_id: string | null;
  reply_to: string | null;
  by: string | null;
  delivered_at: string | null;
  answered_at: string | null;
  /** 4.1b: the attachments line typed after his text (null without attachments). */
  line?: string | null;
}

/** 4.1b (PHASE4.md 15): a file a person attached. Bytes at `<DATA_DIR>/attachments/<id>`. */
export interface AttachmentRow {
  id: string;
  by: string;
  name: string;
  size: number;
  /** As declared by the browser (at most 100 characters). */
  declared_type: string;
  /** The sniffed image type, or null. */
  image_type: string | null;
  sha256: string;
  /** `staged` (the person's, no session yet), `sending` (a send is under way), `bound` (to a host and session). */
  state: 'staged' | 'sending' | 'bound';
  host: string | null;
  session_id: string | null;
  /** What carried it: `chat`, `prompt`, `answer`, `launch`; and that thing's id (a transition id for `prompt`). */
  ref_kind: string | null;
  ref_id: string | null;
  created_at: string;
  sent_at: string | null;
  fetched_at: string | null;
}

/** 4.1: the controller's record and chat are kept 30 days. */
export const CONTROL_RETAIN_MS = 30 * 24 * 60 * 60 * 1000;

/** 2.3: one row per steering request. Never the prompt's text. */
export interface SteerLogRow {
  ts: string;
  username: string;
  host: string;
  session_id: string;
  action: 'prompt' | 'interrupt' | 'end' | 'mode' | 'launch';
  outcome: string;
  detail: string;
  prompt_length: number | null;
}

/** 3.1 (PHASE3.md 3.2): a review. Text is stored (decided); never logged. */
export interface ReviewRow {
  seq: number;
  id: string;
  thread: string;
  version: number;
  host: string;
  session_id: string | null;
  label: string;
  cwd: string;
  tool_use_id: string | null;
  agent_id: string | null;
  agent_type: string | null;
  title: string;
  ask: string;
  /** 3.2: `uploading` until every needed audio file has arrived; never shown to a person. */
  state: 'uploading' | 'pending' | 'answered' | 'gone';
  reason: string | null;
  waiting: number;
  verdict: 'approved' | 'changes' | 'rejected' | null;
  note: string | null;
  created_at: string;
  answered_at: string | null;
  answered_by: string | null;
  delivered_at: string | null;
  dismissed_at: string | null;
  dismissed_by: string | null;
  /** 3.2: when it was answered or went (audio is removed 30 days after). Null on 3.1 rows. */
  closed_at: string | null;
}

export interface ReviewFileRow {
  review: string;
  position: number;
  path: string;
  label: string | null;
  sha256: string;
  bytes: number;
  eol: 'lf' | 'crlf' | 'mixed';
  /** Empty for an audio file. */
  text: string;
  edited_text: string | null;
  edited_at: string | null;
  /** 3.2 (PHASE3.md 10.3). 3.1 rows are `text` with the rest null. */
  kind: 'text' | 'audio';
  format: string | null;
  duration: number | null;
  /** JSON of `{"v":1,"n":2000,"min","max"}`. */
  peaks: string | null;
  /** JSON array of cues, sorted by start. */
  timeline: string | null;
  /** Audio only: `needed` (not yet uploaded), `held` (stored), `pruned` (removed). */
  content: 'needed' | 'held' | 'pruned' | null;
  /** Audio only: `<review id>/<position>.<format>` under the store, made only from checked values. */
  store_name: string | null;
}

/** 3.2 (PHASE3.md 10.2): an edit on an audio file. Line kinds carry the cue's index, id, start and end. */
export interface ReviewEditRow {
  id: string;
  review: string;
  position: number;
  kind: string;
  start_s: number;
  end_s: number;
  cue: number | null;
  cue_id: string | null;
  text: string | null;
  created_at: string;
  updated_at: string;
  by: string;
}

/** 3.2 (PHASE3.md 10.3): audio is removed 30 days after its review was answered or went. */
export const REVIEW_AUDIO_RETAIN_MS = 30 * 24 * 60 * 60 * 1000;

/** `start`/`end` are UTF-16 code unit offsets into the submitted text (as a JavaScript string), end exclusive. */
export interface ReviewCommentRow {
  id: string;
  review: string;
  path: string;
  start_off: number;
  end_off: number;
  line: number;
  quote: string;
  text: string;
  created_at: string;
  updated_at: string;
  by: string;
}

/** Reviews are kept 90 days from `created_at` (PHASE3.md 3.2); a pending one never goes. */
export const REVIEW_RETAIN_MS = 90 * 24 * 60 * 60 * 1000;

/** Reports and questions are kept 30 days (PHASE2.md 2.2 decisions). */
export const ASK_REPORT_RETAIN_MS = 30 * 24 * 60 * 60 * 1000;

/** Terminal (and decision) audit rows are kept longer than events. */
export const TERMINAL_LOG_RETAIN_MS = 90 * 24 * 60 * 60 * 1000;

export interface AuthSessionRow {
  hash: string;
  sub: string;
  username: string;
  name: string;
  email: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
}

function tokenKind(v: unknown): TokenKind {
  return v === 'own' || v === 'shared' ? v : 'none';
}

const COLS = [
  'id', 'host', 'label', 'project', 'role', 'cwd', 'title', 'model', 'permission_mode',
  'status', 'status_since', 'detail', 'last_prompt', 'idle', 'subagents',
  'started_at', 'last_event_at', 'ended_at', 'end_reason', 'need_kind', 'need_tool', 'need_agent', 'need_options',
] as const;

function parseOptions(v: unknown): string[] {
  if (typeof v !== 'string') return [];
  try {
    const a: unknown = JSON.parse(v);
    return Array.isArray(a) ? a.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export class Store {
  private db: DatabaseSync;
  private upsert;
  private insertEvent;
  private upsertHost;
  private insertTransition;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, 'bridge.db'));
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        host TEXT NOT NULL, label TEXT NOT NULL, project TEXT NOT NULL, role TEXT NOT NULL,
        cwd TEXT NOT NULL, title TEXT NOT NULL, model TEXT NOT NULL, permission_mode TEXT NOT NULL,
        status TEXT NOT NULL, status_since TEXT NOT NULL, detail TEXT NOT NULL,
        last_prompt TEXT NOT NULL, idle INTEGER NOT NULL, subagents INTEGER NOT NULL,
        started_at TEXT NOT NULL, last_event_at TEXT NOT NULL, ended_at TEXT, end_reason TEXT,
        need_kind TEXT NOT NULL DEFAULT '', need_tool TEXT NOT NULL DEFAULT '',
        need_agent TEXT NOT NULL DEFAULT '',
        need_options TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL, session_id TEXT NOT NULL, host TEXT NOT NULL,
        event TEXT NOT NULL, raw TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
      CREATE INDEX IF NOT EXISTS events_session ON events (session_id, ts);
      CREATE TABLE IF NOT EXISTS hosts (
        host TEXT PRIMARY KEY, last_seen TEXT NOT NULL, last_kind TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS transitions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL, session_id TEXT NOT NULL, host TEXT NOT NULL,
        from_status TEXT NOT NULL, to_status TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS transitions_ts ON transitions (ts);
      CREATE TABLE IF NOT EXISTS auth_sessions (
        hash TEXT PRIMARY KEY,
        sub TEXT NOT NULL, username TEXT NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL,
        created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, expires_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS terminal_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL, username TEXT NOT NULL, host TEXT NOT NULL, tmux TEXT NOT NULL,
        term TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS terminal_log_ts ON terminal_log (ts);
      CREATE TABLE IF NOT EXISTS decision_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL, username TEXT NOT NULL, host TEXT NOT NULL, session_id TEXT NOT NULL,
        agent_id TEXT, tool TEXT NOT NULL, summary TEXT NOT NULL, behavior TEXT NOT NULL,
        always_rule TEXT, outcome TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS decision_log_ts ON decision_log (ts);
      CREATE TABLE IF NOT EXISTS reports (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE, host TEXT NOT NULL, session_id TEXT, label TEXT NOT NULL, cwd TEXT NOT NULL,
        tool_use_id TEXT, agent_id TEXT, agent_type TEXT,
        kind TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, artifacts TEXT NOT NULL, next TEXT,
        created_at TEXT NOT NULL, read_at TEXT, read_by TEXT, cleared INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS reports_session ON reports (host, session_id, seq);
      CREATE INDEX IF NOT EXISTS reports_created ON reports (created_at);
      CREATE TABLE IF NOT EXISTS asks (
        id TEXT PRIMARY KEY, host TEXT NOT NULL, session_id TEXT, label TEXT NOT NULL, cwd TEXT NOT NULL,
        tool_use_id TEXT, agent_id TEXT, agent_type TEXT,
        question TEXT NOT NULL, context TEXT NOT NULL, options TEXT,
        state TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL, ended_at TEXT,
        answer_text TEXT, answer_option INTEGER, answered_by TEXT, answered_at TEXT,
        delivered INTEGER NOT NULL DEFAULT 0, delivered_at TEXT
      );
      CREATE INDEX IF NOT EXISTS asks_state ON asks (state);
      CREATE INDEX IF NOT EXISTS asks_created ON asks (created_at);
      CREATE TABLE IF NOT EXISTS session_panes (
        session_id TEXT PRIMARY KEY, host TEXT NOT NULL, pane TEXT NOT NULL, socket TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS host_folders (
        host TEXT NOT NULL, cwd TEXT NOT NULL, last_seen TEXT NOT NULL, PRIMARY KEY (host, cwd)
      );
      CREATE TABLE IF NOT EXISTS launches (
        id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, username TEXT NOT NULL,
        host TEXT NOT NULL, cwd TEXT NOT NULL, mode TEXT NOT NULL, label TEXT NOT NULL, project TEXT,
        prompt_length INTEGER NOT NULL, session_id TEXT, tmux TEXT, pane TEXT,
        state TEXT NOT NULL, code TEXT, trust_by TEXT, linked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS launches_created ON launches (created_at);
      CREATE TABLE IF NOT EXISTS steer_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL, username TEXT NOT NULL, host TEXT NOT NULL, session_id TEXT NOT NULL,
        action TEXT NOT NULL, outcome TEXT NOT NULL, detail TEXT NOT NULL, prompt_length INTEGER
      );
      CREATE INDEX IF NOT EXISTS steer_log_ts ON steer_log (ts);
      CREATE TABLE IF NOT EXISTS reviews (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE, thread TEXT NOT NULL, version INTEGER NOT NULL,
        host TEXT NOT NULL, session_id TEXT, label TEXT NOT NULL, cwd TEXT NOT NULL,
        tool_use_id TEXT, agent_id TEXT, agent_type TEXT,
        title TEXT NOT NULL, ask TEXT NOT NULL,
        state TEXT NOT NULL, reason TEXT, waiting INTEGER NOT NULL DEFAULT 0,
        verdict TEXT, note TEXT, created_at TEXT NOT NULL, answered_at TEXT, answered_by TEXT,
        delivered_at TEXT, dismissed_at TEXT, dismissed_by TEXT
      );
      CREATE INDEX IF NOT EXISTS reviews_thread ON reviews (thread, version);
      CREATE INDEX IF NOT EXISTS reviews_state ON reviews (state);
      CREATE INDEX IF NOT EXISTS reviews_created ON reviews (created_at);
      CREATE TABLE IF NOT EXISTS review_files (
        review TEXT NOT NULL, position INTEGER NOT NULL, path TEXT NOT NULL, label TEXT,
        sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, eol TEXT NOT NULL, text TEXT NOT NULL,
        edited_text TEXT, edited_at TEXT,
        PRIMARY KEY (review, position)
      );
      CREATE TABLE IF NOT EXISTS review_comments (
        id TEXT PRIMARY KEY, review TEXT NOT NULL, path TEXT NOT NULL,
        start_off INTEGER NOT NULL, end_off INTEGER NOT NULL, line INTEGER NOT NULL,
        quote TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, by TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS review_comments_review ON review_comments (review);
    `);
    // 4.1 (PHASE4.md 3.4, 4.1): the controller's record, its state (pause, the marked session) and chat.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS control_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL, action TEXT NOT NULL, host TEXT, session_id TEXT, target TEXT,
        outcome TEXT NOT NULL, text TEXT, counted INTEGER NOT NULL DEFAULT 0, by TEXT NOT NULL DEFAULT 'controller'
      );
      CREATE INDEX IF NOT EXISTS control_log_ts ON control_log (ts);
      CREATE TABLE IF NOT EXISTS controller_state (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS chat_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE, sender TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL,
        state TEXT, code TEXT, host TEXT, session_id TEXT, reply_to TEXT, by TEXT,
        delivered_at TEXT, answered_at TEXT
      );
      CREATE INDEX IF NOT EXISTS chat_messages_at ON chat_messages (at);
    `);
    const acols = this.db.prepare('PRAGMA table_info(asks)').all() as Array<{ name: string }>;
    if (!acols.some((c) => c.name === 'answered_actor')) this.db.exec('ALTER TABLE asks ADD COLUMN answered_actor TEXT');
    const lacols = this.db.prepare('PRAGMA table_info(launches)').all() as Array<{ name: string }>;
    if (!lacols.some((c) => c.name === 'actor')) this.db.exec('ALTER TABLE launches ADD COLUMN actor TEXT');
    // 4.1b: attachments.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY, by TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL,
        declared_type TEXT NOT NULL, image_type TEXT, sha256 TEXT NOT NULL, state TEXT NOT NULL,
        host TEXT, session_id TEXT, ref_kind TEXT, ref_id TEXT,
        created_at TEXT NOT NULL, sent_at TEXT, fetched_at TEXT
      );
      CREATE INDEX IF NOT EXISTS attachments_session ON attachments (host, session_id);
      CREATE INDEX IF NOT EXISTS attachments_ref ON attachments (ref_kind, ref_id);
    `);
    const chcols = this.db.prepare('PRAGMA table_info(chat_messages)').all() as Array<{ name: string }>;
    if (!chcols.some((c) => c.name === 'line')) this.db.exec('ALTER TABLE chat_messages ADD COLUMN line TEXT');
    const ascols = this.db.prepare('PRAGMA table_info(asks)').all() as Array<{ name: string }>;
    if (!ascols.some((c) => c.name === 'answer_line')) this.db.exec('ALTER TABLE asks ADD COLUMN answer_line TEXT');
    const ccols = this.db.prepare('PRAGMA table_info(control_log)').all() as Array<{ name: string }>;
    if (!ccols.some((c) => c.name === 'extra')) this.db.exec('ALTER TABLE control_log ADD COLUMN extra TEXT');
    const tcols = this.db.prepare('PRAGMA table_info(transitions)').all() as Array<{ name: string }>;
    if (!tcols.some((c) => c.name === 'by')) this.db.exec('ALTER TABLE transitions ADD COLUMN by TEXT');
    const cols = this.db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'need_agent')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN need_agent TEXT NOT NULL DEFAULT ''");
    }
    if (!cols.some((c) => c.name === 'need_options')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN need_options TEXT NOT NULL DEFAULT '[]'");
    }
    // fyre: whether a launch's folder was checked.
    const lcols = this.db.prepare('PRAGMA table_info(launches)').all() as Array<{ name: string }>;
    if (!lcols.some((c) => c.name === 'folder')) this.db.exec('ALTER TABLE launches ADD COLUMN folder TEXT');
    // fyre (psmux): the session name beside the pane.
    const pcols = this.db.prepare('PRAGMA table_info(session_panes)').all() as Array<{ name: string }>;
    if (!pcols.some((c) => c.name === 'session')) this.db.exec('ALTER TABLE session_panes ADD COLUMN session TEXT');
    // 1.2: how each host's latest event was authenticated, and how often it used the shared token.
    const hcols = this.db.prepare('PRAGMA table_info(hosts)').all() as Array<{ name: string }>;
    if (!hcols.some((c) => c.name === 'token')) {
      this.db.exec("ALTER TABLE hosts ADD COLUMN token TEXT NOT NULL DEFAULT 'none'");
    }
    if (!hcols.some((c) => c.name === 'shared_uses')) {
      this.db.exec('ALTER TABLE hosts ADD COLUMN shared_uses INTEGER NOT NULL DEFAULT 0');
    }
    // 3.2 (PHASE3.md 10.3): audio files in a review. A 3.1 database is migrated in place: its rows are text.
    const rfcols = this.db.prepare('PRAGMA table_info(review_files)').all() as Array<{ name: string }>;
    const addRf = (name: string, def: string) => {
      if (!rfcols.some((c) => c.name === name)) this.db.exec(`ALTER TABLE review_files ADD COLUMN ${name} ${def}`);
    };
    addRf('kind', "TEXT NOT NULL DEFAULT 'text'");
    addRf('format', 'TEXT');
    addRf('duration', 'REAL');
    addRf('peaks', 'TEXT');
    addRf('timeline', 'TEXT');
    addRf('content', 'TEXT');
    addRf('store_name', 'TEXT');
    const rvcols = this.db.prepare('PRAGMA table_info(reviews)').all() as Array<{ name: string }>;
    if (!rvcols.some((c) => c.name === 'closed_at')) this.db.exec('ALTER TABLE reviews ADD COLUMN closed_at TEXT');
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS review_files_sha ON review_files (sha256);
      CREATE INDEX IF NOT EXISTS review_files_store ON review_files (store_name);
      CREATE TABLE IF NOT EXISTS review_edits (
        id TEXT PRIMARY KEY, review TEXT NOT NULL, position INTEGER NOT NULL, kind TEXT NOT NULL,
        start_s REAL NOT NULL, end_s REAL NOT NULL, cue INTEGER, cue_id TEXT, text TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, by TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS review_edits_review ON review_edits (review);
    `);
    this.upsert = this.db.prepare(
      `INSERT OR REPLACE INTO sessions (${COLS.join(',')}) VALUES (${COLS.map(() => '?').join(',')})`,
    );
    this.insertEvent = this.db.prepare(
      'INSERT INTO events (ts, session_id, host, event, raw) VALUES (?, ?, ?, ?, ?)',
    );
    this.upsertHost = this.db.prepare(
      'INSERT OR REPLACE INTO hosts (host, last_seen, last_kind, token, shared_uses) VALUES (?, ?, ?, ?, ?)',
    );
    this.insertTransition = this.db.prepare(
      'INSERT INTO transitions (ts, session_id, host, from_status, to_status, kind, summary, by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
  }

  loadHosts(): HostSeen[] {
    return this.db.prepare('SELECT host, last_seen, last_kind FROM hosts').all() as unknown as HostSeen[];
  }

  /** 1.2: per host, how its latest event was authenticated (`own`, `shared`, `none`). */
  loadHostAuth(): HostAuth[] {
    const rows = this.db.prepare('SELECT host, token, shared_uses FROM hosts').all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({ host: String(r.host), token: tokenKind(r.token), shared_uses: Number(r.shared_uses) || 0 }));
  }

  saveHost(h: HostSeen, auth: Omit<HostAuth, 'host'> = { token: 'none', shared_uses: 0 }): void {
    this.upsertHost.run(h.host, h.last_seen, h.last_kind, auth.token, auth.shared_uses);
  }

  // ---- 1.2: sign-in sessions (only the SHA-256 of the cookie value is stored) ----

  createAuthSession(row: AuthSessionRow): void {
    this.db
      .prepare(
        'INSERT INTO auth_sessions (hash, sub, username, name, email, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(row.hash, row.sub, row.username, row.name, row.email, row.created_at, row.last_seen_at, row.expires_at);
  }

  getAuthSession(hash: string): AuthSessionRow | null {
    const r = this.db.prepare('SELECT * FROM auth_sessions WHERE hash = ?').get(hash) as AuthSessionRow | undefined;
    return r ?? null;
  }

  touchAuthSession(hash: string, lastSeen: string): void {
    this.db.prepare('UPDATE auth_sessions SET last_seen_at = ? WHERE hash = ?').run(lastSeen, hash);
  }

  deleteAuthSession(hash: string): void {
    this.db.prepare('DELETE FROM auth_sessions WHERE hash = ?').run(hash);
  }

  /** Deletes sessions past their absolute end or idle for longer than `idleMs`. Returns how many. */
  pruneAuthSessions(nowMs: number, idleMs: number): number {
    const r = this.db
      .prepare('DELETE FROM auth_sessions WHERE expires_at <= ? OR last_seen_at <= ?')
      .run(new Date(nowMs).toISOString(), new Date(nowMs - idleMs).toISOString());
    return Number(r.changes);
  }

  countAuthSessions(): number {
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get() as { n: number | bigint };
    return Number(r.n);
  }

  // ---- 1.3: terminal audit ----

  addTerminalLog(r: TerminalLogRow): void {
    this.db
      .prepare('INSERT INTO terminal_log (ts, username, host, tmux, term, action, detail) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(r.ts, r.username, r.host, r.tmux, r.term, r.action, r.detail);
  }

  /** Newest first. */
  listTerminalLog(limit: number): TerminalLogRow[] {
    return this.db
      .prepare('SELECT ts, username, host, tmux, term, action, detail FROM terminal_log ORDER BY id DESC LIMIT ?')
      .all(limit) as unknown as TerminalLogRow[];
  }

  // ---- 2.1: decision audit ----

  addDecisionLog(r: DecisionLogRow): void {
    this.db
      .prepare(
        'INSERT INTO decision_log (ts, username, host, session_id, agent_id, tool, summary, behavior, always_rule, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(r.ts, r.username, r.host, r.session_id, r.agent_id, r.tool, r.summary, r.behavior, r.always_rule, r.outcome);
  }

  /** Newest first. */
  listDecisionLog(limit: number): DecisionLogRow[] {
    return this.db
      .prepare('SELECT ts, username, host, session_id, agent_id, tool, summary, behavior, always_rule, outcome FROM decision_log ORDER BY id DESC LIMIT ?')
      .all(limit) as unknown as DecisionLogRow[];
  }

  // ---- 2.2: reports ----

  addReport(r: Omit<ReportRow, 'seq' | 'read_at' | 'read_by' | 'cleared'>): void {
    this.db
      .prepare(
        'INSERT INTO reports (id, host, session_id, label, cwd, tool_use_id, agent_id, agent_type, kind, title, summary, artifacts, next, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(r.id, r.host, r.session_id, r.label, r.cwd, r.tool_use_id, r.agent_id, r.agent_type, r.kind, r.title, r.summary, r.artifacts, r.next, r.created_at);
  }

  getReport(id: string): ReportRow | null {
    return (this.db.prepare('SELECT * FROM reports WHERE id = ?').get(id) as unknown as ReportRow | undefined) ?? null;
  }

  /** Newest first. `beforeSeq` exclusive. */
  listReports(o: { limit: number; beforeSeq?: number; sessionId?: string; kind?: string }): ReportRow[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (o.beforeSeq !== undefined) {
      where.push('seq < ?');
      args.push(o.beforeSeq);
    }
    if (o.sessionId !== undefined) {
      where.push('session_id = ?');
      args.push(o.sessionId);
    }
    if (o.kind !== undefined) {
      where.push('kind = ?');
      args.push(o.kind);
    }
    args.push(o.limit);
    return this.db
      .prepare(`SELECT * FROM reports ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY seq DESC LIMIT ?`)
      .all(...args) as unknown as ReportRow[];
  }

  countReportsSince(host: string, sessionId: string | null, sinceIso: string): number {
    const r = this.db
      .prepare('SELECT COUNT(*) AS n FROM reports WHERE host = ? AND session_id IS ? AND created_at > ?')
      .get(host, sessionId, sinceIso) as { n: number | bigint };
    return Number(r.n);
  }

  /** Marks one report read. Returns whether it changed. */
  readReport(id: string, at: string, by: string): boolean {
    return Number(this.db.prepare('UPDATE reports SET read_at = ?, read_by = ? WHERE id = ? AND read_at IS NULL').run(at, by, id).changes) > 0;
  }

  /** Removes one report for good. Returns whether it was there. */
  deleteReport(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM reports WHERE id = ?').run(id).changes) > 0;
  }

  readAllReports(at: string, by: string): number {
    return Number(this.db.prepare('UPDATE reports SET read_at = ?, read_by = ? WHERE read_at IS NULL').run(at, by).changes);
  }

  /** A new prompt in the session: its blocked reports stop keeping it in "needing you". */
  clearBlocked(host: string, sessionId: string): number {
    return Number(
      this.db.prepare("UPDATE reports SET cleared = 1 WHERE host = ? AND session_id = ? AND kind = 'blocked' AND cleared = 0").run(host, sessionId).changes,
    );
  }

  setReportAgent(id: string, agentId: string, agentType: string | null): void {
    this.db.prepare('UPDATE reports SET agent_id = ?, agent_type = ? WHERE id = ?').run(agentId, agentType, id);
  }

  /** The latest report of every session, and every unread, uncleared blocked report. */
  reportState(): { latest: ReportRow[]; blocked: ReportRow[] } {
    const latest = this.db
      .prepare('SELECT r.* FROM reports r JOIN (SELECT MAX(seq) AS seq FROM reports WHERE session_id IS NOT NULL GROUP BY host, session_id) m ON r.seq = m.seq')
      .all() as unknown as ReportRow[];
    const blocked = this.db
      .prepare("SELECT * FROM reports WHERE kind = 'blocked' AND read_at IS NULL AND cleared = 0 AND session_id IS NOT NULL")
      .all() as unknown as ReportRow[];
    return { latest, blocked };
  }

  // ---- 2.2: asks ----

  addAsk(a: AskRow): void {
    this.db
      .prepare(
        'INSERT INTO asks (id, host, session_id, label, cwd, tool_use_id, agent_id, agent_type, question, context, options, state, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(a.id, a.host, a.session_id, a.label, a.cwd, a.tool_use_id, a.agent_id, a.agent_type, a.question, a.context, a.options, a.state, a.reason, a.created_at);
  }

  getAsk(id: string): AskRow | null {
    return (this.db.prepare('SELECT * FROM asks WHERE id = ?').get(id) as unknown as AskRow | undefined) ?? null;
  }

  pendingAsks(): AskRow[] {
    return this.db.prepare("SELECT * FROM asks WHERE state = 'pending' ORDER BY created_at").all() as unknown as AskRow[];
  }

  /** Ends a pending ask. Returns whether it was pending. */
  endAsk(id: string, reason: string, at: string): boolean {
    return Number(this.db.prepare("UPDATE asks SET state = 'gone', reason = ?, ended_at = ? WHERE id = ? AND state = 'pending'").run(reason, at, id).changes) > 0;
  }

  /** Stores the answer of a pending ask. Returns false when it was not pending (answered or gone meanwhile). */
  answerAsk(id: string, text: string | null, option: number | null, by: string, at: string, actor: string | null = null, line: string | null = null): boolean {
    return (
      Number(
        this.db
          .prepare("UPDATE asks SET state = 'answered', answer_text = ?, answer_option = ?, answered_by = ?, answered_at = ?, answered_actor = ?, answer_line = ? WHERE id = ? AND state = 'pending'")
          .run(text, option, by, at, actor, line, id).changes,
      ) > 0
    );
  }

  /** 4.1: questions answered since `sinceIso`, newest first. */
  answeredAsks(sinceIso: string, limit: number): AskRow[] {
    return this.db
      .prepare('SELECT * FROM asks WHERE answered_at IS NOT NULL AND answered_at >= ? ORDER BY answered_at DESC LIMIT ?')
      .all(sinceIso, limit) as unknown as AskRow[];
  }

  /** 4.1: unread reports of these kinds, not cleared, oldest first. */
  unreadReports(kinds: string[], limit: number): ReportRow[] {
    return this.db
      .prepare(`SELECT * FROM reports WHERE read_at IS NULL AND cleared = 0 AND kind IN (${kinds.map(() => '?').join(',')}) ORDER BY seq LIMIT ?`)
      .all(...kinds, limit) as unknown as ReportRow[];
  }

  // ---- 4.1: the controller ----

  addControlLog(r: Omit<ControlLogRow, 'id'>): number {
    const x = this.db
      .prepare('INSERT INTO control_log (ts, action, host, session_id, target, outcome, text, counted, by, extra) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(r.ts, r.action, r.host, r.session_id, r.target, r.outcome, r.text, r.counted, r.by, r.extra ?? null);
    return Number(x.lastInsertRowid);
  }

  /** Newest first; `before` an exclusive id. Chat rows (chat_in, chat_out) are left out: chat has its own list. */
  listControlLog(limit: number, before?: number): ControlLogRow[] {
    const chat = "action NOT IN ('chat_in', 'chat_out')";
    return (
      before === undefined
        ? this.db.prepare(`SELECT * FROM control_log WHERE ${chat} ORDER BY id DESC LIMIT ?`).all(limit)
        : this.db.prepare(`SELECT * FROM control_log WHERE ${chat} AND id < ? ORDER BY id DESC LIMIT ?`).all(before, limit)
    ) as unknown as ControlLogRow[];
  }

  /** Every row, oldest first (tests). */
  allControlLog(): ControlLogRow[] {
    return this.db.prepare('SELECT * FROM control_log ORDER BY id').all() as unknown as ControlLogRow[];
  }

  /** Counted acts of these actions since `sinceIso`, oldest first (their times). */
  countedActs(actions: string[], sinceIso: string): string[] {
    return (
      this.db
        .prepare(`SELECT ts FROM control_log WHERE counted = 1 AND ts > ? AND action IN (${actions.map(() => '?').join(',')}) ORDER BY ts`)
        .all(sinceIso, ...actions) as Array<{ ts: string }>
    ).map((r) => r.ts);
  }

  getControllerState(k: string): string | null {
    const r = this.db.prepare('SELECT v FROM controller_state WHERE k = ?').get(k) as { v: string | null } | undefined;
    return r ? r.v : null;
  }

  setControllerState(k: string, v: string | null): void {
    this.db.prepare('INSERT OR REPLACE INTO controller_state (k, v) VALUES (?, ?)').run(k, v);
  }

  /** Launches the controller made (newest first). */
  controllerLaunches(sinceIso: string): LaunchRow[] {
    return this.db.prepare("SELECT * FROM launches WHERE actor = 'controller' AND created_at >= ? ORDER BY created_at DESC").all(sinceIso) as unknown as LaunchRow[];
  }

  setLaunchActor(id: string, actor: string): void {
    this.db.prepare('UPDATE launches SET actor = ? WHERE id = ?').run(actor, id);
  }

  addChat(r: Omit<ChatRow, 'seq'>): void {
    this.db
      .prepare('INSERT INTO chat_messages (id, sender, text, at, state, code, host, session_id, reply_to, by, delivered_at, answered_at, line) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(r.id, r.sender, r.text, r.at, r.state, r.code, r.host, r.session_id, r.reply_to, r.by, r.delivered_at, r.answered_at, r.line ?? null);
  }

  getChat(id: string): ChatRow | null {
    return (this.db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id) as unknown as ChatRow | undefined) ?? null;
  }

  updateChat(id: string, f: Partial<Pick<ChatRow, 'state' | 'code' | 'delivered_at' | 'answered_at'>>): void {
    const keys = Object.keys(f) as Array<keyof typeof f>;
    if (keys.length === 0) return;
    this.db.prepare(`UPDATE chat_messages SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => f[k] ?? null), id);
  }

  /** Newest first; `beforeSeq` exclusive. */
  listChat(limit: number, beforeSeq?: number): ChatRow[] {
    return (
      beforeSeq === undefined
        ? this.db.prepare('SELECT * FROM chat_messages ORDER BY seq DESC LIMIT ?').all(limit)
        : this.db.prepare('SELECT * FROM chat_messages WHERE seq < ? ORDER BY seq DESC LIMIT ?').all(beforeSeq, limit)
    ) as unknown as ChatRow[];
  }

  /** Joe's messages in these states, oldest first. */
  chatInStates(states: string[]): ChatRow[] {
    return this.db
      .prepare(`SELECT * FROM chat_messages WHERE sender = 'joe' AND state IN (${states.map(() => '?').join(',')}) ORDER BY seq`)
      .all(...states) as unknown as ChatRow[];
  }

  // ---- 4.1b: attachments ----

  addAttachment(r: AttachmentRow): void {
    this.db
      .prepare(
        'INSERT INTO attachments (id, by, name, size, declared_type, image_type, sha256, state, host, session_id, ref_kind, ref_id, created_at, sent_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(r.id, r.by, r.name, r.size, r.declared_type, r.image_type, r.sha256, r.state, r.host, r.session_id, r.ref_kind, r.ref_id, r.created_at, r.sent_at, r.fetched_at);
  }

  getAttachment(id: string): AttachmentRow | null {
    return (this.db.prepare('SELECT * FROM attachments WHERE id = ?').get(id) as unknown as AttachmentRow | undefined) ?? null;
  }

  /** staged -> sending for all of `ids` (this person's), or none. */
  reserveAttachments(ids: string[], by: string, refKind: string | null, refId: string | null): boolean {
    this.db.exec('BEGIN');
    try {
      let n = 0;
      const up = this.db.prepare("UPDATE attachments SET state = 'sending', ref_kind = COALESCE(?, ref_kind), ref_id = COALESCE(?, ref_id) WHERE id = ? AND by = ? AND state = 'staged'");
      for (const id of ids) n += Number(up.run(refKind, refId, id, by).changes);
      if (n !== ids.length) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.db.exec('COMMIT');
      return true;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** sending -> staged. */
  releaseAttachments(ids: string[]): void {
    const up = this.db.prepare("UPDATE attachments SET state = 'staged' WHERE id = ? AND state = 'sending'");
    for (const id of ids) up.run(id);
  }

  /** sending -> bound to a host and session. */
  bindAttachments(ids: string[], host: string, sessionId: string, refKind: string, refId: string | null, at: string): void {
    const up = this.db.prepare("UPDATE attachments SET state = 'bound', host = ?, session_id = ?, ref_kind = ?, ref_id = ?, sent_at = ? WHERE id = ? AND state = 'sending'");
    for (const id of ids) up.run(host, sessionId, refKind, refId, at, id);
  }

  setAttachmentsRef(ids: string[], refKind: string, refId: string): void {
    const up = this.db.prepare('UPDATE attachments SET ref_kind = ?, ref_id = ? WHERE id = ?');
    for (const id of ids) up.run(refKind, refId, id);
  }

  attachmentsByRef(refKind: string, refId: string): AttachmentRow[] {
    return this.db.prepare('SELECT * FROM attachments WHERE ref_kind = ? AND ref_id = ? ORDER BY created_at, rowid').all(refKind, refId) as unknown as AttachmentRow[];
  }

  /** Bound to a session of a host, oldest first by when they were sent. */
  sessionAttachments(host: string, sessionId: string): AttachmentRow[] {
    return this.db
      .prepare("SELECT * FROM attachments WHERE state = 'bound' AND host = ? AND session_id = ? ORDER BY sent_at, created_at, rowid")
      .all(host, sessionId) as unknown as AttachmentRow[];
  }

  /** Bound since `sinceIso`, newest first (for the cards). */
  recentBoundAttachments(sinceIso: string, limit: number): AttachmentRow[] {
    return this.db.prepare("SELECT * FROM attachments WHERE state = 'bound' AND sent_at >= ? ORDER BY sent_at DESC, id LIMIT ?").all(sinceIso, limit) as unknown as AttachmentRow[];
  }

  markAttachmentFetched(id: string, at: string): boolean {
    return Number(this.db.prepare('UPDATE attachments SET fetched_at = ? WHERE id = ? AND fetched_at IS NULL').run(at, id).changes) > 0;
  }

  deleteAttachment(id: string): void {
    this.db.prepare('DELETE FROM attachments WHERE id = ?').run(id);
  }

  /** Staged ones uploaded before `stagedBefore`, and any uploaded before `allBefore`. */
  expiredAttachments(stagedBefore: string, allBefore: string): AttachmentRow[] {
    return this.db
      .prepare("SELECT * FROM attachments WHERE (state = 'staged' AND created_at < ?) OR created_at < ?")
      .all(stagedBefore, allBefore) as unknown as AttachmentRow[];
  }

  /** At start: a send cut by a restart leaves its attachments staged. */
  unstickAttachments(): number {
    return Number(this.db.prepare("UPDATE attachments SET state = 'staged' WHERE state = 'sending'").run().changes);
  }

  attachmentIds(): string[] {
    return (this.db.prepare('SELECT id FROM attachments').all() as Array<{ id: string }>).map((r) => r.id);
  }

  attachmentBytes(): number {
    const r = this.db.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM attachments').get() as { n: number | bigint };
    return Number(r.n);
  }

  pruneControl(nowMs: number): void {
    const cutoff = new Date(nowMs - CONTROL_RETAIN_MS).toISOString();
    this.db.prepare('DELETE FROM control_log WHERE ts < ?').run(cutoff);
    this.db.prepare('DELETE FROM chat_messages WHERE at < ?').run(cutoff);
  }

  /** Answered, not yet handed to the server. */
  undeliveredAsks(): AskRow[] {
    return this.db.prepare("SELECT * FROM asks WHERE state = 'answered' AND delivered = 0 ORDER BY answered_at").all() as unknown as AskRow[];
  }

  /** An answered question whose server never came back for the answer: gone, the answer kept, still undelivered. */
  goneUndelivered(id: string, reason: string, at: string): boolean {
    return Number(this.db.prepare("UPDATE asks SET state = 'gone', reason = ?, ended_at = ? WHERE id = ? AND state = 'answered' AND delivered = 0").run(reason, at, id).changes) > 0;
  }

  /** Answers that were never delivered (the question went away first), newest first. */
  lostAnswers(limit: number): AskRow[] {
    return this.db
      .prepare("SELECT * FROM asks WHERE state = 'gone' AND answered_at IS NOT NULL AND delivered = 0 ORDER BY ended_at DESC LIMIT ?")
      .all(limit) as unknown as AskRow[];
  }

  markAskDelivered(id: string, at: string): void {
    this.db.prepare('UPDATE asks SET delivered = 1, delivered_at = ? WHERE id = ? AND delivered = 0').run(at, id);
  }

  setAskAgent(id: string, agentId: string, agentType: string | null): void {
    this.db.prepare('UPDATE asks SET agent_id = ?, agent_type = ? WHERE id = ?').run(agentId, agentType, id);
  }

  // ---- 2.3: panes, folders, launches, steering ----

  setPane(sessionId: string, host: string, pane: string, socket: string | null, at: string, session: string | null = null): void {
    this.db
      .prepare('INSERT OR REPLACE INTO session_panes (session_id, host, pane, socket, updated_at, session) VALUES (?, ?, ?, ?, ?, ?)')
      .run(sessionId, host, pane, socket, at, session);
  }

  clearPane(sessionId: string): void {
    this.db.prepare('DELETE FROM session_panes WHERE session_id = ?').run(sessionId);
  }

  loadPanes(): Array<{ session_id: string; host: string; pane: string; socket: string | null; session: string | null }> {
    return this.db.prepare('SELECT session_id, host, pane, socket, session FROM session_panes').all() as unknown as Array<{
      session_id: string;
      host: string;
      pane: string;
      socket: string | null;
      session: string | null;
    }>;
  }

  seenFolder(host: string, cwd: string, at: string): void {
    this.db.prepare('INSERT INTO host_folders (host, cwd, last_seen) VALUES (?, ?, ?) ON CONFLICT (host, cwd) DO UPDATE SET last_seen = excluded.last_seen').run(host, cwd, at);
  }

  recentFolders(host: string, sinceIso: string, limit: number): Array<{ cwd: string; last_seen: string }> {
    return this.db
      .prepare('SELECT cwd, last_seen FROM host_folders WHERE host = ? AND last_seen >= ? ORDER BY last_seen DESC LIMIT ?')
      .all(host, sinceIso, limit) as unknown as Array<{ cwd: string; last_seen: string }>;
  }

  addLaunch(r: LaunchRow): void {
    this.db
      .prepare(
        'INSERT INTO launches (id, created_at, updated_at, username, host, cwd, mode, label, project, prompt_length, session_id, tmux, pane, state, code, trust_by, linked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(r.id, r.created_at, r.updated_at, r.username, r.host, r.cwd, r.mode, r.label, r.project, r.prompt_length, r.session_id, r.tmux, r.pane, r.state, r.code, r.trust_by, r.linked_at);
  }

  getLaunch(id: string): LaunchRow | null {
    return (this.db.prepare('SELECT * FROM launches WHERE id = ?').get(id) as unknown as LaunchRow | undefined) ?? null;
  }

  launchBySession(sessionId: string): LaunchRow | null {
    return (this.db.prepare('SELECT * FROM launches WHERE session_id = ?').get(sessionId) as unknown as LaunchRow | undefined) ?? null;
  }

  updateLaunch(id: string, f: Partial<Pick<LaunchRow, 'session_id' | 'tmux' | 'pane' | 'state' | 'code' | 'trust_by' | 'linked_at' | 'folder'>>, at: string): void {
    const keys = Object.keys(f) as Array<keyof typeof f>;
    if (keys.length === 0) return;
    this.db
      .prepare(`UPDATE launches SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((k) => (f[k] ?? null) as string | null), at, id);
  }

  listLaunches(limit: number): LaunchRow[] {
    return this.db.prepare('SELECT * FROM launches ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit) as unknown as LaunchRow[];
  }

  /** Launches still on their way (for the hub's start: their host must come back). */
  openLaunches(): LaunchRow[] {
    return this.db.prepare("SELECT * FROM launches WHERE state IN ('starting', 'needs_trust')").all() as unknown as LaunchRow[];
  }

  addSteerLog(r: SteerLogRow): void {
    this.db
      .prepare('INSERT INTO steer_log (ts, username, host, session_id, action, outcome, detail, prompt_length) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(r.ts, r.username, r.host, r.session_id, r.action, r.outcome, r.detail, r.prompt_length);
  }

  listSteerLog(limit: number): SteerLogRow[] {
    return this.db
      .prepare('SELECT ts, username, host, session_id, action, outcome, detail, prompt_length FROM steer_log ORDER BY id DESC LIMIT ?')
      .all(limit) as unknown as SteerLogRow[];
  }

  /** 30 days, like reports and questions. */
  pruneLaunchesSteering(nowMs: number): void {
    const cutoff = new Date(nowMs - ASK_REPORT_RETAIN_MS).toISOString();
    this.db.prepare('DELETE FROM launches WHERE created_at < ?').run(cutoff);
    this.db.prepare('DELETE FROM steer_log WHERE ts < ?').run(cutoff);
    this.db.prepare('DELETE FROM host_folders WHERE last_seen < ?').run(cutoff);
  }

  // ---- 3.1: reviews ----

  addReview(r: Omit<ReviewRow, 'seq' | 'closed_at'>, files: Omit<ReviewFileRow, 'edited_text' | 'edited_at'>[]): void {
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          'INSERT INTO reviews (id, thread, version, host, session_id, label, cwd, tool_use_id, agent_id, agent_type, title, ask, state, reason, waiting, verdict, note, created_at, answered_at, answered_by, delivered_at, dismissed_at, dismissed_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(r.id, r.thread, r.version, r.host, r.session_id, r.label, r.cwd, r.tool_use_id, r.agent_id, r.agent_type, r.title, r.ask, r.state, r.reason, r.waiting, r.verdict, r.note, r.created_at, r.answered_at, r.answered_by, r.delivered_at, r.dismissed_at, r.dismissed_by);
      const ins = this.db.prepare(
        'INSERT INTO review_files (review, position, path, label, sha256, bytes, eol, text, kind, format, duration, peaks, timeline, content, store_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (const f of files) ins.run(f.review, f.position, f.path, f.label, f.sha256, f.bytes, f.eol, f.text, f.kind, f.format, f.duration, f.peaks, f.timeline, f.content, f.store_name);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  getReview(id: string): ReviewRow | null {
    return (this.db.prepare('SELECT * FROM reviews WHERE id = ?').get(id) as unknown as ReviewRow | undefined) ?? null;
  }

  pendingReviews(): ReviewRow[] {
    return this.db.prepare("SELECT * FROM reviews WHERE state = 'pending' ORDER BY seq").all() as unknown as ReviewRow[];
  }

  /** The versions a person may see (not `uploading`). */
  threadVersions(thread: string): ReviewRow[] {
    return this.db.prepare("SELECT * FROM reviews WHERE thread = ? AND state != 'uploading' ORDER BY version, seq").all(thread) as unknown as ReviewRow[];
  }

  maxVersion(thread: string): number {
    const r = this.db.prepare('SELECT MAX(version) AS v FROM reviews WHERE thread = ?').get(thread) as { v: number | bigint | null };
    return Number(r.v ?? 0);
  }

  countReviewsSince(host: string, sessionId: string | null, sinceIso: string): number {
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM reviews WHERE host = ? AND session_id IS ? AND created_at > ?').get(host, sessionId, sinceIso) as { n: number | bigint };
    return Number(r.n);
  }

  /** Newest first, not dismissed. */
  listReviews(o: { limit: number; beforeSeq?: number; pendingOnly: boolean }): ReviewRow[] {
    const where = ['dismissed_at IS NULL', "state != 'uploading'"];
    const args: Array<string | number> = [];
    if (o.pendingOnly) where.push("state = 'pending'");
    if (o.beforeSeq !== undefined) {
      where.push('seq < ?');
      args.push(o.beforeSeq);
    }
    args.push(o.limit);
    return this.db.prepare(`SELECT * FROM reviews WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`).all(...args) as unknown as ReviewRow[];
  }

  /** A host's reviews of one folder that are pending, or answered and not delivered; oldest first. */
  undeliveredReviews(host: string, cwd: string, limit: number): ReviewRow[] {
    return this.db
      .prepare(
        "SELECT * FROM reviews WHERE host = ? AND cwd = ? AND dismissed_at IS NULL AND (state = 'pending' OR (state = 'answered' AND delivered_at IS NULL)) ORDER BY seq LIMIT ?",
      )
      .all(host, cwd, limit) as unknown as ReviewRow[];
  }

  reviewFiles(review: string): ReviewFileRow[] {
    return this.db.prepare('SELECT * FROM review_files WHERE review = ? ORDER BY position').all(review) as unknown as ReviewFileRow[];
  }

  setEditedText(review: string, position: number, text: string | null, at: string | null): void {
    this.db.prepare('UPDATE review_files SET edited_text = ?, edited_at = ? WHERE review = ? AND position = ?').run(text, at, review, position);
  }

  reviewComments(review: string): ReviewCommentRow[] {
    return this.db.prepare('SELECT * FROM review_comments WHERE review = ? ORDER BY start_off, created_at').all(review) as unknown as ReviewCommentRow[];
  }

  countReviewComments(review: string): number {
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM review_comments WHERE review = ?').get(review) as { n: number | bigint };
    return Number(r.n);
  }

  addReviewComment(c: ReviewCommentRow): void {
    this.db
      .prepare('INSERT INTO review_comments (id, review, path, start_off, end_off, line, quote, text, created_at, updated_at, by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(c.id, c.review, c.path, c.start_off, c.end_off, c.line, c.quote, c.text, c.created_at, c.updated_at, c.by);
  }

  getReviewComment(review: string, id: string): ReviewCommentRow | null {
    return (this.db.prepare('SELECT * FROM review_comments WHERE review = ? AND id = ?').get(review, id) as unknown as ReviewCommentRow | undefined) ?? null;
  }

  updateReviewComment(id: string, text: string, at: string): void {
    this.db.prepare('UPDATE review_comments SET text = ?, updated_at = ? WHERE id = ?').run(text, at, id);
  }

  deleteReviewComment(id: string): void {
    this.db.prepare('DELETE FROM review_comments WHERE id = ?').run(id);
  }

  /** Pending -> answered. False when it was not pending (answered or gone meanwhile). */
  answerReview(id: string, verdict: string, note: string, by: string, at: string): boolean {
    return (
      Number(
        this.db
          .prepare("UPDATE reviews SET state = 'answered', verdict = ?, note = ?, answered_by = ?, answered_at = ?, closed_at = ? WHERE id = ? AND state = 'pending'")
          .run(verdict, note, by, at, at, id).changes,
      ) > 0
    );
  }

  endReview(id: string, reason: string, at: string): boolean {
    return Number(this.db.prepare("UPDATE reviews SET state = 'gone', reason = ?, closed_at = ? WHERE id = ? AND state = 'pending'").run(reason, at, id).changes) > 0;
  }

  dismissReview(id: string, by: string, at: string): void {
    this.db.prepare('UPDATE reviews SET dismissed_at = ?, dismissed_by = ? WHERE id = ? AND dismissed_at IS NULL').run(at, by, id);
  }

  markReviewDelivered(id: string, at: string): void {
    this.db.prepare('UPDATE reviews SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL').run(at, id);
  }

  setReviewWaiting(id: string, waiting: boolean): void {
    this.db.prepare('UPDATE reviews SET waiting = ? WHERE id = ?').run(waiting ? 1 : 0, id);
  }

  setReviewAgent(id: string, agentId: string, agentType: string | null): void {
    this.db.prepare('UPDATE reviews SET agent_id = ?, agent_type = ? WHERE id = ?').run(agentId, agentType, id);
  }

  /**
   * 90 days from created_at, with files, comments and edits; never a pending (or uploading) review.
   * Returns how many went and the store names their audio rows held (the caller removes unreferenced files).
   */
  pruneReviews(nowMs: number): { count: number; names: string[] } {
    const cutoff = new Date(nowMs - REVIEW_RETAIN_MS).toISOString();
    const ids = (this.db.prepare("SELECT id FROM reviews WHERE created_at < ? AND state IN ('answered', 'gone')").all(cutoff) as Array<{ id: string }>).map((r) => r.id);
    const names: string[] = [];
    for (const id of ids) names.push(...this.dropReview(id));
    return { count: ids.length, names };
  }

  // ---- 3.2: audio (PHASE3.md 10) ----

  /** Deletes a review whole (its files, comments and edits). Returns the store names its held audio rows pointed at. */
  dropReview(id: string): string[] {
    const names = (this.db.prepare("SELECT store_name FROM review_files WHERE review = ? AND content = 'held' AND store_name IS NOT NULL").all(id) as Array<{ store_name: string }>).map((r) => r.store_name);
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM review_comments WHERE review = ?').run(id);
      this.db.prepare('DELETE FROM review_edits WHERE review = ?').run(id);
      this.db.prepare('DELETE FROM review_files WHERE review = ?').run(id);
      this.db.prepare('DELETE FROM reviews WHERE id = ?').run(id);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return names;
  }

  uploadingReviews(): ReviewRow[] {
    return this.db.prepare("SELECT * FROM reviews WHERE state = 'uploading' ORDER BY seq").all() as unknown as ReviewRow[];
  }

  /** uploading -> pending. */
  setReviewPending(id: string): boolean {
    return Number(this.db.prepare("UPDATE reviews SET state = 'pending' WHERE id = ? AND state = 'uploading'").run(id).changes) > 0;
  }

  reviewFile(review: string, position: number): ReviewFileRow | null {
    return (this.db.prepare('SELECT * FROM review_files WHERE review = ? AND position = ?').get(review, position) as unknown as ReviewFileRow | undefined) ?? null;
  }

  markFileHeld(review: string, position: number, storeName: string): void {
    this.db.prepare("UPDATE review_files SET content = 'held', store_name = ? WHERE review = ? AND position = ? AND content = 'needed'").run(storeName, review, position);
  }

  /** Bytes this host already holds for the thread with that SHA-256 (PHASE3.md 9.2): the store name, if any. */
  heldFileFor(host: string, thread: string, sha256: string, bytes: number): string | null {
    const r = this.db
      .prepare(
        "SELECT f.store_name AS n FROM review_files f JOIN reviews r ON r.id = f.review WHERE r.host = ? AND r.thread = ? AND f.kind = 'audio' AND f.content = 'held' AND f.sha256 = ? AND f.bytes = ? AND f.store_name IS NOT NULL LIMIT 1",
      )
      .get(host, thread, sha256, bytes) as { n: string } | undefined;
    return r ? r.n : null;
  }

  /** Bytes held in the store (each stored file once). */
  storeUsage(): number {
    const r = this.db
      .prepare("SELECT COALESCE(SUM(b), 0) AS n FROM (SELECT MAX(bytes) AS b FROM review_files WHERE content = 'held' AND store_name IS NOT NULL GROUP BY store_name)")
      .get() as { n: number | bigint };
    return Number(r.n);
  }

  /** Bytes promised to reviews still uploading. */
  reservedBytes(): number {
    const r = this.db
      .prepare("SELECT COALESCE(SUM(f.bytes), 0) AS n FROM review_files f JOIN reviews r ON r.id = f.review WHERE r.state = 'uploading' AND f.content = 'needed'")
      .get() as { n: number | bigint };
    return Number(r.n);
  }

  /** How many rows still hold this stored file. */
  storeRefs(name: string): number {
    const r = this.db.prepare("SELECT COUNT(*) AS n FROM review_files WHERE store_name = ? AND content IN ('held', 'needed')").get(name) as { n: number | bigint };
    return Number(r.n);
  }

  heldStoreNames(): string[] {
    return (this.db.prepare("SELECT DISTINCT store_name AS n FROM review_files WHERE content = 'held' AND store_name IS NOT NULL").all() as Array<{ n: string }>).map((r) => r.n);
  }

  /** A review's audio leaves the store (dismissed, or 30 days after it closed). Returns the store names it held. */
  releaseReviewAudio(review: string): string[] {
    const names = (this.db.prepare("SELECT store_name FROM review_files WHERE review = ? AND content = 'held' AND store_name IS NOT NULL").all(review) as Array<{ store_name: string }>).map((r) => r.store_name);
    this.db.prepare("UPDATE review_files SET content = 'pruned' WHERE review = ? AND content = 'held'").run(review);
    return names;
  }

  /** Reviews answered or gone before the cutoff whose audio is still held. */
  reviewsWithAudioClosedBefore(cutoffIso: string): string[] {
    return (
      this.db
        .prepare(
          "SELECT DISTINCT r.id AS id FROM reviews r JOIN review_files f ON f.review = r.id WHERE r.state IN ('answered', 'gone') AND f.content = 'held' AND COALESCE(r.closed_at, r.answered_at, r.created_at) < ?",
        )
        .all(cutoffIso) as Array<{ id: string }>
    ).map((r) => r.id);
  }

  setFileMedia(review: string, position: number, duration: number | null, peaks: string | null): void {
    if (duration !== null) this.db.prepare('UPDATE review_files SET duration = ? WHERE review = ? AND position = ? AND duration IS NULL').run(duration, review, position);
    if (peaks !== null) this.db.prepare('UPDATE review_files SET peaks = ? WHERE review = ? AND position = ? AND peaks IS NULL').run(peaks, review, position);
  }

  reviewEdits(review: string): ReviewEditRow[] {
    return this.db.prepare('SELECT * FROM review_edits WHERE review = ? ORDER BY start_s, created_at').all(review) as unknown as ReviewEditRow[];
  }

  countReviewEdits(review: string): number {
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM review_edits WHERE review = ?').get(review) as { n: number | bigint };
    return Number(r.n);
  }

  getReviewEdit(review: string, id: string): ReviewEditRow | null {
    return (this.db.prepare('SELECT * FROM review_edits WHERE review = ? AND id = ?').get(review, id) as unknown as ReviewEditRow | undefined) ?? null;
  }

  addReviewEdit(e: ReviewEditRow): void {
    this.db
      .prepare('INSERT INTO review_edits (id, review, position, kind, start_s, end_s, cue, cue_id, text, created_at, updated_at, by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(e.id, e.review, e.position, e.kind, e.start_s, e.end_s, e.cue, e.cue_id, e.text, e.created_at, e.updated_at, e.by);
  }

  updateReviewEdit(e: ReviewEditRow): void {
    this.db.prepare('UPDATE review_edits SET kind = ?, start_s = ?, end_s = ?, text = ?, updated_at = ? WHERE id = ?').run(e.kind, e.start_s, e.end_s, e.text, e.updated_at, e.id);
  }

  deleteReviewEdit(id: string): void {
    this.db.prepare('DELETE FROM review_edits WHERE id = ?').run(id);
  }

  /** 30 days (ASK_REPORT_RETAIN_MS). */
  pruneAsksReports(nowMs: number): void {
    const cutoff = new Date(nowMs - ASK_REPORT_RETAIN_MS).toISOString();
    this.db.prepare('DELETE FROM reports WHERE created_at < ?').run(cutoff);
    this.db.prepare('DELETE FROM asks WHERE created_at < ?').run(cutoff);
  }

  loadSessions(): Session[] {
    const rows = this.db.prepare('SELECT * FROM sessions').all() as Array<Record<string, unknown>>;
    return rows.map(
      (r) =>
        ({
          ...(r as object),
          idle: r.idle === 1 || r.idle === 1n,
          need_options: parseOptions(r.need_options),
        }) as unknown as Session,
    );
  }

  saveSession(s: Session): void {
    this.upsert.run(
      s.id, s.host, s.label, s.project, s.role, s.cwd, s.title, s.model, s.permission_mode,
      s.status, s.status_since, s.detail, s.last_prompt, s.idle ? 1 : 0, s.subagents,
      s.started_at, s.last_event_at, s.ended_at, s.end_reason, s.need_kind, s.need_tool, s.need_agent, JSON.stringify(s.need_options),
    );
  }

  /** Stores at most 16 KB of the raw JSON text. */
  saveEvent(ts: string, sessionId: string, host: string, event: string, raw: string): void {
    this.insertEvent.run(ts, sessionId, host, event.slice(0, 100), raw.length > RAW_MAX ? raw.slice(0, RAW_MAX) : raw);
  }

  /** Records a transition and returns it with its id. */
  saveTransition(t: NewTransition): Transition {
    const r = this.insertTransition.run(t.ts, t.session_id, t.host, t.from_status, t.to_status, t.kind, t.summary, t.by ?? null);
    return { ...t, id: Number(r.lastInsertRowid) };
  }

  /** Newest first by id. `before` is an exclusive id. */
  listTransitions(limit: number, before?: number): Transition[] {
    const rows =
      before === undefined
        ? this.db.prepare('SELECT * FROM transitions ORDER BY id DESC LIMIT ?').all(limit)
        : this.db.prepare('SELECT * FROM transitions WHERE id < ? ORDER BY id DESC LIMIT ?').all(before, limit);
    return rows as unknown as Transition[];
  }

  /** 4.1: a session's latest transitions, newest first. */
  sessionTransitions(sessionId: string, limit: number): Transition[] {
    return this.db.prepare('SELECT * FROM transitions WHERE session_id = ? ORDER BY id DESC LIMIT ?').all(sessionId, limit) as unknown as Transition[];
  }

  countTransitions(): number {
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM transitions').get() as { n: number | bigint };
    return Number(r.n);
  }

  countEvents(): number {
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number | bigint };
    return Number(r.n);
  }

  /** Delete events older than 14 days and ended sessions past the 30 minute drop. */
  prune(nowMs: number): void {
    const cutoff = new Date(nowMs - EVENT_RETAIN_MS).toISOString();
    this.db.prepare('DELETE FROM events WHERE ts < ?').run(cutoff);
    this.db.prepare('DELETE FROM transitions WHERE ts < ?').run(cutoff);
    this.db
      .prepare("DELETE FROM sessions WHERE status = 'ended' AND ended_at IS NOT NULL AND ended_at < ?")
      .run(new Date(nowMs - ENDED_DROP_MS).toISOString());
    this.db.prepare('DELETE FROM terminal_log WHERE ts < ?').run(new Date(nowMs - TERMINAL_LOG_RETAIN_MS).toISOString());
    this.db.prepare('DELETE FROM decision_log WHERE ts < ?').run(new Date(nowMs - TERMINAL_LOG_RETAIN_MS).toISOString());
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }
}
