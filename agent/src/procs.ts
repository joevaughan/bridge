// Claude Code process discovery (Linux: /proc; macOS: ps + lsof; skipped
// elsewhere, e.g. Windows) and linking processes to terminal panes by tty.
// No tmux code here: the library core imports this.
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/** The shape link() needs from a terminal list (tmux sessions or any provider's). */
export interface LinkSession {
  name: string;
  panes: { id: string; tty?: string | null }[];
}

export interface ClaudeProc {
  pid: number;
  cwd: string | null;
  tty: string | null;
  started_at: string | null; // ISO
  pane: string | null;
  tmux: string | null;
}

// ---------- Claude processes ----------

export interface RawProc {
  pid: number;
  cwd: string | null;
  tty: string | null;
  started_at: string | null;
}

/** The Claude Code CLI: its executable or process title is `claude`. */
export function isClaudeName(name: string): boolean {
  return path.basename(name.trim()) === "claude";
}

// --- Linux: /proc ---

/** Decode stat's tty_nr: pts majors 136..143 -> /dev/pts/N. */
export function ttyFromNr(nr: number): string | null {
  if (!nr) return null;
  const major = (nr >> 8) & 0xfff;
  const minor = (nr & 0xff) | ((nr >> 12) & 0xfff00);
  if (major >= 136 && major <= 143) return `/dev/pts/${(major - 136) * 256 + minor}`;
  if (major === 4 && minor < 64) return `/dev/tty${minor}`;
  return null;
}

/** Fields of /proc/<pid>/stat after the "(comm)" part, which may contain spaces and parens. */
export function parseProcStat(stat: string): { comm: string; ttyNr: number; startTicks: number } | null {
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const comm = stat.slice(open + 1, close);
  const rest = stat.slice(close + 2).split(" ");
  // rest[0] is field 3 (state); tty_nr is field 7, starttime field 22.
  const ttyNr = Number(rest[4]);
  const startTicks = Number(rest[19]);
  if (!Number.isFinite(ttyNr) || !Number.isFinite(startTicks)) return null;
  return { comm, ttyNr, startTicks };
}

export function parseBtime(procStat: string): number | null {
  const m = /^btime (\d+)$/m.exec(procStat);
  return m ? Number(m[1]) : null;
}

export function linuxClaudeProcs(procRoot = "/proc", clkTck = 100): RawProc[] {
  let btime: number | null = null;
  try {
    btime = parseBtime(fs.readFileSync(path.join(procRoot, "stat"), "utf8"));
  } catch {
    /* ignore */
  }
  const out: RawProc[] = [];
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    const dir = path.join(procRoot, e);
    let st: ReturnType<typeof parseProcStat> = null;
    let argv0 = "";
    try {
      st = parseProcStat(fs.readFileSync(path.join(dir, "stat"), "utf8"));
      argv0 = fs.readFileSync(path.join(dir, "cmdline"), "latin1").split("\0")[0] ?? "";
    } catch {
      continue; // gone, or not ours
    }
    if (!st) continue;
    if (!(st.comm === "claude" || isClaudeName(argv0))) continue;
    let cwd: string | null = null;
    let tty: string | null = null;
    try {
      cwd = fs.readlinkSync(path.join(dir, "cwd"));
    } catch {
      /* other user's process */
    }
    try {
      const fd0 = fs.readlinkSync(path.join(dir, "fd", "0"));
      if (fd0.startsWith("/dev/pts/") || /^\/dev\/tty/.test(fd0)) tty = fd0;
    } catch {
      /* ignore */
    }
    if (!tty) tty = ttyFromNr(st.ttyNr);
    const started_at = btime !== null ? new Date((btime + st.startTicks / clkTck) * 1000).toISOString() : null;
    out.push({ pid: Number(e), cwd, tty, started_at });
  }
  return out;
}

// --- macOS: ps + lsof ---

const MONTHS: Record<string, number> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

/** "Wed Dec 16 15:43:33 2026" (local time, as ps lstart prints it) -> ISO. */
export function parseLstart(s: string): string | null {
  const m = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(s.trim());
  if (!m || MONTHS[m[1]] === undefined) return null;
  return new Date(Number(m[6]), MONTHS[m[1]], Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])).toISOString();
}

export const PS_ARGS = ["-axww", "-o", "pid=", "-o", "tty=", "-o", "lstart=", "-o", "args="];

/**
 * `ps -axww -o pid= -o tty= -o lstart= -o args=` on macOS:
 *   "  4242 ttys003  Wed Dec 16 15:43:33 2026     claude --resume"
 * lstart is always five tokens. tty "??" means none.
 */
export function parseMacPs(out: string): RawProc[] {
  const res: RawProc[] = [];
  for (const line of out.split("\n")) {
    const t = line.trim().split(/\s+/);
    if (t.length < 8 || !/^\d+$/.test(t[0])) continue;
    const argv0 = t[7];
    if (!isClaudeName(argv0)) continue;
    const tty = t[1] === "??" || t[1] === "-" ? null : t[1].startsWith("/dev/") ? t[1] : `/dev/${t[1]}`;
    res.push({ pid: Number(t[0]), tty, started_at: parseLstart(t.slice(2, 7).join(" ")), cwd: null });
  }
  return res;
}

/** `lsof -a -d cwd -p 1,2 -Fn`: "p<pid>" then "fcwd" then "n<path>" per process. */
export function parseLsofCwd(out: string): Map<number, string> {
  const m = new Map<number, string>();
  let pid = -1;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid > 0 && !m.has(pid)) m.set(pid, line.slice(1));
  }
  return m;
}

function exec(bin: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: 10_000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" }, (err, stdout) => {
      // lsof exits 1 when some pid has gone; its output is still useful.
      if (err && !stdout) resolve(null);
      else resolve(String(stdout));
    });
  });
}

export async function macClaudeProcs(): Promise<RawProc[]> {
  const ps = await exec("ps", PS_ARGS);
  if (ps === null) return [];
  const procs = parseMacPs(ps);
  if (procs.length) {
    const ls = await exec("lsof", ["-a", "-d", "cwd", "-p", procs.map((p) => p.pid).join(","), "-Fn"]);
    if (ls) {
      const cwds = parseLsofCwd(ls);
      for (const p of procs) p.cwd = cwds.get(p.pid) ?? null;
    }
  }
  return procs;
}

/** Linux and macOS only; every other platform (Windows included) reports none. */
export async function claudeProcs(platform: string = process.platform): Promise<RawProc[]> {
  if (platform === "linux") return linuxClaudeProcs();
  if (platform === "darwin") return macClaudeProcs();
  return [];
}

/** A pane whose tty equals a process's tty links the two. */
export function link(tmux: LinkSession[], procs: RawProc[]): ClaudeProc[] {
  const byTty = new Map<string, { pane: string; session: string }>();
  for (const s of tmux) for (const p of s.panes) if (p.tty) byTty.set(p.tty, { pane: p.id, session: s.name });
  return procs
    .map((p) => {
      const hit = p.tty ? byTty.get(p.tty) : undefined;
      return { pid: p.pid, cwd: p.cwd, tty: p.tty, started_at: p.started_at, pane: hit?.pane ?? null, tmux: hit?.session ?? null };
    })
    .sort((a, b) => a.pid - b.pid);
}

