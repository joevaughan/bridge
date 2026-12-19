// The drawer from the right (docs/PHASE1.md section 13): about 60% of the width, full
// height, the map still visible and live beside it. One at a time. Focus moves in on
// open; App returns it to the card's button on close.
import { useEffect, useRef } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import type { Session } from './types';
import { projectColour } from './colour';
import { who } from './model';
import { drawerAction, outsideClickCloses, type DrawerKind } from './drawerkeys';

const FOCUSABLE = 'button:not([disabled]), [href], input, textarea, select, [tabindex]:not([tabindex="-1"])';

export function DrawerShell(p: {
  kind: DrawerKind;
  label: string;
  /** The terminal has the keys: Esc and clicks beside the drawer do not close it. */
  holdsKeys: boolean;
  onClose: () => void;
  children: ComponentChildren;
}) {
  const ref = useRef<HTMLElement>(null);
  const props = useRef(p);
  props.current = p;
  useEffect(() => {
    // Unless something inside has already taken it (the controller's message box).
    if (!ref.current?.contains(document.activeElement)) ref.current?.focus({ preventScroll: true });
    // Esc on the window, in the capture phase: it works wherever focus is (even if it fell
    // to the page body) and runs before xterm.js sees the key.
    const onEsc = (e: KeyboardEvent) => {
      const q = props.current;
      if (drawerAction(e, q.kind, q.holdsKeys) !== 'close') return;
      // Something open over the drawer takes Esc itself (an image shown full size).
      if (document.querySelector('[data-own-esc]')) return;
      // An open list inside the drawer (the folder suggestions) takes Esc first.
      const t = e.target as HTMLElement | null;
      if (t && t.getAttribute && t.getAttribute('aria-expanded') === 'true') return;
      e.preventDefault();
      e.stopPropagation();
      q.onClose();
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, []);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Tab' || !ref.current) return;
    // With the keys, Tab inside the terminal is the session's (completion), not ours.
    const t = e.target as HTMLElement | null;
    if (p.holdsKeys && t?.closest('.xterm')) return;
    const list = [...ref.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null || el.classList.contains('xterm-helper-textarea'));
    if (!list.length) return;
    const first = list[0];
    const last = list[list.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === ref.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div class="drawer-layer">
      <div class="scrim" aria-hidden="true" onClick={() => outsideClickCloses(p.kind, p.holdsKeys) && p.onClose()} />
      <section
        ref={ref}
        class={'drawer drawer-' + p.kind + (p.holdsKeys ? ' has-keys' : '')}
        role="dialog"
        aria-modal="true"
        aria-label={p.label}
        tabIndex={-1}
        onKeyDownCapture={onKeyDown}
      >
        {p.children}
      </section>
    </div>
  );
}

/** project colour dot, "project · role · host". */
export function DrawerTitle({ s, host }: { s: Session; host: string }) {
  return (
    <div class="dh-title">
      <i class="pdot" aria-hidden="true" style={{ '--pc': projectColour(s.colour) }} />
      <h2 class="dh-who" title={s.workspace_name ? `${who(s)} (${s.workspace_name})` : who(s)}>
        {who(s)}
        <span class="dh-host"> · {host}</span>
      </h2>
    </div>
  );
}

export function CloseButton({ onClose, what }: { onClose: () => void; what: string }) {
  return (
    <button type="button" class="dclose" onClick={onClose} aria-label={`Close the ${what}`} title="Close">
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
        <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
      </svg>
    </button>
  );
}
