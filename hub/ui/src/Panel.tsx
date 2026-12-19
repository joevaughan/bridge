// Right column: Needs you (large cards), Your turn (compact cards), Working (rows).
import { CtlAnswered, CtlMark } from './Controller';
import type { Session } from './types';
import { projectColour } from './colour';
import { attachCommand, cardDomId, elapsedSince, headline, rowWhat, who } from './model';
import { CopyHint, DismissButton } from './controls';
import type { DrawerKind } from './drawerkeys';
import { useEffect, useRef, useState } from 'preact/hooks';
import { Decide, inFlight, RequestView } from './RequestCard';
import { AskPanel, asksInFlight, UndeliveredLine } from './Ask';
import type { Undelivered } from './reports';
import type { HostCaps } from './types';
import { CardMenu, PromptBox, SentAttachLine, SteerControls } from './Steer';
import { ReviewBlock, type OpenReview } from './Reviews';
import { ReportLine } from './Reports';
import { waitsOnYou } from './reports';

/** How long "Already answered at the terminal." stays when a request vanishes mid-decision. */
const GONE_NOTE_MS = 2500;

/**
 * The request to show: the session's, or, for a moment after it vanished while a decision was
 * on its way, the one that vanished (flagged gone). Otherwise nothing: no stale buttons.
 */
function useShown<T extends { id: string }>(req: T | null | undefined, flying: Set<string>): { req: T | null; gone: boolean } {
  const last = useRef<T | null>(null);
  const [linger, setLinger] = useState<T | null>(null);
  const cur = req ?? null;
  // Decided during render so a vanished request never renders its buttons, not even once.
  const vanished = !cur && last.current && flying.has(last.current.id) ? last.current : null;
  useEffect(() => {
    if (vanished) setLinger(vanished);
    last.current = cur;
  });
  useEffect(() => {
    if (!linger) return;
    const t = setTimeout(() => setLinger(null), GONE_NOTE_MS);
    return () => clearTimeout(t);
  }, [linger]);
  if (cur) return { req: cur, gone: false };
  const g = vanished ?? linger;
  return g ? { req: g, gone: true } : { req: null, gone: false };
}

/** Terminal / Transcript (1.3). `compact` for Working rows: icon buttons with a tooltip. */
function OpenButton({ kind, s, onOpen, compact }: { kind: DrawerKind; s: Session; onOpen: OpenDrawer; compact?: boolean }) {
  const term = kind === 'terminal';
  const what = term ? `Open the terminal of ${who(s)} on ${s.host}` : `Read the transcript of ${who(s)} on ${s.host}`;
  return (
    <button
      type="button"
      class={'open ' + (term ? 'o-term' : 'o-tr') + (compact ? ' compact' : '')}
      data-open={kind}
      aria-label={what}
      title={term ? `${what} (T)` : `${what} (R)`}
      aria-haspopup="dialog"
      onClick={(e) => {
        e.stopPropagation();
        onOpen(kind, s, e.currentTarget as HTMLElement);
      }}
    >
      {term ? (
        <svg class="ic" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
          <rect x="1.5" y="2.5" width="13" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.4" />
          <path d="M4.5 6.2 6.8 8 4.5 9.8M8.2 10.2h3.3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      ) : (
        <svg class="ic" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
          <path d="M3 3.5h10M3 6.5h10M3 9.5h7M3 12.5h5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
        </svg>
      )}
      {!compact && <span>{term ? 'Terminal' : 'Transcript'}</span>}
    </button>
  );
}

export type OpenDrawer = (kind: DrawerKind, s: Session, from: HTMLElement) => void;

interface Common {
  now: number;
  hoverId: string | null;
  onHover: (id: string | null) => void;
  /** Open the terminal or transcript drawer (1.3). */
  onOpen: OpenDrawer;
  /** Open a report in the drawer (2.2). */
  onReport: (id: string, s: Session, from: HTMLElement) => void;
  /** 2.2: answers that were never delivered, by session id, and how to hide one for this visit. */
  undelivered: Map<string, Undelivered[]>;
  onDismissUndelivered: (id: string) => void;
  /** 2.3: what each host lets the Bridge do (null: an older hub). */
  caps: Record<string, HostCaps> | null;
  /** 3.1: open a review on the desk. */
  onReview: OpenReview;
}

