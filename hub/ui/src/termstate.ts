// The terminal drawer's state machine (docs/PHASE1.md section 13). Pure: each step
// takes the state and an event and gives the next state plus the frames to send.
//
//   connecting ──opened──▶ watching ──ask──▶ asking ──mode keys──▶ keys
//                             ▲                 │                    │
//                             └───mode watch────┘ (refused)          │ release / mode watch
//                             ▲──────────────────────────────────────┘
//   any ──exit / error / socket closed──▶ ended ──reconnect──▶ connecting
import type { InFrame, Mode, OutFrame } from './frames';

export type Phase = 'connecting' | 'watching' | 'asking' | 'keys' | 'releasing' | 'ended';

export interface TermState {
  phase: Phase;
  /** The host refused keys (it answered watch to our request). Stays for this terminal. */
  refused: boolean;
  /** A plain-words note under the header ("" for none). */
  note: string;
  /** Why it ended, in plain words, when phase is 'ended'. */
  ended: string;
  /** What the hub reported in `opened`. */
  host: string;
  tmux: string;
  pane: string;
  cols: number;
  rows: number;
  /** Has `opened` ever arrived on this socket. */
  everOpened: boolean;
}

export type TermEvent =
  | { type: 'frame'; frame: InFrame }
  | { type: 'ask' }
  | { type: 'release' }
  | { type: 'closed'; byUs?: boolean }
  | { type: 'reconnect' }
  | { type: 'close' };

export interface Step {
  state: TermState;
  out: OutFrame[];
}

export const HINT_WATCHING = 'Watching. Take the keys to type.';
export const NOTE_REFUSED = 'This host does not allow typing.';
export const NOTE_IDLE = 'Back to watching: the hub hands the keys back after 5 minutes without typing.';
export const NOTE_ASKING = 'Asking the host for the keys…';

export function initial(host = '', tmux = ''): TermState {
  return { phase: 'connecting', refused: false, note: '', ended: '', host, tmux, pane: '', cols: 0, rows: 0, everOpened: false };
}

/** Only with the keys does a keystroke leave the browser. */
export function canType(s: TermState): boolean {
  return s.phase === 'keys';
}

/** Esc closes the drawer unless the terminal has the keys. */
export function holdsKeys(s: TermState): boolean {
  return s.phase === 'keys' || s.phase === 'releasing';
}

export function errorWords(code: string, message: string, host: string): string {
  const on = host ? ` on ${host}` : '';
  switch (code) {
    case 'no_such_session':
    case 'not_found':
      return `That tmux session no longer exists${on}.`;
    case 'not_allowed':
      return `This host does not allow terminals.`;
    case 'too_many':
      return `Too many terminals are open${on}. Close one and try again.`;
    case 'tmux_failed':
      return `tmux${on} could not attach to the session.`;
    case 'agent_offline':
      return `The agent${on} is not connected.`;
    case 'timeout':
      return `The agent${on} did not answer in time.`;
    case 'sign_in_required':
      return 'Terminals need sign-in, and sign-in is turned off on this hub.';
    case 'bad_request':
      return 'The hub did not understand the request.';
    default:
      return message ? `The terminal failed: ${message}` : 'The terminal failed.';
  }
}

/** Exit reasons the hub makes (docs/OPEN-QUESTIONS.md, phase 1.3 hub, 7) in plain words. */
export function exitWords(reason: string, host = ''): string {
  const on = host ? ` on ${host}` : '';
  switch (reason) {
    case '':
    case 'ended':
      return 'The terminal ended.';
    case 'closed':
      return 'The terminal was closed.';
    case 'agent_disconnected':
      return `The agent${on} disconnected.`;
    case 'agent_replaced':
      return `The agent${on} reconnected. Open the terminal again.`;
    case 'signed_out':
      return 'You were signed out.';
    case 'hub_shutdown':
      return 'The hub restarted.';
    case 'too_slow':
      return 'The connection could not keep up with the terminal.';
    default:
      return `The terminal ended: ${reason.replace(/_/g, ' ')}.`;
  }
}

function modeStep(s: TermState, mode: Mode): Step {
  if (mode === 'keys') {
    if (s.phase === 'connecting' || s.phase === 'ended') return { state: s, out: [] };
    return { state: { ...s, phase: 'keys', note: '' }, out: [] };
  }
  // mode watch
  switch (s.phase) {
    case 'asking':
      return { state: { ...s, phase: 'watching', refused: true, note: NOTE_REFUSED }, out: [] };
    case 'releasing':
      return { state: { ...s, phase: 'watching', note: '' }, out: [] };
    case 'keys':
      return { state: { ...s, phase: 'watching', note: NOTE_IDLE }, out: [] };
    default:
      return { state: s, out: [] };
  }
}

export function step(s: TermState, ev: TermEvent): Step {
  const same = { state: s, out: [] as OutFrame[] };
  switch (ev.type) {
    case 'frame': {
      const f = ev.frame;
      if (s.phase === 'ended') return same;
      switch (f.t) {
        case 'opened':
          return {
            state: { ...s, phase: 'watching', note: '', host: f.host || s.host, tmux: f.tmux || s.tmux, pane: f.pane, cols: f.cols, rows: f.rows, everOpened: true },
            out: [],
          };
        case 'mode':
          return modeStep(s, f.mode);
        case 'size':
          // The real pane was resized on the host (or another client attached). Nothing is sent back.
          if (s.phase === 'connecting' || (f.cols === s.cols && f.rows === s.rows)) return same;
          return { state: { ...s, cols: f.cols, rows: f.rows }, out: [] };
        case 'exit':
          return { state: { ...s, phase: 'ended', note: '', ended: exitWords(f.reason, s.host) }, out: [] };
        case 'error':
          return { state: { ...s, phase: 'ended', note: '', ended: errorWords(f.code, f.message, s.host) }, out: [] };
        default:
          return same;
      }
    }
    case 'ask':
      if (s.phase !== 'watching' || s.refused) return same;
      return { state: { ...s, phase: 'asking', note: NOTE_ASKING }, out: [{ t: 'keys', on: true }] };
    case 'release':
      if (s.phase !== 'keys') return same;
      return { state: { ...s, phase: 'releasing', note: '' }, out: [{ t: 'keys', on: false }] };
    case 'close':
      // The drawer is closing: tell the hub, then the caller closes the socket.
      return { state: { ...s, phase: 'ended', note: '', ended: 'Closed.' }, out: s.phase === 'ended' ? [] : [{ t: 'close' }] };
    case 'closed':
      if (s.phase === 'ended' || ev.byUs) return { state: { ...s, phase: 'ended', note: '' }, out: [] };
      return {
        state: {
          ...s,
          phase: 'ended',
          note: '',
          ended: s.everOpened ? 'Lost the connection to the hub.' : 'Could not open the terminal: the hub closed the connection.',
        },
        out: [],
      };
    case 'reconnect':
      if (s.phase !== 'ended') return same;
      return { state: { ...initial(s.host, s.tmux), refused: s.refused }, out: [] };
    default:
      return same;
  }
}

/** Header words for the mode. */
export function modeLabel(s: TermState): string {
  switch (s.phase) {
    case 'connecting':
      return 'Connecting';
    case 'watching':
      return 'Watching';
    case 'asking':
      return 'Asking for the keys';
    case 'keys':
      return 'You have the keys';
    case 'releasing':
      return 'Releasing';
    case 'ended':
      return 'Not connected';
  }
}
