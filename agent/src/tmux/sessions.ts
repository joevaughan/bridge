// Section 14: starting and steering Claude Code sessions in tmux panes.
//
// Rules held everywhere in this file:
// - every tmux call goes through runTmux (argv only, exact targets checked);
// - every key or paste is preceded by a fresh read of the pane, and is sent
//   only when that read shows the state the step expects;
// - "unknown" refuses; any refusal before the first key changes nothing;
// - a tmux session is killed only by its id, and only when it carries the
//   session option @bridge-launch (the agent's own mark).
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defaultLaunchConfig, STEERABLE_MODES, type LaunchConfig, type SteerConfig } from "../config";
import { claudeProcs, type RawProc } from "../procs";
import type { LaunchEvent, LaunchInfo, OpResult, SessionOps } from "../provider";
import { checkText } from "../textrules";
import { classifyPane, type Classification, type PaneMode, type PaneState } from "./classify";
import { runTmux, tmuxSupported, tmuxVersion, type Tmux } from "./runner";

export const PANE_RE = /^%\d{1,9}$/;
const SESSION_RE = /^\$\d{1,9}$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const LABEL_RE = /^[a-z0-9][a-z0-9-]{0,39}(\/[a-z0-9][a-z0-9-]{0,39})?$/;
/** Shift+Tab's ring (SPIKE-2.3 E1). */
export const RING: PaneMode[] = ["default", "acceptEdits", "plan", "auto"];
/** --permission-mode takes "manual" where hooks and the hub say "default" (SPIKE-2.3 A5). */
const CLI_MODE: Record<string, string> = { default: "manual", acceptEdits: "acceptEdits", plan: "plan", auto: "auto" };
const SEP = "~|~";
const INFO = ["#{pane_id}", "#{session_id}", "#{pane_tty}", "#{pane_dead}", "#{pane_in_mode}", "#{pane_synchronized}", "#{socket_path}"].join(SEP);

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
   * can reach it). Default: the agent's own process inventory.
   */
  procs?: () => Promise<RawProc[]>;
  timing?: Partial<Timing>;
  /** Where ~/.claude/settings.json is looked for (default os.homedir()). */
  home?: string;
}

