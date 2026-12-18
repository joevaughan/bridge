// Pure helpers that turn API data into what the screen shows. No DOM here.
import { controllerPhrase } from './controller';
import type { HostAgent, HostSeen, Session, TimelineItem } from './types';
import { isBlockingStatus } from './visual';
import { waitsOnYou } from './reports';

export const HOSTS_ALWAYS = ['fyre', 'pyra', 'feng'];
export const HOST_UP_MS = 15 * 60 * 1000;
export const RIBBON_WINDOW_MS = 60 * 60 * 1000;

const t = (iso: string | null | undefined) => {
  const v = Date.parse(String(iso ?? ''));
  return Number.isFinite(v) ? v : 0;
};

export function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return s + ' s';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' min';
  const h = Math.floor(m / 60);
  if (h < 24) return h + ' h ' + String(m % 60).padStart(2, '0') + ' min';
  return Math.floor(h / 24) + ' d ' + (h % 24) + ' h';
}

export function elapsedSince(iso: string | null | undefined, now: number): string {
  return fmtElapsed(now - t(iso));
}

/** Local wall-clock HH:MM for ribbon chips. */
export function clock(iso: string): string {
  const d = new Date(t(iso));
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

/** Display name of the session's project: the registry name, else the Phase 0 project. */
export function projectName(s: Pick<Session, 'project_name' | 'project' | 'id'>): string {
  return s.project_name || s.project || s.id.slice(0, 8);
}

export function roleName(s: Pick<Session, 'role'>): string {
  return s.role || 'session';
}

/** `project · role` as on the Phase 0 page. */
export function who(s: Pick<Session, 'project_name' | 'project' | 'id' | 'role'>): string {
  const p = projectName(s);
  return s.role ? p + ' · ' + s.role : p;
}

/** Single-quote for a POSIX shell. */
export function shq(str: string): string {
  return "'" + String(str).replace(/'/g, "'\\''") + "'";
}

/** The copyable attach hint (Phase 0 rule: a label exists and the host is not fyre). */
export function attachCommand(s: Pick<Session, 'label' | 'host'>): string {
  return s.label && s.host !== 'fyre' ? 'tmux attach -t ' + shq('=' + s.label) : '';
}

/** Card headline, worded as the Phase 0 page. */
export function headline(s: Pick<Session, 'status' | 'need_kind' | 'need_tool' | 'detail'>): string {
  if (s.status === 'needs_permission') {
    const tool = s.need_tool || (/^([^:\s]{1,60}):/.exec(s.detail || '') || [])[1] || '';
    return tool ? 'Permission: ' + tool : 'Permission needed';
  }
  if (s.status === 'needs_input') {
    if (s.need_kind === 'plan') return 'Plan ready for approval';
    if (s.need_kind === 'question') return 'Asked you a question';
    return 'Needs input';
  }
  return 'Finished';
}

/** Blocking: waiting on you. A pending request (2.1) is waiting on you whatever the status says. */
export function isBlocking(s: Session): boolean {
  return !s.stale && (isBlockingStatus(s.status) || waitsOnYou(s));
}

export { waitsOnYou };

export interface Lanes {
  /** Blocking, oldest first. */
  needs: Session[];
  /** Finished (`done`), oldest first. */
  turn: Session[];
  /** Working and ready, then stale sessions last. */
  working: Session[];
  /** Every open session (not `ended`). */
  open: Session[];
  counts: { blocking: number; yourTurn: number; working: number };
}

export function lanes(sessions: Session[]): Lanes {
  const open = sessions.filter((s) => s.status !== 'ended');
  const byAsc = (k: 'status_since' | 'started_at') => (a: Session, b: Session) => t(a[k]) - t(b[k]) || a.id.localeCompare(b.id);
  const needs = open.filter(isBlocking).sort(byAsc('status_since'));
  // 2.3: interrupted from the Bridge counts as your turn, as the hub counts it.
  const turn = open.filter((s) => !s.stale && !waitsOnYou(s) && (s.status === 'done' || s.status === 'interrupted')).sort(byAsc('status_since'));
  const live = open.filter((s) => !s.stale && !waitsOnYou(s) && (s.status === 'working' || s.status === 'ready')).sort(byAsc('started_at'));
  const stale = open.filter((s) => s.stale).sort((a, b) => t(b.last_event_at) - t(a.last_event_at));
  return {
    needs,
    turn,
    working: [...live, ...stale],
    open,
    counts: { blocking: needs.length, yourTurn: turn.length, working: live.filter((s) => s.status === 'working').length },
  };
}

/** The beacon line beneath YOU. */
export function waitingLine(blocking: number, yourTurn: number): string {
  const n = blocking + yourTurn;
  return n === 0 ? 'All clear. Nothing is waiting on you.' : `${n} waiting, ${blocking} blocking`;
}

/** Row text for the Working lane. */
export function rowWhat(s: Session): string {
  if (s.stale) return 'stale · no events for 12 h+';
  if (s.status === 'interrupted') return 'Interrupted from the Bridge';
  return s.last_prompt || s.title || (s.status === 'ready' ? 'started, no prompt yet' : '');
}

export interface HostDot {
  host: string;
  up: boolean;
  /** Age text when not up: "3 h 05 min" or "never". */
  age: string;
  label: string;
  /** The agent reported a Node below the floor (1.4): show the caution mark. */
  nodeLow: boolean;
}

/** The Node policy's floor (CONTRACT.md 5), as the hub's `node_ok` uses it. */
export const NODE_FLOOR = '26.15.0';

/**
 * The Node part of a host's tooltip (1.4): "Node 26.15.0", "Node 26.15.0 in Electron 45.7.0",
 * "Node 24.1.0 is below 26.15.0". `system_node` is preferred over `node`. "" when unknown.
 */
export function nodeNote(a: HostAgent | undefined): string {
  if (!a) return '';
  const v = (a.system_node || a.node || '').replace(/^v/, '');
  const rt = a.runtime && a.runtime.name && a.runtime.name.toLowerCase() !== 'node' ? `${a.runtime.name}${a.runtime.version ? ' ' + a.runtime.version.replace(/^v/, '') : ''}` : '';
  if (!v) return rt ? `in ${rt}` : '';
  if (a.node_ok === false) return `Node ${v} is below ${NODE_FLOOR}` + (rt ? ` (in ${rt})` : '');
  return `Node ${v}` + (rt ? ` in ${rt}` : '');
}

/** The drawer chip's title from the host's terminal kind (1.4); "" when unknown. */
export function terminalKindTitle(kind: string | undefined): string {
  return kind === 'tmux' ? 'tmux session' : kind === 'shell' ? 'shell terminal' : '';
}

/**
 * The agent part of a host's tooltip (1.3): "agent connected · v0.1.0" or "no agent".
 * `agents` null means the hub reports no agents at all (older hub): say nothing.
 */
export function agentNote(host: string, agents: Record<string, HostAgent> | null | undefined): string {
  if (!agents) return '';
  const a = agents[host];
  if (!a || !a.connected) return 'no agent';
  const base = a.version ? `agent connected · v${a.version.replace(/^v/, '')}` : 'agent connected';
  const node = nodeNote(a);
  return node ? `${base} · ${node}` : base;
}

/** Per-host dots: fyre, pyra and feng always, plus any other host heard of. */
export function hostDots(hosts: HostSeen[], sessions: Session[], now: number, agents: Record<string, HostAgent> | null = null): HostDot[] {
  const seen = new Map<string, number>();
  const shared = new Set<string>();
  const note = (h: string, ms: number) => {
    if (!h || !ms) return;
    if (!seen.has(h) || (seen.get(h) ?? 0) < ms) seen.set(h, ms);
  };
  for (const h of hosts) {
    note(h.host, t(h.last_seen));
    if (h.token === 'shared') shared.add(h.host);
  }
  for (const s of sessions) note(s.host, t(s.last_event_at));
  const names = [...HOSTS_ALWAYS, ...[...seen.keys()].filter((h) => !HOSTS_ALWAYS.includes(h)).sort()];
  return names.map((host) => {
    const ms = seen.get(host);
    const up = !!ms && now - ms < HOST_UP_MS;
    const age = ms ? fmtElapsed(now - ms) : 'never';
    const base = up ? `${host}: active, last heard ${age} ago` : ms ? `${host}: last heard ${age} ago` : `${host}: never heard from`;
    const withToken = shared.has(host) ? `${base}, shared token` : base;
    const agent = agentNote(host, agents);
    const label = agent ? `${withToken} · ${agent}` : withToken;
    return { host, up, age: up ? '' : age, label, nodeLow: !!agents?.[host]?.connected && agents[host].node_ok === false };
  });
}

/**
 * Ribbon: the last hour of the timeline, oldest first. A `working` item is shown
 * only when the previous item for the same session is `asked` or `finished`
 * (that is, you answered). `all` may be in any order and may hold older items,
 * which are used for that rule but not shown.
 */
export function ribbonItems(all: TimelineItem[], now: number, windowMs = RIBBON_WINDOW_MS): TimelineItem[] {
  const sorted = [...all].sort((a, b) => a.id - b.id);
  const prev = new Map<string, TimelineItem>();
  const out: TimelineItem[] = [];
  for (const it of sorted) {
    const before = prev.get(it.session_id);
    prev.set(it.session_id, it);
    if (now - t(it.ts) > windowMs) continue;
    // 4.1: what the controller did always shows.
    if (it.kind === 'working' && it.by !== 'controller' && !(before && (before.kind === 'asked' || before.kind === 'finished'))) continue;
    out.push(it);
  }
  return out;
}

/** Phrase for a ribbon chip, built from kind, role and summary. */
export function ribbonPhrase(it: TimelineItem): string {
  const ctl = controllerPhrase(it);
  if (ctl) return ctl;
  const actor = it.role ? cap(it.role) : it.project_name || it.project || 'A session';
  const tail = (s: string) => (it.summary ? `${s}: ${it.summary}` : s);
  switch (it.kind) {
    case 'started':
      return `${actor} started`;
    case 'working':
      return tail(`${actor} resumed`);
    case 'asked':
      return tail(`${actor} asked`);
    case 'finished':
      return tail(`${actor} finished`);
    case 'ended':
      return it.summary ? `${actor} ended (${it.summary})` : `${actor} ended`;
    case 'dismissed':
      return `${actor} dismissed`;
    case 'interrupted':
      // 4.1: an interrupt from the Bridge is on the timeline; a person's reads like the card does.
      return `${actor} interrupted from the Bridge`;
    default:
      return tail(actor);
  }
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** A DOM id for a session's card, safe for any session id. */
export function cardDomId(sessionId: string): string {
  return 's-' + sessionId.replace(/[^A-Za-z0-9_-]/g, (c) => '_' + c.charCodeAt(0).toString(16));
}

/** Merge timeline items by id, newest kept, sorted by id. */
export function mergeTimeline(a: TimelineItem[], b: TimelineItem[], keep = 400): TimelineItem[] {
  const m = new Map<number, TimelineItem>();
  for (const it of a) m.set(it.id, it);
  for (const it of b) if (it && typeof it.id === 'number') m.set(it.id, it);
  return [...m.values()].sort((x, y) => x.id - y.id).slice(-keep);
}
