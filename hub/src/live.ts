// Increment 1.3 (PHASE1.md section 12): the hub side of the host agents and of
// the browser terminals. Owns both WebSocket endpoints (`/agent` and
// `/api/terminal`), the latest inventory per host, the transcript relay, the
// terminal broker and its audit.
//
// Rules kept here:
// - Authentication happens before the upgrade completes; refused upgrades get
//   a plain HTTP answer and the socket is destroyed.
// - The hub is the authority on a terminal's mode. `input` is forwarded only in
//   keys mode, keys mode is entered only once the agent confirmed it, and it
//   falls back to watch after `keysIdleMs` without input.
// - Every way a terminal can end goes through `endTerm`, which removes every
//   trace of it and tells whichever side is still there.
// - Terminal data and transcript text are never logged or stored.
import * as http from 'node:http';
import * as crypto from 'node:crypto';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import type { RawData } from 'ws';
import type { Store, TerminalLogRow } from './db';
import type { HostTokens } from './auth-config';
import type { Session } from './state';
import {
  AGENT_PROTOCOL,
  TERM_PROTOCOL,
  AGENT_MAX_PAYLOAD,
  BROWSER_MAX_PAYLOAD,
  SIZE_MIN,
  SIZE_MAX,
  parseAgentFrame,
  parseBrowserFrame,
  AgentFrame,
  BrowserFrame,
  Hello,
  Inventory,
  TranscriptRes,
  parseOpRes,
  OpRes,
} from './wire';

export interface LiveTimings {
  /** WebSocket ping interval (11.6: 20 s). */
  pingMs: number;
  /** A socket silent for this long is dropped (11.6: 60 s). */
  silenceMs: number;
  /** An agent must send `hello` within this time. */
  helloMs: number;
  /** A browser must send `open`, and the agent answer `term.open`, within this time. */
  openMs: number;
  /** Transcript relay time-out (section 12: 10 s). */
  transcriptMs: number;
  /** Keys mode falls back to watch after this long without input (section 12: 5 minutes). */
  keysIdleMs: number;
  /** 2.3 (section 16): how long a relayed op (launch, steering, dirs) waits for the agent. */
  relayMs: number;
}

export const DEFAULT_TIMINGS: LiveTimings = {
  pingMs: 20_000,
  silenceMs: 60_000,
  helloMs: 10_000,
  openMs: 10_000,
  transcriptMs: 10_000,
  keysIdleMs: 5 * 60_000,
  relayMs: 20_000,
};

/** The outcome of a relayed 2.3 op. `extra` holds only the error fields the op's check let through. */
export type OpResult<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'error'; code: string; extra: Record<string, unknown> }
  | { kind: 'timeout' }
  | { kind: 'offline' };

export interface OpCheck<T> {
  /** The ok body, validated and rebuilt; null = malformed (counted, and the request waits for its time-out). */
  ok: (body: Record<string, unknown>) => T | null;
  /** Whitelisted extra fields of an error. */
  err?: (error: Record<string, unknown>) => Record<string, unknown>;
}

interface OpPending {
  check: OpCheck<unknown>;
  done: (r: OpResult<unknown>) => void;
  timer: NodeJS.Timeout;
}

export const TERMS_PER_PERSON = 8;
export const TERMS_PER_HOST = 4;
export const MALFORMED_MAX = 20;
export const INVENTORY_INTERVAL_S = 15;
/** Transcript requests in flight per agent. */
export const PENDING_MAX = 8;
/** A browser that cannot keep up: its terminal is closed above this much unsent output. */
export const BROWSER_BUFFER_MAX = 8 * 1024 * 1024;

const SESSION_ID_RE = /^[0-9a-fA-F-]{8,64}$/;

export interface Person {
  /** SHA-256 of the sign-in session id (the auth_sessions key). */
  hash: string;
  sub: string;
  /** For the audit: preferred_username, else sub. */
  username: string;
}

export interface LiveDeps {
  log: (line: string) => void;
  now: () => number;
  store: Store;
  hostTokens: HostTokens | null;
  /** The shared BRIDGE_TOKEN (refused on /agent; recognised only to answer 403 instead of 401). */
  sharedToken?: string;
  /** PUBLIC_URL when sign-in mode is on and configured, else null (terminals and transcripts off). */
  publicUrl: string | null;
  /** Sign-in mode is on but misconfigured (fail closed). */
  broken: boolean;
  /** The signed-in person behind a request's session cookie, or null. */
  person: (req: http.IncomingMessage) => Person | null;
  /** Whether a sign-in session still exists and has not expired. */
  personAlive: (hash: string) => boolean;
  /** A Bridge session the screen can see, by id. */
  session: (id: string) => Session | undefined;
  /** Something the `state` event shows changed (agent, inventory). */
  changed: () => void;
  timings?: Partial<LiveTimings>;
  /** 2.3: a `launch` frame from a host's agent (the host is the connection's, from its token). */
  launchFrame?: (host: string, f: { launch: string; state: string; code: string | null }) => void;
  /** 2.3: a host's agent became ready, or went away. */
  hostState?: (host: string, connected: boolean) => void;
}

/** `GET /api/hosts` gains this per host whose agent has connected since the hub started. */
/** The Node policy's floor (CONTRACT.md section 5, PHASE1.md section 16). */
export const NODE_FLOOR = '26.15.0';

