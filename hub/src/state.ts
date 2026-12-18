// Pure session model and state machine (CONTRACT.md section 1.3). No I/O here.

export type Status =
  | 'ready'
  | 'working'
  | 'needs_permission'
  | 'needs_input'
  | 'done'
  /** 2.3: interrupted from the Bridge (Esc raises no hook event); your turn; the next event clears it. */
  | 'interrupted'
  | 'ended';

export interface Session {
  id: string;
  host: string;
  label: string;
  project: string;
  role: string;
  cwd: string;
  title: string;
  model: string;
  permission_mode: string;
  status: Status;
  status_since: string;
  detail: string;
  last_prompt: string;
  idle: boolean;
  subagents: number;
  started_at: string;
  last_event_at: string;
  ended_at: string | null;
  end_reason: string | null;
  // Additive, not in the contract: what kind of attention is needed, so the
  // page can write a headline. need_kind: permission | question | plan |
  // notification | ''. need_tool: tool name for permission requests.
  need_kind: string;
  need_tool: string;
  // Agent context that raised the need: the event's agent_id, '' for the main agent.
  need_agent: string;
  // Option labels of an AskUserQuestion need (at most 4, 60 chars each), else [].
  need_options: string[];
}

/** When the hub last heard from a host: any accepted event, or a BridgePing. */
export interface HostSeen {
  host: string;
  last_seen: string;
  /** 'event' (a Claude Code hook) or 'ping' (bridge_hooks.py status). */
  last_kind: 'event' | 'ping';
}

/** Hook event name of the installer's end-to-end check: updates hosts only. */
export const PING_EVENT = 'BridgePing';

export interface ApiSession extends Session {
  stale: boolean;
}

export interface Intake {
  host: string;
  label: string;
}

export const STALE_MS = 12 * 60 * 60 * 1000;
export const ENDED_DROP_MS = 30 * 60 * 1000;
export const EVENT_RETAIN_MS = 14 * 24 * 60 * 60 * 1000;
export const DETAIL_MAX = 280;
export const PROMPT_MAX = 140;
export const OPTIONS_MAX = 4;
export const OPTION_LABEL_MAX = 60;
export const BACKGROUND_NOTE = 'background work still running';

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** Single line, trimmed, at most `max` characters, ellipsis if cut. */
export function excerpt(text: unknown, max: number): string {
  if (typeof text !== 'string') return '';
  const flat = text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const chars = Array.from(flat);
  if (chars.length <= max) return flat;
  return chars.slice(0, max - 1).join('').trimEnd() + '…';
}

function lastSegment(cwd: string): string {
  const parts = cwd.split(/[\\/]+/).filter((p) => p.length > 0);
  if (parts.length === 0) return '';
  const last = parts[parts.length - 1];
  // A bare Windows drive such as "E:" is not a project name.
  return /^[A-Za-z]:$/.test(last) ? '' : last;
}

/** Derive project and role from the label and cwd (contract 1.3). */
export function deriveProjectRole(label: string, cwd: string): { project: string; role: string } {
  const i = label.indexOf('/');
  if (i > 0) {
    return { project: label.slice(0, i), role: label.slice(i + 1) };
  }
  if (i < 0 && label !== '') return { project: label, role: '' };
  return { project: lastSegment(cwd), role: '' };
}

/** Labels of the first question's options: at most 4, each cut to 60 characters. */
export function questionOptions(options: unknown): string[] {
  if (!Array.isArray(options)) return [];
  const out: string[] = [];
  for (const o of options) {
    if (out.length >= OPTIONS_MAX) break;
    if (!isObj(o)) continue;
    const label = excerpt(o.label, OPTION_LABEL_MAX);
    if (label) out.push(label);
  }
  return out;
}

function compactJson(v: unknown): string {
  try {
    const s = JSON.stringify(v);
    return typeof s === 'string' ? s : '';
  } catch {
    return '';
  }
}

/** `<tool_name>: <summary>` for permission requests. */
export function permissionDetail(toolName: string, toolInput: unknown): string {
  let summary = '';
  if (isObj(toolInput)) {
    if (toolName === 'Bash' && typeof toolInput.command === 'string') summary = toolInput.command;
    else if (typeof toolInput.file_path === 'string') summary = toolInput.file_path;
    else if (typeof toolInput.notebook_path === 'string') summary = toolInput.notebook_path;
    else if (Object.keys(toolInput).length > 0) summary = compactJson(toolInput);
  } else if (toolInput !== undefined && toolInput !== null) {
    summary = compactJson(toolInput);
  }
  const name = toolName || 'tool';
  return excerpt(summary ? `${name}: ${summary}` : name, DETAIL_MAX);
}

export function newSession(id: string, intake: Intake, nowIso: string): Session {
  return {
    id,
    host: intake.host,
    label: '',
    project: '',
    role: '',
    cwd: '',
    title: '',
    model: '',
    permission_mode: '',
    status: 'ready',
    status_since: nowIso,
    detail: '',
    last_prompt: '',
    idle: false,
    subagents: 0,
    started_at: nowIso,
    last_event_at: nowIso,
    ended_at: null,
    end_reason: null,
    need_kind: '',
    need_tool: '',
    need_agent: '',
    need_options: [],
  };
}

