// A fake host agent (PHASE1.md section 11.6) for the tests and for
// scripts/fake-agent.mjs: it connects to a hub with a host token, reports a
// made-up inventory, serves a canned transcript, and runs pretend terminals
// that echo input (in keys mode only) and can print a line every so often.
// No tmux, no files: nothing here touches the machine it runs on.
import { WebSocket } from 'ws';
import type { RawData } from 'ws';
import * as crypto from 'node:crypto';
import { AGENT_PROTOCOL } from './wire';
import { checkText } from './steer';

/** 2.3 (14.1): what a pane shows, as the fake agent pretends to read it. */
export interface FakePane {
  state: 'idle' | 'working' | 'permission' | 'question' | 'trust' | 'bypass' | 'exit_dialog' | 'overlay' | 'unknown';
  /** The mode the last line names, or null when a dialog covers it. */
  mode: string | null;
  /** What sits in the input box ('' = empty). */
  input: string;
  /** Started by this agent (`@bridge-launch`): `end` with force may kill it. */
  ours?: boolean;
}

export const FAKE_SOCKET = '/tmp/tmux-1000/default';
const RING = ['default', 'acceptEdits', 'plan', 'auto'];

export interface FakeTmux {
  name: string;
  /** cwd of its one pane; also the cwd of the Claude process in it, if `claude`. */
  cwd: string;
  claude?: boolean;
}

export interface FakeItem {
  i: number;
  ts: string | null;
  role: 'user' | 'assistant' | 'tool' | 'system';
  kind: 'text' | 'tool_use' | 'tool_result' | 'other';
  tool: string | null;
  text: string;
  truncated: boolean;
}

export interface FakeAgentOptions {
  /** Hub base URL: http(s)://… or ws(s)://… (the `/agent` path is added). */
  url: string;
  host: string;
  token: string;
  /** X-Bridge-Host to send; default `host`. */
  headerHost?: string;
  /** Host named in `hello`; default `host`. */
  helloHost?: string;
  /** Default: all four. */
  caps?: string[];
  tmux?: FakeTmux[];
  /** Canned transcripts by session id. Any other id answers `found: false`. */
  transcripts?: Record<string, FakeItem[]>;
  /** The host's own switch says no to keys: `term.mode keys` is answered with `watch`. */
  refuseKeys?: boolean;
  /** Never answer `term.open` (to test the hub's time-out). */
  silentOpen?: boolean;
  /** Never answer transcript requests. */
  silentTranscripts?: boolean;
  /** Print `tick <n>` into every open terminal this often (0 = never). */
  tickMs?: number;
  /** Subprotocol to offer; default bridge-agent.v1. `null` offers none. */
  protocol?: string | null;
  /** 1.4 hello fields (section 15.4), sent only when given. `node` overrides the version the agent claims to run on. */
  node?: string;
  runtime?: { name: string; version: string } | null;
  systemNode?: string | null;
  terminalKind?: string | null;
  /** Extra keys added to hello as-is (to test tolerance of unknown fields). */
  helloExtra?: Record<string, unknown>;
  /** Do not send hello (to test the hub's hello time-out). */
  noHello?: boolean;
  log?: (line: string) => void;
  // ---- 2.3 (PHASE2.md sections 13.1 and 14) ----
  /** hello `launch` (13.1); default with the launch cap: the ring, `default`, `["/"]`. */
  launch?: { modes: string[]; default_mode: string; roots: string[] };
  /** hello `steer` (not in 13.1; sent only when given). */
  steer?: { modes: string[] };
  /** `os.platform` in hello. */
  platform?: string;
  /** What a launch does after its reply: run, ask for trust, fail, or say nothing more. */
  launchBehavior?: 'run' | 'trust' | 'fail' | 'silent';
  launchFailCode?: string;
  /** Wait this long before the first launch frame. */
  launchDelayMs?: number;
  /** `launch.max` (13.1). */
  launchMax?: number;
  /** The server socket this agent owns (psmux: `/tmp/psmux-<pid>/<namespace>`). Default FAKE_SOCKET. */
  socket?: string;
  /** psmux: the hook events of launched sessions carry `tmux_session` (the tmux session name). */
  sendSessionName?: boolean;
  /** fyre: answer `session.launch` with `"folder":"unverified"` (psmux cannot tell). */
  launchFolderUnverified?: boolean;
  /** The cwd a launched session's hook events report (default: the launch's cwd, unchanged). */
  hookCwd?: (launchCwd: string) => string;
  /** Post the launched session's first hook event before the `running` frame (default after). */
  hookBeforeRunning?: boolean;
  /** What `fs.dirs` answers (default docs, src, tests). */
  dirs?: string[];
  /** Steering ops answer after this long (to exercise `busy`). */
  opDelayMs?: number;
  /** Ops never answered (to exercise the hub's time-out). */
  silentOps?: string[];
  /** A mode change does not take (`mode_not_set`). */
  modeSticks?: boolean;
  /** Post the reporting hook's events for launched sessions (SessionStart with the pane; SessionEnd on end). Needs `url`. */
  hookEvents?: boolean;
}

