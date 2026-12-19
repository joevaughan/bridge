// Phase 2.3: start and steer sessions (docs/PHASE2.md sections 12 to 17). Pure: modes, text
// rules, request bodies, every refusal in words, launch states, and folder completion.

// ---- permission modes -------------------------------------------------------------------

export const MODE_RING = ['default', 'acceptEdits', 'plan', 'auto'];

const MODE_NAME: Record<string, string> = {
  default: 'manual',
  acceptEdits: 'accept edits',
  plan: 'plan',
  auto: 'auto',
  dontAsk: "don't ask",
  bypassPermissions: 'bypass',
};

const MODE_LINE: Record<string, string> = {
  default: 'Asks before edits and commands.',
  acceptEdits: 'Edits without asking; commands still ask.',
  plan: 'Reads and plans; changes nothing.',
  auto: 'Decides for itself what is safe to run.',
};

export function modeName(mode: string | null | undefined): string {
  if (!mode) return 'unknown';
  return MODE_NAME[mode] ?? mode;
}

export function modeLine(mode: string): string {
  return MODE_LINE[mode] ?? '';
}

/** Modes the Bridge may offer: the host's list, never bypass or don't ask (the agent refuses them). */
export function offeredModes(list: string[] | null | undefined): string[] {
  const l = Array.isArray(list) && list.length ? list : MODE_RING;
  return l.filter((m) => typeof m === 'string' && m !== 'bypassPermissions' && m !== 'dontAsk');
}

// ---- text rules (14.3) --------------------------------------------------------------------

export const PROMPT_MIN = 2;
export const PROMPT_MAX = 8000;

/**
 * Why a prompt would be refused, in words, or null when it is fine. Mirrors the agent's checks.
 * 4.1b: with attachments (`attached` > 0) it may be empty, and `max` is what is left beside the
 * hub's "[Joe attached …]" line.
 */
export function promptProblem(text: string, attached = 0, max = PROMPT_MAX): string | null {
  const t = text.trim();
  if (!t && attached) return null;
  if (t.length < PROMPT_MIN) return 'Write at least two characters.';
  if (t.length > max) return `That is ${t.length.toLocaleString('en-GB')} characters; the most is ${max.toLocaleString('en-GB')}${attached ? ' with attachments' : ''}.`;
  if (t[0] === '!' || t[0] === '/') return 'Prompts that start with ! or / are not sent from the Bridge: they would run a shell or a command with no dialog.';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f]/.test(t)) return 'The prompt holds a control character (a tab, escape or similar); remove it.';
  return null;
}

/** An optional first prompt: empty is fine (null), anything else follows the prompt rules. */
export function firstPrompt(text: string, attached = 0, max = PROMPT_MAX): { prompt: string | null; problem: string | null } {
  if (!text.trim()) return { prompt: null, problem: null };
  const p = promptProblem(text, attached, max);
  return { prompt: p ? null : text.trim(), problem: p };
}

// ---- labels --------------------------------------------------------------------------------

export const ROLE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function roleProblem(role: string): string | null {
  if (!role) return null;
  if (role.length > 40) return 'At most 40 characters.';
  if (!ROLE_RE.test(role)) return 'Lower-case letters, digits and dashes, starting with a letter or digit.';
  return null;
}

/** The label the hub will make: `project/role`, `project`, or empty. */
export function labelOf(project: string | null, role: string): string {
  if (!project) return '';
  return role ? `${project}/${role}` : project;
}

// ---- request bodies (16) --------------------------------------------------------------------

export interface LaunchBody {
  host: string;
  cwd: string;
  mode: string;
  project: string | null;
  role: string | null;
  prompt: string | null;
  /** 4.1b: staged attachment ids, sent with the first prompt. */
  attachments?: string[];
}

