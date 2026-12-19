// Phase 2.3: steering a running session from its card (docs/PHASE2.md sections 14, 16, 17):
// a prompt, Interrupt, the permission mode, and End. Each refusal is put in words beside its
// control, with the next step; typed text is never lost; nothing is sent twice.
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import type { HostCaps, Session } from './types';
import { bridgePost } from './useLaunches';
import { isSendKey } from './reports';
import { who } from './model';
import { AttachButton, AttachChips, SentAttachments, useAttachments, zoneProps } from './Attach';
import { sentWords, textBudget } from './attach';
import { afterClear, failureCode, modeLine, modeName, offeredModes, outcomeWords, promptBody, promptProblem, PROMPT_MAX, refusal, type Words } from './steer';

type OpenTerminal = (s: Session, from: HTMLElement) => void;

/**
 * 4.1b: one quiet line from the session's `attachments_recent` (the hub's last few, however they
 * were sent: a prompt, an answer, a launch, from any page): "Sent with N attachments", then
 * "· received". It opens to the list.
 */
export function SentAttachLine({ s }: { s: Session }) {
  const [open, setOpen] = useState(false);
  const list = s.attachments_recent ?? [];
  if (!list.length) return null;
  const received = list.filter((a) => a.fetched_at).length;
  return (
    <div class="att-recent" data-sent-line-wrap="" onClick={(e) => e.stopPropagation()}>
      <button type="button" class="att-sentline" aria-expanded={open} data-sent-line="" onClick={() => setOpen(!open)}>
        <span>{sentWords(list.length, received)}</span>
        <span class="att-sentmore">{open ? 'hide' : 'show'}</span>
      </button>
      {open && <SentAttachments list={list} />}
    </div>
  );
}

async function steer(s: Session, op: 'prompt' | 'interrupt' | 'end' | 'mode', body: unknown): Promise<{ ok: true; json: Record<string, unknown> } | { ok: false; code: string; json: Record<string, unknown> }> {
  const r = await bridgePost('/api/sessions/' + encodeURIComponent(s.id) + '/' + op, 'steer', body);
  const json = r.json && typeof r.json === 'object' ? (r.json as Record<string, unknown>) : {};
  if (r.status === 200 && json.ok !== false) return { ok: true, json };
  return { ok: false, code: failureCode(r.status, r.json), json };
}

const extraOf = (s: Session, json: Record<string, unknown>) => {
  const e = json.error && typeof json.error === 'object' ? (json.error as Record<string, unknown>) : json;
  return {
    host: s.host,
    state: typeof e.state === 'string' ? e.state : undefined,
    stops: Array.isArray(e.stops) ? e.stops.filter((x): x is string => typeof x === 'string') : undefined,
    mode: typeof e.mode === 'string' ? e.mode : undefined,
  };
};

function Refusal({ w, s, onOpenTerminal, children }: { w: Words; s: Session; onOpenTerminal: OpenTerminal; children?: ComponentChildren }) {
  return (
    <div class="st-refusal" role="alert">
      <p>{w.text}</p>
      <div class="st-next">
        {children}
        {w.next === 'open_terminal' && s.terminal && (
          <button type="button" class="linkish" onClick={(e) => onOpenTerminal(s, e.currentTarget as HTMLElement)}>
            Open terminal
          </button>
        )}
      </div>
    </div>
  );
}