interface FakeTerm {
  session: string;
  mode: 'watch' | 'keys';
  cols: number;
  rows: number;
  tick: NodeJS.Timeout | null;
  n: number;
}

const DEFAULT_TMUX: FakeTmux[] = [{ name: 'demo', cwd: '/home/dev/demo', claude: true }];

export const DEFAULT_TRANSCRIPT: FakeItem[] = [
  { i: 1, ts: '2026-01-01T10:00:00.000Z', role: 'user', kind: 'text', tool: null, text: 'Please list the files.', truncated: false },
  { i: 2, ts: '2026-01-01T10:00:02.000Z', role: 'assistant', kind: 'tool_use', tool: 'Bash', text: 'ls', truncated: false },
  { i: 3, ts: '2026-01-01T10:00:03.000Z', role: 'tool', kind: 'tool_result', tool: 'Bash', text: 'README.md\nsrc', truncated: false },
  { i: 4, ts: '2026-01-01T10:00:05.000Z', role: 'assistant', kind: 'text', tool: null, text: 'There are two entries: README.md and src.', truncated: false },
];

function b64(s: string | Buffer): string {
  return Buffer.from(s).toString('base64');
}

export class FakeAgent {
  readonly ws: WebSocket;
  /** Every frame received from the hub, parsed. */
  readonly received: any[] = [];
  readonly terms = new Map<string, FakeTerm>();
  /** Inputs received per terminal, decoded (what would have gone to tmux). */
  readonly inputs = new Map<string, string>();
  welcome: any = null;
  closeCode: number | null = null;
  private readonly waiters: Array<{ pred: (f: any) => boolean; resolve: (f: any) => void }> = [];
  private readonly closeWaiters: Array<() => void> = [];
  readonly opts: FakeAgentOptions;
  private inventoryTimer: NodeJS.Timeout | null = null;

  constructor(opts: FakeAgentOptions) {
    this.opts = opts;
    const base = opts.url.replace(/^http/, 'ws').replace(/\/+$/, '');
    const protocols = opts.protocol === null ? [] : [opts.protocol ?? AGENT_PROTOCOL];
    this.ws = new WebSocket(base + '/agent', protocols, {
      headers: { Authorization: `Bearer ${opts.token}`, 'X-Bridge-Host': opts.headerHost ?? opts.host },
    });
    this.ws.on('open', () => {
      if (!opts.noHello) this.hello();
    });
    this.ws.on('message', (d: RawData) => this.onMessage(String(d)));
    this.ws.on('close', (code) => {
      this.closeCode = code;
      for (const t of this.terms.values()) if (t.tick) clearInterval(t.tick);
      this.terms.clear();
      if (this.inventoryTimer) clearInterval(this.inventoryTimer);
      for (const w of this.closeWaiters.splice(0)) w();
    });
    this.ws.on('error', () => {});
  }

