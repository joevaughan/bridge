// Increment 1.3 (PHASE1.md sections 11.6 and 12): the shapes of the frames the
// hub accepts on its two WebSockets. Everything coming in is checked here and
// rebuilt with only the known fields; anything else is `null` (malformed).
// No I/O here.

export const AGENT_PROTOCOL = 'bridge-agent.v1';
export const TERM_PROTOCOL = 'bridge-term.v1';
/** Largest frame from an agent (11.6). */
export const AGENT_MAX_PAYLOAD = 512 * 1024;
/** Largest frame from a browser. An input frame is at most 4096 bytes, about 5.5 KB of base64. */
export const BROWSER_MAX_PAYLOAD = 64 * 1024;
/** Input frame limit, after base64 decoding (section 12). */
export const INPUT_MAX_BYTES = 4096;
export const SIZE_MIN = 2;
export const SIZE_MAX = 500;
export const TRANSCRIPT_MAX_ITEMS = 200;

export const KNOWN_CAPS = ['inventory', 'transcripts', 'terminals', 'keys', 'launch', 'steer'] as const;

/** PHASE2.md 12: the Shift+Tab ring; the only modes the Bridge may start or set. */
export const RING_MODES = ['default', 'acceptEdits', 'plan', 'auto'] as const;
/** Every mode a pane or hook can report. */
export const ALL_MODES = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'] as const;
export type Cap = (typeof KNOWN_CAPS)[number];

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown, max: number, min = 0): v is string {
  return typeof v === 'string' && v.length >= min && v.length <= max;
}

/** A string (at most `max`), or null/undefined (which become null). `false` when present with another type. */
function optStr(v: unknown, max: number): string | null | false {
  if (v === undefined || v === null) return null;
  return str(v, max) ? v : false;
}

function isInt(v: unknown, lo: number, hi: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
}

function optInt(v: unknown, lo: number, hi: number): number | null | false {
  if (v === undefined || v === null) return null;
  return isInt(v, lo, hi) ? v : false;
}

const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** Standard base64 with padding. */
export function isB64(v: unknown, maxChars: number): v is string {
  return typeof v === 'string' && v.length <= maxChars && v.length % 4 === 0 && B64_RE.test(v);
}

/** Decoded length of a string that passed `isB64`. */
export function b64Bytes(s: string): number {
  if (s.length === 0) return 0;
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  return (s.length / 4) * 3 - pad;
}

/** Short, single-line text from the other side (reasons, messages): never trusted for layout. */
export function cleanText(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  return v.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim().slice(0, max);
}

/** Error and reason codes: lower-case words. Anything else becomes `fallback`. */
export function cleanCode(v: unknown, fallback: string): string {
  return typeof v === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(v) ? v : fallback;
}

// ---- Agent -> hub ---------------------------------------------------------------

export interface Hello {
  t: 'hello';
  v: 1;
  host: string;
  agent_version: string;
  node: string;
  os: { platform: string; release: string };
  tmux: string | null;
  claude: string | null;
  caps: Cap[];
  /** 1.4 (section 15.4), optional: present only when the agent sent them. */
  runtime?: { name: string; version: string };
  system_node?: string | null;
  terminal_kind?: string | null;
  /** 2.3 (13.1): present with the `launch` cap. Modes filtered to the ring. */
  launch?: { modes: string[]; default_mode: string; roots: string[] };
  /** 2.3, optional (not in 13.1): the modes the host lets the Bridge set. */
  steer?: { modes: string[] };
}

export interface Pane {
  id: string;
  window: string | null;
  active: boolean;
  tty: string | null;
  cwd: string | null;
  command: string | null;
  pid: number | null;
  cols: number | null;
  rows: number | null;
}

export interface TmuxSession {
  name: string;
  id: string | null;
  created: string | number | null;
  attached: number | null;
  panes: Pane[];
}

export interface ClaudeProc {
  pid: number;
  /** null when the agent could not read it (e.g. lsof failed on macOS). */
  cwd: string | null;
  tty: string | null;
  started_at: string | number | null;
  pane: string | null;
  tmux: string | null;
}

