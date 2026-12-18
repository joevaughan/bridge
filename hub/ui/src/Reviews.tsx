// Phase 3.1 on the Bridge (docs/PHASE3.md section 4.1): a pending review on its session's card,
// the Reviews tab beside Reports, and reviews that have no session.
import type { ComponentChildren } from 'preact';
import { projectColour } from './colour';
import { Exact } from './RequestCard';
import { DismissReport } from './Reports';
import { ago } from './reports';
import { stateWords, type ReviewItem, type SessionReview } from './review';
import { holdsCount, holdsWords } from './audio';
import type { ReviewsState } from './useReviews';

export type OpenReview = (id: string, from: HTMLElement | null) => void;

function DeskIcon() {
  return (
    <svg class="ic" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path d="M3 2.5h7l3 3v8H3z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" />
      <path d="M5.5 7.5h5M5.5 10h5M5.5 12.2h3" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
    </svg>
  );
}

/** The review on a card: "For review", the title, v2, the file count, and Open review. */
export function ReviewBlock({ r, onOpen, holds }: { r: SessionReview; onOpen: OpenReview; holds?: string }) {
  return (
    <div class="rvb" data-review={r.id}>
      <p class="rvb-title">
        <Exact text={r.title} />
        {r.version > 1 && <span class="rvb-ver">v{r.version}</span>}
      </p>
      <p class="rvb-meta">
        {holds ?? holdsCount(r.files, r.audio)}
        {r.pending > 1 ? ` · ${r.pending - 1} more review${r.pending > 2 ? 's' : ''} waiting` : ''}
        {r.agent?.type ? (
          <>
            {' · from a subagent ('}
            <Exact text={r.agent.type} />)
          </>
        ) : null}
        {!r.waiting && ' · the session is not on the line; it collects the verdict when it next checks'}
      </p>
      <button
        type="button"
        class="dbtn rvb-open"
        data-open-review={r.id}
        onClick={(e) => {
          e.stopPropagation();
          onOpen(r.id, e.currentTarget as HTMLElement);
        }}
      >
        <DeskIcon />
        Open review
      </button>
    </div>
  );
}

/** A pending review whose session the screen does not know: under its host, as such questions are. */
export function LoneReviewCard({ r, onOpen }: { r: ReviewItem; onOpen: OpenReview }) {
  return (
    <article class="card blocking orphan has-review" tabIndex={0} data-nav="" data-lone-review={r.id} aria-label={`Review from ${r.host}: ${r.title}`}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.target === e.currentTarget) {
          e.preventDefault();
          onOpen(r.id, e.currentTarget as HTMLElement);
        }
      }}
    >
      <div class="meta">
        <i class="pdot" aria-hidden="true" style={{ '--pc': projectColour(r.colour) }} />
        <span class="who" title={r.cwd || r.host}>
          {r.label ? <Exact text={r.label} /> : 'no session'} · {r.host}
        </span>
        <span class="pill amber">{'review · ' + ago(r.at, Date.now())}</span>
      </div>
      <h3 class="headline">For review</h3>
      <ReviewBlock r={{ id: r.id, title: r.title, version: r.version, files: r.files.length, audio: r.files.filter((f) => f.kind === 'audio').length, agent: r.agent, since: r.at, waiting: r.waiting, pending: 1 }} onOpen={onOpen} holds={holdsWords(r.files)} />
    </article>
  );
}

/** "Reports | Reviews" in the panel's head. */
export function FeedTabs({ tab, setTab, pending }: { tab: 'reports' | 'reviews'; setTab: (t: 'reports' | 'reviews') => void; pending: number }) {
  return (
    <div class="feedtabs" role="tablist" aria-label="Reports and reviews">
      <button type="button" role="tab" id="h-reports" aria-selected={tab === 'reports'} class={'feedtab' + (tab === 'reports' ? ' on' : '')} onClick={() => setTab('reports')}>
        Reports
      </button>
      <button type="button" role="tab" id="h-reviews" aria-selected={tab === 'reviews'} class={'feedtab' + (tab === 'reviews' ? ' on' : '')} data-tab="reviews" onClick={() => setTab('reviews')}>
        Reviews
        {pending > 0 && <b class="feedtab-n">{pending}</b>}
      </button>
    </div>
  );
}

/** Pending first, then answered; newest first within each. */
export function orderReviews(list: ReviewItem[]): ReviewItem[] {
  const t = (s: string) => Date.parse(s) || 0;
  return [...list].sort((a, b) => Number(b.state === 'pending') - Number(a.state === 'pending') || t(b.at) - t(a.at));
}

export function ReviewsPanel({ st, items, now, onOpen, tabs }: { st: ReviewsState; items: ReviewItem[]; now: number; onOpen: OpenReview; tabs: ComponentChildren }) {
  const shown = orderReviews(items);
  return (
    <section class="reports reviews" aria-labelledby="h-reviews">
      <div class="rp-head">{tabs}</div>
      <ol class="rp-list" aria-label="Reviews, waiting ones first">
        {shown.map((r) => {
          const role = r.role || (r.label.includes('/') ? r.label.slice(r.label.indexOf('/') + 1) : '');
          const project = r.project_name || (r.label.includes('/') ? r.label.slice(0, r.label.indexOf('/')) : r.label) || 'no session';
          const word = stateWords(r);
          return (
            <li key={r.id} data-rvid={r.id} class={'rp-row rv-row s-' + r.state + (r.verdict ? ' v-' + r.verdict : '')}>
              <button type="button" class="rp-open" data-open-review={r.id} onClick={(e) => onOpen(r.id, e.currentTarget as HTMLElement)} aria-label={`${word}: ${r.title}, version ${r.version}, from ${project} ${role} on ${r.host}`}>
                <span class={'rv-state s-' + r.state + (r.verdict ? ' v-' + r.verdict : '')}>{word}</span>
                <span class="rp-who">
                  <i class="pdot" aria-hidden="true" style={{ '--pc': projectColour(r.colour) }} />
                  <span class="rp-whotext">
                    <Exact text={project} />
                    {role && (
                      <>
                        {' · '}
                        <Exact text={role} />
                      </>
                    )}
                    <span class="rp-host"> · {r.host}</span>
                  </span>
                </span>
                <span class="rp-title">
                  <Exact text={r.title} />
                  <span class="rv-ver">v{r.version}</span>
                  <span class="rv-holds">{holdsWords(r.files)}</span>
                </span>
                <time class="rp-time" dateTime={r.at} title={r.at ? new Date(r.at).toLocaleString() : ''}>
                  {ago(r.at, now)}
                </time>
              </button>
              <DismissReport id={r.id} title={r.title} what="review" onDismiss={() => st.dismiss(r.id)} />
            </li>
          );
        })}
        {st.loaded && shown.length === 0 && <li class="rp-empty">No reviews. When an agent hands you writing to read and judge, it shows up here and on its card.</li>}
        {st.error && <li class="rp-empty bad">{st.error}</li>}
      </ol>
    </section>
  );
}
