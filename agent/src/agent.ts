import WebSocket from "ws";
import { agentEndpoint, readToken, type Config } from "./config";
import { log } from "./log";
import { takeInventory, type Inventory, type RawProc } from "./inventory";
import { Terminal, TerminalError } from "./tmux/terminal";
import { tmuxSupported, type Tmux } from "./tmux/runner";
import { readTranscript, SESSION_ID_RE, MAX_ITEMS } from "./transcript";
import { AGENT_VERSION, hostVersions, type HostVersions } from "./versions";

export const SUBPROTOCOL = "bridge-agent.v1";
export const MAX_FRAME = 512 * 1024;
export const BACKOFF_S = [1, 2, 5, 10, 30, 60];
export const MAX_TERMINALS = 4;
const DATA_CHUNK = 192 * 1024; // raw bytes per term.data (base64 stays under 512 KB)
const DROP_ABOVE = 1024 * 1024; // queued bytes per terminal before dropping
const WS_HIGH_WATER = 512 * 1024;

export interface AgentOptions {
  config: Config;
  tmux: Tmux;
  projectsRoot: string;
  procs?: () => Promise<RawProc[]>;
  versions?: () => Promise<HostVersions>;
  /** seconds; tests shorten it */
  backoff?: number[];
  silenceMs?: number;
  pingMs?: number;
  /** extra ws client options (tests: e.g. a CA) */
  wsOptions?: WebSocket.ClientOptions;
}

type TermId = string | number;

interface TermSession {
  id: TermId;
  term: Terminal | null;
  opened: boolean;
  queue: Buffer[];
  queued: number;
  dropping: boolean;
  timer: NodeJS.Timeout | null;
  closed: boolean;
}

export function validTermId(v: unknown): v is TermId {
  return (typeof v === "string" && v.length > 0 && v.length <= 64) || (typeof v === "number" && Number.isSafeInteger(v));
}

const validDim = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 2 && v <= 500;

export class Agent {
  private ws: WebSocket | null = null;
  private stopped = false;
  private attempt = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private invTimer: NodeJS.Timeout | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private pinger: NodeJS.Timeout | null = null;
  private lastHeard = 0;
  private lastState = "";
  private welcomed = false;
  private features = { transcripts: false, terminals: false };
  private intervalS = 15;
  private lastSent: string | null = null;
  private latest: Inventory | null = null;
  private versions: HostVersions | null = null;
  private terms = new Map<string, TermSession>();
  private connSeq = 0;

  constructor(private readonly opt: AgentOptions) {}