/**
 * Lenient version parse: optional leading `v`, then 1 to 3 numeric parts
 * (missing ones are 0); anything after them (`-nightly…`, `+build`) is ignored.
 * null when it does not start like a version.
 */
export function parseVersion(v: unknown): [number, number, number] | null {
  if (typeof v !== 'string') return null;
  const m = /^\s*v?(\d{1,6})(?:\.(\d{1,6}))?(?:\.(\d{1,6}))?(?:[-+.\s].*)?$/i.exec(v);
  if (!m) return null;
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}

/** Section 16: `system_node`, else `node`, compared with NODE_FLOOR; undefined when unknown or unparseable. */
export function nodeOk(systemNode: string | null | undefined, node: string | null | undefined): boolean | undefined {
  const v = parseVersion(typeof systemNode === 'string' ? systemNode : node);
  const floor = parseVersion(NODE_FLOOR)!;
  if (!v) return undefined;
  for (let i = 0; i < 3; i++) if (v[i] !== floor[i]) return v[i] > floor[i];
  return true;
}

export interface AgentInfo {
  connected: boolean;
  /** When the agent connected, or when it went away. */
  since: string;
  version: string;
  node: string;
  tmux: string | null;
  claude: string | null;
  caps: string[];
  /** 1.4: only when the agent sent them. */
  runtime?: { name: string; version: string };
  system_node?: string | null;
  terminal_kind?: string | null;
  /** 1.4: absent when no Node version is known or it cannot be parsed. */
  node_ok?: boolean;
}

export interface SessionLinks {
  terminal: { host: string; tmux: string } | null;
  transcript: boolean;
}

interface Pending {
  resolve: (r: { status: number; body: unknown }) => void;
  timer: NodeJS.Timeout;
}

interface AgentConn {
  ws: WebSocket;
  /** Lower case, from the token. */
  host: string;
  ready: boolean;
  gone: boolean;
  hello: Hello | null;
  caps: Set<string>;
  inventory: Inventory | null;
  inventoryJson: string;
  malformed: number;
  terms: Map<string, Term>;
  pending: Map<string, Pending>;
  /** 2.3 ops in flight, by request id. */
  ops: Map<string, OpPending>;
  /** Ops that timed out: a late answer is dropped quietly, not counted as malformed. */
  opsLate: Set<string>;
  /** Terminal ids recently closed or unknown, so late frames for them are not counted as malformed. */
  stale: Set<string>;
  helloTimer: NodeJS.Timeout | null;
}

type TermState = 'new' | 'opening' | 'open' | 'closed';

interface Term {
  id: string;
  owner: Person;
  ws: WebSocket;
  state: TermState;
  host: string;
  tmux: string;
  pane: string;
  /** Latest size of the pane, from `term.opened` and `term.size`. */
  cols: number;
  rows: number;
  agent: AgentConn | null;
  mode: 'watch' | 'keys';
  /** `term.mode keys` sent to the agent, not yet confirmed. */
  pendingKeys: boolean;
  openTimer: NodeJS.Timeout | null;
  idleTimer: NodeJS.Timeout | null;
}

type ToBrowser = { t: 'exit'; reason: string } | { t: 'error'; code: string; message: string } | null;

// ---- small helpers -------------------------------------------------------------

function digest(s: string): Buffer {
  return crypto.createHash('sha256').update(s).digest();
}

function safeEqual(a: string, b: string): boolean {
  return crypto.timingSafeEqual(digest(a), digest(b));
}

function bearer(req: http.IncomingMessage): string {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return '';
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1].trim() : '';
}

function logSafe(s: string): string {
  return s.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, '?').slice(0, 80);
}

function protocols(req: http.IncomingMessage): string[] {
  const h = req.headers['sec-websocket-protocol'];
  if (typeof h !== 'string') return [];
  return h.split(',').map((p) => p.trim());
}

/** Answers a refused upgrade with a plain HTTP response and destroys the socket. */
function refuse(socket: Duplex, code: number, body: Record<string, unknown> = { error: http.STATUS_CODES[code] ?? 'refused' }): void {
  const data = JSON.stringify(body);
  const head =
    `HTTP/1.1 ${code} ${http.STATUS_CODES[code] ?? 'Error'}\r\n` +
    'Connection: close\r\n' +
    'Content-Type: application/json; charset=utf-8\r\n' +
    `Content-Length: ${Buffer.byteLength(data)}\r\n` +
    'Cache-Control: no-store\r\n' +
    'X-Content-Type-Options: nosniff\r\n' +
    '\r\n';
  if (socket.writable) {
    socket.once('finish', () => socket.destroy());
    socket.end(head + data);
    setTimeout(() => socket.destroy(), 1000).unref();
  } else {
    socket.destroy();
  }
}

function send(ws: WebSocket, frame: unknown): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
}

function newId(): string {
  return crypto.randomBytes(9).toString('base64url');
}

/**
 * Section 12: the tmux session a Bridge session runs in, from the host's inventory.
 * First a tmux session whose name equals the label; else exactly one Claude process
 * whose cwd equals the session's cwd and which sits in a tmux pane.
 */
