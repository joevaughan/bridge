// Phase 4.1: the controller (docs/PHASE4.md sections 4 and 6). Pure: the hub's shapes, the
// chip's state, the words for a chat message's state and for each act on record, the limit
// lines, the chat list with its optimistic messages, and when to keep the chat at the bottom.
import { parseSent, type SentAttachment } from './attach';

/** When the hub does not send `chat_max` (the prompt limit less the `[From Joe, on the Bridge] ` prefix). */
export const CHAT_MAX_DEFAULT = 7900;
/** The character count shows within this many characters of the limit. */
export const CHAT_COUNT_WITHIN = 1000;
/** A marked session seen this recently counts as ready even when it cannot be typed into. */
export const READY_SEEN_S = 120;
export const PAGE = 50;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const idOf = (v: unknown) => (typeof v === 'string' && v ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

// ---- GET /api/controller ---------------------------------------------------------------------

export interface ControllerSession {
  id: string;
  host: string;
  status: string;
  steer: boolean;
}

export interface Limits {
  launches: number | null;
  prompts: number | null;
  answers: number | null;
  open_sessions: number | null;
}

export type ControllerInfo =
  | { state: 'off' }
  | { state: 'on'; paused: boolean; session: ControllerSession | null; seen_s: number | null; limits: Limits; used: Limits; chat_max: number };

export const CONTROLLER_OFF: ControllerInfo = { state: 'off' };

function limitsOf(v: unknown): Limits {
  const o = isObj(v) ? v : {};
  return { launches: num(o.launches), prompts: num(o.prompts), answers: num(o.answers), open_sessions: num(o.open_sessions) };
}

export function parseController(v: unknown): ControllerInfo {
  if (!isObj(v) || v.state !== 'on') return CONTROLLER_OFF;
  const s = isObj(v.session) && idOf(v.session.id) ? v.session : null;
  return {
    state: 'on',
    paused: v.paused === true,
    session: s ? { id: idOf(s.id), host: str(s.host), status: str(s.status), steer: s.steer === true } : null,
    seen_s: num(v.seen_s),
    limits: limitsOf(v.limits),
    used: limitsOf(v.used),
    chat_max: typeof v.chat_max === 'number' && Number.isInteger(v.chat_max) && v.chat_max > 0 ? v.chat_max : CHAT_MAX_DEFAULT,
  };
}

export const chatMax = (c: ControllerInfo) => (c.state === 'on' ? c.chat_max : CHAT_MAX_DEFAULT);

/**
 * The controller session's status: from the page's own session list (it moves with every state
 * event), matched by the id /api/controller names, else the session marked `controller`; else what
 * /api/controller said when it was last fetched.
 */
export function controllerStatus(c: ControllerInfo, sessions: ReadonlyArray<{ id: string; status: string; controller?: boolean }>): string {
  if (c.state !== 'on') return '';
  const id = c.session?.id;
  const s = (id ? sessions.find((x) => x.id === id) : undefined) ?? sessions.find((x) => x.controller === true);
  return s?.status ?? c.session?.status ?? '';
}

// ---- the chip and what stands in for the composer ----------------------------------------------

export type ChipState = 'hidden' | 'ready' | 'away' | 'paused';

export function chipState(c: ControllerInfo): ChipState {
  if (c.state !== 'on') return 'hidden';
  if (c.paused) return 'paused';
  const s = c.session;
  if (s && (s.steer || (c.seen_s !== null && c.seen_s <= READY_SEEN_S))) return 'ready';
  return 'away';
}

export const CHIP_WORD: Record<Exclude<ChipState, 'hidden'>, string> = { ready: 'ready', away: 'away', paused: 'Paused' };

export const PAUSE_LINE = 'Paused: the controller can read but cannot start, prompt, interrupt or answer. You can still talk to it.';
export const RUNNING_LINE = 'Pausing stops the controller from starting, prompting, interrupting or answering. Talking to it still works.';

/** One sentence instead of the composer when chat cannot reach the session, else null. */
export function unreachable(c: ControllerInfo): string | null {
  if (c.state !== 'on') return null;
  if (!c.session) return "The controller's session isn't running. Start the agent in agent-shell on fyre.";
  if (!c.session.steer) return "The Bridge can't type into the controller's session yet.";
  return null;
}

// ---- chat messages ---------------------------------------------------------------------------------

export type MsgState = 'sending' | 'sent' | 'delivered' | 'answered' | 'failed' | 'unanswered';

export interface ChatMessage {
  id: string;
  from: 'joe' | 'controller';
  text: string;
  at: string;
  state: MsgState;
  /** For `failed`: the code. */
  code: string;
  /** An optimistic message not yet acknowledged by the hub. */
  local: boolean;
  /** 4.1b: what went with it. */
  attachments: SentAttachment[];
}

const STATES: MsgState[] = ['sent', 'delivered', 'answered', 'failed', 'unanswered'];

/** One message: `id, from, text, at`, and for Joe's `state` and (when failed) `code`. */
export function parseMessage(o: unknown): ChatMessage | null {
  if (!isObj(o)) return null;
  const id = idOf(o.id);
  if (!id || typeof o.text !== 'string' || (o.from !== 'joe' && o.from !== 'controller')) return null;
  const from = o.from;
  const state = STATES.includes(o.state as MsgState) ? (o.state as MsgState) : from === 'controller' ? 'answered' : 'sent';
  return { id, from, text: o.text, at: str(o.at), state, code: str(o.code), local: false, attachments: parseSent(o.attachments) };
}

/** The answer of `POST /api/controller/chat`: `{"message":{…}}`. */
export function parsePosted(json: unknown): ChatMessage | null {
  return isObj(json) ? parseMessage(json.message) : null;
}

/** A page of `GET /api/controller/chat`: `{"messages":[…]}`, newest first. */
export function parseChatPage(json: unknown): ChatMessage[] {
  const l = isObj(json) && Array.isArray(json.messages) ? json.messages : [];
  return l.map(parseMessage).filter((x): x is ChatMessage => x !== null);
}

const tms = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
};

