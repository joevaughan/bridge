// Section 14: starting and steering Claude Code sessions in tmux panes, and
// section 21: the same through psmux (a native Windows tmux work-alike).
//
// Rules held everywhere in this file:
// - every tmux call goes through this.run → runTmux (argv only, targets
//   checked for the flavour; nothing runs before the flavour is known);
// - every key or paste is preceded by a fresh read of the pane, and is sent
//   only when that read shows the state the step expects;
// - "unknown" refuses; any refusal before the first key changes nothing;
// - a session is killed only when it carries the session option
//   @bridge-launch (the agent's own mark): by id on tmux, by exact name (and
//   the same server pid) on psmux.
//
// On psmux (flavour from `-V`): a pane is (session name, pane id), always
// addressed as =S:.%N; steering needs the hook's session name and checks the
// namespace, the answering session and pane, the server pid and the
// executable (rule 2); a prompt is typed as bytes with send-keys -H, never
// through a paste buffer (rule 3); only token arguments start a session, and
// the start is verified (rule 4).
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defaultLaunchConfig, STEERABLE_MODES, type LaunchConfig, type SteerConfig } from "../config";
import { claudeProcs, paneProcs, type PaneProc, type RawProc } from "../procs";
import type { LaunchEvent, LaunchInfo, OpResult, SessionOps } from "../provider";
import { checkText } from "../textrules";
import { classifyPane, type Classification, type PaneMode, type PaneState } from "./classify";
import {
  claudeInPane,
  commandName,
  folderAllowed,
  hexWords,
  isToken,
  namespaceOf,
  PASTE_CLOSE,
  pasteChunks,
  paneTarget,
  parseFlavour,
  parsePsmuxSocket,
  psmuxSupported,
  sameFolder,
  SESSION_NAME_RE,
  sessionTarget,
  SHELLS,
  shellWithoutClaude,
  startLineMatches,
  type Flavour,
} from "./psmux";
import { runTmux, tmuxSupported, type RunResult, type Tmux } from "./runner";

export const PANE_RE = /^%\d{1,9}$/;
const SESSION_RE = /^\$\d{1,9}$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const LABEL_RE = /^[a-z0-9][a-z0-9-]{0,39}(\/[a-z0-9][a-z0-9-]{0,39})?$/;
/** Shift+Tab's ring (SPIKE-2.3 E1). */
export const RING: PaneMode[] = ["default", "acceptEdits", "plan", "auto"];
/** --permission-mode takes "manual" where hooks and the hub say "default" (SPIKE-2.3 A5). */
const CLI_MODE: Record<string, string> = { default: "manual", acceptEdits: "acceptEdits", plan: "plan", auto: "auto" };
const SEP = "~|~";
// The free-text fields go last: session_name, then socket_path (split from the right is not needed: names are checked).
const INFO = ["#{pane_id}", "#{session_id}", "#{pane_tty}", "#{pane_dead}", "#{pane_in_mode}", "#{pane_synchronized}", "#{pid}", "#{pane_current_command}", "#{session_name}", "#{socket_path}"].join(SEP);
const INFO_FIXED = 9;

/**
 * TEST-ONLY: forces the psmux code path while talking to real tmux (which
 * accepts =S:.%N targets and send-keys -H), so the psmux operations run end
 * to end against tmux 3.4 and the stand-in. A symbol key: no JSON (config.json
 * or a hub frame) can carry it, and the library entry does not export it.
 */
export const FORCE_PSMUX: unique symbol = Symbol("bridge-agent test-only: force the psmux path");

export interface Timing {
  /** Launch watcher poll. */
  pollMs: number;
  /** From start (or from accepting trust) to idle. */
  launchMs: number;
  /** How long a trust question waits for an answer. */
  trustWaitMs: number;
  /** Between a paste and the re-read before Enter. */
  settleMs: number;
  /** session.end: how long to wait for the session to go. */
  endWaitMs: number;
  /** Never two Escs on one pane closer than this. */
  escGapMs: number;
  /** Polling while waiting for a key's effect. */
  stepMs: number;
  /** How long to wait for one key's effect. */
  effectMs: number;
}

export const DEFAULT_TIMING: Timing = {
  pollMs: 500,
  launchMs: 60_000,
  trustWaitMs: 10 * 60_000,
  settleMs: 300,
  endWaitMs: 5_000,
  escGapMs: 3_000,
  stepMs: 100,
  effectMs: 2_000,
};

export interface TmuxSessionsOptions {
  launch?: LaunchConfig;
  steer?: SteerConfig;
  /**
   * Claude Code processes (constructor-only; neither config.json nor the hub
   * can reach it). Default: the agent's own process inventory. Not used on psmux.
   */
  procs?: () => Promise<RawProc[]>;
  timing?: Partial<Timing>;
  /** Where ~/.claude/settings.json is looked for (default os.homedir()). */
  home?: string;
  /**
   * psmux: a pane's root process (#{pane_pid}) and its direct children
   * (constructor-only, like procs). Default: the platform's process table
   * (Windows: one powershell.exe Get-CimInstance query; Linux: /proc).
   */
  paneProcs?: (pid: number) => Promise<PaneProc[] | null>;
  /** TEST-ONLY, see FORCE_PSMUX. */
  [FORCE_PSMUX]?: boolean;
}

/** A pane as the agent addresses it. On psmux the session name is part of it (pane ids repeat: every session has %1). */
export interface Ref {
  pane: string;
  /** psmux: the session name; tmux: null. */
  name: string | null;
  /** The -t value: %N on tmux, =S:.%N on psmux. */
  target: string;
  /** psmux: the server pid every read must show (from the hook's socket, or from the start). */
  serverPid?: string;
}

export interface Read {
  cls: Classification;
  /** The raw capture-pane -p -e text the classification was made from. */
  capture: string;
  pane: string;
  /** Session id ($N). */
  session: string;
  /** Session name. */
  name: string;
  tty: string;
  dead: boolean;
  inMode: boolean;
  sync: boolean;
  /** The server's pid (#{pid}). */
  pid: string;
  /** #{pane_current_command} (tmux only; never used on psmux, where it follows a child of Claude Code). */
  command: string;
  socket: string;
  ref: Ref;
}

