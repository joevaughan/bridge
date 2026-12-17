// Phase 2.2: the reports list as the screen keeps it: the first page, older pages on demand,
// live arrivals from the `report` SSE event, and reads (docs/PHASE2.md section 9).
import { useEffect, useRef, useState } from 'preact/hooks';
import { unauthorized } from './auth';
import { markRead, mergeReports, parseReports, reportsQuery, type Report } from './reports';

export const PAGE = 50;

export interface ReportsState {
  /** The hub has reports (sign-in mode, 2.2 hub). False hides the panel entirely. */
  enabled: boolean;
  loaded: boolean;
  list: Report[];
  more: boolean;
  loadingOlder: boolean;
  error: string;
  /** Ids that arrived live since the page loaded (for a brief highlight). */
  fresh: Set<string>;
  loadOlder: () => void;
  read: (id: string) => void;
  readAll: () => void;
  /** The full report, fetching it if the list only has the live stub (or does not have it). */
  full: (id: string, sessionId: string | null) => Promise<Report | null>;
}

async function getPage(query: string): Promise<{ status: number; list: Report[] }> {
  try {
    const r = await fetch('/api/reports' + query, { cache: 'no-store' });
    if (!r.ok) return { status: r.status, list: [] };
    return { status: 200, list: parseReports(await r.json()) };
  } catch {
    return { status: 0, list: [] };
  }
}

function postRead(path: string): void {
  void fetch(path, { method: 'POST', cache: 'no-store', headers: { 'X-Bridge-Action': 'read' } }).then(
    (r) => {
      if (r.status === 401) unauthorized();
    },
    () => {},
  );
}

/** `person`: a signed-in person (reports exist only in sign-in mode, for persons; no probe otherwise). */
export function useReports(liveSeq: number, live: Report | null, connected: boolean, person: boolean): ReportsState {
  const [enabled, setEnabled] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [list, setList] = useState<Report[]>([]);
  const [more, setMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState('');
  const [fresh, setFresh] = useState<Set<string>>(() => new Set());
  const listRef = useRef(list);
  listRef.current = list;

  const loadFirst = async () => {
    const p = await getPage(reportsQuery({ limit: PAGE }));
    if (p.status === 200) {
      setEnabled(true);
      setError('');
      setList((l) => mergeReports(l, p.list));
      if (!loaded) setMore(p.list.length >= PAGE);
    } else if (p.status === 0) {
      if (loaded) setError('Could not reach the hub.');
    } else if (p.status !== 401) {
      // 403 (sign-in off, a host token) or 404 (an older hub): no reports here.
      setEnabled(false);
    }
    setLoaded(true);
  };

  useEffect(() => {
    if (person) void loadFirst();
  }, [person]);
  // After the event stream comes back, catch up on what arrived meanwhile.
  const wasConnected = useRef(connected);
  useEffect(() => {
    if (connected && !wasConnected.current && enabled) void loadFirst();
    wasConnected.current = connected;
  }, [connected]);

  // A live report: show the stub at once, then fetch its full text.
  useEffect(() => {
    if (!live || !liveSeq || !person) return;
    setEnabled(true);
    setList((l) => mergeReports([live], l));
    setFresh((f) => new Set(f).add(live.id));
    const t = setTimeout(() => void getPage(reportsQuery({ limit: 20 })).then((p) => p.status === 200 && setList((l) => mergeReports(l, p.list))), 400);
    const u = setTimeout(() => setFresh((f) => {
      const n = new Set(f);
      n.delete(live.id);
      return n;
    }), 6000);
    return () => {
      clearTimeout(t);
      clearTimeout(u);
    };
  }, [liveSeq]);

  const loadOlder = () => {
    const last = listRef.current[listRef.current.length - 1];
    if (!last || loadingOlder) return;
    setLoadingOlder(true);
    void getPage(reportsQuery({ limit: PAGE, before: last.id })).then((p) => {
      setLoadingOlder(false);
      if (p.status !== 200) {
        setError(p.status === 0 ? 'Could not reach the hub.' : `The hub answered ${p.status}.`);
        return;
      }
      setError('');
      setList((l) => mergeReports(l, p.list));
      setMore(p.list.length >= PAGE);
    });
  };

  const read = (id: string) => {
    const r = listRef.current.find((x) => x.id === id);
    if (r && !r.unread) return;
    setList((l) => markRead(l, id));
    postRead('/api/reports/' + encodeURIComponent(id) + '/read');
  };

  const readAll = () => {
    setList((l) => markRead(l, null));
    postRead('/api/reports/read-all');
  };

  const full = async (id: string, sessionId: string | null): Promise<Report | null> => {
    const have = listRef.current.find((x) => x.id === id);
    if (have && have.full) return have;
    const p = await getPage(reportsQuery({ limit: 20, session_id: sessionId }));
    if (p.status === 200) setList((l) => mergeReports(l, p.list));
    return p.list.find((x) => x.id === id) ?? have ?? null;
  };

  return { enabled, loaded, list, more, loadingOlder, error, fresh, loadOlder, read, readAll, full };
}
