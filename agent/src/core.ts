// The agent core: the hub connection, inventory, transcripts and terminals
// over any TerminalProvider. It never imports tmux code; the daemon passes
// a TmuxProvider in. Section 15 of docs/PHASE1.md.
import * as os from "node:os";
import WebSocket from "ws";
import { agentEndpoint, checkUrl, ConfigError, HOST_RE, type Allow } from "./config";
import { AGENT_VERSION, claudeVersion, systemNodeVersion, type HostVersions } from "./meta";
import { claudeProcs, link, type ClaudeProc, type RawProc } from "./procs";
import type { LaunchEvent, LaunchInfo, Mode, OpResult, PaneInfo, TerminalHandle, TerminalInfo, TerminalProvider } from "./provider";
import { LAUNCH_OPS, STEER_OPS, TERM_ERROR_CODES } from "./provider";
import { defaultProjectsRoot, MAX_ITEMS, readTranscript, SESSION_ID_RE } from "./transcript";

export const SUBPROTOCOL = "bridge-agent.v1";
export const MAX_FRAME = 512 * 1024;
export const BACKOFF_S = [1, 2, 5, 10, 30, 60];
export const MAX_TERMINALS = 4;
export const MAX_INPUT = 4096;
const DATA_CHUNK = 192 * 1024; // raw bytes per term.data (base64 stays under 512 KB)
const DROP_ABOVE = 1024 * 1024; // queued bytes per terminal before dropping
const WS_HIGH_WATER = 512 * 1024;
const SIZE_MAX = 10_000; // sizes the hub accepts in term.opened / term.size

export interface AgentState {
  connected: boolean;
  /** ISO time of the last change of `connected`. */
  since: string;
  /** The last problem (no secrets), or null after a successful connection. */
  lastError: string | null;
}

export interface CreateAgentOptions {
  /** wss://, or ws:// for localhost / 127.0.0.1 only. */
  url: string;
  host: string;
  /** Called at every connection attempt. Never logged. */
  token: () => string | Promise<string>;
  /** The host's own switch. Defaults: all true. */
  allow?: Partial<Allow>;
  /** A TerminalProvider, or null for none. */
  terminals?: TerminalProvider | null;
  /** Default { projectsRoot: ~/.claude/projects }; false for none. */
  transcripts?: { projectsRoot?: string } | false;
  /** Default { name: "node", version: process.versions.node }. */
  runtime?: { name: string; version: string };
  /** One line per state change; never secrets, terminal bytes or transcript text. */
  log?: (line: string) => void;

  // ---- advanced (the daemon and tests use these) ----
  /** Claude Code processes; default: /proc on Linux, ps + lsof on macOS, none elsewhere. */
  procs?: () => Promise<RawProc[]>;
  /** Versions for hello; default: this Node, os, provider.version() when kind is "tmux", claude --version. */
  versions?: () => Promise<HostVersions>;
  /** Version of the `node` on PATH; default runs `node --version` (2 s timeout). */
  systemNode?: () => Promise<string | null>;
  /** Whether terminals can work this connection; default provider.available() or true. */
  terminalsReady?: (v: HostVersions) => boolean | Promise<boolean>;
  /** Back-off in seconds; default 1, 2, 5, 10, 30, 60. */
  backoff?: number[];
  silenceMs?: number;
  pingMs?: number;
  /** Time a provider has to open a terminal and give its snapshot; default 10 s. */
  openTimeoutMs?: number;
  /** Time a provider has for list(), available(), setMode() and later snapshots; default 10 s. */
  providerTimeoutMs?: number;
  wsOptions?: WebSocket.ClientOptions;
}

type TermId = string | number;

interface TermSession {
  id: TermId;
  handle: TerminalHandle | null;
  opened: boolean;
  /** The mode the agent enforces: input and resize pass only in "keys". */
  mode: Mode;
  /** The mode the provider last confirmed. */
  provMode: Mode;
  chain: Promise<void>;
  queue: Buffer[];
  queued: number;
  /** While a back-pressure snapshot is being taken: output that follows it. */
  resync: Buffer[] | null;
  resyncBytes: number;
  /** Output overflowed again during the snapshot: take another. */
  again: boolean;
  timer: NodeJS.Timeout | null;
  closed: boolean;
}