export function linkSession(s: Pick<Session, 'label' | 'cwd'>, inv: Inventory): string | null {
  if (s.label && inv.tmux.some((t) => t.name === s.label)) return s.label;
  if (!s.cwd) return null;
  const names = new Set(inv.tmux.map((t) => t.name));
  const paneOwner = new Map<string, string>();
  for (const t of inv.tmux) for (const p of t.panes) paneOwner.set(p.id, t.name);
  const hits: string[] = [];
  for (const c of inv.claude) {
    if (c.cwd !== s.cwd || c.pane === null) continue;
    const name = c.tmux !== null && names.has(c.tmux) ? c.tmux : paneOwner.get(c.pane);
    if (name === undefined) continue;
    hits.push(name);
  }
  return hits.length === 1 ? hits[0] : null;
}

// ---- the hub side ----------------------------------------------------------------

export class Live {
  private readonly t: LiveTimings;
  private readonly agentWss: WebSocketServer;
  private readonly termWss: WebSocketServer;
  /** Current connection per host (lower case), from the upgrade on, `hello` or not. */
  private readonly agents = new Map<string, AgentConn>();
  /** Per host whose agent said hello since the hub started. */
  private readonly records = new Map<string, AgentInfo>();
  private readonly terms = new Map<string, Term>();
  /** Every open socket and when it was last heard from. */
  private readonly heard = new Map<WebSocket, number>();
  private readonly heartbeat: NodeJS.Timeout;
  private closing = false;

  constructor(private readonly d: LiveDeps) {
    this.t = { ...DEFAULT_TIMINGS, ...(d.timings ?? {}) };
    const common = { noServer: true, perMessageDeflate: false, clientTracking: false } as const;
    this.agentWss = new WebSocketServer({
      ...common,
      maxPayload: AGENT_MAX_PAYLOAD,
      handleProtocols: (set) => (set.has(AGENT_PROTOCOL) ? AGENT_PROTOCOL : false),
    });
    this.termWss = new WebSocketServer({
      ...common,
      maxPayload: BROWSER_MAX_PAYLOAD,
      handleProtocols: (set) => (set.has(TERM_PROTOCOL) ? TERM_PROTOCOL : false),
    });
    this.heartbeat = setInterval(() => this.beat(), this.t.pingMs);
    this.heartbeat.unref();
  }

  private get signinOn(): boolean {
    return this.d.publicUrl !== null;
  }

  private iso(): string {
    return new Date(this.d.now()).toISOString();
  }

  // ---- what the rest of the hub reads ----

  /** True once any agent has said hello: only then do sessions carry `terminal` and `transcript`. */
  get everConnected(): boolean {
    return this.records.size > 0;
  }

  agentInfo(host: string): AgentInfo | undefined {
    const r = this.records.get(host.toLowerCase());
    if (!r) return undefined;
    const out: AgentInfo = { ...r, caps: [...r.caps] };
    if (r.runtime) out.runtime = { ...r.runtime };
    return out;
  }

  sessionLinks(s: Pick<Session, 'host' | 'label' | 'cwd'>): SessionLinks {
    const conn = this.agents.get(s.host.toLowerCase());
    if (!this.signinOn || !conn || !conn.ready) return { terminal: null, transcript: false };
    let terminal: SessionLinks['terminal'] = null;
    if (conn.caps.has('terminals') && conn.inventory) {
      const tmux = linkSession(s, conn.inventory);
      if (tmux !== null) terminal = { host: s.host, tmux };
    }
    return { terminal, transcript: conn.caps.has('transcripts') };
  }

  /** `GET /api/inventory`: the latest inventory of every connected agent. */
  inventory(): { hosts: Array<{ host: string } & Inventory> } {
    const hosts: Array<{ host: string } & Inventory> = [];
    for (const c of this.agents.values()) {
      if (c.ready && !c.gone && c.inventory) hosts.push({ host: c.host, ...c.inventory });
    }
    hosts.sort((a, b) => a.host.localeCompare(b.host));
    return { hosts };
  }

  /** Counts for tests and diagnostics. */
  stats(): { agents: number; terms: number; sockets: number; pending: number } {
    let pending = 0;
    for (const c of this.agents.values()) pending += c.pending.size;
    return { agents: this.agents.size, terms: this.terms.size, sockets: this.heard.size, pending };
  }

