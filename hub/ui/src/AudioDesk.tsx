// Phase 3.2: the audio face of the review desk (docs/PHASE3.md section 11). The waveform is drawn
// on a canvas from the file's peaks (worked out here and saved when the hub has none); playback is
// the browser's own <audio> on the stored file, with cuts skipped and fades applied through a
// GainNode while previewing (audio.ts holds the rules). The script follows the audio. Edits are
// saved to the hub as they are made. Cue text, speakers and notes are untrusted: text only.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Exact } from './RequestCard';
import { mix } from './colour';
import {
  barsOf,
  clock,
  clockPad,
  cueAt,
  followTop,
  cuesIn,
  dragResult,
  editWords,
  familyOf,
  fixStretch,
  hasPreview,
  isLineKind,
  lengthWords,
  lineOfEdit,
  mimeOf,
  orderEdits,
  parseClock,
  peaksFromSamples,
  planOf,
  previewStep,
  regionLabel,
  sameCueTime,
  spanOf,
  spanWords,
  speakerColours,
  stretchProblem,
  tenth,
  xToTime,
  type AudioEdit,
  type Cue,
  type LineKind,
  type Peaks,
  type Span,
  type StretchKind,
} from './audio';
import { askerWords, fileLabel, goneWords, type Review, type ReviewFile } from './review';

export interface EditOps {
  /** Each returns '' when the hub stored it, else why not (shown where the action was taken). */
  add: (body: { position: number; kind: string; start?: number; end?: number; cue?: number; text?: string }) => Promise<string>;
  update: (e: AudioEdit, patch: { text?: string; start?: number; end?: number }) => Promise<string>;
  remove: (e: AudioEdit) => Promise<string>;
}

const audioUrl = (rid: string, pos: number) => `/api/reviews/${encodeURIComponent(rid)}/files/${pos}/audio`;
const FOLLOW_PAUSE_MS = 4000;
const SEEK_STEP = 5;

type Playable = 'ok' | 'unsupported' | 'gone' | 'error';

