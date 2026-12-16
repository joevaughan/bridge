import type { Reply } from "./control";
import { ControlClient } from "./client";
import type { Tmux } from "./runner";

export type Mode = "watch" | "keys";

const PANE_RE = /^%\d+$/;
const WINDOW_RE = /^@\d+$/;
const SESSION_RE = /^\$\d+$/;

export const MAX_INPUT = 4096;

export class TerminalError extends Error {
  constructor(
    readonly code: "no_such_session" | "tmux_failed",
    message: string,
  ) {
    super(message);
  }
}

interface PaneState {
  alt: boolean;
  cx: number;
  cy: number;
  cursorVisible: boolean;
  cols: number;
  rows: number;
}

function text(r: Reply): string {
  return Buffer.concat(r.lines.flatMap((l, i) => (i ? [Buffer.from("\n"), l] : [l]))).toString("utf8");
}

/**
 * Build bytes that redraw a pane on a fresh terminal emulator of the pane's
 * size: optional normal screen + switch to the alternate screen, the visible
 * lines from `capture-pane -p -e -J`, then attributes reset and the cursor.
 */
export function buildSnapshot(st: PaneState, visible: Buffer[], normal: Buffer[] | null): Buffer {
  const parts: Buffer[] = [Buffer.from("\x1b[?1049l\x1b[0m\x1b[H\x1b[2J")];
  const lines = (ls: Buffer[]) => {
    let end = ls.length;
    while (end > 0 && ls[end - 1].length === 0) end--;
    for (let i = 0; i < end; i++) {
      if (i) parts.push(Buffer.from("\r\n"));
      parts.push(ls[i]);
    }
  };
  if (st.alt && normal) {
    lines(normal);
    parts.push(Buffer.from("\x1b[0m\x1b[?1049h\x1b[H\x1b[2J"));
  }
  lines(visible);
  parts.push(Buffer.from(`\x1b[0m\x1b[${st.cy + 1};${st.cx + 1}H\x1b[?25${st.cursorVisible ? "h" : "l"}`));
  return Buffer.concat(parts);
}

function parseState(r: Reply): PaneState | null {
  const f = text(r).trim().split(" ");
  if (f.length < 6) return null;
  const n = f.slice(1).map(Number);
  if (n.some((x) => !Number.isInteger(x) || x < 0)) return null;
  return { alt: f[0] === "1", cx: n[0], cy: n[1], cursorVisible: n[2] !== 0, cols: n[3], rows: n[4] };
}

/**
 * One terminal: a control-mode attachment to one existing tmux session,
 * showing its active pane.
 *
 * Watch mode (default): flags read-only,ignore-size and the client never
 * sends a size, so it is never counted when tmux sizes the window (tmux 3.4
 * ignores a control client that has not set a size; ignore-size alone is NOT
 * enough when no other client is attached). Input is dropped here.
 * Keys mode: read-only cleared; ignore-size cleared only when a resize is
 * asked for while in keys mode.
 */
export interface TerminalHandlers {
  onData: (data: Buffer) => void;
  onSize: (cols: number, rows: number) => void;
  onSnapshot: (snap: Buffer) => void;
  onExit: (reason: string) => void;
}

export class Terminal {
  private client: ControlClient;
  private sessionId = "";
  private window = "";
  pane = "";
  cols = 0;
  rows = 0;
  mode: Mode = "watch";
  private resized = false;
  private gated = true;
  private ended = false;
  private requeryTimer: NodeJS.Timeout | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  onData: (data: Buffer) => void = () => {};
  onSize: (cols: number, rows: number) => void = () => {};
  /** A full redraw of the pane; replaces anything not yet sent. */
  onSnapshot: (snap: Buffer) => void = () => {};
  onExit: (reason: string) => void = () => {};

  private constructor(
    private readonly tmux: Tmux,
    private readonly sessionName: string,
    sessionTarget: string,
  ) {
    this.client = new ControlClient(tmux, sessionTarget);
    this.client.onOutput = (pane, data) => {
      if (this.gated || pane !== this.pane || data.length === 0) return;
      this.onData(data);
    };
    this.client.onNotification = (name, args) => this.notification(name, args);
    this.client.onClose = (reason) => this.end(reason);
  }