export interface Inventory {
  at: string;
  tmux: TmuxSession[];
  claude: ClaudeProc[];
}

export interface TranscriptItem {
  i: number;
  ts: string | null;
  role: 'user' | 'assistant' | 'tool' | 'system';
  kind: 'text' | 'tool_use' | 'tool_result' | 'other';
  tool: string | null;
  text: string;
  truncated: boolean;
}

/** 2.3 (14.2): a launch's progress, sent by the agent after `session.launch`. */
export const LAUNCH_STATES = ['needs_trust', 'running', 'declined', 'failed'] as const;
export type LaunchState = (typeof LAUNCH_STATES)[number];

export type TranscriptRes =
  | { ok: true; found: boolean; items: TranscriptItem[]; next: number | null; more?: boolean; first?: number | null }
  | { ok: false; code: string };

export type AgentFrame =
  | Hello
  | { t: 'inventory'; same: true }
  | { t: 'inventory'; same: false; inventory: Inventory }
  | { t: 'res'; id: string; res: TranscriptRes }
  | { t: 'launch'; launch: string; state: LaunchState; code: string | null }
  | { t: 'term.opened'; term: string; pane: string; cols: number; rows: number; snapshot: string }
  | { t: 'term.error'; term: string; code: string; message: string }
  | { t: 'term.data'; term: string; data: string }
  | { t: 'term.mode'; term: string; mode: 'watch' | 'keys' }
  | { t: 'term.exit' | 'term.close'; term: string; reason: string }
  /** Not in 11.6: the agent reports the pane's size in force. Forwarded to the browser as `size` when 2..500. */
  | { t: 'term.size'; term: string; cols: number; rows: number };

const LIMITS = {
  tmuxSessions: 256,
  panesPerSession: 256,
  panesTotal: 4096,
  claude: 512,
  path: 4096,
  name: 256,
};

function parsePane(v: unknown): Pane | null {
  if (!isObj(v)) return null;
  if (!str(v.id, 32, 1) || typeof v.active !== 'boolean') return null;
  const window = optStr(v.window, 32);
  const tty = optStr(v.tty, 128);
  const cwd = optStr(v.cwd, LIMITS.path);
  const command = optStr(v.command, 256);
  const pid = optInt(v.pid, 0, 2 ** 32);
  const cols = optInt(v.cols, 0, 100_000);
  const rows = optInt(v.rows, 0, 100_000);
  if (window === false || tty === false || cwd === false || command === false || pid === false || cols === false || rows === false) return null;
  return { id: v.id, window, active: v.active, tty, cwd, command, pid, cols, rows };
}

function timeish(v: unknown): string | number | null | false {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return str(v, 64) ? v : false;
}

function parseTmux(v: unknown): TmuxSession | null {
  if (!isObj(v)) return null;
  if (!str(v.name, LIMITS.name, 1) || !Array.isArray(v.panes) || v.panes.length > LIMITS.panesPerSession) return null;
  const id = optStr(v.id, 64);
  const created = timeish(v.created);
  const attached = optInt(v.attached, 0, 100_000);
  if (id === false || created === false || attached === false) return null;
  const panes: Pane[] = [];
  for (const p of v.panes) {
    const pane = parsePane(p);
    if (!pane) return null;
    panes.push(pane);
  }
  return { name: v.name, id, created, attached, panes };
}

function parseClaude(v: unknown): ClaudeProc | null {
  if (!isObj(v)) return null;
  if (!isInt(v.pid, 0, 2 ** 32)) return null;
  const cwd = optStr(v.cwd, LIMITS.path);
  const tty = optStr(v.tty, 128);
  const started = timeish(v.started_at);
  const pane = optStr(v.pane, 32);
  const tmux = optStr(v.tmux, LIMITS.name);
  if (cwd === false || tty === false || started === false || pane === false || tmux === false) return null;
  return { pid: v.pid, cwd, tty, started_at: started, pane, tmux };
}