function typing(el: Element | null): boolean {
  if (!el) return false;
  const h = el as HTMLElement;
  if (h.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
  if (el.tagName === 'INPUT') return !['button', 'checkbox', 'radio', 'range', 'submit', 'reset'].includes((el as HTMLInputElement).type);
  return false;
}

export function AudioDesk(p: {
  review: Review;
  f: ReviewFile;
  colour: string;
  editable: boolean;
  edits: AudioEdit[];
  prevVersion: number;
  prevId: string | null;
  prevFile: ReviewFile | null;
  prevLoading: boolean;
  ops: EditOps;
  children: preact.ComponentChildren;
}) {
  const { review, f, colour } = p;
  const canCompare = !!(p.prevFile && p.prevFile.kind === 'audio' && p.prevFile.has_audio && p.prevId);
  const [which, setWhich] = useState<'this' | 'last'>('this');
  const hearLast = which === 'last' && canCompare;
  const heard = hearLast ? { id: p.prevId as string, file: p.prevFile as ReviewFile, edits: (p.prevFile as ReviewFile).edits } : { id: review.id, file: f, edits: p.edits };
  const key = heard.id + ':' + heard.file.position;
  const canMark = p.editable && !hearLast;

  // ---- what the browser works out: peaks and the length -------------------------------------
  const [peaksBy, setPeaksBy] = useState<Record<string, Peaks>>({});
  const [peaksErr, setPeaksErr] = useState<Record<string, string>>({});
  const [durBy, setDurBy] = useState<Record<string, number>>({});
  const peaks = heard.file.peaks ?? peaksBy[key] ?? null;
  const duration = heard.file.duration ?? durBy[key] ?? 0;
  const cues = heard.file.timeline;

  const [playable, setPlayable] = useState<Record<string, Playable>>({});
  const play0: Playable = !heard.file.has_audio ? 'gone' : playable[key] ?? 'ok';

  useEffect(() => {
    if (heard.file.peaks || peaksBy[key] || peaksErr[key] || !heard.file.has_audio) return;
    let off = false;
    const rid = heard.id;
    const pos = heard.file.position;
    const hadDuration = heard.file.duration;
    void (async () => {
      try {
        const r = await fetch(audioUrl(rid, pos), { cache: 'no-store' });
        if (!r.ok) throw new Error(r.status === 404 ? 'gone' : `the hub answered ${r.status}`);
        const buf = await r.arrayBuffer();
        // Decoded at 8 kHz: enough for 2,000 buckets, a fraction of the memory of the file's own rate.
        const ctx = new OfflineAudioContext(1, 1, 8000);
        const ab = await ctx.decodeAudioData(buf);
        const chans: Float32Array[] = [];
        for (let c = 0; c < ab.numberOfChannels; c++) chans.push(ab.getChannelData(c));
        const pk = peaksFromSamples(chans, 2000);
        if (off) return;
        setPeaksBy((m) => ({ ...m, [key]: pk }));
        setDurBy((m) => ({ ...m, [key]: m[key] ?? ab.duration }));
        void fetch(`/api/reviews/${encodeURIComponent(rid)}/files/${pos}/media`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'X-Bridge-Action': 'review' },
          body: JSON.stringify({ peaks: { v: 1, n: pk.n, min: pk.min, max: pk.max }, ...(hadDuration ? {} : { duration: Math.round(ab.duration * 1000) / 1000 }) }),
        }).catch(() => {});
      } catch (e) {
        if (off) return;
        const why = e instanceof Error && e.message === 'gone' ? 'gone' : 'unreadable';
        setPeaksErr((m) => ({ ...m, [key]: why }));
        if (why === 'gone') setPlayable((m) => ({ ...m, [key]: 'gone' }));
      }
    })();
    return () => {
      off = true;
    };
  }, [key]);

  // ---- the player ---------------------------------------------------------------------------
  const audio = useRef<HTMLAudioElement>(null);
  const ctxRef = useRef<{ ctx: AudioContext; gain: GainNode } | null>(null);
  const [t, setT] = useState(0);
  const tRef = useRef(0);
  const [playing, setPlaying] = useState(false);
  const [previewOn, setPreviewOn] = useState(true);
  const [playErr, setPlayErr] = useState('');
  const plan = useMemo(() => planOf(heard.edits.map((e) => ({ kind: e.kind, ...spanOf(e, cues) }))), [heard.edits, cues]);
  const preview = previewOn && hasPreview(plan);
  const live = useRef({ plan, preview, duration, stopAt: null as number | null, gain: 1 });
  live.current.plan = plan;
  live.current.preview = preview;
  live.current.duration = duration;
  const pendingSeek = useRef<{ t: number; play: boolean } | null>(null);
  const transport = useRef<HTMLDivElement>(null);

  const mime = mimeOf(heard.file.format);
  useEffect(() => {
    const a = audio.current;
    if (!a || !heard.file.has_audio) return;
    if (mime && a.canPlayType(mime.split(';')[0]) === '') setPlayable((m) => ({ ...m, [key]: 'unsupported' }));
  }, [key]);

  const seek = (to: number) => {
    const d = live.current.duration;
    const x = Math.max(0, d > 0 ? Math.min(to, d) : to);
    tRef.current = x;
    setT(x);
    const a = audio.current;
    if (a && play0 === 'ok' && a.readyState > 0) a.currentTime = x;
    else if (a) pendingSeek.current = { t: x, play: false };
  };

  const ensureGraph = () => {
    const a = audio.current;
    if (!a || ctxRef.current) return;
    try {
      const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
      const src = ctx.createMediaElementSource(a);
      const gain = ctx.createGain();
      src.connect(gain).connect(ctx.destination);
      ctxRef.current = { ctx, gain };
    } catch {
      ctxRef.current = null;
    }
  };

  const playPause = async (stopAt: number | null = null) => {
    const a = audio.current;
    if (!a || play0 !== 'ok') return;
    if (!a.paused && stopAt === null) {
      a.pause();
      return;
    }
    // The AudioContext is made here, on his click, never before.
    ensureGraph();
    void ctxRef.current?.ctx.resume().catch(() => {});
    live.current.stopAt = stopAt;
    if (a.ended || (live.current.duration > 0 && a.currentTime >= live.current.duration - 0.05)) a.currentTime = 0;
    try {
      await a.play();
      setPlayErr('');
    } catch {
      setPlayErr('The browser would not start playing. Click play again.');
    }
  };

  useEffect(() => {
    const a = audio.current;
    if (!a) return;
    const onMeta = () => {
      if (Number.isFinite(a.duration) && a.duration > 0) setDurBy((m) => (m[key] ? m : { ...m, [key]: a.duration }));
      const ps = pendingSeek.current;
      pendingSeek.current = null;
      a.currentTime = ps ? ps.t : tRef.current;
      if (ps?.play) void playPause();
    };
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    const onErr = () => {
      const code = a.error?.code ?? 0;
      if (code === 4 || code === 3) {
        // Not supported, or a missing file answered as an error: ask the hub which.
        void fetch(a.currentSrc || audioUrl(heard.id, heard.file.position), { headers: { Range: 'bytes=0-0' }, cache: 'no-store' })
          .then((r) => setPlayable((m) => ({ ...m, [key]: r.status === 404 ? 'gone' : 'unsupported' })))
          .catch(() => setPlayable((m) => ({ ...m, [key]: 'error' })));
      } else if (code) setPlayable((m) => ({ ...m, [key]: 'error' }));
    };
    a.addEventListener('loadedmetadata', onMeta);
    a.addEventListener('play', onPlay);
    a.addEventListener('pause', onPause);
    a.addEventListener('ended', onPause);
    a.addEventListener('error', onErr);
    return () => {
      a.removeEventListener('loadedmetadata', onMeta);
      a.removeEventListener('play', onPlay);
      a.removeEventListener('pause', onPause);
      a.removeEventListener('ended', onPause);
      a.removeEventListener('error', onErr);
    };
  }, [key]);

  // Leaving the desk stops the sound and closes the audio graph.
  useEffect(
    () => () => {
      audio.current?.pause();
      void ctxRef.current?.ctx.close().catch(() => {});
    },
    [],
  );

  // ---- the frame loop: the preview, the wave, the clock -------------------------------------
  const canvas = useRef<HTMLCanvasElement>(null);
  const waveBox = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(800);
  useLayoutEffect(() => {
    const el = waveBox.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(Math.max(200, Math.floor(el.clientWidth))));
    ro.observe(el);
    setWidth(Math.max(200, Math.floor(el.clientWidth)));
    return () => ro.disconnect();
  }, []);
  const H = 150;
  const bars = useMemo(() => (peaks ? barsOf(peaks, Math.floor(width / 4)) : null), [peaks, width]);
  const tones = useMemo(() => ({ played: colour, dim: mix(colour, '#0E1528', 0.6) }), [colour]);
  const drawn = useRef('');

  useEffect(() => {
    let raf = 0;
    let lastSet = -1;
    drawn.current = '';
    const frame = () => {
      const a = audio.current;
      const L = live.current;
      let now = tRef.current;
      if (a && !a.paused && play0 === 'ok') {
        now = a.currentTime;
        const st = previewStep(L.plan, now, L.preview, L.duration || Infinity);
        if (st.stop) {
          a.pause();
          now = L.duration;
        } else if (st.jump !== null) {
          a.currentTime = st.jump;
          now = st.jump;
        }
        if (L.stopAt !== null && now >= L.stopAt) {
          a.pause();
          L.stopAt = null;
        }
        setGain(st.gain);
        tRef.current = now;
      } else if (a && play0 === 'ok' && a.readyState > 0 && Math.abs(a.currentTime - now) > 0.001 && !pendingSeek.current) {
        now = a.currentTime;
        tRef.current = now;
      }
      if (Math.abs(now - lastSet) >= 0.1 || (a?.paused && now !== lastSet)) {
        lastSet = now;
        setT(now);
      }
      draw(now);
      raf = requestAnimationFrame(frame);
    };
    const setGain = (g: number) => {
      const c = ctxRef.current;
      if (Math.abs(g - live.current.gain) < 0.002) return;
      live.current.gain = g;
      transport.current?.setAttribute('data-gain', g.toFixed(3));
      if (c) c.gain.gain.setTargetAtTime(g, c.ctx.currentTime, 0.015);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [play0, bars, width, tones]);

  // Preview switched off (or nothing to preview): full volume at once.
  useEffect(() => {
    if (preview) return;
    live.current.gain = 1;
    transport.current?.setAttribute('data-gain', '1.000');
    const c = ctxRef.current;
    if (c) c.gain.gain.setTargetAtTime(1, c.ctx.currentTime, 0.01);
  }, [preview]);

  const draw = (now: number) => {
    const cv = canvas.current;
    if (!cv) return;
    const d = live.current.duration;
    const frac = d > 0 ? Math.min(1, now / d) : 0;
    const sig = `${width}:${frac.toFixed(4)}:${d > 0}:${tones.played}:${bars ? bars.length : 'none'}`;
    if (sig === drawn.current) return;
    drawn.current = sig;
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(width * dpr) || cv.height !== Math.round(H * dpr)) {
      cv.width = Math.round(width * dpr);
      cv.height = Math.round(H * dpr);
    }
    const g = cv.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, width, H);
    const mid = H / 2;
    const px = frac * width;
    if (!bars) {
      g.fillStyle = tones.dim;
      g.fillRect(0, mid - 1, width, 2);
    } else {
      for (let k = 0; k < bars.length; k++) {
        const x = k * 4;
        const h = Math.max(2, bars[k] * (H - 8));
        g.fillStyle = x + 1.5 < px ? tones.played : tones.dim;
        g.beginPath();
        if (g.roundRect) g.roundRect(x, mid - h / 2, 3, h, 1.5);
        else g.rect(x, mid - h / 2, 3, h);
        g.fill();
      }
    }
    if (d > 0) {
      g.fillStyle = '#FFFFFF';
      g.fillRect(Math.min(width - 2, Math.max(0, px - 1)), 0, 2, H);
    }
  };

  // ---- marking a stretch ----------------------------------------------------------------------
  const [stretch, setStretch] = useState<Span | null>(null);
  const [drag, setDrag] = useState<{ t0: number; t1: number } | null>(null);
  const [stText, setStText] = useState('');
  const [stErr, setStErr] = useState('');
  const [busy, setBusy] = useState(false);
  const timeAt = (clientX: number) => {
    const r = waveBox.current?.getBoundingClientRect();
    return r ? xToTime(clientX - r.left, r.width, duration) : 0;
  };
  const onDown = (e: PointerEvent) => {
    if (!(duration > 0) || e.button > 0) return;
    // The drag is ours. Without this, text selected anywhere across the page (a sweep of the mouse
    // that began beside the wave, Ctrl+A) makes the browser drag that selection instead: it cancels
    // the pointer and no stretch can be marked, with nothing to say why.
    e.preventDefault();
    window.getSelection()?.removeAllRanges();
    (e.currentTarget as HTMLElement).focus({ preventScroll: true });
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const x = timeAt(e.clientX);
    setDrag({ t0: x, t1: x });
  };
  const onMove = (e: PointerEvent) => {
    if (!drag) return;
    setDrag({ ...drag, t1: timeAt(e.clientX) });
  };
  const onUp = (e: PointerEvent) => {
    if (!drag) return;
    const r = dragResult(drag.t0, timeAt(e.clientX), duration);
    setDrag(null);
    if ('click' in r || !canMark) seek('click' in r ? r.click : timeAt(e.clientX));
    else {
      setStretch(r);
      setStErr('');
    }
  };
  const liveStretch: Span | null = drag && canMark && Math.abs(drag.t1 - drag.t0) >= 0.15 ? { start: Math.min(drag.t0, drag.t1), end: Math.max(drag.t0, drag.t1) } : stretch;
  const markFrom = () => {
    const at = tenth(tRef.current);
    setStretch((s) => fixStretch(at, s && s.end > at ? s.end : at + 5, duration));
    setStErr('');
  };
  const markTo = () => {
    const at = tenth(tRef.current);
    setStretch((s) => fixStretch(s && s.start < at ? s.start : Math.max(0, at - 5), at, duration));
    setStErr('');
  };
  const addStretch = async (kind: StretchKind) => {
    if (!stretch || busy) return;
    const why = stretchProblem(kind, stretch, stText, duration || null);
    if (why) {
      setStErr(why);
      if (kind === 'note') document.getElementById('st-text')?.focus();
      return;
    }
    setBusy(true);
    const err = await p.ops.add({ position: f.position, kind, start: stretch.start, end: stretch.end, ...(stText.trim() ? { text: stText.trim() } : {}) });
    setBusy(false);
    if (err) setStErr(err);
    else {
      setStretch(null);
      setStText('');
      setStErr('');
    }
  };

  // ---- keys: Space, arrows, Esc -----------------------------------------------------------------
  const [lineBox, setLineBox] = useState<{ cue: number; kind: LineKind } | null>(null);
  const keys = useRef({ playPause, seek, stretch, lineBox });
  keys.current = { playPause, seek, stretch, lineBox };
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const a = document.activeElement;
      if (e.key === ' ' || e.key === 'Spacebar') {
        if (typing(a)) return;
        // Space plays and pauses wherever the focus is, and never scrolls or presses a button too.
        e.preventDefault();
        if (!e.repeat) void keys.current.playPause();
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        if (typing(a)) return;
        e.preventDefault();
        keys.current.seek(tRef.current + (e.key === 'ArrowLeft' ? -SEEK_STEP : SEEK_STEP));
      } else if (e.key === 'Escape' && !typing(a)) {
        if (keys.current.lineBox) {
          e.preventDefault();
          e.stopImmediatePropagation();
          setLineBox(null);
        } else if (keys.current.stretch) {
          e.preventDefault();
          e.stopImmediatePropagation();
          setStretch(null);
          setStErr('');
        }
      }
    };
    const up = (e: KeyboardEvent) => {
      if ((e.key === ' ' || e.key === 'Spacebar') && !typing(document.activeElement)) e.preventDefault();
    };
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up, true);
    return () => {
      window.removeEventListener('keydown', down, true);
      window.removeEventListener('keyup', up, true);
    };
  }, []);

  // ---- compare (11.3) ---------------------------------------------------------------------------------
  const switchTo = (w: 'this' | 'last') => {
    if (w === which || !canCompare) return;
    const from = hearLast ? (p.prevFile as ReviewFile) : f;
    const to = w === 'last' ? (p.prevFile as ReviewFile) : f;
    const toKey = (w === 'last' ? p.prevId : review.id) + ':' + to.position;
    const target = sameCueTime(from.timeline, to.timeline, tRef.current, to.duration ?? durBy[toKey] ?? Infinity);
    const a = audio.current;
    const was = !!a && !a.paused;
    a?.pause();
    pendingSeek.current = { t: target.t, play: was };
    tRef.current = target.t;
    setT(target.t);
    setStretch(null);
    setLineBox(null);
    setWhich(w);
  };

  // ---- the script ----------------------------------------------------------------------------------
  const cur = cues ? cueAt(cues, t) : null;
  const box = useRef<HTMLOListElement>(null);
  const manualAt = useRef(0);
  const ourScroll = useRef(0);
  useEffect(() => {
    const el = box.current;
    if (!el || !cur || !playing) return;
    if (Date.now() - manualAt.current < FOLLOW_PAUSE_MS) return;
    const row = el.querySelector<HTMLElement>(`[data-cue="${cur.i}"]`);
    if (!row) return;
    // Measured from where the row is in the list now. (`row.offsetTop` is counted from the nearest
    // positioned ancestor, which is not the list: on fyre, 18 December 2026, that put the line
    // being heard some 460px above the list's top, so the lines in view ran about 18 s ahead.)
    const lr = el.getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    const top = followTop(el.scrollTop, rr.top - lr.top, rr.height, el.clientHeight);
    if (top === null) return;
    ourScroll.current = Date.now();
    el.scrollTo({ top, behavior: 'smooth' });
  }, [cur?.i, playing]);
  const manual = () => {
    manualAt.current = Date.now();
  };
  const onScroll = () => {
    // A smooth scroll of ours lasts a few hundred ms; anything else is his.
    if (Date.now() - ourScroll.current > 900) manualAt.current = Date.now();
  };
  const speakers = useMemo(() => speakerColours(cues ?? []), [cues]);
  const requestsBy = useMemo(() => {
    const m = new Map<number, AudioEdit[]>();
    for (const e of heard.edits) {
      const c = lineOfEdit(e, cues);
      if (c) m.set(c.i, [...(m.get(c.i) ?? []), e]);
    }
    return m;
  }, [heard.edits, cues]);

  // ---- render -----------------------------------------------------------------------------------
  const pct = (x: number) => (duration > 0 ? `${Math.max(0, Math.min(100, (x / duration) * 100))}%` : '0%');
  const regions = orderEdits(heard.edits, cues).map((e) => ({ e, s: spanOf(e, cues) }));
  const lanes = labelLanes(
    regions.map(({ e, s }) => ({ x: duration > 0 ? (s.start / duration) * width : 0, w: regionLabel(e, cues).length * 7 + 12 })),
  );
  const sound =
    play0 === 'gone'
      ? 'The audio of this version is no longer kept on the hub (it is removed 30 days after a review closes), so there is nothing to hear. The script and the edit list still work.'
      : play0 === 'unsupported'
        ? `This browser cannot play this file${heard.file.format ? ` (.${heard.file.format})` : ''}, so there is nothing to hear here. The script and the edit list still work.`
        : play0 === 'error'
          ? 'The audio could not be loaded from the hub. The script and the edit list still work.'
          : '';
  const waveMsg = peaks ? '' : peaksErr[key] === 'unreadable' ? 'The browser could not read this file, so there is no wave to draw.' : play0 === 'gone' ? 'No wave: the audio is no longer stored.' : 'Reading the audio…';
  const how = canMark
    ? `Drag across the wave to mark a stretch, then choose Note, Cut, Fade in or Fade out.${cues ? ' Click a script line to jump to it; Note and Re-render are on each spoken line.' : ''} Space plays and pauses; the arrow keys move five seconds.`
    : hearLast
      ? `You are hearing v${p.prevVersion}, to compare. Its marks are shown; switch back to This mix to mark.`
      : `Click the wave to move the playhead.${cues ? ' Click a script line to jump to it.' : ''} Space plays and pauses.`;
  const axis = [0, 0.25, 0.5, 0.75, 1];

  return (
    <div class="desk-body adesk" style={{ '--pc': colour, '--pcdim': tones.dim, '--pcglyph': mix(colour, '#000000', 0.83) }}>
      <main class="desk-main">
        <div class="desk-col wide">
          <div class="desk-ask">
            <p class="desk-asklabel">{askerWords(review)} asks you to check</p>
            <p class="desk-asktext">
              <Exact text={review.ask || '(nothing said)'} />
            </p>
          </div>
          {review.state === 'gone' && (
            <p class="desk-gone" role="note">
              {goneWords(review.reason)}
            </p>
          )}
          <p class="desk-how" data-how="audio">
            {how}
          </p>
          <section class="wave-panel" aria-label={`Waveform of ${fileLabel(heard.file)}`} data-heard={heard.id}>
            <div class={'wave-labels' + (lanes.two ? ' two' : '')} aria-hidden="true">
              {regions.map(({ e, s }, k) => (
                <span key={e.id} class={'wave-lab f-' + familyOf(e.kind) + (lanes.of[k] ? ' up' : '')} style={{ left: pct(s.start) }}>
                  {regionLabel(e, cues)}
                </span>
              ))}
            </div>
            <div
              ref={waveBox}
              class={'wave' + (canMark ? ' can-mark' : '')}
              role="slider"
              tabIndex={0}
              aria-label="Position in the audio"
              aria-valuemin={0}
              aria-valuemax={Math.round(duration)}
              aria-valuenow={Math.round(t)}
              aria-valuetext={`${clock(t)} of ${clock(duration)}`}
              data-duration={duration || undefined}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerCancel={() => setDrag(null)}
              onDragStart={(e) => e.preventDefault()}
            >
              <canvas ref={canvas} class="wave-cv" style={{ width: width + 'px', height: H + 'px' }} />
              {regions.map(({ e, s }) => (
                <i key={e.id} class={'wave-reg f-' + familyOf(e.kind)} data-edit-id={e.id} style={{ left: pct(s.start), width: `calc(${pct(s.end)} - ${pct(s.start)})` }} />
              ))}
              {liveStretch && <i class="wave-sel" data-stretch={`${liveStretch.start}:${liveStretch.end}`} style={{ left: pct(liveStretch.start), width: `calc(${pct(liveStretch.end)} - ${pct(liveStretch.start)})` }} />}
              {waveMsg && <span class="wave-msg">{waveMsg}</span>}
            </div>
            <div class="wave-axis" aria-hidden="true">
              {axis.map((x) => (
                <span key={x}>{clock(duration * x)}</span>
              ))}
            </div>
            <div class="transport" ref={transport} data-gain="1.000" data-t={t.toFixed(2)}>
              <button type="button" class="tp-play" aria-label={playing ? 'Pause' : 'Play'} data-play="" disabled={play0 !== 'ok'} onClick={() => void playPause()}>
                {playing ? (
                  <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
                    <rect x="6" y="5" width="4" height="14" rx="1" fill="currentColor" />
                    <rect x="14" y="5" width="4" height="14" rx="1" fill="currentColor" />
                  </svg>
                ) : (
                  <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M8 5.5v13l11-6.5z" fill="currentColor" />
                  </svg>
                )}
              </button>
              <span class="tp-time" data-time="">
                {clockPad(t)} / {clockPad(duration)}
              </span>
              <span class="tp-state">{play0 !== 'ok' ? 'nothing to hear' : playing ? (preview ? 'playing · preview' : 'playing') : 'paused'}</span>
              {hasPreview(plan) && (
                <button type="button" class={'tp-btn tp-preview' + (preview ? ' on' : '')} aria-pressed={preview} data-preview="" onClick={() => setPreviewOn((x) => !x)} title="With it on, cuts are skipped and fades are heard. Off plays the file exactly as submitted.">
                  Preview my cuts and fades
                </button>
              )}
              {canCompare && (
                <div class="tp-compare" role="group" aria-label="Which mix">
                  <button type="button" class={'tp-seg' + (!hearLast ? ' on' : '')} aria-pressed={!hearLast} data-mix="this" onClick={() => switchTo('this')}>
                    This mix (v{review.version})
                  </button>
                  <button type="button" class={'tp-seg' + (hearLast ? ' on' : '')} aria-pressed={hearLast} data-mix="last" onClick={() => switchTo('last')}>
                    Last mix (v{p.prevVersion})
                  </button>
                </div>
              )}
              {canMark && (
                <div class="tp-mark">
                  <button type="button" class="tp-btn" data-mark-from="" onClick={markFrom} disabled={!(duration > 0)}>
                    Mark from here
                  </button>
                  <button type="button" class="tp-btn" data-mark-to="" onClick={markTo} disabled={!(duration > 0)}>
                    to here
                  </button>
                </div>
              )}
            </div>
            {(sound || playErr) && (
              <p class="wave-sound" role="note">
                {sound || playErr}
              </p>
            )}
            <audio ref={audio} src={heard.file.has_audio ? audioUrl(heard.id, heard.file.position) : undefined} preload="metadata" />
          </section>

          {canMark && stretch && (
            <div class="stretch" role="group" aria-label="The marked stretch" data-stretch-bar="">
              <div class="st-times">
                <TimeField label="From" value={stretch.start} onChange={(v) => setStretch((s) => s && fixStretch(v, s.end, duration))} name="start" />
                <TimeField label="To" value={stretch.end} onChange={(v) => setStretch((s) => s && fixStretch(s.start, v, duration))} name="end" />
                <span class="st-len">{lengthWords(stretch.end - stretch.start)}</span>
                <button type="button" class="tp-btn" data-play-stretch="" disabled={play0 !== 'ok'} onClick={() => (seek(stretch.start), void playPause(stretch.end))}>
                  Play it
                </button>
                <button type="button" class="linkish st-letgo" onClick={() => (setStretch(null), setStErr(''))}>
                  Let go (Esc)
                </button>
              </div>
              {cues && (
                <p class="st-covers">
                  {(() => {
                    const c = cuesIn(cues, stretch.start, stretch.end);
                    if (!c.length) return 'No script cue in this stretch.';
                    const names = c.slice(0, 3).map((x) => (x.kind === 'line' ? `line ${x.n}${x.who ? ` (${x.who})` : ''}` : x.kind));
                    return <>Covers <Exact text={names.join(', ')} />{c.length > 3 ? ` and ${c.length - 3} more` : ''}.</>;
                  })()}
                </p>
              )}
              <label class="desk-label" for="st-text">
                What about this stretch? <span class="desk-opt">needed for a note, optional otherwise</span>
              </label>
              <textarea id="st-text" class="desk-input" rows={2} maxLength={2000} value={stText} onInput={(e) => (setStText((e.currentTarget as HTMLTextAreaElement).value), setStErr(''))} />
              {stErr && (
                <p class="desk-err" role="alert">
                  {stErr}
                </p>
              )}
              <div class="st-kinds">
                {(['note', 'cut', 'fade_in', 'fade_out'] as StretchKind[]).map((k) => (
                  <button key={k} type="button" class={'desk-btn st-kind f-' + familyOf(k)} data-add-edit={k} disabled={busy} onClick={() => void addStretch(k)}>
                    {k === 'note' ? 'Note' : k === 'cut' ? 'Cut' : k === 'fade_in' ? 'Fade in' : 'Fade out'}
                  </button>
                ))}
              </div>
            </div>
          )}

          <section class="script" aria-labelledby="h-script">
            <h2 class="desk-h" id="h-script">
              Script, in step with the audio
            </h2>
            {!cues ? (
              <p class="desk-quiet" data-no-timeline="">
                This file came without a timeline, so there is no script to follow. Mark stretches on the wave instead.
              </p>
            ) : (
              <ol class="script-list" ref={box} onWheel={manual} onTouchMove={manual} onScroll={onScroll} aria-label="Script cues">
                {cues.map((c) => {
                  const reqs = requestsBy.get(c.i) ?? [];
                  const on = cur?.i === c.i;
                  const open = lineBox?.cue === c.i;
                  return (
                    <li key={c.i} data-cue={c.i} data-cue-id={c.id || undefined} class={'cue k-' + c.kind + (on ? ' on' : '') + (reqs.length ? ' req' : '')}>
                      <button type="button" class="cue-seek" onClick={() => seek(c.start)} aria-label={`Jump to ${c.kind === 'line' ? `line ${c.n}` : c.kind} at ${clock(c.start)}`}>
                        <span class="cue-n">
                          {c.kind === 'line' ? c.n : c.kind} · {clockPad(c.start)}
                        </span>
                        <span class="cue-who" style={c.who ? { color: speakers.get(c.who) } : undefined}>
                          <Exact text={c.who} />
                        </span>
                        <span class="cue-text">
                          <Exact text={c.text} />
                        </span>
                      </button>
                      <span class="cue-side">
                        {on && <span class="cue-playing">{playing ? 'playing' : 'here'}</span>}
                        {canMark && c.kind === 'line' && (
                          <>
                            <button type="button" class="cue-btn" data-line-note={c.i} onClick={() => setLineBox({ cue: c.i, kind: 'line_note' })}>
                              Note
                            </button>
                            <button type="button" class="cue-btn amber" data-rerender={c.i} onClick={() => setLineBox({ cue: c.i, kind: 'rerender' })}>
                              Re-render
                            </button>
                          </>
                        )}
                      </span>
                      {reqs.map((e) => (
                        <p key={e.id} class="cue-req" data-req={e.kind}>
                          {e.kind === 'rerender' ? 'Re-render: ' : 'Your note: '}
                          <Exact text={e.text} />
                        </p>
                      ))}
                      {open && lineBox && <LineBox kind={lineBox.kind} onCancel={() => setLineBox(null)} onAdd={async (text) => {
                        const err = await p.ops.add({ position: f.position, kind: lineBox.kind, cue: c.i, text });
                        if (!err) setLineBox(null);
                        return err;
                      }} />}
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
          <p class="desk-limits">One file per tab: no multitrack and no choosing between takes yet. Cuts and fades are a preview in your browser only; nothing is rendered until the agent makes the next version.</p>
        </div>
      </main>
      <aside class="desk-side" aria-label="Edit list and verdict">
        <h2 class="desk-h">Edit list</h2>
        <EditList edits={p.edits} cues={f.timeline} editable={p.editable} ops={p.ops} onSeek={(x) => (hearLast ? (switchTo('this'), seek(x)) : seek(x))} empty={p.editable ? 'Nothing marked yet. Drag across the wave, or use Note and Re-render on a script line.' : 'No edits on this file.'} />
        {p.prevFile && p.prevFile.kind === 'audio' && (
          <section class="desk-earlier" aria-label={`Asked for on v${p.prevVersion}`}>
            <h3 class="desk-h3">Asked for on v{p.prevVersion}</h3>
            <EditList edits={p.prevFile.edits} cues={p.prevFile.timeline} editable={false} ops={p.ops} old empty="Nothing was asked for on this file." />
          </section>
        )}
        {p.prevLoading && <p class="desk-quiet">Reading v{p.prevVersion}…</p>}
        {p.children}
      </aside>
    </div>
  );
}

/** Labels above the wave in two rows when they would run into each other (the upper row second). */
function labelLanes(items: { x: number; w: number }[]): { of: number[]; two: boolean } {
  const end = [-Infinity, -Infinity];
  const of = items.map((it) => {
    const lane = it.x >= end[0] ? 0 : it.x >= end[1] ? 1 : end[0] <= end[1] ? 0 : 1;
    end[lane] = it.x + it.w;
    return lane;
  });
  return { of, two: of.some((l) => l === 1) };
}

function TimeField({ label, value, onChange, name }: { label: string; value: number; onChange: (v: number) => void; name: string }) {
  const [text, setText] = useState(clock(value, true));
  const [bad, setBad] = useState(false);
  // Shown again only when the time itself changes (a nudge, a drag): never over what he is typing
  // just because the field has mounted.
  const shown = useRef(value);
  useLayoutEffect(() => {
    if (shown.current === value) return;
    shown.current = value;
    setText(clock(value, true));
    setBad(false);
  }, [value]);
  // The input's own value, not state: Enter can come before the last keystroke has rendered.
  const commit = (raw: string) => {
    const v = parseClock(raw);
    if (v === null) {
      setBad(true);
      return;
    }
    onChange(v);
  };
  const id = 'st-' + name;
  return (
    <span class="st-field">
      <label for={id}>{label}</label>
      <button type="button" class="st-nudge" aria-label={`${label}: a tenth earlier`} onClick={() => onChange(value - 0.1)}>
        −
      </button>
      <input
        id={id}
        name={name}
        class={'st-time' + (bad ? ' bad' : '')}
        value={text}
        inputMode="decimal"
        aria-invalid={bad}
        aria-describedby={bad ? id + '-bad' : undefined}
        onInput={(e) => setText((e.currentTarget as HTMLInputElement).value)}
        onBlur={(e) => commit((e.currentTarget as HTMLInputElement).value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit((e.currentTarget as HTMLInputElement).value);
          }
        }}
      />
      <button type="button" class="st-nudge" aria-label={`${label}: a tenth later`} onClick={() => onChange(value + 0.1)}>
        +
      </button>
      {bad && (
        <span class="desk-err" id={id + '-bad'}>
          Type a time like 1:05.3
        </span>
      )}
    </span>
  );
}

function LineBox({ kind, onAdd, onCancel }: { kind: LineKind; onAdd: (text: string) => Promise<string>; onCancel: () => void }) {
  const [text, setText] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => ref.current?.focus(), []);
  const go = async () => {
    if (!text.trim() || busy) return setErr(text.trim() ? '' : kind === 'rerender' ? 'Say how it should be said.' : 'Write the note first.');
    setBusy(true);
    const e = await onAdd(text.trim());
    setBusy(false);
    setErr(e);
  };
  return (
    <div class="cue-box" data-line-box={kind}>
      <label class="desk-label" for="cue-box-text">
        {kind === 'rerender' ? 'How should it be said?' : 'What about this line?'}
      </label>
      <textarea
        id="cue-box-text"
        ref={ref}
        class="desk-input"
        rows={2}
        maxLength={2000}
        value={text}
        onInput={(e) => setText((e.currentTarget as HTMLTextAreaElement).value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void go();
          }
        }}
      />
      {err && (
        <p class="desk-err" role="alert">
          {err}
        </p>
      )}
      <div class="desk-row">
        <button type="button" class={'desk-btn' + (kind === 'rerender' ? ' amber' : '')} data-line-add="" disabled={busy} onClick={() => void go()}>
          {kind === 'rerender' ? 'Ask for a re-render' : 'Add the note'}
        </button>
        <button type="button" class="desk-btn ghost" onClick={onCancel}>
          Cancel
        </button>
        <span class="desk-quiet">Ctrl+Enter adds it</span>
      </div>
    </div>
  );
}

function EditList(p: { edits: AudioEdit[]; cues: Cue[] | null; editable: boolean; ops: EditOps; onSeek?: (t: number) => void; old?: boolean; empty: string }) {
  const list = orderEdits(p.edits, p.cues);
  if (!list.length) return <p class="desk-quiet">{p.empty}</p>;
  return (
    <ol class={'elist' + (p.old ? ' old' : '')}>
      {list.map((e) => (
        <EditRow key={e.id} e={e} cues={p.cues} editable={p.editable} ops={p.ops} onSeek={p.onSeek} />
      ))}
    </ol>
  );
}

function EditRow({ e, cues, editable, ops, onSeek }: { e: AudioEdit; cues: Cue[] | null; editable: boolean; ops: EditOps; onSeek?: (t: number) => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(e.text);
  const [armed, setArmed] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const s = spanOf(e, cues);
  const line = lineOfEdit(e, cues);
  const needsText = e.kind === 'note' || isLineKind(e.kind);
  const body = (
    <>
      <i class={'eswatch f-' + familyOf(e.kind)} aria-hidden="true" />
      <span class="ewords">
        <b>{editWords(e, cues)}</b>
        {e.text && (
          <>
            {': '}
            <Exact text={e.text} />
          </>
        )}
        {line && (
          <span class="eline">
            {' '}
            “<Exact text={line.text.length > 70 ? line.text.slice(0, 69) + '…' : line.text} />”
          </span>
        )}
      </span>
      <span class="etimes">{isLineKind(e.kind) ? clock(s.start, true) : spanWords(s).replace(' to ', '–')}</span>
    </>
  );
  return (
    <li class={'erow f-' + familyOf(e.kind)} data-edit={e.id} data-kind={e.kind}>
      {onSeek ? (
        <button type="button" class="erow-go" onClick={() => onSeek(s.start)} title="Move the playhead here">
          {body}
        </button>
      ) : (
        <div class="erow-go">{body}</div>
      )}
      {editing && (
        <div class="erow-edit">
          <textarea class="desk-input" rows={2} maxLength={2000} value={text} aria-label="Reword this edit" onInput={(x) => setText((x.currentTarget as HTMLTextAreaElement).value)} />
          <div class="desk-row">
            <button
              type="button"
              class="desk-btn sm"
              disabled={busy || (needsText && !text.trim())}
              onClick={async () => {
                setBusy(true);
                const r = await ops.update(e, { text: text.trim() });
                setBusy(false);
                setErr(r);
                if (!r) setEditing(false);
              }}
            >
              Save
            </button>
            <button type="button" class="desk-btn sm ghost" onClick={() => (setEditing(false), setText(e.text), setErr(''))}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {err && (
        <p class="desk-err" role="alert">
          {err}
        </p>
      )}
      {editable && !editing && (
        <div class="desk-row erow-acts">
          <button type="button" class="linkish" onClick={() => (setEditing(true), setText(e.text))}>
            Reword
          </button>
          <button
            type="button"
            class="linkish danger"
            data-remove-edit={e.id}
            disabled={busy}
            onBlur={() => setArmed(false)}
            onClick={async () => {
              if (!armed) return setArmed(true);
              setBusy(true);
              const r = await ops.remove(e);
              setBusy(false);
              setErr(r);
            }}
          >
            {armed ? 'Remove it?' : 'Remove'}
          </button>
        </div>
      )}
    </li>
  );
}
