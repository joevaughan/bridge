// Phase 3.2: audio review (docs/PHASE3.md sections 9.1, 10.2 and 11). Pure: the hub's audio
// shapes, peaks, the clock, the preview engine (where to jump, what gain), cue lookup and the
// mapping between versions, and the words. No DOM, no audio.

export type CueKind = 'line' | 'sfx' | 'music' | 'other';

export interface Cue {
  /** Its index in the file's timeline as the hub sent it: what a line edit's `cue` names. */
  i: number;
  id: string;
  start: number;
  end: number;
  kind: CueKind;
  who: string;
  text: string;
  /** 1-based number among the spoken lines; 0 for effects and music. */
  n: number;
}

export interface Peaks {
  n: number;
  min: number[];
  max: number[];
}

export type StretchKind = 'note' | 'cut' | 'fade_in' | 'fade_out';
export type LineKind = 'line_note' | 'rerender';
export type EditKind = StretchKind | LineKind;

export interface AudioEdit {
  id: string;
  position: number;
  kind: EditKind;
  start: number;
  end: number;
  /** The timeline index of the line, for line kinds. */
  cue: number | null;
  cueId: string;
  text: string;
  at: string;
}

export const STRETCH_KINDS: StretchKind[] = ['note', 'cut', 'fade_in', 'fade_out'];
export const isLineKind = (k: EditKind): k is LineKind => k === 'line_note' || k === 'rerender';
export const AUDIO_EXT = ['wav', 'ogg', 'oga', 'opus', 'mp3', 'flac', 'm4a'];

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

// ---- the hub's shapes ------------------------------------------------------------------------

/** `{"v":1,"n":2000,"min":[…],"max":[…]}` (section 9.1), else null. */
export function parsePeaks(v: unknown): Peaks | null {
  if (!isObj(v) || !Array.isArray(v.min) || !Array.isArray(v.max)) return null;
  const n = v.min.length;
  if (n === 0 || v.max.length !== n || (fin(v.n) && v.n !== n)) return null;
  const c = (x: unknown) => (fin(x) ? Math.max(-127, Math.min(127, Math.round(x))) : 0);
  return { n, min: v.min.map(c), max: v.max.map(c) };
}

const KINDS: CueKind[] = ['line', 'sfx', 'music', 'other'];

/** The timeline of 9.1, else null when there is none. Cues that cannot be read are left out. */
export function parseTimeline(v: unknown): Cue[] | null {
  if (!Array.isArray(v)) return null;
  const out: Cue[] = [];
  v.forEach((c, i) => {
    if (!isObj(c) || !fin(c.start) || !fin(c.end) || c.end <= c.start || c.start < 0) return;
    const kind = KINDS.includes(c.kind as CueKind) ? (c.kind as CueKind) : 'other';
    out.push({ i, id: str(c.id), start: c.start, end: c.end, kind, who: str(c.who), text: str(c.text), n: 0 });
  });
  out.sort((a, b) => a.start - b.start || a.i - b.i);
  let n = 0;
  for (const c of out) if (c.kind === 'line') c.n = ++n;
  return out;
}

const EDIT_KINDS: EditKind[] = ['note', 'cut', 'fade_in', 'fade_out', 'line_note', 'rerender'];

/** One edit, bare or as `{"edit":{…}}`. `cue` is the timeline index; `cue_id` (or a string `cue`) its id. */
export function parseEdit(v: unknown, position = 0): AudioEdit | null {
  const o = isObj(v) && isObj(v.edit) ? v.edit : v;
  if (!isObj(o)) return null;
  const id = typeof o.id === 'string' && o.id ? o.id : fin(o.id) ? String(o.id) : '';
  const kind = EDIT_KINDS.includes(o.kind as EditKind) ? (o.kind as EditKind) : null;
  if (!id || !kind) return null;
  const cue = Number.isInteger(o.cue) ? (o.cue as number) : Number.isInteger(o.cue_index) ? (o.cue_index as number) : null;
  const cueId = str(o.cue_id) || (typeof o.cue === 'string' ? o.cue : '');
  const start = fin(o.start) ? o.start : 0;
  const end = fin(o.end) ? o.end : start;
  if (!isLineKind(kind) && !(end > start)) return null;
  return { id, position: Number.isInteger(o.position) ? (o.position as number) : position, kind, start, end, cue, cueId, text: str(o.text), at: str(o.created_at) || str(o.at) };
}

export function parseEdits(v: unknown, position = 0): AudioEdit[] {
  const l = Array.isArray(v) ? v : isObj(v) && Array.isArray(v.edits) ? v.edits : [];
  return l.map((x) => parseEdit(x, position)).filter((x): x is AudioEdit => x !== null);
}

