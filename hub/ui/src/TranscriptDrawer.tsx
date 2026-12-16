// The transcript drawer (docs/PHASE1.md sections 11.4, 12 and 13): the session's
// simplified items as a conversation, newest at the bottom. Every text is untrusted and
// is rendered as text only.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Session } from './types';
import { CloseButton, DrawerShell, DrawerTitle } from './Drawer';
import { unauthorized } from './auth';
import {
  afterQuery,
  beforeCursor,
  clampable,
  earlierQuery,
  earlierResult,
  firstQuery,
  followOn,
  itemClock,
  itemKey,
  lastI,
  mergeItems,
  moreBefore,
  parsePage,
  POLL_MS,
  shown,
  speaker,
  txErrorWords,
  type TxItem,
  type TxPage,
} from './transcript';

type Got = { ok: true; page: TxPage } | { ok: false; status: number; body: unknown };

async function get(id: string, query: string, signal: AbortSignal): Promise<Got> {
  let r: Response;
  try {
    r = await fetch('/api/sessions/' + encodeURIComponent(id) + '/transcript' + query, { cache: 'no-store', signal });
  } catch {
    return { ok: false, status: 0, body: null };
  }
  let body: unknown = null;
  try {
    body = await r.json();
  } catch {
    body = null;
  }
  if (r.status === 401) unauthorized();
  if (!r.ok) return { ok: false, status: r.status, body };
  return { ok: true, page: parsePage(body) };
}

/** How many pages to follow at once when the hub says there is more after. */
const MAX_FOLLOW = 10;

