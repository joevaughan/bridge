import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useHub } from './hub';
import { BridgeMap } from './BridgeMap';
import { NeedsCard, TurnCard, WorkRow, type OpenDrawer } from './Panel';
import { cardDomId, clock, fmtElapsed, hostDots, lanes, ribbonItems, ribbonPhrase } from './model';
import { projectColour } from './colour';
import type { HostSeen, Session, TimelineItem } from './types';
import { SignInFailed, UserChip, useAccount } from './account';
import { cardAction, type DrawerKind } from './drawerkeys';
import { TerminalDrawer } from './TerminalDrawer';
import { TranscriptDrawer } from './TranscriptDrawer';
import { enrichReport, KindIcon, ReportDrawer, ReportsPanel } from './Reports';
import { useReports } from './useReports';
import { useAsks } from './useAsks';
import { useLaunches } from './useLaunches';
import { useReviews } from './useReviews';
import { FeedTabs, LoneReviewCard, ReviewsPanel } from './Reviews';
import { ReviewDesk } from './ReviewDesk';
import { cardSessionIds, hashFor, loneReviewsOf, reviewFromHash } from './review';
import { NewSession, TrustAsk } from './NewSession';
import { AskPanel, UndeliveredLine } from './Ask';
import { folderName, orphanAsks } from './reports';
import { KIND_LABEL, type Report } from './reports';
import { Exact } from './RequestCard';
import { visible } from './decide';
import { useController } from './useController';
import { ControllerChip, ControllerPanel } from './Controller';

interface DrawerState {
  kind: DrawerKind;
  sid: string;
  /** The session as last seen, so the drawer survives the session leaving the list (null: none). */
  last: Session | null;
  /** 2.2: the report shown, for kind 'report'. */
  report?: Report;
  /** The button that opened it: focus goes back there on close. */
  from: HTMLElement | null;
}

const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

