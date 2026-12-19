// Connection to the hub: GET /api/registry, GET /api/timeline, then the SSE
// stream at /api/events (state, timeline, registry). Reconnects by itself and
// reports a visible disconnected state, as the Phase 0 page does.
import { useEffect, useRef, useState } from 'preact/hooks';
import type { HostAgent, HostCaps, HostSeen, Registry, Session, StateEvent, TimelineItem } from './types';
import { parseLaunch, type Launch } from './steer';
import { parseReviewEvent, parseSessionReview, type ReviewEvent } from './review';
import { mergeTimeline } from './model';
import { parseCtlAnswer } from './controller';
import { parseSent } from './attach';
import { fetchMe, unauthorized } from './auth';
import { parseRequest } from './decide';
import { parseAsk, parseReportEvent, parseSessionReport, type Report } from './reports';

export interface HubState {
  /** A state event has arrived at least once. */
  got: boolean;
  connected: boolean;
  /** When the last state event arrived (ms), for "data 2 min old". */
  lastAt: number;
  sessions: Session[];
  hosts: HostSeen[];
  registry: Registry | null;
  /** The registry request itself failed (network or HTTP), distinct from registry.error. */
  registryFetchError: string | null;
  timeline: TimelineItem[];
  /** Per-host token kind from /api/hosts (1.2), for hosts the state event does not describe. */
  hostTokens: Record<string, string>;
  /**
   * Per-host agent from /api/hosts (1.3). null when no host carries an `agent` field
   * (an older hub, or no agent ever connected): the screen then says nothing about agents.
   */
  hostAgents: Record<string, HostAgent> | null;
  /** The hub's own counts from the last state event (2.2: they include questions and blocked reports). */
  counts: { blocking: number; yourTurn: number; working: number } | null;
  /** 2.3: what each host lets the Bridge do; null when no host reports `can` (an older hub). */
  hostCaps: Record<string, HostCaps> | null;
  /** 2.3: the latest `launch` event and a counter that changes with each one. */
  liveLaunch: Launch | null;
  launchSeq: number;
  /** The latest `report` event (2.2) and a counter that changes with each one. */
  liveReport: Report | null;
  liveSeq: number;
  /** 3.1: the latest `review` event and a counter that changes with each one. */
  liveReview: ReviewEvent | null;
  reviewSeq: number;
  /** The id in the latest `report_gone` event (a report was dismissed, here or on another page) and its counter. */
  goneReport: string;
  goneSeq: number;
  /** 4.1: counters that change with each SSE `controller` (state changed) and `chat` event. */
  controllerSeq: number;
  chatSeq: number;
  /** 4.1b: changes with each SSE `attachment` event (a session fetched one). */
  attachmentSeq: number;
  /** The hub answered 401 and sign-in is not in use: the page needs ?token= once (older hubs). */
  authNeeded: boolean;
}

const INITIAL: HubState = {
  got: false,
  connected: false,
  lastAt: 0,
  sessions: [],
  hosts: [],
  registry: null,
  registryFetchError: null,
  timeline: [],
  hostTokens: {},
  hostAgents: null,
  counts: null,
  hostCaps: null,
  liveLaunch: null,
  launchSeq: 0,
  liveReport: null,
  liveSeq: 0,
  liveReview: null,
  reviewSeq: 0,
  goneReport: '',
  goneSeq: 0,
  controllerSeq: 0,
  chatSeq: 0,
  attachmentSeq: 0,
  authNeeded: false,
};

function isArr<T>(v: unknown): v is T[] {
  return Array.isArray(v);
}

function asRegistry(v: unknown): Registry | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Partial<Registry>;
  return {
    source: o.source === 'file' || o.source === 'github' ? o.source : null,
    loaded_at: typeof o.loaded_at === 'string' ? o.loaded_at : null,
    error: typeof o.error === 'string' && o.error ? o.error : null,
    workspaces: isArr(o.workspaces) ? o.workspaces.filter((w) => w && typeof w.id === 'string') : [],
    projects: isArr(o.projects)
      ? o.projects
          .filter((p) => p && typeof p.id === 'string')
          .map((p, i) => ({ ...p, slot: typeof p.slot === 'number' ? p.slot : i }))
          .sort((a, b) => a.slot - b.slot)
      : [],
  };
}