export function validTermId(v: unknown): v is TermId {
  return (typeof v === "string" && v.length > 0 && v.length <= 64) || (typeof v === "number" && Number.isSafeInteger(v));
}

const validDim = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 2 && v <= 500;
const validSize = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= SIZE_MAX;

/** Reasons and codes are one lower-case word on the wire. */
export function reasonWord(raw: unknown): string {
  if (typeof raw === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(raw)) return raw;
  if (typeof raw !== "string") return "ended";
  const r = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^[_0-9]+|_+$/g, "")
    .slice(0, 40)
    .replace(/_+$/, "");
  return r || "ended";
}

class Timeout extends Error {}

/** Run a provider call that may throw synchronously, hang, or reject. */
function within<T>(f: () => T | Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Timeout("timed out")), ms);
    let p: Promise<T>;
    try {
      p = Promise.resolve(f());
    } catch (e) {
      clearTimeout(t);
      reject(e);
      return;
    }
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

function safeClose(h: TerminalHandle | null | undefined): void {
  if (!h) return;
  try {
    h.close();
  } catch {
    /* a provider's close must not take the agent down */
  }
}

function toBuffer(b: unknown): Buffer | null {
  if (!(b instanceof Uint8Array)) return null;
  // Copy: a provider may reuse its buffer after the callback returns.
  return Buffer.from(b);
}

const isStr = (v: unknown, max: number, min = 0): v is string => typeof v === "string" && v.length >= min && v.length <= max;
const optStr = (v: unknown, max: number): string | null => (isStr(v, max) ? v : null);
const optInt = (v: unknown, lo: number, hi: number): number | null => (typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi ? v : null);

/** The inventory entry for one terminal, in the 1.3 field order; null when unusable. */
function inventoryEntry(t: unknown): (TerminalInfo & { panes: Required<PaneInfo>[] }) | null {
  if (!t || typeof t !== "object") return null;
  const o = t as Record<string, unknown>;
  if (!isStr(o.name, 256, 1) || !isStr(o.id, 64) || !Array.isArray(o.panes)) return null;
  const panes: Required<PaneInfo>[] = [];
  for (const p of o.panes.slice(0, 256)) {
    if (!p || typeof p !== "object") continue;
    const q = p as Record<string, unknown>;
    if (!isStr(q.id, 32, 1) || typeof q.active !== "boolean") continue;
    panes.push({
      id: q.id,
      window: optStr(q.window, 32),
      active: q.active,
      tty: optStr(q.tty, 128),
      cwd: optStr(q.cwd, 4096),
      command: optStr(q.command, 256),
      pid: optInt(q.pid, 0, 2 ** 32),
      cols: optInt(q.cols, 0, 100_000) as number,
      rows: optInt(q.rows, 0, 100_000) as number,
    });
  }
  return {
    id: o.id,
    created: optStr(o.created, 64),
    attached: optInt(o.attached, 0, 100_000) ?? 0,
    name: o.name,
    panes,
  };
}

/** Validate and normalise a provider's list(): never throws, drops what the hub would refuse. */
export function normaliseList(list: unknown): TerminalInfo[] {
  if (!Array.isArray(list)) return [];
  const out: TerminalInfo[] = [];
  const names = new Set<string>();
  let panes = 0;
  for (const t of list) {
    if (out.length >= 256) break;
    const e = inventoryEntry(t);
    if (!e || names.has(e.name) || panes + e.panes.length > 4096) continue;
    names.add(e.name);
    panes += e.panes.length;
    out.push(e);
  }
  return out;
}

interface Inventory {
  tmux: TerminalInfo[];
  claude: ClaudeProc[];
}

export class AgentCore {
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
  private systemNode: string | null = null;
  private terminalsReady = false;
  /** This connection's launch facts (null: no launch cap). */
  private launchInfo: LaunchInfo | null = null;
  private steerReady = false;
  private steerInfo: { modes: string[] } | null = null;
  /** Launch frames not yet sent (no hub connected), oldest first. */
  private launchQueue: Record<string, unknown>[] = [];
  /** Launches waiting for a trust answer: their needs_trust frame, re-sent to every new connection. */
  private trustPending = new Map<string, Record<string, unknown>>();
  private terms = new Map<string, TermSession>();
  private connSeq = 0;
  private listeners: ((s: AgentState) => void)[] = [];
  private st: AgentState = { connected: false, since: new Date().toISOString(), lastError: null };

