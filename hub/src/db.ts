import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Session, HostSeen, ENDED_DROP_MS, EVENT_RETAIN_MS } from './state';

export const RAW_MAX = 16 * 1024;

const COLS = [
  'id', 'host', 'label', 'project', 'role', 'cwd', 'title', 'model', 'permission_mode',
  'status', 'status_since', 'detail', 'last_prompt', 'idle', 'subagents',
  'started_at', 'last_event_at', 'ended_at', 'end_reason', 'need_kind', 'need_tool', 'need_agent',
] as const;

export class Store {
  private db: DatabaseSync;
  private upsert;
  private insertEvent;
  private upsertHost;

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
        need_agent TEXT NOT NULL DEFAULT ''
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
    `);
    const cols = this.db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'need_agent')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN need_agent TEXT NOT NULL DEFAULT ''");
    }
    this.upsert = this.db.prepare(
      `INSERT OR REPLACE INTO sessions (${COLS.join(',')}) VALUES (${COLS.map(() => '?').join(',')})`,
    );
    this.insertEvent = this.db.prepare(
      'INSERT INTO events (ts, session_id, host, event, raw) VALUES (?, ?, ?, ?, ?)',
    );
    this.upsertHost = this.db.prepare(
      'INSERT OR REPLACE INTO hosts (host, last_seen, last_kind) VALUES (?, ?, ?)',
    );
  }

  loadHosts(): HostSeen[] {
    return this.db.prepare('SELECT host, last_seen, last_kind FROM hosts').all() as unknown as HostSeen[];
  }

  saveHost(h: HostSeen): void {
    this.upsertHost.run(h.host, h.last_seen, h.last_kind);
  }

  loadSessions(): Session[] {
    const rows = this.db.prepare('SELECT * FROM sessions').all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({ ...(r as object), idle: r.idle === 1 || r.idle === 1n }) as unknown as Session);
  }

  saveSession(s: Session): void {
    this.upsert.run(
      s.id, s.host, s.label, s.project, s.role, s.cwd, s.title, s.model, s.permission_mode,
      s.status, s.status_since, s.detail, s.last_prompt, s.idle ? 1 : 0, s.subagents,
      s.started_at, s.last_event_at, s.ended_at, s.end_reason, s.need_kind, s.need_tool, s.need_agent,
    );
  }

  /** Stores at most 16 KB of the raw JSON text. */
  saveEvent(ts: string, sessionId: string, host: string, event: string, raw: string): void {
    this.insertEvent.run(ts, sessionId, host, event.slice(0, 100), raw.length > RAW_MAX ? raw.slice(0, RAW_MAX) : raw);
  }

  countEvents(): number {
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number | bigint };
    return Number(r.n);
  }

  /** Delete events older than 14 days and ended sessions past the 30 minute drop. */
  prune(nowMs: number): void {
    this.db.prepare('DELETE FROM events WHERE ts < ?').run(new Date(nowMs - EVENT_RETAIN_MS).toISOString());
    this.db
      .prepare("DELETE FROM sessions WHERE status = 'ended' AND ended_at IS NOT NULL AND ended_at < ?")
      .run(new Date(nowMs - ENDED_DROP_MS).toISOString());
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }
}
