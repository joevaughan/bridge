// A fake host agent (PHASE1.md section 11.6) for the tests and for
// scripts/fake-agent.mjs: it connects to a hub with a host token, reports a
// made-up inventory, serves a canned transcript, and runs pretend terminals
// that echo input (in keys mode only) and can print a line every so often.
// No tmux, no files: nothing here touches the machine it runs on.
import { WebSocket } from 'ws';
import type { RawData } from 'ws';
import { AGENT_PROTOCOL } from './wire';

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
      os: { platform: process.platform, release: 'fake' },
      tmux: '3.4',
      claude: '2.0.0 (fake)',
      caps: this.opts.caps ?? ['inventory', 'transcripts', 'terminals', 'keys'],
      ...(this.opts.runtime !== undefined ? { runtime: this.opts.runtime } : {}),
      ...(this.opts.systemNode !== undefined ? { system_node: this.opts.systemNode } : {}),
      ...(this.opts.terminalKind !== undefined ? { terminal_kind: this.opts.terminalKind } : {}),
      ...(this.opts.helloExtra ?? {}),
    });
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