function parseInventory(o: Obj): Inventory | null {
  if (!str(o.at, 64, 1) || !Array.isArray(o.tmux) || !Array.isArray(o.claude)) return null;
  if (o.tmux.length > LIMITS.tmuxSessions || o.claude.length > LIMITS.claude) return null;
  const tmux: TmuxSession[] = [];
  let panes = 0;
  const names = new Set<string>();
  for (const t of o.tmux) {
    const s = parseTmux(t);
    if (!s || names.has(s.name)) return null;
    names.add(s.name);
    panes += s.panes.length;
    if (panes > LIMITS.panesTotal) return null;
    tmux.push(s);
  }
  const claude: ClaudeProc[] = [];
  for (const c of o.claude) {
    const p = parseClaude(c);
    if (!p) return null;
    claude.push(p);
  }
  return { at: o.at, tmux, claude };
}

const ROLES = new Set(['user', 'assistant', 'tool', 'system']);
const KINDS = new Set(['text', 'tool_use', 'tool_result', 'other']);

function parseItem(v: unknown): TranscriptItem | null {
  if (!isObj(v)) return null;
  if (!isInt(v.i, 0, Number.MAX_SAFE_INTEGER)) return null;
  if (typeof v.role !== 'string' || !ROLES.has(v.role) || typeof v.kind !== 'string' || !KINDS.has(v.kind)) return null;
  const ts = v.ts === undefined || v.ts === null ? null : str(v.ts, 64) ? v.ts : false;
  const tool = optStr(v.tool, 200);
  // 4000 characters (11.4); a character can be two UTF-16 units.
  const text = v.text === undefined || v.text === null ? '' : str(v.text, 8000) ? v.text : false;
  const truncated = v.truncated === undefined ? false : typeof v.truncated === 'boolean' ? v.truncated : null;
  if (ts === false || tool === false || text === false || truncated === null) return null;
  return { i: v.i, ts, role: v.role as TranscriptItem['role'], kind: v.kind as TranscriptItem['kind'], tool, text, truncated };
}

const TERM_ID_MAX = 64;

/** A `res` frame for one of the 2.3 ops: its ok body, or its error code and error object, for the op's own check. */
export type OpRes = { id: string; ok: true; body: Obj } | { id: string; ok: false; code: string; error: Obj };

export function parseOpRes(o: unknown): OpRes | null {
  if (!isObj(o) || o.t !== 'res' || !str(o.id, 64, 1) || typeof o.ok !== 'boolean') return null;
  if (o.ok) return { id: o.id, ok: true, body: o };
  if (!isObj(o.error)) return null;
  return { id: o.id, ok: false, code: cleanCode(o.error.code, 'agent_error'), error: o.error };
}

/** The ok answer to `transcript.read` (11.6), or null when malformed. */
export function parseTranscriptOk(o: Obj): Extract<TranscriptRes, { ok: true }> | null {
  if (typeof o.found !== 'boolean' || !Array.isArray(o.items) || o.items.length > TRANSCRIPT_MAX_ITEMS) return null;
  const next = optInt(o.next, 0, Number.MAX_SAFE_INTEGER);
  if (next === false) return null;
  // Optional paging fields of the real agent: relayed only when sent.
  if (o.more !== undefined && typeof o.more !== 'boolean') return null;
  const first = o.first === undefined ? undefined : optInt(o.first, 0, Number.MAX_SAFE_INTEGER);
  if (first === false) return null;
  const items: TranscriptItem[] = [];
  for (const it of o.items) {
    const item = parseItem(it);
    if (!item) return null;
    items.push(item);
  }
  const res: Extract<TranscriptRes, { ok: true }> = { ok: true, found: o.found, items, next };
  if (o.more !== undefined) res.more = o.more as boolean;
  if (first !== undefined) res.first = first;
  return res;
}

