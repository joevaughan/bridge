// Connection to the hub: GET /api/registry, GET /api/timeline, then the SSE
// stream at /api/events (state, timeline, registry). Reconnects by itself and
// reports a visible disconnected state, as the Phase 0 page does.
import { useEffect, useRef, useState } from 'preact/hooks';
import type { HostSeen, Registry, Session, StateEvent, TimelineItem } from './types';
import { mergeTimeline } from './model';
import { fetchMe, unauthorized } from './auth';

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
  };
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
          for (const h of j.hosts as HostSeen[]) if (h && typeof h.host === 'string' && typeof h.token === 'string') tokens[h.host] = h.token;
          patch({ hostTokens: tokens });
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
    const hostsTimer = setInterval(() => void loadHosts(), 60000);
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
