// The 1.3 tmux terminals behind the TerminalProvider interface.
import type { Mode, TerminalHandle, TerminalInfo, TerminalProvider } from "../provider";
import { tmuxInventory } from "../inventory";
import { parseFlavour } from "./psmux";
import { defaultTmux, runTmux, tmuxSupported, tmuxVersion, type Tmux } from "./runner";
import { Terminal } from "./terminal";
import { TmuxSessions, type TmuxSessionsOptions } from "./sessions";

export interface TmuxProviderOptions {
  /** tmux binary; default "tmux" on PATH. */
  bin?: string;
  /** Arguments before every subcommand, e.g. ["-L", "socket"] for a private server. */
  args?: string[];
  /** 2.3: launch/steer settings (the agent's allow.launch / allow.steer decide whether they are used). */
  sessions?: TmuxSessionsOptions;
}

type Held = { snap: boolean; b: Buffer };

/**
 * One attachment (tmux control mode) seen through the provider interface.
 * Output that tmux sends after a snapshot was taken is held until the
 * snapshot's promise has been handed to the caller, then delivered, so
 * snapshot + onData lose and duplicate nothing.
 */
class TmuxHandle implements TerminalHandle {
  private dataCbs: ((b: Uint8Array) => void)[] = [];
  private sizeCbs: ((c: number, r: number) => void)[] = [];
  private exitCbs: ((r: string) => void)[] = [];
  private snapCbs: ((b: Uint8Array) => void)[] = [];
  private held: Held[] = [];
  private holding = true;
  private initial: Buffer | null = null;
  private resolver: ((b: Buffer) => void) | null = null;
  private exited: string | null = null;
  private closed = false;
  term!: Terminal;

  get pane(): string {
    return this.term.pane;
  }
  get cols(): number {
    return this.term.cols;
  }
  get rows(): number {
    return this.term.rows;
  }
  get controlPid(): number | undefined {
    return this.term.controlPid;
  }

  // ---- from Terminal ----
  data(b: Buffer): void {
    if (this.closed) return;
    if (this.holding) this.held.push({ snap: false, b });
    else for (const cb of this.dataCbs) cb(b);
  }
  size(c: number, r: number): void {
    if (this.closed) return;
    for (const cb of this.sizeCbs) cb(c, r);
  }
  snap(b: Buffer): void {
    if (this.closed) return;
    if (this.resolver) {
      // The snapshot asked for through snapshot(): it marks the seam. What
      // was held since the call is already in the capture; what follows is not.
      const res = this.resolver;
      this.resolver = null;
      this.held = [];
      res(b);
      this.release();
      return;
    }
    if (this.holding) this.held.push({ snap: true, b });
    else for (const cb of this.snapCbs) cb(b);
  }
  exit(reason: string): void {
    if (this.exited !== null) return;
    this.exited = reason;
    if (this.closed) return;
    for (const cb of this.exitCbs) cb(reason);
  }

  /** Deliver held output after the caller has received the snapshot. */
  private release(): void {
    setImmediate(() => {
      const held = this.held;
      this.held = [];
      this.holding = false;
      if (this.closed) return;
      for (const h of held) {
        if (h.snap) for (const cb of this.snapCbs) cb(h.b);
        else for (const cb of this.dataCbs) cb(h.b);
      }
    });
  }

  // ---- TerminalHandle ----
  snapshot(): Promise<Uint8Array> {
    if (this.closed) return Promise.reject(new Error("closed"));
    if (this.initial) {
      const s = this.initial;
      this.initial = null;
      this.release();
      return Promise.resolve(s);
    }
    return new Promise((resolve, reject) => {
      // Hold output from the call until the capture marks the seam.
      this.holding = true;
      this.resolver = resolve;
      void this.term.resync().then((ok) => {
        if (!ok && this.resolver === resolve) {
          this.resolver = null;
          this.release();
          reject(new Error("tmux could not capture the pane"));
        }
      });
    });
  }
  onData(cb: (b: Uint8Array) => void): void {
    this.dataCbs.push(cb);
  }
  onSize(cb: (c: number, r: number) => void): void {
    this.sizeCbs.push(cb);
  }
  onExit(cb: (r: string) => void): void {
    this.exitCbs.push(cb);
    if (this.exited !== null && !this.closed) cb(this.exited);
  }
  onSnapshot(cb: (b: Uint8Array) => void): void {
    this.snapCbs.push(cb);
  }
  setMode(mode: Mode): Promise<Mode> {
    return this.term.setMode(mode, true);
  }
  input(bytes: Uint8Array): void {
    this.term.input(Buffer.from(bytes));
  }
  resize(cols: number, rows: number): void {
    void this.term.resize(cols, rows).then((applied) => {
      if (!applied && !this.closed) this.size(this.term.cols, this.term.rows);
    });
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.held = [];
    this.term?.close();
  }

  setInitial(s: Buffer): void {
    this.initial = s;
  }
}

/**
 * Terminals = existing tmux sessions, shown through tmux control mode
 * (`tmux -C attach-session`). Watching never resizes or types into the
 * session. Needs tmux >= 3.2.
 */
export class TmuxProvider implements TerminalProvider {
  readonly kind = "tmux";
  readonly tmux: Tmux;
  /** 2.3: start and steer sessions (section 14). */
  readonly sessions: TmuxSessions;
  private ids = new Map<string, string>();

  constructor(options: TmuxProviderOptions = {}) {
    this.tmux = { bin: options.bin ?? defaultTmux.bin, args: [...(options.args ?? defaultTmux.args)] };
    this.sessions = new TmuxSessions(this.tmux, options.sessions);
  }

  async list(): Promise<TerminalInfo[]> {
    const sessions = await tmuxInventory(this.tmux);
    this.ids = new Map(sessions.map((s) => [s.name, s.id]));
    return sessions;
  }

  /** Attaches by the session id from the latest list() (refreshed once when missing); the name is checked after attaching. */
  async open(name: string, _size: { cols: number; rows: number }): Promise<TerminalHandle> {
    let id = this.ids.get(name);
    if (!id) {
      await this.list();
      id = this.ids.get(name);
    }
    if (!id) throw Object.assign(new Error("no such tmux session"), { code: "no_such_session" });
    const h = new TmuxHandle();
    const { term, snapshot } = await Terminal.open(this.tmux, id, name, {
      onData: (d) => h.data(d),
      onSnapshot: (s) => h.snap(s),
      onSize: (c, r) => h.size(c, r),
      onExit: (r) => h.exit(r),
    });
    h.term = term;
    h.setInitial(snapshot);
    return h;
  }

  /**
   * Terminals need real tmux >= 3.2. psmux is refused here: its control mode
   * differs and a bare pane id reaches its newest session (section 21.5).
   */
  async available(): Promise<boolean> {
    const r = await runTmux(this.tmux, ["-V"], 5000);
    if (r.code !== 0) return false;
    const f = parseFlavour(r.stdout);
    return f.flavour === "tmux" && tmuxSupported(f.version);
  }

  version(): Promise<string | null> {
    return tmuxVersion(this.tmux);
  }
}
