import { describe, expect, it } from 'vitest';
import {
  barsOf,
  clock,
  clockPad,
  cueAt,
  cuesIn,
  dragResult,
  editWords,
  fixStretch,
  followTop,
  gainAt,
  holdsCount,
  holdsWords,
  joinCuts,
  mimeOf,
  orderEdits,
  parseClock,
  parseEdit,
  parseEdits,
  parsePeaks,
  parseTimeline,
  peaksFromSamples,
  planOf,
  previewStep,
  regionLabel,
  sameCueTime,
  spanOf,
  stretchProblem,
  xToTime,
  type AudioEdit,
} from './audio';
import { marksCountingWords, parseReview, parseReviewItem, parseSessionReview } from './review';

const cue = (o: Record<string, unknown>) => o;
const TL = [
  cue({ id: 'sfx', start: 0, end: 4, kind: 'sfx', text: 'STING' }),
  cue({ id: 'l01', start: 4.6, end: 8, kind: 'line', who: 'Marv', text: 'One' }),
  cue({ id: 'l02', start: 8.7, end: 12, kind: 'line', who: 'Gimbolt', text: 'Two' }),
  cue({ id: 'l03', start: 12.7, end: 16, kind: 'line', who: 'Marv', text: 'Three' }),
];
const cues = parseTimeline(TL)!;

describe('the preview engine', () => {
  const plan = planOf([
    { kind: 'cut', start: 10, end: 12 },
    { kind: 'cut', start: 11, end: 14 }, // overlaps: joined to 10..14
    { kind: 'cut', start: 30, end: 31 },
    { kind: 'fade_out', start: 50, end: 54 },
    { kind: 'fade_in', start: 0, end: 2 },
    { kind: 'note', start: 20, end: 22 },
  ]);

  it('joins overlapping and touching cuts, in order', () => {
    expect(plan.cuts).toEqual([
      { start: 10, end: 14 },
      { start: 30, end: 31 },
    ]);
    expect(joinCuts([{ start: 5, end: 6 }, { start: 1, end: 2 }, { start: 2, end: 3 }])).toEqual([
      { start: 1, end: 3 },
      { start: 5, end: 6 },
    ]);
    expect(joinCuts([{ start: 3, end: 3 }])).toEqual([]);
  });

  it('jumps to the end of the cut, landing after it', () => {
    expect(previewStep(plan, 9.5, true, 60)).toEqual({ jump: null, stop: false, gain: 1 });
    const s = previewStep(plan, 10.0, true, 60);
    expect(s.jump).toBe(14);
    expect(s.stop).toBe(false);
    // Within a frame of the mark it is taken already (about 20 ms ahead).
    expect(previewStep(plan, 9.99, true, 60).jump).toBe(14);
    // After the jump the playhead is past the cut: nothing more.
    expect(previewStep(plan, 14, true, 60).jump).toBeNull();
  });

  it('a playhead already inside a cut when the preview is switched on jumps out', () => {
    expect(previewStep(plan, 12.5, false, 60).jump).toBeNull();
    expect(previewStep(plan, 12.5, true, 60).jump).toBe(14);
  });

  it('a cut to the end of the file stops there', () => {
    const p = planOf([{ kind: 'cut', start: 55, end: 60 }]);
    expect(previewStep(p, 56, true, 60)).toMatchObject({ jump: 60, stop: true });
  });

  it('fades ramp the gain across their stretch, and change nothing outside it', () => {
    expect(gainAt(plan, 0)).toBe(0);
    expect(gainAt(plan, 1)).toBeCloseTo(0.5);
    expect(gainAt(plan, 2)).toBe(1);
    expect(gainAt(plan, 49)).toBe(1);
    expect(gainAt(plan, 51)).toBeCloseTo(0.75);
    expect(gainAt(plan, 53)).toBeCloseTo(0.25);
    expect(gainAt(plan, 54)).toBe(0);
    expect(gainAt(plan, 55)).toBe(1);
    expect(previewStep(plan, 52, true, 60).gain).toBeCloseTo(0.5);
  });

  it('with the preview off nothing is changed', () => {
    for (const t of [0, 1, 10.5, 30.2, 52]) expect(previewStep(plan, t, false, 60)).toEqual({ jump: null, stop: false, gain: 1 });
  });

  it('notes and re-renders do not touch playback', () => {
    const p = planOf([{ kind: 'note', start: 1, end: 5 }, { kind: 'rerender', start: 1, end: 5 }]);
    expect(p.cuts).toEqual([]);
    expect(p.fades).toEqual([]);
  });
});

