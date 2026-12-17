// Phase 2.1: the request on a card and the controls that decide it (docs/PHASE2.md section 5).
// A click here lets an agent on another machine run something, so: nothing decides by default,
// one key press never decides, one request is sent at most once, and what is shown is exactly
// what the session asked for (every hidden or control character made visible).
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { unauthorized } from './auth';
import {
  allowBody,
  alwaysBody,
  answersBody,
  answersMap,
  ARM_MS,
  denyBody,
  DISARMED,
  hiddenCount,
  MESSAGE_MAX,
  ANSWER_MAX,
  oneClick,
  outcome,
  press,
  segments,
  summarise,
  type Armed,
  type Decision,
  type DecisionRequest,
  type Question,
} from './decide';

/** Requests a decision was sent for (or is being sent for), across re-renders and remounts. */
const sentFor = new Set<string>();
/** Requests whose decision is on its way right now. */
export const inFlight = new Set<string>();

/** Untrusted text, with every control, bidi or invisible character shown as a token. */
export function Exact({ text }: { text: string }) {
  return (
    <>
      {segments(text).map((x, i) =>
        x.t === 'text' ? (
          x.v
        ) : (
          <span key={i} class="esc" title={x.title}>
            {x.v}
          </span>
        ),
      )}
    </>
  );
}

/** A capped, scrollable block that says when there is more than fits: never clipped silently. */
function Block({ text, cls, label }: { text: string; cls: string; label: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const [over, setOver] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) setOver(el.scrollHeight > el.clientHeight + 1);
  }, [text]);
  const lines = text.split('\n').length;
  return (
    <div class="rq-blockwrap">
      <pre ref={ref} class={'rq-block ' + cls + (over ? ' over' : '')} tabIndex={over ? 0 : undefined} aria-label={label}>
        <Exact text={text} />
      </pre>
      {over && <p class="rq-more">{`${lines} line${lines === 1 ? '' : 's'} · scroll to read all of it`}</p>}
    </div>
  );
}

function Hidden({ text }: { text: string }) {
  const n = hiddenCount(text);
  if (!n) return null;
  return (
    <p class="rq-hidden" role="note">
      {`Contains ${n} hidden or control character${n === 1 ? '' : 's'}, shown as `}
      <span class="esc">\x..</span>
      {' tokens.'}
    </p>
  );
}

/** What the request wants, for any tool. */
export function RequestView({ req }: { req: DecisionRequest }) {
  const w = summarise(req.tool, req.input);
  let body: ComponentChildren;
  if (w.kind === 'command') {
    body = (
      <>
        <Hidden text={w.command} />
        <Block text={w.command} cls="cmd" label={`${req.tool} command`} />
      </>
    );
  } else if (w.kind === 'file') {
    const all = w.path + w.preview + (w.diff ? w.diff.del + w.diff.add : '');
    body = (
      <>
        <Hidden text={all} />
        <p class="rq-path">
          <span class="rq-verb">{w.label}</span>
          <code>
            <Exact text={w.path} />
          </code>
        </p>
        {w.preview && <Block text={w.preview} cls="preview" label="Content preview" />}
        {w.more > 0 && <p class="rq-more">{`+ ${w.more} more line${w.more === 1 ? '' : 's'}`}</p>}
        {w.diff && (
          <div class="rq-diff">
            {w.diff.del && <Block text={w.diff.del} cls="del" label="Removed text" />}
            {w.diff.add && <Block text={w.diff.add} cls="add" label="New text" />}
            {w.diff.more > 0 && <p class="rq-more">{`+ ${w.diff.more} more`}</p>}
          </div>
        )}
      </>
    );
  } else if (w.kind === 'url') {
    body = (
      <>
        <Hidden text={w.url + w.prompt} />
        <p class="rq-path">
          <span class="rq-verb">Fetch</span>
          <code>
            <Exact text={w.url} />
          </code>
        </p>
        {w.prompt && <Block text={w.prompt} cls="preview" label="Prompt" />}
      </>
    );
  } else {
    body = (
      <>
        <Hidden text={w.json} />
        <Block text={w.json} cls="json" label={`${req.tool} input`} />
      </>
    );
  }
  return (
    <div class="rq">
      {req.agent && (
        <div class="rq-head">
          <span class="rq-agent">
            from a subagent (<Exact text={req.agent.type || req.agent.id || 'unnamed'} />)
          </span>
        </div>
      )}
      {w.description && (
        <p class="rq-desc">
          <Exact text={w.description} />
        </p>
      )}
      {body}
    </div>
  );
}

