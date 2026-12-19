// Phase 4.1 on the screen (docs/PHASE4.md section 6): the Controller chip in the top bar, the
// Controller panel (Pause; Chat and Activity), and the marks on cards. Everything the controller
// or another session wrote is untrusted text: replies go through the review desk's renderer
// (mdrender.ts, no HTML), the rest through `Exact`.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Session } from './types';
import { DrawerShell } from './Drawer';
import { Exact } from './RequestCard';
import { render, type Block, type Leaf } from './mdrender';
import { clock } from './model';
import {
  activitySentence,
  atBottom,
  awaiting,
  chipState,
  CHIP_WORD,
  composerProblem,
  countWords,
  isSend,
  lastFromJoe,
  limitLines,
  outcomeWords,
  PAUSE_LINE,
  RUNNING_LINE,
  scrollAfter,
  shownActivity,
  stateWords,
  unreachable,
  chatMax,
  controllerStatus,
  ctlAnswerWords,
  optionLine,
  type CtlAnswer,
  type Limits,
  type ActivityItem,
  type ChatMessage,
  type Known,
} from './controller';
import type { ControllerState } from './useController';
import { AttachButton, AttachChips, SentAttachments, zoneProps } from './Attach';
import { textBudget } from './attach';

const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

/** The controller's glyph: a small dial. */
export function CtlGlyph({ size = 12 }: { size?: number }) {
  return (
    <svg class="ctl-ic" viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" stroke-width="1.5" />
      <path d="M8 8 11 5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
      <circle cx="8" cy="8" r="1.4" fill="currentColor" />
    </svg>
  );
}

/**
 * On a card or row, beside the name: the controller's own session, or one it started. It never
 * pushes the name out: as the name's column narrows the words shorten ("started by the
 * controller", "by controller"), then only the glyph stays (CSS container queries on `.who`).
 * The full words are always its title and accessible name.
 */
export function CtlMark({ s }: { s: Session }) {
  if (s.controller)
    return (
      <span class="ctl-mark self" data-ctl-mark="self" title="The controller's own session" aria-label="The controller's own session">
        <CtlGlyph size={11} />
        <span class="cm-s" aria-hidden="true">Controller</span>
      </span>
    );
  if (s.started_by === 'controller')
    return (
      <span class="ctl-mark" data-ctl-mark="started" title="started by the controller" aria-label="started by the controller">
        <CtlGlyph size={10} />
        <span class="cm-l" aria-hidden="true">started by the controller</span>
        <span class="cm-s" aria-hidden="true">by controller</span>
      </span>
    );
  return null;
}

/** A question of this session the controller answered: one quiet line that opens to the question and the answer. */
export function CtlAnswered({ a, now }: { a: CtlAnswer; now: number }) {
  const [open, setOpen] = useState(false);
  const t = Date.parse(a.at);
  return (
    <div class="ctl-ans" data-ctl-answered={a.id} onClick={(e) => e.stopPropagation()}>
      <button type="button" class="ctl-ansline" aria-expanded={open} onClick={() => setOpen(!open)}>
        <CtlGlyph size={11} />
        <span>Controller answered a question</span>
        {Number.isFinite(t) && (
          <time dateTime={a.at} title={new Date(t).toLocaleString()}>
            {' · '}
            {agoWords(now - t)}
          </time>
        )}
        <span class="ctl-anstoggle">{open ? 'hide' : 'show'}</span>
      </button>
      {open && (
        <div class="ctl-ansbody">
          <p class="ctl-anslabel">Question</p>
          <p class="ctl-anstext">
            <Exact text={a.question} />
          </p>
          <p class="ctl-anslabel">Its answer</p>
          <p class="ctl-anstext">
            <Exact text={ctlAnswerWords(a) || '(no words)'} />
          </p>
        </div>
      )}
    </div>
  );
}

function agoWords(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return `${h} h ago`;
}

// ---- the chip ------------------------------------------------------------------------------------