interface Mux {
  flavour: Flavour;
  version: string | null;
  supported: boolean;
  /** The base Tmux with the flavour set: what every call uses. */
  tmux: Tmux;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fail(code: string, extra: Record<string, unknown> = {}): OpResult {
  return { ok: false, error: { code, ...extra } };
}

const DIALOGS: PaneState[] = ["trust", "bypass", "permission", "question", "exit_dialog", "overlay"];

/** The refusal for a state that is not idle/working. */
function stateRefusal(s: PaneState): OpResult {
  if (DIALOGS.includes(s)) return fail("dialog_open", { message: "a dialog is open in the session; answer it first", state: s });
  return fail("unknown_state", { message: "the Bridge cannot tell what this terminal is showing" });
}

const steerable = (r: Read) => r.cls.state === "idle" || r.cls.state === "working";

/** Real path; on Windows the native one (it expands 8.3 short names such as USER~1). */
function realpathOr(p: string): string | null {
  try {
    return process.platform === "win32" ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** p equals root or is inside it (both real paths). */
function withinRoot(root: string, p: string): boolean {
  if (p === root) return true;
  const rel = path.relative(root, p);
  return rel !== "" && !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

function defaultIsFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Look a command up on PATH; paths are checked as they are. On Windows only
 * `.exe` files count (psmux would hand a .cmd or .bat to a shell), and a path
 * must be a drive path.
 */
export function findExecutable(bin: string, platform: string = process.platform, env: NodeJS.ProcessEnv = process.env, isFile: (p: string) => boolean = defaultIsFile): string | null {
  if (platform === "win32") {
    const P = path.win32;
    const exe = (p: string) => (/\.exe$/i.test(p) ? (isFile(p) ? p : null) : isFile(p + ".exe") ? p + ".exe" : null);
    if (/[\\/]/.test(bin)) return folderAllowed(bin, "win32") ? exe(bin) : null;
    for (const dir of (env.PATH ?? env.Path ?? "").split(";")) {
      if (!dir || !folderAllowed(dir, "win32")) continue;
      const hit = exe(P.join(dir, bin));
      if (hit) return hit;
    }
    return null;
  }
  const ok = (p: string) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return isFile(p);
    } catch {
      return false;
    }
  };
  if (bin.includes("/")) return path.isAbsolute(bin) && ok(bin) ? bin : null;
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const p = path.join(dir, bin);
    if (ok(p)) return p;
  }
  return null;
}

/** The Claude executable's name as the process table shows it: launch.claude resolved on PATH, basename, no .exe, lower case. */
export function claudeNameOf(launchClaude: string): string {
  return commandName(findExecutable(launchClaude) ?? launchClaude);
}

/** ~/.claude/settings.json permissions.defaultMode, if it is one of `modes`. */
export function defaultModeFrom(home: string, modes: readonly string[]): string {
  let m: unknown = null;
  try {
    m = (JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8")) as { permissions?: { defaultMode?: unknown } })?.permissions?.defaultMode;
  } catch {
    m = null;
  }
  if (typeof m === "string" && modes.includes(m)) return m;
  return modes.includes("default") ? "default" : modes[0];
}

/** A session as the agent kills it: by id on tmux; on psmux by exact name, only while the server pid is the same. */
interface SessRef {
  id: string;
  name: string;
  pid: string;
}

interface Watch {
  launch: string;
  ref: Ref;
  sess: SessRef;
  cwd: string;
  prompt: string | null;
  cancelled: boolean;
  /** Set while needs_trust waits for an answer. */
  awaitingTrust: boolean;
  decision: boolean | null;
  done: Promise<void>;
}

export class TmuxSessions implements SessionOps {
  private readonly launchCfg: LaunchConfig;
  private readonly steerCfg: SteerConfig;
  private readonly t: Timing;
  private readonly home: string;
  private readonly procs: () => Promise<RawProc[]>;
  private readonly paneProcs: (pid: number) => Promise<PaneProc[] | null>;
  private readonly forced: boolean;
  private detected: Mux | null = null;
  private detecting: Promise<Mux | null> | null = null;
  private busy = new Set<string>();
  private lastEsc = new Map<string, number>();
  private watches = new Map<string, Watch>();
  private listeners: ((e: LaunchEvent) => void)[] = [];
  private stopped = false;

  constructor(
    private readonly tmux: Tmux,
    o: TmuxSessionsOptions = {},
  ) {
    this.launchCfg = o.launch ?? defaultLaunchConfig();
    this.steerCfg = o.steer ?? { modes: [...STEERABLE_MODES] };
    this.t = { ...DEFAULT_TIMING, ...o.timing };
    this.home = o.home ?? os.homedir();
    this.procs = o.procs ?? (() => claudeProcs());
    this.paneProcs = o.paneProcs ?? ((pid) => paneProcs(pid));
    this.forced = o[FORCE_PSMUX] === true;
  }

  // ------------------------------------------------------------ flavour

  /**
   * The multiplexer, decided once from `<bin> -V` (retried until it answers).
   * Everything psmux-specific hangs off `flavour`.
   */
  async multiplexer(): Promise<{ flavour: Flavour; version: string | null; supported: boolean } | null> {
    const m = await this.detect();
    return m ? { flavour: m.flavour, version: m.version, supported: m.supported } : null;
  }

  /**
   * One detection in flight at a time, shared: concurrent callers resume in
   * the order they asked (so request() still takes a pane's lock in arrival
   * order). A failed detection is forgotten and tried again next time.
   */
  private detect(): Promise<Mux | null> {
    if (this.detected) return Promise.resolve(this.detected);
    this.detecting ??= (async () => {
      const r = await runTmux({ bin: this.tmux.bin, args: [...this.tmux.args] }, ["-V"], 5000);
      if (r.code !== 0) return null;
      const f = parseFlavour(r.stdout);
      const flavour: Flavour = this.forced ? "psmux" : f.flavour;
      // Forced (tests on real tmux): tmux's own version rule applies to the binary actually run.
      const supported = flavour === "psmux" && !this.forced ? psmuxSupported(f.version) : tmuxSupported(f.version);
      this.detected = { flavour, version: f.version, supported, tmux: { bin: this.tmux.bin, args: [...this.tmux.args], flavour } };
      return this.detected;
    })().finally(() => {
      this.detecting = null;
    });
    return this.detecting;
  }

  private get psmux(): boolean {
    return this.detected?.flavour === "psmux";
  }

  /** Every tmux call of this class. Nothing runs before the flavour is known. */
  private async run(argv: string[], timeoutMs?: number, input?: string, cwd?: string): Promise<RunResult> {
    const m = await this.detect();
    if (!m) return { code: null, stdout: "", stderr: "", error: "no_multiplexer" };
    return runTmux(m.tmux, argv, timeoutMs, input, cwd);
  }

  private ref(pane: string, name: string | null, serverPid?: string): Ref {
    if (this.psmux) {
      if (name === null) throw new Error("psmux: a pane needs its session name");
      return { pane, name, target: paneTarget(name, pane), ...(serverPid ? { serverPid } : {}) };
    }
    return { pane, name: null, target: pane };
  }

  /** The -t value for a whole session. */
  private sessTarget(s: SessRef): string {
    return this.psmux ? sessionTarget(s.name) : s.id;
  }

  /**
   * Why launching is off here, or null when it can work. psmux: the version,
   * and launch.claude must be a token (rule 4).
   */
  async launchOffReason(): Promise<string | null> {
    const m = await this.detect();
    if (!m) return `${this.tmux.bin} did not answer -V`;
    if (!m.supported) return m.flavour === "psmux" ? `psmux ${m.version ?? "?"} is too old (needs 3.4.0)` : `tmux ${m.version ?? "?"} is too old (needs 3.2)`;
    if (m.flavour === "psmux" && !isToken(this.launchCfg.claude))
      return `launch.claude ${JSON.stringify(this.launchCfg.claude)} cannot be passed to psmux safely: use a name on PATH or a path without spaces (letters, digits and . _ : \\ / = + - only)`;
    return null;
  }

  // ------------------------------------------------------------ SessionOps

  async launchInfo(): Promise<LaunchInfo | null> {
    // new-session -e needs tmux 3.2; psmux needs 3.4.0 and a token launch.claude.
    if ((await this.launchOffReason()) !== null) return null;
    const modes = [...this.launchCfg.modes];
    return { modes, default_mode: defaultModeFrom(this.home, modes), roots: [...this.launchCfg.roots] };
  }

  async canSteer(): Promise<boolean> {
    const m = await this.detect();
    return !!m && m.supported;
  }

  steerModes(): string[] {
    return [...this.steerCfg.modes];
  }

  onLaunchEvent(cb: (e: LaunchEvent) => void): void {
    this.listeners.push(cb);
  }

  async request(op: string, req: Record<string, unknown>): Promise<OpResult> {
    try {
      switch (op) {
        case "session.launch":
          return await this.launch(req);
        case "launch.trust":
          return this.trust(req);
        case "fs.dirs":
          return this.dirs(req);
        case "session.prompt":
        case "session.interrupt":
        case "session.end":
        case "session.mode": {
          const pane = req.pane;
          if (typeof pane !== "string" || !PANE_RE.test(pane)) return fail("bad_request", { message: "pane must be %N" });
          const m = await this.detect();
          if (!m) return fail("tmux_failed", { message: `${this.tmux.bin} did not answer -V` });
          let ref: Ref;
          if (m.flavour === "psmux") {
            // Rule 2: a pane id means nothing on psmux without its session (every session has %1).
            const s = req.session;
            if (s === undefined || s === null || s === "") return fail("not_steerable", { message: "psmux needs the session's name (the hook's tmux_session)" });
            if (typeof s !== "string" || !SESSION_NAME_RE.test(s)) return fail("not_steerable", { message: "that psmux session name cannot be addressed safely" });
            ref = this.ref(pane, s);
          } else ref = this.ref(pane, null);
          // One operation at a time per pane, across every kind (checked and taken before any await).
          if (this.busy.has(ref.target)) return fail("busy");
          this.busy.add(ref.target);
          try {
            if (op === "session.prompt") return await this.prompt(ref, req);
            if (op === "session.interrupt") return await this.interrupt(ref, req);
            if (op === "session.end") return await this.end(ref, req);
            return await this.mode(ref, req);
          } finally {
            this.busy.delete(ref.target);
          }
        }
        default:
          return fail("bad_request", { message: "unknown op" });
      }
    } catch {
      return fail("tmux_failed");
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const ws = [...this.watches.values()];
    for (const w of ws) w.cancelled = true;
    await Promise.all(ws.map((w) => w.done));
  }

  private emit(e: LaunchEvent): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        /* ignore */
      }
    }
  }