function modeList(v: unknown, max: number): string[] | null {
  if (!Array.isArray(v) || v.length > max || !v.every((m) => str(m, 40, 1))) return null;
  return (RING_MODES as readonly string[]).filter((m) => (v as string[]).includes(m));
}

/** Parses one text frame from an agent. `null` = malformed. */
export function parseAgentFrame(raw: string): AgentFrame | null {
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(o) || typeof o.t !== 'string') return null;
  switch (o.t) {
    case 'hello': {
      if (o.v !== 1 || !str(o.host, 64, 1) || !str(o.agent_version, 64) || !str(o.node, 64)) return null;
      if (!isObj(o.os) || !str(o.os.platform, 32) || !str(o.os.release, 128)) return null;
      const tmux = optStr(o.tmux, 64);
      const claude = optStr(o.claude, 64);
      if (tmux === false || claude === false) return null;
      if (!Array.isArray(o.caps) || o.caps.length > 16 || !o.caps.every((c) => str(c, 32))) return null;
      const caps = KNOWN_CAPS.filter((c) => (o.caps as string[]).includes(c));
      const hello: Hello = {
        t: 'hello',
        v: 1,
        host: o.host,
        agent_version: o.agent_version,
        node: o.node,
        os: { platform: o.os.platform, release: o.os.release },
        tmux,
        claude,
        caps,
      };
      // 1.4 optional fields. Present with a wrong shape: the hello is malformed. `runtime: null` counts as absent.
      if (o.runtime !== undefined && o.runtime !== null) {
        if (!isObj(o.runtime) || !str(o.runtime.name, 32, 1) || !str(o.runtime.version, 64, 1)) return null;
        hello.runtime = { name: o.runtime.name, version: o.runtime.version };
      }
      if (o.system_node !== undefined) {
        if (o.system_node !== null && !str(o.system_node, 64, 1)) return null;
        hello.system_node = o.system_node;
      }
      if (o.terminal_kind !== undefined) {
        if (o.terminal_kind !== null && !str(o.terminal_kind, 32, 1)) return null;
        hello.terminal_kind = o.terminal_kind;
      }
      // 2.3 (13.1). Present with a wrong shape: the hello is malformed.
      if (o.launch !== undefined && o.launch !== null) {
        const l = o.launch;
        if (!isObj(l)) return null;
        const modes = modeList(l.modes, 16);
        if (!modes || !str(l.default_mode, 40, 1)) return null;
        if (!Array.isArray(l.roots) || l.roots.length > 64 || !l.roots.every((r) => str(r, 4096, 1))) return null;
        hello.launch = { modes, default_mode: l.default_mode, roots: [...(l.roots as string[])] };
      }
      if (o.steer !== undefined && o.steer !== null) {
        if (!isObj(o.steer)) return null;
        const modes = modeList(o.steer.modes, 16);
        if (!modes) return null;
        hello.steer = { modes };
      }
      // Unknown keys are ignored: the frame is rebuilt from the known ones.
      return hello;
    }
    case 'inventory': {
      if (o.same === true) return { t: 'inventory', same: true };
      const inv = parseInventory(o);
      return inv ? { t: 'inventory', same: false, inventory: inv } : null;
    }
    case 'res': {
      // A transcript answer (1.3). Answers to the 2.3 ops are read with parseOpRes instead.
      if (!str(o.id, 64, 1) || typeof o.ok !== 'boolean') return null;
      if (o.ok) {
        const res = parseTranscriptOk(o);
        return res ? { t: 'res', id: o.id, res } : null;
      }
      if (!isObj(o.error)) return null;
      return { t: 'res', id: o.id, res: { ok: false, code: cleanCode(o.error.code, 'agent_error') } };
    }
    case 'launch': {
      if (!str(o.launch, 64, 1) || typeof o.state !== 'string' || !(LAUNCH_STATES as readonly string[]).includes(o.state)) return null;
      if (o.code !== undefined && o.code !== null && typeof o.code !== 'string') return null;
      return { t: 'launch', launch: o.launch, state: o.state as LaunchState, code: o.code == null ? null : cleanCode(o.code, 'failed') };
    }
    case 'term.opened': {
      if (!str(o.term, TERM_ID_MAX, 1) || !str(o.pane, 32, 1)) return null;
      if (!isInt(o.cols, 1, 10_000) || !isInt(o.rows, 1, 10_000)) return null;
      if (!isB64(o.snapshot, AGENT_MAX_PAYLOAD)) return null;
      return { t: 'term.opened', term: o.term, pane: o.pane, cols: o.cols, rows: o.rows, snapshot: o.snapshot };
    }
    case 'term.error': {
      if (!str(o.term, TERM_ID_MAX, 1)) return null;
      if (typeof o.code !== 'string') return null;
      return { t: 'term.error', term: o.term, code: cleanCode(o.code, 'tmux_failed'), message: cleanText(o.message, 200) };
    }
    case 'term.data': {
      if (!str(o.term, TERM_ID_MAX, 1) || !isB64(o.data, AGENT_MAX_PAYLOAD)) return null;
      return { t: 'term.data', term: o.term, data: o.data };
    }
    case 'term.mode': {
      if (!str(o.term, TERM_ID_MAX, 1) || (o.mode !== 'watch' && o.mode !== 'keys')) return null;
      return { t: 'term.mode', term: o.term, mode: o.mode };
    }
    case 'term.size': {
      if (!str(o.term, TERM_ID_MAX, 1) || !isInt(o.cols, 1, 10_000) || !isInt(o.rows, 1, 10_000)) return null;
      return { t: 'term.size', term: o.term, cols: o.cols, rows: o.rows };
    }
    case 'term.exit':
    case 'term.close': {
      if (!str(o.term, TERM_ID_MAX, 1)) return null;
      if (o.reason !== undefined && o.reason !== null && typeof o.reason !== 'string') return null;
      return { t: o.t, term: o.term, reason: cleanCode(o.reason, o.t === 'term.exit' ? 'ended' : 'closed') };
    }
    default:
      return null;
  }
}