export function ControllerChip({ c, onOpen }: { c: ControllerState; onOpen: (from: HTMLElement) => void }) {
  const st = chipState(c.info);
  const ref = useRef<HTMLButtonElement>(null);
  const [pulsing, setPulsing] = useState(false);
  useEffect(() => {
    if (!c.pulse || reducedMotion()) return;
    setPulsing(true);
    const t = setTimeout(() => setPulsing(false), 1400);
    return () => clearTimeout(t);
  }, [c.pulse]);
  if (st === 'hidden') return null;
  const label = `Controller: ${st === 'paused' ? 'paused' : st}${c.unread ? ', a new reply' : ''}. Open the controller panel.`;
  return (
    <button
      ref={ref}
      type="button"
      class={'ctlchip s-' + st + (pulsing ? ' pulse' : '') + (c.open ? ' on' : '')}
      data-ctl-chip={st}
      aria-label={label}
      aria-haspopup="dialog"
      aria-expanded={c.open}
      title={st === 'paused' ? PAUSE_LINE : st === 'away' ? "The controller's session isn't running." : 'The controller is ready.'}
      onClick={() => onOpen(ref.current as HTMLElement)}
    >
      <CtlGlyph size={13} />
      <span class="ctl-name">Controller</span>
      <span class="ctl-state">{CHIP_WORD[st]}</span>
      {c.unread && <i class="ctl-dot" aria-hidden="true" data-ctl-unread="" />}
    </button>
  );
}

// ---- the panel --------------------------------------------------------------------------------------

export function ControllerPanel({ c, sessions, now, onClose }: { c: ControllerState; sessions: Session[]; now: number; onClose: () => void }) {
  const [tab, setTab] = useState<'chat' | 'activity'>('chat');
  const [pauseErr, setPauseErr] = useState('');
  const info = c.info;
  useEffect(() => {
    c.activityOn(tab === 'activity');
    return () => c.activityOn(false);
  }, [tab]);
  if (info.state !== 'on') return null;
  const paused = info.paused;
  const host = info.session?.host || 'fyre';
  return (
    <DrawerShell kind="controller" label="Controller" holdsKeys={false} onClose={onClose}>
      <header class={'dh ctl-head' + (paused ? ' is-paused' : '')}>
        <div class="dh-row">
          <div class="dh-title">
            <CtlGlyph size={16} />
            <h2 class="dh-who">Controller</h2>
            <span class={'ctl-pill s-' + chipState(info)} data-ctl-state={chipState(info)}>
              {paused ? 'Paused' : chipState(info) === 'ready' ? `ready · ${host}` : 'away'}
            </span>
          </div>
          <span class="grow" />
          <label class={'ctl-switch' + (paused ? ' on' : '')}>
            <input
              type="checkbox"
              role="switch"
              data-ctl-pause=""
              checked={paused}
              disabled={c.pausing}
              aria-describedby="ctl-pause-line"
              onChange={async (e) => {
                const want = (e.currentTarget as HTMLInputElement).checked;
                setPauseErr(await c.setPaused(want));
              }}
            />
            <span class="ctl-track" aria-hidden="true">
              <i />
            </span>
            Pause
          </label>
          <button type="button" class="dclose" aria-label="Close the controller panel" onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
            </svg>
          </button>
        </div>
        <p id="ctl-pause-line" class={'ctl-line' + (paused ? ' paused' : '')} data-ctl-line="">
          {paused ? PAUSE_LINE : RUNNING_LINE}
        </p>
        {pauseErr && (
          <p class="desk-err" role="alert">
            {pauseErr}
          </p>
        )}
        <div class="feedtabs ctl-tabs" role="tablist" aria-label="Chat and activity">
          <button type="button" role="tab" id="ctl-tab-chat" aria-selected={tab === 'chat'} aria-controls="ctl-chat" class={'feedtab' + (tab === 'chat' ? ' on' : '')} data-ctl-tab="chat" onClick={() => setTab('chat')}>
            Chat
          </button>
          <button type="button" role="tab" id="ctl-tab-activity" aria-selected={tab === 'activity'} aria-controls="ctl-activity" class={'feedtab' + (tab === 'activity' ? ' on' : '')} data-ctl-tab="activity" onClick={() => setTab('activity')}>
            Activity
          </button>
        </div>
      </header>
      {tab === 'chat' ? <Chat c={c} sessions={sessions} /> : <Activity c={c} sessions={sessions} now={now} />}
    </DrawerShell>
  );
}