/** The prompt box: one quiet line until focused. Never rendered for a session with a request or question. */
export function PromptBox({ s, onOpenTerminal, startOpen = false }: { s: Session; onOpenTerminal: OpenTerminal; startOpen?: boolean }) {
  const [text, setText] = useState('');
  const [open, setOpen] = useState(startOpen);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState('');
  const [problem, setProblem] = useState<Words | null>(null);
  const sending = useRef(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const t = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(t.current), []);
  const working = s.status === 'working';
  const att = useAttachments();
  const n = att.chips.length;
  const max = textBudget(PROMPT_MAX, n);

  const send = async (clear: boolean) => {
    if (sending.current || !att.ready) return; // a double click or a held Ctrl+Enter sends once
    const local = promptProblem(text, n, max);
    if (local) {
      setProblem({ text: local, next: 'none' });
      return;
    }
    sending.current = true;
    setBusy(true);
    setProblem(null);
    const ids = att.ids;
    const r = await steer(s, 'prompt', promptBody(text, clear, ids));
    sending.current = false;
    setBusy(false);
    if (r.ok) {
      // Bound to the session now: the chips go; the line comes from the session's attachments_recent.
      att.clear();
      setDone(outcomeWords(typeof r.json.outcome === 'string' ? r.json.outcome : 'sent'));
      clearTimeout(t.current);
      t.current = setTimeout(() => {
        setDone('');
        setText('');
        setOpen(false);
      }, 2600);
    } else {
      // Send anyway clears the terminal's box first; if the send then failed, say that the box was cleared.
      setProblem(afterClear(refusal(r.code, extraOf(s, r.json)), clear, r.json));
    }
  };

  if (done) {
    return (
      <div class="st-prompt sent" role="status">
        <p class="st-done">
          <i class="dz-pulse calm" aria-hidden="true" />
          {done}
        </p>
      </div>
    );
  }
  const shown = open || !!text || n > 0;
  return (
    <div {...zoneProps(att, 'st-prompt' + (shown ? ' is-open' : ''))}>
      <textarea
        ref={box}
        class="st-text"
        rows={shown ? 3 : 1}
        value={text}
        placeholder="Send a prompt…"
        aria-label={`Prompt for ${who(s)} on ${s.host}`}
        maxLength={max + 200}
        onFocus={() => setOpen(true)}
        onBlur={() => {
          if (!text && !n) setOpen(false);
        }}
        onInput={(e) => setText((e.currentTarget as HTMLTextAreaElement).value)}
        onKeyDown={(e) => {
          if (isSendKey(e)) {
            e.preventDefault();
            if (!e.repeat) void send(false);
          }
        }}
      />
      {shown && <AttachChips a={att} />}
      {shown && (
        <>
          {problem && (
            <Refusal w={problem} s={s} onOpenTerminal={onOpenTerminal}>
              {problem.next === 'send_anyway' && (
                <button type="button" class="dz-btn deny solid st-anyway" data-send-anyway="" onClick={() => void send(true)}>
                  Send anyway
                </button>
              )}
            </Refusal>
          )}
          <div class="dz-row st-row">
            <button type="button" class="dbtn st-send" data-send="" aria-busy={busy ? 'true' : undefined} disabled={(!text.trim() && !n) || !att.ready} onMouseDown={(e) => e.preventDefault()} onClick={() => void send(false)}>
              {busy ? 'Sending…' : working ? 'Queue prompt' : 'Send'}
            </button>
            <AttachButton a={att} label={`Attach files for ${who(s)}`} />
            <span class="dz-keys">{att.wait || (working ? 'It is working: this runs when the current turn ends.' : 'Ctrl+Enter sends · Enter is a new line')}</span>
          </div>
        </>
      )}

    </div>
  );
}

/** Interrupt (while working), the mode chip, and the overflow menu with End… (and Dismiss). */
export function SteerControls({ s, caps, onOpenTerminal }: { s: Session; caps: HostCaps | null; onOpenTerminal: OpenTerminal }) {
  return (
    <>
      <ModeChip s={s} caps={caps} onOpenTerminal={onOpenTerminal} />
      {s.status === 'working' && <Interrupt s={s} onOpenTerminal={onOpenTerminal} />}
    </>
  );
}

export function Interrupt({ s, onOpenTerminal }: { s: Session; onOpenTerminal: OpenTerminal }) {
  const [cool, setCool] = useState(false);
  const [msg, setMsg] = useState<Words | null>(null);
  const once = useRef(false);
  const t = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(t.current), []);
  const go = async () => {
    if (once.current) return;
    once.current = true;
    setCool(true);
    setMsg(null);
    const r = await steer(s, 'interrupt', {});
    setMsg(r.ok ? { text: outcomeWords(typeof r.json.outcome === 'string' ? r.json.outcome : 'interrupted'), next: 'none' } : refusal(r.code, extraOf(s, r.json)));
    // Never twice within 3 s (the agent would refuse; two Escs open Rewind).
    clearTimeout(t.current);
    t.current = setTimeout(() => {
      once.current = false;
      setCool(false);
    }, 3000);
  };
  return (
    <span class="st-int">
      <button type="button" class="dz-btn st-interrupt" data-interrupt="" disabled={cool} title="Stops the current turn (one Esc). Background tasks keep running." onClick={() => void go()}>
        <svg class="ic" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">
          <rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" />
        </svg>
        Interrupt
      </button>
      {msg ? (
        msg.next === 'none' ? (
          <span class="st-note" role="status">
            {msg.text}
          </span>
        ) : (
          <Refusal w={msg} s={s} onOpenTerminal={onOpenTerminal} />
        )
      ) : (
        <span class="st-note quiet">Background tasks keep running.</span>
      )}
    </span>
  );
}