describe('peaks', () => {
  it('takes the lowest and highest sample of each bucket across channels, scaled to -127..127', () => {
    const a = new Float32Array([0, 0.5, -0.25, 1, 0, 0, -1, 0.1]);
    const b = new Float32Array([0, 0, 0, 0, 0.75, 0, 0, 0]);
    const p = peaksFromSamples([a, b], 4);
    expect(p.n).toBe(4);
    expect(p.max).toEqual([64, 127, 95, 13]);
    expect(p.min).toEqual([0, -32, 0, -127]);
  });
  it('fills every bucket even for very short audio, and with no audio', () => {
    expect(peaksFromSamples([new Float32Array([0.5])], 3).max).toEqual([64, 64, 64]);
    expect(peaksFromSamples([], 3)).toEqual({ n: 3, min: [0, 0, 0], max: [0, 0, 0] });
  });
  it('bars are the loudest bucket under each', () => {
    const p = { n: 4, min: [-10, 0, -127, 0], max: [5, 20, 0, 0] };
    expect(barsOf(p, 2)).toEqual([20 / 127, 1]);
  });
  it('reads the hub shape and refuses a wrong one', () => {
    expect(parsePeaks({ v: 1, n: 2, min: [-3, -200], max: [4, 9.6] })).toEqual({ n: 2, min: [-3, -127], max: [4, 10] });
    expect(parsePeaks({ v: 1, n: 3, min: [1, 2], max: [1, 2] })).toBeNull();
    expect(parsePeaks({ v: 1, min: [1], max: [1, 2] })).toBeNull();
    expect(parsePeaks(null)).toBeNull();
  });
});

describe('drag to times', () => {
  it('maps x to time inside the file', () => {
    expect(xToTime(50, 200, 80)).toBe(20);
    expect(xToTime(-5, 200, 80)).toBe(0);
    expect(xToTime(500, 200, 80)).toBe(80);
    expect(xToTime(50, 0, 80)).toBe(0);
  });
  it('a press shorter than 0.15 s is a click', () => {
    expect(dragResult(10, 10.1, 60)).toEqual({ click: 10.1 });
    expect(dragResult(10, 9.9, 60)).toEqual({ click: 9.9 });
  });
  it('a drag either way is a stretch in tenths, inside the file', () => {
    expect(dragResult(12.34, 10.01, 60)).toEqual({ start: 10, end: 12.3 });
    expect(dragResult(58, 61, 60)).toEqual({ start: 58, end: 60 });
  });
  it('typed or nudged times stay inside and at least a tenth long', () => {
    expect(fixStretch(5, 3, 60)).toEqual({ start: 3, end: 5 });
    expect(fixStretch(-1, 2, 60)).toEqual({ start: 0, end: 2 });
    expect(fixStretch(4, 4, 60)).toEqual({ start: 4, end: 4.1 });
    expect(fixStretch(60, 70, 60)).toEqual({ start: 59.9, end: 60 });
  });
  it('says what a stretch edit lacks', () => {
    expect(stretchProblem('note', { start: 1, end: 2 }, ' ', 60)).toMatch(/Write the note/);
    expect(stretchProblem('cut', { start: 1, end: 2 }, '', 60)).toBe('');
    expect(stretchProblem('cut', { start: 1, end: 62 }, '', 60)).toMatch(/past the end/);
    expect(stretchProblem('cut', { start: 1, end: 61 }, '', 60)).toBe('');
  });
});