  private readonly host: string;
  private readonly allow: Allow;
  private readonly provider: TerminalProvider | null;
  private readonly projectsRoot: string | null;
  private readonly runtime: { name: string; version: string };
  private readonly openMs: number;
  private readonly callMs: number;

  constructor(private readonly opt: CreateAgentOptions) {
    checkUrl(opt.url); // validated now, and read again at every connection attempt
    if (typeof opt.host !== "string" || !HOST_RE.test(opt.host)) throw new ConfigError("host is missing or not a simple host name");
    if (typeof opt.token !== "function") throw new ConfigError("token must be a function returning the token");
    this.host = opt.host;
    const a = opt.allow ?? {};
    // launch and steer are off unless set to true (section 13.1).
    this.allow = { transcripts: a.transcripts !== false, terminals: a.terminals !== false, keys: a.keys !== false, launch: a.launch === true, steer: a.steer === true };
    this.provider = opt.terminals ?? null;
    this.projectsRoot = opt.transcripts === false ? null : (opt.transcripts?.projectsRoot ?? defaultProjectsRoot());
    const rt = opt.runtime;
    this.runtime = rt && isStr(rt.name, 32, 1) && isStr(rt.version, 64, 1) ? { name: rt.name, version: rt.version } : { name: "node", version: process.versions.node };
    this.openMs = opt.openTimeoutMs ?? 10_000;
    this.callMs = opt.providerTimeoutMs ?? 10_000;
    const ops = this.provider?.sessions;
    if (ops && typeof ops.onLaunchEvent === "function") {
      try {
        ops.onLaunchEvent((e) => this.onLaunchEvent(e));
      } catch {
        /* a provider without working events simply has none */
      }
    }
  }

  // ---------- state ----------

  get state(): AgentState {
    return { ...this.st };
  }

  on(event: "state", cb: (s: AgentState) => void): this {
    if (event === "state" && typeof cb === "function") this.listeners.push(cb);
    return this;
  }

  off(event: "state", cb: (s: AgentState) => void): this {
    if (event === "state") this.listeners = this.listeners.filter((l) => l !== cb);
    return this;
  }

  private emit(change: Partial<AgentState>): void {
    const next = { ...this.st, ...change };
    if (change.connected !== undefined && change.connected !== this.st.connected) next.since = new Date().toISOString();
    this.st = next;
    for (const l of [...this.listeners]) {
      try {
        l({ ...next });
      } catch {
        /* a listener must not take the agent down */
      }
    }
  }

