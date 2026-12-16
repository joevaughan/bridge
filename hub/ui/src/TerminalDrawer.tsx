// The terminal drawer (docs/PHASE1.md sections 12 and 13). Opens watching: nothing typed
// here leaves the browser until the hub confirms keys mode.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Session } from './types';
import { CloseButton, DrawerShell, DrawerTitle } from './Drawer';
import { binaryString, inputFrames, openFrame, parseFrame, resizeFrame, snapshotBytes, TERM_PROTOCOL, terminalUrl } from './frames';
import { canType, HINT_WATCHING, holdsKeys, initial, modeLabel, step, type TermEvent, type TermState } from './termstate';
import type { TermView } from './xtermView';
import { terminalKindTitle } from './model';

const RESIZE_DEBOUNCE_MS = 150;

export function TerminalDrawer({ s, onClose, terminalKind }: { s: Session; onClose: () => void; terminalKind?: string }) {
  const host = s.terminal?.host || s.host;
  const [st, setSt] = useState<TermState>(() => initial(host, s.terminal?.tmux || s.label));
  const stRef = useRef(st);
  const ws = useRef<WebSocket | null>(null);
  const view = useRef<TermView | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const sizer = useRef<HTMLDivElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const takeBtn = useRef<HTMLButtonElement>(null);
  const closing = useRef(false);
  /** The real terminal's size as far as we know: from `opened`, then from our own resizes. */
  const real = useRef({ cols: 0, rows: 0 });
  const [loadErr, setLoadErr] = useState('');
  const [shown, setShown] = useState({ scale: 1, cols: 0, rows: 0 });

  const sendRaw = (text: string) => {
    const w = ws.current;
    if (w && w.readyState === WebSocket.OPEN) w.send(text);
  };
  const dispatch = (ev: TermEvent) => {
    const r = step(stRef.current, ev);
    stRef.current = r.state;
    setSt(r.state);
    for (const o of r.out) sendRaw(JSON.stringify(o));
  };

  const connect = () => {
    const sock = new WebSocket(terminalUrl(location), TERM_PROTOCOL);
    ws.current = sock;
    sock.onopen = () => {
      const d = view.current?.propose() ?? { cols: 100, rows: 30 };
      sendRaw(JSON.stringify(openFrame(s.id, d.cols, d.rows)));
    };
    sock.onmessage = (m: MessageEvent) => {
      if (ws.current !== sock) return;
      const f = parseFrame(m.data);
      const v = view.current;
      if (!f || !v) return;
      if (f.t === 'opened') {
        real.current = { cols: f.cols, rows: f.rows };
        v.reset();
        v.resize(f.cols, f.rows);
        v.write(snapshotBytes(f.snapshot));
      } else if (f.t === 'data' && stRef.current.phase !== 'ended') {
        v.write(f.data);
      } else if (f.t === 'size' && stRef.current.phase !== 'ended' && stRef.current.phase !== 'connecting') {
        // The hub reports the real pane's new size: follow it and never echo a resize back.
        real.current = { cols: f.cols, rows: f.rows };
        lastSent.current = `${f.cols}x${f.rows}`;
        hubSized.current = true;
        v.resize(f.cols, f.rows);
      } else if (f.t === 'mode' && f.mode === 'keys') {
        hubSized.current = false; // taking the keys fits the terminal to the drawer again
      }
      dispatch({ type: 'frame', frame: f });
    };
    sock.onclose = () => {
      if (ws.current !== sock) return;
      dispatch({ type: 'closed', byUs: closing.current });
    };
  };

  // Load xterm.js (its own chunk), then connect. Closing the drawer closes the socket.
  useEffect(() => {
    let dead = false;
    import('./xtermView')
      .then((m) => m.createView(screen.current as HTMLDivElement))
      .then((v) => {
        if (dead) return v.dispose();
        view.current = v;
        const send = (bytes: string | Uint8Array) => {
          // The only path from a keystroke to the socket, and only with the keys.
          if (!canType(stRef.current)) return;
          for (const f of inputFrames(bytes)) sendRaw(f);
        };
        v.onData((d) => send(d));
        v.onBinary((d) => send(binaryString(d)));
        connect();
      })
      .catch((e: unknown) => {
        if (!dead) setLoadErr('The terminal could not load' + (e instanceof Error && e.message ? `: ${e.message}` : '.'));
      });
    return () => {
      dead = true;
      closing.current = true;
      const w = ws.current;
      if (w) {
        if (w.readyState === WebSocket.OPEN && stRef.current.phase !== 'ended') w.send(JSON.stringify({ t: 'close' }));
        if (w.readyState === WebSocket.CONNECTING || w.readyState === WebSocket.OPEN) w.close(1000);
      }
      ws.current = null;
      view.current?.dispose();
      view.current = null;
    };
  }, []);

  const fill = st.phase === 'keys' || st.phase === 'releasing' || (st.phase === 'connecting' && !st.everOpened) || (st.phase === 'ended' && !st.everOpened);
  const lastSent = useRef('');
  /** The current size came from the hub (`size` frame): keep it until the drawer itself is resized. */
  const hubSized = useRef(false);

  /** Lay the screen out: fitted to the drawer with the keys, else at the real size, scaled down if needed. */
  const layout = (sendResize: boolean) => {
    const v = view.current;
    const sc = screen.current;
    const sz = sizer.current;
    const sg = stage.current;
    if (!v || !sc || !sz || !sg) return;
    if (fill) {
      sc.style.transform = '';
      sc.style.width = '';
      sc.style.height = '';
      sz.style.width = '';
      sz.style.height = '';
      const d = v.propose();
      if (stRef.current.phase === 'keys' && hubSized.current && real.current.cols) {
        v.resize(real.current.cols, real.current.rows);
      } else if (d && stRef.current.phase === 'keys') {
        v.resize(d.cols, d.rows);
        const key = `${d.cols}x${d.rows}`;
        if (sendResize && key !== lastSent.current && (d.cols !== real.current.cols || d.rows !== real.current.rows)) {
          lastSent.current = key;
          real.current = { cols: d.cols, rows: d.rows };
          sendRaw(JSON.stringify(resizeFrame(d.cols, d.rows)));
        }
      }
      setShown({ scale: 1, cols: v.size().cols, rows: v.size().rows });
      return;
    }
    if (real.current.cols) v.resize(real.current.cols, real.current.rows);
    const el = v.element()?.querySelector<HTMLElement>('.xterm-screen');
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const cs = getComputedStyle(sg);
    const aw = sg.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const ah = sg.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    if (!w || !h || aw <= 0 || ah <= 0) return;
    // Scale down to fit, but not below 70% (smaller is unreadable): past that, scroll. Never up.
    const scale = Math.max(0.7, Math.min(1, aw / w, ah / h));
    sc.style.width = `${w}px`;
    sc.style.height = `${h}px`;
    sc.style.transform = scale < 1 ? `scale(${scale})` : '';
    sz.style.width = `${Math.ceil(w * scale)}px`;
    sz.style.height = `${Math.ceil(h * scale)}px`;
    setShown({ scale, cols: v.size().cols, rows: v.size().rows });
  };

  // Mode changes: typing on or off, layout, focus.
  useLayoutEffect(() => {
    const v = view.current;
    if (!v) return;
    v.setInteractive(st.phase === 'keys');
    const id = requestAnimationFrame(() => layout(st.phase === 'keys'));
    if (st.phase === 'keys') v.focus();
    return () => cancelAnimationFrame(id);
  }, [st.phase, st.cols, st.rows, fill]);

  // After a release, focus goes to the drawer itself, NOT to "Take the keys": someone who keeps
  // typing after releasing would otherwise press that button with their next space or Enter
  // and be typing into the session again without meaning to.
  const prevPhase = useRef(st.phase);
  useEffect(() => {
    if (prevPhase.current === 'releasing' && st.phase === 'watching') {
      (takeBtn.current?.closest('.drawer') as HTMLElement | null)?.focus();
    }
    prevPhase.current = st.phase;
  }, [st.phase]);

  // Follow the drawer's size; with the keys, tell the hub (debounced).
  useEffect(() => {
    const sg = stage.current;
    if (!sg || typeof ResizeObserver === 'undefined') return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => {
      clearTimeout(t);
      t = setTimeout(() => {
        hubSized.current = false; // the person resized the drawer: fit to it again
        layout(true);
      }, RESIZE_DEBOUNCE_MS);
    });
    ro.observe(sg);
    return () => {
      clearTimeout(t);
      ro.disconnect();
    };
  }, [fill]);

  const reconnect = () => {
    view.current?.reset();
    closing.current = false;
    lastSent.current = '';
    dispatch({ type: 'reconnect' });
    connect();
  };

  const keys = holdsKeys(st);
  const tmux = st.tmux || s.terminal?.tmux || '';
  const hint =
    st.phase === 'connecting'
      ? `Connecting to ${st.host}…`
      : st.phase === 'watching'
        ? st.note || HINT_WATCHING
        : st.phase === 'asking'
          ? st.note
          : st.phase === 'keys'
            ? `Typing goes to ${tmux} on ${st.host}. Esc goes to the session too.`
            : st.phase === 'releasing'
              ? 'Handing the keys back…'
              : 'Not connected. Nothing you type goes anywhere.';

  return (
    <DrawerShell kind="terminal" label={`Terminal: ${tmux} on ${st.host}`} holdsKeys={keys} onClose={onClose}>
      <header class="dh">
        <div class="dh-row">
          <DrawerTitle s={s} host={st.host} />
          <code class="dh-tmux" title={terminalKindTitle(terminalKind) || undefined}>
            {tmux}
          </code>
          <span class="grow" />
          <span class="mode" data-phase={st.phase} role="status" aria-live="polite">
            {keys ? <KeyIcon /> : st.phase === 'ended' ? null : <EyeIcon />}
            {modeLabel(st)}
          </span>
          {(st.phase === 'watching' || st.phase === 'asking') && !st.refused && (
            <button
              ref={takeBtn}
              type="button"
              class="dbtn take"
              aria-disabled={st.phase === 'asking' ? 'true' : undefined}
              aria-busy={st.phase === 'asking' ? 'true' : undefined}
              onClick={() => dispatch({ type: 'ask' })}
            >
              <KeyIcon />
              Take the keys
            </button>
          )}
          {keys && (
            <button type="button" class="dbtn release" aria-disabled={st.phase === 'releasing' ? 'true' : undefined} onClick={() => dispatch({ type: 'release' })}>
              Release
            </button>
          )}
          <CloseButton onClose={onClose} what="terminal" />
        </div>
        <p class={'dh-hint' + (st.refused && st.phase === 'watching' ? ' refused' : '')}>{hint}</p>
      </header>
      <div ref={stage} class={'tm-stage' + (fill ? ' fill' : ' natural') + ' p-' + st.phase}>
        <div ref={sizer} class="tm-sizer">
          <div ref={screen} class="tm-screen" />
        </div>
        {loadErr ? (
          <div class="tm-over" role="alert">
            <p>{loadErr}</p>
          </div>
        ) : st.phase === 'ended' ? (
          <div class="tm-over" role="alert">
            <p>{st.ended}</p>
            <button type="button" class="dbtn" onClick={reconnect}>
              Reconnect
            </button>
          </div>
        ) : st.phase === 'connecting' ? (
          <div class="tm-over quiet" aria-hidden="true">
            <p>Connecting to {st.host}…</p>
          </div>
        ) : null}
      </div>
      <footer class="dfoot">
        <span>
          {shown.cols ? `${shown.cols} × ${shown.rows}` : ''}
          {shown.scale < 1 ? ` · shown at ${Math.round(shown.scale * 100)}%` : ''}
        </span>
        <span class="grow" />
        <span>{keys ? 'Release or close to stop typing' : 'Esc closes'}</span>
      </footer>
    </DrawerShell>
  );
}

function KeyIcon() {
  return (
    <svg class="ic" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <circle cx="5.2" cy="8" r="3" fill="none" stroke="currentColor" stroke-width="1.6" />
      <path d="M8.2 8h6M12.2 8v2.6M14.2 8v1.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
    </svg>
  );
}

function EyeIcon() {
  return (
    <svg class="ic" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" />
      <circle cx="8" cy="8" r="2" fill="currentColor" />
    </svg>
  );
}