  // ------------------------------------------------------------ tmux reads

  /** One read of a pane (tests, the proof tool). On psmux the session name is required. */
  async read(pane: string, session?: string): Promise<Read | null> {
    if (!PANE_RE.test(pane) || !(await this.detect())) return null;
    if (this.psmux && (typeof session !== "string" || !SESSION_NAME_RE.test(session))) return null;
    return this.readRef(this.ref(pane, this.psmux ? session! : null));
  }

  /**
   * capture-pane -p -e and the pane's facts in ONE call (one moment); both
   * commands carry the same full target. null: no such pane, or (psmux) the
   * answer names another session, or the server pid is not the expected one.
   */
  private async readRef(ref: Ref): Promise<Read | null> {
    const r = await this.run(["capture-pane", "-p", "-e", "-t", ref.target, ";", "display-message", "-p", "-t", ref.target, INFO]);
    if (r.code !== 0) return null;
    const lines = r.stdout.replace(/\r\n/g, "\n").split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    const info = lines.pop() ?? "";
    const f = info.split(SEP);
    if (f.length < INFO_FIXED + 1) return null;
    const name = f[8];
    const socket = f.slice(INFO_FIXED).join(SEP);
    // display-message falls back to another pane when its target is missing: the id must match.
    if (f[0] !== ref.pane || !SESSION_RE.test(f[1])) return null;
    if (ref.name !== null && name !== ref.name) return null;
    if (ref.serverPid !== undefined && f[6] !== ref.serverPid) return null;
    const capture = lines.join("\n");
    return { cls: classifyPane(capture), capture, pane: ref.pane, session: f[1], name, tty: f[2], dead: f[3] === "1", inMode: f[4] === "1", sync: f[5] === "1", pid: f[6], command: f[7], socket, ref };
  }

  /** The same pane as before (ids are not reused while a server runs; the pid catches a restarted server). */
  private same(a: Read, b: Read | null): b is Read {
    return !!b && b.session === a.session && b.name === a.name && b.pid === a.pid && b.tty === a.tty && !b.dead && !b.inMode && !b.sync;
  }

  private sessOf(r: Read): SessRef {
    return { id: r.session, name: r.name, pid: r.pid };
  }

  private async socketPath(): Promise<string | null> {
    const r = await this.run(["display-message", "-p", "#{socket_path}"]);
    return r.code === 0 ? r.stdout.trim() : null;
  }

  private async sessionExists(s: SessRef | string): Promise<boolean> {
    const target = typeof s === "string" ? s : this.sessTarget(s);
    return (await this.run(["has-session", "-t", target])).code === 0;
  }

  /** The session's OWN @bridge-launch (not inherited from global options). */
  private async ours(s: SessRef): Promise<string | null> {
    if (!SESSION_RE.test(s.id) || (this.psmux && !SESSION_NAME_RE.test(s.name)) || !(await this.sessionExists(s))) return null;
    // Options take =S: (with the colon) on psmux and tmux alike (report-multi-fyre M9).
    const r = await this.run(["show-options", "-qv", "-t", this.psmux ? sessionTarget(s.name) + ":" : s.id, "@bridge-launch"]);
    const v = r.stdout.trim();
    return r.code === 0 && UUID_RE.test(v) ? v : null;
  }

  private async killOurs(s: SessRef): Promise<boolean> {
    if (!(await this.ours(s))) return false;
    if (this.psmux) {
      // By name: only while it is still the same session (same id and server pid).
      const now = await this.run(["display-message", "-p", "-t", sessionTarget(s.name) + ":", "#{session_id}" + SEP + "#{pid}"]);
      if (now.code !== 0 || now.stdout.trim() !== s.id + SEP + s.pid) return false;
    }
    return (await this.run(["kill-session", "-t", this.sessTarget(s)])).code === 0;
  }

  private async key(ref: Ref, k: "Escape" | "Enter" | "BTab" | "Down" | "C-u"): Promise<boolean> {
    if (k === "Escape") this.lastEsc.set(ref.target, Date.now());
    return (await this.run(["send-keys", "-t", ref.target, k])).code === 0;
  }

  /** Read until `done` holds (or the time is up); returns the last read. */
  private async until(ref: Ref, done: (r: Read | null) => boolean, ms = this.t.effectMs): Promise<Read | null> {
    const end = Date.now() + ms;
    let r = await this.readRef(ref);
    while (!done(r) && Date.now() < end) {
      await sleep(this.t.stepMs);
      r = await this.readRef(ref);
    }
    return r;
  }

  // ------------------------------------------------------------ check 1

  private check1(ref: Ref, req: Record<string, unknown>): Promise<Read | OpResult> {
    return this.psmux ? this.checkPsmux(ref, req) : this.checkTmux(ref, req);
  }