  /** Connects and waits for `welcome`. Rejects when the hub refuses the upgrade. */
  static connect(opts: FakeAgentOptions, timeoutMs = 5000): Promise<FakeAgent> {
    const a = new FakeAgent(opts);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('fake agent: no welcome')), timeoutMs);
      a.ws.once('unexpected-response', (_req, res) => {
        clearTimeout(timer);
        reject(new Error(`fake agent: refused with ${res.statusCode}`));
      });
      a.ws.once('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      a.next((f) => f.t === 'welcome', timeoutMs).then(
        () => {
          clearTimeout(timer);
          resolve(a);
        },
        () => {},
      );
    });
  }

  /** Opens the socket and resolves with the HTTP status when the hub refuses, or 101. */
  static status(opts: FakeAgentOptions): Promise<number> {
    const a = new FakeAgent({ ...opts, noHello: true });
    return new Promise((resolve) => {
      a.ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      a.ws.once('open', () => {
        resolve(101);
        a.ws.close();
      });
      a.ws.once('error', () => resolve(0));
    });
  }

  private log(line: string): void {
    this.opts.log?.(line);
  }

  send(frame: unknown): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(typeof frame === 'string' ? frame : JSON.stringify(frame));
  }

  hello(): void {
    this.send({
      t: 'hello',
      v: 1,
      host: this.opts.helloHost ?? this.opts.host,
      agent_version: '0.0.0-fake',
      node: this.opts.node ?? process.version,
      os: { platform: this.opts.platform ?? process.platform, release: 'fake' },
      tmux: '3.4',
      claude: '2.0.0 (fake)',
      caps: this.opts.caps ?? ['inventory', 'transcripts', 'terminals', 'keys'],
      ...(this.opts.runtime !== undefined ? { runtime: this.opts.runtime } : {}),
      ...(this.opts.systemNode !== undefined ? { system_node: this.opts.systemNode } : {}),
      ...(this.opts.terminalKind !== undefined ? { terminal_kind: this.opts.terminalKind } : {}),
      ...(this.has('launch') ? { launch: this.opts.launch ?? { modes: [...RING], default_mode: 'default', roots: ['/'] } } : {}),
      ...(this.opts.steer ? { steer: this.opts.steer } : {}),
      ...(this.opts.helloExtra ?? {}),
    });
  }

  private has(cap: string): boolean {
    return (this.opts.caps ?? []).includes(cap);
  }

  // ---- 2.3: panes and launches ----

  /** Pane state by pane id; tests and the script set it. */
  readonly panes = new Map<string, FakePane>();
  /** Launches: id -> what the agent knows. */
  readonly launches = new Map<string, { session_id: string; tmux: string; pane: string; label: string; cwd: string; prompt: string | null; waitingTrust: boolean; alive: boolean }>();
  /** Every op request received (the prompt text included, so tests can check what was relayed). */
  readonly ops: any[] = [];
  private paneSeq = 100;
  private readonly busyPanes = new Set<string>();

  setPane(pane: string, p: Partial<FakePane>): void {
    const cur = this.panes.get(pane) ?? { state: 'idle', mode: 'default', input: '' };
    this.panes.set(pane, { ...cur, ...p });
  }

  /** Sends a `launch` frame (as the agent's pane watch would). */
  launchFrame(launch: string, state: string, code?: string): void {
    this.send({ t: 'launch', launch, state, ...(code ? { code } : {}) });
  }

  private async hook(name: string, sessionId: string, label: string, cwd: string, pane: string | null): Promise<void> {
    if (!this.opts.hookEvents) return;
    const base = this.opts.url.replace(/^ws/, 'http').replace(/\/+$/, '');
    try {
      await fetch(base + '/hooks/claude', {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.opts.token}`, 'X-Bridge-Host': this.opts.host, ...(label ? { 'X-Bridge-Label': label } : {}), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: sessionId,
          hook_event_name: name,
          cwd,
          ...(pane ? { tmux_pane: pane, tmux_socket: this.opts.socket ?? FAKE_SOCKET } : {}),
          ...(pane && this.opts.sendSessionName ? { tmux_session: label || `bridge-${sessionId.slice(0, 8)}` } : {}),
        }),
      });
    } catch {
      /* the hub is gone */
    }
  }

  private reply(f: any, body: Record<string, unknown>): void {
    const send = () => this.send({ t: 'res', id: f.id, ok: true, ...body });
    if (this.opts.opDelayMs && f.op !== 'session.launch' && f.op !== 'fs.dirs') setTimeout(send, this.opts.opDelayMs);
    else send();
  }

  private refuse(f: any, code: string, extra: Record<string, unknown> = {}): void {
    const send = () => this.send({ t: 'res', id: f.id, ok: false, error: { code, message: code, ...extra } });
    if (this.opts.opDelayMs && f.op !== 'session.launch' && f.op !== 'fs.dirs') setTimeout(send, this.opts.opDelayMs);
    else send();
  }

  private get win(): boolean {
    return (this.opts.platform ?? process.platform) === 'win32';
  }

  /** As the agent: absolute for its own platform (a drive path on Windows; UNC refused). */
  private absolute(p: unknown): p is string {
    if (typeof p !== 'string') return false;
    return this.win ? /^[A-Za-z]:[\\/]/.test(p) : p.startsWith('/');
  }

  private inRoots(p: string): boolean {
    const roots = this.opts.launch?.roots ?? [this.win ? 'C:\\' : '/'];
    if (this.win) {
      // Windows: case-insensitive, either slash.
      const n = (x: string) => x.replace(/\//g, '\\').toLowerCase().replace(/\\+$/, '');
      return roots.some((r) => n(p) === n(r) || n(p).startsWith(n(r) + '\\'));
    }
    return roots.some((r) => r === '/' || p === r || p.startsWith(r.endsWith('/') ? r : r + '/'));
  }

  /** 14.2 to 14.7, refusing as the real agent does. */
  private onOp(f: any): void {
    this.ops.push(f);
    if ((this.opts.silentOps ?? []).includes(f.op)) return;
    switch (f.op) {
      case 'session.launch':
        return this.opLaunch(f);
      case 'launch.trust': {
        const l = this.launches.get(f.launch);
        if (!l || !l.waitingTrust) return this.refuse(f, 'not_found');
        l.waitingTrust = false;
        this.reply(f, {});
        setTimeout(() => {
          if (f.trust === true) this.started(f.launch);
          else {
            l.alive = false;
            this.panes.delete(l.pane);
            this.launchFrame(f.launch, 'declined');
          }
        }, 20);
        return;
      }
      case 'fs.dirs':
        if (!this.has('launch')) return this.refuse(f, 'not_allowed');
        if (!this.absolute(f.path)) return this.refuse(f, 'bad_request');
        if (!this.inRoots(f.path)) return this.refuse(f, 'outside_roots');
        return this.reply(f, { path: f.path, dirs: this.opts.dirs ?? ['docs', 'src', 'tests'], truncated: false });
      case 'session.prompt':
      case 'session.interrupt':
      case 'session.end':
      case 'session.mode':
        return this.opSteer(f);
      default:
        return this.refuse(f, 'bad_request');
    }
  }

  private opLaunch(f: any): void {
    if (!this.has('launch')) return this.refuse(f, 'not_allowed');
    const alive = [...this.launches.values()].filter((l) => l.alive).length;
    if (alive >= (this.opts.launchMax ?? 8)) return this.refuse(f, 'too_many');
    if (!this.absolute(f.cwd)) return this.refuse(f, 'bad_cwd');
    if (!this.inRoots(f.cwd)) return this.refuse(f, 'outside_roots');
    const modes = (this.opts.launch?.modes ?? RING).filter((m) => m !== 'bypassPermissions' && m !== 'dontAsk');
    if (!modes.includes(f.mode)) return this.refuse(f, 'bad_mode');
    if (typeof f.label !== 'string' || (f.label !== '' && !/^[a-z0-9][a-z0-9-]{0,39}(\/[a-z0-9][a-z0-9-]{0,39})?$/.test(f.label))) return this.refuse(f, 'bad_label');
    if (f.prompt !== null) {
      const c = checkText(f.prompt);
      if (!c.ok) return this.refuse(f, c.code);
    }
    const session_id = crypto.randomUUID();
    const tmux = `bridge-${String(f.launch).slice(0, 8)}`;
    const pane = `%${++this.paneSeq}`;
    this.launches.set(f.launch, { session_id, tmux, pane, label: f.label, cwd: f.cwd, prompt: f.prompt, waitingTrust: false, alive: true });
    this.reply(f, { session_id, tmux, pane, ...(this.opts.launchFolderUnverified ? { folder: 'unverified' } : {}) });
    const go = () => {
      const b = this.opts.launchBehavior ?? 'run';
      if (b === 'silent') return;
      if (b === 'fail') {
        this.launches.get(f.launch)!.alive = false;
        return this.launchFrame(f.launch, 'failed', this.opts.launchFailCode ?? 'exited');
      }
      if (b === 'trust') {
        this.launches.get(f.launch)!.waitingTrust = true;
        this.setPane(pane, { state: 'trust', mode: null, input: '', ours: true });
        return this.launchFrame(f.launch, 'needs_trust');
      }
      this.started(f.launch);
    };
    setTimeout(go, this.opts.launchDelayMs ?? 20);
  }

  private started(launch: string): void {
    const l = this.launches.get(launch)!;
    this.setPane(l.pane, { state: l.prompt ? 'working' : 'idle', mode: 'default', input: '', ours: true });
    const cwd = this.opts.hookCwd ? this.opts.hookCwd(l.cwd) : l.cwd;
    if (this.opts.hookBeforeRunning) {
      void this.hook('SessionStart', l.session_id, l.label, cwd, l.pane).then(() => this.launchFrame(launch, 'running'));
      return;
    }
    this.launchFrame(launch, 'running');
    void this.hook('SessionStart', l.session_id, l.label, cwd, l.pane);
  }

  private opSteer(f: any): void {
    // Check 1 of 14.3.
    if (!this.has('steer')) return this.refuse(f, 'not_allowed');
    if (f.socket !== (this.opts.socket ?? FAKE_SOCKET)) return this.refuse(f, 'not_claude');
    const p = this.panes.get(f.pane);
    if (!p) return this.refuse(f, 'not_claude');
    const dialog = () => (p.state === 'unknown' ? this.refuse(f, 'unknown_state') : this.refuse(f, 'dialog_open', { state: p.state }));
    switch (f.op) {
      case 'session.prompt': {
        const c = checkText(f.text);
        if (!c.ok) return this.refuse(f, c.code);
        if (p.state !== 'idle' && p.state !== 'working') return dialog();
        if (p.input !== '') {
          if (f.clear !== true) return this.refuse(f, 'input_not_empty');
          p.input = '';
        }
        if (this.busyPanes.has(f.pane)) return this.refuse(f, 'busy');
        this.busyPanes.add(f.pane);
        const outcome = p.state === 'idle' ? 'sent' : 'queued';
        p.state = 'working';
        // Busy only while this prompt is being sent (until its answer goes out).
        if (this.opts.opDelayMs) setTimeout(() => this.busyPanes.delete(f.pane), this.opts.opDelayMs);
        else queueMicrotask(() => this.busyPanes.delete(f.pane));
        return this.reply(f, { outcome });
      }
      case 'session.interrupt':
        if (p.state === 'idle') return this.refuse(f, 'not_working');
        if (p.state !== 'working') return dialog();
        p.state = 'idle';
        return this.reply(f, { outcome: 'interrupted' });
      case 'session.end': {
        const kill = () => {
          this.panes.delete(f.pane);
          for (const l of this.launches.values()) {
            if (l.pane === f.pane) {
              l.alive = false;
              void this.hook('SessionEnd', l.session_id, l.label, l.cwd, null);
            }
          }
          this.reply(f, { outcome: 'ended' });
        };
        if (p.state === 'idle') return p.input === '' ? kill() : this.refuse(f, 'input_not_empty');
        if (p.state === 'working') return f.force === true ? kill() : this.refuse(f, 'work_running', { stops: ['1 shell: npm test'] });
        if (f.force === true && p.ours) return kill();
        return dialog();
      }
      case 'session.mode': {
        const allowed = this.opts.steer?.modes ?? RING;
        if (!RING.includes(f.mode) || !allowed.includes(f.mode)) return this.refuse(f, 'bad_mode');
        if (p.state !== 'idle' && p.state !== 'working') return dialog();
        if (!p.mode || !RING.includes(p.mode)) return this.refuse(f, 'mode_fixed');
        if (this.opts.modeSticks === false) {
          const i = RING.indexOf(p.mode);
          p.mode = RING[(i + 1) % RING.length];
          return this.refuse(f, 'mode_not_set', { mode: p.mode });
        }
        p.mode = f.mode;
        return this.reply(f, { mode: f.mode });
      }
    }
  }

  inventoryFrame(): unknown {
    const tmux = this.opts.tmux ?? DEFAULT_TMUX;
    return {
      t: 'inventory',
      at: new Date().toISOString(),
      tmux: tmux.map((s, i) => ({
        name: s.name,
        id: `$${i}`,
        created: '2026-01-01T09:00:00.000Z',
        attached: 0,
        panes: [{ id: `%${i}`, window: `@${i}`, active: true, tty: `/dev/pts/${i}`, cwd: s.cwd, command: s.claude ? 'claude' : 'bash', pid: 1000 + i, cols: 80, rows: 24 }],
      })),
      claude: tmux
        .map((s, i) => ({ s, i }))
        .filter(({ s }) => s.claude)
        .map(({ s, i }) => ({ pid: 2000 + i, cwd: s.cwd, tty: `/dev/pts/${i}`, started_at: '2026-01-01T09:00:00.000Z', pane: `%${i}`, tmux: s.name })),
    };
  }

  sendInventory(tmux?: FakeTmux[]): void {
    if (tmux) this.opts.tmux = tmux;
    this.send(this.inventoryFrame());
  }

  /** Resolves with the first frame matching `pred`, from index `from` of everything received (already received or still to come). */
  next(pred: (f: any) => boolean, timeoutMs = 5000, from = 0): Promise<any> {
    for (let i = from; i < this.received.length; i++) if (pred(this.received[i])) return Promise.resolve(this.received[i]);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve };
      this.waiters.push(w);
      setTimeout(() => {
        const k = this.waiters.indexOf(w);
        if (k >= 0) {
          this.waiters.splice(k, 1);
          reject(new Error('fake agent: timed out waiting for a frame'));
        }
      }, timeoutMs).unref();
    });
  }

  closed(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((r) => this.closeWaiters.push(r));
  }

  /** The real pane changed size (sent as the real agent does). */
  size(term: string, cols: number, rows: number): void {
    this.send({ t: 'term.size', term, cols, rows });
  }

  /** The host ends a terminal (tmux session killed underneath). */
  exit(term: string, reason = 'ended'): void {
    const t = this.terms.get(term);
    if (t?.tick) clearInterval(t.tick);
    this.terms.delete(term);
    this.send({ t: 'term.exit', term, reason });
  }

  data(term: string, text: string): void {
    this.send({ t: 'term.data', term, data: b64(text) });
  }

  close(): Promise<void> {
    const p = this.closed();
    this.ws.close();
    return p;
  }

  private onMessage(raw: string): void {
    let f: any;
    try {
      f = JSON.parse(raw);
    } catch {
      return;
    }
    this.received.push(f);
    for (const w of [...this.waiters]) {
      if (w.pred(f)) {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        w.resolve(f);
      }
    }
    switch (f.t) {
      case 'welcome':
        this.welcome = f;
        this.sendInventory();
        if (this.opts.tickMs) {
          // Re-send the inventory as a real agent would ("same" when nothing changed).
          this.inventoryTimer = setInterval(() => this.send({ t: 'inventory', same: true }), (f.inventory_interval_s ?? 15) * 1000);
          this.inventoryTimer.unref();
        }
        this.log(`fake-agent: welcome (features ${JSON.stringify(f.features)})`);
        return;
      case 'req':
        return this.onReq(f);
      case 'term.open':
        return this.onOpen(f);
      case 'term.mode': {
        const t = this.terms.get(f.term);
        if (!t) return;
        t.mode = f.mode === 'keys' && !this.opts.refuseKeys ? 'keys' : 'watch';
        this.send({ t: 'term.mode', term: f.term, mode: t.mode });
        this.log(`fake-agent: ${f.term} mode ${t.mode}`);
        return;
      }
      case 'term.input': {
        const t = this.terms.get(f.term);
        if (!t || t.mode !== 'keys') return; // a real agent drops input in watch mode too
        const bytes = Buffer.from(String(f.data), 'base64');
        this.inputs.set(f.term, (this.inputs.get(f.term) ?? '') + bytes.toString('utf8'));
        // Echo, as a shell would.
        this.send({ t: 'term.data', term: f.term, data: b64(bytes.toString('utf8').replace(/\r/g, '\r\n')) });
        return;
      }
      case 'term.resize': {
        const t = this.terms.get(f.term);
        if (!t) return;
        t.cols = f.cols;
        t.rows = f.rows;
        return;
      }
      case 'term.close': {
        const t = this.terms.get(f.term);
        if (t?.tick) clearInterval(t.tick);
        this.terms.delete(f.term);
        this.log(`fake-agent: ${f.term} closed by the hub (${f.reason})`);
        return;
      }
    }
  }

  private onReq(f: any): void {
    if (f.op !== 'transcript.read') return this.onOp(f);
    if (this.opts.silentTranscripts) return;
    if (f.op !== 'transcript.read') {
      this.send({ t: 'res', id: f.id, ok: false, error: { code: 'bad_request', message: 'unknown op' } });
      return;
    }
    const all = (this.opts.transcripts ?? {})[f.session_id];
    if (!all) {
      this.send({ t: 'res', id: f.id, ok: true, found: false, items: [], next: null, more: false, first: null });
      return;
    }
    // As agent/src/transcript.ts: `after` pages forwards (`next` = last line returned,
    // `more` = later lines exist); otherwise the newest items, ending before `before`
    // when given (`next` = the last line of the transcript, `more` false). `first` is
    // the first line returned, to pass as `before` for earlier items.
    const limit = typeof f.limit === 'number' ? Math.min(200, f.limit) : 200;
    const total = all.length > 0 ? all[all.length - 1].i : 0;
    let items: FakeItem[];
    let next: number | null;
    let more: boolean;
    if (typeof f.after === 'number') {
      items = all.filter((x) => x.i > f.after).slice(0, limit);
      const last = items.length > 0 ? items[items.length - 1].i : Math.min(f.after, total);
      next = last > 0 ? last : null;
      more = last < total;
    } else {
      const end = typeof f.before === 'number' ? f.before : Infinity;
      items = all.filter((x) => x.i < end).slice(-limit);
      next = total;
      more = false;
    }
    const first = items.length > 0 ? items[0].i : null;
    this.send({ t: 'res', id: f.id, ok: true, found: true, items, next, more, first });
  }

  private onOpen(f: any): void {
    if (this.opts.silentOpen) return;
    const tmux = this.opts.tmux ?? DEFAULT_TMUX;
    const k = tmux.findIndex((s) => s.name === f.session);
    if (k < 0) {
      this.send({ t: 'term.error', term: f.term, code: 'no_such_session', message: 'no such tmux session' });
      return;
    }
    if (this.terms.size >= 4) {
      this.send({ t: 'term.error', term: f.term, code: 'too_many', message: 'at most 4 terminals' });
      return;
    }
    const t: FakeTerm = { session: f.session, mode: 'watch', cols: f.cols, rows: f.rows, tick: null, n: 0 };
    this.terms.set(f.term, t);
    this.send({
      t: 'term.opened',
      term: f.term,
      pane: `%${k}`,
      cols: f.cols,
      rows: f.rows,
      snapshot: b64(`\x1b[1mfake terminal\x1b[0m: tmux session ${f.session} (${f.cols}x${f.rows})\r\n$ `),
    });
    this.log(`fake-agent: ${f.term} opened on ${f.session}`);
    if (this.opts.tickMs) {
      t.tick = setInterval(() => {
        t.n++;
        this.data(f.term, `tick ${t.n}\r\n`);
      }, this.opts.tickMs);
    }
  }
}
