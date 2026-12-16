// Terminal providers: where terminals come from (docs/PHASE1.md section 15.2).
// Types only; no runtime code, no tmux.

export type Mode = "watch" | "keys";

export interface PaneInfo {
  id: string;
  active: boolean;
  cwd: string | null;
  command: string | null;
  pid: number | null;
  /** The pane's terminal device; links Claude processes to panes on Unix. */
  tty?: string | null;
  cols: number;
  rows: number;
  /** Optional window id (tmux reports one); sent as `window` in the inventory, null when absent. */
  window?: string | null;
}

export interface TerminalInfo {
  /** What the hub links to a session's label. */
  name: string;
  id: string;
  /** ISO time. */
  created?: string | null;
  /** Local viewers, 0 if unknown. */
  attached: number;
  panes: PaneInfo[];
}

export interface TerminalHandle {
  readonly pane: string;
  /** The real size now. */
  readonly cols: number;
  readonly rows: number;
  /**
   * Bytes that repaint the current screen from a blank terminal. The agent
   * sends every byte passed to onData after this call after the snapshot,
   * so such output must not already be in it: take the picture when called
   * (or hold output until it is taken).
   */
  snapshot(): Promise<Uint8Array>;
  /** Output from now on, in order. */
  onData(cb: (bytes: Uint8Array) => void): void;
  onSize(cb: (cols: number, rows: number) => void): void;
  /** One lower-case word, e.g. "session_ended". */
  onExit(cb: (reason: string) => void): void;
  /** Answers the mode now in force. */
  setMode(mode: Mode): Promise<Mode>;
  /** The agent calls this only in keys mode. */
  input(bytes: Uint8Array): void;
  /** Only in keys mode; a provider may decline and say so through onSize. */
  resize(cols: number, rows: number): void;
  /** Idempotent; must release everything. */
  close(): void;
  /**
   * Optional: a full repaint the provider produced by itself (e.g. the active
   * pane changed). The agent sends it in place of any output not yet sent.
   */
  onSnapshot?(cb: (bytes: Uint8Array) => void): void;
}

export interface TerminalProvider {
  /** "tmux", "shell", ... */
  readonly kind: string;
  /** What exists now; feeds the inventory. */
  list(): Promise<TerminalInfo[]>;
  open(name: string, size: { cols: number; rows: number }): Promise<TerminalHandle>;
  /** Optional: false when terminals cannot work right now (e.g. tmux too old). Checked once per connection. */
  available?(): Promise<boolean>;
  /** Optional: the version of the terminal software, reported as `tmux` in hello when kind is "tmux". */
  version?(): Promise<string | null>;
}

/** The codes the agent may send in term.error. A provider's open() may reject with an Error carrying one of these as `code`. */
export const TERM_ERROR_CODES = ["no_such_session", "not_allowed", "too_many", "tmux_failed", "bad_request", "not_found"] as const;
export type TermErrorCode = (typeof TERM_ERROR_CODES)[number];