  /** 14.3 check 1: socket, pane, a claude process in it (and a pane tmux will deliver keys to as they are). */
  private async checkTmux(ref: Ref, req: Record<string, unknown>): Promise<Read | OpResult> {
    const socket = req.socket;
    if (typeof socket !== "string" || socket.length > 4096 || !path.isAbsolute(socket) || socket.includes("\0")) return fail("bad_request", { message: "socket must be an absolute path" });
    const r = await this.readRef(ref);
    const own = r?.socket ?? (await this.socketPath());
    const sameSocket = own !== null && (own === socket || (realpathOr(own) !== null && realpathOr(own) === realpathOr(socket)));
    // Another tmux server: the pane id means nothing here (the hub has words for not_claude).
    if (!sameSocket) return fail("not_claude", { message: "that pane is on another tmux server, not this agent's" });
    if (!r) return fail("not_found", { message: "no such pane" });
    if (r.dead) return fail("not_claude");
    let procs: RawProc[] = [];
    try {
      procs = await this.procs();
    } catch {
      procs = [];
    }
    if (!r.tty || !procs.some((p) => p.tty === r.tty)) return fail("not_claude");
    if (r.inMode) return fail("unknown_state", { message: "the pane is in a tmux mode (copy mode)" });
    if (r.sync) return fail("unknown_state", { message: "synchronize-panes is on for this window" });
    return r;
  }

  /**
   * Rule 2 (section 21), in place of check 1, before any key: the hook's
   * namespace is ours; =S:.%N answers as S and %N; that session's server pid
   * is the one in the hook's socket; the pane runs Claude Code's executable.
   */
  private async checkPsmux(ref: Ref, req: Record<string, unknown>): Promise<Read | OpResult> {
    const sock = parsePsmuxSocket(req.socket);
    if (!sock) return fail("bad_request", { message: "socket must be /tmp/psmux-<pid>/<namespace> on psmux" });
    if (sock.ns !== namespaceOf(this.tmux.args)) return fail("not_claude", { message: "that pane is in another psmux namespace, not this agent's" });
    // Not #{pane_current_command}/#{pane_current_path}: on psmux they follow a child of Claude Code (PROOF-2.4-fyre).
    const fmt = ["#{session_name}", "#{pane_id}", "#{pid}", "#{pane_pid}"].join(SEP);
    const a = await this.run(["display-message", "-p", "-t", ref.target, fmt]);
    if (a.code !== 0) return fail("not_found", { message: "no such psmux session or pane" });
    const f = a.stdout.replace(/\r?\n$/, "").split(SEP);
    if (f.length !== 4 || f[0] !== ref.name || f[1] !== ref.pane) return fail("not_steerable", { message: "psmux answered for another session or pane" });
    if (f[2] !== String(sock.pid)) return fail("not_steerable", { message: "that session's server is not the one the hook reported (closed and started again?)" });
    // The pane must be one of that session's own (tmux resolves =S:.%N to a pane of another session and names S).
    const lp = await this.run(["list-panes", "-t", sessionTarget(ref.name!) + ":", "-F", "#{pane_id}"]);
    if (lp.code !== 0 || !lp.stdout.split(/\r?\n/).includes(ref.pane)) return fail("not_steerable", { message: "that pane is not in that session" });
    // Claude Code: from the process table, once per operation.
    if (!/^\d{1,10}$/.test(f[3])) return fail("not_claude");
    const held = claudeInPane(await this.paneProcs(Number(f[3])), Number(f[3]), claudeNameOf(this.launchCfg.claude));
    if (!held.ok) return fail("not_claude", { message: held.why });
    const pinned: Ref = { ...ref, serverPid: f[2] };
    const r = await this.readRef(pinned);
    if (!r) return fail("not_found", { message: "no such pane" });
    if (r.dead) return fail("not_claude");
    if (r.inMode) return fail("unknown_state", { message: "the pane is in a tmux mode (copy mode)" });
    if (r.sync) return fail("unknown_state", { message: "synchronize-panes is on for this window" });
    return r;
  }

  // ------------------------------------------------------------ text

  /**
   * 14.3's send. tmux: load the text into a uniquely named buffer (stdin,
   * never argv), re-read, paste (bracketed, buffer deleted). psmux (rule 3):
   * re-read, then the bracketed paste typed as bytes with send-keys -H. Then,
   * on both: wait, re-read, Enter as its own call, re-read. `accept` decides
   * which states the pane may be in before the paste; after it, idle and
   * working are interchangeable (a turn may end meanwhile) but nothing else is.
   */
  private async sendText(first: Read, text: string, exitCommand = false, cleared = false): Promise<OpResult> {
    const ref = first.ref;
    // After a --clear, every refusal says the box was cleared, so the screen can tell the person.
    const failC = (code: string, extra: Record<string, unknown> = {}): OpResult => fail(code, cleared ? { ...extra, cleared: true } : extra);
    const refuse = (r: OpResult): OpResult => (cleared && !r.ok ? { ok: false, error: { ...r.error, cleared: true } } : r);
    if (this.psmux) {
      const before = await this.readRef(ref);
      if (!this.same(first, before) || !steerable(before) || !before.cls.inputEmpty) {
        if (!this.same(first, before)) return failC("state_changed");
        if (!steerable(before)) return refuse(stateRefusal(before.cls.state));
        return failC("input_not_empty");
      }
      for (const piece of pasteChunks(text)) {
        const sent = await this.run(["send-keys", "-t", ref.target, "-H", ...hexWords(piece)]);
        if (sent.code !== 0) {
          // Close the bracket whatever happened (a lone ESC[201~ is ignored), then clear the box,
          // but only in the same session: never Ctrl-U a session that replaced it.
          const closed = (await this.run(["send-keys", "-t", ref.target, "-H", ...hexWords(PASTE_CLOSE)])).code === 0;
          const now = await this.readRef(ref);
          const cu = closed && this.same(first, now) && (await this.key(ref, "C-u"));
          return failC("state_changed", { pasted_removed: cu });
        }
      }
    } else {
      const buf = `bridge-${crypto.randomUUID()}`;
      const loaded = await this.run(["load-buffer", "-b", buf, "-"], 10_000, text);
      const drop = () => this.run(["delete-buffer", "-b", buf]);
      if (loaded.code !== 0) {
        await drop();
        return failC("tmux_failed");
      }
      const before = await this.readRef(ref);
      if (!this.same(first, before) || !steerable(before) || !before.cls.inputEmpty) {
        await drop();
        if (!this.same(first, before)) return failC("state_changed");
        if (!steerable(before)) return refuse(stateRefusal(before.cls.state));
        return failC("input_not_empty");
      }
      const pasted = await this.run(["paste-buffer", "-p", "-d", "-b", buf, "-t", ref.target]);
      if (pasted.code !== 0) {
        await drop();
        return failC("tmux_failed");
      }
    }
    await sleep(this.t.settleMs);
    const holds = (r: Read | null): r is Read => {
      if (!this.same(first, r)) return false;
      if (exitCommand) return (steerable(r) || r.cls.slashMenu === true) && r.cls.inputText === "/exit";
      return steerable(r) && !r.cls.inputEmpty;
    };
    const after = await this.readRef(ref);
    if (!holds(after)) return refuse(await this.clearAfterPaste(first, after));
    // The last read before Enter.
    const last = await this.readRef(ref);
    if (!holds(last)) return refuse(await this.clearAfterPaste(first, last));
    if (!(await this.key(ref, "Enter"))) return failC("tmux_failed");
    if (exitCommand) return { ok: true, outcome: "sent" };
    const done = await this.until(ref, (r) => !!r && (r.cls.queued === true || (steerable(r) && r.cls.inputEmpty)), this.t.effectMs);
    // The Queued line can be drawn a moment after the box empties: one more look.
    const settled = done && !done.cls.queued && steerable(done) && done.cls.inputEmpty ? ((await sleep(this.t.stepMs * 2), await this.readRef(ref)) ?? done) : done;
    if (settled && settled.cls.queued) return { ok: true, outcome: "queued" };
    if (done && steerable(done) && done.cls.inputEmpty) return { ok: true, outcome: "sent" };
    // Enter was sent, but the box had not emptied yet when looked at last.
    return { ok: true, outcome: "sent", confirmed: false };
  }