/** 2.3: the steering foot: mode chip and Interrupt, then the menu with End… and Dismiss. */
function SteerFoot({ s, c }: { s: Session; c: Common }) {
  const term = (x: Session, el: HTMLElement) => c.onOpen('terminal', x, el);
  return (
    <>
      <SteerControls s={s} caps={c.caps?.[s.host] ?? null} onOpenTerminal={term} />
      <span class="grow" />
      <CardMenu s={s} onOpenTerminal={term}>
        <DismissButton id={s.id} who={who(s)} host={s.host} />
      </CardMenu>
    </>
  );
}

function Undelivereds({ s, c }: { s: Session; c: Common }) {
  const list = c.undelivered.get(s.id);
  if (!list || !list.length) return null;
  return (
    <>
      {list.map((u) => (
        <UndeliveredLine key={u.id} u={u} onDismiss={c.onDismissUndelivered} />
      ))}
    </>
  );
}

function linkProps(s: Session, c: Common) {
  return {
    id: cardDomId(s.id),
    tabIndex: 0,
    'data-nav': '',
    'data-sid': s.id,
    onMouseEnter: () => c.onHover(s.id),
    onMouseLeave: () => c.onHover(null),
    onFocusIn: () => c.onHover(s.id),
    onFocusOut: (e: FocusEvent) => {
      const to = e.relatedTarget as Node | null;
      if (!to || !(e.currentTarget as HTMLElement).contains(to)) c.onHover(null);
    },
  };
}

function Dot({ s }: { s: Session }) {
  return <i class="pdot" aria-hidden="true" style={{ '--pc': projectColour(s.colour) }} />;
}

function Meta({ s, pill, pillClass, extra }: { s: Session; pill: string; pillClass: string; extra?: preact.ComponentChildren }) {
  const text = who(s) + ' · ' + s.host;
  return (
    <div class="meta">
      <Dot s={s} />
      <span class="who" title={s.workspace_name ? `${text} (${s.workspace_name})` : text}>
        <span class="who-name">{text}</span>
        <CtlMark s={s} />
      </span>
      {extra}
      <span class={'pill ' + pillClass}>{pill}</span>
    </div>
  );
}

