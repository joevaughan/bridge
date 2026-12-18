// Phase 3.2 for the mock hub (docs/PHASE3.md sections 9.1 and 10.2): an audio review thread of
// one placeholder "episode" of Sparks & Shrapnel, about 90 seconds, synthesised here as WAV
// (22.05 kHz mono 16-bit): a tone burst per spoken line (its own pitch, syllable-like pulses),
// noise for effects, a chord for music, with gaps, so the wave and the timeline visibly agree.
// v1 is answered with an edit list (a cut, a note, a re-render); v2 is pending and differs: line 7
// is gone, line 10 is re-rendered, the sting is shorter. v2's mix has no peaks (the browser works
// them out) and a second file, stings.wav, has no timeline. Not part of the bundle.

const RATE = 22050;

// ---- the script (placeholder lines, two speakers) -------------------------------------------
const LINES = [
  ['Marv', 'Placeholder line one. Marv opens the episode and says where they are.'],
  ['Gimbolt', 'Placeholder line two. Gimbolt answers, unimpressed.'],
  ['Marv', 'Placeholder line three. Marv unrolls a drawing.'],
  ['Gimbolt', 'Placeholder line four. Gimbolt asks what it is meant to be.'],
  ['Marv', 'Placeholder line five. Marv starts a tangent about forges.'],
  ['Marv', 'Placeholder line six. The tangent goes on a little too long.'],
  ['Gimbolt', 'Placeholder line seven. Gimbolt repeats the tangent back (cut in v2).'],
  ['Marv', 'Placeholder line eight. Marv gets back to the point.'],
  ['Gimbolt', 'Placeholder line nine. Gimbolt looks closer at the drawing.'],
  ['Gimbolt', 'Placeholder line ten. It is a very good drawing of a sword, Marv.'],
  ['Marv', 'Placeholder line eleven. Marv is pleased with himself.'],
  ['Gimbolt', 'Placeholder line twelve. Gimbolt points out a problem.'],
  ['Marv', 'Placeholder line thirteen. Marv argues the problem is a feature.'],
  ['Gimbolt', 'Placeholder line fourteen. Gimbolt gives up.'],
  ['Marv', 'Placeholder line fifteen. Marv promises a sequel.'],
  ['Gimbolt', 'Placeholder line sixteen. Gimbolt says goodbye to the listeners.'],
];

/** The cues of one version: `v` 1 or 2. Times in seconds, in order. */
function cuesFor(v) {
  const cues = [];
  let t = 0;
  const sting = v === 1 ? 4.0 : 2.6;
  cues.push({ id: 'sfx-theme', start: 0, end: sting, kind: 'sfx', text: 'THEME STING (placeholder): a burst of noise, brass and gears.' });
  t = sting + 0.6;
  LINES.forEach(([who, text], k) => {
    const n = k + 1;
    if (v === 2 && n === 7) return;
    let len = 3.2 + ((n * 7) % 5) * 0.5;
    if (v === 2 && n === 10) len += 0.9; // re-rendered, slower
    cues.push({ id: `l${String(n).padStart(2, '0')}`, start: r1(t), end: r1(t + len), kind: 'line', who, text, _freq: 150 + n * 23 + (v === 2 && n === 10 ? -20 : 0), _seed: n });
    t += len + 0.7;
    if (n === 8) {
      cues.push({ id: 'sfx-door', start: r1(t), end: r1(t + 1.4), kind: 'sfx', text: 'A DOOR (placeholder): a short thud of noise.' });
      t += 2.0;
    }
  });
  cues.push({ id: 'mus-outro', start: r1(t), end: r1(t + 6), kind: 'music', text: 'OUTRO MUSIC (placeholder): a held chord that fades.' });
  return { cues, duration: r1(t + 6.5) };
}
const r1 = (x) => Math.round(x * 10) / 10;

// ---- synthesis ------------------------------------------------------------------------------
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
}