// ---- chat ----------------------------------------------------------------------------------------------

function Chat({ c, sessions }: { c: ControllerState; sessions: Session[] }) {
  const list = c.chat.list;
  const box = useRef<HTMLDivElement>(null);
  const before = useRef({ top: 0, height: 0, bottom: true, firstId: '', lastId: '', n: 0 });
  const mine = useRef(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [stopMsg, setStopMsg] = useState('');
  const [stopping, setStopping] = useState(false);
  const blocked = unreachable(c.info);
  const last = lastFromJoe(list);
  const waiting = awaiting(list);
  // From the page's own session list: a status change sends a state event, not a `controller` one.
  const working = controllerStatus(c.info, sessions) === 'working';
  const host = c.info.state === 'on' ? c.info.session?.host || 'fyre' : 'fyre';

  // Keep the view: at the bottom when he was there (or sent it himself); in place when older
  // messages came in above; otherwise where he left it.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const b = before.current;
    const first = list[0]?.id ?? '';
    const lastId = list[list.length - 1]?.id ?? '';
    const prepended = b.n > 0 && first !== b.firstId && lastId === b.lastId;
    const to = b.n === 0 ? el.scrollHeight : scrollAfter({ wasAtBottom: b.bottom, prepended, oldTop: b.top, oldHeight: b.height, newHeight: el.scrollHeight, clientHeight: el.clientHeight, mine: mine.current });
    if (to !== null) el.scrollTop = to;
    mine.current = false;
    before.current = { top: el.scrollTop, height: el.scrollHeight, bottom: atBottom(el.scrollTop, el.scrollHeight, el.clientHeight), firstId: first, lastId, n: list.length };
  }, [list, stopMsg]);

  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    before.current = { ...before.current, top: el.scrollTop, height: el.scrollHeight, bottom: atBottom(el.scrollTop, el.scrollHeight, el.clientHeight) };
    if (el.scrollTop < 40 && c.chat.more && !loadingOlder) {
      setLoadingOlder(true);
      void c.older().finally(() => setLoadingOlder(false));
    }
  };

  return (
    <div class="ctl-chat" id="ctl-chat" role="tabpanel" aria-labelledby="ctl-tab-chat">
      <div class="ctl-msgs" ref={box} onScroll={onScroll} aria-live="polite" aria-relevant="additions" data-ctl-msgs="">
        {c.chat.more && (
          <p class="ctl-older">
            {loadingOlder ? (
              'Loading earlier messages…'
            ) : (
              <button type="button" class="linkish" onClick={() => (setLoadingOlder(true), void c.older().finally(() => setLoadingOlder(false)))}>
                Load earlier messages
              </button>
            )}
          </p>
        )}
        {c.chat.loaded && list.length === 0 && (
          <p class="ctl-empty">
            Talk to your agent here. A message is typed into its session on {host} and its reply shows below. What you say by voice or in agent-shell stays there.
          </p>
        )}
        {list.map((m) => (
          <Message key={m.id} m={m} state={m === last ? stateWords(m, working, host) : ''} />
        ))}
        {waiting && last?.state !== 'sending' && (
          <div class="ctl-await">
            <button
              type="button"
              class="dbtn ctl-stop"
              data-ctl-stop=""
              disabled={stopping || !!blocked}
              onClick={async () => {
                setStopping(true);
                setStopMsg(await c.stop());
                setStopping(false);
              }}
            >
              <svg class="ic" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                <rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" />
              </svg>
              Stop
            </button>
            {stopMsg && (
              <span class="ctl-stopmsg" role="status">
                {stopMsg}
              </span>
            )}
          </div>
        )}
      </div>
      {blocked ? (
        <p class="ctl-blocked" role="note" data-ctl-blocked="">
          {blocked}
        </p>
      ) : (
        <Composer c={c} busy={waiting} onSent={() => ((mine.current = true), setStopMsg(''))} />
      )}
    </div>
  );
}

