// Phase 2.2: every pending question from GET /api/asks, so questions that belong to no session
// the hub knows (no reporting hooks, or before the first hook event) can be answered too.
import { useEffect, useRef, useState } from 'preact/hooks';
import { parseAsks, parseUndelivered, type Ask, type Undelivered } from './reports';

const POLL_MS = 20_000;

/** `changed` is anything that moves when the state does (a refetch follows it, at most every 2 s). */
export function useAsks(person: boolean, changed: number): { asks: Ask[]; undelivered: Undelivered[] } {
  const [asks, setAsks] = useState<Ask[]>([]);
  const [undelivered, setUndelivered] = useState<Undelivered[]>([]);
  const off = useRef(false);
  const last = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const load = () => {
    if (off.current) return;
    last.current = Date.now();
    fetch('/api/asks', { cache: 'no-store' })
      .then(async (r) => {
        if (r.status === 404 || r.status === 403) {
          off.current = true; // an older hub, or sign-in off: no such list
          setAsks([]);
          return;
        }
        if (r.ok) {
          const j = await r.json();
          setAsks(parseAsks(j));
          setUndelivered(parseUndelivered(j));
        }
      })
      .catch(() => {});
  };

  useEffect(() => {
    if (!person) return;
    load();
    const t = setInterval(load, POLL_MS);
    return () => clearInterval(t);
  }, [person]);

  useEffect(() => {
    if (!person || !changed) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(load, Math.max(0, 2000 - (Date.now() - last.current)));
    return () => clearTimeout(timer.current);
  }, [changed]);

  return { asks, undelivered };
}