function setStatus(s: Session, next: Status, nowIso: string): void {
  if (s.status !== next) {
    if (s.status === 'ended') {
      s.ended_at = null;
      s.end_reason = null;
    }
    s.status = next;
    s.status_since = nowIso;
    s.idle = false;
    if (next !== 'needs_permission' && next !== 'needs_input') {
      s.need_kind = '';
      s.need_tool = '';
      s.need_agent = '';
      s.need_options = [];
    }
    if (next === 'working' || next === 'ready') s.detail = '';
  }
}

function hasBackgroundTasks(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (isObj(v)) return Object.keys(v).length > 0;
  if (typeof v === 'string') return v.trim().length > 0;
  if (typeof v === 'number') return v > 0;
  return false;
}

/**
 * Compute the next session row. `prev` is undefined for a session never seen
 * before. Never mutates `prev`. `ev` is untrusted JSON.
 */
export function applyEvent(
  prev: Session | undefined,
  intake: Intake,
  ev: Obj,
  nowIso: string,
): Session {
  const id = str(ev.session_id);
  const s: Session = prev ? { ...prev } : newSession(id, intake, nowIso);
  const name = str(ev.hook_event_name);
  const agentId = str(ev.agent_id).slice(0, 100);

  // Common fields.
  s.host = intake.host || s.host;
  if (intake.label) s.label = intake.label;
  const cwd = str(ev.cwd);
  if (cwd) s.cwd = cwd.slice(0, 500);
  const pm = str(ev.permission_mode);
  if (pm) s.permission_mode = pm.slice(0, 40);
  const title = excerpt(ev.session_title, 200);
  if (title) s.title = title;
  s.last_event_at = nowIso;

  switch (name) {
    case 'SessionStart': {
      const model = str(ev.model);
      if (model) s.model = model.slice(0, 100);
      if (s.status === 'ended') {
        setStatus(s, 'ready', nowIso);
        s.subagents = 0;
      }
      break;
    }
    case 'UserPromptSubmit': {
      const p = excerpt(ev.prompt, PROMPT_MAX);
      s.last_prompt = p;
      setStatus(s, 'working', nowIso);
      break;
    }
    case 'PostToolUse':
    case 'PostToolUseFailure':
    case 'PermissionDenied': {
      if (isBlocking(s)) {
        // Only the event that resolves the pending need clears it.
        const sameAgent = agentId === s.need_agent;
        const sameTool = s.need_tool === '' || str(ev.tool_name) === s.need_tool;
        if (sameAgent && sameTool) setStatus(s, 'working', nowIso);
      } else {
        setStatus(s, 'working', nowIso);
      }
      break;
    }
    // Counter only, never the status. Claude Code also runs short helpers of
    // its own after a turn has finished (about a second after `Stop`, and
    // again after about three minutes of quiet), and they arrive as sub-agent
    // events: taken as work, they put every finished session back in Working
    // and wiped its last message (seen on pyra and fyre, 17 and 18 December
    // 2026). Real work always shows another way: a prompt (a background
    // agent's result arrives as one, `<task-notification>`), or a tool event.
    case 'SubagentStart':
      s.subagents += 1;
      break;
    case 'SubagentStop':
      s.subagents = Math.max(0, s.subagents - 1);
      break;
    case 'PermissionRequest': {
      const tool = str(ev.tool_name);
      setStatus(s, 'needs_permission', nowIso);
      s.detail = permissionDetail(tool, ev.tool_input);
      s.need_kind = 'permission';
      s.need_tool = tool.slice(0, 100);
      s.need_agent = agentId;
      s.need_options = [];
      break;
    }
    case 'PreToolUse': {
      const tool = str(ev.tool_name);
      if (tool === 'AskUserQuestion') {
        setStatus(s, 'needs_input', nowIso);
        let q = '';
        let options: string[] = [];
        if (isObj(ev.tool_input) && Array.isArray(ev.tool_input.questions)) {
          const first = ev.tool_input.questions[0];
          if (isObj(first)) {
            q = excerpt(first.question, DETAIL_MAX);
            options = questionOptions(first.options);
          }
        }
        s.detail = q || 'Asked you a question';
        s.need_kind = 'question';
        s.need_tool = 'AskUserQuestion';
        s.need_agent = agentId;
        s.need_options = options;
      } else if (tool === 'ExitPlanMode') {
        setStatus(s, 'needs_input', nowIso);
        s.detail = 'Plan ready for approval';
        s.need_kind = 'plan';
        s.need_tool = 'ExitPlanMode';
        s.need_agent = agentId;
        s.need_options = [];
      }
      break;
    }
    case 'Notification': {
      const type = str(ev.notification_type);
      const message = excerpt(ev.message, DETAIL_MAX);
      if (type === 'permission_prompt') {
        const keep = s.status === 'needs_permission' && s.detail !== '';
        setStatus(s, 'needs_permission', nowIso);
        if (!keep) {
          s.detail = message;
          s.need_kind = 'permission';
          s.need_tool = '';
          s.need_agent = agentId;
          s.need_options = [];
        }
      } else if (
        type === 'elicitation_dialog' ||
        type === 'elicitation_url_dialog' ||
        type === 'agent_needs_input'
      ) {
        const keep = s.status === 'needs_input' && s.detail !== '';
        setStatus(s, 'needs_input', nowIso);
        if (!keep) {
          s.detail = message;
          s.need_kind = 'notification';
          s.need_tool = '';
          s.need_agent = agentId;
          s.need_options = [];
        }
      } else if (type === 'idle_prompt') {
        if (s.status === 'done') s.idle = true;
      }
      break;
    }
    case 'Stop': {
      setStatus(s, 'done', nowIso);
      s.idle = false;
      const background = s.subagents > 0 || hasBackgroundTasks(ev.background_tasks);
      if (background) {
        const base = excerpt(ev.last_assistant_message, DETAIL_MAX - BACKGROUND_NOTE.length - 3);
        s.detail = base ? `${base} · ${BACKGROUND_NOTE}` : BACKGROUND_NOTE;
      } else {
        s.detail = excerpt(ev.last_assistant_message, DETAIL_MAX);
      }
      break;
    }
    case 'SessionEnd': {
      setStatus(s, 'ended', nowIso);
      s.ended_at = nowIso;
      s.end_reason = excerpt(ev.reason, 60) || 'other';
      break;
    }
    default:
      // Unknown event: stored by the caller, no state change.
      break;
  }

  const pr = deriveProjectRole(s.label, s.cwd);
  s.project = pr.project;
  s.role = pr.role;
  return s;
}

