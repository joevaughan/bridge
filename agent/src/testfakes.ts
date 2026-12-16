// In-process fake terminal providers for tests (not shipped in the package).
// FakeEchoProvider behaves like a terminal running `cat`; flags make it
// break one rule at a time.
import type { Mode, TerminalHandle, TerminalInfo, TerminalProvider } from "./provider";

export interface FakeFlags {
  /** Watching resizes the terminal to the size asked at open. */
  resizeOnWatch?: boolean;
  /** input() in keys mode does nothing. */
  dropInput?: boolean;
  /** close() leaves the handle subscribed: data keeps flowing to it. */
  leakAfterClose?: boolean;
  /** resize() is ignored and nothing is reported. */
  ignoreResize?: boolean;
  /** resize() is declined: the size stays and onSize reports it. */
  declineResize?: boolean;
}

class FakeTerm {
  alive = true;
  out = "";
  handles = new Set<FakeHandle>();
  constructor(
    readonly name: string,
    readonly id: string,
    public cols: number,
    public rows: number,
  ) {}
  emit(s: string): void {
    this.out = (this.out + s).slice(-4000);
    const b = new TextEncoder().encode(s);
    for (const h of [...this.handles]) h.deliver(b);
  }
  setSize(c: number, r: number): void {
    this.cols = c;
    this.rows = r;
    for (const h of [...this.handles]) h.sized(c, r);
  }
  end(reason: string): void {
    if (!this.alive) return;
    this.alive = false;
    for (const h of [...this.handles]) h.exited(reason);
  }
}

export class FakeHandle implements TerminalHandle {
  private dataCbs: ((b: Uint8Array) => void)[] = [];
  private sizeCbs: ((c: number, r: number) => void)[] = [];
  private exitCbs: ((r: string) => void)[] = [];
  mode: Mode = "watch";
  closed = false;
  inputs: Uint8Array[] = [];
  resizes: [number, number][] = [];
  modes: Mode[] = [];
  constructor(
    readonly term: FakeTerm,
    readonly flags: FakeFlags,
    readonly asked: { cols: number; rows: number },
  ) {}
  get pane(): string {
    return `%${this.term.id}`;
  }
  get cols(): number {
    return this.term.cols;
  }
  get rows(): number {
    return this.term.rows;
  }
  deliver(b: Uint8Array): void {
    for (const cb of this.dataCbs) cb(b);
  }
  sized(c: number, r: number): void {
    for (const cb of this.sizeCbs) cb(c, r);
  }
  exited(r: string): void {
    for (const cb of this.exitCbs) cb(r);
  }
  async snapshot(): Promise<Uint8Array> {
    return new TextEncoder().encode(`\x1b[H\x1b[2J${this.term.out}`);
  }
  onData(cb: (b: Uint8Array) => void): void {
    this.dataCbs.push(cb);
  }
  onSize(cb: (c: number, r: number) => void): void {
    this.sizeCbs.push(cb);
  }
  onExit(cb: (r: string) => void): void {
    this.exitCbs.push(cb);
  }
  async setMode(mode: Mode): Promise<Mode> {
    this.modes.push(mode);
    this.mode = mode;
    if (mode === "watch" && this.flags.resizeOnWatch) this.term.setSize(this.asked.cols, this.asked.rows);
    return mode;
  }
  input(bytes: Uint8Array): void {
    this.inputs.push(bytes);
    if (!this.term.alive || this.flags.dropInput) return;
    if (bytes.includes(4)) return this.term.end("session_ended");
    // A tty echoes, then cat writes the line back.
    const s = new TextDecoder().decode(bytes).replace(/\r/g, "\r\n");
    this.term.emit(s);
    this.term.emit(s);
  }
  resize(cols: number, rows: number): void {
    this.resizes.push([cols, rows]);
    if (this.flags.ignoreResize) return;
    if (this.flags.declineResize) return this.sized(this.term.cols, this.term.rows);
    this.term.setSize(cols, rows);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.flags.leakAfterClose) this.term.handles.delete(this);
  }
}

export class FakeEchoProvider implements TerminalProvider {
  readonly kind: string = "fake";
  terms = new Map<string, FakeTerm>();
  opened: FakeHandle[] = [];
  openCalls: string[] = [];
  private n = 0;
  constructor(readonly flags: FakeFlags = {}) {}
  add(name: string, cols = 80, rows = 24): void {
    this.terms.set(name, new FakeTerm(name, String(this.n++), cols, rows));
  }
  async list(): Promise<TerminalInfo[]> {
    return [...this.terms.values()]
      .filter((t) => t.alive)
      .map((t) => ({
        name: t.name,
        id: t.id,
        created: "2026-12-16T00:00:00.000Z",
        attached: 0,
        panes: [{ id: `%${t.id}`, active: true, cwd: null, command: "cat", pid: null, cols: t.cols, rows: t.rows }],
      }));
  }
  async open(name: string, size: { cols: number; rows: number }): Promise<TerminalHandle> {
    this.openCalls.push(name);
    const t = this.terms.get(name);
    if (!t || !t.alive) throw Object.assign(new Error("no such terminal"), { code: "no_such_session" });
    const h = new FakeHandle(t, this.flags, size);
    t.handles.add(h);
    this.opened.push(h);
    if (this.flags.resizeOnWatch) t.setSize(size.cols, size.rows);
    return h;
  }
}

