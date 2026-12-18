// Increment 2.3 (docs/PHASE2.md sections 14 to 16): starting and steering
// sessions from the Bridge. The hub checks everything it can before relaying
// to the host agent (which stays the authority and may still refuse), takes a
// session's pane and socket only from the reporting hook's own events, and
// never stores or logs prompt text (its length only).
import * as crypto from 'node:crypto';
import type { Store, LaunchRow, SteerLogRow } from './db';
import type { Live, OpResult } from './live';
import type { Session } from './state';
import type { Registry } from './registry';
import { RING_MODES, ALL_MODES } from './wire';

export interface SteerTimings {
  /** A launch whose host is gone this long, still on its way, is marked `unknown` (2 minutes). */
  unknownMs: number;
}

export const DEFAULT_STEER_TIMINGS: SteerTimings = { unknownMs: 2 * 60_000 };

export const TEXT_MAX = 8000;
export const LAUNCH_BODY_MAX = 64 * 1024;
export const STEER_BODY_MAX = 64 * 1024;
export const LAUNCHES_LISTED = 50;
export const FOLDERS_RECENT = 30;
const FOLDERS_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const DIRS_MAX = 500;

const PANE_RE = /^%[0-9]{1,9}$/;
const ROLE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const LABEL_RE = /^[a-z0-9][a-z0-9-]{0,39}(\/[a-z0-9][a-z0-9-]{0,39})?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
/** Pane states of 14.1 (whitelisted in a `dialog_open` refusal). */
export const PANE_STATES = ['trust', 'bypass', 'permission', 'question', 'exit_dialog', 'overlay', 'working', 'idle', 'unknown'] as const;
const FINAL = new Set(['declined', 'failed']);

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

/**
 * 14.3's text rules, applied by the hub too so a person hears at once: line ends become `\n`;
 * no other control character (no ESC); 2 to 8000 characters after trimming; the first character,
 * after leading whitespace, zero-width characters and BOM, is not `!` or `/`.
 */
export function checkText(v: unknown): { ok: true; text: string } | { ok: false; code: 'bad_text' | 'refused_prefix' } {
  if (typeof v !== 'string' || v.length > TEXT_MAX) return { ok: false, code: 'bad_text' };
  const text = v.replace(/\r\n?/g, '\n');
  if (/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(text)) return { ok: false, code: 'bad_text' };
  const t = text.trim();
  if (t.length < 2 || t.length > TEXT_MAX) return { ok: false, code: 'bad_text' };
  const lead = text.replace(/^[\s\u200b-\u200f\u2060-\u2064\ufeff\u180e]+/u, '');
  if (lead.startsWith('!') || lead.startsWith('/')) return { ok: false, code: 'refused_prefix' };
  return { ok: true, text };
}

/**
 * Absolute for the host's platform (from its hello), at most 4096, no control characters.
 * Windows: a drive path (`E:\src`, `C:/Users/x`); UNC and device paths (`\\server\share`,
 * `\\?\C:\`) are refused. The hub does not normalise case or slashes: the agent decides.
 */
export function isAbsolute(p: unknown, platform: string): p is string {
  if (!str(p, 4096, 1) || CONTROL_RE.test(p)) return false;
  if (platform === 'win32') return /^[A-Za-z]:[\\/]/.test(p);
  return p.startsWith('/');
}

/**
 * A folder name as `fs.dirs` may return it. Windows: no `\ / : * ? " < > |` (spaces, `&`, `;`,
 * `$`, `(`, `)`, `#`, `'` are legal). Elsewhere: no `/` (nor `\`, as before). Never `.`, `..`,
 * or a control character.
 */