  /**
   * The paste did not land as expected: never leave the agent's text in the
   * person's box. Ctrl-U clears the input line (with a permission dialog
   * open it leaves the dialog intact, SPIKE-2.3 B8); it is sent whenever the
   * pane is still the same pane, and the reply says whether it was.
   */
  private async clearAfterPaste(first: Read, r: Read | null): Promise<OpResult> {
    if (!this.same(first, r)) return fail("state_changed", { pasted_removed: false });
    const ok = await this.key(first.ref, "C-u");
    return fail("state_changed", { pasted_removed: ok });
  }

  // ------------------------------------------------------------ 14.3 prompt

  private async prompt(ref0: Ref, req: Record<string, unknown>): Promise<OpResult> {
    const c = await this.check1(ref0, req);
    if ("ok" in c) return c;
    const ref = c.ref;
    // Everything that can be checked is checked before anything is cleared.
    const tx = checkText(req.text);
    if (!tx.ok) return fail(tx.code, { message: tx.detail });
    if (!steerable(c)) return stateRefusal(c.cls.state);
    if (c.cls.inputEmpty) return this.sendText(c, tx.text);
    if (req.clear !== true) return fail("input_not_empty");
    const fresh = await this.readRef(ref);
    if (!this.same(c, fresh)) return fail("state_changed");
    if (!steerable(fresh)) return stateRefusal(fresh.cls.state);
    if (fresh.cls.inputEmpty) return this.sendText(fresh, tx.text);
    if (!(await this.key(ref, "C-u"))) return fail("tmux_failed");
    // From here the person's draft is gone: every refusal says so (cleared: true).
    const after = await this.until(ref, (x) => !!x && steerable(x) && x.cls.inputEmpty, 1000);
    if (!this.same(c, after)) return fail("state_changed", { cleared: true });
    if (!steerable(after)) {
      const r = stateRefusal(after.cls.state);
      return r.ok ? r : { ok: false, error: { ...r.error, cleared: true } };
    }
    if (!after.cls.inputEmpty) return fail("input_not_empty", { cleared: true });
    return this.sendText(after, tx.text, false, true);
  }

  // ------------------------------------------------------------ 14.4 interrupt

  private async interrupt(ref0: Ref, req: Record<string, unknown>): Promise<OpResult> {
    const c = await this.check1(ref0, req);
    if ("ok" in c) return c;
    const ref = c.ref;
    if (c.cls.state === "idle") return fail("not_working");
    if (c.cls.state !== "working") return stateRefusal(c.cls.state);
    const since = Date.now() - (this.lastEsc.get(ref.target) ?? 0);
    if (since < this.t.escGapMs) return fail("too_soon", { retry_ms: this.t.escGapMs - since });
    const fresh = await this.readRef(ref);
    if (!this.same(c, fresh)) return fail("state_changed");
    if (fresh.cls.state === "idle") return fail("not_working");
    if (fresh.cls.state !== "working") return stateRefusal(fresh.cls.state);
    if (!(await this.key(ref, "Escape"))) return fail("tmux_failed");
    const after = await this.until(ref, (r) => !r || r.cls.state !== "working");
    return { ok: true, outcome: after && after.cls.state !== "working" ? "interrupted" : "no_effect" };
  }

  // ------------------------------------------------------------ 14.6 mode

  private async mode(ref0: Ref, req: Record<string, unknown>): Promise<OpResult> {
    const c = await this.check1(ref0, req);
    if ("ok" in c) return c;
    const ref = c.ref;
    const target = req.mode;
    if (typeof target !== "string" || !(this.steerCfg.modes as string[]).includes(target)) return fail("bad_mode");
    if (!steerable(c)) return stateRefusal(c.cls.state);
    const cur = c.cls.mode;
    if (cur === null) return fail("unknown_state", { message: "the pane does not show the mode" });
    if (!RING.includes(cur)) return fail("mode_fixed", { mode: cur });
    let now: PaneMode | null = cur;
    for (let press = 0; press < 3 && now !== target; press++) {
      const fresh = await this.readRef(ref);
      if (!this.same(c, fresh) || !steerable(fresh) || fresh.cls.mode === null || !RING.includes(fresh.cls.mode)) break;
      now = fresh.cls.mode;
      if (now === target) break;
      if (!(await this.key(ref, "BTab"))) return fail("tmux_failed");
      const was: PaneMode = now;
      const after = await this.until(ref, (r) => !!r && r.cls.mode !== null && r.cls.mode !== was);
      if (!after || after.cls.mode === null || after.cls.mode === was) {
        now = after?.cls.mode ?? null;
        break;
      }
      now = after.cls.mode;
    }
    const final = await this.readRef(ref);
    const got = final?.cls.mode ?? now;
    if (got === target) return { ok: true, mode: got };
    return fail("mode_not_set", { mode: got });
  }

  // ------------------------------------------------------------ 14.5 end

  private async end(ref0: Ref, req: Record<string, unknown>): Promise<OpResult> {
    const c = await this.check1(ref0, req);
    if ("ok" in c) return c;
    const ref = c.ref;
    const force = req.force === true;
    const sess = this.sessOf(c);
    const launched = await this.ours(sess);
    const s = c.cls.state;
    if (s === "idle") {
      if (!c.cls.inputEmpty) return fail("input_not_empty");
      return this.exitFlow(c, force, launched !== null);
    }
    if (s === "working") {
      // Nothing to list without opening the exit dialog: stops is omitted (not []).
      if (!force) return fail("work_running");
      const since = Date.now() - (this.lastEsc.get(ref.target) ?? 0);
      if (since < this.t.escGapMs) await sleep(this.t.escGapMs - since);
      const fresh = await this.readRef(ref);
      if (!this.same(c, fresh)) return fail("state_changed");
      if (fresh.cls.state === "working") {
        if (!(await this.key(ref, "Escape"))) return fail("tmux_failed");
        let idle = await this.until(ref, (r) => !r || r.cls.state === "idle", this.t.endWaitMs);
        if (!idle) return { ok: true, outcome: "ended" };
        // After an early interrupt Claude Code puts the prompt back in the box (PROOF-2.4-fyre D4).
        // Only here, with force: clear it, read again, then /exit.
        if (this.same(c, idle) && idle.cls.state === "idle" && !idle.cls.inputEmpty) {
          if (!(await this.key(ref, "C-u"))) return fail("tmux_failed");
          idle = await this.until(ref, (r) => !r || (r.cls.state === "idle" && r.cls.inputEmpty), this.t.effectMs);
          if (!idle) return { ok: true, outcome: "ended" };
        }
        if (this.same(c, idle) && idle.cls.state === "idle" && idle.cls.inputEmpty) return this.exitFlow(idle, force, launched !== null);
      } else if (fresh.cls.state === "idle" && fresh.cls.inputEmpty) return this.exitFlow(fresh, force, launched !== null);
      return this.lastResort(c, launched !== null);
    }
    // A dialog or unknown: only our own session, only with force, and only by kill.
    if (force && launched !== null) {
      if (await this.killOurs(sess)) return { ok: true, outcome: "ended", how: "killed" };
      return fail("tmux_failed");
    }
    return stateRefusal(s);
  }