  get controlPid(): number | undefined {
    return this.client.pid;
  }

  /**
   * Attach to the session whose id (`$N`) and name both came from the
   * agent's own inventory. The id is the attach target (ids are never
   * reused by a tmux server, and cannot be confused with a name pattern);
   * the name is checked against what tmux reports after attaching.
   */
  static async open(tmux: Tmux, sessionId: string, sessionName: string, handlers: Partial<TerminalHandlers> = {}): Promise<{ term: Terminal; snapshot: Buffer }> {
    if (!SESSION_RE.test(sessionId)) throw new TerminalError("no_such_session", "bad session id");
    const t = new Terminal(tmux, sessionName, sessionId);
    // Handlers are in place before the first byte can arrive.
    Object.assign(t, handlers);
    try {
      const [flags, who] = await t.client.commands([
        "refresh-client -f read-only,ignore-size",
        "display-message -p '#{session_id} #{window_id} #{pane_id} #{session_name}'",
      ]);
      if (t.client.isClosed) throw new TerminalError("no_such_session", "tmux could not attach to the session");
      if (!flags.ok) throw new TerminalError("tmux_failed", "tmux refused the client flags (needs tmux >= 3.2)");
      const w = text(who);
      const m = /^(\$\d+) (@\d+) (%\d+) (.*)$/s.exec(w);
      if (!who.ok || !m) throw new TerminalError("tmux_failed", "could not read the active pane");
      if (m[1] !== sessionId || m[4] !== sessionName) throw new TerminalError("no_such_session", "session changed");
      t.sessionId = m[1];
      t.window = m[2];
      t.pane = m[3];
      const snap = await t.takeSnapshot();
      if (!snap) throw new TerminalError("tmux_failed", "could not capture the pane");
      return { term: t, snapshot: snap };
    } catch (e) {
      t.onExit = () => {};
      t.close();
      throw e;
    }
  }

  /**
   * capture-pane plus pane state in one command line (one consistent moment).
   * %output for the pane is dropped from the moment the command is written
   * until its reply is parsed; the snapshot is built and handed to `emit`
   * synchronously at that point, before any later %output is delivered, so
   * snapshot + stream never overlap or leave a gap on the agent side.
   */
  private takeSnapshot(emit?: (snap: Buffer, sizeChanged: boolean) => void): Promise<Buffer | null> {
    if (!PANE_RE.test(this.pane)) return Promise.resolve(null);
    const p = this.pane;
    this.gated = true;
    let result: Buffer | null = null;
    return this.client
      .commands(
        [
          `display-message -p -t ${p} '#{alternate_on} #{cursor_x} #{cursor_y} #{cursor_flag} #{pane_width} #{pane_height}'`,
          `capture-pane -p -e -J -t ${p}`,
          `capture-pane -p -e -J -a -q -t ${p}`,
        ],
        (rs) => {
          this.gated = false;
          if (!rs[0].ok || !rs[1].ok) return;
          const st = parseState(rs[0]);
          if (!st) return;
          const sizeChanged = st.cols !== this.cols || st.rows !== this.rows;
          this.cols = st.cols;
          this.rows = st.rows;
          result = buildSnapshot(st, rs[1].lines, st.alt && rs[2].ok ? rs[2].lines : null);
          emit?.(result, sizeChanged);
        },
      )
      .then(() => result);
  }

  /**
   * A fresh snapshot delivered through onSnapshot (e.g. after output was
   * dropped for back-pressure). Output after it continues through onData.
   */
  resync(): Promise<boolean> {
    return this.serial(async () => {
      if (this.ended) return false;
      return (await this.takeSnapshot((snap, sized) => this.deliver(snap, sized))) !== null;
    });
  }

  private deliver(snap: Buffer, sizeChanged: boolean): void {
    if (this.ended) return;
    if (sizeChanged) this.onSize(this.cols, this.rows);
    this.onSnapshot(snap);
  }

  private serial<T>(f: () => Promise<T>): Promise<T> {
    const p = this.chain.then(f, f);
    this.chain = p.catch(() => {});
    return p;
  }