function Message({ m, state }: { m: ChatMessage; state: string }) {
  const joe = m.from === 'joe';
  return (
    <div class={'ctl-msg ' + (joe ? 'from-joe' : 'from-ctl') + ' st-' + m.state} data-msg={m.id} data-from={m.from}>
      {(m.text || !m.attachments.length) && <div class="ctl-bubble">{joe ? <p class="ctl-plain"><Exact text={m.text} /></p> : <Md text={m.text} />}</div>}
      {m.attachments.length > 0 && <SentAttachments list={m.attachments} big />}
      <p class="ctl-meta">
        {!joe && <span class="ctl-who">Controller · </span>}
        {m.at && <time dateTime={m.at}>{clock(m.at)}</time>}
        {state && (
          <span class={'ctl-st' + (m.state === 'failed' || m.state === 'unanswered' ? ' bad' : '')} data-ctl-msgstate={m.state}>
            {' · '}
            {state}
          </span>
        )}
      </p>
    </div>
  );
}

/** A reply, through the review desk's renderer: paragraphs, headings, emphasis, quotes, breaks. Line ends kept. */
function Md({ text }: { text: string }) {
  const blocks = render(text, true);
  return (
    <div class="ctl-md">
      {blocks.map((b, k) => (
        <MdBlock key={k} b={b} src={text} />
      ))}
    </div>
  );
}

function MdBlock({ b, src }: { b: Block; src: string }) {
  if (b.k === 'break') return <hr />;
  const kids = b.leaves.map((l, k) => <MdLeaf key={k} l={l} src={src} />);
  if (b.k === 'h') return b.level <= 2 ? <h3>{kids}</h3> : <h4>{kids}</h4>;
  if (b.k === 'quote') return <blockquote>{kids}</blockquote>;
  return <p>{kids}</p>;
}

function MdLeaf({ l, src }: { l: Leaf; src: string }) {
  if (l.k === 'br') return <br />;
  let n: preact.ComponentChildren = l.k === 'esc' ? <span class="esc">{l.token}</span> : src.slice(l.start, l.end);
  if (l.em) n = <em>{n}</em>;
  if (l.strong) n = <strong>{n}</strong>;
  return <>{n}</>;
}