// ---- What the hub accepts from an agent (mirrors hub/src/wire.ts, 1.4) ----

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, max: number, min = 0) => typeof v === "string" && v.length >= min && v.length <= max;
const optStr = (v: unknown, max: number) => v === undefined || v === null || str(v, max);
const int = (v: unknown, lo: number, hi: number) => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
const optInt = (v: unknown, lo: number, hi: number) => v === undefined || v === null || int(v, lo, hi);
const b64 = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9+/]*={0,2}$/.test(v) && v.length % 4 === 0;
const code = (v: unknown) => typeof v === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(v);
const termId = (v: unknown) => str(v, 64, 1) || (typeof v === "number" && Number.isSafeInteger(v));

/** Why the hub would refuse this agent frame, or null when it is fine. */
export function hubRefuses(f: Record<string, unknown>): string | null {
  switch (f.t) {
    case "hello": {
      if (f.v !== 1 || !str(f.host, 64, 1) || !str(f.agent_version, 64) || !str(f.node, 64)) return "hello basics";
      if (!isObj(f.os) || !str(f.os.platform, 32) || !str(f.os.release, 128)) return "hello os";
      if (!optStr(f.tmux, 64) || !optStr(f.claude, 64)) return "hello versions";
      if (!Array.isArray(f.caps) || f.caps.length > 16 || !f.caps.every((c) => str(c, 32))) return "hello caps";
      if (f.runtime !== undefined && f.runtime !== null && (!isObj(f.runtime) || !str(f.runtime.name, 32, 1) || !str(f.runtime.version, 64, 1))) return "hello runtime";
      if (f.system_node !== undefined && f.system_node !== null && !str(f.system_node, 64, 1)) return "hello system_node";
      if (f.terminal_kind !== undefined && f.terminal_kind !== null && !str(f.terminal_kind, 32, 1)) return "hello terminal_kind";
      return null;
    }
    case "inventory": {
      if (f.same === true) return null;
      if (!str(f.at, 64, 1) || !Array.isArray(f.tmux) || !Array.isArray(f.claude)) return "inventory shape";
      if (f.tmux.length > 256 || f.claude.length > 512) return "inventory too long";
      const names = new Set<string>();
      let panes = 0;
      for (const t of f.tmux) {
        if (!isObj(t) || !str(t.name, 256, 1) || !Array.isArray(t.panes) || t.panes.length > 256) return "inventory terminal";
        if (names.has(t.name as string)) return "inventory duplicate name";
        names.add(t.name as string);
        if (!optStr(t.id, 64) || !optInt(t.attached, 0, 100_000)) return "inventory terminal fields";
        if (!(t.created === undefined || t.created === null || str(t.created, 64) || typeof t.created === "number")) return "inventory created";
        for (const p of t.panes) {
          if (!isObj(p) || !str(p.id, 32, 1) || typeof p.active !== "boolean") return "inventory pane";
          if (!optStr(p.window, 32) || !optStr(p.tty, 128) || !optStr(p.cwd, 4096) || !optStr(p.command, 256)) return "inventory pane strings";
          if (!optInt(p.pid, 0, 2 ** 32) || !optInt(p.cols, 0, 100_000) || !optInt(p.rows, 0, 100_000)) return "inventory pane numbers";
        }
        panes += t.panes.length;
      }
      if (panes > 4096) return "inventory too many panes";
      for (const c of f.claude) if (!isObj(c) || !int(c.pid, 0, 2 ** 32)) return "inventory claude";
      return null;
    }
    case "res":
      if (typeof f.id !== "string" && typeof f.id !== "number") return "res id";
      if (f.ok === true) return Array.isArray(f.items) ? null : "res items";
      return isObj(f.error) && code(f.error.code) ? null : "res error";
    case "term.opened":
      if (!termId(f.term) || !str(f.pane, 32, 1) || !int(f.cols, 1, 10_000) || !int(f.rows, 1, 10_000) || !b64(f.snapshot)) return "term.opened";
      return null;
    case "term.error":
      return termId(f.term) && code(f.code) && ["no_such_session", "not_allowed", "too_many", "tmux_failed", "bad_request", "not_found"].includes(f.code as string) ? null : "term.error";
    case "term.data":
      return termId(f.term) && b64(f.data) ? null : "term.data";
    case "term.mode":
      return termId(f.term) && (f.mode === "watch" || f.mode === "keys") ? null : "term.mode";
    case "term.size":
      return termId(f.term) && int(f.cols, 1, 10_000) && int(f.rows, 1, 10_000) ? null : "term.size";
    case "term.exit":
    case "term.close":
      return termId(f.term) && code(f.reason) ? null : f.t;
    default:
      return `unknown frame ${String(f.t)}`;
  }
}