export function launchBody(f: { host: string; cwd: string; mode: string; project: string | null; role: string; prompt: string }, attachments: string[] = [], max = PROMPT_MAX): LaunchBody {
  const p = firstPrompt(f.prompt, attachments.length, max);
  return { host: f.host, cwd: f.cwd.trim(), mode: f.mode, project: f.project, role: f.project && f.role ? f.role : null, prompt: p.prompt, ...(attachments.length ? { attachments } : {}) };
}

/** Everything the hub would refuse, in words, before sending. Empty when the form can go. */
export function launchProblems(f: { host: string; cwd: string; mode: string; project: string | null; role: string; prompt: string; modes: string[]; win?: boolean; attached?: number; max?: number }): Record<string, string> {
  const out: Record<string, string> = {};
  if (!f.host) out.host = 'Choose a host.';
  const cp = folderProblem(f.cwd, !!f.win);
  if (cp) out.cwd = cp;
  if (!f.modes.includes(f.mode)) out.mode = 'Choose a mode this host allows.';
  // A role goes with a project; without one it is not sent (the field is off then).
  const r = f.project ? roleProblem(f.role) : null;
  if (r) out.role = r;
  const p = firstPrompt(f.prompt, f.attached ?? 0, f.max ?? PROMPT_MAX).problem;
  if (p) out.prompt = p;
  return out;
}

export function promptBody(text: string, clear = false, attachments: string[] = []): { text: string; clear: boolean; attachments?: string[] } {
  return { text: text.trim(), clear, ...(attachments.length ? { attachments } : {}) };
}

// ---- answers in words ---------------------------------------------------------------------

export type Next = 'send_anyway' | 'open_terminal' | 'end_anyway' | 'none';

export interface Words {
  text: string;
  next: Next;
}

const DIALOG_NAME: Record<string, string> = {
  permission: 'a permission dialog',
  question: 'a question',
  trust: 'the trust dialog',
  bypass: 'the bypass warning',
  exit_dialog: 'the exit dialog',
  overlay: 'a menu or overlay',
};

/** A refusal (409/403/404/504 and the agent's codes) in words, with the next step. */
export function refusal(code: string, extra: { state?: string; stops?: string[]; mode?: string; wanted?: string; host?: string; status?: number } = {}): Words {
  const host = extra.host || 'its host';
  switch (code) {
    case 'dialog_open':
      return { text: `Answer its dialog first${extra.state && DIALOG_NAME[extra.state] ? ` (${DIALOG_NAME[extra.state]} is open)` : ''}.`, next: 'open_terminal' };
    case 'unknown_state':
      return { text: 'The Bridge cannot tell what this terminal is showing, so it sent nothing. Look at it first.', next: 'open_terminal' };
    case 'input_not_empty':
      return { text: 'There is unsent text in its terminal. Send anyway clears what is typed there, then sends yours.', next: 'send_anyway' };
    case 'refused_prefix':
      return { text: 'Prompts that start with ! or / are not sent from the Bridge.', next: 'none' };
    case 'bad_text':
      return { text: 'The prompt must be 2 to 8,000 characters, with no control characters.', next: 'none' };
    case 'state_changed':
      return { text: 'The terminal changed while sending, so nothing was sent. Try again.', next: 'none' };
    case 'busy':
      return { text: 'Another prompt is being sent to this session. Try again in a moment.', next: 'none' };
    case 'too_soon':
      return { text: 'It was interrupted a moment ago. Wait a few seconds: a second Esc so soon would open its Rewind menu.', next: 'none' };
    case 'not_working':
      return { text: 'It is not working, so there is nothing to interrupt.', next: 'none' };
    case 'work_running':
      return {
        text: extra.stops && extra.stops.length ? `Background work is still running: ${extra.stops.join('; ')}. Ending stops it.` : 'Background work is still running. Ending stops it.',
        next: 'end_anyway',
      };
    case 'still_running':
      return { text: 'It did not exit. It was started by hand, so the Bridge will not kill it: close it at its terminal.', next: 'open_terminal' };
    case 'mode_fixed':
      return { text: "Its mode is outside the Shift+Tab ring (don't ask or bypass), so it cannot be changed from here.", next: 'open_terminal' };
    case 'mode_not_set':
      return { text: `The terminal now says ${modeName(extra.mode)}${extra.wanted ? `, not ${modeName(extra.wanted)}` : ''}.`, next: 'none' };
    case 'not_claude':
      return { text: 'That pane is not running Claude Code any more.', next: 'open_terminal' };
    case 'not_steerable':
      return { text: 'The Bridge cannot steer this session: its host has steering off, or the hub does not know its pane yet.', next: 'none' };
    case 'host_offline':
      return { text: `The agent on ${host} is not connected.`, next: 'none' };
    case 'not_allowed':
      return { text: `${host === 'its host' ? 'Its host' : host} does not allow this (allow.steer or allow.launch is off in its bridge-agent config).`, next: 'none' };
    case 'timeout':
      return { text: 'The host did not answer in time. It may or may not have done it: check its terminal before trying again.', next: 'open_terminal' };
    case 'unreachable':
      return { text: 'Could not reach the hub. Nothing was sent.', next: 'none' };
    case 'not_found':
      return { text: 'The hub no longer knows this session.', next: 'none' };
    case 'signed_out':
      return { text: 'Signed out. Sign in, then try again.', next: 'none' };
    default:
      return { text: `The Bridge could not do that (${code || 'error ' + (extra.status ?? '?')}).`, next: 'none' };
  }
}