  private async exitFlow(r: Read, force: boolean, launched: boolean): Promise<OpResult> {
    const ref = r.ref;
    const sent = await this.sendText(r, "/exit", true);
    if (!sent.ok) return sent;
    const end = Date.now() + this.t.endWaitMs;
    while (Date.now() < end) {
      await sleep(this.t.stepMs);
      const x = await this.readRef(ref);
      if (!x || !this.same(r, x)) {
        if (!(await this.sessionExists(this.sessOf(r)))) return { ok: true, outcome: "ended" };
        continue;
      }
      // No input box: Claude Code may have left a shell behind (the session stays).
      if (x.cls.state === "unknown" && (await this.backAtShell(r))) return { ok: true, outcome: "ended", how: "exited_to_shell" };
      if (x.cls.state === "exit_dialog") {
        const stops = x.cls.stops ?? [];
        const fresh = await this.readRef(ref);
        if (!this.same(r, fresh) || fresh.cls.state !== "exit_dialog") break;
        if (!force) {
          const since = Date.now() - (this.lastEsc.get(ref.target) ?? 0);
          if (since < this.t.escGapMs) await sleep(this.t.escGapMs - since);
          const again = await this.readRef(ref);
          if (this.same(r, again) && again.cls.state === "exit_dialog") await this.key(ref, "Escape");
          return fail("work_running", { stops });
        }
        // force: Enter only with ❯ on "1. Exit and stop tasks".
        if (fresh.cls.pointer !== "yes") break;
        if (!(await this.key(ref, "Enter"))) return fail("tmux_failed");
        const gone = await this.until(ref, (y) => !y || !this.same(r, y), this.t.endWaitMs);
        if (!gone || !this.same(r, gone)) {
          if (!(await this.sessionExists(this.sessOf(r)))) return { ok: true, outcome: "ended" };
        }
        break;
      }
    }
    return this.lastResort(r, launched);
  }

  /** After the waiting: kill only what the agent launched; never a session started by hand. */
  private async lastResort(r: Read, launched: boolean): Promise<OpResult> {
    if (!(await this.sessionExists(this.sessOf(r)))) return { ok: true, outcome: "ended" };
    if (await this.backAtShell(r)) return { ok: true, outcome: "ended", how: "exited_to_shell" };
    if (launched && (await this.killOurs(this.sessOf(r)))) return { ok: true, outcome: "ended", how: "killed" };
    return fail("still_running");
  }

  /**
   * Claude Code has gone from this pane and the pane is still there (claude
   * typed in a shell, then /exit: PROOF-2.4-fyre R12). The same pane only.
   * psmux: its own process is a shell with no Claude Code child. tmux: alive,
   * a shell in the foreground, and no Claude Code process on its tty.
   */
  private async backAtShell(r: Read): Promise<boolean> {
    if (this.psmux) {
      const fmt = ["#{session_name}", "#{pane_id}", "#{session_id}", "#{pid}", "#{pane_pid}"].join(SEP);
      const a = await this.run(["display-message", "-p", "-t", r.ref.target, fmt]);
      if (a.code !== 0) return false;
      const f = a.stdout.replace(/\r?\n$/, "").split(SEP);
      if (f.length !== 5 || f[0] !== r.name || f[1] !== r.pane || f[2] !== r.session || f[3] !== r.pid || !/^\d{1,10}$/.test(f[4])) return false;
      return shellWithoutClaude(await this.paneProcs(Number(f[4])), Number(f[4]), claudeNameOf(this.launchCfg.claude));
    }
    const x = await this.readRef(r.ref);
    if (!this.same(r, x) || !x.tty || !SHELLS.includes(commandName(x.command))) return false;
    let procs: RawProc[];
    try {
      procs = await this.procs();
    } catch {
      return false;
    }
    return !procs.some((p) => p.tty === x.tty);
  }

  // ------------------------------------------------------------ 14.7 dirs

  private dirs(req: Record<string, unknown>): OpResult {
    const p = req.path;
    // Absolute; on Windows a drive path (UNC and device paths refused, section 21.6).
    if (!folderAllowed(p)) return fail("bad_cwd");
    const real = realpathOr(p);
    if (!real) return fail("bad_cwd");
    try {
      if (!fs.statSync(real).isDirectory()) return fail("bad_cwd");
    } catch {
      return fail("bad_cwd");
    }
    if (!this.insideRoots(real)) return fail("outside_roots");
    // Dot-folders are listed only when the path itself is (or is inside) a dot-folder's last component.
    const showDot = path.basename(real).startsWith(".");
    let names: string[];
    try {
      names = fs
        .readdirSync(real, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !/[\x00-\x1f\x7f]/.test(d.name) && (showDot || !d.name.startsWith(".")))
        .map((d) => d.name)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    } catch {
      return fail("bad_cwd");
    }
    return { ok: true, path: real, dirs: names.slice(0, 500), truncated: names.length > 500 };
  }

  private insideRoots(real: string): boolean {
    if (!folderAllowed(real)) return false;
    return this.launchCfg.roots.some((root) => {
      const r = realpathOr(root);
      return r !== null && withinRoot(r, real);
    });
  }

  // ------------------------------------------------------------ 14.2 launch

  private async alive(): Promise<number> {
    const r = await this.run(["list-sessions", "-F", "#{session_id}" + SEP + "#{@bridge-launch}"]);
    if (r.code !== 0) return 0;
    // Counted from the format (which may inherit a global value): over-counting only refuses more.
    return r.stdout.split(/\r?\n/).filter((l) => l.split(SEP)[1]?.trim()).length;
  }