export function ModeChip({ s, caps, onOpenTerminal }: { s: Session; caps: HostCaps | null; onOpenTerminal: OpenTerminal }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState('');
  const [shown, setShown] = useState<string | null>(null);
  const [msg, setMsg] = useState<Words | null>(null);
  const once = useRef(false);
  const root = useRef<HTMLSpanElement>(null);
  // The agent's steer.modes when the hub passes them on, else the four ring modes.
  const modes = offeredModes(caps?.steer?.modes);
  const current = shown ?? s.permission_mode;
  useEffect(() => setShown(null), [s.permission_mode]);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  const choose = async (m: string) => {
    setOpen(false);
    if (m === current || once.current) return;
    once.current = true;
    setBusy(m);
    setMsg(null);
    const r = await steer(s, 'mode', { mode: m });
    once.current = false;
    setBusy('');
    if (r.ok) {
      const got = typeof r.json.mode === 'string' ? r.json.mode : m;
      setShown(got);
      if (got !== m) setMsg({ text: `The terminal says ${modeName(got)}, not ${modeName(m)}.`, next: 'none' });
    } else {
      const ex = extraOf(s, r.json);
      if (r.code === 'mode_not_set' && ex.mode) setShown(ex.mode);
      setMsg(refusal(r.code, { ...ex, wanted: m }));
    }
  };

  return (
    <span class="st-mode" ref={root}>
      <button
        type="button"
        class={'mode-chip m-' + current}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-mode-chip=""
        title="Permission mode: change it (Shift+Tab in the terminal)"
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && open) {
            e.stopPropagation();
            setOpen(false);
          }
        }}
      >
        {busy ? `→ ${modeName(busy)}…` : modeName(current)}
        <svg class="ic" viewBox="0 0 16 16" width="10" height="10" aria-hidden="true" focusable="false">
          <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      {open && (
        <ul class="mode-menu" role="listbox" aria-label="Permission mode">
          {modes.map((m) => (
            <li key={m} role="option" aria-selected={m === current}>
              <button
                type="button"
                class={'mode-item' + (m === current ? ' on' : '')}
                data-mode={m}
                onClick={() => void choose(m)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    setOpen(false);
                  }
                }}
              >
                <span class="mode-name">{modeName(m)}</span>
                <span class="mode-line">{modeLine(m)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {msg && (msg.next === 'none' ? <span class="st-note" role="status">{msg.text}</span> : <Refusal w={msg} s={s} onOpenTerminal={onOpenTerminal} />)}
    </span>
  );
}

/** The card's overflow menu: End… (with its confirmations) and whatever else the card puts there. */
export function CardMenu({ s, onOpenTerminal, children }: { s: Session; onOpenTerminal: OpenTerminal; children?: ComponentChildren }) {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<'' | 'confirm' | 'force' | 'busy' | 'result'>('');
  const [msg, setMsg] = useState<Words | null>(null);
  const [stops, setStops] = useState<string[]>([]);
  const once = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  const end = async (force: boolean) => {
    if (once.current) return;
    once.current = true;
    setPhase('busy');
    const r = await steer(s, 'end', { force });
    once.current = false;
    if (r.ok) {
      setMsg({ text: outcomeWords(typeof r.json.outcome === 'string' ? r.json.outcome : 'ended'), next: 'none' });
      setPhase('result');
    } else if (r.code === 'work_running' && !force) {
      setStops(extraOf(s, r.json).stops ?? []);
      setPhase('force');
    } else {
      setMsg(refusal(r.code, extraOf(s, r.json)));
      setPhase('result');
    }
  };

  const name = `${who(s)} on ${s.host}`;
  return (
    <div class="cmenu" ref={root}>
      {phase === '' && (
        <button type="button" class="cmenu-btn" aria-haspopup="menu" aria-expanded={open} aria-label={`More for ${name}`} data-card-menu="" onClick={() => setOpen(!open)}>
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
            <circle cx="3.5" cy="8" r="1.4" fill="currentColor" />
            <circle cx="8" cy="8" r="1.4" fill="currentColor" />
            <circle cx="12.5" cy="8" r="1.4" fill="currentColor" />
          </svg>
        </button>
      )}
      {open && phase === '' && (
        <div class="cmenu-list" role="menu">
          <button
            type="button"
            role="menuitem"
            class="cmenu-item danger"
            data-end=""
            onClick={() => {
              setOpen(false);
              setPhase('confirm');
            }}
          >
            End session…
          </button>
          {children}
        </div>
      )}
      {phase !== '' && (
        <div class="st-confirm" role="alertdialog" aria-label={`End ${name}`}>
          {phase === 'confirm' && (
            <>
              <p>
                End <b>{who(s)}</b> on {s.host}? Claude Code in it exits (<code>/exit</code>).
              </p>
              <div class="dz-row">
                <button type="button" class="dz-btn deny solid" data-end-confirm="" onClick={() => void end(false)}>
                  End session
                </button>
                <button type="button" class="dz-btn quiet" onClick={() => setPhase('')}>
                  Cancel
                </button>
              </div>
            </>
          )}
          {phase === 'force' && (
            <>
              <p>{refusal('work_running', { stops }).text}</p>
              {stops.length > 0 && (
                <ul class="st-stops">
                  {stops.map((x, i) => (
                    <li key={i}>{x}</li>
                  ))}
                </ul>
              )}
              <div class="dz-row">
                <button type="button" class="dz-btn deny solid" data-end-force="" onClick={() => void end(true)}>
                  End and stop it
                </button>
                <button type="button" class="dz-btn quiet" onClick={() => setPhase('')}>
                  Cancel
                </button>
              </div>
            </>
          )}
          {phase === 'busy' && <p class="dz-status sent">Ending…</p>}
          {phase === 'result' && msg && (
            <>
              {msg.next === 'none' ? <p class="dz-status final">{msg.text}</p> : <Refusal w={msg} s={s} onOpenTerminal={onOpenTerminal} />}
              <button type="button" class="linkish" onClick={() => setPhase('')}>
                OK
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
