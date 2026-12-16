import { describe, expect, it } from 'vitest';
import type { InFrame } from './frames';
import { canType, errorWords, exitWords, holdsKeys, initial, modeLabel, NOTE_IDLE, NOTE_REFUSED, step, type TermEvent, type TermState } from './termstate';

const opened: InFrame = { t: 'opened', host: 'pyra', tmux: 'tintean/lead-dev', pane: '%3', cols: 100, rows: 30, snapshot: new Uint8Array(0) };
const f = (frame: InFrame): TermEvent => ({ type: 'frame', frame });

function run(events: TermEvent[], from: TermState = initial('pyra', 'tintean/lead-dev')) {
  let s = from;
  const out: unknown[] = [];
  for (const e of events) {
    const r = step(s, e);
    s = r.state;
    out.push(...r.out);
  }
  return { s, out };
}

describe('terminal state machine', () => {
  it('connects, then watches; watching never types', () => {
    const a = initial();
    expect(a.phase).toBe('connecting');
    expect(canType(a)).toBe(false);
    const { s } = run([f(opened)]);
    expect([s.phase, s.cols, s.rows, s.pane]).toEqual(['watching', 100, 30, '%3']);
    expect(canType(s)).toBe(false);
    expect(holdsKeys(s)).toBe(false);
    expect(modeLabel(s)).toBe('Watching');
  });

  it('asks for the keys and has them only once the hub says keys', () => {
    const asked = run([f(opened), { type: 'ask' }]);
    expect(asked.s.phase).toBe('asking');
    expect(asked.out).toEqual([{ t: 'keys', on: true }]);
    expect(canType(asked.s)).toBe(false);
    const got = run([{ type: 'frame', frame: { t: 'mode', mode: 'keys' } }], asked.s);
    expect(got.s.phase).toBe('keys');
    expect(canType(got.s)).toBe(true);
    expect(holdsKeys(got.s)).toBe(true);
    expect(modeLabel(got.s)).toBe('You have the keys');
  });

  it('releases: sends keys off and watches when the hub confirms', () => {
    const { s, out } = run([f(opened), { type: 'ask' }, f({ t: 'mode', mode: 'keys' }), { type: 'release' }]);
    expect(out).toEqual([{ t: 'keys', on: true }, { t: 'keys', on: false }]);
    expect(s.phase).toBe('releasing');
    expect(canType(s)).toBe(false);
    const w = step(s, f({ t: 'mode', mode: 'watch' })).state;
    expect([w.phase, w.note]).toEqual(['watching', '']);
  });

  it('says so when the host refuses the keys, and does not ask again', () => {
    const { s, out } = run([f(opened), { type: 'ask' }, f({ t: 'mode', mode: 'watch' }), { type: 'ask' }]);
    expect([s.phase, s.refused, s.note]).toEqual(['watching', true, NOTE_REFUSED]);
    expect(out).toEqual([{ t: 'keys', on: true }]);
  });

  it('reflects the hub dropping back to watch after idle', () => {
    const { s } = run([f(opened), { type: 'ask' }, f({ t: 'mode', mode: 'keys' }), f({ t: 'mode', mode: 'watch' })]);
    expect([s.phase, s.note, s.refused]).toEqual(['watching', NOTE_IDLE, false]);
    // And the keys can be taken again.
    expect(step(s, { type: 'ask' }).out).toEqual([{ t: 'keys', on: true }]);
  });

  it('ignores asking or releasing in the wrong phase', () => {
    expect(run([{ type: 'ask' }]).out).toEqual([]);
    expect(run([f(opened), { type: 'release' }]).out).toEqual([]);
    expect(run([f({ t: 'mode', mode: 'keys' })]).s.phase).toBe('connecting');
  });

  it('ends on exit, on error and on an unexpected close, in plain words', () => {
    expect(run([f(opened), f({ t: 'exit', reason: 'session ended' })]).s).toMatchObject({ phase: 'ended', ended: 'The terminal ended: session ended.' });
    expect(run([f(opened), f({ t: 'exit', reason: 'too_slow' })]).s.ended).toBe('The connection could not keep up with the terminal.');
    expect(run([f({ t: 'error', code: 'too_many', message: '' })]).s).toMatchObject({ phase: 'ended', ended: 'Too many terminals are open on pyra. Close one and try again.' });
    expect(run([f(opened), { type: 'closed' }]).s.ended).toBe('Lost the connection to the hub.');
    expect(run([{ type: 'closed' }]).s.ended).toBe('Could not open the terminal: the hub closed the connection.');
    // Keys are gone once it ended.
    const k = run([f(opened), { type: 'ask' }, f({ t: 'mode', mode: 'keys' }), { type: 'closed' }]).s;
    expect([canType(k), holdsKeys(k)]).toEqual([false, false]);
  });

  it('keeps the first reason: a close after exit does not overwrite it', () => {
    const { s } = run([f(opened), f({ t: 'exit', reason: '' }), { type: 'closed' }, f({ t: 'data', data: new Uint8Array(1) })]);
    expect(s.ended).toBe('The terminal ended.');
  });

  it('follows the real pane size from the hub, watching or with the keys, sending nothing back', () => {
    const w = run([f(opened), f({ t: 'size', cols: 120, rows: 40 })]);
    expect([w.s.phase, w.s.cols, w.s.rows, w.out]).toEqual(['watching', 120, 40, []]);
    const k = run([f(opened), { type: 'ask' }, f({ t: 'mode', mode: 'keys' }), f({ t: 'size', cols: 90, rows: 20 })]);
    expect([k.s.phase, k.s.cols, k.s.rows]).toEqual(['keys', 90, 20]);
    expect(k.out).toEqual([{ t: 'keys', on: true }]);
    // Before opened, or after the end: ignored.
    expect(run([f({ t: 'size', cols: 90, rows: 20 })]).s.cols).toBe(0);
    expect(run([f(opened), f({ t: 'exit', reason: '' }), f({ t: 'size', cols: 90, rows: 20 })]).s.cols).toBe(100);
  });

  it('closing the drawer sends close once', () => {
    expect(run([f(opened), { type: 'close' }]).out).toEqual([{ t: 'close' }]);
    expect(run([f(opened), f({ t: 'exit', reason: '' }), { type: 'close' }]).out).toEqual([]);
  });

  it('reconnects from ended only, back to connecting', () => {
    const ended = run([f(opened), f({ t: 'exit', reason: 'x' })]).s;
    const r = step(ended, { type: 'reconnect' }).state;
    expect([r.phase, r.ended, r.everOpened, r.host, r.tmux]).toEqual(['connecting', '', false, 'pyra', 'tintean/lead-dev']);
    expect(step(r, f(opened)).state.phase).toBe('watching');
    const live = run([f(opened)]).s;
    expect(step(live, { type: 'reconnect' }).state).toBe(live);
  });

  it('words every error code', () => {
    expect(errorWords('no_such_session', '', 'pyra')).toBe('That tmux session no longer exists on pyra.');
    expect(errorWords('agent_offline', '', 'feng')).toBe('The agent on feng is not connected.');
    expect(errorWords('not_allowed', '', 'pyra')).toBe('This host does not allow terminals.');
    expect(errorWords('tmux_failed', '', 'pyra')).toContain('tmux on pyra');
    expect(errorWords('weird', 'boom', 'pyra')).toBe('The terminal failed: boom');
    expect(errorWords('timeout', '', 'pyra')).toBe('The agent on pyra did not answer in time.');
  });

  it('words the exit reasons the hub makes', () => {
    expect(exitWords('agent_disconnected', 'pyra')).toBe('The agent on pyra disconnected.');
    expect(exitWords('hub_shutdown')).toBe('The hub restarted.');
    expect(exitWords('signed_out')).toBe('You were signed out.');
    expect(exitWords('ended')).toBe('The terminal ended.');
    expect(exitWords('session_killed')).toBe('The terminal ended: session killed.');
    expect(run([f(opened), f({ t: 'exit', reason: 'agent_disconnected' })]).s.ended).toBe('The agent on pyra disconnected.');
  });
});
