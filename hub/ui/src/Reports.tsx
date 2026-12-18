// Phase 2.2: what agents report (docs/PHASE2.md section 10): the glyphs, the line on a card,
// the panel under the map (the mock-up's "FYI" list made real) and the report drawer.
//
// Kinds: blocked speaks the needs-you language (amber "!"); review has its own violet
// "to review" chip and diamond (neither amber nor the green of Allow); done and progress are
// quiet grey. The list stays newest first and never re-sorts by unread, so rows do not jump
// while Joe reads; unread rows are marked strongly instead.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import type { Session } from './types';
import { projectColour } from './colour';
import { clock } from './model';
import { copyText } from './controls';
import { Exact } from './RequestCard';
import { CloseButton, DrawerShell } from './Drawer';
import { ago, countByKind, keepUnread, KIND_LABEL, KINDS, reportWho, shownReports, type Report, type ReportKind, type SessionReport } from './reports';
import type { ReportsState } from './useReports';

export function KindIcon({ kind, size = 14 }: { kind: ReportKind; size?: number }) {
  const common = { class: 'kic k-' + kind, width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true' as const, focusable: 'false' as const };
  switch (kind) {
    case 'blocked':
      return (
        <svg {...common}>
          <path d="M5.3 1.5h5.4l3.8 3.8v5.4l-3.8 3.8H5.3l-3.8-3.8V5.3z" fill="currentColor" />
          <path d="M8 4.6v4.2M8 11v.3" stroke="#1A1405" stroke-width="1.9" stroke-linecap="round" />
        </svg>
      );
    case 'review':
      return (
        <svg {...common}>
          <path d="M8 1.6 14.4 8 8 14.4 1.6 8z" fill="currentColor" />
          <circle cx="8" cy="8" r="2" fill="#151033" />
        </svg>
      );
    case 'done':
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" stroke-width="1.4" />
          <path d="M5.2 8.2 7.2 10.1 10.9 6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      );
    case 'progress':
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" stroke-width="1.4" />
          <path d="M8 3.2A4.8 4.8 0 0 1 12.8 8H8z" fill="currentColor" />
        </svg>
      );
  }
}

/** The latest report on a card: kind and title, with an unread mark. Opens the report. */
export function ReportLine({ r, onOpen }: { r: SessionReport; onOpen: (id: string, from: HTMLElement) => void }) {
  return (
    <button
      type="button"
      class={'rline k-' + r.kind + (r.unread ? ' unread' : '')}
      data-report={r.id}
      aria-label={`${KIND_LABEL[r.kind]} report${r.unread ? ', unread' : ''}: ${r.title}. Open it`}
      onClick={(e) => {
        e.stopPropagation();
        onOpen(r.id, e.currentTarget as HTMLElement);
      }}
    >
      <KindIcon kind={r.kind} />
      {r.kind === 'review' ? <span class="review-chip">to review</span> : <span class="rline-kind">{KIND_LABEL[r.kind]}</span>}
      <span class="rline-title">
        <Exact text={r.title} />
      </span>
      {r.unread && <i class="unread-dot" aria-hidden="true" />}
    </button>
  );
}

type Filter = ReportKind | 'all';