/** Sessions as the UI needs them: tolerate missing Phase 1 fields from an older hub. */
function normalise(s: Session): Session {
  return {
    ...s,
    need_options: isArr<string>(s.need_options) ? s.need_options.filter((o) => typeof o === 'string').slice(0, 4) : [],
    project_id: typeof s.project_id === 'string' ? s.project_id : null,
    project_name: typeof s.project_name === 'string' && s.project_name ? s.project_name : s.project,
    colour: typeof s.colour === 'string' ? s.colour : null,
    slot: typeof s.slot === 'number' ? s.slot : null,
    subagents: typeof s.subagents === 'number' ? s.subagents : 0,
    stale: !!s.stale,
    terminal: asTerminal(s.terminal),
    request: parseRequest(s.request),
    ask: parseAsk(s.ask),
    report: parseSessionReport(s.report),
    review: parseSessionReview(s.review, (s as unknown as Record<string, unknown>).reviews_pending),
    needs_you: typeof s.needs_you === 'boolean' ? s.needs_you : undefined,
    steer: s.steer === true,
    transcript: s.transcript === true,
    controller: s.controller === true,
    started_by: s.started_by === 'controller' ? 'controller' : null,
    answered_by_controller: parseCtlAnswer(s.answered_by_controller),
    attachments_recent: parseSent(s.attachments_recent),
  };
}

function asTerminal(v: unknown): Session['terminal'] {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  return typeof o.host === 'string' && o.host && typeof o.tmux === 'string' && o.tmux ? { host: o.host, tmux: o.tmux } : null;
}

const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** 2.3: a host's `can` / `launch` / `steer`, or null when it says nothing about them. */
export function asCaps(h: HostSeen): HostCaps | null {
  if (!h || typeof h.can !== 'object' || h.can === null) return null;
  const c = h.can as Record<string, unknown>;
  const l = h.launch && typeof h.launch === 'object' ? (h.launch as Record<string, unknown>) : null;
  const st = h.steer && typeof h.steer === 'object' ? (h.steer as Record<string, unknown>) : null;
  return {
    can: { launch: c.launch === true, steer: c.steer === true },
    launch: l ? { modes: strs(l.modes), default_mode: typeof l.default_mode === 'string' ? l.default_mode : 'default', roots: strs(l.roots) } : null,
    steer: st ? { modes: strs(st.modes) } : null,
    platform: declaredPlatform(h),
  };
}

/** The platform the hub states for a host, wherever it puts it; null when it says nothing. */
function declaredPlatform(h: HostSeen): string | null {
  const o = h as unknown as Record<string, unknown>;
  const pick = (v: unknown): string | null => {
    if (typeof v === 'string' && v) return v;
    if (v && typeof v === 'object' && typeof (v as Record<string, unknown>).platform === 'string') return (v as Record<string, string>).platform || null;
    return null;
  };
  const agent = o.agent && typeof o.agent === 'object' ? (o.agent as Record<string, unknown>) : {};
  return pick(o.platform) ?? pick(o.os) ?? pick(agent.platform) ?? pick(agent.os);
}

function capsOf(hosts: HostSeen[], old: Record<string, HostCaps> | null): Record<string, HostCaps> | null {
  let out: Record<string, HostCaps> | null = null;
  for (const h of hosts) {
    const c = asCaps(h);
    // The state event's hosts may lack the agent object: keep a platform already known.
    if (c) (out ??= { ...(old ?? {}) })[h.host] = { ...c, platform: c.platform ?? old?.[h.host]?.platform ?? null };
  }
  return out ?? old;
}

function countsOf(d: StateEvent): HubState['counts'] {
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  const b = n(d.blocking);
  const t = n(d.yourTurn);
  const w = n(d.working);
  return b === null || t === null || w === null ? null : { blocking: b, yourTurn: t, working: w };
}

