// Transcript items (docs/PHASE1.md 11.4) and the paging rules of the transcript
// drawer. Pure. Every text here is untrusted and is only ever rendered as text.

export type TxRole = 'user' | 'assistant' | 'tool' | 'system';
export type TxKind = 'text' | 'tool_use' | 'tool_result' | 'other';

export interface TxItem {
  i: number;
  ts: string;
  role: TxRole;
  kind: TxKind;
  tool: string;
  text: string;
  truncated: boolean;
}

export interface TxPage {
  found: boolean;
  items: TxItem[];
  /** The last line covered (the agent's `next`): pass as `after` for what follows. */
  next: number | null;
  /** More lines exist after `next` right now; null when the hub does not say (it may not relay it). */
  more: boolean | null;
  /** The first line covered, to pass as `before`; null when the hub does not say. */
  first: number | null;
}

export const PAGE = 200;
export const POLL_MS = 3000;

const ROLES = new Set(['user', 'assistant', 'tool', 'system']);
const KINDS = new Set(['text', 'tool_use', 'tool_result', 'other']);

function item(v: unknown): TxItem | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.i !== 'number' || !Number.isFinite(o.i)) return null;
  return {
    i: o.i,
    ts: typeof o.ts === 'string' ? o.ts : '',
    role: ROLES.has(o.role as string) ? (o.role as TxRole) : 'system',
    kind: KINDS.has(o.kind as string) ? (o.kind as TxKind) : 'other',
    tool: typeof o.tool === 'string' ? o.tool : '',
    text: typeof o.text === 'string' ? o.text : '',
    truncated: o.truncated === true,
  };
}

/** Read a transcript response; tolerant of missing fields. */
export function parsePage(json: unknown): TxPage {
  const o = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  const items = Array.isArray(o.items) ? (o.items.map(item).filter(Boolean) as TxItem[]) : [];
  const int = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    found: o.found !== false,
    items,
    next: int(o.next),
    more: typeof o.more === 'boolean' ? o.more : null,
    first: int(o.first),
  };
}

/** Ask again at once for what follows? The hub's `more` when it sends it, else "the page was full". */
export function followOn(page: TxPage, limit = PAGE): boolean {
  if (!page.items.length) return false;
  return page.more ?? page.items.length >= limit;
}

/** Identity of an item: one line of the file can give several items (text, then a tool call). */
export function itemKey(it: TxItem): string {
  return `${it.i}\u0000${it.kind}\u0000${it.tool}\u0000${it.text.length}\u0000${it.text.slice(0, 64)}`;
}

/** Merge pages: no duplicates, ordered by `i` (items of one line keep their order). */
export function mergeItems(a: TxItem[], b: TxItem[]): TxItem[] {
  const seen = new Set<string>();
  const out: TxItem[] = [];
  for (const it of [...a, ...b]) {
    const k = itemKey(it);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(it);
  }
  // Array.prototype.sort is stable, so same-line items stay in arrival order.
  return out.sort((x, y) => x.i - y.i);
}

export function lastI(items: TxItem[]): number | null {
  return items.length ? items[items.length - 1].i : null;
}

export function firstI(items: TxItem[]): number | null {
  return items.length ? items[0].i : null;
}

/** Query for the first load, for following new items, and for "Load earlier". */
export function firstQuery(limit = PAGE): string {
  return `?limit=${limit}`;
}
export function afterQuery(after: number, limit = PAGE): string {
  return `?after=${after}&limit=${limit}`;
}
export function earlierQuery(before: number, limit = PAGE): string {
  return `?before=${before}&limit=${limit}`;
}

/**
 * After the newest page (no `after`, no `before`): is there more before it? The hub's `first`
 * when it sends it (lines are numbered from 1), else "the page was full".
 */
export function moreBefore(page: TxPage, limit = PAGE): boolean {
  if (page.first !== null) return page.first > 1;
  return page.items.length >= limit;
}

/** Where "Load earlier" asks from: the first line covered, else the first item's line. */
export function beforeCursor(page: TxPage | null, items: TxItem[]): number | null {
  return page?.first ?? firstI(items);
}

/**
 * After a "Load earlier" request for items before `before`: keep only items that really are
 * earlier (a hub that ignores `before` sends the newest page again), and say whether to keep
 * offering "Load earlier".
 */
export function earlierResult(page: TxPage, before: number, limit = PAGE): { items: TxItem[]; more: boolean; unsupported: boolean } {
  const items = page.items.filter((x) => x.i < before);
  // A hub that drops `before` answers with the newest page again: nothing in it is earlier.
  const unsupported = page.items.length > 0 && items.length === 0;
  const more = unsupported ? false : page.first !== null ? page.first > 1 : items.length >= limit;
  return { items, more, unsupported };
}

/** Items worth a line on screen: unknown shapes carry no text and are skipped. */
export function shown(items: TxItem[]): TxItem[] {
  return items.filter((x) => x.text.trim() !== '' || x.kind === 'tool_use');
}

/** Long text is clamped with "show more": by characters or by lines. */
export function clampable(it: TxItem): boolean {
  const lim = it.role === 'tool' || it.kind !== 'text' ? { chars: 240, lines: 3 } : { chars: 900, lines: 12 };
  if (it.text.length > lim.chars) return true;
  let n = 0;
  for (let p = it.text.indexOf('\n'); p >= 0; p = it.text.indexOf('\n', p + 1)) if (++n >= lim.lines) return true;
  return false;
}

/** Who said it, as a short label. */
export function speaker(it: TxItem): string {
  if (it.kind === 'tool_use') return it.tool || 'tool';
  if (it.kind === 'tool_result') return it.tool ? `${it.tool} result` : 'result';
  if (it.role === 'user') return 'you';
  if (it.role === 'assistant') return 'assistant';
  if (it.role === 'tool') return it.tool || 'tool';
  return 'system';
}

/** A plain-words message for a failed transcript request. */
export function txErrorWords(status: number, body: unknown, host: string): string {
  const err = body && typeof body === 'object' ? String((body as Record<string, unknown>).error ?? '') : '';
  if (status === 0) return 'Could not reach the hub.';
  const on = host || 'this host';
  if (status === 503 && err === 'busy') return `The agent on ${on} is busy. Try again in a moment.`;
  if (status === 503 && (err === 'agent_offline' || !err)) return `The agent on ${on} is not connected.`;
  if (status === 403 && err === 'sign_in_required') return 'Transcripts need sign-in, and sign-in is turned off on this hub.';
  if (status === 403 && err === 'not_allowed') return `The agent on ${on} does not allow transcripts.`;
  if (status === 400) return 'This session has no transcript the agent can look up.';
  if (status === 502) return `The agent on ${on} could not read the transcript${err ? ` (${err})` : ''}.`;
  if (status === 403) return 'The hub refused to show this transcript.';
  if (status === 404) return 'The hub no longer knows this session.';
  if (status === 504 || err === 'timeout' || err === 'agent_timeout') return `The agent on ${on} did not answer in time.`;
  return `The hub answered ${status}${err ? ` (${err})` : ''}.`;
}

/** Local HH:MM for an item, or "" when the time is unknown. */
export function itemClock(ts: string): string {
  const v = Date.parse(ts);
  if (!Number.isFinite(v)) return '';
  const d = new Date(v);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}
