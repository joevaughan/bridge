// Section 21: what differs when the multiplexer is psmux (a native Windows
// tmux work-alike). Pure functions only: no child processes, no tmux. Every
// psmux-specific decision in the agent hangs off the one Flavour value
// decided from `<bin> -V` (parseFlavour).
import * as path from "node:path";
import type { PaneProc } from "../procs";

export type { PaneProc };

export type Flavour = "tmux" | "psmux";

/**
 * `<bin> -V`. Real tmux prints one line "tmux 3.4"; psmux prints
 * "tmux 3.4.0" then "psmux 3.4.0 (20aa1d7 2026-10-13)" (fyre). A line that
 * begins "psmux " makes it psmux, whatever else is printed.
 */
export function parseFlavour(out: string): { flavour: Flavour; version: string | null } {
  const lines = String(out ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim());
  const p = lines.find((l) => /^psmux\s/.test(l));
  if (p !== undefined) {
    const m = /^psmux\s+(\d+\.\d+(?:\.\d+)?)/.exec(p);
    return { flavour: "psmux", version: m ? m[1] : null };
  }
  const t = lines.find((l) => /^tmux\s/.test(l));
  const m = t ? /^tmux\s+(\S+)/.exec(t) : null;
  return { flavour: "tmux", version: m ? m[1] : null };
}

export const MIN_PSMUX: [number, number, number] = [3, 4, 0];

/** psmux 3.4.0 or newer (the version measured on fyre). */
export function psmuxSupported(v: string | null): boolean {
  if (v === null) return false;
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(v);
  if (!m) return false;
  const n = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
  for (let i = 0; i < 3; i++) {
    if (n[i] > MIN_PSMUX[i]) return true;
    if (n[i] < MIN_PSMUX[i]) return false;
  }
  return true;
}

// ---------------------------------------------------------------- targets

/** Rule 1: the session names the agent will address on psmux. */
export const SESSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_/+-]{0,127}$/;

/**
 * The only targets allowed on psmux: `=S:.%N` (a pane), `=S:` and `=S` (a
 * session). A bare `%N` reaches the NEWEST session on psmux (report-multi-fyre
 * M3), and `$N` is not one of the forms rule 1 allows.
 */
export const PSMUX_TARGET = /^=[A-Za-z0-9][A-Za-z0-9_/+-]{0,127}(?::|:\.%\d{1,9})?$/;

export function paneTarget(session: string, pane: string): string {
  if (!SESSION_NAME_RE.test(session) || !/^%\d{1,9}$/.test(pane)) throw new Error("bad psmux pane");
  return `=${session}:.${pane}`;
}

export function sessionTarget(session: string): string {
  if (!SESSION_NAME_RE.test(session)) throw new Error("bad psmux session");
  return `=${session}`;
}

/** The namespace the agent's own commands use: the value of `-L`, else "default". */
export function namespaceOf(args: readonly string[]): string {
  const i = args.lastIndexOf("-L");
  return i >= 0 && typeof args[i + 1] === "string" && args[i + 1] !== "" ? args[i + 1] : "default";
}

/**
 * The hook's `socket` on psmux: the path part of TMUX in the pane,
 * `/tmp/psmux-<server pid>/<namespace>` (a made-up path; it names nothing on
 * disk). null when it is not that shape. NOT YET RUN against a real psmux
 * pane by the agent; the shape is from SPIKE-fyre-psmux 1.5 and
 * report-multi-fyre M2.
 */