export function NeedsCard({ s, ...c }: { s: Session } & Common) {
  const cmd = attachCommand(s);
  const permission = s.status === 'needs_permission';
  const shown = useShown(s.request, inFlight);
  const req = shown.req;
  const asked = useShown(s.ask, asksInFlight);
  const ask = asked.req;
  const options = req || ask ? [] : (s.need_options ?? []);
  // Waiting on you only because of a blocked report (no request, no question, not a blocking status).
  const blockedReport = s.report?.kind === 'blocked' && waitsOnYou(s) && !req && !ask && s.status !== 'needs_permission' && s.status !== 'needs_input';
  const head = req
    ? req.questions
      ? req.questions.length > 1
        ? `Asked you ${req.questions.length} questions`
        : 'Asked you a question'
      : `Permission: ${req.tool}`
    : ask
      ? 'Asked you a question'
      : s.review
        ? 'For review'
        : blockedReport
          ? 'Reported blocked'
          : headline(s);
  const sub = [s.title && s.title !== s.detail ? s.title : '', s.subagents > 0 ? `${s.subagents} subagent${s.subagents > 1 ? 's' : ''} running` : '']
    .filter(Boolean)
    .join(' · ');
  return (
    <article
      class={'card blocking' + (req ? ' has-request' : '') + (ask ? ' has-ask' : '') + (c.hoverId === s.id ? ' linked' : '')}
      aria-label={
        `Blocking: ${who(s)} on ${s.host}` +
        (req && !shown.gone ? (req.questions ? ', question you can answer here' : `, ${req.tool} request you can decide here`) : '') +
        (ask && !asked.gone ? ', question you can answer here' : '')
      }
      {...linkProps(s, c)}
      onKeyDown={(e: KeyboardEvent) => {
        // 3.1: Enter on the card opens its review.
        if (s.review && e.key === 'Enter' && e.target === e.currentTarget) {
          e.preventDefault();
          c.onReview(s.review.id, e.currentTarget as HTMLElement);
        }
      }}
    >
      <Meta s={s} pill={(s.review && !req && !ask ? 'review · ' : 'blocking · ') + elapsedSince(s.review && !req && !ask ? s.review.since || s.status_since : s.status_since, c.now)} pillClass="amber" />
      <h3 class="headline">{head}</h3>
      {s.report && <ReportLine r={s.report} onOpen={(id, el) => c.onReport(id, s, el)} />}
      {req ? (
        <>
          {!req.questions && <RequestView req={req} />}
          <Decide key={req.id} req={req} host={s.host} gone={shown.gone} />
        </>
      ) : (
        !ask && !blockedReport && !s.review && s.detail && s.detail !== headline(s) && <p class={'detail' + (permission ? ' code' : '')}>{s.detail}</p>
      )}
      {s.review && (
        <>
          {(req || ask) && <p class="ask-also">Also waiting: a review</p>}
          <ReviewBlock r={s.review} onOpen={c.onReview} />
        </>
      )}
      {ask && <AskPanel key={ask.id} ask={ask} host={s.host} gone={asked.gone} withRequest={!!req} />}
      <Undelivereds s={s} c={c} />
      {s.answered_by_controller && <CtlAnswered a={s.answered_by_controller} now={c.now} />}
      <SentAttachLine s={s} />
      {options.length > 0 && (
        <div class="options">
          <p class="options-note">Answer in the terminal</p>
          <ul class="chips" aria-label="Options offered">
            {options.map((o, i) => (
              <li key={i} class="opt">
                {o}
              </li>
            ))}
          </ul>
        </div>
      )}
      {sub && <p class="sub">{sub}</p>}
      {/* 2.3: no prompt box while a request, a question or a terminal dialog is open: it would be refused. */}
      {s.steer && !s.request && !s.ask && !req && !ask && !permission && s.status !== 'needs_input' && <PromptBox s={s} onOpenTerminal={(x, el) => c.onOpen('terminal', x, el)} />}
      <div class={'foot' + (s.steer ? ' steer' : '')}>
        {s.terminal ? (
          <OpenButton kind="terminal" s={s} onOpen={c.onOpen} />
        ) : cmd ? (
          <CopyHint cmd={cmd} />
        ) : (ask || s.review) && !req ? (
          // A question asked through the Bridge can only be answered here, not at the terminal.
          <span class="foot-note">{`Session on ${s.host}`}</span>
        ) : (
          <span class="foot-note">{`Answer in its terminal on ${s.host}`}</span>
        )}
        {s.transcript && <OpenButton kind="transcript" s={s} onOpen={c.onOpen} />}
        {s.steer ? <SteerFoot s={s} c={c} /> : <DismissButton id={s.id} who={who(s)} host={s.host} />}
      </div>
    </article>
  );
}

export function TurnCard({ s, ...c }: { s: Session } & Common) {
  const cmd = attachCommand(s);
  const foot = !!cmd || !!s.terminal || !!s.transcript || !!s.steer;
  return (
    <article class={'card turn' + (s.status === 'interrupted' ? ' interrupted' : '') + (c.hoverId === s.id ? ' linked' : '')} aria-label={`${s.status === 'interrupted' ? 'Interrupted from the Bridge' : 'Finished'}: ${who(s)} on ${s.host}`} {...linkProps(s, c)}>
      <Meta
        s={s}
        pill={(s.status === 'interrupted' ? 'interrupted · ' : 'finished · ') + elapsedSince(s.status_since, c.now)}
        pillClass={s.status === 'interrupted' ? 'calm intr' : 'calm'}
        extra={s.idle ? <span class="idle-tag">idle</span> : undefined}
      />
      {s.report && <ReportLine r={s.report} onOpen={(id, el) => c.onReport(id, s, el)} />}
      <Undelivereds s={s} c={c} />
      {s.answered_by_controller && <CtlAnswered a={s.answered_by_controller} now={c.now} />}
      <SentAttachLine s={s} />
      <div class="turn-body">
        <p class="detail turn-detail">{s.status === 'interrupted' ? 'Interrupted from the Bridge.' + (s.last_prompt ? ` It was on: ${s.last_prompt}` : '') : s.detail || s.last_prompt || 'Finished.'}</p>
        {!foot && <DismissButton id={s.id} who={who(s)} host={s.host} />}
      </div>
      {s.steer && <PromptBox s={s} onOpenTerminal={(x, el) => c.onOpen('terminal', x, el)} />}
      {foot && (
        <div class={'foot' + (s.steer ? ' steer' : '')}>
          {s.terminal ? <OpenButton kind="terminal" s={s} onOpen={c.onOpen} /> : cmd ? <CopyHint cmd={cmd} /> : null}
          {s.transcript && <OpenButton kind="transcript" s={s} onOpen={c.onOpen} />}
          {s.steer ? <SteerFoot s={s} c={c} /> : <DismissButton id={s.id} who={who(s)} host={s.host} />}
        </div>
      )}
    </article>
  );
}