function Composer({ c, busy, onSent }: { c: ControllerState; busy: boolean; onSent: () => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [err, setErr] = useState('');
  const text = c.draft;
  const att = c.att;
  const n = att.chips.length;
  // With attachments the hub adds its line to the text: the limit shown allows for it.
  const max = textBudget(chatMax(c.info), n);
  const raw = composerProblem(text, max);
  const problem = raw === 'empty' && n ? '' : raw;
  const count = countWords(text.length, max);
  const fit = () => {
    const t = ref.current;
    if (!t) return;
    t.style.height = 'auto';
    t.style.height = Math.min(t.scrollHeight + 2, 220) + 'px';
  };
  useLayoutEffect(fit, [text]);
  // At once, so typing straight after opening lands here (the drawer leaves focus that is inside it).
  useLayoutEffect(() => ref.current?.focus({ preventScroll: true }), []);
  const go = async () => {
    if (problem || busy || !att.ready) return;
    const t = text;
    c.setDraft('');
    setErr('');
    onSent();
    const code = await c.send(t);
    // Refused before it went anywhere: his words come back to the box.
    if (code && code !== 'busy') c.setDraft(t);
  };
  return (
    <div {...zoneProps(att, 'ctl-compose')}>
      <label class="sr" for="ctl-text">
        Message to the controller
      </label>
      <textarea
        id="ctl-text"
        ref={ref}
        class="ctl-text"
        rows={1}
        value={text}
        data-ctl-text=""
        placeholder={busy ? 'Waiting for its reply…' : 'Message your agent'}
        aria-describedby="ctl-hint"
        onInput={(e) => (c.setDraft((e.currentTarget as HTMLTextAreaElement).value), setErr(''))}
        onKeyDown={(e) => {
          if (isSend(e)) {
            e.preventDefault();
            void go();
          }
        }}
      />
      <AttachChips a={att} />
      <div class="ctl-row">
        <AttachButton a={att} label="Attach files for the controller" />
        <span id="ctl-hint" class="ctl-hint">
          {busy ? 'One message at a time: wait for the reply, or Stop it.' : att.wait || 'Enter sends · Shift+Enter for a new line'}
        </span>
        {count && (
          <span class={'ctl-count' + (text.length > max ? ' bad' : '')} data-ctl-count="">
            {count}
          </span>
        )}
        <button type="button" class="dbtn ctl-send" data-ctl-send="" disabled={!!problem || busy || !att.ready} onClick={() => void go()}>
          Send
        </button>
      </div>
      {(err || (problem && problem !== 'empty')) && (
        <p class="desk-err" role="alert">
          {err || problem}
        </p>
      )}
    </div>
  );
}

// ---- activity ---------------------------------------------------------------------------------------------

function Activity({ c, sessions, now }: { c: ControllerState; sessions: Session[]; now: number }) {
  const a = c.activity;
  const lines = limitLines(c.info);
  const [loading, setLoading] = useState(false);
  const known = (id: string): Known | undefined => {
    const s = sessions.find((x) => x.id === id);
    return s ? { label: s.label, project: s.project_name || s.project, role: s.role, host: s.host } : undefined;
  };
  return (
    <div class="ctl-act" id="ctl-activity" role="tabpanel" aria-labelledby="ctl-tab-activity">
      {lines.length > 0 && (
        <ul class="ctl-limits" aria-label="Used against its limits">
          {lines.map((l) => (
            <li key={l.key} class={l.full ? 'full' : ''} data-limit={l.key}>
              {l.text}
            </li>
          ))}
        </ul>
      )}
      <ol class="ctl-acts" aria-label="What the controller did, newest first">
        {shownActivity(a.items).map((it) => (
          <ActRow key={it.id} it={it} k={known(it.session_id)} now={now} limits={c.info.state === 'on' ? c.info.limits : undefined} />
        ))}
        {a.loaded && shownActivity(a.items).length === 0 && <li class="rp-empty">Nothing yet. When the controller starts, prompts, interrupts or answers, it shows here with what it sent.</li>}
        {!a.loaded && !a.error && <li class="rp-empty">Loading…</li>}
        {a.error && <li class="rp-empty bad">{a.error}</li>}
      </ol>
      {a.more && (
        <button type="button" class="dbtn ctl-more" disabled={loading} onClick={() => (setLoading(true), void c.olderActivity().finally(() => setLoading(false)))}>
          {loading ? 'Loading…' : 'Show older'}
        </button>
      )}
    </div>
  );
}

function ActRow({ it, k, now, limits }: { it: ActivityItem; k?: Known; now: number; limits?: Limits }) {
  const [open, setOpen] = useState(false);
  const refused = outcomeWords(it, limits);
  const opt = optionLine(it);
  const has = !!it.text || !!opt;
  const sentence = activitySentence(it, k);
  const body = (
    <>
      <time class="ctl-when" dateTime={it.at} title={it.at ? new Date(it.at).toLocaleString() : ''}>
        {it.at ? (now - Date.parse(it.at) < 86_400_000 ? clock(it.at) : new Date(it.at).toLocaleDateString()) : ''}
      </time>
      <span class="ctl-what">
        <Exact text={sentence} />
        {refused && <span class="ctl-refused">{refused}</span>}
      </span>
      {has && <span class="ctl-toggle">{open ? 'hide text' : 'show text'}</span>}
    </>
  );
  return (
    <li class={'ctl-actrow a-' + it.action + (refused ? ' refused' : '')} data-act={it.id} data-action={it.action}>
      {has ? (
        <button type="button" class="ctl-actbtn" aria-expanded={open} onClick={() => setOpen(!open)}>
          {body}
        </button>
      ) : (
        <div class="ctl-actbtn static">{body}</div>
      )}
      {open && has && (
        <div class="ctl-sentwrap">
          {opt && (
            <p class="ctl-opt" data-act-option="">
              <Exact text={opt} />
            </p>
          )}
          {it.text && (
            <pre class="ctl-sent" data-act-text="">
              <Exact text={it.text} />
            </pre>
          )}
        </div>
      )}
    </li>
  );
}