function render(cues, duration) {
  const out = new Float32Array(Math.ceil(duration * RATE));
  const add = (start, len, fn) => {
    const s0 = Math.floor(start * RATE);
    const n = Math.floor(len * RATE);
    for (let i = 0; i < n && s0 + i < out.length; i++) out[s0 + i] += fn(i / RATE, len);
  };
  const edge = (x, len) => Math.min(1, x / 0.03, (len - x) / 0.05);
  for (const c of cues) {
    const len = c.end - c.start;
    if (c.kind === 'line') {
      const f = c._freq;
      const syl = 3.5 + (c._seed % 4) * 0.4;
      add(c.start, len, (x) => {
        const pulse = Math.pow(Math.abs(Math.sin(Math.PI * syl * x)), 0.6);
        const wob = 0.75 + 0.25 * Math.sin(2 * Math.PI * 0.7 * x + c._seed);
        return 0.42 * edge(x, len) * pulse * wob * (Math.sin(2 * Math.PI * f * x) + 0.35 * Math.sin(4 * Math.PI * f * x));
      });
    } else if (c.kind === 'sfx') {
      const r = rng(c.id.length * 97 + Math.round(len * 10));
      add(c.start, len, (x) => 0.55 * edge(x, len) * Math.exp(-x * (c.id === 'sfx-door' ? 4 : 0.6)) * r());
    } else {
      add(c.start, len, (x) => {
        const fade = Math.min(1, x / 0.4) * Math.max(0, 1 - x / len);
        return 0.25 * fade * (Math.sin(2 * Math.PI * 220 * x) + Math.sin(2 * Math.PI * 277.2 * x) + Math.sin(2 * Math.PI * 329.6 * x));
      });
    }
  }
  return out;
}

function stingsAudio() {
  const d = 10;
  const out = new Float32Array(d * RATE);
  const r = rng(7);
  for (const [at, len] of [[0.5, 1.2], [3.5, 2.0], [7.0, 1.6]]) {
    const s0 = Math.floor(at * RATE);
    for (let i = 0; i < len * RATE; i++) {
      const x = i / RATE;
      out[s0 + i] += 0.6 * Math.exp(-x * 2.2) * r();
    }
  }
  return { samples: out, duration: d };
}

function wav(samples) {
  const buf = Buffer.alloc(44 + samples.length * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples.length * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(RATE, 24);
  buf.writeUInt32LE(RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), 44 + i * 2);
  return buf;
}

/** As the tool server computes them for 16-bit PCM WAV (9.1). */
function peaksOf(samples, n = 2000) {
  const min = [];
  const max = [];
  for (let b = 0; b < n; b++) {
    const s = Math.floor((b * samples.length) / n);
    const e = Math.max(s + 1, Math.floor(((b + 1) * samples.length) / n));
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = s; i < e; i++) {
      if (samples[i] < lo) lo = samples[i];
      if (samples[i] > hi) hi = samples[i];
    }
    min.push(Math.max(-127, Math.round(lo * 127)));
    max.push(Math.min(127, Math.round(hi * 127)));
  }
  return { v: 1, n, min, max };
}

const pub = (cues) => cues.map(({ _freq, _seed, ...c }) => c);

function scriptMd(v) {
  const { cues } = cuesFor(v);
  const out = ['# Sparks & Shrapnel, S01E01 (placeholder script)', '', '_Placeholder text, written to test the audio review desk. Not the show._', ''];
  for (const c of cues) out.push(c.kind === 'line' ? `**${c.who}:** ${c.text}` : `[${c.kind.toUpperCase()}] ${c.text}`, '');
  return out.join('\n');
}

// Built once: the bytes are the same for every world.
let built = null;
function build() {
  if (built) return built;
  const v1 = cuesFor(1);
  const v2 = cuesFor(2);
  const s1 = render(v1.cues, v1.duration);
  const s2 = render(v2.cues, v2.duration);
  const st = stingsAudio();
  built = {
    v1: { cues: v1.cues, duration: v1.duration, bytes: wav(s1), peaks: peaksOf(s1) },
    v2: { cues: v2.cues, duration: v2.duration, bytes: wav(s2), peaks: peaksOf(s2) },
    stings: { duration: st.duration, bytes: wav(st.samples), peaks: peaksOf(st.samples) },
  };
  return built;
}