type Phase = 'idle' | 'deny' | 'sending' | 'sent' | 'final' | 'gone';

/** The controls of one request. Keyed by request id by the caller. */
export function Decide({ req, host, gone }: { req: DecisionRequest; host: string; gone: boolean }) {
  const already = sentFor.has(req.id);
  const [phase, setPhase] = useState<Phase>(already ? 'sent' : 'idle');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [reason, setReason] = useState('');
  const [armed, setArmed] = useState<Armed>(DISARMED);
  const armedRef = useRef(armed);
  armedRef.current = armed;
  const root = useRef<HTMLDivElement>(null);
  const reasonRef = useRef<HTMLInputElement>(null);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const questions = req.questions;

  const send = (d: Decision | null) => {
    if (!d || sentFor.has(req.id)) return; // never twice for one request
    sentFor.add(req.id);
    inFlight.add(req.id);
    setError('');
    setArmed(DISARMED);
    setPhase('sending');
    fetch('/api/requests/' + encodeURIComponent(req.id) + '/decision', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Action': 'decide' },
      body: JSON.stringify(d),
    })
      .then(
        async (r) => {
          let body: unknown = null;
          try {
            body = await r.json();
          } catch {
            body = null;
          }
          return outcome(r.status, body);
        },
        () => outcome(0, null),
      )
      .then((o) => {
        inFlight.delete(req.id);
        if (o.kind === 'sent') setPhase('sent');
        else if (o.kind === 'final') {
          setNote(o.text);
          setPhase('final');
        } else {
          // Not decided: the buttons come back. Never retried automatically.
          sentFor.delete(req.id);
          if (o.kind === 'signin') unauthorized();
          setError(o.kind === 'signin' ? 'Signed out. Sign in, then decide again.' : o.text);
          setPhase('idle');
        }
      });
  };

  // A A allows, D D denies, on the focused card; never from a text field, never on a repeat.
  useEffect(() => {
    const card = root.current?.closest<HTMLElement>('[data-nav]');
    if (!card) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      const k = e.key.toLowerCase();
      if (k !== 'a' && k !== 'd') return;
      if (phaseRef.current !== 'idle') return;
      if (k === 'a' && questions) return; // a question is answered by choosing, not by Allow
      e.preventDefault();
      const r = press(armedRef.current, k, Date.now());
      setArmed(r.state);
      if (r.fire === 'allow') send(allowBody());
      else if (r.fire === 'deny') send(denyBody(''));
    };
    card.addEventListener('keydown', onKey);
    return () => card.removeEventListener('keydown', onKey);
  }, [req.id]);

  // The armed hint goes away after 3 s.
  useEffect(() => {
    if (!armed.key) return;
    const t = setTimeout(() => setArmed(DISARMED), ARM_MS - (Date.now() - armed.at));
    return () => clearTimeout(t);
  }, [armed]);

  useEffect(() => {
    if (phase === 'deny') reasonRef.current?.focus();
  }, [phase]);

  if (gone) {
    // The request ended while a decision was on its way.
    return (
      <div ref={root} class="dz">
        <p class="dz-status final" role="status">
          Already answered at the terminal.
        </p>
      </div>
    );
  }
  if (phase === 'sending' || phase === 'sent') {
    return (
      <div ref={root} class="dz">
        <p class="dz-status sent" role="status" aria-live="polite">
          <i class="dz-pulse" aria-hidden="true" />
          {phase === 'sending' ? `Sending to ${host}…` : `Sent to ${host}…`}
        </p>
      </div>
    );
  }
  if (phase === 'final') {
    return (
      <div ref={root} class="dz">
        <p class="dz-status final" role="status">
          {note}
        </p>
      </div>
    );
  }

  const hint = armed.key ? (
    <p class={'dz-keys armed ' + (armed.key === 'a' ? 'k-allow' : 'k-deny')} role="status" aria-live="assertive">
      {armed.key === 'a' ? 'Press A again to allow' : 'Press D again to deny'}
    </p>
  ) : (
    <p class="dz-keys" aria-hidden="true">
      {questions ? 'D D declines' : 'A A allows · D D denies'}
    </p>
  );

  return (
    <div ref={root} class="dz" role="group" aria-label={`Decide this ${questions ? 'question' : 'request'} from ${host}`}>
      {questions && (
        <Questions qs={questions} onSend={(a) => send(answersBody(a))} disabled={phase !== 'idle'}>
          {phase !== 'deny' && (
            <>
              <button type="button" class="dz-btn deny" data-decide="deny" onClick={() => setPhase('deny')}>
                <Cross />
                Decline
              </button>
              <span class="grow" />
              {hint}
            </>
          )}
        </Questions>
      )}
      {error && (
        <p class="dz-error" role="alert">
          {error}
        </p>
      )}
      {phase === 'deny' ? (
        <div class="dz-deny">
          <label class="dz-label" for={'deny-' + req.id}>
            Reason for the agent (optional)
          </label>
          <div class="dz-denyrow">
            <input
              ref={reasonRef}
              id={'deny-' + req.id}
              class="dz-input"
              type="text"
              maxLength={MESSAGE_MAX}
              value={reason}
              placeholder="Claude is told this"
              autocomplete="off"
              spellcheck={false}
              onInput={(e) => setReason((e.currentTarget as HTMLInputElement).value)}
              onKeyDown={(e) => {
                // Enter does nothing here: only the Send denial button sends.
                if (e.key === 'Enter') e.preventDefault();
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setPhase('idle');
                }
              }}
            />
            <button type="button" class="dz-btn deny solid" onClick={() => send(denyBody(reason))}>
              Send denial
            </button>
            <button type="button" class="dz-btn quiet" onClick={() => setPhase('idle')}>
              Cancel
            </button>
          </div>
        </div>
      ) : questions ? null : (
        <>
          <div class="dz-row">
            <button type="button" class="dz-btn allow" data-decide="allow" onClick={() => send(allowBody())}>
              <Check />
              Allow
            </button>
            <button type="button" class="dz-btn deny" data-decide="deny" onClick={() => setPhase('deny')}>
              <Cross />
              Deny
            </button>
            <span class="grow" />
            {hint}
          </div>
          {req.can_always && req.suggestions.length > 0 && (
            <div class="dz-always">
              <p class="dz-alwaysnote">For the rest of this session only</p>
              {req.suggestions.map((g) => (
                <button key={g.index} type="button" class="dz-btn always" data-decide="always" data-index={g.index} onClick={() => send(alwaysBody(req, g.index))}>
                  <InfIcon />
                  {/* A folder is not a blanket grant: Claude Code adds it as a working folder, which
                      stops prompts for its file tools there but, as measured on pyra, not for shell
                      redirects into it. So the button says what it does, not "always allow". */}
                  {g.kind === 'directory' ? (
                    <span class="dz-alwaystext">
                      Allow, and add{' '}
                      <code>
                        <Exact text={g.text} />
                      </code>{' '}
                      as a working folder for this session
                    </span>
                  ) : (
                    <span class="dz-alwaystext">
                      Always allow{' '}
                      <code>
                        <Exact text={g.text} />
                      </code>{' '}
                      for this session
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function Questions({ qs, onSend, disabled, children }: { qs: Question[]; onSend: (a: Record<string, string>) => void; disabled: boolean; children: ComponentChildren }) {
  const [chosen, setChosen] = useState<string[][]>(() => qs.map(() => []));
  const [typed, setTyped] = useState<string[]>(() => qs.map(() => ''));
  const single = oneClick(qs);
  const ready = answersMap(qs, chosen, typed);
  const pick = (qi: number, label: string) => {
    if (disabled) return;
    if (single) {
      const a = answersMap(qs, [[label]], ['']);
      if (a) onSend(a);
      return;
    }
    setChosen((c) =>
      c.map((sel, i) => {
        if (i !== qi) return sel;
        if (qs[qi].multiSelect) return sel.includes(label) ? sel.filter((x) => x !== label) : [...sel, label];
        return sel.includes(label) ? [] : [label];
      }),
    );
  };
  return (
    <div class="qs">
      {qs.map((q, qi) => (
        <fieldset key={qi} class="q">
          <legend class="q-legend">
            {q.header && (
              <span class="q-header">
                <Exact text={q.header} />
              </span>
            )}
            <span class="q-text">
              <Exact text={q.question} />
            </span>
            {q.multiSelect && <span class="q-multi">choose any</span>}
          </legend>
          <div class="q-options">
            {q.options.map((o, oi) => {
              const on = chosen[qi].includes(o.label);
              return (
                <button
                  key={oi}
                  type="button"
                  class={'q-opt' + (on ? ' on' : '')}
                  aria-pressed={single ? undefined : on}
                  data-option={o.label}
                  onClick={() => pick(qi, o.label)}
                >
                  <span class="q-label">
                    {!single && <i class={'q-box' + (q.multiSelect ? ' multi' : '')} aria-hidden="true" />}
                    <Exact text={o.label} />
                  </span>
                  {o.description && (
                    <span class="q-desc">
                      <Exact text={o.description} />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          <div class="q-typerow">
            <input
              class="dz-input q-type"
              type="text"
              maxLength={ANSWER_MAX}
              value={typed[qi]}
              placeholder="Or type an answer"
              aria-label={`Type an answer to: ${q.question}`}
              autocomplete="off"
              onInput={(e) => {
                const v = (e.currentTarget as HTMLInputElement).value;
                setTyped((t) => t.map((x, i) => (i === qi ? v : x)));
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.preventDefault();
              }}
            />
            {single && (
              <button type="button" class="dz-btn answer" disabled={!typed[qi].trim()} onClick={() => ready && onSend(ready)}>
                Send answer
              </button>
            )}
          </div>
        </fieldset>
      ))}
      <div class="dz-row">
        {!single && (
          <button type="button" class="dz-btn answer" disabled={!ready} title={ready ? undefined : 'Answer every question first'} onClick={() => ready && onSend(ready)}>
            <Check />
            Send answers
          </button>
        )}
        {children}
      </div>
    </div>
  );
}

function Check() {
  return (
    <svg class="ic" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path d="M3 8.5 6.4 12 13 4.5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}
function Cross() {
  return (
    <svg class="ic" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
    </svg>
  );
}
function InfIcon() {
  return (
    <svg class="ic" viewBox="0 0 20 16" width="17" height="14" aria-hidden="true" focusable="false">
      <path d="M10 8c-1.6-2.4-3-3.6-4.6-3.6a3.6 3.6 0 1 0 0 7.2C7 11.6 8.4 10.4 10 8zm0 0c1.6 2.4 3 3.6 4.6 3.6a3.6 3.6 0 1 0 0-7.2C13 4.4 11.6 5.6 10 8z" fill="none" stroke="currentColor" stroke-width="1.7" />
    </svg>
  );
}