export function isDirName(n: unknown, platform: string): n is string {
  if (!str(n, 255, 1) || CONTROL_RE.test(n) || n === '.' || n === '..') return false;
  return platform === 'win32' ? !/[\\/:*?"<>|]/.test(n) : !/[\\/]/.test(n);
}

export interface PaneRef {
  pane: string;
  socket: string | null;
  /** psmux (fyre): the session's name, because psmux pane ids are not unique across sessions. Absent on tmux. */
  session?: string;
}

/**
 * The reporting hook's pane fields (section 15), or null when absent or invalid. `tmux_socket` is
 * an absolute POSIX-looking path also on psmux (`/tmp/psmux-<pid>/<namespace>`). `tmux_session`
 * (psmux's `PSMUX_SESSION`, 1 to 128 characters, no control characters) is dropped alone when malformed.
 */
export function paneOf(ev: Obj): PaneRef | null {
  if (typeof ev.tmux_pane !== 'string' || !PANE_RE.test(ev.tmux_pane)) return null;
  const s = ev.tmux_socket;
  const socket = typeof s === 'string' && s.length <= 255 && s.startsWith('/') && !CONTROL_RE.test(s) ? s : null;
  const n = ev.tmux_session;
  const out: PaneRef = { pane: ev.tmux_pane, socket };
  if (str(n, 128, 1) && !CONTROL_RE.test(n)) out.session = n;
  return out;
}

export interface HostFields {
  can?: { launch: boolean; steer: boolean };
  launch?: { modes: string[]; default_mode: string; roots: string[] };
}

export interface LaunchItem {
  id: string;
  host: string;
  cwd: string;
  mode: string;
  label: string;
  project: string | null;
  session_id: string | null;
  tmux: string | null;
  state: string;
  code: string | null;
  by: string;
  at: string;
  updated_at: string;
  prompt_length: number;
  linked: boolean;
  folder?: 'unverified' | 'verified';
}

function launchItem(r: LaunchRow): LaunchItem {
  return {
    id: r.id,
    host: r.host,
    cwd: r.cwd,
    mode: r.mode,
    label: r.label,
    project: r.project,
    session_id: r.session_id,
    tmux: r.tmux,
    state: r.state,
    code: r.code,
    by: r.username,
    at: r.created_at,
    updated_at: r.updated_at,
    prompt_length: r.prompt_length,
    linked: r.linked_at !== null,
    // fyre: only when known (`unverified` from the agent, `verified` from the hub's own check).
    ...(r.folder === 'unverified' || r.folder === 'verified' ? { folder: r.folder } : {}),
  };
}

export interface SteerDeps {
  store: Store;
  live: Live;
  log: (line: string) => void;
  now: () => number;
  registry: () => Registry | null;
  /** A session the screen shows. */
  session: (id: string) => Session | undefined;
  /** Stores a changed session and tells the screens. */
  updateSession: (s: Session) => void;
  /** SSE `launch` event to persons. */
  launchEvent: (ev: { id: string; host: string; state: string; cwd: string; code?: string }) => void;
  changed: () => void;
  interrupt: (s: Session, nowIso: string) => Session;
  /** 4.1: an interrupt from the Bridge took: a timeline item, `by` who did it. */
  interrupted?: (prev: Session, next: Session, by: string) => void;
  timings?: Partial<SteerTimings>;
}

type Reply = { status: number; body: unknown };
type Action = 'prompt' | 'interrupt' | 'end' | 'mode';

export class Steering {
  private readonly t: SteerTimings;
  /** Latest pane per session, from the reporting hook (section 15). */
  private readonly panes = new Map<string, { host: string } & PaneRef>();
  /** The platform each host's agent last said in hello (memory only). */
  private readonly platforms = new Map<string, string>();
  /** One steering request in flight per session. */
  private readonly inflight = new Set<string>();
  /** Launches not yet linked to their first hook event: session id -> launch id. */
  private readonly unlinked = new Map<string, string>();
  private readonly unknownTimers = new Map<string, NodeJS.Timeout>();
  private closed = false;

  constructor(private readonly d: SteerDeps) {
    this.t = { ...DEFAULT_STEER_TIMINGS, ...(d.timings ?? {}) };
    for (const p of d.store.loadPanes()) this.panes.set(p.session_id, { host: p.host, pane: p.pane, socket: p.socket, ...(p.session ? { session: p.session } : {}) });
    for (const l of d.store.listLaunches(1000)) if (l.session_id && !l.linked_at) this.unlinked.set(l.session_id, l.id);
    // Launches still on their way whose host is not here yet: unknown after unknownMs.
    for (const l of d.store.openLaunches()) this.armUnknown(l.id, l.host);
  }

  private iso(): string {
    return new Date(this.d.now()).toISOString();
  }

  // ---- what the screens read ----

  get anyPanes(): boolean {
    return this.panes.size > 0;
  }

  /** Section 16: `steer: true` when the host can steer and the hub holds the session's pane. */
  sessionSteer(s: Pick<Session, 'id' | 'host'>): boolean {
    const p = this.panes.get(s.id);
    if (!p || p.host !== s.host.toLowerCase()) return false;
    return this.d.live.hostAgent(p.host)?.caps.has('steer') === true;
  }

  /** Section 16: `can` and `launch` for a host whose connected agent has either cap; nothing otherwise. */
  hostFields(host: string): HostFields {
    const a = this.d.live.hostAgent(host);
    if (!a) return {};
    const launch = a.caps.has('launch');
    const steer = a.caps.has('steer');
    if (!launch && !steer) return {};
    const out: HostFields = { can: { launch, steer } };
    if (launch && a.hello.launch) out.launch = { modes: [...a.hello.launch.modes], default_mode: a.hello.launch.default_mode, roots: [...a.hello.launch.roots] };
    return out;
  }

  /** The connected agent's `hello.os.platform` when it is one of linux, darwin, win32; else undefined. */
  platformOf(host: string): 'linux' | 'darwin' | 'win32' | undefined {
    const p = this.d.live.hostAgent(host)?.hello.os.platform;
    return p === 'linux' || p === 'darwin' || p === 'win32' ? p : undefined;
  }

  // ---- the reporting hook's events ----

  onEvent(host: string, sessionId: string, event: string, ev: Obj): void {
    const h = host.toLowerCase();
    const at = this.iso();
    if (typeof ev.cwd === 'string' && ev.cwd.length > 0 && ev.cwd.length <= 4096 && !CONTROL_RE.test(ev.cwd)) this.d.store.seenFolder(h, ev.cwd, at);
    if (event === 'SessionEnd') {
      // 4.1: an end reported from outside the pane (no pane fields) does not forget the pane. agent-shell's
      // Chat and its voice share one session id; voice ending must not stop the Bridge reaching the Chat.
      // A session in tmux, psmux or a declared pane reports its own end with its pane, as before.
      if (paneOf(ev) !== null && this.panes.delete(sessionId)) {
        this.d.store.clearPane(sessionId);
        this.d.changed();
      }
    } else {
      const p = paneOf(ev);
      if (p) {
        const old = this.panes.get(sessionId);
        if (!old || old.host !== h || old.pane !== p.pane || old.socket !== p.socket || old.session !== p.session) {
          this.panes.set(sessionId, { host: h, ...p });
          this.d.store.setPane(sessionId, h, p.pane, p.socket, at, p.session ?? null);
          this.d.changed();
        }
      }
    }
    // The first event of a launched session links it (its label arrives through BRIDGE_LABEL as for any session).
    const lid = this.unlinked.get(sessionId);
    if (lid) {
      const l = this.d.store.getLaunch(lid);
      this.unlinked.delete(sessionId);
      if (l && l.host === h) {
        // fyre: the folder is checked from the session itself (the agent may not have been able to).
        const cwd = typeof ev.cwd === 'string' && ev.cwd.length > 0 ? ev.cwd : null;
        const platform = this.platformOf(h) ?? this.platforms.get(h) ?? (/^[A-Za-z]:[\\/]/.test(l.cwd) ? 'win32' : 'linux');
        const same = cwd === null ? null : sameFolder(cwd, l.cwd, platform);
        if (same === false && !FINAL.has(l.state)) {
          this.d.store.updateLaunch(lid, { linked_at: at, state: 'failed', code: 'wrong_folder' }, at);
          this.d.log(`launch: ${lid.slice(0, 8)} ${logSafe(l.host)} -> failed (wrong_folder): session ${logSafe(sessionId.slice(0, 8))} reports another folder`);
          this.audit({ ts: at, username: l.username, host: l.host, session_id: sessionId, action: 'launch', outcome: 'wrong_folder', detail: '', prompt_length: null });
          this.d.launchEvent({ id: lid, host: l.host, state: 'failed', cwd: l.cwd, code: 'wrong_folder' });
        } else {
          const running = l.state === 'starting' || l.state === 'needs_trust' || l.state === 'unknown';
          this.d.store.updateLaunch(lid, { linked_at: at, ...(running ? { state: 'running' } : {}), ...(same === true ? { folder: 'verified' } : {}) }, at);
          this.d.log(`launch: ${lid.slice(0, 8)} linked to session ${logSafe(sessionId.slice(0, 8))}${same === true ? ' (folder verified)' : ''}`);
          if (running) this.d.launchEvent({ id: lid, host: l.host, state: 'running', cwd: l.cwd });
        }
      }
    }
  }

  // ---- launches ----

  private armUnknown(id: string, host: string): void {
    if (this.closed || this.unknownTimers.has(id) || this.d.live.hostAgent(host)) return;
    this.unknownTimers.set(
      id,
      setTimeout(() => {
        if (this.closed) return;
        this.unknownTimers.delete(id);
        const l = this.d.store.getLaunch(id);
        if (!l || (l.state !== 'starting' && l.state !== 'needs_trust') || this.d.live.hostAgent(host)) return;
        this.d.store.updateLaunch(id, { state: 'unknown' }, this.iso());
        this.d.log(`launch: ${id.slice(0, 8)} ${logSafe(host)} unknown (host gone)`);
        this.d.launchEvent({ id, host, state: 'unknown', cwd: l.cwd });
      }, this.t.unknownMs).unref(),
    );
  }

  /** A host's agent came or went. */
  onHostState(host: string, connected: boolean): void {
    // At shutdown the agents go after this module has closed: nothing to do then.
    if (this.closed) return;
    const h = host.toLowerCase();
    if (connected) {
      const a = this.d.live.hostAgent(h);
      if (a) this.platforms.set(h, a.hello.os.platform);
      for (const [id, t] of this.unknownTimers) {
        const l = this.d.store.getLaunch(id);
        if (l && l.host === h) {
          clearTimeout(t);
          this.unknownTimers.delete(id);
        }
      }
      return;
    }
    for (const l of this.d.store.openLaunches()) if (l.host === h) this.armUnknown(l.id, h);
  }

  /** `{"t":"launch","launch","state","code"}` from a host's agent. Only for a launch that host owns. */
  onLaunchFrame(host: string, f: { launch: string; state: string; code: string | null }): void {
    if (this.closed) return;
    const l = UUID_RE.test(f.launch) ? this.d.store.getLaunch(f.launch.toLowerCase()) : null;
    if (!l || l.host !== host.toLowerCase()) return;
    if (FINAL.has(l.state) || l.state === f.state) return;
    const code = f.state === 'failed' ? (f.code ?? 'failed') : null;
    this.d.store.updateLaunch(l.id, { state: f.state, code }, this.iso());
    this.d.log(`launch: ${l.id.slice(0, 8)} ${logSafe(l.host)} -> ${f.state}${code ? ` (${code})` : ''}`);
    this.d.launchEvent({ id: l.id, host: l.host, state: f.state, cwd: l.cwd, ...(code ? { code } : {}) });
  }

  /** Host checks shared by launches, dirs and steering. */
  private hostFor(host: string, cap: 'launch' | 'steer'): { ok: true; platform: string; agent: NonNullable<ReturnType<Live['hostAgent']>> } | { ok: false; reply: Reply } {
    const a = this.d.live.hostAgent(host);
    if (!a) return { ok: false, reply: { status: 409, body: { error: 'host_offline' } } };
    if (!a.caps.has(cap)) return { ok: false, reply: { status: 403, body: { error: 'not_allowed' } } };
    return { ok: true, platform: a.hello.os.platform, agent: a };
  }

  /** `POST /api/launches`. 4.1: the controller's launches come through here too, with actor `controller`. */
  async launch(raw: string, username: string, actor: 'controller' | null = null): Promise<Reply> {
    let o: unknown;
    try {
      o = JSON.parse(raw);
    } catch {
      return { status: 400, body: { error: 'bad_request' } };
    }
    if (!isObj(o)) return { status: 400, body: { error: 'bad_request' } };
    for (const k of Object.keys(o)) if (!['host', 'cwd', 'mode', 'project', 'role', 'prompt'].includes(k)) return { status: 400, body: { error: 'bad_request' } };
    if (!str(o.host, 64, 1) || typeof o.cwd !== 'string' || typeof o.mode !== 'string') return { status: 400, body: { error: 'bad_request' } };
    const project = o.project ?? null;
    const role = o.role ?? null;
    const prompt = o.prompt ?? null;
    const h = this.hostFor(o.host, 'launch');
    if (!h.ok) return h.reply;
    const host = o.host.toLowerCase();
    if (!isAbsolute(o.cwd, h.platform)) return { status: 400, body: { error: 'bad_cwd' } };
    const modes = h.agent.hello.launch?.modes ?? [];
    if (!(RING_MODES as readonly string[]).includes(o.mode) || !modes.includes(o.mode)) return { status: 400, body: { error: 'bad_mode' } };
    if (project !== null) {
      const reg = this.d.registry();
      if (typeof project !== 'string' || !reg || !reg.projects.some((p) => p.id === project)) return { status: 400, body: { error: 'bad_project' } };
    }
    if (role !== null && (typeof role !== 'string' || !ROLE_RE.test(role) || project === null)) return { status: 400, body: { error: 'bad_role' } };
    const label = project === null ? '' : role === null ? (project as string) : `${project}/${role}`;
    if (label !== '' && !LABEL_RE.test(label)) return { status: 400, body: { error: 'bad_label' } };
    let text: string | null = null;
    if (prompt !== null) {
      const c = checkText(prompt);
      if (!c.ok) return { status: 400, body: { error: c.code } };
      text = c.text;
    }
    const id = crypto.randomUUID();
    const at = this.iso();
    const row: LaunchRow = {
      id,
      created_at: at,
      updated_at: at,
      username,
      host,
      cwd: o.cwd,
      mode: o.mode,
      label,
      project: project as string | null,
      prompt_length: text ? text.length : 0,
      session_id: null,
      tmux: null,
      pane: null,
      state: 'starting',
      code: null,
      trust_by: null,
      linked_at: null,
      folder: null,
    };
    this.d.store.addLaunch(row);
    if (actor) this.d.store.setLaunchActor(id, actor);
    this.d.log(`launch: ${logSafe(username)} ${id.slice(0, 8)} ${logSafe(host)} mode ${o.mode}${label ? ` label ${logSafe(label)}` : ''}${text ? ` (prompt ${text.length} characters)` : ''}`);
    const r = await this.d.live.request(
      host,
      { op: 'session.launch', launch: id, cwd: o.cwd, mode: o.mode, label, prompt: text },
      {
        ok: (b) =>
          typeof b.session_id === 'string' && UUID_RE.test(b.session_id) && str(b.tmux, 64, 1) && typeof b.pane === 'string' && PANE_RE.test(b.pane)
            ? {
                session_id: b.session_id.toLowerCase(),
                tmux: b.tmux,
                pane: b.pane,
                // fyre: the agent could not check the folder (psmux). Whitelisted: nothing else is kept.
                folder: b.folder === 'unverified' ? ('unverified' as const) : null,
              }
            : null,
      },
    );
    const now = this.iso();
    if (r.kind === 'ok') {
      this.d.store.updateLaunch(
        id,
        { session_id: r.value.session_id, tmux: r.value.tmux, pane: r.value.pane, ...(r.value.folder ? { folder: r.value.folder } : {}) },
        now,
      );
      this.unlinked.set(r.value.session_id, id);
      this.d.launchEvent({ id, host, state: 'starting', cwd: o.cwd });
      const cur = this.d.store.getLaunch(id)!;
      return {
        status: 201,
        body: {
          launch: { id, host, cwd: o.cwd, mode: o.mode, label, state: cur.state, session_id: r.value.session_id, ...(cur.folder ? { folder: cur.folder } : {}) },
        },
      };
    }
    if (r.kind === 'error') {
      this.d.store.updateLaunch(id, { state: 'failed', code: r.code }, now);
      this.d.log(`launch: ${id.slice(0, 8)} refused by ${logSafe(host)} (${r.code})`);
      return { status: r.code === 'not_allowed' ? 403 : 400, body: { error: r.code } };
    }
    // The agent may have started it: the launch stays `starting` and becomes `unknown` without its host.
    if (r.kind === 'offline') {
      this.armUnknown(id, host);
      return { status: 409, body: { error: 'host_offline', launch: id } };
    }
    this.d.store.updateLaunch(id, { state: 'unknown' }, now);
    return { status: 504, body: { error: 'timeout', launch: id } };
  }

  /** `POST /api/launches/<id>/trust` `{"trust":bool}`: only while the launch waits for it. */
  async trust(id: string, raw: string, username: string): Promise<Reply> {
    let o: unknown;
    try {
      o = JSON.parse(raw);
    } catch {
      return { status: 400, body: { error: 'bad_request' } };
    }
    if (!isObj(o) || Object.keys(o).length !== 1 || typeof o.trust !== 'boolean') return { status: 400, body: { error: 'bad_request' } };
    const l = UUID_RE.test(id) ? this.d.store.getLaunch(id.toLowerCase()) : null;
    if (!l) return { status: 404, body: { error: 'not_found' } };
    if (l.state !== 'needs_trust') return { status: 409, body: { error: 'not_waiting', state: l.state } };
    if (!this.d.live.hostAgent(l.host)) return { status: 409, body: { error: 'host_offline' } };
    this.d.log(`launch: ${logSafe(username)} ${o.trust ? 'trusts' : 'does not trust'} the folder of ${l.id.slice(0, 8)}`);
    const r = await this.d.live.request(l.host, { op: 'launch.trust', launch: l.id, trust: o.trust }, { ok: () => ({}) });
    if (r.kind === 'ok') {
      this.d.store.updateLaunch(l.id, { trust_by: username }, this.iso());
      return { status: 200, body: { ok: true } };
    }
    if (r.kind === 'error') return { status: 409, body: { error: r.code } };
    if (r.kind === 'offline') return { status: 409, body: { error: 'host_offline' } };
    return { status: 504, body: { error: 'timeout' } };
  }

  launches(): { launches: LaunchItem[] } {
    return { launches: this.d.store.listLaunches(LAUNCHES_LISTED).map(launchItem) };
  }

  // ---- steering ----

  /** `POST /api/sessions/<id>/(prompt|interrupt|end|mode)`. The pane and socket are the hub's own. */
  async steer(sessionId: string, action: Action, raw: string, username: string): Promise<Reply> {
    const s = this.d.session(sessionId);
    if (!s) return { status: 404, body: { error: 'no such session' } };
    let o: unknown = {};
    if (raw.trim() !== '') {
      try {
        o = JSON.parse(raw);
      } catch {
        return { status: 400, body: { error: 'bad_request' } };
      }
    }
    const allowed: Record<Action, string[]> = { prompt: ['text', 'clear'], interrupt: [], end: ['force'], mode: ['mode'] };
    if (!isObj(o)) return { status: 400, body: { error: 'bad_request' } };
    for (const k of Object.keys(o)) if (!allowed[action].includes(k)) return { status: 400, body: { error: 'bad_request' } };
    const host = s.host.toLowerCase();
    const log = (outcome: string, detail = '', length: number | null = null) => this.audit({ ts: this.iso(), username, host, session_id: s.id, action, outcome, detail, prompt_length: length });

    let payload: Obj;
    let detail = '';
    let length: number | null = null;
    if (action === 'prompt') {
      if (o.clear !== undefined && typeof o.clear !== 'boolean') return { status: 400, body: { error: 'bad_request' } };
      const c = checkText(o.text);
      if (!c.ok) {
        log(c.code, '', typeof o.text === 'string' ? o.text.length : null);
        return { status: 400, body: { error: c.code } };
      }
      length = c.text.length;
      detail = o.clear === true ? 'clear' : '';
      payload = { op: 'session.prompt', text: c.text, clear: o.clear === true };
    } else if (action === 'interrupt') {
      payload = { op: 'session.interrupt' };
    } else if (action === 'end') {
      if (o.force !== undefined && typeof o.force !== 'boolean') return { status: 400, body: { error: 'bad_request' } };
      detail = o.force === true ? 'force' : '';
      payload = { op: 'session.end', force: o.force === true };
    } else {
      if (typeof o.mode !== 'string') return { status: 400, body: { error: 'bad_request' } };
      detail = o.mode.slice(0, 40);
      payload = { op: 'session.mode', mode: o.mode };
    }
    const h = this.hostFor(host, 'steer');
    if (!h.ok) {
      log((h.reply.body as { error: string }).error, detail, length);
      return h.reply;
    }
    if (action === 'mode') {
      const steerModes = h.agent.hello.steer?.modes;
      if (!(RING_MODES as readonly string[]).includes(o.mode as string) || (steerModes && !steerModes.includes(o.mode as string))) {
        log('bad_mode', detail);
        return { status: 400, body: { error: 'bad_mode' } };
      }
    }
    const p = this.panes.get(s.id);
    if (!p || p.host !== host) {
      log('not_steerable', detail, length);
      return { status: 409, body: { error: 'not_steerable' } };
    }
    if (this.inflight.has(s.id)) {
      log('busy', detail, length);
      return { status: 409, body: { error: 'busy' } };
    }
    this.inflight.add(s.id);
    let r: OpResult<Obj>;
    try {
      // The pane, socket and (psmux) session name are the hub's own, from the hook; `session` only when the hook sent one.
      // 4.1: `session_id` says which Claude Code session is meant. tmux and psmux go by the pane and ignore it;
      // agent-shell's Chat session answers only for its own id, so a session that merely claims the Chat pane
      // (pane fields come from a process's environment) cannot have a prompt typed into the Chat.
      r = await this.d.live.request<Obj>(host, { ...payload, pane: p.pane, socket: p.socket, ...(p.session ? { session: p.session } : {}), session_id: s.id }, { ok: (b) => okOf(action, b), err: errExtra });
    } finally {
      this.inflight.delete(s.id);
    }
    if (r.kind === 'ok') {
      const v = r.value;
      log(String(v.outcome ?? v.mode ?? 'ok'), detail, length);
      if (action === 'interrupt' && v.outcome === 'interrupted') this.markInterrupted(s.id, username);
      if (action === 'mode' && typeof v.mode === 'string') this.storeMode(s.id, v.mode);
      return { status: 200, body: { ok: true, ...v } };
    }
    if (r.kind === 'error') {
      log(r.code, detail, length);
      if (action === 'mode' && r.code === 'mode_not_set' && typeof r.extra.mode === 'string') this.storeMode(s.id, r.extra.mode);
      return { status: 409, body: { error: r.code, ...r.extra } };
    }
    if (r.kind === 'offline') {
      log('host_offline', detail, length);
      return { status: 409, body: { error: 'host_offline' } };
    }
    log('timeout', detail, length);
    return { status: 504, body: { error: 'timeout' } };
  }

  private markInterrupted(id: string, by: string): void {
    const cur = this.d.session(id);
    if (!cur) return;
    const next = this.d.interrupt(cur, this.iso());
    this.d.updateSession(next);
    this.d.interrupted?.(cur, next, by);
  }

  private storeMode(id: string, mode: string): void {
    const cur = this.d.session(id);
    if (cur && cur.permission_mode !== mode) this.d.updateSession({ ...cur, permission_mode: mode });
  }

  private audit(r: SteerLogRow): void {
    try {
      this.d.store.addSteerLog(r);
    } catch (e) {
      this.d.log(`steer: audit write failed: ${logSafe((e as Error).message)}`);
    }
    this.d.log(
      `steer: ${logSafe(r.username)} ${r.action} ${logSafe(r.host)} session ${logSafe(r.session_id.slice(0, 8))}: ${logSafe(r.outcome)}${r.detail ? ` [${logSafe(r.detail)}]` : ''}${r.prompt_length !== null ? ` (${r.prompt_length} characters)` : ''}`,
    );
  }

  steerLog(limit: number): { items: SteerLogRow[] } {
    return { items: this.d.store.listSteerLog(limit) };
  }

  // ---- folders ----

  /** `GET /api/hosts/<host>/folders`: the host's registry project folders, then recent session folders. */
  folders(hostIn: string): Reply {
    const host = hostIn.toLowerCase();
    // The platform from the agent's hello, now or the last one since the hub started (so fyre's
    // Windows folders stay listed while it is away); a host never heard from is taken as POSIX.
    const platform = this.d.live.hostAgent(host)?.hello.os.platform ?? this.platforms.get(host) ?? 'linux';
    const ok = (p: string) => isAbsolute(p, platform);
    const reg = this.d.registry();
    const projects: Array<{ id: string; name: string; cwd: string }> = [];
    for (const p of reg?.projects ?? []) {
      for (const e of p.paths) {
        if (e.host !== undefined && e.host.toLowerCase() !== host) continue;
        if (!ok(e.path)) continue;
        projects.push({ id: p.id, name: p.name, cwd: e.path });
      }
    }
    const since = new Date(this.d.now() - FOLDERS_DAYS_MS).toISOString();
    const recent = this.d.store.recentFolders(host, since, FOLDERS_RECENT).filter((f) => ok(f.cwd));
    return { status: 200, body: { host, projects, recent } };
  }

  /** `GET /api/hosts/<host>/dirs?path=`: relayed to the agent's `fs.dirs`, its answer checked (names only). */
  async dirs(hostIn: string, path: string | null): Promise<Reply> {
    const h = this.hostFor(hostIn, 'launch');
    if (!h.ok) return h.reply;
    if (!isAbsolute(path, h.platform)) return { status: 400, body: { error: 'bad_path' } };
    const r = await this.d.live.request(
      hostIn.toLowerCase(),
      { op: 'fs.dirs', path },
      {
        ok: (b) => {
          if (!str(b.path, 4096, 1) || typeof b.truncated !== 'boolean' || !Array.isArray(b.dirs) || b.dirs.length > DIRS_MAX) return null;
          for (const n of b.dirs) if (!isDirName(n, h.platform)) return null;
          return { path: b.path, dirs: [...(b.dirs as string[])], truncated: b.truncated };
        },
      },
    );
    if (r.kind === 'ok') return { status: 200, body: r.value };
    if (r.kind === 'error') return { status: r.code === 'not_allowed' ? 403 : 409, body: { error: r.code } };
    if (r.kind === 'offline') return { status: 409, body: { error: 'host_offline' } };
    return { status: 504, body: { error: 'timeout' } };
  }

  close(): void {
    this.closed = true;
    for (const t of this.unknownTimers.values()) clearTimeout(t);
    this.unknownTimers.clear();
  }
}

/**
 * fyre: is the folder a session reports the one it was launched in? By the host's platform, no realpath:
 * Windows case-insensitive with `/` and `\` equal; POSIX exact; no trailing separator either way;
 * on macOS `/x` and `/private/x` are the same (and nothing else is).
 */
export function sameFolder(a: string, b: string, platform: string): boolean {
  if (platform === 'win32') {
    const n = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
    return n(a) === n(b);
  }
  const n = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p);
  const x = n(a);
  const y = n(b);
  if (x === y) return true;
  return platform === 'darwin' && (x === '/private' + y || y === '/private' + x);
}

