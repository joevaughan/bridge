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
    `);
    const cols = this.db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'need_agent')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN need_agent TEXT NOT NULL DEFAULT ''");
    }
    if (!cols.some((c) => c.name === 'need_options')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN need_options TEXT NOT NULL DEFAULT '[]'");
    }
    // 1.2: how each host's latest event was authenticated, and how often it used the shared token.
    const hcols = this.db.prepare('PRAGMA table_info(hosts)').all() as Array<{ name: string }>;
    if (!hcols.some((c) => c.name === 'token')) {
      this.db.exec("ALTER TABLE hosts ADD COLUMN token TEXT NOT NULL DEFAULT 'none'");
    }
    if (!hcols.some((c) => c.name === 'shared_uses')) {
      this.db.exec('ALTER TABLE hosts ADD COLUMN shared_uses INTEGER NOT NULL DEFAULT 0');
    }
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
      'INSERT INTO transitions (ts, session_id, host, from_status, to_status, kind, summary) VALUES (?, ?, ?, ?, ?, ?, ?)',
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
    const r = this.insertTransition.run(t.ts, t.session_id, t.host, t.from_status, t.to_status, t.kind, t.summary);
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