/** end_reason of a session ended by hand from the page. */
export const DISMISS_REASON = 'dismissed';

/**
 * End a session by hand (a card stuck because its terminal died without
 * SessionEnd). Never mutates `prev`. If the session is in fact alive, its next
 * event moves it out of `ended` again, as after any SessionEnd.
 */
export function dismissSession(prev: Session, nowIso: string): Session {
  const s: Session = { ...prev };
  if (s.status === 'ended') return s;
  setStatus(s, 'ended', nowIso);
  s.ended_at = nowIso;
  s.end_reason = DISMISS_REASON;
  return s;
}

// ---- Derived views --------------------------------------------------------

export function isBlocking(s: Session): boolean {
  return s.status === 'needs_permission' || s.status === 'needs_input';
}

export function isStale(s: Session, nowMs: number): boolean {
  return s.status !== 'ended' && nowMs - Date.parse(s.last_event_at) > STALE_MS;
}

export function isDropped(s: Session, nowMs: number): boolean {
  return s.status === 'ended' && s.ended_at !== null && nowMs - Date.parse(s.ended_at) > ENDED_DROP_MS;
}

export function toApi(s: Session, nowMs: number): ApiSession {
  return { ...s, stale: isStale(s, nowMs) };
}

/** Blocking first, then oldest status_since first. */
export function compareWaiting(a: Session, b: Session): number {
  const ba = isBlocking(a) ? 0 : 1;
  const bb = isBlocking(b) ? 0 : 1;
  if (ba !== bb) return ba - bb;
  return Date.parse(a.status_since) - Date.parse(b.status_since);
}

export function visibleSessions(all: Iterable<Session>, nowMs: number): ApiSession[] {
  const out: ApiSession[] = [];
  for (const s of all) {
    if (isDropped(s, nowMs)) continue;
    out.push(toApi(s, nowMs));
  }
  out.sort((a, b) => Date.parse(b.last_event_at) - Date.parse(a.last_event_at));
  return out;
}

export function waitingSessions(all: Iterable<Session>, nowMs: number): ApiSession[] {
  const out: ApiSession[] = [];
  for (const s of all) {
    if (isDropped(s, nowMs)) continue;
    if (isStale(s, nowMs)) continue;
    if (s.status === 'needs_permission' || s.status === 'needs_input' || s.status === 'done' || s.status === 'interrupted') {
      out.push(toApi(s, nowMs));
    }
  }
  out.sort(compareWaiting);
  return out;
}

export interface Counts {
  blocking: number;
  yourTurn: number;
  working: number;
}

export function countSessions(list: ApiSession[]): Counts {
  const c: Counts = { blocking: 0, yourTurn: 0, working: 0 };
  for (const s of list) {
    if (s.stale) continue;
    if (isBlocking(s)) c.blocking++;
    else if (s.status === 'done' || s.status === 'interrupted') c.yourTurn++;
    else if (s.status === 'working') c.working++;
  }
  return c;
}

export const INTERRUPTED_DETAIL = 'Interrupted from the Bridge';

/** 2.3 (section 16): after the agent's `interrupted`. Ready for you; the next hook event replaces it. */
export function interruptSession(prev: Session, nowIso: string): Session {
  const s: Session = { ...prev };
  setStatus(s, 'interrupted', nowIso);
  s.detail = INTERRUPTED_DETAIL;
  s.need_kind = '';
  s.need_tool = '';
  s.need_agent = '';
  s.need_options = [];
  return s;
}
