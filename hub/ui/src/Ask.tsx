// Phase 2.2: a question an agent is waiting on (docs/PHASE2.md section 10). Calmer than a
// permission request: nothing runs when Joe answers; it is a conversation. The answer is sent
// once; on any failure the form comes back with what he typed still in it.
import { useRef, useState } from 'preact/hooks';
import { unauthorized } from './auth';
import { Exact } from './RequestCard';
import { ANSWER_TEXT_MAX, answerBody, askOutcome, contextLong, isSendKey, undeliveredLine, type AnswerBody, type Ask, type Undelivered } from './reports';
import { copyText } from './controls';
import { AttachButton, AttachChips, SentAttachments, useAttachments, zoneProps } from './Attach';
import { textBudget, type SentAttachment } from './attach';

/** Questions an answer was sent for (or is being sent for), across re-renders and remounts. */
const sentAsks = new Set<string>();
/** Questions whose answer is on its way right now. */
export const asksInFlight = new Set<string>();
/** 4.1b: what went with each answer sent from this page, to show beside it. */
const sentWith = new Map<string, SentAttachment[]>();

type Phase = 'idle' | 'sending' | 'sent' | 'final';

export function AskPanel({ ask, host, gone, withRequest }: { ask: Ask; host: string; gone: boolean; withRequest: boolean }) {
  const [phase, setPhase] = useState<Phase>(sentAsks.has(ask.id) ? 'sent' : 'idle');
  const [text, setText] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  // Beside a permission request (which comes first) the question folds to its text until asked for.
  const [unfolded, setUnfolded] = useState(!withRequest);
  const box = useRef<HTMLTextAreaElement>(null);
  const long = contextLong(ask.context);
  const att = useAttachments();
  const n = att.chips.length;
  const max = textBudget(ANSWER_TEXT_MAX, n);
  const body = (option: number | null) => answerBody(option, text, n, max);

  const send = (b: AnswerBody | null) => {
    if (!b || sentAsks.has(ask.id) || !att.ready) return; // never twice; never while uploading
    const ids = att.ids;
    const going: SentAttachment[] = att.chips.map((c) => ({ id: c.id, name: c.name, size: c.size, type: c.type, image: false, fetched_at: null }));
    sentAsks.add(ask.id);
    asksInFlight.add(ask.id);
    setError('');
    setPhase('sending');
    fetch('/api/asks/' + encodeURIComponent(ask.id) + '/answer', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Action': 'answer' },
      body: JSON.stringify(ids.length ? { ...b, attachments: ids } : b),
    })
      .then(
        async (r) => {
          let body: unknown = null;
          try {
            body = await r.json();
          } catch {
            body = null;
          }
          return askOutcome(r.status, body);
        },
        () => askOutcome(0, null),
      )
      .then((o) => {
        asksInFlight.delete(ask.id);
        if (o.kind === 'sent') {
          if (going.length) sentWith.set(ask.id, going);
          att.clear();
          setPhase('sent');
        }
        else if (o.kind === 'final') {
          setNote(o.text);
          setPhase('final');
        } else {
          // Not answered: the form comes back, with the typed text untouched. Never retried.
          sentAsks.delete(ask.id);
          if (o.kind === 'signin') unauthorized();
          setError(o.kind === 'signin' ? 'Signed out. Sign in, then send again. Your answer is still here.' : o.text);
          setPhase('idle');
        }
      });
  };

  const status =
    gone ? 'No longer waiting for an answer.' : phase === 'sending' ? `Sending to ${host}…` : phase === 'sent' ? `Sent to ${host}…` : phase === 'final' ? note : '';

  return (
    <section class={'ask' + (withRequest ? ' after-request' : '')} aria-label="Question from the agent">
      {withRequest && <p class="ask-also">Also waiting on your answer</p>}
      {ask.agent && (
        <p class="rq-agent ask-agent">
          from a subagent (<Exact text={ask.agent.type || ask.agent.id || 'unnamed'} />)
        </p>
      )}
      <p class="ask-q">
        <Exact text={ask.question} />
      </p>
      {!unfolded && !status && (
        <button type="button" class="dbtn ask-unfold" data-ask-unfold="" onClick={() => setUnfolded(true)}>
          Answer this question{ask.options.length ? ` (${ask.options.length} options)` : ''}…
        </button>
      )}
      {unfolded && ask.context && (
        <div class="ask-ctxwrap">
          <p class={'ask-ctx' + (long && !open ? ' clamped' : '')}>
            <Exact text={ask.context} />
          </p>
          {long && (
            <button type="button" class="linkish ask-more" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? 'show less' : 'show all'}
            </button>
          )}
        </div>
      )}
      {status && sentWith.get(ask.id) && <SentAttachments list={sentWith.get(ask.id)!} showReceived={false} />}
      {status ? (
        <p class={'dz-status ask-status' + (phase === 'sent' || phase === 'sending' ? ' sent' : ' final')} role="status" aria-live="polite">
          {(phase === 'sent' || phase === 'sending') && !gone && <i class="dz-pulse calm" aria-hidden="true" />}
          {status}
        </p>
      ) : !unfolded ? null : (
        <div {...zoneProps(att, 'ask-form')}>
          {ask.options.length > 0 && (
            <div class="ask-opts" role="group" aria-label="Options">
              {ask.options.map((o, i) => (
                <button key={i} type="button" class="ask-opt" data-ask-option={i} disabled={!att.ready} onClick={() => send(body(i))}>
                  <span class="ask-label">
                    <Exact text={o.label} />
                  </span>
                  {o.description && (
                    <span class="ask-desc">
                      <Exact text={o.description} />
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
          <label class="dz-label" for={'ask-text-' + ask.id}>
            {ask.options.length ? 'Or answer in your own words (sent with an option if you choose one)' : 'Your answer'}
          </label>
          <textarea
            ref={box}
            id={'ask-text-' + ask.id}
            class="ask-text"
            rows={2}
            maxLength={max}
            value={text}
            spellcheck={true}
            onInput={(e) => setText((e.currentTarget as HTMLTextAreaElement).value)}
            onKeyDown={(e) => {
              if (isSendKey(e)) {
                e.preventDefault();
                send(body(null));
              }
            }}
          />
          <AttachChips a={att} />
          {error && (
            <p class="dz-error" role="alert">
              {error}
            </p>
          )}
          <div class="dz-row">
            <button type="button" class="dbtn ask-send" data-ask-send="" disabled={(!text.trim() && !n) || !att.ready} onClick={() => send(body(null))}>
              Send answer
            </button>
            <AttachButton a={att} label="Attach files to the answer" />
            <span class="dz-keys">{att.wait || 'Ctrl+Enter sends · Enter is a new line'}</span>
          </div>
        </div>
      )}
    </section>
  );
}

/**
 * An answer that was stored but never picked up (the asking session went away first). Quiet:
 * nothing to do, but the answer is there to paste into the terminal. Hidden for this visit
 * with "dismiss".
 */
export function UndeliveredLine({ u, onDismiss }: { u: Undelivered; onDismiss: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState('');
  const pre = useRef<HTMLElement>(null);
  const answer = u.answer.text || (u.answer.option !== null ? `Option ${u.answer.option + 1}` : '');
  return (
    <div class="undl" role="note" data-undelivered={u.id}>
      <p class="undl-line">
        <span class="undl-mark" aria-hidden="true">
          ↯
        </span>
        <span class="undl-text">
          <Exact text={undeliveredLine(u)} />
        </span>
      </p>
      <div class="undl-acts">
        <button type="button" class="linkish" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'hide your answer' : 'show your answer'}
        </button>
        <button type="button" class="linkish" onClick={() => onDismiss(u.id)}>
          dismiss
        </button>
      </div>
      {open && (
        <div class="undl-answer">
          <code ref={pre}>
            <Exact text={answer} />
          </code>
          {u.answer.text && (
            <button
              type="button"
              class="linkish"
              onClick={() =>
                void copyText(u.answer.text, pre.current).then((r) => setCopied(r === 'copied' ? 'copied' : 'press Ctrl+C'))
              }
            >
              {copied || 'copy'}
            </button>
          )}
        </div>
      )}
      {open && u.attachments.length > 0 && <SentAttachments list={u.attachments} showReceived={false} />}
    </div>
  );
}
