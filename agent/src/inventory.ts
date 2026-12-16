import { runTmux, type Tmux } from "./tmux/runner";
import { claudeProcs, link, type ClaudeProc, type RawProc } from "./procs";

export * from "./procs";

export interface Pane {
  id: string;
  window: string;
  active: boolean;
  tty: string;
  cwd: string;
  command: string;
  pid: number;
  cols: number;
  rows: number;
}

export interface TmuxSession {
  name: string;
  id: string;
  created: string | null; // ISO
  attached: number;
  panes: Pane[];
}

export interface Inventory {
  tmux: TmuxSession[];
  claude: ClaudeProc[];
}

// tmux turns tabs and other control characters in -F output into "_", so
// fields are separated by a printable token, and the one free-text field
// that may contain anything (name or path) goes last.
export const SEP = "~|~";
export const SESSIONS_FMT = ["#{session_id}", "#{session_created}", "#{session_attached}", "#{session_name}"].join(SEP);
export const PANES_FMT = [
  "#{session_id}",
  "#{window_id}",
  "#{pane_id}",
  "#{pane_active}",
  "#{window_active}",
  "#{pane_pid}",
  "#{pane_width}",
  "#{pane_height}",
  "#{pane_tty}",
  "#{pane_current_command}",
  "#{pane_current_path}",
].join(SEP);

function splitFixed(line: string, n: number): string[] | null {
  const out: string[] = [];
  let rest = line;
  for (let i = 0; i < n - 1; i++) {
    const k = rest.indexOf(SEP);
    if (k < 0) return null;
    out.push(rest.slice(0, k));
    rest = rest.slice(k + SEP.length);
  }
  out.push(rest);
  return out;
}

const isInt = (s: string) => /^\d+$/.test(s);

export function parseSessions(out: string): TmuxSession[] {
  const res: TmuxSession[] = [];
  for (const line of out.split("\n")) {
    if (!line) continue;
    const f = splitFixed(line, 4);
    if (!f || !/^\$\d+$/.test(f[0]) || !isInt(f[1]) || !isInt(f[2]) || f[3] === "") continue;
    res.push({ id: f[0], created: new Date(Number(f[1]) * 1000).toISOString(), attached: Number(f[2]), name: f[3], panes: [] });
  }
  return res;
}

export function parsePanes(out: string): { session: string; pane: Pane }[] {
  const res: { session: string; pane: Pane }[] = [];
  for (const line of out.split("\n")) {
    if (!line) continue;
    const f = splitFixed(line, 11);
    if (!f) continue;
    const [sid, wid, pid, pa, wa, ppid, w, h, tty, cmd, cwd] = f;
    if (!/^\$\d+$/.test(sid) || !/^@\d+$/.test(wid) || !/^%\d+$/.test(pid)) continue;
    if (![pa, wa, ppid, w, h].every(isInt) || cmd.includes(SEP)) continue;
    res.push({
      session: sid,
      pane: { id: pid, window: wid, active: pa === "1" && wa === "1", tty, cwd, command: cmd, pid: Number(ppid), cols: Number(w), rows: Number(h) },
    });
  }
  return res;
}

export async function tmuxInventory(t: Tmux): Promise<TmuxSession[]> {
  const s = await runTmux(t, ["list-sessions", "-F", SESSIONS_FMT]);
  // No server running is not an error: there is simply nothing.
  if (s.code !== 0) return [];
  const sessions = parseSessions(s.stdout);
  const p = await runTmux(t, ["list-panes", "-a", "-F", PANES_FMT]);
  if (p.code === 0) {
    const byId = new Map(sessions.map((x) => [x.id, x]));
    for (const { session, pane } of parsePanes(p.stdout)) byId.get(session)?.panes.push(pane);
  }
  sessions.sort((a, b) => a.name.localeCompare(b.name));
  return sessions;
}

export interface InventorySources {
  tmux: Tmux;
  procs?: () => Promise<RawProc[]>;
}

export async function takeInventory(src: InventorySources): Promise<Inventory> {
  const [tmux, procs] = await Promise.all([tmuxInventory(src.tmux), (src.procs ?? (() => claudeProcs()))()]);
  return { tmux, claude: link(tmux, procs) };
}