/**
 * A refused prompt after Send anyway: the hub says `cleared: true` when it cleared the
 * terminal's box and then could not send. Say so after the refusal, since that text is gone.
 */
export function afterClear(w: Words, clear: boolean, body: unknown): Words {
  const cleared = clear && !!body && typeof body === 'object' && (body as Record<string, unknown>).cleared === true;
  return cleared ? { ...w, text: w.text + ' The text that was in its terminal has been cleared; yours is still here.' } : w;
}

/** The code of a failed steer or launch answer. */
export function failureCode(status: number, body: unknown): string {
  const err = body && typeof body === 'object' ? (body as Record<string, unknown>).error : undefined;
  const code = typeof err === 'string' ? err : err && typeof err === 'object' && typeof (err as Record<string, unknown>).code === 'string' ? ((err as Record<string, unknown>).code as string) : '';
  if (status === 0) return 'unreachable';
  if (status === 504) return 'timeout';
  if (status === 401) return 'signed_out';
  if (status === 404 && !code) return 'not_found';
  return code || `http_${status}`;
}

export function outcomeWords(outcome: string): string {
  switch (outcome) {
    case 'sent':
      return 'Sent.';
    case 'queued':
      return 'Queued: it runs when the current turn ends.';
    case 'interrupted':
      return 'Interrupted. Background tasks keep running.';
    case 'no_effect':
      return 'Nothing to interrupt: it had already stopped.';
    case 'ended':
      return 'Ended.';
    default:
      return outcome ? `Done (${outcome}).` : 'Done.';
  }
}

// ---- launches ---------------------------------------------------------------------------

export type LaunchState = 'starting' | 'needs_trust' | 'running' | 'failed' | 'declined' | 'unknown';

export interface Launch {
  id: string;
  host: string;
  cwd: string;
  mode: string;
  label: string;
  state: LaunchState;
  session_id: string | null;
  code: string;
  at: string;
}

const STATES = new Set(['starting', 'needs_trust', 'running', 'failed', 'declined', 'unknown']);

export function parseLaunch(v: unknown): Launch | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.id !== 'string' || !o.id) return null;
  const s = (x: unknown) => (typeof x === 'string' ? x : '');
  return {
    id: o.id,
    host: s(o.host),
    cwd: s(o.cwd),
    mode: s(o.mode),
    label: s(o.label),
    state: STATES.has(o.state as string) ? (o.state as LaunchState) : 'starting',
    session_id: typeof o.session_id === 'string' && o.session_id ? o.session_id : null,
    code: s(o.code),
    at: s(o.at) || s(o.created_at) || s(o.started_at),
  };
}