export function TranscriptDrawer({ s, onClose }: { s: Session; onClose: () => void }) {
  const host = s.host;
  const [items, setItems] = useState<TxItem[]>([]);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'missing' | 'error'>('loading');
  const [error, setError] = useState('');
  const [pollNote, setPollNote] = useState('');
  const [more, setMore] = useState(false);
  const [earlierBusy, setEarlierBusy] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const list = useRef<HTMLDivElement>(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const abort = useRef(new AbortController());
  const busy = useRef(false);
  const stick = useRef(true);
  const keepFrom = useRef<number | null>(null);
  /** `before` for the next "Load earlier". */
  const before = useRef<number | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => () => abort.current.abort(), []);

  /** Ask again while the hub says (or a full page suggests) there is more after. */
  const follow = async (page: TxPage, acc: TxItem[]): Promise<TxItem[] | Got> => {
    let all = mergeItems(acc, page.items);
    let p = page;
    for (let n = 0; followOn(p) && n < MAX_FOLLOW; n++) {
      const from = p.next ?? lastI(all);
      if (from === null) break;
      const g = await get(s.id, afterQuery(from), abort.current.signal);
      if (!g.ok) return g;
      all = mergeItems(all, g.page.items);
      p = g.page;
    }
    return all;
  };

  // First load.
  useEffect(() => {
    let live = true;
    setPhase('loading');
    void (async () => {
      const g = await get(s.id, firstQuery(), abort.current.signal);
      if (!live) return;
      if (!g.ok) {
        setError(txErrorWords(g.status, g.body, host));
        setPhase('error');
        return;
      }
      if (!g.page.found) {
        setPhase('missing');
        return;
      }
      const all = await follow(g.page, []);
      if (!live) return;
      if (!Array.isArray(all)) {
        setError(txErrorWords((all as { status: number }).status, (all as { body: unknown }).body, host));
        setPhase('error');
        return;
      }
      stick.current = true;
      before.current = beforeCursor(g.page, all);
      setItems(all);
      setMore(moreBefore(g.page));
      setPhase('ready');
    })();
    return () => {
      live = false;
    };
  }, [s.id, attempt]);

  // While open and scrolled to the bottom: ask for new items every 3 s.
  useEffect(() => {
    if (phase !== 'ready' || !atBottom) return;
    let live = true;
    const tick = async () => {
      if (busy.current) return;
      busy.current = true;
      try {
        const last = lastI(itemsRef.current);
        const g = await get(s.id, last === null ? firstQuery() : afterQuery(last), abort.current.signal);
        if (!live) return;
        if (!g.ok) {
          setPollNote(txErrorWords(g.status, g.body, host) + ' Trying again.');
          return;
        }
        const all = await follow(g.page, itemsRef.current);
        if (!live || !Array.isArray(all)) return;
        setPollNote('');
        if (all.length !== itemsRef.current.length) {
          stick.current = true;
          setItems(all);
        }
      } finally {
        busy.current = false;
      }
    };
    void tick();
    const t = setInterval(() => void tick(), POLL_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [phase, atBottom, s.id]);

  // Scrolling: stay at the bottom for new items; keep the view still when earlier ones arrive.
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    if (keepFrom.current !== null) {
      el.scrollTop += el.scrollHeight - keepFrom.current;
      keepFrom.current = null;
    } else if (stick.current) {
      el.scrollTop = el.scrollHeight;
      stick.current = false;
    }
  }, [items, phase]);

  const onScroll = () => {
    const el = list.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
    if (bottom !== atBottom) setAtBottom(bottom);
  };

  const loadEarlier = async () => {
    const first = before.current;
    if (first === null || earlierBusy) return;
    setEarlierBusy(true);
    const g = await get(s.id, earlierQuery(first), abort.current.signal);
    setEarlierBusy(false);
    if (!g.ok) {
      setPollNote(txErrorWords(g.status, g.body, host));
      return;
    }
    const r = earlierResult(g.page, first);
    setMore(r.more);
    if (!r.unsupported) before.current = beforeCursor(g.page, r.items) ?? first;
    if (r.unsupported) {
      setPollNote('This hub cannot page back further.');
      return;
    }
    if (r.items.length) {
      keepFrom.current = list.current?.scrollHeight ?? null;
      setItems(mergeItems(r.items, itemsRef.current));
    }
  };

  const toBottom = () => {
    const el = list.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  const toggle = (k: string) =>
    setOpen((o) => {
      const n = new Set(o);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });

  const visible = shown(items);

  return (
    <DrawerShell kind="transcript" label={`Transcript: ${s.label || s.project} on ${host}`} holdsKeys={false} onClose={onClose}>
      <header class="dh">
        <div class="dh-row">
          <DrawerTitle s={s} host={host} />
          <span class="dh-kind">Transcript</span>
          <span class="grow" />
          {phase === 'ready' && <span class="dh-count">{visible.length} items</span>}
          <CloseButton onClose={onClose} what="transcript" />
        </div>
        <p class="dh-hint">Read only. What the session said and did, from its transcript on {host}.</p>
      </header>
      <div ref={list} class="tr-list" onScroll={onScroll} tabIndex={0} aria-label="Transcript, oldest first" aria-busy={phase === 'loading' ? 'true' : undefined}>
        {phase === 'loading' && <p class="tr-msg">Reading the transcript from {host}…</p>}
        {phase === 'missing' && <p class="tr-msg">No transcript file was found for this session on {host}.</p>}
        {phase === 'error' && (
          <div class="tr-msg bad" role="alert">
            <p>{error}</p>
            <button type="button" class="dbtn" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </button>
          </div>
        )}
        {phase === 'ready' && (
          <>
            {more ? (
              <button type="button" class="tr-earlier" onClick={() => void loadEarlier()} aria-disabled={earlierBusy ? 'true' : undefined}>
                {earlierBusy ? 'Loading…' : 'Load earlier'}
              </button>
            ) : (
              visible.length > 0 && <p class="tr-start">Start of what the host keeps</p>
            )}
            {visible.length === 0 && <p class="tr-msg">Nothing in the transcript yet.</p>}
            <ol class="tr-items">
              {visible.map((it) => {
                const k = itemKey(it);
                return <Item key={k} it={it} expanded={open.has(k)} onToggle={() => toggle(k)} />;
              })}
            </ol>
          </>
        )}
      </div>
      <footer class="dfoot">
        {pollNote ? (
          <span class="bad" role="status">
            {pollNote}
          </span>
        ) : phase === 'ready' ? (
          atBottom ? (
            <span class="following">
              <i class="led" aria-hidden="true" />
              Following new items
            </span>
          ) : (
            <button type="button" class="linkish" onClick={toBottom}>
              Paused while scrolled up · jump to newest
            </button>
          )
        ) : (
          <span />
        )}
        <span class="grow" />
        <span>Esc closes</span>
      </footer>
    </DrawerShell>
  );
}

function Item({ it, expanded, onToggle }: { it: TxItem; expanded: boolean; onToggle: () => void }) {
  const tool = it.kind === 'tool_use' || it.kind === 'tool_result' || it.role === 'tool';
  const cls = tool ? (it.kind === 'tool_result' ? 'tool result' : 'tool use') : it.role === 'user' ? 'you' : it.role === 'assistant' ? 'asst' : 'sys';
  const long = clampable(it);
  const time = itemClock(it.ts);
  if (tool) {
    return (
      <li class={'tr-item ' + cls}>
        <span class="tr-tool">{it.kind === 'tool_result' ? '↳' : speaker(it)}</span>
        <div class="tr-body">
          {it.text && <pre class={'tr-text' + (long && !expanded ? ' clamped' : '')}>{it.text}</pre>}
          {(long || it.truncated) && (
            <div class="tr-more">
              {long && (
                <button type="button" class="linkish" aria-expanded={expanded} onClick={onToggle}>
                  {expanded ? 'show less' : 'show more'}
                </button>
              )}
              {it.truncated && <span class="tr-cut">cut short by the host</span>}
            </div>
          )}
        </div>
        {time && <time dateTime={it.ts}>{time}</time>}
      </li>
    );
  }
  return (
    <li class={'tr-item ' + cls}>
      <div class="tr-head">
        <span class="tr-who">{speaker(it)}</span>
        {time && <time dateTime={it.ts}>{time}</time>}
      </div>
      <p class={'tr-text' + (long && !expanded ? ' clamped' : '')}>{it.text}</p>
      {(long || it.truncated) && (
        <div class="tr-more">
          {long && (
            <button type="button" class="linkish" aria-expanded={expanded} onClick={onToggle}>
              {expanded ? 'show less' : 'show more'}
            </button>
          )}
          {it.truncated && <span class="tr-cut">cut short by the host</span>}
        </div>
      )}
    </li>
  );
}