// ---- Browser -> hub ---------------------------------------------------------------

export type BrowserFrame =
  | { t: 'open'; session_id: string; cols: number; rows: number }
  | { t: 'open'; host: string; tmux: string; cols: number; rows: number }
  | { t: 'keys'; on: boolean }
  | { t: 'input'; data: string }
  | { t: 'resize'; cols: number; rows: number }
  | { t: 'close' };

function size(o: Obj): boolean {
  return isInt(o.cols, SIZE_MIN, SIZE_MAX) && isInt(o.rows, SIZE_MIN, SIZE_MAX);
}

/** Parses one text frame from a browser. `null` = malformed (the terminal is closed). */
export function parseBrowserFrame(raw: string): BrowserFrame | null {
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(o) || typeof o.t !== 'string') return null;
  switch (o.t) {
    case 'open': {
      if (!size(o)) return null;
      const bySession = o.session_id !== undefined;
      const byTmux = o.host !== undefined || o.tmux !== undefined;
      if (bySession === byTmux) return null;
      if (bySession) return str(o.session_id, 200, 1) ? { t: 'open', session_id: o.session_id, cols: o.cols as number, rows: o.rows as number } : null;
      if (!str(o.host, 64, 1) || !str(o.tmux, LIMITS.name, 1)) return null;
      return { t: 'open', host: o.host, tmux: o.tmux, cols: o.cols as number, rows: o.rows as number };
    }
    case 'keys':
      return typeof o.on === 'boolean' ? { t: 'keys', on: o.on } : null;
    case 'input': {
      // 4096 bytes is at most 5464 base64 characters.
      if (!isB64(o.data, 5464) || b64Bytes(o.data) > INPUT_MAX_BYTES || o.data.length === 0) return null;
      return { t: 'input', data: o.data };
    }
    case 'resize':
      return size(o) ? { t: 'resize', cols: o.cols as number, rows: o.rows as number } : null;
    case 'close':
      return { t: 'close' };
    default:
      return null;
  }
}
