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

interface DrawerState {
  kind: DrawerKind;
  sid: string;
  /** The session as last seen, so the drawer survives the session leaving the list. */
  last: Session;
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
  const projects = hub.registry?.projects ?? [];
  const offline = hub.got && !hub.connected;

  useEffect(() => {
    const n = L.counts.blocking;
    document.title = (n > 0 ? `(${n}) ` : '') + 'Bridge' + (offline ? ' (offline)' : '');
  }, [L.counts.blocking, offline]);

  // j / k move focus through cards and rows; c copies the focused card's attach hint;
  // t / r open the focused card's terminal / transcript. None of them while a drawer is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const act = cardAction(e, !!drawerRef.current);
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

  const common = { now, hoverId, onHover: setHoverId, onOpen: openDrawer };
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
  const allClear = hub.got && L.counts.blocking === 0 && L.counts.yourTurn === 0;

  if (acct.failed) return <SignInFailed />;

  return (
    <div class={'app' + (offline ? ' is-offline' : '') + (drawer ? ' has-drawer' : '')}>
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
          <li class={'c-blocking' + (L.counts.blocking ? ' on' : '')}>
            <b>{L.counts.blocking}</b>
            <span>blocking</span>
          </li>
          <li class={'c-turn' + (L.counts.yourTurn ? ' on' : '')}>
            <b>{L.counts.yourTurn}</b>
            <span>your turn</span>
          </li>
          <li class="c-working">
            <b>{L.counts.working}</b>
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
                blocking={L.counts.blocking}
                yourTurn={L.counts.yourTurn}
                hoverId={hoverId}
                onHover={setHoverId}
                onPick={pick}
                offline={offline}
              />
            ) : (
              <p class="connecting">Connecting to the hub…</p>
            )}
          </div>
          <Ribbon items={hub.timeline} now={now} />
        </section>

        <aside class="side" aria-label="Sessions">
          <section class="lane lane-needs" id="needs" aria-labelledby="h-needs" tabIndex={-1}>
            <div class="lanehead">
              <h2 id="h-needs">Needs you</h2>
              <span class={'count' + (L.counts.blocking ? ' amber' : '')}>{L.counts.blocking}</span>
              <span class="grow" />
              <span class="keys" aria-hidden="true">
                J K move · C copy{anyOpen ? ' · T terminal · R transcript' : ''}
              </span>
            </div>
            {!hub.got ? (
              <p class="connecting">Waiting for the first update…</p>
            ) : L.needs.length === 0 ? (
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
    </div>
  );
}

function Ribbon({ items, now }: { items: TimelineItem[]; now: number }) {
  // Re-filter once a minute is plenty; `now` ticks every second.
  const minute = Math.floor(now / 60000);
  const shown = useMemo(() => ribbonItems(items, now), [items, minute]);
  const track = useRef<HTMLOListElement>(null);
  const lastId = shown.length ? shown[shown.length - 1].id : 0;
  useLayoutEffect(() => {
    const el = track.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [lastId]);
  return (
    <section class="ribbon" aria-labelledby="h-ribbon">
      <h2 id="h-ribbon">Ribbon · last hour</h2>
      {shown.length ? (
        <ol class="track" ref={track} tabIndex={0} aria-label="What happened in the last hour, oldest first">
          {shown.map((it) => {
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