export function App() {
  const hub = useHub();
  const acct = useAccount();
  const [now, setNow] = useState(() => Date.now());
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [drawer, setDrawer] = useState<DrawerState | null>(null);
  const drawerRef = useRef(drawer);
  drawerRef.current = drawer;

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const L = useMemo(() => lanes(hub.sessions), [hub.sessions]);
  const reports = useReports(hub.liveSeq, hub.liveReport, hub.connected, !!acct.name, hub.goneSeq, hub.goneReport);
  // 2.2: questions that belong to no session the screen knows.
  const { asks: allAsks, undelivered: allUndelivered } = useAsks(!!acct.name, hub.lastAt);
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  const dismissUndelivered = (id: string) => setDismissed((d) => new Set(d).add(id));
  // The sessions that have a card. An ended session is still in the hub's list but has none, so
  // whatever hangs on a card (an undelivered answer, a pending review) must stand alone for it.
  const sessionIds = useMemo(() => cardSessionIds(hub.sessions), [hub.sessions]);
  // Undelivered answers: under the session's card when it still exists, else in the group below.
  const undeliveredBySession = useMemo(() => {
    const m = new Map<string, typeof allUndelivered>();
    for (const u of allUndelivered) if (!dismissed.has(u.id) && u.session_id && sessionIds.has(u.session_id)) m.set(u.session_id, [...(m.get(u.session_id) ?? []), u]);
    return m;
  }, [allUndelivered, dismissed, sessionIds]);
  const loneUndelivered = allUndelivered.filter((u) => !dismissed.has(u.id) && !(u.session_id && sessionIds.has(u.session_id)));
  const orphans = useMemo(
    () => orphanAsks(allAsks, new Set(hub.sessions.map((x) => x.id)), new Set(hub.sessions.flatMap((x) => (x.ask ? [x.ask.id] : [])))),
    [allAsks, hub.sessions],
  );
  // The hub's counts when it sends them (2.2: they include every pending question and unread
  // blocked report); else our own, plus the questions without a session.
  // 2.3: launches waiting for "trust this folder?" wait on you too (the hub's counts do not hold them).
  const launches = useLaunches(!!acct.name, hub.launchSeq, hub.liveLaunch, hub.connected);
  const trusts = launches.list.filter((x) => x.state === 'needs_trust');
  // The launch the form is following; kept for the tab, so a reload mid-launch finds it again.
  const [activeLaunch, setActiveLaunchState] = useState<string | null>(() => {
    try {
      return sessionStorage.getItem('bridge.launch.active');
    } catch {
      return null;
    }
  });
  const setActiveLaunch = (id: string | null) => {
    setActiveLaunchState(id);
    try {
      if (id) sessionStorage.setItem('bridge.launch.active', id);
      else sessionStorage.removeItem('bridge.launch.active');
    } catch {
      /* private mode: memory only */
    }
  };
  // 3.1: reviews. The desk is open when the address says `#review=<id>`.
  const reviews = useReviews(!!acct.name, hub.reviewSeq, hub.connected);
  const loneReviews = loneReviewsOf(reviews.list, sessionIds);
  const [deskId, setDeskId] = useState<string | null>(() => reviewFromHash(location.hash));
  const deskFrom = useRef<HTMLElement | null>(null);
  const deskRef = useRef(deskId);
  deskRef.current = deskId;
  useEffect(() => {
    const on = () => setDeskId(reviewFromHash(location.hash));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const openReview = (id: string, from: HTMLElement | null) => {
    if (from) deskFrom.current = from;
    location.hash = hashFor(id);
  };
  const closeDesk = () => {
    const id = deskRef.current;
    history.replaceState(null, '', location.pathname + location.search);
    setDeskId(null);
    // Focus goes back to what opened the desk: the same button, else the review's card or row.
    requestAnimationFrame(() => {
      const from = deskFrom.current;
      const sid = reviews.list.find((r) => r.id === id)?.session_id;
      const target =
        (from && from.isConnected ? from : null) ??
        (from?.id ? document.getElementById(from.id) : null) ??
        document.querySelector<HTMLElement>(`[data-open-review="${CSS.escape(id ?? '')}"]`) ??
        (sid ? document.getElementById(cardDomId(sid)) : null);
      target?.focus();
      deskFrom.current = null;
    });
  };
  const [feedTab, setFeedTab] = useState<'reports' | 'reviews'>('reports');
  // 4.1: the controller. Its panel is a drawer; the chat and the draft live here, not in it.
  const ctl = useController(!!acct.name, hub.controllerSeq, hub.chatSeq, hub.attachmentSeq);
  const ctlOpen = drawer?.kind === 'controller';
  useEffect(() => {
    if (ctl.open !== ctlOpen) ctl.setOpen(ctlOpen);
  }, [ctlOpen]);
  useEffect(() => {
    // Turned off on the hub while open: the panel goes.
    if (ctlOpen && ctl.info.state !== 'on') closeDrawer();
  }, [ctl.info.state]);
  const base = hub.counts ?? { ...L.counts, blocking: L.counts.blocking + orphans.length + loneReviews.length };
  const counts = { ...base, blocking: base.blocking + trusts.length };
  const projects = hub.registry?.projects ?? [];
  const offline = hub.got && !hub.connected;

  useEffect(() => {
    const n = counts.blocking;
    document.title = (n > 0 ? `(${n}) ` : '') + 'Bridge' + (offline ? ' (offline)' : '');
  }, [counts.blocking, offline]);

  // j / k move focus through cards and rows; c copies the focused card's attach hint;
  // t / r open the focused card's terminal / transcript. None of them while a drawer is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const act = cardAction(e, !!drawerRef.current || !!deskRef.current);
      if (!act) return;
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
      const key = act === 'next' ? 'j' : act === 'prev' ? 'k' : act;
      if (act === 'terminal' || act === 'transcript') {
        const card = el?.closest<HTMLElement>('[data-nav]');
        const btn = card?.querySelector<HTMLButtonElement>(`button[data-open="${act}"]`);
        if (btn) {
          btn.click();
          e.preventDefault();
        }
      } else if (key === 'j' || key === 'k') {
        const items = [...document.querySelectorAll<HTMLElement>('[data-nav]')];
        if (!items.length) return;
        const cur = el?.closest<HTMLElement>('[data-nav]');
        let i = cur ? items.indexOf(cur) : -1;
        i = key === 'j' ? Math.min(items.length - 1, i + 1) : i < 0 ? 0 : Math.max(0, i - 1);
        items[i].focus({ preventScroll: true });
        items[i].scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
        e.preventDefault();
      } else if (act === 'copy') {
        const card = el?.closest<HTMLElement>('[data-nav]');
        const btn = card?.querySelector<HTMLButtonElement>('button[data-copy]');
        if (btn) {
          btn.click();
          e.preventDefault();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const pick = (id: string) => {
    const el = document.getElementById(cardDomId(id));
    if (!el) return;
    el.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
    el.focus({ preventScroll: true });
    setHoverId(id);
  };

  const openDrawer: OpenDrawer = (kind, s, from) => setDrawer({ kind, sid: s.id, last: s, from });
  /** 2.2: open a report in the drawer and mark it read. */
  const openReport = (r: Report, from: HTMLElement | null) => {
    const s = r.session_id ? (hub.sessions.find((x) => x.id === r.session_id) ?? null) : null;
    setDrawer({ kind: 'report', sid: r.session_id ?? '', last: s, report: r, from });
    reports.read(r.id);
    if (!r.full)
      void reports.full(r.id, r.session_id).then((f) => {
        if (f) setDrawer((d) => (d && d.kind === 'report' && d.report?.id === r.id ? { ...d, report: f } : d));
      });
  };
  const openReportById = (id: string, s: Session, from: HTMLElement) => {
    const have = reports.list.find((x) => x.id === id);
    const stub: Report = have ?? {
      id, session_id: s.id, host: s.host, label: s.label, kind: s.report?.kind ?? 'done', title: s.report?.title ?? '', summary: '', artifacts: [], next: '',
      at: s.report?.at ?? '', unread: !!s.report?.unread, full: false, project_name: s.project_name, role: s.role, colour: s.colour, agent_type: '', cwd: s.cwd,
    };
    openReport(stub, from);
  };
  const closeDrawer = () => {
    const d = drawerRef.current;
    setDrawer(null);
    if (!d) return;
    // Back to the button that opened it, or the same button on the card's new element,
    // or the card itself.
    requestAnimationFrame(() => {
      const card = document.getElementById(cardDomId(d.sid));
      const target =
        (d.from && d.from.isConnected ? d.from : null) ?? card?.querySelector<HTMLElement>(`button[data-open="${d.kind}"]`) ?? card;
      target?.focus({ preventScroll: false });
    });
  };
  const anyOpen = hub.sessions.some((x) => x.terminal || x.transcript);
  const drawerSession = drawer ? (hub.sessions.find((x) => x.id === drawer.sid) ?? drawer.last) : null;

  const common = { now, hoverId, onHover: setHoverId, onOpen: openDrawer, onReport: openReportById, undelivered: undeliveredBySession, onDismissUndelivered: dismissUndelivered, caps: hub.hostCaps, onReview: openReview };
  /** 2.3: light a session's card and node up for a few seconds (a launch has just started it). */
  const showCard = (sid: string) => {
    pick(sid);
    setHoverId(sid);
    setTimeout(() => setHoverId((h) => (h === sid ? null : h)), 5000);
  };
  const openLaunch = (from: HTMLElement | null) => setDrawer({ kind: 'launch', sid: '', last: null, from });
  const projectsForReports = hub.registry?.projects ?? [];
  const reportItems = useMemo(
    () => reports.list.map((r) => enrichReport(r, hub.sessions, projectsForReports)),
    [reports.list, hub.sessions, projectsForReports],
  );
  const showReports = reports.enabled;
  const hosts = hostDots(
    hub.hosts.map((h) => ({ ...h, token: h.token ?? (hub.hostTokens[h.host] as HostSeen['token']) })),
    hub.sessions,
    now,
    hub.hostAgents,
  );
  const reg = hub.registry;
  const noRegistry = reg !== null && (reg.source === null || reg.projects.length === 0) ;
  const regNote = !reg
    ? hub.registryFetchError
      ? `Registry unavailable (${hub.registryFetchError}).`
      : ''
    : noRegistry
      ? reg.error
        ? `No project registry loaded: ${reg.error}`
        : 'No project registry loaded. Every session is shown as Unsorted.'
      : '';
  const regWarning = reg && !noRegistry && reg.error ? reg.error : '';
  const nWorkspaces = reg?.workspaces.length ?? 0;
  const allClear = hub.got && counts.blocking === 0 && counts.yourTurn === 0;

  if (acct.failed) return <SignInFailed />;

  // 3.1: the review desk takes the screen over (the map and the lanes are hidden).
  if (deskId)
    return (
      <ReviewDesk
        key={deskId}
        id={deskId}
        sessions={hub.sessions}
        projects={hub.registry?.projects ?? []}
        refresh={hub.reviewSeq}
        onClose={closeDesk}
        onOpen={(id) => {
          location.hash = hashFor(id);
        }}
      />
    );

  return (
    <div class={'app' + (offline ? ' is-offline' : '') + (drawer ? ' has-drawer' : '') + (showReports ? ' has-reports' : '')}>
      <a class="skip" href="#needs">
        Skip to what needs you
      </a>
      <header class="top">
        <div class="brand">
          <svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true" focusable="false">
            <circle cx="13" cy="13" r="11" fill="none" stroke="#FBBF24" stroke-width="2" />
            <circle cx="13" cy="13" r="4" fill="#FBBF24" />
          </svg>
          <h1>Bridge</h1>
        </div>
        <ul class="counts" aria-label="Summary">
          <li class={'c-blocking' + (counts.blocking ? ' on' : '')}>
            <b>{counts.blocking}</b>
            <span>blocking</span>
          </li>
          <li class={'c-turn' + (counts.yourTurn ? ' on' : '')}>
            <b>{counts.yourTurn}</b>
            <span>your turn</span>
          </li>
          <li class="c-working">
            <b>{counts.working}</b>
            <span>working</span>
          </li>
        </ul>
        <span class="summary">
          {projects.length > 0 && `${projects.length} project${projects.length === 1 ? '' : 's'}`}
          {nWorkspaces > 1 && ` in ${nWorkspaces} workspaces`}
          {projects.length > 0 && ' · '}
          {L.open.length} session{L.open.length === 1 ? '' : 's'}
        </span>
        {regWarning && (
          <span class="reg-warn" role="note" title={regWarning}>
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <path d="M8 1.8 15 14H1z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" />
              <path d="M8 6.2v3.6M8 11.6v.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
            </svg>
            <span>registry error: {regWarning}</span>
          </span>
        )}
        <span class="grow" />
        <ul class="hosts" aria-label="Hosts">
          {hosts.map((h) => (
            <li key={h.host} data-up={h.up ? '1' : '0'} title={h.label} aria-label={h.label}>
              <i class="hd" aria-hidden="true" />
              <span class="hn">{h.host}</span>
              {h.nodeLow && (
                <svg class="hwarn" width="11" height="11" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <path d="M8 1.8 15 14H1z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />
                  <path d="M8 6.2v3.6M8 11.6v.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
                </svg>
              )}
              {h.age && <span class="ha">{h.age}</span>}
            </li>
          ))}
        </ul>
        <div class="conn" role="status" data-state={!hub.got && !hub.connected ? 'connecting' : hub.connected ? 'live' : 'down'}>
          <i class="led" aria-hidden="true" />
          <span>{!hub.got && !hub.connected ? 'connecting' : hub.connected ? 'live' : 'disconnected · data ' + fmtElapsed(now - hub.lastAt) + ' old'}</span>
        </div>
        {acct.name && <ControllerChip c={ctl} onOpen={(from) => setDrawer({ kind: 'controller', sid: '', last: null, from })} />}
        {acct.name && hub.hostCaps && (
          <button type="button" class="newsession" data-new-session="" onClick={(e) => openLaunch(e.currentTarget as HTMLElement)}>
            <svg class="ic" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
              <path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
            </svg>
            New session
          </button>
        )}
        {acct.name && <UserChip name={acct.name} username={acct.username} />}
        <a class="listlink" href="/list/">
          Plain list
        </a>
      </header>

      {(offline || (hub.authNeeded && !hub.connected)) && (
        <div class="banner" role="alert">
          {hub.authNeeded
            ? 'The hub needs an access token. Open this page once with ?token=<read token> in the address.'
            : 'Lost contact with the hub. Showing the last known state. Retrying automatically.'}
        </div>
      )}

      <div class="main">
        <section class="mapcol" aria-labelledby="h-map">
          <div class="maphead">
            <h2 id="h-map">Live map</h2>
            <span class="legend">
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <circle cx="6" cy="6" r="5" fill="#B4BEDB" />
              </svg>
              working
            </span>
            <span class="legend">
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <circle cx="6" cy="6" r="4.2" fill="none" stroke="#B4BEDB" stroke-width="1.6" />
              </svg>
              ready or finished
            </span>
            <span class="legend amber">
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <circle cx="6" cy="6" r="5" fill="#FBBF24" />
              </svg>
              waiting on you
            </span>
            {regNote && <span class="regnote">{regNote}</span>}
          </div>
          <div class="map">
            {hub.got || reg ? (
              <BridgeMap
                projects={projects}
                sessions={L.open}
                blocking={counts.blocking}
                yourTurn={counts.yourTurn}
                hoverId={hoverId}
                onHover={setHoverId}
                onPick={pick}
                offline={offline}
              />
            ) : (
              <p class="connecting">Connecting to the hub…</p>
            )}
          </div>
          <Ribbon items={hub.timeline} reports={reportItems} now={now} />
          {showReports &&
            (reviews.enabled && feedTab === 'reviews' ? (
              <ReviewsPanel st={reviews} items={reviews.list} now={now} onOpen={openReview} tabs={<FeedTabs tab={feedTab} setTab={setFeedTab} pending={reviews.list.filter((r) => r.state === 'pending').length} />} />
            ) : (
              <ReportsPanel
                st={reports}
                items={reportItems}
                now={now}
                onOpen={openReport}
                tabs={reviews.enabled ? <FeedTabs tab={feedTab} setTab={setFeedTab} pending={reviews.list.filter((r) => r.state === 'pending').length} /> : undefined}
              />
            ))}
        </section>

        <aside class="side" aria-label="Sessions">
          <section class="lane lane-needs" id="needs" aria-labelledby="h-needs" tabIndex={-1}>
            <div class="lanehead">
              <h2 id="h-needs">Needs you</h2>
              <span class={'count' + (counts.blocking ? ' amber' : '')}>{counts.blocking}</span>
              <span class="grow" />
              <span class="keys" aria-hidden="true">
                J K move · C copy{anyOpen ? ' · T terminal · R transcript' : ''}
              </span>
            </div>
            {trusts.length > 0 && (
              <div class="trusts">
                {trusts.map((l) => (
                  <article key={l.id} id={'launch-' + l.id.replace(/[^A-Za-z0-9_-]/g, '_')} class="card blocking trust-card" tabIndex={0} data-nav="" aria-label={`Trust this folder? A session starting on ${l.host}`}>
                    <div class="meta">
                      <i class="pdot" aria-hidden="true" />
                      <span class="who">
                        {l.label || 'new session'} · {l.host}
                      </span>
                      <span class="pill amber">starting</span>
                    </div>
                    <h3 class="headline">Trust this folder?</h3>
                    <p class="sub orphan-cwd">
                      <Exact text={l.cwd} />
                    </p>
                    <TrustAsk launch={l} launches={launches} />
                  </article>
                ))}
              </div>
            )}
            {loneReviews.length > 0 && (
              <div class="orphans">
                <h3 class="orphans-head">Reviews without a session</h3>
                {loneReviews.map((r) => (
                  <LoneReviewCard key={r.id} r={r} onOpen={openReview} />
                ))}
              </div>
            )}
            {(orphans.length > 0 || loneUndelivered.length > 0) && (
              <div class="orphans">
                <h3 class="orphans-head">Questions without a session</h3>
                {orphans.map((a) => (
                  <article key={a.id} id={'ask-' + a.id.replace(/[^A-Za-z0-9_-]/g, '_')} class="card blocking orphan has-ask" tabIndex={0} data-nav="" aria-label={`Question from ${a.host}${a.label ? ', ' + a.label : ''}`}>
                    <div class="meta">
                      <i class="pdot" aria-hidden="true" />
                      <span class="who" title={a.cwd || a.host}>
                        {a.label ? <Exact text={a.label} /> : <Exact text={folderName(a.cwd) || 'unknown folder'} />}
                        {' · '}
                        {a.host}
                      </span>
                      <span class="pill amber">{'asks · ' + fmtElapsed(now - (Date.parse(a.since) || now))}</span>
                    </div>
                    {a.cwd && (
                      <p class="sub orphan-cwd">
                        <Exact text={a.cwd} />
                      </p>
                    )}
                    <AskPanel ask={a} host={a.host} gone={false} withRequest={false} />
                  </article>
                ))}
                {loneUndelivered.map((u) => (
                  <div key={u.id} class="undl-lone">
                    <p class="undl-who">
                      {u.label ? <Exact text={u.label} /> : 'no session'} · {u.host}
                    </p>
                    <UndeliveredLine u={u} onDismiss={dismissUndelivered} />
                  </div>
                ))}
              </div>
            )}
            {!hub.got ? (
              <p class="connecting">Waiting for the first update…</p>
            ) : L.needs.length === 0 && orphans.length === 0 && loneUndelivered.length === 0 && trusts.length === 0 && loneReviews.length === 0 ? (
              <p class={'quietnote' + (allClear ? ' clear' : '')}>
                {allClear ? 'All clear. Nothing is waiting on you.' : 'Nothing is blocked on you.'}
              </p>
            ) : (
              <div class="cards">
                {L.needs.map((s) => (
                  <NeedsCard key={s.id} s={s} {...common} />
                ))}
              </div>
            )}
          </section>

          {L.turn.length > 0 && (
            <section class="lane lane-turn" aria-labelledby="h-turn">
              <div class="lanehead">
                <h2 id="h-turn">Your turn</h2>
                <span class="count">{L.turn.length}</span>
              </div>
              <div class="cards">
                {L.turn.map((s) => (
                  <TurnCard key={s.id} s={s} {...common} />
                ))}
              </div>
            </section>
          )}

          {hub.got && (
            <section class="lane lane-working" aria-labelledby="h-working">
              <div class="lanehead">
                <h2 id="h-working">Working</h2>
                <span class="count">{L.working.length}</span>
              </div>
              {L.working.length ? (
                <ul class="rows">
                  {L.working.map((s) => (
                    <WorkRow key={s.id} s={s} {...common} />
                  ))}
                </ul>
              ) : (
                <p class="quietnote">No sessions running.</p>
              )}
            </section>
          )}
        </aside>
      </div>
      {drawer && drawerSession && drawer.kind === 'terminal' && <TerminalDrawer key={'t:' + drawer.sid} s={drawerSession} terminalKind={hub.hostAgents?.[drawerSession.terminal?.host || drawerSession.host]?.terminal_kind} onClose={closeDrawer} />}
      {drawer && drawerSession && drawer.kind === 'transcript' && <TranscriptDrawer key={'r:' + drawer.sid} s={drawerSession} onClose={closeDrawer} />}
      {drawer && drawer.kind === 'launch' && (
        <NewSession
          caps={hub.hostCaps ?? {}}
          projects={hub.registry?.projects ?? []}
          launches={launches}
          active={activeLaunch}
          setActive={setActiveLaunch}
          sessions={hub.sessions}
          onOpenTerminal={(s) => setDrawer({ kind: 'terminal', sid: s.id, last: s, from: drawer.from })}
          onShowCard={showCard}
          onClose={closeDrawer}
        />
      )}
      {drawer && drawer.kind === 'controller' && <ControllerPanel c={ctl} sessions={hub.sessions} now={now} onClose={closeDrawer} />}
      {drawer && drawer.kind === 'report' && drawer.report && (
        <ReportDrawer
          key={'p:' + drawer.report.id}
          r={enrichReport(drawer.report, hub.sessions, projectsForReports)}
          s={drawer.sid ? (hub.sessions.find((x) => x.id === drawer.sid) ?? null) : null}
          colour={projectColour(enrichReport(drawer.report, hub.sessions, projectsForReports).colour)}
          now={now}
          onClose={closeDrawer}
          onDismiss={() => {
            reports.dismiss(drawer.report!.id);
            closeDrawer();
          }}
          onOpenSession={(kind, s) => setDrawer({ kind, sid: s.id, last: s, from: drawer.from })}
        />
      )}
    </div>
  );
}

function Ribbon({ items, reports, now }: { items: TimelineItem[]; reports: Report[]; now: number }) {
  // Re-filter once a minute is plenty; `now` ticks every second.
  const minute = Math.floor(now / 60000);
  const shown = useMemo(() => ribbonItems(items, now), [items, minute]);
  // 2.2: reports of the last hour, each with its kind's glyph, in time order with the rest.
  const reps = useMemo(() => reports.filter((r) => r.at && now - Date.parse(r.at) <= 3600_000 && now - Date.parse(r.at) >= -60_000), [reports, minute]);
  const all = useMemo(
    () =>
      [...shown.map((it) => ({ t: Date.parse(it.ts), it, r: null as Report | null })), ...reps.map((r) => ({ t: Date.parse(r.at), it: null as TimelineItem | null, r }))].sort(
        (a, b) => a.t - b.t,
      ),
    [shown, reps],
  );
  const track = useRef<HTMLOListElement>(null);
  const lastId = all.length ? (all[all.length - 1].it?.id ?? all[all.length - 1].r?.id ?? 0) : 0;
  useLayoutEffect(() => {
    const el = track.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [lastId]);
  return (
    <section class="ribbon" aria-labelledby="h-ribbon">
      <h2 id="h-ribbon">Ribbon · last hour</h2>
      {all.length ? (
        <ol class="track" ref={track} tabIndex={0} aria-label="What happened in the last hour, oldest first">
          {all.map(({ it, r }) => {
            if (r) {
              const proj = r.project_name || r.label;
              return (
                <li key={'r' + r.id} class={'chip rchip k-' + r.kind} title={`${clock(r.at)} · ${visible(proj)} · ${r.host}\n${KIND_LABEL[r.kind]}: ${visible(r.title)}`}>
                  <time dateTime={r.at}>{clock(r.at)}</time>
                  <KindIcon kind={r.kind} size={13} />
                  <span class="phrase">
                    <Exact text={r.title} />
                  </span>
                </li>
              );
            }
            if (!it) return null;
            const phrase = ribbonPhrase(it);
            const proj = it.project_name || it.project;
            return (
              <li key={it.id} class={'chip' + (it.kind === 'asked' ? ' amber' : '')} title={`${clock(it.ts)} · ${proj} · ${it.host}\n${phrase}`}>
                <time dateTime={it.ts}>{clock(it.ts)}</time>
                <i class="pdot" aria-hidden="true" style={{ '--pc': projectColour(it.colour) }} />
                <span class="phrase">{phrase}</span>
              </li>
            );
          })}
        </ol>
      ) : (
        <p class="quietnote">Nothing happened in the last hour.</p>
      )}
    </section>
  );
}