/** Oldest first; ties by id (numeric when both are numbers), locals last. */
export function orderChat(l: ChatMessage[]): ChatMessage[] {
  return [...l].sort((a, b) => {
    if (a.local !== b.local) return a.local ? 1 : -1;
    const d = tms(a.at) - tms(b.at);
    if (d) return d;
    const na = Number(a.id);
    const nb = Number(b.id);
    return Number.isFinite(na) && Number.isFinite(nb) ? na - nb : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export interface ChatState {
  list: ChatMessage[];
  /** An older page may exist (the last one fetched was full). */
  more: boolean;
  /** The newest page has been fetched at least once. */
  loaded: boolean;
}

export const CHAT_EMPTY: ChatState = { list: [], more: false, loaded: false };

export type ChatAction =
  | { t: 'page'; messages: ChatMessage[]; older: boolean }
  | { t: 'local'; id: string; text: string; at: string; attachments?: SentAttachment[] }
  | { t: 'acked'; id: string; message: ChatMessage }
  | { t: 'refused'; id: string; code: string };

/**
 * The chat list. An optimistic message (`local`) stands until the hub's copy of it is known:
 * either the POST's answer names it (`acked`), or a fetched page holds a message from Joe with
 * the same text that no other local message has claimed and that is not already on the list.
 * A refused one stays, marked failed, so the text is not lost.
 */
export function chatStep(s: ChatState, a: ChatAction): ChatState {
  switch (a.t) {
    case 'local':
      return { ...s, list: orderChat([...s.list, { id: a.id, from: 'joe', text: a.text, at: a.at, state: 'sending', code: '', local: true, attachments: a.attachments ?? [] }]) };
    case 'refused':
      return { ...s, list: s.list.map((m) => (m.id === a.id ? { ...m, state: 'failed', code: a.code } : m)) };
    case 'acked': {
      const rest = s.list.filter((m) => m.id !== a.id);
      const known = rest.find((m) => m.id === a.message.id);
      // A fetch may have brought the server's copy already (and claimed nothing): keep the fresher.
      const list = known ? rest : [...rest, a.message];
      return { ...s, list: orderChat(list) };
    }
    case 'page': {
      const byId = new Map(s.list.filter((m) => !m.local).map((m) => [m.id, m]));
      const fresh: ChatMessage[] = [];
      for (const m of a.messages) {
        if (!byId.has(m.id)) fresh.push(m);
        byId.set(m.id, m);
      }
      // Pair: each new message from Joe takes the oldest waiting local with the same text.
      let locals = s.list.filter((m) => m.local);
      for (const m of fresh) {
        if (m.from !== 'joe') continue;
        const i = locals.findIndex((l) => l.text === m.text && l.state === 'sending');
        if (i >= 0) locals = locals.filter((_, k) => k !== i);
      }
      return {
        list: orderChat([...byId.values(), ...locals]),
        more: a.older ? a.messages.length >= PAGE : s.loaded ? s.more : a.messages.length >= PAGE,
        loaded: s.loaded || !a.older,
      };
    }
  }
}

/** The oldest message the hub knows, for `before=`. */
export function oldestId(s: ChatState): string | null {
  const l = s.list.filter((m) => !m.local);
  return l.length ? l[0].id : null;
}

/** The newest message from the controller, to tell that a reply has arrived. */
export function newestReply(l: ChatMessage[]): string | null {
  for (let k = l.length - 1; k >= 0; k--) if (l[k].from === 'controller' && !l[k].local) return l[k].id;
  return null;
}

/** Joe's last message, if it is the last thing he said (the state line goes under it). */
export function lastFromJoe(l: ChatMessage[]): ChatMessage | null {
  for (let k = l.length - 1; k >= 0; k--) if (l[k].from === 'joe') return l[k];
  return null;
}

/** A reply is awaited: his last message went and nothing has answered it yet. */
export function awaiting(l: ChatMessage[]): boolean {
  const m = lastFromJoe(l);
  return !!m && (m.state === 'sent' || m.state === 'delivered' || m.state === 'sending');
}

/** Why a message did not get through, in plain words. */
export function failureWords(code: string, host = 'fyre', max = CHAT_MAX_DEFAULT): string {
  switch (code) {
    case 'no_session':
      return "the controller's session isn't running.";
    case 'not_steerable':
      return "the Bridge can't type into the controller's session.";
    case 'busy':
      return 'an earlier message is still waiting for its reply.';
    case 'not_delivered':
      return 'the session did not take the message within 30 seconds.';
    case 'input_not_empty':
      return "something is typed in the agent's Chat box on " + (host || 'its host') + '. Send or clear it there, then send again.';
    case 'dialog_open':
      return "a dialog is open in the agent's Chat session. Answer it there first.";
    case 'state_changed':
    case 'unknown_state':
      return "the agent's Chat screen was not as expected, so nothing was sent. Try again.";
    case 'refused_prefix':
      return 'messages that start with ! or / are not sent from the Bridge.';
    case 'host_offline':
      return `the agent on ${host || 'its host'} is not connected.`;
    case 'unreachable':
      return 'the hub could not be reached.';
    case 'signed_out':
      return 'you are signed out. Sign in, then send it again.';
    case 'bad_text':
    case 'too_long':
      return `a message must be 1 to ${max.toLocaleString('en-GB')} characters.`;
    case 'off':
      return 'the controller is not set up on this hub.';
    case 'timeout':
      return 'the host did not answer in time.';
    default:
      return code ? `the hub answered "${code}".` : 'the hub did not say why.';
  }
}

/** The state line under Joe's last message. `working`: the controller's session is working. */
export function stateWords(m: ChatMessage, working: boolean, host = 'fyre'): string {
  switch (m.state) {
    case 'sending':
      return 'Sending…';
    case 'sent':
      return 'Sent';
    case 'delivered':
      return working ? 'Working…' : 'Delivered';
    case 'answered':
      return '';
    case 'unanswered':
      return 'No reply after 30 minutes';
    case 'failed':
      return 'Not delivered: ' + failureWords(m.code, host);
  }
}

/** The code of a refused POST (status and body as the person routes answer). */
export function refusalCode(status: number, body: unknown): string {
  const code = isObj(body) ? str(body.error) : '';
  if (status === 0) return 'unreachable';
  if (status === 401) return 'signed_out';
  if (status === 504) return 'timeout';
  return code || `http_${status}`;
}

/** What the composer may send: '' when fine, else why not. */
export function composerProblem(text: string, max = CHAT_MAX_DEFAULT): string {
  if (!text.trim()) return 'empty';
  if (text.length > max) return `Too long by ${(text.length - max).toLocaleString('en-GB')} characters (at most ${max.toLocaleString('en-GB')}).`;
  return '';
}

/** "7,412 of 7,974" near the limit, else ''. */
export function countWords(n: number, max = CHAT_MAX_DEFAULT): string {
  return n >= max - CHAT_COUNT_WITHIN ? `${n.toLocaleString('en-GB')} of ${max.toLocaleString('en-GB')}` : '';
}

/** Enter sends; Shift+Enter (or a composing IME) is a new line. */
export function isSend(e: { key: string; shiftKey?: boolean; isComposing?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean }): boolean {
  return e.key === 'Enter' && !e.shiftKey && !e.isComposing && !e.altKey;
}

// ---- keeping the chat where he left it ----------------------------------------------------------------

export const BOTTOM_SLACK = 48;

export function atBottom(scrollTop: number, scrollHeight: number, clientHeight: number, slack = BOTTOM_SLACK): boolean {
  return scrollHeight - clientHeight - scrollTop <= slack;
}

/**
 * Where to put the scroll after the list changed. `prepended`: an older page came in above.
 * Returns the new scrollTop, or null to leave it.
 */
export function scrollAfter(p: { wasAtBottom: boolean; prepended: boolean; oldTop: number; oldHeight: number; newHeight: number; clientHeight: number; mine?: boolean }): number | null {
  if (p.prepended) return p.oldTop + (p.newHeight - p.oldHeight);
  if (p.wasAtBottom || p.mine) return Math.max(0, p.newHeight - p.clientHeight);
  return null;
}

// ---- activity ------------------------------------------------------------------------------------------

export type Action = 'hello' | 'launch' | 'prompt' | 'interrupt' | 'answer' | 'pause' | 'resume' | 'chat_in' | 'chat_out';

export interface ActivityItem {
  id: string;
  at: string;
  action: string;
  host: string;
  session_id: string;
  target: string;
  outcome: string;
  /** For `limit`: which one (`launches`, `prompts`, `answers`, `open_sessions`). */
  limit: string;
  text: string;
  label: string;
  project: string;
  role: string;
  cwd: string;
  /** For an answer: the option chosen, if any. */
  option: number | null;
  option_label: string;
}

export function parseActivityItem(v: unknown): ActivityItem | null {
  if (!isObj(v)) return null;
  const id = idOf(v.id);
  const action = str(v.action);
  if (!id || !action) return null;
  return {
    id,
    at: str(v.at),
    action,
    host: str(v.host),
    session_id: str(v.session_id),
    target: str(v.target),
    outcome: str(v.outcome) || 'ok',
    limit: str(v.limit),
    text: str(v.text),
    label: str(v.label),
    project: str(v.project),
    role: str(v.role),
    cwd: str(v.cwd),
    option: Number.isInteger(v.option) ? (v.option as number) : null,
    option_label: str(v.option_label),
  };
}

/** `GET /api/controller/activity`: `{"items":[…]}`, newest first. */
export function parseActivityPage(json: unknown): ActivityItem[] {
  const l = isObj(json) && Array.isArray(json.items) ? json.items : [];
  return l.map(parseActivityItem).filter((x): x is ActivityItem => x !== null);
}

/** What the Activity tab lists: what the controller did, and pause/resume. Chat has its own tab. */
/** The option an answer chose, as a line before its text ('' when none). */
export function optionLine(it: Pick<ActivityItem, 'option' | 'option_label'>): string {
  if (it.option === null) return it.option_label ? `Option: ${it.option_label}` : '';
  return `Option ${it.option + 1}${it.option_label ? `: ${it.option_label}` : ''}`;
}

export function shownActivity(l: ActivityItem[]): ActivityItem[] {
  return l.filter((x) => x.action !== 'chat_in' && x.action !== 'chat_out');
}

/** Merge by id, newest first. */
export function mergeActivity(a: ActivityItem[], b: ActivityItem[]): ActivityItem[] {
  const m = new Map<string, ActivityItem>();
  for (const x of [...a, ...b]) m.set(x.id, x);
  return [...m.values()].sort((x, y) => tms(y.at) - tms(x.at) || (Number(y.id) - Number(x.id) || (y.id > x.id ? 1 : y.id < x.id ? -1 : 0)));
}

/** A session as the sentence names it, from the item, else from what the screen knows. */
export interface Known {
  label: string;
  project: string;
  role: string;
  host: string;
}

const folder = (cwd: string) => {
  const p = cwd.split(/[\\/]+/).filter(Boolean);
  return p.length ? p[p.length - 1] : '';
};

function sessionName(it: ActivityItem, k: Known | undefined): string {
  const label = it.label || k?.label || (it.project && it.role ? `${it.project}/${it.role}` : '') || (k?.project && k?.role ? `${k.project}/${k.role}` : '');
  return label || it.project || k?.project || 'a session';
}

const onHost = (it: ActivityItem, k?: Known) => {
  const h = it.host || k?.host;
  return h ? ` on ${h}` : '';
};

/** "Sent a prompt to tintean/dev on pyra". */
export function activitySentence(it: ActivityItem, k?: Known): string {
  switch (it.action) {
    case 'launch': {
      const where = it.project || folder(it.cwd);
      return `Started a session${where ? ` in ${where}` : ''}${onHost(it, k)}`;
    }
    case 'prompt':
      return `Sent a prompt to ${sessionName(it, k)}${onHost(it, k)}`;
    case 'interrupt':
      return `Interrupted ${sessionName(it, k)}${onHost(it, k)}`;
    case 'answer':
      return `Answered a question from ${sessionName(it, k)}${onHost(it, k)}`;
    case 'pause':
      return 'Paused by you';
    case 'resume':
      return 'Resumed by you';
    case 'hello':
      return `Said which session it is${onHost(it, k)}`;
    case 'chat_in':
      return 'You wrote to it from the Bridge';
    case 'chat_out':
      return 'It replied on the Bridge';
    default:
      return `${it.action}${onHost(it, k)}`;
  }
}

const LIMIT_NAME: Record<keyof Limits, string> = {
  launches: 'launches this hour',
  prompts: 'prompts this hour',
  answers: 'answers this hour',
  open_sessions: 'open sessions it started',
};

/** The outcome of a refused act in words; '' when it went through. */
export function outcomeWords(it: Pick<ActivityItem, 'outcome' | 'limit'>, limits?: Limits): string {
  switch (it.outcome) {
    case '':
    case 'ok':
    case 'sent':
    case 'queued':
    case 'interrupted':
    case 'answered':
    case 'started':
      return '';
    case 'paused':
      return 'Refused: you had paused it.';
    case 'limit': {
      const k = it.limit as keyof Limits;
      const name = LIMIT_NAME[k] ?? (it.limit ? it.limit.replace(/_/g, ' ') : 'acts');
      const n = limits?.[k];
      return `Refused: over the limit of ${name}${typeof n === 'number' ? ` (${n})` : ''}.`;
    }
    case 'not_allowed':
      return 'Refused: not allowed.';
    case 'mode_not_allowed':
      return 'Refused: that permission mode is not allowed for the controller.';
    case 'self':
      return 'Refused: it cannot prompt or interrupt its own session.';
    case 'not_pending':
      return 'Refused: the question was no longer waiting.';
    case 'wrong_host':
      return 'Refused: not the controller host.';
    case 'not_found':
      return 'Refused: the session or question was gone.';
    case 'not_steerable':
      return 'Refused: the Bridge cannot steer that session.';
    case 'host_offline':
      return "Refused: that host's agent was not connected.";
    case 'busy':
      return 'Refused: the session was busy.';
    case 'no_effect':
      return 'Nothing to interrupt.';
    case 'failed':
    case 'not_delivered':
      return 'Not delivered.';
    default:
      return `Refused: ${it.outcome.replace(/_/g, ' ')}.`;
  }
}

// ---- limits ----------------------------------------------------------------------------------------------

/** "Launches 2 of 6 this hour", … Only the ones the hub states a limit for. */
export function limitLines(c: ControllerInfo): { key: keyof Limits; text: string; full: boolean }[] {
  if (c.state !== 'on') return [];
  const rows: [keyof Limits, string, string][] = [
    ['launches', 'Launches', ' this hour'],
    ['prompts', 'Prompts', ' this hour'],
    ['answers', 'Answers', ' this hour'],
    ['open_sessions', 'Open sessions', ''],
  ];
  const out: { key: keyof Limits; text: string; full: boolean }[] = [];
  for (const [k, name, tail] of rows) {
    const lim = c.limits[k];
    if (lim === null) continue;
    const used = c.used[k] ?? 0;
    out.push({ key: k, text: `${name} ${used} of ${lim}${tail}`, full: used >= lim });
  }
  return out;
}

// ---- marks elsewhere on the screen ------------------------------------------------------------------------

/** A timeline item done by the controller, in the ribbon's words; null when it is not one. */
export function controllerPhrase(it: { by?: unknown; kind: string; to_status: string; action?: unknown }): string | null {
  if (it.by !== 'controller') return null;
  const interrupted = it.action === 'interrupt' || (it.action !== 'prompt' && (it.to_status === 'interrupted' || it.kind !== 'working'));
  return interrupted ? 'Controller: interrupted' : 'Controller: sent a prompt';
}

// ---- a question the controller answered (on the asking session's card) -----------------------------------

export interface CtlAnswer {
  id: string;
  question: string;
  answer: { text: string; option: number | null; option_label: string };
  at: string;
}

/** A session's `answered_by_controller`, or null. */
export function parseCtlAnswer(v: unknown): CtlAnswer | null {
  if (!isObj(v) || !idOf(v.id) || typeof v.question !== 'string' || !isObj(v.answer)) return null;
  const a = v.answer;
  return {
    id: idOf(v.id),
    question: v.question,
    answer: { text: str(a.text), option: Number.isInteger(a.option) ? (a.option as number) : null, option_label: str(a.option_label) },
    at: str(v.at),
  };
}

/** The answer in words: the option chosen, then the words. */
export function ctlAnswerWords(a: CtlAnswer): string {
  const opt = a.answer.option !== null ? a.answer.option_label || `Option ${a.answer.option + 1}` : '';
  return [opt, a.answer.text].filter(Boolean).join(' · ');
}