  /** State changes only: the same state twice in a row is logged once. */
  private note(s: string, error = false): void {
    if (error && this.st.lastError !== s) this.emit({ lastError: s });
    if (s === this.lastState) return;
    this.lastState = s;
    try {
      this.opt.log?.(s);
    } catch {
      /* ignore */
    }
  }

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const ops = this.provider?.sessions;
    if (ops && typeof ops.stop === "function") {
      try {
        await within(() => ops.stop(), 15_000);
      } catch {
        /* ignore */
      }
    }
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.closeAllTerminals();
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    const was = this.welcomed;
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
    if (was) this.emit({ connected: false });
    this.note("stopped");
  }

  get terminalCount(): number {
    return this.terms.size;
  }

  get connected(): boolean {
    return this.welcomed;
  }

  /** Open handles (tests, and the daemon's control-client check). */
  handles(): TerminalHandle[] {
    return [...this.terms.values()].map((t) => t.handle).filter((h): h is TerminalHandle => h !== null);
  }

  private terminalsOn(): boolean {
    return this.allow.terminals && this.provider !== null && this.terminalsReady;
  }

  private caps(): string[] {
    const c = ["inventory"];
    if (this.allow.transcripts && this.projectsRoot !== null) c.push("transcripts");
    if (this.terminalsOn()) {
      c.push("terminals");
      if (this.allow.keys) c.push("keys");
    }
    if (this.launchInfo) c.push("launch");
    if (this.steerReady) c.push("steer");
    return c;
  }

  private terminalKind(): string | null {
    const k = this.provider?.kind;
    return isStr(k, 32, 1) ? k : null;
  }

  private async defaultVersions(): Promise<HostVersions> {
    const p = this.provider;
    let tmux: string | null = null;
    if (p && p.kind === "tmux" && typeof p.version === "function") {
      try {
        const v = await within(() => p.version!(), this.callMs);
        tmux = isStr(v, 64, 1) ? v : null;
      } catch {
        tmux = null;
      }
    }
    return { node: process.versions.node, os: { platform: process.platform, release: os.release() }, tmux, claude: await claudeVersion() };
  }

  private async readiness(v: HostVersions): Promise<boolean> {
    const p = this.provider;
    if (!p) return false;
    try {
      if (this.opt.terminalsReady) return (await this.opt.terminalsReady(v)) === true;
      if (typeof p.available === "function") return (await within(() => p.available!(), this.callMs)) === true;
      return true;
    } catch {
      return false;
    }
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const seq = ++this.connSeq;
    let token: string;
    try {
      const t = await this.opt.token();
      if (typeof t !== "string" || !/^[\x21-\x7e]+$/.test(t)) throw new Error("bad token");
      token = t;
    } catch (e) {
      // Only the daemon's own file errors are worded; an embedder's error text is never logged.
      if (e instanceof ConfigError) this.note(`cannot read the token file (${e.message.replace(/:.*$/, "")}); retrying`, true);
      else this.note("cannot get the token (empty, not one line, or the token function failed); retrying", true);
      if (this.stopped || seq !== this.connSeq) return;
      this.retry();
      return;
    }
    if (this.stopped || seq !== this.connSeq) return;
    const [versions, sysNode] = await Promise.all([
      (this.opt.versions ?? (() => this.defaultVersions()))().catch(
        (): HostVersions => ({ node: process.versions.node, os: { platform: process.platform, release: "" }, tmux: null, claude: null }),
      ),
      (this.opt.systemNode ?? (() => systemNodeVersion()))().catch(() => null),
    ]);
    this.versions = versions;
    this.systemNode = isStr(sysNode, 64, 1) ? sysNode : null;
    this.terminalsReady = await this.readiness(versions);
    await this.sessionReadiness();
    if (this.stopped || seq !== this.connSeq) return;
    let url: string;
    try {
      url = checkUrl(this.opt.url);
    } catch (e) {
      this.note(`refusing to connect: ${(e as Error).message}`, true);
      this.retry();
      return;
    }
    const ws = new WebSocket(agentEndpoint(url), SUBPROTOCOL, {
      headers: { Authorization: `Bearer ${token}`, "X-Bridge-Host": this.host },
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
      this.note(`hub refused the agent connection: HTTP ${res.statusCode}`, true);
      res.resume();
      req.destroy();
      fail();
    });
    ws.on("error", (e: NodeJS.ErrnoException) => {
      if (!this.welcomed) this.note(`hub unreachable (${e.code ?? "error"})`, true);
      fail();
    });
    ws.on("close", () => fail());
    ws.on("open", () => {
      if (ws.protocol !== SUBPROTOCOL) {
        this.note("hub did not accept subprotocol bridge-agent.v1", true);
        ws.terminate();
        return;
      }
      this.lastHeard = Date.now();
      this.startWatchdog(ws);
      this.send({
        t: "hello",
        v: 1,
        host: this.host,
        agent_version: AGENT_VERSION,
        node: this.versions!.node,
        os: this.versions!.os,
        tmux: this.versions!.tmux,
        claude: this.versions!.claude,
        caps: this.caps(),
        runtime: this.runtime,
        system_node: this.systemNode,
        terminal_kind: this.terminalKind(),
        // 2.3: only when the launch cap is advertised, so hello is unchanged otherwise.
        ...(this.launchInfo ? { launch: this.launchInfo } : {}),
        ...(this.steerInfo ? { steer: this.steerInfo } : {}),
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
    // Every terminal handle goes with the socket.
    this.closeAllTerminals();
    if (was) {
      this.note("disconnected from hub");
      this.emit({ connected: false });
    }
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
        this.note("hub silent too long; reconnecting", true);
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
      this.note(`connected to hub as ${this.host}`);
      this.emit({ connected: true, lastError: null });
      if (this.invTimer) clearTimeout(this.invTimer);
      void this.inventoryLoop();
      this.flushLaunchFrames();
    }
  }

  private async takeInventory(): Promise<Inventory> {
    const p = this.provider;
    let list: TerminalInfo[] = [];
    if (p) {
      try {
        list = normaliseList(await within(() => p.list(), this.callMs));
      } catch {
        list = [];
      }
    }
    let procs: RawProc[] = [];
    try {
      procs = await (this.opt.procs ?? (() => claudeProcs()))();
    } catch {
      procs = [];
    }
    return { tmux: list, claude: link(list, procs) };
  }

  private async inventoryLoop(): Promise<void> {
    const ws = this.ws;
    if (!ws || this.stopped) return;
    try {
      const inv = await this.takeInventory();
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
    if ((LAUNCH_OPS as readonly unknown[]).includes(f.op) || (STEER_OPS as readonly unknown[]).includes(f.op)) return void this.onSessionOp(id, f);
    if (f.op !== "transcript.read") return void err("bad_request", "unknown op");
    if (!this.allow.transcripts || this.projectsRoot === null || !this.features.transcripts) return void err("not_allowed", "transcripts are off");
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
      const r = readTranscript(this.projectsRoot, f.session_id, {
        after: (f.after as number | null | undefined) ?? null,
        before: (f.before as number | null | undefined) ?? null,
        limit,
      });
      this.send({ t: "res", id, ok: true, ...r });
    } catch {
      err("not_found", "transcript could not be read");
    }
  }

  // ---------- 2.3: launch and steer ----------

  private async sessionReadiness(): Promise<void> {
    this.launchInfo = null;
    this.steerReady = false;
    this.steerInfo = null;
    const ops = this.provider?.sessions;
    if (!ops) return;
    if (this.allow.launch) {
      try {
        const li = await within(() => ops.launchInfo(), this.callMs);
        if (
          li &&
          Array.isArray(li.modes) &&
          li.modes.every((m) => isStr(m, 32, 1)) &&
          isStr(li.default_mode, 32, 1) &&
          Array.isArray(li.roots) &&
          li.roots.every((r) => isStr(r, 4096, 1))
        )
          this.launchInfo = { modes: [...li.modes], default_mode: li.default_mode, roots: [...li.roots] };
      } catch {
        this.launchInfo = null;
      }
    }
    if (this.allow.steer) {
      try {
        this.steerReady = (await within(() => ops.canSteer(), this.callMs)) === true;
        const m = typeof ops.steerModes === "function" ? ops.steerModes() : [];
        if (this.steerReady) this.steerInfo = { modes: Array.isArray(m) ? m.filter((x) => isStr(x, 32, 1)) : [] };
      } catch {
        this.steerReady = false;
      }
    }
  }

  private async onSessionOp(id: string | number, f: Record<string, unknown>): Promise<void> {
    const op = f.op as string;
    const ops = this.provider?.sessions;
    const isLaunch = (LAUNCH_OPS as readonly string[]).includes(op);
    // The host's own switches, whatever the hub asks.
    const on = isLaunch ? this.allow.launch && this.launchInfo !== null : this.allow.steer && this.steerReady;
    if (!ops || !on) return void this.send({ t: "res", id, ok: false, error: { code: "not_allowed", message: isLaunch ? "launching is off on this host" : "steering is off on this host" } });
    let r: OpResult;
    try {
      r = await within(() => ops.request(op, f), 60_000);
    } catch {
      r = { ok: false, error: { code: "tmux_failed" } };
    }
    this.send({ t: "res", id, ...cleanResult(r) });
  }

  private onLaunchEvent(e: LaunchEvent): void {
    if (!e || typeof e !== "object" || typeof e.launch !== "string" || typeof e.state !== "string") return;
    const frame: Record<string, unknown> = { t: "launch", ...e };
    if (e.state === "needs_trust") this.trustPending.set(e.launch, frame);
    else this.trustPending.delete(e.launch);
    if (this.welcomed && this.send(frame)) return;
    // No hub right now: kept (at most 200) and sent after the next welcome.
    this.launchQueue.push(frame);
    if (this.launchQueue.length > 200) this.launchQueue.shift();
  }

  private flushLaunchFrames(): void {
    const q = this.launchQueue;
    this.launchQueue = [];
    const sent = new Set<string>();
    for (const f of q) {
      if (!this.send(f)) this.launchQueue.push(f);
      else if (f.state === "needs_trust") sent.add(String(f.launch));
    }
    // A question still open is asked again of the new connection (the hub may have restarted).
    for (const [launch, f] of this.trustPending) if (!sent.has(launch)) this.send(f);
  }

  // ---------- terminals ----------

  private termErr(term: TermId, code: string, message: string): void {
    this.send({ t: "term.error", term, code, message });
  }

  private async onTermOpen(f: Record<string, unknown>): Promise<void> {
    const id = f.term;
    if (!validTermId(id)) return;
    const key = String(id);
    const provider = this.provider;
    if (!this.allow.terminals || !this.features.terminals || !provider || !this.terminalsReady)
      return this.termErr(id, "not_allowed", "terminals are off on this host");
    if (typeof f.session !== "string" || !validDim(f.cols) || !validDim(f.rows)) return this.termErr(id, "bad_request", "bad term.open");
    if (this.terms.has(key)) return this.termErr(id, "bad_request", "terminal id in use");
    if (this.terms.size >= MAX_TERMINALS) return this.termErr(id, "too_many", "at most 4 terminals per host");
    const ws = this.ws;
    const ts: TermSession = {
      id,
      handle: null,
      opened: false,
      mode: "watch",
      provMode: "watch",
      chain: Promise.resolve(),
      queue: [],
      queued: 0,
      resync: null,
      resyncBytes: 0,
      again: false,
      timer: null,
      closed: false,
    };
    this.terms.set(key, ts);
    // The name must equal (whole string) a terminal in the agent's own latest
    // inventory; if it is not there, take a fresh inventory once.
    const find = (inv: Inventory | null) => inv?.tmux.find((s) => s.name === f.session);
    let s = find(this.latest);
    if (!s) {
      try {
        this.latest = await this.takeInventory();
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
    const name = s.name;
    const cols = f.cols;
    const rows = f.rows;
    let exitReason: string | null = null;
    let handle: TerminalHandle | null = null;
    const deadline = Date.now() + this.openMs;
    // Whatever happens below, a handle that arrives late is closed.
    let abandoned = false;
    const abandon = () => {
      abandoned = true;
      safeClose(handle);
    };
    try {
      let opening: Promise<TerminalHandle>;
      try {
        opening = Promise.resolve(provider.open(name, { cols, rows }));
      } catch (e) {
        opening = Promise.reject(e);
      }
      opening.then(
        (h) => {
          if (abandoned) safeClose(h);
        },
        () => {},
      );
      handle = await within(() => opening, this.openMs);
      if (!handle || typeof handle !== "object") throw new Error("invalid handle");
      ts.handle = handle;
      const h = handle;
      if (!isStr(h.pane, 32, 1) || !validSize(h.cols) || !validSize(h.rows)) throw new Error("invalid handle");
      // Output from here on follows the snapshot taken below (registered and
      // asked for in the same tick); it waits in the queue until term.opened.
      h.onData((b) => {
        if (ts.closed) return;
        const buf = toBuffer(b);
        if (buf && buf.length) this.enqueue(ts, buf);
      });
      h.onSize((c, r) => {
        if (ts.opened && !ts.closed && validSize(c) && validSize(r)) this.send({ t: "term.size", term: id, cols: c, rows: r });
      });
      h.onExit((reason) => {
        if (exitReason !== null || ts.closed) return;
        exitReason = reasonWord(reason);
        if (ts.opened) this.termExited(ts, exitReason);
      });
      if (typeof h.onSnapshot === "function") {
        h.onSnapshot((b) => {
          const buf = toBuffer(b);
          if (ts.closed || !buf) return;
          // A full repaint supersedes whatever output was waiting before it.
          if (ts.resync) {
            ts.resync = [buf];
            ts.resyncBytes = buf.length;
            return;
          }
          ts.queue = [buf];
          ts.queued = buf.length;
          this.schedule(ts);
        });
      }
      const snap = toBuffer(await within(() => h.snapshot(), Math.max(1, deadline - Date.now())));
      if (!snap) throw new Error("invalid snapshot");
      if (ts.closed || this.ws !== ws) {
        abandon();
        this.terms.delete(key);
        return;
      }
      const pane = h.pane;
      const c = h.cols;
      const r = h.rows;
      if (!isStr(pane, 32, 1) || !validSize(c) || !validSize(r)) throw new Error("invalid handle");
      ts.opened = true;
      const frame = { t: "term.opened", term: id, pane, cols: c, rows: r, snapshot: snap.toString("base64") };
      if (!this.send(frame)) {
        // Too large for one frame: open with an empty snapshot and send the picture as data.
        this.send({ ...frame, snapshot: "" });
        ts.queue.unshift(snap);
        ts.queued += snap.length;
      }
      if (exitReason !== null) this.termExited(ts, exitReason);
      else this.schedule(ts);
    } catch (e) {
      abandon();
      this.terms.delete(key);
      if (ts.closed) return;
      ts.closed = true;
      if (e instanceof Timeout) return this.termErr(id, "tmux_failed", "the terminal did not open in time");
      const code = (e as { code?: unknown } | null)?.code;
      if (typeof code === "string" && (TERM_ERROR_CODES as readonly string[]).includes(code)) {
        const msg = typeof (e as Error).message === "string" ? (e as Error).message.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 200) : "";
        return this.termErr(id, code, msg || "could not attach");
      }
      this.termErr(id, "tmux_failed", "could not attach");
    }
  }

  private termExited(ts: TermSession, reason: string): void {
    if (ts.closed) return;
    this.flushNow(ts);
    ts.closed = true;
    if (ts.timer) clearTimeout(ts.timer);
    this.terms.delete(String(ts.id));
    safeClose(ts.handle);
    this.send({ t: "term.exit", term: ts.id, reason });
  }

  private enqueue(ts: TermSession, d: Buffer): void {
    if (ts.closed) return;
    if (ts.resync) {
      // A snapshot is being taken: this output follows it.
      ts.resync.push(d);
      ts.resyncBytes += d.length;
      if (ts.resyncBytes > DROP_ABOVE) {
        ts.resync = [];
        ts.resyncBytes = 0;
        ts.again = true;
      }
      return;
    }
    ts.queue.push(d);
    ts.queued += d.length;
    // The hub is too slow: drop what is queued and resend a fresh snapshot.
    if (ts.queued > DROP_ABOVE) this.resync(ts);
    else this.schedule(ts);
  }

  private resync(ts: TermSession): void {
    const h = ts.handle;
    ts.queue = [];
    ts.queued = 0;
    if (!h) return;
    ts.resync = [];
    ts.resyncBytes = 0;
    ts.again = false;
    // Asked for now: output delivered from here on comes after the picture.
    within(() => h.snapshot(), this.callMs).then(
      (b) => this.resynced(ts, toBuffer(b)),
      () => this.resynced(ts, null),
    );
  }

  private resynced(ts: TermSession, snap: Buffer | null): void {
    if (ts.closed || !ts.resync) return;
    const after = ts.resync;
    ts.resync = null;
    if (ts.again && snap) return this.resync(ts);
    ts.queue = snap ? [snap, ...after] : after;
    ts.queued = ts.queue.reduce((n, b) => n + b.length, 0);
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
    const term = f.term;
    const ts = this.terms.get(String(term));
    if (!ts?.handle || !ts.opened) return this.termErr(term, "not_found", "no such terminal");
    if (f.mode !== "watch" && f.mode !== "keys") return this.termErr(term, "bad_request", "bad mode");
    const allowKeys = this.allow.keys && this.caps().includes("keys");
    // allow.keys false never reaches the provider as "keys".
    const want: Mode = f.mode === "keys" && !allowKeys ? "watch" : f.mode;
    // Leaving keys mode stops input at once, before the provider is asked.
    if (want === "watch") ts.mode = "watch";
    const h = ts.handle;
    const step = ts.chain.then(async () => {
      if (ts.closed) return;
      if (want !== ts.provMode) {
        let got: unknown;
        try {
          got = await within(() => h.setMode(want), this.callMs);
        } catch {
          got = undefined;
        }
        if (want === "watch") ts.provMode = "watch";
        else if (got === "keys") ts.provMode = "keys";
        else {
          // Not confirmed: make sure the provider is back in watch; the agent's own gate holds regardless.
          ts.provMode = "watch";
          if (got !== "watch") {
            try {
              await within(() => h.setMode("watch"), this.callMs);
            } catch {
              /* ignore */
            }
          }
        }
      }
      ts.mode = want === "keys" && ts.provMode === "keys" && !ts.closed ? "keys" : "watch";
      if (!ts.closed) this.send({ t: "term.mode", term, mode: ts.mode });
    });
    ts.chain = step.catch(() => {});
    await ts.chain;
  }

  private onTermInput(f: Record<string, unknown>): void {
    if (!validTermId(f.term) || typeof f.data !== "string") return;
    const ts = this.terms.get(String(f.term));
    if (!ts?.handle || !ts.opened || ts.closed || ts.mode !== "keys" || !this.allow.keys) return;
    const data = Buffer.from(f.data, "base64");
    if (data.length === 0 || data.length > MAX_INPUT) return;
    try {
      ts.handle.input(data);
    } catch {
      /* a provider's failure to type is not the agent's */
    }
  }

  private onTermResize(f: Record<string, unknown>): void {
    if (!validTermId(f.term)) return;
    const ts = this.terms.get(String(f.term));
    if (!ts?.handle || !ts.opened) return;
    if (!validDim(f.cols) || !validDim(f.rows)) return this.termErr(f.term, "bad_request", "cols and rows must be 2..500");
    const h = ts.handle;
    const tellSize = () => {
      const c = h.cols;
      const r = h.rows;
      if (!ts.closed && validSize(c) && validSize(r)) this.send({ t: "term.size", term: ts.id, cols: c, rows: r });
    };
    // In watch mode the real terminal's size rules: tell the hub what it is.
    if (ts.mode !== "keys") return tellSize();
    try {
      h.resize(f.cols, f.rows);
    } catch {
      tellSize();
    }
  }

  private closeTerminal(id: TermId, reason: string | null): void {
    const ts = this.terms.get(String(id));
    if (!ts) return;
    ts.closed = true;
    if (ts.timer) clearTimeout(ts.timer);
    this.terms.delete(String(id));
    safeClose(ts.handle);
    if (reason !== null) this.send({ t: "term.close", term: id, reason });
  }

  private closeAllTerminals(): void {
    for (const ts of [...this.terms.values()]) this.closeTerminal(ts.id, null);
  }
}

/** A provider's op result made safe for the wire: ok boolean, error code one lower-case word. */
function cleanResult(r: unknown): OpResult {
  if (!r || typeof r !== "object") return { ok: false, error: { code: "tmux_failed" } };
  const o = r as Record<string, unknown>;
  if (o.ok === true) {
    const { ok: _ok, t: _t, id: _id, ...rest } = o;
    void _ok;
    void _t;
    void _id;
    return { ok: true, ...rest };
  }
  const e = (o.error && typeof o.error === "object" ? o.error : {}) as Record<string, unknown>;
  const code = typeof e.code === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(e.code) ? e.code : "tmux_failed";
  return { ok: false, error: { ...e, code } };
}

/** The public face of the agent for embedders (section 15.1). */
export interface BridgeAgent {
  start(): void;
  /** Closes every terminal handle, then the socket. */
  stop(): Promise<void>;
  on(event: "state", cb: (s: AgentState) => void): BridgeAgent;
  off(event: "state", cb: (s: AgentState) => void): BridgeAgent;
  readonly state: AgentState;
}

/** Throws ConfigError for a bad url, host or token option. */
export function createAgent(options: CreateAgentOptions): BridgeAgent {
  return new AgentCore(options);
}