describe('cues', () => {
  it('reads the timeline, sorted, numbering the spoken lines', () => {
    const t = parseTimeline([TL[2], TL[0], { start: 5, end: 4, kind: 'line', text: 'bad' }, { start: 1, end: 2, kind: 'weird', text: 'x' }, TL[1]])!;
    expect(t.map((c) => c.id)).toEqual(['sfx', '', 'l01', 'l02']);
    expect(t.map((c) => c.kind)).toEqual(['sfx', 'other', 'line', 'line']);
    expect(t.map((c) => c.n)).toEqual([0, 0, 1, 2]);
    // `i` is the index as sent, which line edits name.
    expect(t.map((c) => c.i)).toEqual([1, 3, 4, 0]);
    expect(parseTimeline(null)).toBeNull();
  });
  it('finds the cue being heard, and none in a gap', () => {
    expect(cueAt(cues, 0)?.id).toBe('sfx');
    expect(cueAt(cues, 4.3)).toBeNull();
    expect(cueAt(cues, 9)?.id).toBe('l02');
    expect(cueAt(cues, 15.99)?.id).toBe('l03');
    expect(cueAt(cues, 16)).toBeNull();
    expect(cueAt([], 3)).toBeNull();
  });
  it('lists the cues a stretch covers', () => {
    expect(cuesIn(cues, 7, 9).map((c) => c.id)).toEqual(['l01', 'l02']);
  });
});

describe('the same cue in the other version', () => {
  const v1 = parseTimeline([TL[0], TL[1], { id: 'l07', start: 8.7, end: 12, kind: 'line', text: 'gone in v2' }, { id: 'l02', start: 12.7, end: 16, kind: 'line', text: 'Two' }])!;
  const v2 = cues;
  it('lands at the same distance into the same cue, by id', () => {
    expect(sameCueTime(v1, v2, 13.7, 20)).toEqual({ t: 9.7, how: 'cue' });
    expect(sameCueTime(v2, v1, 9.7, 20)).toEqual({ t: 13.7, how: 'cue' });
  });
  it('else the same time: a cue only in one version, a gap, or no timeline', () => {
    expect(sameCueTime(v1, v2, 10, 20)).toEqual({ t: 10, how: 'time' });
    expect(sameCueTime(v1, v2, 4.3, 20)).toEqual({ t: 4.3, how: 'time' });
    expect(sameCueTime(null, v2, 9, 20)).toEqual({ t: 9, how: 'time' });
    expect(sameCueTime(v1, v2, 30, 20)).toEqual({ t: 20, how: 'time' });
  });
  it('never lands past the end of the cue', () => {
    const a = parseTimeline([{ id: 'x', start: 0, end: 10, kind: 'line', text: '' }])!;
    const b = parseTimeline([{ id: 'x', start: 5, end: 7, kind: 'line', text: '' }])!;
    expect(sameCueTime(a, b, 9, 20).t).toBe(7);
  });
});