  private notification(name: string, args: string): void {
    const a = args.split(" ");
    switch (name) {
      case "session-changed":
        // With detach-on-destroy off, killing the session moves the client
        // to another session: that is the end of this terminal.
        if (this.sessionId && a[0] !== this.sessionId) this.end("session_ended");
        return;
      case "window-pane-changed":
        if (a[0] === this.window) this.requery();
        return;
      case "session-window-changed":
        if (a[0] === this.sessionId) this.requery();
        return;
      case "layout-change":
      case "window-close":
      case "unlinked-window-close":
        if (a[0] === this.window) this.requery();
        return;
    }
  }

  /** Follow the active pane and its size (debounced). */
  private requery(): void {
    if (this.ended || this.requeryTimer) return;
    this.requeryTimer = setTimeout(() => {
      this.requeryTimer = null;
      void this.serial(async () => {
        if (this.ended) return;
        const [r] = await this.client.commands(["display-message -p '#{window_id} #{pane_id} #{pane_width} #{pane_height}'"]);
        const m = /^(@\d+) (%\d+) (\d+) (\d+)$/.exec(text(r).trim());
        if (!r.ok || !m || this.ended) return;
        const paneChanged = m[2] !== this.pane;
        const sizeChanged = Number(m[3]) !== this.cols || Number(m[4]) !== this.rows;
        if (!paneChanged && !sizeChanged) return;
        this.window = m[1];
        this.pane = m[2];
        await this.takeSnapshot((snap, sized) => this.deliver(snap, sized || paneChanged));
      });
    }, 50);
  }

  /** Returns the mode now in force. */
  setMode(mode: Mode, allowKeys: boolean): Promise<Mode> {
    return this.serial(async () => {
      if (this.ended) return this.mode;
      if (mode === "keys" && !allowKeys) mode = "watch";
      if (mode === this.mode) return this.mode;
      if (mode === "watch") {
        await this.client.commands(["refresh-client -f read-only,ignore-size"]);
        this.mode = "watch";
        return this.mode;
      }
      // tmux >= 3.3 will not let a read-only client clear its own read-only
      // flag with refresh-client -f; switch-client -r toggles read-only AND
      // ignore-size, so ignore-size is put back on the same command line.
      // (Control-mode commands are not limited by read-only at all, so this
      // only changes what list-clients shows; the gate is this.mode.)
      const keep = this.resized ? [] : ["refresh-client -f ignore-size"];
      const [, flags] = await this.client.commands(["refresh-client -f !read-only", "display-message -p '#{client_flags}'"]);
      if (/(^|,)read-only(,|$)/.test(text(flags).trim())) {
        await this.client.commands(["switch-client -r", ...keep]);
      } else if (this.resized) {
        await this.client.commands(["refresh-client -f !ignore-size"]);
      }
      this.mode = "keys";
      return this.mode;
    });
  }

  /** Keys mode only; at most 4096 bytes. Returns false when dropped. */
  input(data: Buffer): boolean {
    if (this.mode !== "keys" || this.ended || data.length === 0 || data.length > MAX_INPUT) return false;
    if (!PANE_RE.test(this.pane)) return false;
    const hex = Array.from(data, (b) => b.toString(16).padStart(2, "0")).join(" ");
    void this.serial(() => this.client.commands([`send-keys -t ${this.pane} -H ${hex}`]));
    return true;
  }

  /** Applied only in keys mode; in watch mode the real terminal's size rules. */
  resize(cols: number, rows: number): Promise<boolean> {
    return this.serial(async () => {
      if (this.ended || this.mode !== "keys") return false;
      if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2 || cols > 500 || rows > 500) return false;
      this.resized = true;
      const rs = await this.client.commands(["refresh-client -f !ignore-size", `refresh-client -C ${cols}x${rows}`]);
      return rs.every((r) => r.ok);
    });
  }

  private end(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    if (this.requeryTimer) clearTimeout(this.requeryTimer);
    this.client.close();
    this.onExit(reason);
  }

  get isEnded(): boolean {
    return this.ended;
  }

  /** Close the control client (detach). Never touches the session itself. */
  close(): void {
    this.onExit = () => {};
    this.end("closed");
  }
}