export function ReportsPanel({ st, items, now, onOpen, tabs }: { st: ReportsState; items: Report[]; now: number; onOpen: (r: Report, from: HTMLElement) => void; tabs?: ComponentChildren }) {
  const [filter, setFilter] = useState<Filter>('all');
  // "Unread only" works together with the kind chips. A report read while it is on keeps its row
  // (the dot goes out) until the filter is switched off, so nothing moves under the pointer.
  const [unreadOnly, setUnreadOnly] = useState(false);
  const kept = useRef<Set<string>>(new Set());
  const list = useRef<HTMLOListElement>(null);
  const counts = countByKind(items);
  const keep = unreadOnly ? keepUnread(kept.current, items) : null;
  const shown = shownReports(items, filter === 'all' ? null : filter, keep);
  // Each chip's number is the number of rows it would show.
  const chipCount = (k: Filter) => (keep ? shownReports(items, k === 'all' ? null : k, keep).length : counts[k].n);
  const toggleUnread = () => {
    kept.current = new Set();
    setUnreadOnly((v) => !v);
  };

  // A live arrival at the top must not move what Joe is reading: keep the scroll anchored.
  const firstId = shown[0]?.id ?? '';
  const anchor = useRef<{ id: string; top: number } | null>(null);
  const remember = () => {
    const el = list.current;
    if (!el || el.scrollTop <= 0) {
      anchor.current = null;
      return;
    }
    const rows = [...el.querySelectorAll<HTMLElement>('[data-rid]')];
    const top = el.getBoundingClientRect().top;
    const row = rows.find((x) => x.getBoundingClientRect().bottom > top);
    anchor.current = row ? { id: row.dataset.rid as string, top: row.getBoundingClientRect().top - top } : null;
  };
  useLayoutEffect(() => {
    const el = list.current;
    const a = anchor.current;
    if (!el || !a) return;
    const row = el.querySelector<HTMLElement>(`[data-rid="${CSS.escape(a.id)}"]`);
    if (row) el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - a.top;
  }, [firstId]);

  const chips: Filter[] = ['all', ...KINDS];
  return (
    <section class="reports" aria-labelledby="h-reports">
      <div class="rp-head">
        {tabs ?? <h2 id="h-reports">Reports</h2>}
        {(counts.all.unread > 0 || unreadOnly) && (
          <button
            type="button"
            class={'rp-unread' + (unreadOnly ? ' on' : '')}
            aria-pressed={unreadOnly}
            data-filter="unread"
            onClick={toggleUnread}
            title={unreadOnly ? 'Showing unread reports only. Click to show read ones too' : 'Show unread reports only'}
          >
            {counts.all.unread} unread
          </button>
        )}
        <div class="rp-chips" role="group" aria-label="Show reports of one kind">
          {chips.map((k) => {
            const c = counts[k];
            return (
              <button
                key={k}
                type="button"
                class={'rp-chip' + (k !== 'all' ? ' k-' + k : '') + (filter === k ? ' on' : '')}
                aria-pressed={filter === k}
                data-filter={k}
                onClick={() => setFilter(k)}
                title={k === 'all' ? `All loaded reports: ${c.n}, ${c.unread} unread` : `${KIND_LABEL[k]}: ${c.n} loaded, ${c.unread} unread`}
              >
                {k !== 'all' && <KindIcon kind={k} size={12} />}
                <span>{k === 'all' ? 'All' : KIND_LABEL[k]}</span>
                <b>{chipCount(k)}</b>
              </button>
            );
          })}
        </div>
        <span class="grow" />
        {counts.all.unread > 0 && (
          <button type="button" class="linkish rp-readall" onClick={st.readAll}>
            Mark all read
          </button>
        )}
      </div>
      <ol class="rp-list" ref={list} onScroll={remember} tabIndex={-1} aria-label="Reports, newest first">
        {shown.map((r) => {
          const w = reportWho(r);
          return (
            <li key={r.id} data-rid={r.id} class={'rp-row k-' + r.kind + (r.unread ? ' unread' : '') + (st.fresh.has(r.id) ? ' fresh' : '')}>
              <button type="button" class="rp-open" data-report={r.id} onClick={(e) => onOpen(r, e.currentTarget as HTMLElement)} aria-label={`${KIND_LABEL[r.kind]}${r.unread ? ', unread' : ''}: ${r.title}, from ${w.project} ${w.role} on ${w.host}`}>
                <KindIcon kind={r.kind} />
                <span class="rp-who">
                  <i class="pdot" aria-hidden="true" style={{ '--pc': projectColour(r.colour) }} />
                  <span class="rp-whotext">
                    <Exact text={w.project} />
                    {w.role && (
                      <>
                        {' · '}
                        <Exact text={w.role} />
                      </>
                    )}
                    <span class="rp-host"> · {w.host}</span>
                  </span>
                </span>
                <span class="rp-title">
                  {r.kind === 'review' && <span class="review-chip sm">to review</span>}
                  <Exact text={r.title} />
                </span>
                <time class="rp-time" dateTime={r.at} title={r.at ? new Date(r.at).toLocaleString() : ''}>
                  {ago(r.at, now)}
                </time>
                <i class={'unread-dot' + (r.unread ? '' : ' off')} aria-hidden="true" />
              </button>
              <DismissReport id={r.id} title={r.title} onDismiss={() => st.dismiss(r.id)} />
            </li>
          );
        })}
        {st.loaded && shown.length === 0 && (
          <li class="rp-empty">
            {items.length === 0
              ? 'No reports yet. When agents finish work, need a review, get blocked or pass a milestone, it shows up here.'
              : `No ${unreadOnly ? 'unread ' : ''}${filter === 'all' ? '' : KIND_LABEL[filter].toLowerCase() + ' '}reports among those loaded.`}
          </li>
        )}
        {st.more && (
          <li class="rp-older">
            <button type="button" class="linkish" onClick={st.loadOlder} aria-busy={st.loadingOlder ? 'true' : undefined}>
              {st.loadingOlder ? 'Loading…' : 'Load older'}
            </button>
          </li>
        )}
        {st.error && <li class="rp-empty bad">{st.error}</li>}
      </ol>
    </section>
  );
}