export function parsePsmuxSocket(s: unknown): { pid: number; ns: string } | null {
  if (typeof s !== "string" || s.length > 300) return null;
  const m = /^\/tmp\/psmux-(\d{1,10})\/([A-Za-z0-9._-]{1,128})$/.exec(s);
  if (!m) return null;
  const pid = Number(m[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? { pid, ns: m[2] } : null;
}

// ---------------------------------------------------------------- starting

/** Rule 4: the only characters an argument may carry on psmux (it joins and re-parses them). */
export const TOKEN_RE = /^[A-Za-z0-9._:\\/=+-]+$/;

export function isToken(s: unknown): s is string {
  return typeof s === "string" && s.length <= 1024 && TOKEN_RE.test(s);
}

/**
 * What `#{pane_start_command}` must say after starting `argv`: psmux joins
 * the arguments with single spaces (SPIKE-fyre-psmux 1.1). Only token
 * arguments are ever passed, so joining is unambiguous. Real tmux 3.4 prints
 * the same line for such arguments (checked here). NOT YET RUN against psmux.
 */
export function startLineMatches(got: string, argv: readonly string[]): boolean {
  if (!argv.every(isToken)) return false;
  const line = got.replace(/\r?\n$/, "");
  const want = argv.join(" ");
  // psmux 3.4.0 wraps the line in one pair of double quotes (PROOF-2.4-fyre finding 1); nothing else is relaxed.
  return line === want || line === `"${want}"`;
}

/** The executable's name as `#{pane_current_command}` shows it: basename, no `.exe`, lower case. */
export function commandName(bin: string): string {
  const base = bin.split(/[\\/]/).pop() ?? "";
  return base.replace(/\.exe$/i, "").toLowerCase();
}


// ---------------------------------------------------------------- the pane's processes

/** Shells a person may have typed `claude` into (names as commandName gives them). */
export const SHELLS = ["pwsh", "powershell", "cmd", "bash", "nu"];

/**
 * Section 21, rule 2, as measured on fyre (PROOF-2.4-fyre finding 2): psmux's
 * #{pane_current_command} and #{pane_current_path} follow a CHILD of Claude
 * Code, so the decision rests on the process table instead. Claude Code holds
 * the pane when its root process (#{pane_pid}) is the Claude executable, or
 * when the root is a shell with exactly one direct child that is the Claude
 * executable. `claudeName` is commandName() of the resolved launch.claude.
 */
export function claudeInPane(rows: readonly PaneProc[] | null, rootPid: number, claudeName: string): { ok: true; how: "root" | "shell" } | { ok: false; why: string } {
  if (!rows) return { ok: false, why: "the process table could not be read" };
  if (claudeName === "") return { ok: false, why: "no Claude executable name" };
  const root = rows.find((r) => r.pid === rootPid);
  if (!root) return { ok: false, why: "the pane's process is gone" };
  const rootName = commandName(root.name);
  if (rootName === claudeName) return { ok: true, how: "root" };
  if (!SHELLS.includes(rootName)) return { ok: false, why: `the pane runs ${rootName || "an unnamed process"}, not Claude Code` };
  const kids = rows.filter((r) => r.ppid === rootPid && r.pid !== rootPid && commandName(r.name) === claudeName);
  if (kids.length === 1) return { ok: true, how: "shell" };
  return { ok: false, why: kids.length === 0 ? `the pane's ${rootName} runs no Claude Code` : `the pane's ${rootName} runs ${kids.length} Claude Code processes` };
}

/**
 * Claude Code has left a pane that a shell holds: the pane's own process is
 * a shell and no direct child of it is Claude Code (PROOF-2.4-fyre R12:
 * claude typed at a prompt, then /exit, leaves the shell and its session).
 * false whenever the table cannot be read or the root is anything else.
 */
export function shellWithoutClaude(rows: readonly PaneProc[] | null, rootPid: number, claudeName: string): boolean {
  if (!rows || claudeName === "") return false;
  const root = rows.find((r) => r.pid === rootPid);
  if (!root || !SHELLS.includes(commandName(root.name))) return false;
  return !rows.some((r) => r.ppid === rootPid && r.pid !== rootPid && commandName(r.name) === claudeName);
}

// ---------------------------------------------------------------- paths

/** A path a Windows host accepts: a drive path (`E:\src`, `e:/src`). UNC (`\\server\share`) and device paths (`\\?\C:\`) are refused. */
export function windowsPathAllowed(p: unknown): p is string {
  return typeof p === "string" && p.length <= 4096 && !p.includes("\0") && /^[A-Za-z]:[\\/]/.test(p) && !/^[\\/]{2}/.test(p);
}

/** Absolute and acceptable for the platform: on Windows a drive path only. */
export function folderAllowed(p: unknown, platform: string = process.platform): p is string {
  if (typeof p !== "string" || p.length > 4096 || p.includes("\0")) return false;
  if (platform === "win32") return windowsPathAllowed(p);
  return path.posix.isAbsolute(p);
}

/**
 * Two folders are the same (both already real paths where they could be
 * resolved). On Windows: case ignored, `/` and `\` alike, a trailing
 * separator ignored. Elsewhere: exactly equal.
 */
export function sameFolder(a: string, b: string, platform: string = process.platform): boolean {
  if (platform !== "win32") return a === b;
  const n = (p: string) => {
    let s = p.replace(/\//g, "\\").toLowerCase();
    while (s.length > 3 && s.endsWith("\\")) s = s.slice(0, -1);
    return s;
  };
  return windowsPathAllowed(a.replace(/\//g, "\\")) && n(a) === n(b);
}

// ---------------------------------------------------------------- the paste as bytes

const OPEN = Buffer.from("\x1b[200~", "latin1");
const CLOSE = Buffer.from("\x1b[201~", "latin1");
export const PASTE_CLOSE = CLOSE;
export const MAX_KEYS_BYTES = 1000;

/**
 * Rule 3: a bracketed paste as the byte pieces for `send-keys -H`: ESC[200~,
 * the text as UTF-8 with every line end as CR, ESC[201~; each piece at most
 * `max` bytes; a piece never ends inside a character's UTF-8 bytes or inside
 * either 6-byte bracket sequence.
 */
export function pasteChunks(text: string, max = MAX_KEYS_BYTES): Buffer[] {
  if (!Number.isInteger(max) || max < 6) throw new Error("max must be at least 6");
  const units: Buffer[] = [OPEN];
  const t = text.replace(/\r\n?/g, "\n").replace(/\n/g, "\r");
  for (const ch of t) units.push(Buffer.from(ch, "utf8"));
  units.push(CLOSE);
  const out: Buffer[] = [];
  let cur: Buffer[] = [];
  let len = 0;
  for (const u of units) {
    if (len + u.length > max) {
      out.push(Buffer.concat(cur));
      cur = [];
      len = 0;
    }
    cur.push(u);
    len += u.length;
  }
  if (len) out.push(Buffer.concat(cur));
  return out;
}

/** `send-keys -H` arguments: one two-digit hex word per byte. */
export function hexWords(b: Buffer): string[] {
  return [...b].map((x) => x.toString(16).padStart(2, "0"));
}

// ---------------------------------------------------------------- doctor

/** `show-environment -g` output names NO_COLOR (set to anything): every suggestion then reads as typed text. */
export function noColorIn(showEnv: string): boolean {
  return String(showEnv ?? "")
    .split(/\r?\n/)
    .some((l) => /^NO_COLOR=/.test(l));
}