export function asAgent(v: unknown): HostAgent | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  return {
    connected: o.connected === true,
    since: typeof o.since === 'string' ? o.since : undefined,
    version: typeof o.version === 'string' ? o.version : undefined,
    caps: isArr<string>(o.caps) ? o.caps.filter((c) => typeof c === 'string') : undefined,
    node: str(o.node),
    system_node: str(o.system_node),
    terminal_kind: str(o.terminal_kind),
    node_ok: typeof o.node_ok === 'boolean' ? o.node_ok : undefined,
    runtime: asRuntime(o.runtime),
  };
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function asRuntime(v: unknown): HostAgent['runtime'] {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const name = str(o.name);
  return name ? { name, version: str(o.version) } : undefined;
}

export function useHub(): HubState {
  const [st, setSt] = useState<HubState>(INITIAL);
  const ref = useRef(st);
  ref.current = st;

  useEffect(() => {
    let es: EventSource | null = null;
    let retry = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const patch = (p: Partial<HubState> | ((s: HubState) => Partial<HubState>)) =>
      setSt((s) => ({ ...s, ...(typeof p === 'function' ? p(s) : p) }));

    const loadRegistry = () =>
      fetch('/api/registry', { cache: 'no-store' })
        .then((r) => {
          if (r.status === 401) denied();
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        })
        .then((j) => {
          const reg = asRegistry(j);
          if (reg) patch({ registry: reg, registryFetchError: null });
        })
        .catch((e: unknown) => {
          if (!stopped) patch({ registryFetchError: e instanceof Error ? e.message : 'unavailable' });
        });

    const loadTimeline = () =>
      fetch('/api/timeline?limit=200', { cache: 'no-store' })
        .then((r) => {
          if (r.status === 401) denied();
          return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status));
        })
        .then((j: { items?: TimelineItem[] }) => {
          if (isArr<TimelineItem>(j?.items)) patch((s) => ({ timeline: mergeTimeline(s.timeline, j.items as TimelineItem[]) }));
        })
        .catch(() => {});

    // A 401 sends the browser to sign-in; only when the hub is known not to use
    // sign-in does the old "needs a token" banner stand.
    const denied = () => {
      if (unauthorized() === 'ignored') patch({ authNeeded: true });
    };

    const loadHosts = () =>
      fetch('/api/hosts', { cache: 'no-store' })
        .then((r) => {
          if (r.status === 401) denied();
          return r.ok ? r.json() : null;
        })
        .then((j: { hosts?: HostSeen[] } | null) => {
          if (!isArr<HostSeen>(j?.hosts)) return;
          const tokens: Record<string, string> = {};
          const agents: Record<string, HostAgent> = {};
          let anyAgent = false;
          for (const h of j.hosts as HostSeen[]) {
            if (!h || typeof h.host !== 'string') continue;
            if (typeof h.token === 'string') tokens[h.host] = h.token;
            const a = asAgent(h.agent);
            if (a) {
              agents[h.host] = a;
              anyAgent = true;
            }
          }
          patch((s) => ({ hostTokens: tokens, hostAgents: anyAgent ? agents : null, hostCaps: capsOf(j.hosts as HostSeen[], s.hostCaps) }));
        })
        .catch(() => {});

    // EventSource does not expose the HTTP status, so on a stream error ask /api/me.
    const onDown = () => {
      patch({ connected: false });
      void fetchMe().then((m) => {
        if ((m.kind === 'none' || m.kind === 'unknown') && !stopped) {
          // Sign-in is off or the hub is older: keep the Phase 1.1 token hint.
          fetch('/api/registry', { cache: 'no-store' }).then((r) => { if (r.status === 401) denied(); }, () => {});
        }
      });
    };

    const connect = () => {
      clearTimeout(retryTimer);
      if (es) es.close();
      es = new EventSource('/api/events');
      let first = true;
      es.addEventListener('open', () => {
        retry = 0;
        // After a reconnect, catch up on what was missed while away.
        if (!first || ref.current.got) {
          void loadRegistry();
          void loadTimeline();
          void loadHosts();
          patch((s) => ({ controllerSeq: s.controllerSeq + 1, chatSeq: s.chatSeq + 1 }));
        }
        first = false;
      });
      es.addEventListener('state', (ev) => {
        let data: StateEvent;
        try {
          data = JSON.parse((ev as MessageEvent<string>).data);
        } catch {
          return;
        }
        if (!data || !isArr<Session>(data.sessions)) return;
        patch((s) => ({
          sessions: data.sessions.filter((x) => x && typeof x.id === 'string').map(normalise),
          hosts: isArr<HostSeen>(data.hosts) ? data.hosts : s.hosts,
          hostCaps: isArr<HostSeen>(data.hosts) ? capsOf(data.hosts, s.hostCaps) : s.hostCaps,
          counts: countsOf(data),
          got: true,
          connected: true,
          authNeeded: false,
          lastAt: Date.now(),
        }));
      });
      es.addEventListener('timeline', (ev) => {
        try {
          const it = JSON.parse((ev as MessageEvent<string>).data) as TimelineItem;
          if (it && typeof it.id === 'number') patch((s) => ({ timeline: mergeTimeline(s.timeline, [it]) }));
        } catch {
          /* ignore */
        }
      });
      es.addEventListener('registry', () => void loadRegistry());
      // 2.3: a launch moves on (persons only).
      // 3.1: a review arrives, is answered, or goes (persons only).
      es.addEventListener('review', (ev) => {
        let r: ReviewEvent | null = null;
        try {
          r = parseReviewEvent(JSON.parse((ev as MessageEvent<string>).data));
        } catch {
          r = null;
        }
        if (r) patch((s) => ({ liveReview: r, reviewSeq: s.reviewSeq + 1 }));
      });
      es.addEventListener('launch', (ev) => {
        let l: Launch | null = null;
        try {
          l = parseLaunch(JSON.parse((ev as MessageEvent<string>).data));
        } catch {
          l = null;
        }
        if (l) patch((s) => ({ liveLaunch: l, launchSeq: s.launchSeq + 1 }));
      });
      // 2.2: a report arrives (persons only). Title only; the panel fetches the full text.
      es.addEventListener('report', (ev) => {
        let r: Report | null = null;
        try {
          r = parseReportEvent(JSON.parse((ev as MessageEvent<string>).data));
        } catch {
          r = null;
        }
        if (r) patch((s) => ({ liveReport: r, liveSeq: s.liveSeq + 1 }));
      });
      // A report was dismissed (persons only): every open page drops its row.
      es.addEventListener('report_gone', (ev) => {
        let id = '';
        try {
          const v = JSON.parse((ev as MessageEvent<string>).data) as { id?: unknown };
          id = typeof v.id === 'string' ? v.id : '';
        } catch {
          id = '';
        }
        if (id) patch((s) => ({ goneReport: id, goneSeq: s.goneSeq + 1 }));
      });
      // 4.1: the controller's state changed (pause, its session, the counts), or a chat message
      // moved. No text in either: the page fetches.
      es.addEventListener('controller', () => patch((s) => ({ controllerSeq: s.controllerSeq + 1 })));
      es.addEventListener('chat', () => patch((s) => ({ chatSeq: s.chatSeq + 1 })));
      // 4.1b: a session fetched an attachment (no text): the chat refetches its newest page.
      es.addEventListener('attachment', () => patch((s) => ({ attachmentSeq: s.attachmentSeq + 1 })));
      es.addEventListener('error', () => {
        onDown();
        if (es && es.readyState === EventSource.CLOSED) {
          es.close();
          es = null;
          retry = Math.min(retry + 1, 6);
          if (!stopped) retryTimer = setTimeout(connect, Math.min(1000 * Math.pow(2, retry - 1), 15000));
        }
      });
    };

    void loadRegistry();
    void loadTimeline();
    void loadHosts();
    // Every 30 s: the agent state in the host tooltips (1.3) should not lag far behind.
    const hostsTimer = setInterval(() => void loadHosts(), 30000);
    connect();
    return () => {
      stopped = true;
      clearInterval(hostsTimer);
      clearTimeout(retryTimer);
      es?.close();
    };
  }, []);

  return st;
}
