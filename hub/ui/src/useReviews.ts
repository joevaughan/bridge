// Phase 3.1: the reviews list (docs/PHASE3.md section 3.3): GET /api/reviews?state=all, kept
// current by the SSE `review` event, and dismiss. Text is not in the list; the desk reads it.
import { useEffect, useRef, useState } from 'preact/hooks';
import { unauthorized } from './auth';
import { parseReviewList, type ReviewItem } from './review';

export interface ReviewsState {
  /** The hub has reviews (sign-in mode, a 3.1 hub). */
  enabled: boolean;
  loaded: boolean;
  list: ReviewItem[];
  error: string;
  reload: () => void;
  dismiss: (id: string) => void;
}

export function useReviews(person: boolean, seq: number, connected: boolean): ReviewsState {
  const [enabled, setEnabled] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [list, setList] = useState<ReviewItem[]>([]);
  const [error, setError] = useState('');
  const gone = useRef(new Set<string>());

  const load = () => {
    fetch('/api/reviews?state=all&limit=100', { cache: 'no-store' })
      .then(async (r) => {
        if (r.status === 401) unauthorized();
        if (r.status === 403 || r.status === 404) {
          setEnabled(false); // an older hub, or sign-in off
          setLoaded(true);
          return;
        }
        if (!r.ok) {
          setError(`The hub answered ${r.status}.`);
          return;
        }
        setEnabled(true);
        setError('');
        setList(parseReviewList(await r.json()).filter((x) => !gone.current.has(x.id)));
        setLoaded(true);
      })
      .catch(() => setError('Could not reach the hub.'));
  };

  useEffect(() => {
    if (person) load();
  }, [person]);
  useEffect(() => {
    if (person && seq) load();
  }, [seq]);
  const was = useRef(connected);
  useEffect(() => {
    if (person && connected && !was.current) load();
    was.current = connected;
  }, [connected]);

  const dismiss = (id: string) => {
    gone.current.add(id);
    const before = list;
    setList((l) => l.filter((x) => x.id !== id));
    fetch('/api/reviews/' + encodeURIComponent(id) + '/dismiss', { method: 'POST', cache: 'no-store', headers: { 'X-Bridge-Action': 'dismiss' } })
      .then((r) => {
        if (r.status === 401) unauthorized();
        if (!r.ok) throw new Error('HTTP ' + r.status);
      })
      .catch((e: unknown) => {
        // Not dismissed: the row comes back, and the list says why.
        gone.current.delete(id);
        setList(before);
        setError(`Could not dismiss that review (${e instanceof Error ? e.message : 'no answer'}).`);
      });
  };

  return { enabled, loaded, list, error, reload: load, dismiss };
}