/** The media type the browser is told to expect for a format. */
export function mimeOf(format: string): string {
  switch (format.toLowerCase()) {
    case 'wav':
      return 'audio/wav';
    case 'ogg':
    case 'oga':
      return 'audio/ogg';
    case 'opus':
      return 'audio/ogg; codecs=opus';
    case 'mp3':
      return 'audio/mpeg';
    case 'flac':
      return 'audio/flac';
    case 'm4a':
      return 'audio/mp4';
    default:
      return '';
  }
}

export function formatOfPath(path: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(path);
  const x = m ? m[1].toLowerCase() : '';
  return AUDIO_EXT.includes(x) ? x : '';
}

// ---- the clock ----------------------------------------------------------------------------------

/** "5:55" (axis, cards), or "5:55.3" with tenths (edit times). Hours when needed. */
export function clock(t: number, tenths = false): string {
  if (!Number.isFinite(t) || t < 0) t = 0;
  const whole = tenths ? Math.round(t * 10) / 10 : Math.floor(t + 1e-6);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const ss = tenths ? s.toFixed(1).padStart(4, '0') : String(Math.floor(s)).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** "05:55" for the transport. */
export function clockPad(t: number): string {
  const c = clock(t);
  return c.split(':').length === 2 && c.length < 5 ? '0' + c : c;
}

/** "1:05.3", "65.3", "1:02:03" → seconds; null when it is not a time. */
export function parseClock(s: string): number | null {
  const t = s.trim();
  if (!/^\d+(?::\d{1,2}){0,2}(?:\.\d+)?$/.test(t)) return null;
  const parts = t.split(':');
  let v = 0;
  for (const p of parts) v = v * 60 + Number(p);
  return Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null;
}

/** "4.1 s" */
export const lengthWords = (s: number) => `${(Math.round(s * 10) / 10).toFixed(1)} s`;

// ---- peaks and the wave -------------------------------------------------------------------------

/** 2,000 buckets (or n) of the lowest and highest sample across all channels, scaled to -127..127. */
export function peaksFromSamples(channels: ArrayLike<number>[], n = 2000): Peaks {
  const len = channels.length ? channels[0].length : 0;
  const min = new Array<number>(n).fill(0);
  const max = new Array<number>(n).fill(0);
  if (!len) return { n, min, max };
  for (let b = 0; b < n; b++) {
    const s = Math.floor((b * len) / n);
    const e = Math.max(s + 1, Math.floor(((b + 1) * len) / n));
    let lo = 0;
    let hi = 0;
    let any = false;
    for (const ch of channels) {
      for (let i = s; i < e && i < len; i++) {
        const x = ch[i];
        if (!any) {
          lo = hi = x;
          any = true;
        } else if (x < lo) lo = x;
        else if (x > hi) hi = x;
      }
    }
    const sc = (x: number) => Math.max(-127, Math.min(127, Math.round(x * 127)));
    min[b] = sc(lo);
    max[b] = sc(hi);
  }
  return { n, min, max };
}

/** The bars to draw: `count` heights 0..1, each the loudest bucket under it. */
export function barsOf(p: Peaks, count: number): number[] {
  const out = new Array<number>(Math.max(0, count)).fill(0);
  for (let k = 0; k < count; k++) {
    const s = Math.floor((k * p.n) / count);
    const e = Math.max(s + 1, Math.floor(((k + 1) * p.n) / count));
    let a = 0;
    for (let i = s; i < e && i < p.n; i++) a = Math.max(a, Math.abs(p.min[i]), Math.abs(p.max[i]));
    out[k] = a / 127;
  }
  return out;
}

export function xToTime(x: number, width: number, duration: number): number {
  if (!(width > 0) || !(duration > 0)) return 0;
  return Math.max(0, Math.min(duration, (x / width) * duration));
}

export const tenth = (t: number) => Math.round(t * 10) / 10;

export const MIN_DRAG = 0.15;

/** A press from t0 to t1: a click (seek) when shorter than 0.15 s, else a stretch in tenths. */
export function dragResult(t0: number, t1: number, duration: number): { click: number } | { start: number; end: number } {
  if (Math.abs(t1 - t0) < MIN_DRAG) return { click: t1 };
  const a = Math.max(0, tenth(Math.min(t0, t1)));
  let b = tenth(Math.max(t0, t1));
  if (duration > 0) b = Math.min(b, duration);
  if (b <= a) b = a + 0.1;
  return { start: a, end: b };
}

/** A stretch with its times nudged or typed: kept inside the file and at least a tenth long. */
export function fixStretch(start: number, end: number, duration: number): { start: number; end: number } {
  const top = duration > 0 ? duration : Infinity;
  let a = Math.max(0, Math.min(tenth(start), top));
  let b = Math.max(0, Math.min(tenth(end), top));
  if (b < a) [a, b] = [b, a];
  if (b - a < 0.1) {
    if (a + 0.1 <= top) b = tenth(a + 0.1);
    else a = tenth(b - 0.1);
  }
  return { start: a, end: b };
}

// ---- cues ---------------------------------------------------------------------------------------

/**
 * Where to scroll the script list so the line being heard sits in its middle: the list's new
 * scrollTop, or null when it is already there (within 4px). `rowTop` is the row's top measured
 * from the list's own top edge as it is on screen now (the difference of two
 * getBoundingClientRect tops), so it does not matter which ancestor is positioned.
 */
export function followTop(scrollTop: number, rowTop: number, rowHeight: number, listHeight: number): number | null {
  const top = Math.max(0, scrollTop + rowTop - listHeight / 2 + rowHeight / 2);
  return Math.abs(scrollTop - top) < 4 ? null : top;
}

/** The cue being heard at t (the last one that has started and not ended), else null. */
export function cueAt(cues: Cue[], t: number): Cue | null {
  let lo = 0;
  let hi = cues.length - 1;
  let k = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (cues[m].start <= t) {
      k = m;
      lo = m + 1;
    } else hi = m - 1;
  }
  for (let j = k; j >= 0 && j >= k - 3; j--) if (t < cues[j].end && cues[j].start <= t) return cues[j];
  return null;
}