export function WorkRow({ s, ...c }: { s: Session } & Common) {
  const [steering, setSteering] = useState(false);
  const what = rowWhat(s);
  const label = s.stale ? 'stale' : s.status === 'ready' ? 'ready' : s.status === 'interrupted' ? 'interrupted' : 'working';
  const since = s.stale ? s.last_event_at : s.status_since;
  const agents = s.status === 'working' && !s.stale && s.subagents > 0 ? ` · +${s.subagents} agent${s.subagents > 1 ? 's' : ''}` : '';
  return (
    <li class={'row ' + label + (c.hoverId === s.id ? ' linked' : '')} {...linkProps(s, c)}>
      <Dot s={s} />
      <span class="who" title={who(s)}>
        <span class="who-name">{who(s)}</span>
        <CtlMark s={s} />
      </span>
      <span class="what" title={what}>
        <span class="host">{s.host}</span>
        {what}
      </span>
      <span class="state">
        {label} {elapsedSince(since, c.now)}
        {agents}
      </span>
      {s.terminal || s.transcript || s.steer ? (
        <span class="racts">
          {s.steer && (
            <button
              type="button"
              class={'open compact o-steer' + (steering ? ' on' : '')}
              aria-expanded={steering}
              aria-label={`Steer ${who(s)} on ${s.host}`}
              title="Steer: prompt, interrupt, mode, end"
              data-steer-toggle=""
              onClick={(e) => {
                e.stopPropagation();
                setSteering(!steering);
              }}
            >
              <svg class="ic" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
                <path d="M2.5 11.5 6 8 2.5 4.5M7.5 12h6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                <circle cx="12.5" cy="5" r="1.6" fill="currentColor" />
              </svg>
            </button>
          )}
          {s.terminal ? <OpenButton kind="terminal" s={s} onOpen={c.onOpen} compact /> : <span class="open-ph" aria-hidden="true" />}
          {s.transcript ? <OpenButton kind="transcript" s={s} onOpen={c.onOpen} compact /> : <span class="open-ph" aria-hidden="true" />}
          <DismissButton id={s.id} who={who(s)} host={s.host} />
        </span>
      ) : (
        <DismissButton id={s.id} who={who(s)} host={s.host} />
      )}
      {steering && s.steer && (
        <div class="row-steer" onClick={(e) => e.stopPropagation()}>
          <PromptBox s={s} startOpen onOpenTerminal={(x, el) => c.onOpen('terminal', x, el)} />
          <div class="foot steer">
            <SteerFoot s={s} c={c} />
          </div>
        </div>
      )}
      {s.answered_by_controller && (
        <div class="row-undl">
          <CtlAnswered a={s.answered_by_controller} now={c.now} />
        </div>
      )}
      {!steering && (
        <div class="row-undl row-att">
          <SentAttachLine s={s} />
        </div>
      )}
      {c.undelivered.get(s.id)?.length ? (
        <div class="row-undl">
          <Undelivereds s={s} c={c} />
        </div>
      ) : null}
    </li>
  );
}
