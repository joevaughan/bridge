// Phase 2.1: approving, denying and answering on cards (docs/PHASE2.md sections 3.3, 4, 5).
// Pure: parsing the request, showing untrusted input exactly, building the decision body,
// the answers map, and the two-press keyboard rule. No DOM here.

export interface Suggestion {
  index: number;
  kind: 'rule' | 'directory';
  text: string;
}

export interface QOption {
  label: string;
  description: string;
}

export interface Question {
  question: string;
  header: string;
  options: QOption[];
  multiSelect: boolean;
}

export interface DecisionRequest {
  id: string;
  tool: string;
  agent: { id: string; type: string } | null;
  input: unknown;
  suggestions: Suggestion[];
  can_always: boolean;
  questions: Question[] | null;
  state: 'pending' | 'delivered';
  since: string;
}

export interface Decision {
  behavior: 'allow' | 'deny';
  always: number | null;
  answers: Record<string, string> | null;
  message: string | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const s = (v: unknown) => (typeof v === 'string' ? v : '');

export function parseQuestions(v: unknown): Question[] | null {
  if (!Array.isArray(v)) return null;
  const out: Question[] = [];
  for (const q of v) {
    if (!isObj(q) || typeof q.question !== 'string') return null;
    const options = Array.isArray(q.options)
      ? q.options.filter(isObj).map((o) => ({ label: s(o.label), description: s(o.description) })).filter((o) => o.label !== '')
      : [];
    out.push({ question: q.question, header: s(q.header), options, multiSelect: q.multiSelect === true });
  }
  return out.length ? out : null;
}

/** A session's `request` as the screen uses it, or null when it is not one. Untrusted: shape only. */
export function parseRequest(v: unknown): DecisionRequest | null {
  if (!isObj(v) || typeof v.id !== 'string' || !v.id || typeof v.tool !== 'string') return null;
  const suggestions: Suggestion[] = Array.isArray(v.suggestions)
    ? v.suggestions
        .filter(isObj)
        .filter((x) => Number.isInteger(x.index) && typeof x.text === 'string' && (x.kind === 'rule' || x.kind === 'directory'))
        .map((x) => ({ index: x.index as number, kind: x.kind as Suggestion['kind'], text: x.text as string }))
    : [];
  const agent = isObj(v.agent) && (typeof v.agent.id === 'string' || typeof v.agent.type === 'string') ? { id: s(v.agent.id), type: s(v.agent.type) } : null;
  return {
    id: v.id,
    tool: v.tool,
    agent,
    input: v.input,
    suggestions,
    can_always: v.can_always === true && suggestions.length > 0,
    questions: parseQuestions(v.questions) ?? (v.tool === 'AskUserQuestion' && isObj(v.input) ? parseQuestions(v.input.questions) : null),
    state: v.state === 'delivered' ? 'delivered' : 'pending',
    since: s(v.since),
  };
}

// ---- showing untrusted text exactly ---------------------------------------------------

export type Seg = { t: 'text'; v: string } | { t: 'esc'; v: string; title: string };

/** Characters that could hide or reorder what is shown: control, bidirectional, invisible. */
const NAMES: Record<number, string> = {
  0x1b: 'escape (ANSI)', 0x0d: 'carriage return', 0x08: 'backspace', 0x07: 'bell', 0x00: 'null', 0x7f: 'delete',
  0x061c: 'Arabic letter mark', 0x200b: 'zero-width space', 0x200c: 'zero-width non-joiner', 0x200d: 'zero-width joiner',
  0x200e: 'left-to-right mark', 0x200f: 'right-to-left mark', 0x2028: 'line separator', 0x2029: 'paragraph separator',
  0x202a: 'left-to-right embedding', 0x202b: 'right-to-left embedding', 0x202c: 'pop directional formatting',
  0x202d: 'left-to-right override', 0x202e: 'right-to-left override', 0x2060: 'word joiner',
  0x2066: 'left-to-right isolate', 0x2067: 'right-to-left isolate', 0x2068: 'first strong isolate',
  0x2069: 'pop directional isolate', 0xfeff: 'zero-width no-break space', 0x00ad: 'soft hyphen',
};

export function isHidden(cp: number): boolean {
  return (
    (cp < 0x20 && cp !== 0x0a && cp !== 0x09) || // C0 controls except newline and tab
    (cp >= 0x7f && cp <= 0x9f) || // DEL and C1 controls
    cp === 0x00ad || cp === 0x034f || cp === 0x061c || cp === 0x115f || cp === 0x1160 ||
    cp === 0x17b4 || cp === 0x17b5 || (cp >= 0x180b && cp <= 0x180f) ||
    (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x2028 && cp <= 0x202e) || (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0x3164 || (cp >= 0xfe00 && cp <= 0xfe0f) || cp === 0xfeff || cp === 0xffa0 || (cp >= 0xfff9 && cp <= 0xfffb) ||
    (cp >= 0xe0000 && cp <= 0xe007f) || (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

export function escToken(cp: number): string {
  if (cp <= 0xff) return '\\x' + cp.toString(16).toUpperCase().padStart(2, '0');
  if (cp <= 0xffff) return '\\u' + cp.toString(16).toUpperCase().padStart(4, '0');
  return '\\u{' + cp.toString(16).toUpperCase() + '}';
}

/** Split text into plain runs and visible tokens for every hidden character. */
export function segments(text: string): Seg[] {
  const out: Seg[] = [];
  let run = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0) as number;
    if (isHidden(cp)) {
      if (run) out.push({ t: 'text', v: run });
      run = '';
      out.push({ t: 'esc', v: escToken(cp), title: NAMES[cp] ?? 'invisible or control character' });
    } else run += ch;
  }
  if (run) out.push({ t: 'text', v: run });
  return out;
}

/** How many hidden characters a text holds (to say so above the command). */
export function hiddenCount(text: string): number {
  let n = 0;
  for (const ch of text) if (isHidden(ch.codePointAt(0) as number)) n++;
  return n;
}

/** Text with hidden characters as their tokens: for labels and titles where spans cannot go. */
export function visible(text: string): string {
  return segments(text)
    .map((x) => x.v)
    .join('');
}

// ---- what the request wants -----------------------------------------------------------

export type Shown =
  | { kind: 'command'; command: string; description: string }
  | { kind: 'file'; path: string; label: string; preview: string; more: number; diff: { del: string; add: string; more: number } | null; description: string }
  | { kind: 'url'; url: string; prompt: string; description: string }
  | { kind: 'json'; json: string; description: string };

const PREVIEW_LINES = 10;

function firstLines(text: string, n: number): { text: string; more: number } {
  const lines = text.split('\n');
  return { text: lines.slice(0, n).join('\n'), more: Math.max(0, lines.length - n) };
}

/** What the card shows for a tool's input. */
export function summarise(tool: string, input: unknown): Shown {
  const o = isObj(input) ? input : {};
  const description = s(o.description);
  const json = (): Shown => ({ kind: 'json', json: safeJson(input), description });
  switch (tool) {
    case 'Bash':
    case 'BashOutput':
    case 'PowerShell':
      return typeof o.command === 'string' ? { kind: 'command', command: o.command, description } : json();
    case 'Write': {
      if (typeof o.file_path !== 'string') return json();
      const p = firstLines(s(o.content), PREVIEW_LINES);
      return { kind: 'file', path: o.file_path, label: 'Write file', preview: p.text, more: p.more, diff: null, description };
    }
    case 'Edit': {
      if (typeof o.file_path !== 'string') return json();
      const del = firstLines(s(o.old_string), 6);
      const add = firstLines(s(o.new_string), 6);
      return { kind: 'file', path: o.file_path, label: o.replace_all === true ? 'Edit file, every match' : 'Edit file', preview: '', more: 0, diff: { del: del.text, add: add.text, more: del.more + add.more }, description };
    }
    case 'MultiEdit': {
      if (typeof o.file_path !== 'string') return json();
      const edits = Array.isArray(o.edits) ? o.edits.filter(isObj) : [];
      const first = edits[0] ?? {};
      const del = firstLines(s(first.old_string), 4);
      const add = firstLines(s(first.new_string), 4);
      return { kind: 'file', path: o.file_path, label: `Edit file, ${edits.length} change${edits.length === 1 ? '' : 's'}`, preview: '', more: 0, diff: { del: del.text, add: add.text, more: del.more + add.more + Math.max(0, edits.length - 1) }, description };
    }
    case 'NotebookEdit': {
      const path = s(o.notebook_path);
      if (!path) return json();
      const p = firstLines(s(o.new_source), PREVIEW_LINES);
      return { kind: 'file', path, label: 'Notebook edit', preview: p.text, more: p.more, diff: null, description };
    }
    case 'Read':
      return typeof o.file_path === 'string' ? { kind: 'file', path: o.file_path, label: 'Read file', preview: '', more: 0, diff: null, description } : json();
    case 'WebFetch':
      return typeof o.url === 'string' ? { kind: 'url', url: o.url, prompt: s(o.prompt), description } : json();
    default:
      return json();
  }
}

export function safeJson(v: unknown): string {
  try {
    const out = JSON.stringify(v, null, 2);
    return out === undefined ? String(v) : out;
  } catch {
    return String(v);
  }
}

// ---- the decision ------------------------------------------------------------------------

export const MESSAGE_MAX = 1000;
export const ANSWER_MAX = 2000;

export function allowBody(): Decision {
  return { behavior: 'allow', always: null, answers: null, message: null };
}

/** Always for this session: only an index the request offered, only when it may. */
export function alwaysBody(req: Pick<DecisionRequest, 'suggestions' | 'can_always'>, index: number): Decision | null {
  if (!req.can_always || !req.suggestions.some((x) => x.index === index)) return null;
  return { behavior: 'allow', always: index, answers: null, message: null };
}

export function denyBody(reason: string): Decision {
  const m = reason.trim().slice(0, MESSAGE_MAX);
  return { behavior: 'deny', always: null, answers: null, message: m || null };
}

export function answersBody(answers: Record<string, string>): Decision {
  return { behavior: 'allow', always: null, answers, message: null };
}

/**
 * The answers map of section 3.3: key = question text; value = typed text if any, else the
 * chosen label, or several labels joined with ", " (in the options' order) for multiSelect.
 * Null while any question is unanswered.
 */
export function answersMap(questions: Question[], chosen: string[][], typed: string[]): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const own = (typed[i] ?? '').trim().slice(0, ANSWER_MAX);
    const picked = q.options.map((o) => o.label).filter((l) => (chosen[i] ?? []).includes(l));
    const value = own || (q.multiSelect ? picked.join(', ') : picked[0] ?? '');
    if (!value) return null;
    out[q.question] = value;
  }
  return out;
}

/** One click on an option answers at once only for a single single-choice question. */
export function oneClick(questions: Question[]): boolean {
  return questions.length === 1 && !questions[0].multiSelect;
}

// ---- keyboard: A then A, D then D ------------------------------------------------------

export const ARM_MS = 3000;

export interface Armed {
  key: 'a' | 'd' | null;
  at: number;
}

export const DISARMED: Armed = { key: null, at: 0 };

/** One key press on a focused request card. A single press arms; the same key again within 3 s fires. */
export function press(state: Armed, key: string, now: number): { state: Armed; fire: 'allow' | 'deny' | null } {
  const k = key.toLowerCase();
  if (k !== 'a' && k !== 'd') return { state: DISARMED, fire: null };
  if (state.key === k && now - state.at <= ARM_MS) return { state: DISARMED, fire: k === 'a' ? 'allow' : 'deny' };
  return { state: { key: k, at: now }, fire: null };
}

export function stillArmed(state: Armed, now: number): boolean {
  return state.key !== null && now - state.at <= ARM_MS;
}

// ---- answers from the hub --------------------------------------------------------------

export type Outcome = { kind: 'sent' } | { kind: 'final'; text: string } | { kind: 'failed'; text: string } | { kind: 'signin' };

export function outcome(status: number, body: unknown): Outcome {
  if (status === 200) return { kind: 'sent' };
  if (status === 410) return { kind: 'final', text: 'Already answered at the terminal.' };
  if (status === 409) return { kind: 'final', text: 'Already decided.' };
  if (status === 401) return { kind: 'signin' };
  const err = isObj(body) ? s(body.error) : '';
  if (status === 0) return { kind: 'failed', text: 'Could not reach the hub.' };
  if (status === 404) return { kind: 'failed', text: 'The hub no longer knows this request.' };
  if (status === 403) return { kind: 'failed', text: `The hub refused the decision${err ? ` (${err})` : ''}.` };
  return { kind: 'failed', text: `The hub answered ${status}${err ? ` (${err})` : ''}.` };
}