  private async launch(req: Record<string, unknown>): Promise<OpResult> {
    if (this.stopped) return fail("not_allowed");
    const launch = req.launch;
    if (typeof launch !== "string" || !UUID_RE.test(launch)) return fail("bad_request", { message: "launch must be a lower-case uuid" });
    if (this.watches.has(launch)) return fail("bad_request", { message: "launch id in use" });
    const m = await this.detect();
    if (!m || !m.supported) return fail("tmux_too_old");
    if (m.flavour === "psmux") {
      const off = await this.launchOffReason();
      if (off) return fail("not_allowed", { message: off });
    }
    const cwd = req.cwd;
    if (!folderAllowed(cwd)) return fail("bad_cwd");
    const real = realpathOr(cwd);
    if (!real) return fail("bad_cwd");
    try {
      if (!fs.statSync(real).isDirectory()) return fail("bad_cwd");
    } catch {
      return fail("bad_cwd");
    }
    if (!this.insideRoots(real)) return fail("outside_roots");
    const mode = req.mode;
    if (typeof mode !== "string" || !(this.launchCfg.modes as string[]).includes(mode) || !CLI_MODE[mode]) return fail("bad_mode");
    const label = req.label ?? "";
    if (typeof label !== "string" || (label !== "" && !LABEL_RE.test(label))) return fail("bad_label");
    let prompt: string | null = null;
    if (req.prompt !== undefined && req.prompt !== null) {
      const tx = checkText(req.prompt);
      if (!tx.ok) return fail(tx.code, { message: tx.detail });
      prompt = tx.text;
    }
    if ((await this.alive()) >= this.launchCfg.max) return fail("too_many");
    const claude = findExecutable(this.launchCfg.claude);
    if (!claude || claude.endsWith(";") || /[\x00-\x1f]/.test(claude)) return fail("claude_not_found");
    const name = `bridge-${launch.slice(0, 8)}`;
    if (await this.sessionExists(`=${name}`)) return fail("tmux_failed", { message: "a tmux session with that name exists" });
    const sessionId = crypto.randomUUID();
    const env = ["-e", `BRIDGE_LAUNCH=${launch}`];
    if (label) env.push("-e", `BRIDGE_LABEL=${label}`);
    if (m.flavour === "psmux") return this.launchPsmux({ launch, name, real, mode, prompt, sessionId, env });
    // No -c: tmux expands formats in -c (a folder named "#(cmd)" would run cmd). A detached
    // new-session starts in the working directory of the tmux command itself, with no expansion,
    // so the folder is given as that process's cwd (tested on tmux 3.2a, 3.4, 3.5a and 3.6).
    const argv = ["new-session", "-d", "-s", name, "-x", "200", "-y", "50", ...env];
    // More than one command argument: tmux execs them directly (execvp), no shell.
    argv.push("-P", "-F", "#{session_id}" + SEP + "#{pane_id}", claude, "--permission-mode", CLI_MODE[mode], "--session-id", sessionId);
    const made = await this.run(argv, 10_000, undefined, real);
    if (made.code !== 0) return fail("tmux_failed");
    const [sid, pane] = made.stdout.trim().split(SEP);
    if (!SESSION_RE.test(sid ?? "") || !PANE_RE.test(pane ?? "")) return fail("tmux_failed");
    const marked = await this.run(["set-option", "-t", sid, "@bridge-launch", launch]);
    // The process must be running in the folder asked for. Right after the fork the child may
    // not have changed directory yet, so this is re-read for up to 2 s before giving up.
    const inFolder = marked.code === 0 && (await this.startedIn(pane, real));
    if (!inFolder) {
      // Created by this call a moment ago, so it is ours even without the mark.
      await this.run(["kill-session", "-t", sid]);
      return fail(marked.code !== 0 ? "tmux_failed" : "bad_cwd", { message: marked.code !== 0 ? "could not mark the session" : "Claude Code did not start in that folder" });
    }
    return this.startWatch(launch, this.ref(pane, null), { id: sid, name, pid: "" }, real, prompt, { ok: true, session_id: sessionId, tmux: name, pane });
  }

  private startWatch(launch: string, ref: Ref, sess: SessRef, real: string, prompt: string | null, reply: OpResult): OpResult {
    const w: Watch = { launch, ref, sess, cwd: real, prompt, cancelled: false, awaitingTrust: false, decision: null, done: Promise.resolve() };
    this.watches.set(launch, w);
    this.busy.add(ref.target);
    w.done = this.watch(w).finally(() => {
      this.busy.delete(ref.target);
      this.watches.delete(launch);
    });
    return reply;
  }

  /**
   * Rule 4. psmux joins the program's arguments into one line and parses it
   * again (a pwsh may run it): only the fixed program (launch.claude, a
   * token) and token arguments are passed, and every argument of the call is
   * checked to be a token. The folder is the command's working directory,
   * never an argument. Afterwards: start line, executable and folder are
   * checked; otherwise the session (ours, a moment old) is killed: tmux_failed.
   */
  private async launchPsmux(o: { launch: string; name: string; real: string; mode: string; prompt: string | null; sessionId: string; env: string[] }): Promise<OpResult> {
    const program = [this.launchCfg.claude, "--permission-mode", CLI_MODE[o.mode], "--session-id", o.sessionId];
    const argv = ["new-session", "-d", "-s", o.name, "-x", "200", "-y", "50", ...o.env, ...program];
    if (!argv.every(isToken)) return fail("not_allowed", { message: "an argument would not pass psmux unchanged" });
    const made = await this.run(argv, 10_000, undefined, o.real);
    if (made.code !== 0) return fail("tmux_failed");
    const st = sessionTarget(o.name);
    const ids = await this.run(["display-message", "-p", "-t", st + ":", ["#{session_name}", "#{session_id}", "#{pane_id}", "#{pid}"].join(SEP)]);
    const f = ids.stdout.replace(/\r?\n$/, "").split(SEP);
    const killNow = async (code: string, message: string) => {
      // Created by this call a moment ago, so it is ours even without the mark.
      await this.run(["kill-session", "-t", st]);
      return fail(code, { message });
    };
    if (ids.code !== 0 || f.length !== 4 || f[0] !== o.name || !SESSION_RE.test(f[1]) || !PANE_RE.test(f[2]) || !/^\d{1,10}$/.test(f[3])) return killNow("tmux_failed", "psmux did not report the new session");
    const [, sid, pane, pid] = f;
    const ref = this.ref(pane, o.name, pid);
    const marked = await this.run(["set-option", "-t", st + ":", "@bridge-launch", o.launch]);
    if (marked.code !== 0) return killNow("tmux_failed", "could not mark the session");
    const v = await this.verifyStart(ref, program, o.real);
    if ("error" in v) return killNow("tmux_failed", v.error);
    const reply: OpResult = { ok: true, session_id: o.sessionId, tmux: o.name, pane, ...(v.folder === "unverified" ? { folder: "unverified" } : {}) };
    return this.startWatch(o.launch, ref, { id: sid, name: o.name, pid }, o.real, o.prompt, reply);
  }