const MIN = 60_000;
let eseq = 0;
const edit = (position, kind, start, end, text, at, cue = null, cue_id = null) => ({ id: 'e' + ++eseq, position, kind, start, end, cue, cue_id, text, created_at: at, updated_at: at, by: 'joe' });

/** The audio thread of one world. `sid` is the producer session's id. */
export function audioReviewsFor(now, sid) {
  const b = build();
  const ago = (m) => new Date(now - m * MIN).toISOString();
  const base = { thread: 'rv-5a5a0001-0001', host: 'fyre', session_id: sid, label: 'sparks-and-shrapnel/producer', cwd: 'E:\\src\\veoj\\Lattice-Studio', agent: null, title: 'S01E01: The Drawing of a Sword (mix)', reason: '', dismissed: false, comments: [] };
  const mixPath = 'shows/sparks_and_shrapnel/S01E01/master.wav';
  const scriptPath = 'shows/sparks_and_shrapnel/S01E01/script.md';
  const line10 = b.v1.cues.findIndex((c) => c.id === 'l10');
  const l5 = b.v1.cues.find((c) => c.id === 'l05');
  const l6 = b.v1.cues.find((c) => c.id === 'l06');
  const c10 = b.v1.cues[line10];
  const r1 = {
    ...base, id: 'rv-5a5a0001-0001', version: 1, state: 'answered', verdict: 'changes', waiting: false, note: 'Good bones. Trim the sting, lose the repeated tangent, and give line 10 more weight.',
    ask: 'First full mix of S01E01. Does the pacing hold, and do the voices sit right?', created_at: ago(30 * 60), answered_at: ago(29 * 60),
    files: [
      { position: 0, kind: 'audio', path: mixPath, label: 'Mix', format: 'wav', sha256: 'a'.repeat(64), bytes: b.v1.bytes.length, duration: b.v1.duration, peaks: b.v1.peaks, timeline: pub(b.v1.cues), has_audio: true, _bytes: b.v1.bytes,
        edits: [
          edit(0, 'cut', 1.0, 3.5, 'Trim the sting, it runs long', ago(29 * 60 + 8)),
          edit(0, 'note', l5.start, l6.end, 'The tangent repeats itself', ago(29 * 60 + 6)),
          edit(0, 'rerender', c10.start, c10.end, 'more weary. He has seen this sword before.', ago(29 * 60 + 4), line10, 'l10'),
        ] },
      { position: 1, kind: 'text', path: scriptPath, label: 'Script', sha256: 'b'.repeat(64), bytes: scriptMd(1).length, eol: 'lf', text: scriptMd(1), edited_text: null },
    ],
  };
  const r2 = {
    ...base, id: 'rv-5a5a0001-0002', version: 2, state: 'pending', verdict: null, waiting: true, note: '', answered_at: null, created_at: ago(6),
    ask: 'v2: the sting is trimmed, the repeated tangent (line 7) is gone, and line 10 is re-rendered more weary. Does it land now?',
    files: [
      // No peaks and no duration: the browser works them out and saves them.
      { position: 0, kind: 'audio', path: mixPath, label: 'Mix', format: 'wav', sha256: 'c'.repeat(64), bytes: b.v2.bytes.length, duration: null, peaks: null, timeline: pub(b.v2.cues), has_audio: true, _bytes: b.v2.bytes, _duration: b.v2.duration, edits: [] },
      { position: 1, kind: 'text', path: scriptPath, label: 'Script', sha256: 'd'.repeat(64), bytes: scriptMd(2).length, eol: 'lf', text: scriptMd(2), edited_text: null },
      // No timeline: no script pane.
      { position: 2, kind: 'audio', path: 'shows/sparks_and_shrapnel/S01E01/stings.wav', label: 'Stings', format: 'wav', sha256: 'e'.repeat(64), bytes: b.stings.bytes.length, duration: b.stings.duration, peaks: b.stings.peaks, timeline: null, has_audio: true, _bytes: b.stings.bytes, edits: [] },
    ],
  };
  return [r1, r2];
}