export interface Read {
  cls: Classification;
  /** The raw capture-pane -p -e text the classification was made from. */
  capture: string;
  pane: string;
  session: string;
  tty: string;
  dead: boolean;
  inMode: boolean;
  sync: boolean;
  socket: string;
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

function realpathOr(p: string): string | null {
  try {
    return fs.realpathSync(p);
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

/** Look a command up on PATH; absolute paths are checked as they are. */
export function findExecutable(bin: string): string | null {
  const ok = (p: string) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (bin.includes("/")) return path.isAbsolute(bin) && ok(bin) ? bin : null;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const p = path.join(dir, bin);
    if (ok(p)) return p;
  }
  return null;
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

interface Watch {
  launch: string;
  pane: string;
  session: string;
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
  }

  // ------------------------------------------------------------ SessionOps

  async launchInfo(): Promise<LaunchInfo | null> {
    // new-session -e needs tmux 3.2.
    if (!tmuxSupported(await tmuxVersion(this.tmux))) return null;
    const modes = [...this.launchCfg.modes];
    return { modes, default_mode: defaultModeFrom(this.home, modes), roots: [...this.launchCfg.roots] };
  }

  async canSteer(): Promise<boolean> {
    return tmuxSupported(await tmuxVersion(this.tmux));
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
          // One operation at a time per pane, across every kind (checked and taken before any await).
          if (this.busy.has(pane)) return fail("busy");
          this.busy.add(pane);
          try {
            if (op === "session.prompt") return await this.prompt(pane, req);
            if (op === "session.interrupt") return await this.interrupt(pane, req);
            if (op === "session.end") return await this.end(pane, req);
            return await this.mode(pane, req);
          } finally {
            this.busy.delete(pane);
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

  /** capture-pane -p -e and the pane's facts in ONE tmux call (one moment). null: no such pane. */
  async read(pane: string): Promise<Read | null> {
    const r = await runTmux(this.tmux, ["capture-pane", "-p", "-e", "-t", pane, ";", "display-message", "-p", "-t", pane, INFO]);
    if (r.code !== 0) return null;
    const lines = r.stdout.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    const info = lines.pop() ?? "";
    const f = info.split(SEP);
    if (f.length < 7) return null;
    const socket = f.slice(6).join(SEP);
    // display-message falls back to another pane when its target is missing: the id must match.
    if (f[0] !== pane || !SESSION_RE.test(f[1])) return null;
    const capture = lines.join("\n");
    return { cls: classifyPane(capture), capture, pane, session: f[1], tty: f[2], dead: f[3] === "1", inMode: f[4] === "1", sync: f[5] === "1", socket };
  }

  /** The same pane as before (ids are not reused while a server runs; this also catches a restarted server). */
  private same(a: Read, b: Read | null): b is Read {
    return !!b && b.session === a.session && b.tty === a.tty && !b.dead && !b.inMode && !b.sync;
  }

  private async socketPath(): Promise<string | null> {
    const r = await runTmux(this.tmux, ["display-message", "-p", "#{socket_path}"]);
    return r.code === 0 ? r.stdout.trim() : null;
  }

  private async sessionExists(session: string): Promise<boolean> {
    return (await runTmux(this.tmux, ["has-session", "-t", session])).code === 0;
  }

  /** The session's OWN @bridge-launch (not inherited from global options). */
  private async ours(session: string): Promise<string | null> {
    if (!SESSION_RE.test(session) || !(await this.sessionExists(session))) return null;
    const r = await runTmux(this.tmux, ["show-options", "-qv", "-t", session, "@bridge-launch"]);
    const v = r.stdout.trim();
    return r.code === 0 && UUID_RE.test(v) ? v : null;
  }

  private async killOurs(session: string): Promise<boolean> {
    if (!(await this.ours(session))) return false;
    return (await runTmux(this.tmux, ["kill-session", "-t", session])).code === 0;
  }

  private async key(pane: string, k: "Escape" | "Enter" | "BTab" | "Down" | "C-u"): Promise<boolean> {
    if (k === "Escape") this.lastEsc.set(pane, Date.now());
    return (await runTmux(this.tmux, ["send-keys", "-t", pane, k])).code === 0;
  }

  /** Read until `done` holds (or the time is up); returns the last read. */
  private async until(pane: string, done: (r: Read | null) => boolean, ms = this.t.effectMs): Promise<Read | null> {
    const end = Date.now() + ms;
    let r = await this.read(pane);
    while (!done(r) && Date.now() < end) {
      await sleep(this.t.stepMs);
      r = await this.read(pane);
    }
    return r;
  }

  // ------------------------------------------------------------ check 1

  /** 14.3 check 1: socket, pane, a claude process in it (and a pane tmux will deliver keys to as they are). */
  private async check1(pane: string, req: Record<string, unknown>): Promise<Read | OpResult> {
    const socket = req.socket;
    if (typeof socket !== "string" || socket.length > 4096 || !path.isAbsolute(socket) || socket.includes("\0")) return fail("bad_request", { message: "socket must be an absolute path" });
    const r = await this.read(pane);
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

  // ------------------------------------------------------------ text

  /**
   * 14.3's send: load the text into a uniquely named buffer (stdin, never
   * argv), re-read, paste (bracketed, buffer deleted), wait, re-read, Enter
   * as its own call, re-read. `accept` decides which states the pane may be
   * in before the paste; after it, idle and working are interchangeable
   * (a turn may end meanwhile) but nothing else is.
   */
  private async sendText(first: Read, text: string, exitCommand = false, cleared = false): Promise<OpResult> {
    const pane = first.pane;
    // After a --clear, every refusal says the box was cleared, so the screen can tell the person.
    const failC = (code: string, extra: Record<string, unknown> = {}): OpResult => fail(code, cleared ? { ...extra, cleared: true } : extra);
    const refuse = (r: OpResult): OpResult => (cleared && !r.ok ? { ok: false, error: { ...r.error, cleared: true } } : r);
    const buf = `bridge-${crypto.randomUUID()}`;
    const loaded = await runTmux(this.tmux, ["load-buffer", "-b", buf, "-"], 10_000, text);
    const drop = () => runTmux(this.tmux, ["delete-buffer", "-b", buf]);
    if (loaded.code !== 0) {
      await drop();
      return failC("tmux_failed");
    }
    const before = await this.read(pane);
    if (!this.same(first, before) || !steerable(before) || !before.cls.inputEmpty) {
      await drop();
      if (!this.same(first, before)) return failC("state_changed");
      if (!steerable(before)) return refuse(stateRefusal(before.cls.state));
      return failC("input_not_empty");
    }
    const pasted = await runTmux(this.tmux, ["paste-buffer", "-p", "-d", "-b", buf, "-t", pane]);
    if (pasted.code !== 0) {
      await drop();
      return failC("tmux_failed");
    }
    await sleep(this.t.settleMs);
    const holds = (r: Read | null): r is Read => {
      if (!this.same(first, r)) return false;
      if (exitCommand) return (steerable(r) || r.cls.slashMenu === true) && r.cls.inputText === "/exit";
      return steerable(r) && !r.cls.inputEmpty;
    };
    const after = await this.read(pane);
    if (!holds(after)) return refuse(await this.clearAfterPaste(first, after));
    // The last read before Enter.
    const last = await this.read(pane);
    if (!holds(last)) return refuse(await this.clearAfterPaste(first, last));
    if (!(await this.key(pane, "Enter"))) return failC("tmux_failed");
    if (exitCommand) return { ok: true, outcome: "sent" };
    const done = await this.until(pane, (r) => !!r && (r.cls.queued === true || (steerable(r) && r.cls.inputEmpty)), this.t.effectMs);
    // The Queued line can be drawn a moment after the box empties: one more look.
    const settled = done && !done.cls.queued && steerable(done) && done.cls.inputEmpty ? ((await sleep(this.t.stepMs * 2), await this.read(pane)) ?? done) : done;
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
    const ok = await this.key(first.pane, "C-u");
    return fail("state_changed", { pasted_removed: ok });
  }

  // ------------------------------------------------------------ 14.3 prompt

  private async prompt(pane: string, req: Record<string, unknown>): Promise<OpResult> {
    const c = await this.check1(pane, req);
    if ("ok" in c) return c;
    // Everything that can be checked is checked before anything is cleared.
    const tx = checkText(req.text);
    if (!tx.ok) return fail(tx.code, { message: tx.detail });
    if (!steerable(c)) return stateRefusal(c.cls.state);
    if (c.cls.inputEmpty) return this.sendText(c, tx.text);
    if (req.clear !== true) return fail("input_not_empty");
    const fresh = await this.read(pane);
    if (!this.same(c, fresh)) return fail("state_changed");
    if (!steerable(fresh)) return stateRefusal(fresh.cls.state);
    if (fresh.cls.inputEmpty) return this.sendText(fresh, tx.text);
    if (!(await this.key(pane, "C-u"))) return fail("tmux_failed");
    // From here the person's draft is gone: every refusal says so (cleared: true).
    const after = await this.until(pane, (x) => !!x && steerable(x) && x.cls.inputEmpty, 1000);
    if (!this.same(c, after)) return fail("state_changed", { cleared: true });
    if (!steerable(after)) {
      const r = stateRefusal(after.cls.state);
      return r.ok ? r : { ok: false, error: { ...r.error, cleared: true } };
    }
    if (!after.cls.inputEmpty) return fail("input_not_empty", { cleared: true });
    return this.sendText(after, tx.text, false, true);
  }

  // ------------------------------------------------------------ 14.4 interrupt

  private async interrupt(pane: string, req: Record<string, unknown>): Promise<OpResult> {
    const c = await this.check1(pane, req);
    if ("ok" in c) return c;
    if (c.cls.state === "idle") return fail("not_working");
    if (c.cls.state !== "working") return stateRefusal(c.cls.state);
    const since = Date.now() - (this.lastEsc.get(pane) ?? 0);
    if (since < this.t.escGapMs) return fail("too_soon", { retry_ms: this.t.escGapMs - since });
    const fresh = await this.read(pane);
    if (!this.same(c, fresh)) return fail("state_changed");
    if (fresh.cls.state === "idle") return fail("not_working");
    if (fresh.cls.state !== "working") return stateRefusal(fresh.cls.state);
    if (!(await this.key(pane, "Escape"))) return fail("tmux_failed");
    const after = await this.until(pane, (r) => !r || r.cls.state !== "working");
    return { ok: true, outcome: after && after.cls.state !== "working" ? "interrupted" : "no_effect" };
  }

  // ------------------------------------------------------------ 14.6 mode

  private async mode(pane: string, req: Record<string, unknown>): Promise<OpResult> {
    const c = await this.check1(pane, req);
    if ("ok" in c) return c;
    const target = req.mode;
    if (typeof target !== "string" || !(this.steerCfg.modes as string[]).includes(target)) return fail("bad_mode");
    if (!steerable(c)) return stateRefusal(c.cls.state);
    const cur = c.cls.mode;
    if (cur === null) return fail("unknown_state", { message: "the pane does not show the mode" });
    if (!RING.includes(cur)) return fail("mode_fixed", { mode: cur });
    let now: PaneMode | null = cur;
    for (let press = 0; press < 3 && now !== target; press++) {
      const fresh = await this.read(pane);
      if (!this.same(c, fresh) || !steerable(fresh) || fresh.cls.mode === null || !RING.includes(fresh.cls.mode)) break;
      now = fresh.cls.mode;
      if (now === target) break;
      if (!(await this.key(pane, "BTab"))) return fail("tmux_failed");
      const was: PaneMode = now;
      const after = await this.until(pane, (r) => !!r && r.cls.mode !== null && r.cls.mode !== was);
      if (!after || after.cls.mode === null || after.cls.mode === was) {
        now = after?.cls.mode ?? null;
        break;
      }
      now = after.cls.mode;
    }
    const final = await this.read(pane);
    const got = final?.cls.mode ?? now;
    if (got === target) return { ok: true, mode: got };
    return fail("mode_not_set", { mode: got });
  }

  // ------------------------------------------------------------ 14.5 end

  private async end(pane: string, req: Record<string, unknown>): Promise<OpResult> {
    const c = await this.check1(pane, req);
    if ("ok" in c) return c;
    const force = req.force === true;
    const launched = await this.ours(c.session);
    const s = c.cls.state;
    if (s === "idle") {
      if (!c.cls.inputEmpty) return fail("input_not_empty");
      return this.exitFlow(c, force, launched !== null);
    }
    if (s === "working") {
      // Nothing to list without opening the exit dialog: stops is omitted (not []).
      if (!force) return fail("work_running");
      const since = Date.now() - (this.lastEsc.get(pane) ?? 0);
      if (since < this.t.escGapMs) await sleep(this.t.escGapMs - since);
      const fresh = await this.read(pane);
      if (!this.same(c, fresh)) return fail("state_changed");
      if (fresh.cls.state === "working") {
        if (!(await this.key(pane, "Escape"))) return fail("tmux_failed");
        const idle = await this.until(pane, (r) => !r || (r.cls.state === "idle" && r.cls.inputEmpty), this.t.endWaitMs);
        if (!idle) return { ok: true, outcome: "ended" };
        if (this.same(c, idle) && idle.cls.state === "idle" && idle.cls.inputEmpty) return this.exitFlow(idle, force, launched !== null);
      } else if (fresh.cls.state === "idle" && fresh.cls.inputEmpty) return this.exitFlow(fresh, force, launched !== null);
      return this.lastResort(c, launched !== null);
    }
    // A dialog or unknown: only our own session, only with force, and only by kill.
    if (force && launched !== null) {
      if (await this.killOurs(c.session)) return { ok: true, outcome: "ended", how: "killed" };
      return fail("tmux_failed");
    }
    return stateRefusal(s);
  }

  private async exitFlow(r: Read, force: boolean, launched: boolean): Promise<OpResult> {
    const pane = r.pane;
    const sent = await this.sendText(r, "/exit", true);
    if (!sent.ok) return sent;
    const end = Date.now() + this.t.endWaitMs;
    while (Date.now() < end) {
      await sleep(this.t.stepMs);
      const x = await this.read(pane);
      if (!x || !this.same(r, x)) {
        if (!(await this.sessionExists(r.session))) return { ok: true, outcome: "ended" };
        continue;
      }
      if (x.cls.state === "exit_dialog") {
        const stops = x.cls.stops ?? [];
        const fresh = await this.read(pane);
        if (!this.same(r, fresh) || fresh.cls.state !== "exit_dialog") break;
        if (!force) {
          const since = Date.now() - (this.lastEsc.get(pane) ?? 0);
          if (since < this.t.escGapMs) await sleep(this.t.escGapMs - since);
          const again = await this.read(pane);
          if (this.same(r, again) && again.cls.state === "exit_dialog") await this.key(pane, "Escape");
          return fail("work_running", { stops });
        }
        // force: Enter only with ❯ on "1. Exit and stop tasks".
        if (fresh.cls.pointer !== "yes") break;
        if (!(await this.key(pane, "Enter"))) return fail("tmux_failed");
        const gone = await this.until(pane, (y) => !y || !this.same(r, y), this.t.endWaitMs);
        if (!gone || !this.same(r, gone)) {
          if (!(await this.sessionExists(r.session))) return { ok: true, outcome: "ended" };
        }
        break;
      }
    }
    return this.lastResort(r, launched);
  }

  /** After the waiting: kill only what the agent launched; never a session started by hand. */
  private async lastResort(r: Read, launched: boolean): Promise<OpResult> {
    if (!(await this.sessionExists(r.session))) return { ok: true, outcome: "ended" };
    if (launched && (await this.killOurs(r.session))) return { ok: true, outcome: "ended", how: "killed" };
    return fail("still_running");
  }

  // ------------------------------------------------------------ 14.7 dirs

  private dirs(req: Record<string, unknown>): OpResult {
    const p = req.path;
    if (typeof p !== "string" || !path.isAbsolute(p) || p.includes("\0") || p.length > 4096) return fail("bad_cwd");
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
    return this.launchCfg.roots.some((root) => {
      const r = realpathOr(root);
      return r !== null && withinRoot(r, real);
    });
  }

  // ------------------------------------------------------------ 14.2 launch

  private async alive(): Promise<number> {
    const r = await runTmux(this.tmux, ["list-sessions", "-F", "#{session_id}" + SEP + "#{@bridge-launch}"]);
    if (r.code !== 0) return 0;
    // Counted from the format (which may inherit a global value): over-counting only refuses more.
    return r.stdout.split("\n").filter((l) => l.split(SEP)[1]?.trim()).length;
  }

  private async launch(req: Record<string, unknown>): Promise<OpResult> {
    if (this.stopped) return fail("not_allowed");
    const launch = req.launch;
    if (typeof launch !== "string" || !UUID_RE.test(launch)) return fail("bad_request", { message: "launch must be a lower-case uuid" });
    if (this.watches.has(launch)) return fail("bad_request", { message: "launch id in use" });
    if (!tmuxSupported(await tmuxVersion(this.tmux))) return fail("tmux_too_old");
    const cwd = req.cwd;
    if (typeof cwd !== "string" || !path.isAbsolute(cwd) || cwd.includes("\0") || cwd.length > 4096) return fail("bad_cwd");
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
    // No -c: tmux expands formats in -c (a folder named "#(cmd)" would run cmd). A detached
    // new-session starts in the working directory of the tmux command itself, with no expansion,
    // so the folder is given as that process's cwd (tested on tmux 3.2a, 3.4, 3.5a and 3.6).
    const argv = ["new-session", "-d", "-s", name, "-x", "200", "-y", "50", "-e", `BRIDGE_LAUNCH=${launch}`];
    if (label) argv.push("-e", `BRIDGE_LABEL=${label}`);
    // More than one command argument: tmux execs them directly (execvp), no shell.
    argv.push("-P", "-F", "#{session_id}" + SEP + "#{pane_id}", claude, "--permission-mode", CLI_MODE[mode], "--session-id", sessionId);
    const made = await runTmux(this.tmux, argv, 10_000, undefined, real);
    if (made.code !== 0) return fail("tmux_failed");
    const [sid, pane] = made.stdout.trim().split(SEP);
    if (!SESSION_RE.test(sid ?? "") || !PANE_RE.test(pane ?? "")) return fail("tmux_failed");
    const marked = await runTmux(this.tmux, ["set-option", "-t", sid, "@bridge-launch", launch]);
    // The process must be running in the folder asked for. Right after the fork the child may
    // not have changed directory yet, so this is re-read for up to 2 s before giving up.
    const inFolder = marked.code === 0 && (await this.startedIn(pane, real));
    if (!inFolder) {
      // Created by this call a moment ago, so it is ours even without the mark.
      await runTmux(this.tmux, ["kill-session", "-t", sid]);
      return fail(marked.code !== 0 ? "tmux_failed" : "bad_cwd", { message: marked.code !== 0 ? "could not mark the session" : "Claude Code did not start in that folder" });
    }
    const w: Watch = { launch, pane, session: sid, cwd: real, prompt, cancelled: false, awaitingTrust: false, decision: null, done: Promise.resolve() };
    this.watches.set(launch, w);
    this.busy.add(pane);
    w.done = this.watch(w).finally(() => {
      this.busy.delete(pane);
      this.watches.delete(launch);
    });
    return { ok: true, session_id: sessionId, tmux: name, pane };
  }

  /** #{pane_current_path} names `real` (compared as real paths; tmux prints control characters as "_"). */
  private async startedIn(pane: string, real: string): Promise<boolean> {
    const shown = real.replace(/[\x00-\x1f\x7f]/g, "_");
    const end = Date.now() + 2000;
    for (;;) {
      const r = await runTmux(this.tmux, ["display-message", "-p", "-t", pane, "#{pane_id}" + SEP + "#{pane_current_path}"]);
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
    await this.killOurs(w.session);
    this.emit({ launch: w.launch, state, ...(code ? { code } : {}) });
  }

  /** The launch watcher: polls the pane, asks about trust, sends the first prompt. */
  private async watch(w: Watch): Promise<void> {
    let deadline = Date.now() + this.t.launchMs;
    let asked = false;
    for (;;) {
      if (w.cancelled) return this.giveUp(w, "failed", "agent_stopped");
      if (Date.now() > deadline) return this.giveUp(w, "failed", "timeout");
      const r = await this.read(w.pane);
      if (!r || r.session !== w.session) {
        if (!(await this.sessionExists(w.session))) return this.emit({ launch: w.launch, state: "failed", code: "exited" });
        await sleep(this.t.pollMs);
        continue;
      }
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
        const r = await this.read(w.pane);
        if (!r || r.session !== w.session) {
          if (!(await this.sessionExists(w.session))) return "gone";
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
      const r = await this.read(w.pane);
      if (!r || r.session !== w.session || r.cls.state !== "trust") return false;
      if (r.cls.pointer === "yes") {
        if (!(await this.key(w.pane, "Enter"))) return false;
        const after = await this.until(w.pane, (x) => !x || x.cls.state !== "trust", this.t.effectMs * 2);
        return !!after && after.session === w.session && after.cls.state !== "trust";
      }
      if (r.cls.pointer !== "no" || downs >= 2) return false;
      if (!(await this.key(w.pane, "Down"))) return false;
      downs++;
      await this.until(w.pane, (x) => !x || x.cls.state !== "trust" || x.cls.pointer !== "no", this.t.effectMs);
    }
    return false;
  }
}