/** The cues that overlap a stretch. */
export function cuesIn(cues: Cue[], start: number, end: number): Cue[] {
  return cues.filter((c) => c.start < end && c.end > start);
}

/**
 * Where to carry on in the other version (11.3): the same cue, by id, when both files have
 * timelines and a cue with an id is being heard, at the same distance into it; else the same time.
 */
export function sameCueTime(from: Cue[] | null, to: Cue[] | null, t: number, toDuration = Infinity): { t: number; how: 'cue' | 'time' } {
  const clamp = (x: number) => Math.max(0, Math.min(x, toDuration > 0 ? toDuration : Infinity));
  if (from && to) {
    const c = cueAt(from, t);
    if (c?.id) {
      const d = to.find((x) => x.id === c.id);
      if (d) return { t: clamp(d.start + Math.min(t - c.start, d.end - d.start)), how: 'cue' };
    }
  }
  return { t: clamp(t), how: 'time' };
}

// ---- the preview (11.2) -----------------------------------------------------------------------------

export interface Span {
  start: number;
  end: number;
}

export interface Plan {
  cuts: Span[];
  fades: { kind: 'fade_in' | 'fade_out'; start: number; end: number }[];
}

/** Overlapping (or touching) cuts joined, in order. */
export function joinCuts(spans: Span[]): Span[] {
  const s = spans.filter((x) => x.end > x.start).sort((a, b) => a.start - b.start);
  const out: Span[] = [];
  for (const x of s) {
    const last = out[out.length - 1];
    if (last && x.start <= last.end + 1e-6) last.end = Math.max(last.end, x.end);
    else out.push({ start: x.start, end: x.end });
  }
  return out;
}

export function planOf(edits: Pick<AudioEdit, 'kind' | 'start' | 'end'>[]): Plan {
  return {
    cuts: joinCuts(edits.filter((e) => e.kind === 'cut')),
    fades: edits.filter((e): e is typeof e & { kind: 'fade_in' | 'fade_out' } => (e.kind === 'fade_in' || e.kind === 'fade_out') && e.end > e.start).map((e) => ({ kind: e.kind, start: e.start, end: e.end })),
  };
}

export const hasPreview = (p: Plan) => p.cuts.length > 0 || p.fades.length > 0;

/**
 * The gain at t: a fade in ramps 0 → 1 across its stretch, a fade out 1 → 0. Outside a fade's
 * stretch it changes nothing. Several fades multiply.
 */
export function gainAt(p: Plan, t: number): number {
  let g = 1;
  for (const f of p.fades) {
    if (t < f.start || t > f.end) continue;
    const x = (t - f.start) / (f.end - f.start);
    g *= f.kind === 'fade_in' ? x : 1 - x;
  }
  return Math.max(0, Math.min(1, g));
}

/** How far ahead of a cut's start the jump is taken: one frame or so, so it lands within ~50 ms. */
export const LOOKAHEAD = 0.02;

export interface PreviewStep {
  /** Set the player here (the end of the cut the playhead is in or about to enter). */
  jump: number | null;
  /** The cut runs to the end of the file: stop there. */
  stop: boolean;
  gain: number;
}

/** One frame of the preview. With it off, nothing is changed: no jump, full gain. */
export function previewStep(p: Plan, t: number, on: boolean, duration = Infinity): PreviewStep {
  if (!on) return { jump: null, stop: false, gain: 1 };
  for (const c of p.cuts) {
    if (t >= c.start - LOOKAHEAD && t < c.end) {
      if (c.end >= duration - 0.05) return { jump: duration, stop: true, gain: gainAt(p, duration) };
      return { jump: c.end, stop: false, gain: gainAt(p, c.end) };
    }
  }
  return { jump: null, stop: false, gain: gainAt(p, t) };
}