// ---- the person's side of 10.2 ----------------------------------------------------------------
const DEFAULT = { edit: 'ok', audio: 'ok' };
export const audioDev = { ...DEFAULT };
export function resetAudioDev() {
  Object.assign(audioDev, DEFAULT);
}

const MIME = { wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', mp3: 'audio/mpeg', flac: 'audio/flac', m4a: 'audio/mp4' };

/** The public shape of an audio file in a whole review. */
export function audioFileOut(f) {
  return { position: f.position, kind: 'audio', path: f.path, label: f.label, format: f.format, sha256: f.sha256, bytes: f.bytes, duration: f.duration, peaks: f.peaks, timeline: f.timeline, has_audio: f.has_audio, edits: f.edits.map(({ by, updated_at, ...e }) => ({ ...e, updated_at, by })), edited: f.edits.length > 0 };
}

/** GET …/files/<n>/audio with Range. Writes the response; returns true when it handled the path. */
export function serveAudio(list, p, req, res) {
  const m = /^\/api\/reviews\/([^/]+)\/files\/(\d+)\/audio$/.exec(p);
  if (!m || (req.method !== 'GET' && req.method !== 'HEAD')) return false;
  const r = list.find((x) => x.id === decodeURIComponent(m[1]));
  const f = r?.files.find((x) => x.position === Number(m[2]));
  const nf = (code, err) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: err }));
    return true;
  };
  if (!f || f.kind !== 'audio') return nf(404, 'not_found');
  if (!f.has_audio || audioDev.audio === '404') return nf(404, 'pruned');
  const bytes = audioDev.audio === 'bad' ? Buffer.from('RIFF....WAVEnot really audio at all, to see a file the browser cannot play'.repeat(64)) : f._bytes;
  const total = bytes.length;
  const head = { 'Content-Type': MIME[f.format] || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `inline; filename="audio.${f.format}"`, 'Cache-Control': 'private, max-age=3600' };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range && (range[1] || range[2])) {
    let a = range[1] ? Number(range[1]) : total - Number(range[2]);
    let z = range[1] && range[2] ? Number(range[2]) : total - 1;
    a = Math.max(0, a);
    z = Math.min(total - 1, z);
    if (a > z || a >= total) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return true;
    }
    res.writeHead(206, { ...head, 'Content-Range': `bytes ${a}-${z}/${total}`, 'Content-Length': z - a + 1 });
    res.end(req.method === 'HEAD' ? undefined : bytes.subarray(a, z + 1));
    return true;
  }
  res.writeHead(200, { ...head, 'Content-Length': total });
  res.end(req.method === 'HEAD' ? undefined : bytes);
  return true;
}

const STRETCH = ['note', 'cut', 'fade_in', 'fade_out'];
const LINE = ['line_note', 'rerender'];
const fin = (x) => typeof x === 'number' && Number.isFinite(x);

function checkPeaks(v) {
  return v && v.v === 1 && Array.isArray(v.min) && Array.isArray(v.max) && v.min.length === 2000 && v.max.length === 2000 && (v.n === undefined || v.n === 2000) && [...v.min, ...v.max].every((x) => Number.isInteger(x) && x >= -127 && x <= 127);
}

/**
 * The JSON endpoints of 10.2 under one review: `rest` is the path after /api/reviews/<id>.
 * Returns [status, body] or null when the path is not one of them.
 */