  /** State changes only: the same state twice in a row is logged once. */
  private state(s: string): void {
    if (s === this.lastState) return;
    this.lastState = s;
    log(s);
  }

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.closeAllTerminals("agent stopping");
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    this.welcomed = false;
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          ws.terminate();
          resolve();
        }, 1000);
        ws.once("close", () => {
          clearTimeout(t);
          resolve();
        });
        try {
          ws.close(1001, "agent stopping");
        } catch {
          ws.terminate();
        }
      });
    }
    this.state("stopped");
  }

  get terminalCount(): number {
    return this.terms.size;
  }

  get connected(): boolean {
    return this.welcomed;
  }

  private caps(): string[] {
    const c = ["inventory"];
    const a = this.opt.config.allow;
    if (a.transcripts) c.push("transcripts");
    if (a.terminals && tmuxSupported(this.versions?.tmux ?? null)) {
      c.push("terminals");
      if (a.keys) c.push("keys");
    }
    return c;
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const seq = ++this.connSeq;
    let token: string;
    try {
      token = readToken(this.opt.config.tokenFile);
    } catch (e) {
      this.state(`cannot read the token file (${(e as Error).message.replace(/:.*$/, "")}); retrying`);
      this.retry();
      return;
    }
    try {
      this.versions = await (this.opt.versions ?? (() => hostVersions(this.opt.tmux)))();
    } catch {
      this.versions = { node: process.versions.node, os: { platform: process.platform, release: "" }, tmux: null, claude: null };
    }
    if (this.stopped || seq !== this.connSeq) return;
    const ws = new WebSocket(agentEndpoint(this.opt.config.url), SUBPROTOCOL, {
      headers: { Authorization: `Bearer ${token}`, "X-Bridge-Host": this.opt.config.host },
      maxPayload: MAX_FRAME,
      handshakeTimeout: 10_000,
      perMessageDeflate: false,
      ...this.opt.wsOptions,
    });
    this.ws = ws;
    let failed = false;
    const fail = () => {
      if (failed) return;
      failed = true;
      this.onDisconnect(ws);
    };
    ws.on("unexpected-response", (req, res) => {
      // 401/403: logged once (state() dedups), retried with back-off.
      this.state(`hub refused the agent connection: HTTP ${res.statusCode}`);
      res.resume();
      req.destroy();
      fail();
    });
    ws.on("error", (e: NodeJS.ErrnoException) => {
      if (!this.welcomed) this.state(`hub unreachable (${e.code ?? "error"})`);
      fail();
    });
    ws.on("close", () => fail());
    ws.on("open", () => {
      if (ws.protocol !== SUBPROTOCOL) {
        this.state("hub did not accept subprotocol bridge-agent.v1");
        ws.terminate();
        return;
      }
      this.lastHeard = Date.now();
      this.startWatchdog(ws);
      this.send({
        t: "hello",
        v: 1,
        host: this.opt.config.host,
        agent_version: AGENT_VERSION,
        node: this.versions!.node,
        os: this.versions!.os,
        tmux: this.versions!.tmux,
        claude: this.versions!.claude,
        caps: this.caps(),
      });
    });
    ws.on("ping", () => (this.lastHeard = Date.now()));
    ws.on("pong", () => (this.lastHeard = Date.now()));
    ws.on("message", (data, isBinary) => {
      // Frames from a socket that is no longer ours (e.g. after stop()) are ignored.
      if (this.ws !== ws || this.stopped) return;
      this.lastHeard = Date.now();
      if (isBinary) return;
      let f: unknown;
      try {
        f = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!f || typeof f !== "object" || Array.isArray(f)) return;
      void this.frame(f as Record<string, unknown>);
    });
  }

  private onDisconnect(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.ws = null;
    const was = this.welcomed;
    this.welcomed = false;
    this.clearTimers();
    // Every control client goes with the socket.
    this.closeAllTerminals("hub disconnected");
    if (was) this.state("disconnected from hub");
    this.retry();
  }

  private retry(): void {
    if (this.stopped || this.retryTimer) return;
    const table = this.opt.backoff ?? BACKOFF_S;
    const s = table[Math.min(this.attempt, table.length - 1)];
    this.attempt++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, s * 1000);
  }

  private clearTimers(): void {
    for (const t of [this.invTimer, this.watchdog, this.pinger]) if (t) clearTimeout(t);
    this.invTimer = this.watchdog = this.pinger = null;
  }

  private startWatchdog(ws: WebSocket): void {
    const silence = this.opt.silenceMs ?? 60_000;
    const tick = Math.min(5000, Math.max(50, Math.floor(silence / 4)));
    this.watchdog = setInterval(() => {
      if (Date.now() - this.lastHeard > silence) {
        this.state("hub silent too long; reconnecting");
        ws.terminate();
      }
    }, tick);
    this.pinger = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, this.opt.pingMs ?? 20_000);
  }

  private send(obj: unknown): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    const s = JSON.stringify(obj);
    if (Buffer.byteLength(s) > MAX_FRAME) return false;
    ws.send(s);
    return true;
  }

  // ---------- frames from the hub ----------

  private async frame(f: Record<string, unknown>): Promise<void> {
    switch (f.t) {
      case "welcome":
        return this.onWelcome(f);
      case "req":
        if (this.welcomed) this.onReq(f);
        return;
      case "term.open":
        if (this.welcomed) await this.onTermOpen(f);
        return;
      case "term.mode":
        if (this.welcomed) await this.onTermMode(f);
        return;
      case "term.input":
        if (this.welcomed) this.onTermInput(f);
        return;
      case "term.resize":
        if (this.welcomed) this.onTermResize(f);
        return;
      case "term.close":
        if (validTermId(f.term)) this.closeTerminal(f.term, null);
        return;
      default:
        return; // frames we do not understand are ignored
    }
  }

  private onWelcome(f: Record<string, unknown>): void {
    const feats = (f.features && typeof f.features === "object" ? f.features : {}) as Record<string, unknown>;
    this.features = { transcripts: feats.transcripts === true, terminals: feats.terminals === true };
    const iv = f.inventory_interval_s;
    this.intervalS = typeof iv === "number" && Number.isFinite(iv) ? Math.min(3600, Math.max(1, iv)) : 15;
    if (!this.welcomed) {
      this.welcomed = true;
      this.attempt = 0;
      this.lastSent = null;
      this.state(`connected to hub as ${this.opt.config.host}`);
      if (this.invTimer) clearTimeout(this.invTimer);
      void this.inventoryLoop();
    }
  }

  private async inventoryLoop(): Promise<void> {
    const ws = this.ws;
    if (!ws || this.stopped) return;
    try {
      const inv = await takeInventory({ tmux: this.opt.tmux, procs: this.opt.procs });
      this.latest = inv;
      if (this.ws !== ws || !this.welcomed) return;
      const key = JSON.stringify(inv);
      if (key === this.lastSent) this.send({ t: "inventory", same: true });
      else if (this.send({ t: "inventory", at: new Date().toISOString(), ...inv })) this.lastSent = key;
    } catch {
      /* try again next time */
    }
    if (this.ws !== ws || !this.welcomed || this.stopped) return;
    this.invTimer = setTimeout(() => void this.inventoryLoop(), this.intervalS * 1000);
  }

  private onReq(f: Record<string, unknown>): void {
    const id = f.id;
    if (typeof id !== "string" && typeof id !== "number") return;
    const err = (code: string, message: string) => this.send({ t: "res", id, ok: false, error: { code, message } });
    if (f.op !== "transcript.read") return void err("bad_request", "unknown op");
    if (!this.opt.config.allow.transcripts || !this.features.transcripts) return void err("not_allowed", "transcripts are off");
    if (typeof f.session_id !== "string" || !SESSION_ID_RE.test(f.session_id)) return void err("bad_request", "bad session_id");
    const int = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0;
    if (f.after !== undefined && f.after !== null && !int(f.after)) return void err("bad_request", "bad after");
    if (f.before !== undefined && f.before !== null && !int(f.before)) return void err("bad_request", "bad before");
    let limit = MAX_ITEMS;
    if (f.limit !== undefined && f.limit !== null) {
      if (!int(f.limit) || (f.limit as number) < 1) return void err("bad_request", "bad limit");
      limit = Math.min(MAX_ITEMS, f.limit as number);
    }
    try {
      const r = readTranscript(this.opt.projectsRoot, f.session_id, {
        after: (f.after as number | null | undefined) ?? null,
        before: (f.before as number | null | undefined) ?? null,
        limit,
      });
      this.send({ t: "res", id, ok: true, ...r });
    } catch {
      err("not_found", "transcript could not be read");
    }
  }

  // ---------- terminals ----------

  private termErr(term: TermId, code: string, message: string): void {
    this.send({ t: "term.error", term, code, message });
  }

  private async onTermOpen(f: Record<string, unknown>): Promise<void> {
    const id = f.term;
    if (!validTermId(id)) return;
    const key = String(id);
    if (!this.opt.config.allow.terminals || !this.features.terminals || !tmuxSupported(this.versions?.tmux ?? null))
      return this.termErr(id, "not_allowed", "terminals are off on this host");
    if (typeof f.session !== "string" || !validDim(f.cols) || !validDim(f.rows)) return this.termErr(id, "bad_request", "bad term.open");
    if (this.terms.has(key)) return this.termErr(id, "bad_request", "terminal id in use");
    if (this.terms.size >= MAX_TERMINALS) return this.termErr(id, "too_many", "at most 4 terminals per host");
    const ws = this.ws;
    const ts: TermSession = { id, term: null, opened: false, queue: [], queued: 0, dropping: false, timer: null, closed: false };
    this.terms.set(key, ts);
    // The name must equal (whole string) a session in the agent's own latest
    // inventory; if it is not there, take a fresh inventory once.
    const find = (inv: Inventory | null) => inv?.tmux.find((s) => s.name === f.session);
    let s = find(this.latest);
    if (!s) {
      try {
        this.latest = await takeInventory({ tmux: this.opt.tmux, procs: this.opt.procs });
      } catch {
        /* ignore */
      }
      s = find(this.latest);
    }
    if (ts.closed || this.ws !== ws) return void this.terms.delete(key);
    if (!s) {
      this.terms.delete(key);
      return this.termErr(id, "no_such_session", "no such tmux session");
    }
    let exitReason: string | null = null;
    try {
      const { term, snapshot } = await Terminal.open(this.opt.tmux, s.id, s.name, {
        onData: (d) => this.enqueue(ts, d),
        onSnapshot: (snap) => {
          ts.queue = [snap];
          ts.queued = snap.length;
          ts.dropping = false;
          this.schedule(ts);
        },
        onSize: (cols, rows) => {
          if (ts.opened) this.send({ t: "term.size", term: id, cols, rows });
        },
        onExit: (reason) => {
          exitReason = reason;
          if (ts.opened) this.termExited(ts, reason);
        },
      });
      ts.term = term;
      if (ts.closed || this.ws !== ws) {
        term.close();
        this.terms.delete(key);
        return;
      }
      ts.opened = true;
      this.send({ t: "term.opened", term: id, pane: term.pane, cols: term.cols, rows: term.rows, snapshot: snapshot.toString("base64") });
      if (exitReason !== null) this.termExited(ts, exitReason);
      else this.schedule(ts);
    } catch (e) {
      this.terms.delete(key);
      if (e instanceof TerminalError) this.termErr(id, e.code, e.message);
      else this.termErr(id, "tmux_failed", "could not attach");
    }
  }

  private termExited(ts: TermSession, reason: string): void {
    if (ts.closed) return;
    this.flushNow(ts);
    ts.closed = true;
    if (ts.timer) clearTimeout(ts.timer);
    this.terms.delete(String(ts.id));
    this.send({ t: "term.exit", term: ts.id, reason });
  }

  private enqueue(ts: TermSession, d: Buffer): void {
    if (ts.closed || ts.dropping) return;
    ts.queue.push(d);
    ts.queued += d.length;
    if (ts.queued > DROP_ABOVE) {
      // The hub is too slow: drop what is queued and resend a fresh snapshot.
      ts.queue = [];
      ts.queued = 0;
      ts.dropping = true;
      void ts.term?.resync().then((ok) => {
        if (!ok) ts.dropping = false;
      });
      return;
    }
    this.schedule(ts);
  }

  private schedule(ts: TermSession, delay = 5): void {
    if (ts.timer || ts.closed || !ts.opened) return;
    ts.timer = setTimeout(() => {
      ts.timer = null;
      this.flush(ts);
    }, delay);
  }

  /** Coalesce queued output into term.data frames, respecting the socket's buffer. */
  private flush(ts: TermSession): void {
    if (ts.closed || !ts.queued) return;
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > WS_HIGH_WATER) return this.schedule(ts, 20);
    this.sendChunk(ts);
    if (ts.queued) this.schedule(ts, 1);
  }

  private flushNow(ts: TermSession): void {
    while (ts.queued && !ts.closed && this.ws?.readyState === WebSocket.OPEN) this.sendChunk(ts);
  }

  private sendChunk(ts: TermSession): void {
    const all = ts.queue.length === 1 ? ts.queue[0] : Buffer.concat(ts.queue);
    const chunk = all.subarray(0, DATA_CHUNK);
    const rest = all.subarray(chunk.length);
    ts.queue = rest.length ? [rest] : [];
    ts.queued = rest.length;
    this.send({ t: "term.data", term: ts.id, data: chunk.toString("base64") });
  }

  private async onTermMode(f: Record<string, unknown>): Promise<void> {
    if (!validTermId(f.term)) return;
    const ts = this.terms.get(String(f.term));
    if (!ts?.term || !ts.opened) return this.termErr(f.term, "not_found", "no such terminal");
    if (f.mode !== "watch" && f.mode !== "keys") return this.termErr(f.term, "bad_request", "bad mode");
    const allowKeys = this.opt.config.allow.keys && this.caps().includes("keys");
    const mode = await ts.term.setMode(f.mode, allowKeys);
    if (!ts.closed) this.send({ t: "term.mode", term: f.term, mode });
  }

  private onTermInput(f: Record<string, unknown>): void {
    if (!validTermId(f.term) || typeof f.data !== "string") return;
    const ts = this.terms.get(String(f.term));
    if (!ts?.term || !ts.opened || ts.term.mode !== "keys" || !this.opt.config.allow.keys) return;
    ts.term.input(Buffer.from(f.data, "base64"));
  }

  private onTermResize(f: Record<string, unknown>): void {
    if (!validTermId(f.term)) return;
    const ts = this.terms.get(String(f.term));
    if (!ts?.term || !ts.opened) return;
    if (!validDim(f.cols) || !validDim(f.rows)) return this.termErr(f.term, "bad_request", "cols and rows must be 2..500");
    const term = ts.term;
    void term.resize(f.cols, f.rows).then((applied) => {
      // In watch mode the real terminal's size rules: tell the hub what it is.
      if (!applied && !ts.closed) this.send({ t: "term.size", term: ts.id, cols: term.cols, rows: term.rows });
    });
  }

  private closeTerminal(id: TermId, reason: string | null): void {
    const ts = this.terms.get(String(id));
    if (!ts) return;
    ts.closed = true;
    if (ts.timer) clearTimeout(ts.timer);
    this.terms.delete(String(id));
    ts.term?.close();
    if (reason !== null) this.send({ t: "term.close", term: id, reason });
  }

  private closeAllTerminals(reason: string): void {
    for (const ts of [...this.terms.values()]) this.closeTerminal(ts.id, null);
    void reason;
  }

  /** Control-client pids still alive (tests). */
  controlPids(): number[] {
    return [...this.terms.values()].map((t) => t.term?.controlPid).filter((p): p is number => typeof p === "number");
  }
}