/** The ok answer of each steering op, rebuilt with known fields only. */
function okOf(action: Action, b: Obj): Obj | null {
  const outcomes: Record<Action, string[]> = { prompt: ['sent', 'queued'], interrupt: ['interrupted', 'no_effect'], end: ['ended'], mode: [] };
  if (action === 'mode') return typeof b.mode === 'string' && (ALL_MODES as readonly string[]).includes(b.mode) ? { mode: b.mode } : null;
  return typeof b.outcome === 'string' && outcomes[action].includes(b.outcome) ? { outcome: b.outcome } : null;
}

/** Whitelisted extra fields of a steering refusal: `stops` (work_running), `mode` (mode_not_set), `state` (dialog_open). */
function errExtra(e: Obj): Obj {
  const out: Obj = {};
  if (Array.isArray(e.stops) && e.stops.length <= 20 && e.stops.every((x) => str(x, 300))) out.stops = (e.stops as string[]).map((x) => x.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' '));
  if (typeof e.mode === 'string' && (ALL_MODES as readonly string[]).includes(e.mode)) out.mode = e.mode;
  if (typeof e.state === 'string' && (PANE_STATES as readonly string[]).includes(e.state)) out.state = e.state;
  // `cleared`: the agent cleared the terminal's input box (a prompt sent with clear) and then could not send.
  if (e.cleared === true) out.cleared = true;
  return out;
}