/**
 * Dismiss a report: it is deleted on the hub, for good. Two clicks on the same button, so a slip
 * of the pointer deletes nothing: the first arms it ("Dismiss?"), the second does it. It disarms
 * after 4 seconds, or when the pointer or the focus leaves it.
 */
export function DismissReport({ id, title, onDismiss, wide = false, what = 'report' }: { id: string; title: string; onDismiss: () => void; wide?: boolean; what?: string }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);
  return (
    <button
      type="button"
      class={'rp-dismiss' + (wide ? ' wide' : '') + (armed ? ' armed' : '')}
      data-dismiss={id}
      aria-label={armed ? `Dismiss for good: ${title}. Press again to confirm` : `Dismiss ${what}: ${title}`}
      title={armed ? `Click again to dismiss this ${what} for good` : what === 'report' ? 'Dismiss this report (deletes it)' : `Dismiss this ${what} (nobody will answer it)`}
      onClick={() => {
        if (!armed) return setArmed(true);
        setArmed(false);
        onDismiss();
      }}
      onBlur={() => setArmed(false)}
      onMouseLeave={() => setArmed(false)}
    >
      {armed ? 'Dismiss?' : wide ? 'Dismiss' : '×'}
    </button>
  );
}

/** The report in the drawer: summary, artifacts, next, and the session's Transcript / Terminal. */
export function ReportDrawer({
  r,
  s,
  colour,
  now,
  onClose,
  onDismiss,
  onOpenSession,
}: {
  r: Report;
  s: Session | null;
  colour: string;
  now: number;
  onClose: () => void;
  /** Delete this report (the caller also closes the drawer). */
  onDismiss: () => void;
  onOpenSession: (kind: 'terminal' | 'transcript', s: Session) => void;
}) {
  const w = reportWho(r);
  return (
    <DrawerShell kind="report" label={`${KIND_LABEL[r.kind]} report: ${r.title}`} holdsKeys={false} onClose={onClose}>
      <header class={'dh rd-head k-' + r.kind}>
        <div class="dh-row">
          <span class={'rd-kind k-' + r.kind}>
            <KindIcon kind={r.kind} />
            {r.kind === 'review' ? 'To review' : KIND_LABEL[r.kind]}
          </span>
          <span class="rd-when">
            {r.at ? `${clock(r.at)} · ${ago(r.at, now)}${ago(r.at, now) === 'now' ? '' : ' ago'}` : ''}
          </span>
          <span class="grow" />
          <DismissReport id={r.id} title={r.title} onDismiss={onDismiss} wide />
          <CloseButton onClose={onClose} what="report" />
        </div>
        <h2 class="rd-title">
          <Exact text={r.title} />
        </h2>
        <p class="rd-who">
          <i class="pdot" aria-hidden="true" style={{ '--pc': colour }} />
          <Exact text={w.project} />
          {w.role && (
            <>
              {' · '}
              <Exact text={w.role} />
            </>
          )}
          {' · '}
          {w.host}
          {r.agent_type && (
            <span class="rd-agent">
              {' '}
              · from a subagent (<Exact text={r.agent_type} />)
            </span>
          )}
        </p>
      </header>
      <div class="rd-body" tabIndex={0}>
        {!r.full && <p class="tr-msg">Reading the report…</p>}
        {r.summary && (
          <section class="rd-sec">
            <h3 class="rd-label">What happened</h3>
            <p class="rd-text">
              <Exact text={r.summary} />
            </p>
          </section>
        )}
        {r.artifacts.length > 0 && (
          <section class="rd-sec">
            <h3 class="rd-label">
              Artifacts <span class="rd-note">on {r.host} · opening them comes later</span>
            </h3>
            <ul class="rd-arts">
              {r.artifacts.map((a, i) => (
                <ArtifactRow key={i} path={a.path} what={a.what} />
              ))}
            </ul>
          </section>
        )}
        {r.next && (
          <section class={'rd-sec rd-next' + (r.kind === 'blocked' ? ' blocked' : '')}>
            <h3 class="rd-label">{r.kind === 'blocked' ? 'What it needs' : 'Next'}</h3>
            <p class="rd-text">
              <Exact text={r.next} />
            </p>
          </section>
        )}
      </div>
      <footer class="dfoot rd-foot">
        {s && s.transcript && (
          <button type="button" class="open o-tr" data-open="transcript" onClick={() => onOpenSession('transcript', s)}>
            Transcript
          </button>
        )}
        {s && s.terminal && (
          <button type="button" class="open o-term" data-open="terminal" onClick={() => onOpenSession('terminal', s)}>
            Terminal
          </button>
        )}
        {!s && <span>{r.session_id ? 'The session has ended.' : 'Not attached to a session.'}</span>}
        <span class="grow" />
        <span>Esc closes</span>
      </footer>
    </DrawerShell>
  );
}

