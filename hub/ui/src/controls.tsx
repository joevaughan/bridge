// The only two controls on a card: copy the attach hint, and the two-click
// dismiss. Neither answers a session (answering arrives in Phase 2).
import { useEffect, useRef, useState } from 'preact/hooks';

/** Copy text; on plain http (no async clipboard) fall back to execCommand, then to selecting it. */
export function copyText(text: string, selectEl: Element | null): Promise<'copied' | 'select'> {
  const legacy = (): 'copied' | 'select' => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.className = 'offscreen';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    if (ok) return 'copied';
    if (selectEl) {
      const r = document.createRange();
      r.selectNodeContents(selectEl);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(r);
    }
    return 'select';
  };
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(text).then(
      () => 'copied' as const,
      () => legacy(),
    );
  }
  return Promise.resolve(legacy());
}

export function CopyHint({ cmd }: { cmd: string }) {
  const [res, setRes] = useState<'' | 'copied' | 'select'>('');
  const code = useRef<HTMLElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const onClick = () => {
    void copyText(cmd, code.current).then((r) => {
      setRes(r);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setRes(''), 2200);
    });
  };
  return (
    <button type="button" class="copy" data-copy="" data-done={res ? '1' : undefined} aria-label={'Copy command ' + cmd} title={cmd} onClick={onClick}>
      <svg class="copy-ic" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
        <path d="M3 4.5 6.5 8 3 11.5M8.5 12h4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
      <code ref={code}>{cmd}</code>
      <span class="act" aria-live="polite">{res === 'copied' ? 'copied' : res === 'select' ? 'press Ctrl+C' : 'copy'}</span>
    </button>
  );
}

/** Two clicks: the first arms it, the second (within 4 s) ends the session on the hub. */
export function DismissButton({ id, who, host }: { id: string; who: string; host: string }) {
  const [phase, setPhase] = useState<'idle' | 'armed' | 'busy' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const reset = (after: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setPhase('idle'), after);
  };
  const onClick = (e: MouseEvent) => {
    e.stopPropagation();
    if (phase === 'busy') return;
    if (phase !== 'armed') {
      setPhase('armed');
      reset(4000);
      return;
    }
    clearTimeout(timer.current);
    setPhase('busy');
    fetch('/api/sessions/' + encodeURIComponent(id) + '/dismiss', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'X-Bridge-Action': 'dismiss' },
    })
      .then((r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        // The new state arrives over the event stream like any other change.
        reset(6000);
      })
      .catch(() => {
        setPhase('failed');
        reset(4000);
      });
  };
  const text = phase === 'armed' ? 'dismiss?' : phase === 'busy' ? 'ending…' : phase === 'failed' ? 'failed' : 'dismiss';
  return (
    <button
      type="button"
      class="dismiss"
      data-arm={phase === 'armed' ? '1' : undefined}
      disabled={phase === 'busy'}
      aria-label={`Dismiss ${who} on ${host}` + (phase === 'armed' ? ': click again to confirm' : ' (click twice)')}
      title="End this card by hand, e.g. when its terminal was closed. It comes back if the session sends another event."
      onClick={onClick}
    >
      {text}
    </button>
  );
}