  // ---- upgrades ----

  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => {});
    if (this.closing) return refuse(socket, 503);
    let p: string;
    try {
      p = new URL(req.url ?? '/', 'http://bridge.local').pathname;
    } catch {
      return refuse(socket, 400);
    }
    if (p === '/agent') return this.upgradeAgent(req, socket, head);
    if (p === '/api/terminal') return this.upgradeTerminal(req, socket, head);
    return refuse(socket, 404);
  }

  private upgradeAgent(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    // Agents are programs. A browser (which always sends Origin) has no business here.
    if (req.headers.origin !== undefined) return refuse(socket, 403, { error: 'forbidden' });
    const tok = bearer(req);
    if (!tok) return refuse(socket, 401, { error: 'unauthorized' });
    const host = this.d.hostTokens ? this.d.hostTokens.match(tok) : null;
    if (!host) {
      if (this.d.sharedToken && safeEqual(tok, this.d.sharedToken)) {
        this.d.log('agent: refused a connection with the shared BRIDGE_TOKEN (agents need their own host token)');
        return refuse(socket, 403, { error: 'host token required' });
      }
      return refuse(socket, 401, { error: 'unauthorized' });
    }
    const claimed = String(req.headers['x-bridge-host'] ?? '').trim().toLowerCase();
    if (claimed !== host) {
      this.d.log(`agent: refused ${logSafe(host)}: X-Bridge-Host does not match its token`);
      return refuse(socket, 403, { error: 'host mismatch' });
    }
    if (!protocols(req).includes(AGENT_PROTOCOL)) return refuse(socket, 400, { error: `subprotocol ${AGENT_PROTOCOL} required` });
    this.agentWss.handleUpgrade(req, socket, head, (ws) => this.agentConnected(ws, host));
  }

  private upgradeTerminal(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.d.broken) return refuse(socket, 503, { error: 'sign-in is misconfigured' });
    if (!this.d.publicUrl) return refuse(socket, 403, { error: 'sign_in_required' });
    // Browsers always send Origin on a WebSocket handshake: a missing one is refused.
    if (req.headers.origin !== this.d.publicUrl) return refuse(socket, 403, { error: 'bad origin' });
    const person = this.d.person(req);
    if (!person) {
      if (bearer(req)) return refuse(socket, 403, { error: 'a person must sign in' });
      return refuse(socket, 401, { error: 'unauthorized', login: '/auth/login' });
    }
    if (!protocols(req).includes(TERM_PROTOCOL)) return refuse(socket, 400, { error: `subprotocol ${TERM_PROTOCOL} required` });
    this.termWss.handleUpgrade(req, socket, head, (ws) => this.browserConnected(ws, person));
  }

  // ---- sockets common ----

  private track(ws: WebSocket): void {
    this.heard.set(ws, Date.now());
    ws.on('pong', () => this.touch(ws));
    ws.on('close', () => this.heard.delete(ws));
  }

  private touch(ws: WebSocket): void {
    if (this.heard.has(ws)) this.heard.set(ws, Date.now());
  }

  private beat(): void {
    const t = Date.now();
    for (const [ws, last] of this.heard) {
      if (t - last > this.t.silenceMs) {
        ws.terminate();
        continue;
      }
      try {
        ws.ping();
      } catch {
        /* closing */
      }
    }
  }

  // ---- agents ----

  private agentConnected(ws: WebSocket, host: string): void {
    const conn: AgentConn = {
      ws,
      host,
      ready: false,
      gone: false,
      hello: null,
      caps: new Set(),
      inventory: null,
      inventoryJson: '',
      malformed: 0,
      terms: new Map(),
      pending: new Map(),
      ops: new Map(),
      opsLate: new Set(),
      stale: new Set(),
      helloTimer: null,
    };
    const prev = this.agents.get(host);
    this.agents.set(host, conn);
    if (prev) {
      this.d.log(`agent: ${logSafe(host)} connected again; the previous connection is replaced`);
      this.agentGone(prev, 'agent_replaced', true);
      prev.ws.close(4001, 'replaced by a new connection');
    } else {
      this.d.log(`agent: ${logSafe(host)} connected`);
    }
    this.track(ws);
    conn.helloTimer = setTimeout(() => {
      this.d.log(`agent: ${logSafe(host)} sent no hello; closing`);
      ws.close(1008, 'hello expected');
    }, this.t.helloMs);
    ws.on('message', (data: RawData, isBinary: boolean) => this.agentMessage(conn, data, isBinary));
    ws.on('close', () => this.agentGone(conn, 'agent_disconnected', false));
    ws.on('error', () => {});
  }

  /** The connection is over (or replaced). Idempotent. */
  private agentGone(conn: AgentConn, exitReason: string, tellAgent: boolean): void {
    if (conn.gone) return;
    conn.gone = true;
    if (conn.helloTimer) clearTimeout(conn.helloTimer);
    for (const t of [...conn.terms.values()]) this.endTerm(t, { t: 'exit', reason: exitReason }, tellAgent ? exitReason : null);
    for (const [id, p] of conn.pending) {
      clearTimeout(p.timer);
      p.resolve({ status: 503, body: { error: 'agent_offline' } });
      conn.pending.delete(id);
    }
    for (const [id, p] of conn.ops) {
      clearTimeout(p.timer);
      conn.ops.delete(id);
      p.done({ kind: 'offline' });
    }
    if (this.agents.get(conn.host) === conn) this.agents.delete(conn.host);
    if (conn.ready) {
      const r = this.records.get(conn.host);
      if (r) {
        r.connected = false;
        r.since = this.iso();
      }
      if (exitReason !== 'agent_replaced') this.d.log(`agent: ${logSafe(conn.host)} disconnected`);
      this.d.hostState?.(conn.host, false);
      this.d.changed();
    }
  }

  private bad(conn: AgentConn, why: string): void {
    conn.malformed++;
    this.d.log(`agent: ${logSafe(conn.host)} sent ${why} (${conn.malformed}/${MALFORMED_MAX})`);
    if (conn.malformed >= MALFORMED_MAX) {
      this.d.log(`agent: ${logSafe(conn.host)} closed after ${MALFORMED_MAX} malformed frames`);
      conn.ws.close(1008, 'too many malformed frames');
    }
  }

  private agentMessage(conn: AgentConn, data: RawData, isBinary: boolean): void {
    this.touch(conn.ws);
    if (conn.gone) return;
    if (isBinary) return this.bad(conn, 'a binary frame');
    const raw = String(data);
    // 2.3: an answer to an op the hub sent is checked against that op, not as a transcript.
    if (conn.ready && (conn.ops.size > 0 || conn.opsLate.size > 0) && raw.includes('"res"')) {
      let o: unknown = null;
      try {
        o = JSON.parse(raw);
      } catch {
        /* falls through to the malformed path */
      }
      const r = parseOpRes(o);
      if (r && conn.ops.has(r.id)) return this.agentOpRes(conn, r);
      if (r && conn.opsLate.has(r.id)) {
        conn.opsLate.delete(r.id);
        return;
      }
    }
    const f = parseAgentFrame(raw);
    if (!f) return this.bad(conn, 'a malformed frame');
    if (!conn.ready) {
      if (f.t !== 'hello') return this.bad(conn, `${f.t} before hello`);
      return this.agentHello(conn, f);
    }
    switch (f.t) {
      case 'hello':
        return this.bad(conn, 'a second hello');
      case 'inventory':
        if (f.same) return;
        return this.agentInventory(conn, f.inventory);
      case 'res':
        return this.agentRes(conn, f.id, f.res);
      case 'launch':
        this.d.launchFrame?.(conn.host, f);
        return;
      default:
        return this.agentTerm(conn, f);
    }
  }

  private agentHello(conn: AgentConn, h: Hello): void {
    if (h.host.toLowerCase() !== conn.host) {
      this.d.log(`agent: ${logSafe(conn.host)} said hello as another host; closing`);
      conn.ws.close(1008, 'host mismatch');
      return;
    }
    if (conn.helloTimer) clearTimeout(conn.helloTimer);
    conn.helloTimer = null;
    conn.ready = true;
    conn.hello = h;
    conn.caps = new Set(h.caps);
    this.records.set(conn.host, {
      connected: true,
      since: this.iso(),
      version: h.agent_version,
      node: h.node,
      tmux: h.tmux,
      claude: h.claude,
      caps: [...h.caps],
      ...(h.runtime !== undefined ? { runtime: { ...h.runtime } } : {}),
      ...(h.system_node !== undefined ? { system_node: h.system_node } : {}),
      ...(h.terminal_kind !== undefined ? { terminal_kind: h.terminal_kind } : {}),
      ...((ok) => (ok === undefined ? {} : { node_ok: ok }))(nodeOk(h.system_node, h.node)),
    });
    send(conn.ws, {
      t: 'welcome',
      v: 1,
      inventory_interval_s: INVENTORY_INTERVAL_S,
      features: { transcripts: this.signinOn, terminals: this.signinOn },
    });
    this.d.log(`agent: ${logSafe(conn.host)} ready (agent ${logSafe(h.agent_version)}, caps ${h.caps.join(',') || 'none'})`);
    this.d.hostState?.(conn.host, true);
    this.d.changed();
  }

  private agentInventory(conn: AgentConn, inv: Inventory): void {
    const j = JSON.stringify({ tmux: inv.tmux, claude: inv.claude });
    conn.inventory = inv;
    if (j === conn.inventoryJson) return;
    conn.inventoryJson = j;
    this.d.changed();
  }

  private agentRes(conn: AgentConn, id: string, r: TranscriptRes): void {
    const p = conn.pending.get(id);
    if (!p) return; // answered after the time-out
    conn.pending.delete(id);
    clearTimeout(p.timer);
    if (r.ok) {
      const body: Record<string, unknown> = { found: r.found, items: r.items, next: r.next };
      if (r.more !== undefined) body.more = r.more;
      if (r.first !== undefined) body.first = r.first;
      return p.resolve({ status: 200, body });
    }
    const status = r.code === 'not_found' ? 404 : r.code === 'not_allowed' ? 403 : r.code === 'bad_request' ? 400 : 502;
    p.resolve({ status, body: { error: r.code } });
  }

  private agentOpRes(conn: AgentConn, r: OpRes): void {
    const p = conn.ops.get(r.id)!;
    if (r.ok) {
      const value = p.check.ok(r.body);
      if (value === null) return this.bad(conn, 'a malformed answer');
      conn.ops.delete(r.id);
      clearTimeout(p.timer);
      return p.done({ kind: 'ok', value });
    }
    conn.ops.delete(r.id);
    clearTimeout(p.timer);
    p.done({ kind: 'error', code: r.code, extra: p.check.err ? p.check.err(r.error) : {} });
  }

  /** 2.3: the connected, ready agent of a host, as the hub knows it: caps and hello. */
  hostAgent(host: string): { caps: Set<string>; hello: Hello } | null {
    const c = this.agents.get(host.toLowerCase());
    return c && c.ready && !c.gone && c.hello ? { caps: c.caps, hello: c.hello } : null;
  }

  /** 2.3: sends one op (`{"t":"req","id","op",…}`) to a host's agent and waits up to relayMs for its answer. */
  request<T>(host: string, payload: Record<string, unknown>, check: OpCheck<T>, timeoutMs = this.t.relayMs): Promise<OpResult<T>> {
    const conn = this.agents.get(host.toLowerCase());
    if (!conn || !conn.ready || conn.gone) return Promise.resolve({ kind: 'offline' });
    const id = newId();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        conn.ops.delete(id);
        conn.opsLate.add(id);
        if (conn.opsLate.size > 200) conn.opsLate.delete(conn.opsLate.values().next().value as string);
        resolve({ kind: 'timeout' });
      }, timeoutMs);
      conn.ops.set(id, { check: check as OpCheck<unknown>, done: resolve as (r: OpResult<unknown>) => void, timer });
      send(conn.ws, { ...payload, t: 'req', id });
    });
  }

  private agentTerm(conn: AgentConn, f: Exclude<AgentFrame, Hello | { t: 'inventory' } | { t: 'res' } | { t: 'launch' }>): void {
    const t = conn.terms.get(f.term);
    if (!t) {
      // Late frames for a terminal the hub already closed are normal and dropped. A
      // `term.opened` the hub is not waiting for (e.g. after its open time-out, which the
      // agent may have seen before it finished opening) is always answered with
      // `term.close`, so no control client is left behind; data for an id never seen is
      // answered once.
      if (f.t === 'term.opened' || (f.t === 'term.data' && !conn.stale.has(f.term))) {
        this.remember(conn, f.term);
        send(conn.ws, { t: 'term.close', term: f.term, reason: 'unknown_term' });
      }
      return;
    }
    switch (f.t) {
      case 'term.opened': {
        if (t.state !== 'opening') return this.bad(conn, 'a second term.opened');
        if (t.openTimer) clearTimeout(t.openTimer);
        t.openTimer = null;
        t.state = 'open';
        t.pane = f.pane;
        t.cols = f.cols;
        t.rows = f.rows;
        send(t.ws, { t: 'opened', host: t.host, tmux: t.tmux, pane: f.pane, cols: f.cols, rows: f.rows, snapshot: f.snapshot });
        this.audit(t, 'open', `${f.cols}x${f.rows}`);
        return;
      }
      case 'term.error':
        return this.endTerm(t, { t: 'error', code: f.code, message: f.message }, null);
      case 'term.data': {
        if (t.state !== 'open') return;
        send(t.ws, { t: 'data', data: f.data });
        if (t.ws.bufferedAmount > BROWSER_BUFFER_MAX) this.endTerm(t, { t: 'exit', reason: 'too_slow' }, 'too_slow');
        return;
      }
      case 'term.mode':
        return this.agentMode(t, f.mode);
      case 'term.size':
        // The real pane changed size. Sizes outside 2..500 are not forwarded (nor counted as malformed).
        if (f.cols < SIZE_MIN || f.cols > SIZE_MAX || f.rows < SIZE_MIN || f.rows > SIZE_MAX) return;
        if (t.state === 'closed') return;
        t.cols = f.cols;
        t.rows = f.rows;
        if (t.state === 'open') send(t.ws, { t: 'size', cols: f.cols, rows: f.rows });
        return;
      case 'term.exit':
      case 'term.close':
        return this.endTerm(t, { t: 'exit', reason: f.reason }, null);
    }
  }

  /** The agent reports the mode in force. Keys only counts when the hub asked for it. */
  private agentMode(t: Term, mode: 'watch' | 'keys'): void {
    if (t.state !== 'open') return;
    if (mode === 'keys') {
      if (t.pendingKeys) {
        t.pendingKeys = false;
        t.mode = 'keys';
        this.armIdle(t);
        send(t.ws, { t: 'mode', mode: 'keys' });
        this.audit(t, 'keys_on', '');
      } else if (t.mode !== 'keys') {
        // Not asked for (or asked and withdrawn): the hub decides.
        this.toAgent(t, { t: 'term.mode', term: t.id, mode: 'watch' });
      }
      return;
    }
    if (t.pendingKeys) {
      t.pendingKeys = false;
      send(t.ws, { t: 'mode', mode: 'watch' });
      this.d.log(`terminal: ${logSafe(t.owner.username)} ${logSafe(t.host)}/${logSafe(t.tmux)} term=${t.id} keys refused by the host`);
    } else if (t.mode === 'keys') {
      this.leaveKeys(t, 'agent', false);
    }
  }

  private remember(conn: AgentConn, id: string): void {
    conn.stale.add(id);
    if (conn.stale.size > 1000) conn.stale.delete(conn.stale.values().next().value as string);
  }

  private toAgent(t: Term, frame: unknown): void {
    // Not gated on `gone`: a replaced connection is told to close its terminals before its socket closes.
    if (t.agent) send(t.agent.ws, frame);
  }

  // ---- browsers ----

  private browserConnected(ws: WebSocket, person: Person): void {
    const t: Term = {
      id: newId(),
      owner: person,
      ws,
      state: 'new',
      host: '',
      tmux: '',
      pane: '',
      cols: 0,
      rows: 0,
      agent: null,
      mode: 'watch',
      pendingKeys: false,
      openTimer: null,
      idleTimer: null,
    };
    this.terms.set(t.id, t);
    this.track(ws);
    t.openTimer = setTimeout(() => this.endTerm(t, { t: 'error', code: 'timeout', message: 'no open frame' }, null), this.t.openMs);
    ws.on('message', (data: RawData, isBinary: boolean) => this.browserMessage(t, data, isBinary));
    ws.on('close', () => this.endTerm(t, null, 'browser_closed'));
    ws.on('error', () => {});
  }

  private browserMessage(t: Term, data: RawData, isBinary: boolean): void {
    this.touch(t.ws);
    if (t.state === 'closed') return;
    const f: BrowserFrame | null = isBinary ? null : parseBrowserFrame(String(data));
    if (!f) return this.malformedBrowser(t);
    switch (f.t) {
      case 'open':
        if (t.state !== 'new') return this.malformedBrowser(t);
        return this.open(t, f);
      case 'keys':
        return this.browserKeys(t, f.on);
      case 'input':
        // The hub keeps the mode: input goes nowhere unless the keys are confirmed.
        if (t.state !== 'open' || t.mode !== 'keys') return;
        this.toAgent(t, { t: 'term.input', term: t.id, data: f.data });
        this.armIdle(t);
        return;
      case 'resize':
        if (t.state !== 'open') return;
        this.toAgent(t, { t: 'term.resize', term: t.id, cols: f.cols, rows: f.rows });
        return;
      case 'close':
        return this.endTerm(t, { t: 'exit', reason: 'closed' }, 'browser_closed');
    }
  }

  private malformedBrowser(t: Term): void {
    this.d.log(`terminal: ${logSafe(t.owner.username)} sent a malformed frame; closing term=${t.id}`);
    this.endTerm(t, { t: 'error', code: 'bad_request', message: 'malformed frame' }, 'browser_error', 1008);
  }

  private browserKeys(t: Term, on: boolean): void {
    if (t.state !== 'open') return;
    if (on) {
      if (t.mode === 'keys') return send(t.ws, { t: 'mode', mode: 'keys' });
      if (t.pendingKeys) return;
      if (!t.agent || !t.agent.caps.has('keys')) {
        send(t.ws, { t: 'mode', mode: 'watch' });
        return;
      }
      t.pendingKeys = true;
      this.toAgent(t, { t: 'term.mode', term: t.id, mode: 'keys' });
      return;
    }
    if (t.mode === 'keys') return this.leaveKeys(t, 'released', true);
    if (t.pendingKeys) {
      t.pendingKeys = false;
      this.toAgent(t, { t: 'term.mode', term: t.id, mode: 'watch' });
    }
    send(t.ws, { t: 'mode', mode: 'watch' });
  }

  private leaveKeys(t: Term, why: string, tellAgent: boolean): void {
    t.mode = 'watch';
    t.pendingKeys = false;
    if (t.idleTimer) clearTimeout(t.idleTimer);
    t.idleTimer = null;
    if (tellAgent) this.toAgent(t, { t: 'term.mode', term: t.id, mode: 'watch' });
    send(t.ws, { t: 'mode', mode: 'watch' });
    this.audit(t, 'keys_off', why);
  }

  private armIdle(t: Term): void {
    if (t.idleTimer) {
      t.idleTimer.refresh();
      return;
    }
    t.idleTimer = setTimeout(() => {
      t.idleTimer = null;
      if (t.state === 'open' && t.mode === 'keys') this.leaveKeys(t, 'idle', true);
    }, this.t.keysIdleMs);
  }

  private open(t: Term, f: Extract<BrowserFrame, { t: 'open' }>): void {
    if (t.openTimer) clearTimeout(t.openTimer);
    t.openTimer = null;
    const fail = (code: string, message: string) => {
      this.d.log(`terminal: ${logSafe(t.owner.username)} open refused (${code})`);
      this.endTerm(t, { t: 'error', code, message }, null);
    };
    let host: string;
    let tmux: string | null;
    let conn: AgentConn | undefined;
    if ('session_id' in f) {
      const s = this.d.session(f.session_id);
      if (!s) return fail('not_found', 'no such session');
      host = s.host.toLowerCase();
      conn = this.agents.get(host);
      if (!conn || !conn.ready) return fail('agent_offline', 'the host agent is not connected');
      if (!conn.caps.has('terminals')) return fail('not_allowed', 'terminals are off on this host');
      tmux = conn.inventory ? linkSession(s, conn.inventory) : null;
    } else {
      host = f.host.toLowerCase();
      conn = this.agents.get(host);
      if (!conn || !conn.ready) return fail('agent_offline', 'the host agent is not connected');
      if (!conn.caps.has('terminals')) return fail('not_allowed', 'terminals are off on this host');
      tmux = conn.inventory && conn.inventory.tmux.some((x) => x.name === f.tmux) ? f.tmux : null;
    }
    if (tmux === null) return fail('no_such_session', 'no such tmux session');
    let mine = 0;
    let onHost = 0;
    for (const o of this.terms.values()) {
      if (o === t || (o.state !== 'opening' && o.state !== 'open')) continue;
      if (o.owner.sub === t.owner.sub) mine++;
      if (o.host === host) onHost++;
    }
    if (mine >= TERMS_PER_PERSON) return fail('too_many', `at most ${TERMS_PER_PERSON} terminals per person`);
    if (onHost >= TERMS_PER_HOST) return fail('too_many', `at most ${TERMS_PER_HOST} terminals per host`);
    t.host = host;
    t.tmux = tmux;
    t.agent = conn;
    t.state = 'opening';
    conn.terms.set(t.id, t);
    send(conn.ws, { t: 'term.open', term: t.id, session: tmux, cols: f.cols, rows: f.rows });
    t.openTimer = setTimeout(
      () => this.endTerm(t, { t: 'error', code: 'timeout', message: 'the host agent did not answer' }, 'open_timeout'),
      this.t.openMs,
    );
  }

  /**
   * The one way a terminal ends. Removes every trace of it, tells the agent
   * (`agentReason`, when the agent knows the terminal and is still there) and the
   * browser (`toBrowser`, then the socket is closed). Idempotent.
   */
  private endTerm(t: Term, toBrowser: ToBrowser, agentReason: string | null, closeCode = 1000): void {
    if (t.state === 'closed') return;
    const was = t.state;
    t.state = 'closed';
    if (t.openTimer) clearTimeout(t.openTimer);
    if (t.idleTimer) clearTimeout(t.idleTimer);
    t.openTimer = t.idleTimer = null;
    this.terms.delete(t.id);
    if (t.agent) {
      t.agent.terms.delete(t.id);
      this.remember(t.agent, t.id);
      if (agentReason && (was === 'opening' || was === 'open')) this.toAgent(t, { t: 'term.close', term: t.id, reason: agentReason });
    }
    if (t.ws.readyState === WebSocket.OPEN) {
      if (toBrowser) send(t.ws, toBrowser);
      t.ws.close(closeCode);
    } else if (t.ws.readyState === WebSocket.CONNECTING) {
      t.ws.terminate();
    }
    const why = toBrowser ? (toBrowser.t === 'exit' ? toBrowser.reason : toBrowser.code) : (agentReason ?? 'closed');
    if (was === 'open') this.audit(t, 'close', why);
    else if (was === 'opening') this.d.log(`terminal: ${logSafe(t.owner.username)} ${logSafe(t.host)}/${logSafe(t.tmux)} term=${t.id} not opened (${why})`);
  }

  private audit(t: Term, action: TerminalLogRow['action'], detail: string): void {
    const row: TerminalLogRow = { ts: this.iso(), username: t.owner.username, host: t.host, tmux: t.tmux, term: t.id, action, detail };
    try {
      this.d.store.addTerminalLog(row);
    } catch (e) {
      this.d.log(`terminal: audit write failed: ${logSafe((e as Error).message)}`);
    }
    this.d.log(`terminal: ${logSafe(row.username)} ${action} ${logSafe(t.host)}/${logSafe(t.tmux)} term=${t.id}${detail ? ` (${logSafe(detail)})` : ''}`);
  }

  // ---- people ----

  /** A sign-in session ended (logout): close its terminals. */
  endPerson(hash: string): void {
    for (const t of [...this.terms.values()]) if (t.owner.hash === hash) this.endTerm(t, { t: 'exit', reason: 'signed_out' }, 'signed_out');
  }

  /** Closes terminals whose sign-in session ended or expired. */
  checkPersons(): void {
    const alive = new Map<string, boolean>();
    for (const t of [...this.terms.values()]) {
      let ok = alive.get(t.owner.hash);
      if (ok === undefined) {
        ok = this.d.personAlive(t.owner.hash);
        alive.set(t.owner.hash, ok);
      }
      if (!ok) this.endTerm(t, { t: 'exit', reason: 'signed_out' }, 'signed_out');
    }
  }

  // ---- transcripts ----

  /** Relays one transcript read to the session's host agent (section 12). Never stores or logs the text. */
  readTranscript(
    host: string,
    sessionId: string,
    after: number | null,
    limit: number,
    username: string,
    before: number | null = null,
  ): Promise<{ status: number; body: unknown }> {
    if (!this.signinOn) return Promise.resolve({ status: 403, body: { error: 'sign_in_required' } });
    const conn = this.agents.get(host.toLowerCase());
    if (!conn || !conn.ready || conn.gone) return Promise.resolve({ status: 503, body: { error: 'agent_offline' } });
    if (!conn.caps.has('transcripts')) return Promise.resolve({ status: 403, body: { error: 'not_allowed' } });
    if (!SESSION_ID_RE.test(sessionId)) return Promise.resolve({ status: 400, body: { error: 'bad_request' } });
    if (conn.pending.size >= PENDING_MAX) return Promise.resolve({ status: 503, body: { error: 'busy' } });
    const id = newId();
    this.d.log(`transcript: ${logSafe(username)} read ${logSafe(conn.host)} ${logSafe(sessionId)}`);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        conn.pending.delete(id);
        resolve({ status: 504, body: { error: 'agent_timeout' } });
      }, this.t.transcriptMs);
      conn.pending.set(id, { resolve, timer });
      // `before` (the real agent's paging backwards) is sent only when asked for.
      send(conn.ws, { t: 'req', id, op: 'transcript.read', session_id: sessionId, after, limit, ...(before !== null ? { before } : {}) });
    });
  }

  // ---- shutdown ----

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    clearInterval(this.heartbeat);
    for (const t of [...this.terms.values()]) this.endTerm(t, { t: 'exit', reason: 'hub_shutdown' }, 'hub_shutdown', 1001);
    for (const c of [...this.agents.values()]) {
      this.agentGone(c, 'hub_shutdown', true);
      c.ws.close(1001, 'hub shutting down');
    }
    const open = [...this.heard.keys()];
    if (open.length > 0) {
      await new Promise<void>((resolve) => {
        let left = open.length;
        const done = () => {
          if (--left === 0) resolve();
        };
        for (const ws of open) {
          if (ws.readyState === WebSocket.CLOSED) done();
          else ws.once('close', done);
        }
        setTimeout(() => {
          for (const ws of open) ws.terminate();
        }, 1000).unref();
      });
    }
    this.agentWss.close();
    this.termWss.close();
  }
}