describe('edits', () => {
  it('reads an edit, bare or wrapped, with its cue', () => {
    const e = parseEdit({ edit: { id: 'e1', position: 2, kind: 'rerender', start: 8.7, end: 12, cue: 2, cue_id: 'l02', text: 'slower', created_at: 'T' } })!;
    expect(e).toEqual({ id: 'e1', position: 2, kind: 'rerender', start: 8.7, end: 12, cue: 2, cueId: 'l02', text: 'slower', at: 'T' });
    expect(parseEdit({ id: 'e2', kind: 'cut', start: 3, end: 3 })).toBeNull();
    expect(parseEdit({ id: 'e3', kind: 'chop', start: 1, end: 2 })).toBeNull();
    expect(parseEdit({ kind: 'cut', start: 1, end: 2 })).toBeNull();
    expect(parseEdit({ id: 7, kind: 'line_note', cue: 'l01', text: 'x' })).toMatchObject({ id: '7', cue: null, cueId: 'l01', start: 0, end: 0 });
    expect(parseEdits({ edits: [{ id: 'a', kind: 'cut', start: 1, end: 2 }] }, 3)[0].position).toBe(3);
  });
  const E = (o: Partial<AudioEdit>): AudioEdit => ({ id: 'x', position: 0, kind: 'cut', start: 0, end: 1, cue: null, cueId: '', text: '', at: '', ...o });
  it('places a line edit on its cue when the hub did not time it', () => {
    expect(spanOf(E({ kind: 'line_note', start: 0, end: 0, cue: 2 }), cues)).toEqual({ start: 8.7, end: 12 });
    expect(spanOf(E({ kind: 'cut', start: 3, end: 5 }), cues)).toEqual({ start: 3, end: 5 });
  });
  it('orders by time and says each in words', () => {
    const l = orderEdits([E({ id: 'b', start: 9, end: 10 }), E({ id: 'a', start: 2, end: 30 }), E({ id: 'c', kind: 'rerender', cue: 3, start: 0, end: 0 })], cues);
    expect(l.map((e) => e.id)).toEqual(['a', 'b', 'c']);
    expect(editWords(E({ kind: 'rerender', cue: 3 }), cues)).toBe('Re-render line 3');
    expect(editWords(E({ kind: 'line_note', cueId: 'l01' }), cues)).toBe('Note on line 1');
    expect(editWords(E({ kind: 'fade_out' }), cues)).toBe('Fade out');
    expect(regionLabel(E({ kind: 'cut', start: 0, end: 30 }), cues)).toBe('cut 0:30');
    expect(regionLabel(E({ kind: 'cut', start: 0, end: 4.1 }), cues)).toBe('cut 0:04.1');
    expect(regionLabel(E({ kind: 'rerender', cue: 2 }), cues)).toBe('re-render line 2');
  });
});

describe('the clock', () => {
  it('formats and reads times', () => {
    expect(clock(0)).toBe('0:00');
    expect(clock(355.9)).toBe('5:55');
    expect(clock(860)).toBe('14:20');
    expect(clock(21.04, true)).toBe('0:21.0');
    expect(clock(65.25, true)).toBe('1:05.3');
    expect(clock(59.96, true)).toBe('1:00.0');
    expect(clock(3723)).toBe('1:02:03');
    expect(clock(NaN)).toBe('0:00');
    expect(clockPad(355)).toBe('05:55');
    expect(clockPad(860)).toBe('14:20');
    expect(parseClock('1:05.3')).toBe(65.3);
    expect(parseClock(' 65.3 ')).toBe(65.3);
    expect(parseClock('1:02:03')).toBe(3723);
    expect(parseClock('1:5x')).toBeNull();
    expect(parseClock('')).toBeNull();
  });
  it('media types by format', () => {
    expect(mimeOf('wav')).toBe('audio/wav');
    expect(mimeOf('OGG')).toBe('audio/ogg');
    expect(mimeOf('m4a')).toBe('audio/mp4');
    expect(mimeOf('doc')).toBe('');
  });
});

describe('what a review holds (11.4)', () => {
  it('in words', () => {
    expect(holdsWords([{ kind: 'audio', duration: 554 }])).toBe('1 audio file · 9:14');
    expect(holdsWords([{ kind: 'audio', duration: null }])).toBe('1 audio file');
    expect(holdsWords([{ kind: 'text', duration: null }, { kind: 'text', duration: null }])).toBe('2 files');
    expect(holdsWords([{ kind: 'text', duration: null }])).toBe('1 file');
    expect(holdsWords([{ kind: 'audio', duration: 1 }, { kind: 'audio', duration: 1 }])).toBe('2 audio files');
    expect(holdsWords([{ kind: 'audio', duration: 1 }, { kind: 'text', duration: null }, { kind: 'audio', duration: 1 }])).toBe('3 files, 2 of them audio');
    expect(holdsCount(2, 0)).toBe('2 files');
    expect(holdsCount(1, 1)).toBe('1 audio file');
    expect(holdsCount(3, 2)).toBe('3 files, 2 of them audio');
  });
});