// ---- the edit list ----------------------------------------------------------------------------------

/** The stretch an edit covers: its own times, else (a line edit the hub has not timed) its cue's. */
export function spanOf(e: AudioEdit, cues: Cue[] | null): Span {
  if (isLineKind(e.kind) && !(e.end > e.start) && cues && e.cue !== null) {
    const c = cues.find((x) => x.i === e.cue);
    if (c) return { start: c.start, end: c.end };
  }
  return { start: e.start, end: e.end };
}

export function orderEdits(l: AudioEdit[], cues: Cue[] | null = null): AudioEdit[] {
  return [...l].sort((a, b) => spanOf(a, cues).start - spanOf(b, cues).start || spanOf(a, cues).end - spanOf(b, cues).end);
}

export type Family = 'cut' | 'note' | 'fade';
export const familyOf = (k: EditKind): Family => (k === 'cut' ? 'cut' : k === 'fade_in' || k === 'fade_out' ? 'fade' : 'note');

export function lineOfEdit(e: AudioEdit, cues: Cue[] | null): Cue | null {
  if (!cues || !isLineKind(e.kind)) return null;
  return (e.cue !== null ? cues.find((c) => c.i === e.cue) : null) ?? (e.cueId ? cues.find((c) => c.id === e.cueId) ?? null : null);
}

/** "Cut", "Note", "Fade out", "Re-render line 14", "Note on line 3". */
export function editWords(e: AudioEdit, cues: Cue[] | null): string {
  const c = lineOfEdit(e, cues);
  switch (e.kind) {
    case 'cut':
      return 'Cut';
    case 'note':
      return 'Note';
    case 'fade_in':
      return 'Fade in';
    case 'fade_out':
      return 'Fade out';
    case 'rerender':
      return c ? `Re-render line ${c.n}` : 'Re-render a line';
    case 'line_note':
      return c ? `Note on line ${c.n}` : 'Note on a line';
  }
}

/** The short label above the wave: "cut 0:30", "note", "re-render line 14", "fade out". */
export function regionLabel(e: AudioEdit, cues: Cue[] | null): string {
  const c = lineOfEdit(e, cues);
  switch (e.kind) {
    case 'cut':
      return `cut ${clock(e.end - e.start, e.end - e.start < 10)}`;
    case 'note':
      return 'note';
    case 'fade_in':
      return 'fade in';
    case 'fade_out':
      return 'fade out';
    case 'rerender':
      return c ? `re-render line ${c.n}` : 're-render';
    case 'line_note':
      return c ? `note on line ${c.n}` : 'note';
  }
}

/** "0:21.0 to 0:25.1" */
export function spanWords(s: Span): string {
  return `${clock(s.start, true)} to ${clock(s.end, true)}`;
}

/** What a POST of a new stretch edit needs that it lacks, else ''. */
export function stretchProblem(kind: StretchKind, s: Span, text: string, duration: number | null): string {
  if (!(s.end > s.start) || s.start < 0) return 'The stretch must end after it starts.';
  if (duration && s.end > duration + 1) return 'The stretch runs past the end of the file.';
  if (kind === 'note' && !text.trim()) return 'Write the note first, in the box above.';
  if (text.length > 2000) return 'At most 2,000 characters.';
  return '';
}

// ---- what a review holds (11.4) ------------------------------------------------------------------------

/** "1 audio file · 9:14", "2 audio files", "3 files, 1 of them audio", "2 files". */
export function holdsWords(files: { kind: 'text' | 'audio'; duration: number | null }[]): string {
  const n = files.length;
  const audio = files.filter((f) => f.kind === 'audio');
  if (!audio.length) return `${n} file${n === 1 ? '' : 's'}`;
  if (audio.length === n) {
    if (n === 1) return '1 audio file' + (audio[0].duration ? ` · ${clock(audio[0].duration)}` : '');
    return `${n} audio files`;
  }
  return `${n} files, ${audio.length} of them audio`;
}

/** The same from a session's counts (no durations there). */
export function holdsCount(files: number, audio: number): string {
  return holdsWords(Array.from({ length: Math.max(files, audio) }, (_, k) => ({ kind: k < audio ? ('audio' as const) : ('text' as const), duration: null })));
}

/** Per-speaker colours, by order of first appearance. */
export const SPEAKER_COLOURS = ['#7DD3FC', '#C4B5FD', '#86EFAC', '#FDBA74', '#F9A8D4', '#FDE68A'];

export function speakerColours(cues: Cue[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const c of cues) if (c.who && !m.has(c.who)) m.set(c.who, SPEAKER_COLOURS[m.size % SPEAKER_COLOURS.length]);
  return m;
}