export function parseLaunches(json: unknown): Launch[] {
  const o = json && typeof json === 'object' ? (json as Record<string, unknown>) : {};
  const l = Array.isArray(o.launches) ? o.launches : Array.isArray(o.items) ? o.items : [];
  return l.map(parseLaunch).filter((x): x is Launch => x !== null);
}

/** Apply a `launch` SSE event (it carries id, host, state, cwd, code). */
export function applyLaunchEvent(list: Launch[], ev: Launch): Launch[] {
  const i = list.findIndex((x) => x.id === ev.id);
  if (i < 0) return [ev, ...list];
  const old = list[i];
  const merged = { ...old, state: ev.state, code: ev.code || old.code, cwd: ev.cwd || old.cwd, session_id: ev.session_id ?? old.session_id };
  return list.map((x, k) => (k === i ? merged : x));
}

/** A launch's outcome in words (failed and declined, and the codes POST /api/launches can give). */
export function launchWords(state: LaunchState, code: string, cwd = '', host = ''): string {
  if (state === 'unknown') return `The Bridge lost touch with ${host || 'the host'} while starting this. Check its terminal.`;
  if (state === 'declined') return `Not started: ${cwd ? cwd + ' was not trusted' : 'the folder was not trusted'}, so the session was closed.`;
  if (state === 'running') return 'Running.';
  if (state === 'starting') return 'Starting Claude Code…';
  if (state === 'needs_trust') return `Claude Code asks whether to trust ${cwd || 'this folder'}. It will be able to read and run what is in it.`;
  switch (code) {
    case 'exited':
      return 'Claude Code exited while starting.';
    case 'timeout':
      return 'Claude Code did not reach its prompt within a minute, so the session was closed.';
    case 'claude_not_found':
      return 'Claude Code was not found on that host (launch.claude in its bridge-agent config).';
    case 'bypass':
      return 'Claude Code started in bypass mode, which the Bridge does not allow; the session was closed.';
    default:
      return launchRefusal(code);
  }
}

/** The codes `POST /api/launches` can refuse with, in words. */
export function launchRefusal(code: string, host = ''): string {
  const on = host ? ` on ${host}` : '';
  switch (code) {
    case 'host_offline':
      return `The agent${on} is not connected.`;
    case 'not_allowed':
      return `Launching is off${on}: set allow.launch in that host's bridge-agent config.`;
    case 'too_many':
      return `Too many Bridge sessions are running${on} (launch.max). End one first.`;
    case 'bad_cwd':
      return 'That folder does not exist, or is not a folder.';
    case 'outside_roots':
      return `That folder is outside the folders the host allows (launch.roots).`;
    case 'bad_mode':
      return 'The host does not allow that mode.';
    case 'bad_label':
      return 'The label is not allowed: lower-case letters, digits and dashes.';
    case 'bad_role':
      return 'A role needs a project: choose a project, or leave the role empty.';
    case 'refused_prefix':
      return 'The first prompt starts with ! or /, which the Bridge does not send.';
    case 'not_waiting':
      return 'It is no longer waiting for that answer.';
    case 'bad_text':
      return 'The first prompt was refused: 2 to 8,000 characters, no control characters, not starting with ! or /.';
    case 'tmux_failed':
      return `tmux${on} could not start the session.`;
    case 'tmux_too_old':
      return `tmux${on} is too old to start sessions from the Bridge (3.2 or newer is needed).`;
    case 'claude_not_found':
      return `Claude Code was not found${on} (launch.claude in that host's bridge-agent config).`;
    case 'trust_failed':
      return 'The trust dialog did not behave as expected, so the session was closed and nothing was trusted. Start it at a terminal once.';
    case 'wrong_folder':
      return `The session${on} reports a different folder from the one asked for. It is still running: check its terminal and end it there.`;
    case 'bypass':
      return 'Claude Code asked to confirm bypass mode, which the Bridge never accepts. The session was closed.';
    case 'exited':
      return 'Claude Code exited before it was ready.';
    case 'agent_stopped':
      return `The agent${on} stopped while starting this. Check its terminal.`;
    case 'unreachable':
      return 'Could not reach the hub. Nothing was started.';
    case 'signed_out':
      return 'Signed out. Sign in, then try again.';
    case 'timeout':
      return 'The host did not answer in time. Check the Bridge in a moment: the session may have started.';
    default:
      return `It did not start (${code || 'unknown error'}).`;
  }
}