  /**
   * After a psmux start: #{pane_start_command} is exactly the line expected
   * (psmux wraps it in double quotes); the pane's root process (#{pane_pid})
   * is the Claude executable (process table; re-read for up to 2 s while it
   * starts); #{pane_start_path}, when psmux fills it, is the folder. When it
   * is empty the folder is "unverified" (the trust dialog, if any, and the
   * hub's first hook event check it). #{pane_current_command} and
   * #{pane_current_path} are never used: they follow a child (PROOF-2.4-fyre).
   */
  private async verifyStart(ref: Ref, program: string[], real: string): Promise<{ error: string } | { folder: "verified" | "unverified" }> {
    const fmt = ["#{session_name}", "#{pane_id}", "#{pid}", "#{pane_start_command}", "#{pane_pid}", "#{pane_start_path}"].join(SEP);
    const end = Date.now() + 2000;
    const name = claudeNameOf(this.launchCfg.claude);
    let why = "psmux did not answer for the new pane";
    for (;;) {
      const r = await this.run(["display-message", "-p", "-t", ref.target, fmt]);
      const f = r.stdout.replace(/\r?\n$/, "").split(SEP);
      if (r.code === 0 && f.length >= 6 && f[0] === ref.name && f[1] === ref.pane && f[2] === ref.serverPid) {
        if (!startLineMatches(f[3], program)) return { error: "the start line is not the one the agent passed" };
        const start = f.slice(5).join(SEP);
        if (start !== "" && !sameFolder(start, real) && !sameFolder(realpathOr(start) ?? start, real)) return { error: "Claude Code did not start in that folder" };
        if (!/^\d{1,10}$/.test(f[4])) why = "psmux gave no process for the pane";
        else {
          // Started directly: the root process itself must be Claude Code (a shell around it is not what was asked).
          const held = claudeInPane(await this.paneProcs(Number(f[4])), Number(f[4]), name);
          if (held.ok && held.how === "root") return { folder: start === "" ? "unverified" : "verified" };
          why = held.ok ? "the pane runs a shell, not Claude Code itself" : held.why;
        }
      }
      if (Date.now() > end) return { error: why };
      await sleep(100);
    }
  }

  /** #{pane_current_path} names `real` (compared as real paths; tmux prints control characters as "_"). */
  private async startedIn(pane: string, real: string): Promise<boolean> {
    const shown = real.replace(/[\x00-\x1f\x7f]/g, "_");
    const end = Date.now() + 2000;
    for (;;) {
      const r = await this.run(["display-message", "-p", "-t", pane, "#{pane_id}" + SEP + "#{pane_current_path}"]);
      if (r.code === 0 && r.stdout.startsWith(pane + SEP) && r.stdout.endsWith("\n")) {
        const p = r.stdout.slice(pane.length + SEP.length, -1);
        if (p === shown || realpathOr(p) === real) return true;
      }
      if (Date.now() > end) return false;
      await sleep(50);
    }
  }

  private trust(req: Record<string, unknown>): OpResult {
    const launch = req.launch;
    if (typeof launch !== "string" || !UUID_RE.test(launch) || typeof req.trust !== "boolean") return fail("bad_request");
    const w = this.watches.get(launch);
    if (!w) return fail("not_found");
    if (!w.awaitingTrust) return fail("not_waiting");
    w.decision = req.trust;
    return { ok: true };
  }

  private async giveUp(w: Watch, state: "declined" | "failed", code?: string): Promise<void> {
    await this.killOurs(w.sess);
    this.emit({ launch: w.launch, state, ...(code ? { code } : {}) });
  }

  /** The watched session's facts once known (tmux: the server pid from the first read). */
  private pinSess(w: Watch, r: Read): void {
    if (w.sess.pid === "") w.sess = { ...w.sess, pid: r.pid };
  }

  /** The launch watcher: polls the pane, asks about trust, sends the first prompt. */
  private async watch(w: Watch): Promise<void> {
    let deadline = Date.now() + this.t.launchMs;
    let asked = false;
    for (;;) {
      if (w.cancelled) return this.giveUp(w, "failed", "agent_stopped");
      if (Date.now() > deadline) return this.giveUp(w, "failed", "timeout");
      const r = await this.readRef(w.ref);
      if (!r || r.session !== w.sess.id) {
        if (!(await this.sessionExists(w.sess))) return this.emit({ launch: w.launch, state: "failed", code: "exited" });
        await sleep(this.t.pollMs);
        continue;
      }
      this.pinSess(w, r);
      if (r.dead) return this.giveUp(w, "failed", "exited");
      const s = r.cls.state;
      if (s === "trust") {
        if (!asked) {
          asked = true;
          this.emit({ launch: w.launch, state: "needs_trust", cwd: w.cwd });
        }
        const answer = await this.waitTrust(w);
        if (answer === "cancelled") return this.giveUp(w, "failed", "agent_stopped");
        if (answer === "gone") return this.emit({ launch: w.launch, state: "failed", code: "exited" });
        if (answer === "answered_elsewhere") {
          deadline = Date.now() + this.t.launchMs;
          continue;
        }
        if (answer !== true) return this.giveUp(w, "declined");
        if (!(await this.acceptTrust(w))) return this.giveUp(w, "failed", "trust_failed");
        deadline = Date.now() + this.t.launchMs;
        continue;
      }
      if (s === "bypass") return this.giveUp(w, "failed", "bypass");
      if (s === "idle" && r.cls.inputEmpty) {
        if (w.prompt === null) return this.emit({ launch: w.launch, state: "running" });
        const sent = await this.sendText(r, w.prompt);
        const outcome = sent.ok ? String(sent.outcome) : "not_sent";
        return this.emit({ launch: w.launch, state: "running", prompt: outcome });
      }
      await sleep(this.t.pollMs);
    }
  }

  /** true / false (answer), null (timed out), or what happened instead. */
  private async waitTrust(w: Watch): Promise<boolean | null | "cancelled" | "gone" | "answered_elsewhere"> {
    w.awaitingTrust = true;
    w.decision = null;
    const end = Date.now() + this.t.trustWaitMs;
    try {
      for (;;) {
        if (w.cancelled) return "cancelled";
        if (w.decision !== null) return w.decision;
        if (Date.now() > end) return null;
        await sleep(this.t.pollMs);
        const r = await this.readRef(w.ref);
        if (!r || r.session !== w.sess.id) {
          if (!(await this.sessionExists(w.sess))) return "gone";
          continue;
        }
        // Answered at the terminal: carry on watching.
        if (r.cls.state !== "trust") return "answered_elsewhere";
      }
    } finally {
      w.awaitingTrust = false;
    }
  }

  /** Down only while ❯ is on "No, exit" (at most twice); Enter only with ❯ on "Yes, I trust this folder". */
  private async acceptTrust(w: Watch): Promise<boolean> {
    let downs = 0;
    for (let step = 0; step < 4; step++) {
      const r = await this.readRef(w.ref);
      if (!r || r.session !== w.sess.id || r.cls.state !== "trust") return false;
      // The dialog must name this launch's folder before anything is pressed (missing or wrapped: refuse).
      const shown = r.cls.folder;
      if (shown === undefined || !(sameFolder(shown, w.cwd) || sameFolder(realpathOr(shown) ?? shown, w.cwd))) return false;
      if (r.cls.pointer === "yes") {
        if (!(await this.key(w.ref, "Enter"))) return false;
        const after = await this.until(w.ref, (x) => !x || x.cls.state !== "trust", this.t.effectMs * 2);
        return !!after && after.session === w.sess.id && after.cls.state !== "trust";
      }
      if (r.cls.pointer !== "no" || downs >= 2) return false;
      if (!(await this.key(w.ref, "Down"))) return false;
      downs++;
      await this.until(w.ref, (x) => !x || x.cls.state !== "trust" || x.cls.pointer !== "no", this.t.effectMs);
    }
    return false;
  }
}
