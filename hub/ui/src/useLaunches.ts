// Phase 2.3: sessions started from the Bridge (docs/PHASE2.md section 16): the last launches,
// kept current by the SSE `launch` event, and the two requests that change them.
import { useEffect, useRef, useState } from 'preact/hooks';
import { unauthorized } from './auth';
import { applyLaunchEvent, failureCode, parseLaunch, parseLaunches, type Launch, type LaunchBody } from './steer';

export interface LaunchesState {
  list: Launch[];
  /** Start one. Resolves to the new launch, or to the refusal code. */
  start: (b: LaunchBody) => Promise<{ launch: Launch } | { code: string }>;
  trust: (id: string, trust: boolean) => Promise<string | null>;
}

async function post(path: string, action: string, body: unknown): Promise<{ status: number; json: unknown }> {
  try {
    const r = await fetch(path, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Action': action },
      body: JSON.stringify(body),
    });
    let json: unknown = null;
    try {
      json = await r.json();
    } catch {
      json = null;
    }
    if (r.status === 401) unauthorized();
    return { status: r.status, json };
  } catch {
    return { status: 0, json: null };
  }
}

export { post as bridgePost };

export function useLaunches(person: boolean, seq: number, live: Launch | null, connected: boolean): LaunchesState {
  const [list, setList] = useState<Launch[]>([]);
  const off = useRef(false);

  const load = () => {
    if (off.current) return;
    fetch('/api/launches', { cache: 'no-store' })
      .then(async (r) => {
        if (r.status === 403 || r.status === 404) {
          off.current = true; // an older hub, or sign-in off
          return;
        }
        if (r.ok) {
          const fresh = parseLaunches(await r.json());
          // Keep what live events told us about launches the list has not caught up with.
          setList((old) => {
            const ids = new Set(fresh.map((x) => x.id));
            return [...old.filter((x) => !ids.has(x.id) && x.state !== 'running'), ...fresh];
          });
        }
      })
      .catch(() => {});
  };

  useEffect(() => {
    if (person) load();
  }, [person]);
  // Back after a drop: catch up (a launch may have moved on meanwhile).
  const was = useRef(connected);
  useEffect(() => {
    if (person && connected && !was.current) load();
    was.current = connected;
  }, [connected]);

  useEffect(() => {
    if (live && seq) setList((l) => applyLaunchEvent(l, live));
  }, [seq]);

  const start = async (b: LaunchBody) => {
    const r = await post('/api/launches', 'launch', b);
    if (r.status === 201 || r.status === 200) {
      const o = r.json && typeof r.json === 'object' ? (r.json as Record<string, unknown>) : {};
      const l = parseLaunch(o.launch ?? o);
      if (l) {
        setList((old) => [l, ...old.filter((x) => x.id !== l.id)]);
        return { launch: l };
      }
      return { code: 'bad_answer' };
    }
    // A 504 or 409 can still carry the launch (it may have started): follow it then.
    const o = r.json && typeof r.json === 'object' ? (r.json as Record<string, unknown>) : {};
    const l = (r.status === 504 || r.status === 409) && o.launch ? parseLaunch(o.launch) : null;
    if (l) {
      setList((old) => [l, ...old.filter((x) => x.id !== l.id)]);
      return { launch: l };
    }
    return { code: failureCode(r.status, r.json) };
  };

  const trust = async (id: string, yes: boolean) => {
    const r = await post('/api/launches/' + encodeURIComponent(id) + '/trust', 'trust', { trust: yes });
    if (r.status === 200 || r.status === 204) {
      // The live event follows; meanwhile say what was asked for.
      setList((l) => l.map((x) => (x.id === id && x.state === 'needs_trust' ? { ...x, state: yes ? 'starting' : 'declined' } : x)));
      return null;
    }
    const code = failureCode(r.status, r.json);
    if (code === 'not_waiting') {
      // Already past the question: show where it is now.
      const st = r.json && typeof r.json === 'object' ? (r.json as Record<string, unknown>).state : undefined;
      if (typeof st === 'string') setList((l) => l.map((x) => (x.id === id ? { ...x, state: (parseLaunch({ id, state: st })?.state ?? x.state) } : x)));
    }
    return code;
  };

  return { list, start, trust };
}