// ---- folder completion -------------------------------------------------------------------

// ---- paths, POSIX and Windows ---------------------------------------------------------------

/** `E:\`, `e:/`: a Windows drive path. */
const DRIVE_RE = /^[A-Za-z]:[\\/]/;

/** `\\server\share` or `//server/share`: a UNC path (the hub refuses them). */
export function isUnc(p: string): boolean {
  return /^(\\\\|\/\/)[^\\/]/.test(p);
}

/** What kind of absolute path this is, or null when it is not one (yet). */
export function pathKind(p: string): 'posix' | 'windows' | 'unc' | null {
  if (isUnc(p)) return 'unc';
  if (DRIVE_RE.test(p)) return 'windows';
  if (p.startsWith('/')) return 'posix';
  return null;
}

/** Does a path look like a Windows one (for guessing a host's platform from its folders)? */
export function looksWindows(p: string): boolean {
  return DRIVE_RE.test(p) || isUnc(p);
}

/**
 * "/home/joe/sr" → parent "/home/joe", partial "sr"; "/home/joe/" → parent "/home/joe", "".
 * Windows (`win`): "E:\src\ve" → parent "E:\src", "ve", sep "\"; "E:\" → parent "E:\", "".
 * Either separator is accepted on Windows; `sep` is the one typed last, to keep his style.
 */
export function splitPath(p: string, win = false): { parent: string; partial: string; sep: string } | null {
  if (!win) {
    if (!p.startsWith('/')) return null;
    const i = p.lastIndexOf('/');
    return { parent: i === 0 ? '/' : p.slice(0, i), partial: p.slice(i + 1), sep: '/' };
  }
  if (!DRIVE_RE.test(p)) return null;
  const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  const sep = p[i];
  // The drive root keeps its separator: "E:\" is a folder, "E:" is not.
  const parent = i === 2 ? p.slice(0, 3) : p.slice(0, i);
  return { parent, partial: p.slice(i + 1), sep };
}

export function joinPath(parent: string, name: string, sep = '/'): string {
  return (parent.endsWith('/') || parent.endsWith('\\') ? parent : parent + sep) + name;
}

/** Without trailing separators, except a root ("/", "E:\"). */
export function tidyPath(p: string): string {
  const t = p.trim();
  if (/^[A-Za-z]:[\\/]+$/.test(t)) return t.slice(0, 3);
  return t.length > 1 ? t.replace(/[\\/]+$/, '') || t.slice(0, 1) : t;
}

export type Platform = { win: boolean; from: 'hub' | 'roots' | 'folders' | 'default' };

/**
 * Is the host Windows? The hub's word first (`platform` on the host entry, or the agent's
 * `os.platform`, `win32` = Windows); else guessed from its `launch.roots`; else from the folders
 * the hub lists for it; else not.
 */
export function hostPlatform(declared: string | null | undefined, roots: string[] | null | undefined, folders: string[] = []): Platform {
  if (declared) return { win: /^win/i.test(declared), from: 'hub' };
  const r = (roots ?? []).filter((x) => pathKind(x) !== null);
  if (r.length) return { win: r.some(looksWindows), from: 'roots' };
  const f = folders.filter((x) => pathKind(x) !== null);
  if (f.length) return { win: f.some(looksWindows), from: 'folders' };
  return { win: false, from: 'default' };
}