describe('the hub shapes of 10.2', () => {
  const audioFile = {
    position: 0, kind: 'audio', path: 'S01E01/master.ogg', label: 'Mix', format: 'ogg', bytes: 10_000_000, duration: 554.2,
    peaks: { v: 1, n: 2, min: [-1, -2], max: [1, 2] }, timeline: TL, has_audio: true,
    edits: [{ id: 'e1', position: 0, kind: 'cut', start: 1, end: 3.5, cue: null, text: 'Trim', created_at: 'T', updated_at: 'T', by: 'joe' }],
  };
  const textFile = { position: 1, kind: 'text', path: 'S01E01/script.md', label: '', bytes: 10, eol: 'lf', text: 'Hello', edited_text: null };
  it('a whole review with an audio file and a text file', () => {
    const r = parseReview({ id: 'r1', version: 2, files: [audioFile, textFile], comments: [], versions: [] })!;
    const [a, t] = r.files;
    expect(a).toMatchObject({ kind: 'audio', format: 'ogg', duration: 554.2, has_audio: true, text: '', edited_text: null });
    expect(a.peaks).toEqual({ n: 2, min: [-1, -2], max: [1, 2] });
    expect(a.timeline?.length).toBe(4);
    expect(a.edits).toHaveLength(1);
    expect(a.edits[0]).toMatchObject({ kind: 'cut', start: 1, end: 3.5, position: 0 });
    expect(t).toMatchObject({ kind: 'text', text: 'Hello', peaks: null, timeline: null, edits: [], duration: null });
  });
  it('an audio file with nothing worked out yet, and one pruned', () => {
    const r = parseReview({ id: 'r1', files: [{ position: 0, kind: 'audio', path: 'a.wav', format: 'wav', bytes: 1, duration: null, peaks: null, timeline: null, has_audio: false, edits: [] }] })!;
    expect(r.files[0]).toMatchObject({ kind: 'audio', duration: null, peaks: null, timeline: null, has_audio: false, edits: [] });
  });
  it('without `kind`, a file with no text and an audio format is audio; a 3.1 file is text', () => {
    const r = parseReview({ id: 'r1', files: [{ path: 'a.flac', format: 'flac', bytes: 1 }, { path: 'b.md', text: 'x' }] })!;
    expect(r.files.map((f) => f.kind)).toEqual(['audio', 'text']);
  });
  it('a list item and a session say what they hold', () => {
    const i = parseReviewItem({ id: 'r1', files: [{ position: 0, kind: 'audio', path: 'm.ogg', format: 'ogg', duration: 554, bytes: 3, edited: true }, { position: 1, kind: 'text', path: 's.md', bytes: 3 }] })!;
    expect(i.files.map((f) => [f.kind, f.duration])).toEqual([
      ['audio', 554],
      ['text', null],
    ]);
    expect(parseSessionReview({ id: 'r1', title: 'T', version: 2, files: 3, audio: 2 })).toMatchObject({ files: 3, audio: 2 });
    expect(parseSessionReview({ id: 'r1', files: 1 })).toMatchObject({ audio: 0 });
  });
});

describe('keeping the line being heard in view', () => {
  it('centres the row in the list, measured from the list as it is on screen', () => {
    // list 460px high, scrolled to 3276; the row is 462px ABOVE the list's top edge (what fyre saw)
    expect(followTop(3276, -462, 50, 460)).toBe(3276 - 462 - 230 + 25);
    // already in the middle: nothing to do
    expect(followTop(1000, 205, 50, 460)).toBeNull();
    expect(followTop(1000, 207, 50, 460)).toBeNull();
    // a row below the fold comes up to the middle
    expect(followTop(0, 900, 60, 460)).toBe(900 - 230 + 30);
    // the first rows cannot be centred: stay at the top, never a negative scroll
    expect(followTop(0, 0, 54, 460)).toBeNull();
    expect(followTop(40, -40, 54, 460)).toBe(0);
  });
});

describe('what the countdown says about the marks', () => {
  it('says what each verdict does with them', () => {
    expect(marksCountingWords('changes', 2)).toBe(', with your 2 marks as the edit list');
    expect(marksCountingWords('approved', 2)).toBe(', as it is: your 2 marks ask for no new mix');
    expect(marksCountingWords('approved', 1)).toBe(', as it is: your 1 mark asks for no new mix');
    expect(marksCountingWords('rejected', 3)).toBe(', with your 3 marks listed');
    expect(marksCountingWords('approved', 0)).toBe('');
  });
});