function ArtifactRow({ path, what }: { path: string; what: string }) {
  const [done, setDone] = useState<'' | 'copied' | 'select'>('');
  const code = useRef<HTMLElement>(null);
  const t = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(t.current), []);
  const kind = /\.(wav|mp3|flac|ogg|m4a|aiff?)$/i.test(path) ? 'audio' : /\.(md|txt|docx?|pdf|rtf)$/i.test(path) ? 'text' : /\.(png|jpe?g|gif|webp|svg)$/i.test(path) ? 'image' : 'file';
  return (
    <li class={'rd-art a-' + kind}>
      <span class="rd-artic" aria-hidden="true">
        {kind === 'audio' ? '♪' : kind === 'image' ? '▣' : kind === 'text' ? '¶' : '•'}
      </span>
      <div class="rd-artbody">
        {what && (
          <span class="rd-what">
            <Exact text={what} />
          </span>
        )}
        <code ref={code} class="rd-path">
          <Exact text={path} />
        </code>
      </div>
      <button
        type="button"
        class="copy rd-copy"
        data-done={done ? '1' : undefined}
        aria-label={'Copy the path ' + path}
        onClick={() =>
          void copyText(path, code.current).then((r) => {
            setDone(r);
            clearTimeout(t.current);
            t.current = setTimeout(() => setDone(''), 2200);
          })
        }
      >
        <span class="act">{done === 'copied' ? 'copied' : done === 'select' ? 'Ctrl+C' : 'copy'}</span>
      </button>
    </li>
  );
}

/**
 * Fill a report's display fields the hub may leave out: project name, role and colour from its
 * session when it is still there, else from the registry by the label's project id.
 */
export function enrichReport(r: Report, sessions: Session[], projects: { id: string; name: string; colour: string }[]): Report {
  if (r.project_name && r.colour) return r;
  const s = r.session_id ? sessions.find((x) => x.id === r.session_id) : undefined;
  const pid = s?.project_id ?? r.label.split('/')[0];
  const p = projects.find((x) => x.id === pid);
  return {
    ...r,
    project_name: r.project_name || s?.project_name || p?.name || '',
    role: r.role || s?.role || '',
    colour: r.colour ?? s?.colour ?? p?.colour ?? null,
  };
}