/** What is wrong with a folder for this host, in words, or null. */
export function folderProblem(p: string, win: boolean): string | null {
  const t = p.trim();
  if (!t) return 'Choose a project or type a folder.';
  const k = pathKind(t);
  if (k === 'unc') return 'Network paths (\\\\server\\share) are not allowed: use a folder on one of the host\'s own drives.';
  if (win) {
    if (k === 'posix') return 'This host runs Windows: the folder must start with a drive, like E:\\src\\veoj.';
    if (k !== 'windows') return 'The folder must be a full path, starting with a drive, like E:\\src.';
    return null;
  }
  if (k === 'windows') return 'This host is not Windows: the folder must start with /, like /home/joe/src.';
  if (k !== 'posix') return 'The folder must be a full path, starting with /.';
  return null;
}

/**
 * Shorten a path in the middle so its last folder stays visible:
 * "/home/joe/src/very/long/quills-and-swoon" → "/home/joe/…/quills-and-swoon".
 */
export function middle(p: string, max = 48): string {
  if (p.length <= max) return p;
  const i = Math.max(p.lastIndexOf('\\', p.length - 2), p.lastIndexOf('/', p.length - 2));
  const tail = i >= 0 ? p.slice(i) : p.slice(-Math.floor(max / 2));
  const room = max - tail.length - 1;
  if (room < 4) return '…' + p.slice(-(max - 1));
  return p.slice(0, room) + '…' + tail;
}

/** Sub-folder names that start with what is typed (case-insensitive), at most `max`. */
export function completions(dirs: string[], partial: string, max = 12): string[] {
  const p = partial.toLowerCase();
  const hidden = p.startsWith('.');
  return dirs.filter((d) => d.toLowerCase().startsWith(p) && (hidden || !d.startsWith('.'))).slice(0, max);
}

export interface Folder {
  path: string;
  project: string | null;
  kind: 'registry' | 'recent';
  at: string;
}

/**
 * `GET /api/hosts/<host>/folders`: `{host, projects:[{id,name,cwd}], recent:[{cwd,last_seen}]}`.
 * Also tolerant of a plain `folders` list of strings or objects.
 */
export function parseFolders(json: unknown): Folder[] {
  const o = json && typeof json === 'object' ? (json as Record<string, unknown>) : {};
  if (Array.isArray(o.projects) || Array.isArray(o.recent)) {
    const out: Folder[] = [];
    for (const v of Array.isArray(o.projects) ? o.projects : []) {
      const x = v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
      if (typeof x.cwd === 'string' && x.cwd && typeof x.id === 'string') out.push({ path: x.cwd, project: x.id, kind: 'registry', at: '' });
    }
    for (const v of Array.isArray(o.recent) ? o.recent : []) {
      const x = v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
      if (typeof x.cwd === 'string' && x.cwd && !out.some((f) => f.path === x.cwd)) out.push({ path: x.cwd, project: null, kind: 'recent', at: typeof x.last_seen === 'string' ? x.last_seen : '' });
    }
    return out;
  }
  const l = Array.isArray(o.folders) ? o.folders : Array.isArray(json) ? (json as unknown[]) : [];
  const out: Folder[] = [];
  for (const v of l) {
    if (typeof v === 'string' && v.startsWith('/')) out.push({ path: v, project: null, kind: 'recent', at: '' });
    else if (v && typeof v === 'object') {
      const x = v as Record<string, unknown>;
      const path = typeof x.path === 'string' ? x.path : typeof x.cwd === 'string' ? x.cwd : '';
      if (!path) continue;
      const project = typeof x.project === 'string' && x.project ? x.project : typeof x.project_id === 'string' && x.project_id ? x.project_id : null;
      out.push({ path, project, kind: x.kind === 'registry' || x.source === 'registry' || (project && x.kind !== 'recent') ? 'registry' : 'recent', at: typeof x.at === 'string' ? x.at : typeof x.last_seen === 'string' ? x.last_seen : '' });
    }
  }
  return out;
}