export function audioApi(r, method, rest, body, need, log) {
  const mm = /^\/files\/(\d+)\/media$/.exec(rest);
  if (mm && method === 'PUT') {
    if (!need('review')) return log(403), [403, { error: 'missing X-Bridge-Action' }];
    const f = r.files.find((x) => x.position === Number(mm[1]));
    if (!f || f.kind !== 'audio') return log(404), [404, { error: 'no_such_file' }];
    if (body?.peaks !== undefined && !checkPeaks(body.peaks)) return log(400), [400, { error: 'bad_peaks' }];
    if (body?.duration !== undefined && !(fin(body.duration) && body.duration > 0 && body.duration <= 6 * 3600)) return log(400), [400, { error: 'bad_duration' }];
    const stored = [];
    if (body?.peaks && !f.peaks) (f.peaks = { v: 1, n: 2000, min: body.peaks.min, max: body.peaks.max }), stored.push('peaks');
    if (body?.duration && !f.duration) (f.duration = body.duration), stored.push('duration');
    log(200);
    return [200, { ok: true, stored }];
  }
  if (rest === '/edits' && method === 'POST') {
    if (!need('review')) return log(403), [403, { error: 'missing X-Bridge-Action' }];
    if (audioDev.edit === 'fail') return log(500), [500, { error: 'internal' }];
    if (r.state !== 'pending') return log(409), [409, { error: 'not_pending', state: r.state }];
    const f = r.files.find((x) => x.position === body?.position);
    if (!f || f.kind !== 'audio') return log(400), [400, { error: 'no_such_file' }];
    if (r.files.reduce((n, x) => n + (x.edits?.length || 0), 0) >= 200) return log(400), [400, { error: 'too_many' }];
    const text = typeof body.text === 'string' ? body.text : '';
    if (text.length > 2000) return log(400), [400, { error: 'bad_text' }];
    const dur = f.duration ?? f._duration;
    const now = new Date().toISOString();
    let e;
    if (STRETCH.includes(body.kind)) {
      if (!fin(body.start) || !fin(body.end) || body.start < 0 || body.end <= body.start || (dur && body.end > dur + 1)) return log(400), [400, { error: 'bad_range' }];
      if (body.kind === 'note' && !text.trim()) return log(400), [400, { error: 'bad_text' }];
      e = edit(f.position, body.kind, body.start, body.end, text, now);
    } else if (LINE.includes(body.kind)) {
      const c = Number.isInteger(body.cue) && f.timeline ? f.timeline[body.cue] : null;
      if (!c || c.kind !== 'line') return log(400), [400, { error: 'bad_cue' }];
      if (!text.trim()) return log(400), [400, { error: 'bad_text' }];
      e = edit(f.position, body.kind, c.start, c.end, text, now, body.cue, c.id || null);
    } else return log(400), [400, { error: 'bad_kind' }];
    f.edits.push(e);
    log(201);
    return [201, e];
  }
  const em = /^\/edits\/([^/]+)$/.exec(rest);
  if (em && (method === 'PUT' || method === 'DELETE')) {
    if (!need('review')) return log(403), [403, { error: 'missing X-Bridge-Action' }];
    if (audioDev.edit === 'fail') return log(500), [500, { error: 'internal' }];
    if (r.state !== 'pending') return log(409), [409, { error: 'not_pending', state: r.state }];
    const f = r.files.find((x) => x.edits?.some((y) => y.id === decodeURIComponent(em[1])));
    if (!f) return log(404), [404, { error: 'not_found' }];
    const i = f.edits.findIndex((y) => y.id === decodeURIComponent(em[1]));
    if (method === 'DELETE') {
      f.edits.splice(i, 1);
      log(200);
      return [200, { ok: true }];
    }
    const e = { ...f.edits[i] };
    if (body?.text !== undefined) {
      if (typeof body.text !== 'string' || body.text.length > 2000 || ((e.kind === 'note' || LINE.includes(e.kind)) && !body.text.trim())) return log(400), [400, { error: 'bad_text' }];
      e.text = body.text;
    }
    if (body?.kind !== undefined) {
      const fam = (k) => (STRETCH.includes(k) ? 's' : LINE.includes(k) ? 'l' : '');
      if (fam(body.kind) !== fam(e.kind)) return log(400), [400, { error: 'bad_kind' }];
      e.kind = body.kind;
    }
    if (body?.start !== undefined || body?.end !== undefined) {
      if (LINE.includes(e.kind)) return log(400), [400, { error: 'bad_range' }];
      const s = body.start ?? e.start;
      const z = body.end ?? e.end;
      const dur = f.duration ?? f._duration;
      if (!fin(s) || !fin(z) || s < 0 || z <= s || (dur && z > dur + 1)) return log(400), [400, { error: 'bad_range' }];
      e.start = s;
      e.end = z;
    }
    e.updated_at = new Date().toISOString();
    f.edits[i] = e;
    log(200);
    return [200, e];
  }
  return null;
}
