// The browser side of the /api/terminal WebSocket (docs/PHASE1.md section 12,
// subprotocol bridge-term.v1). Pure: encoding, decoding and validation only.

export const TERM_PROTOCOL = 'bridge-term.v1';
/** Bytes per `input` frame we send; the hub's limit is 4096, base64 and JSON on top stay well under. */
export const INPUT_CHUNK = 3000;
/** Size bounds the agent accepts for a terminal (section 11.6). */
export const MIN_SIZE = 2;
export const MAX_SIZE = 500;

const enc = new TextEncoder();

export function utf8(text: string): Uint8Array {
  return enc.encode(text);
}

/** A string whose char codes are bytes (xterm's onBinary), as bytes. */
export function binaryString(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) s += String.fromCharCode(...bytes.subarray(i, i + step));
  return btoa(s);
}

/** Base64 to bytes; anything that is not valid base64 gives an empty array, never a throw. */
export function base64ToBytes(b64: unknown): Uint8Array {
  if (typeof b64 !== 'string' || !b64) return new Uint8Array(0);
  let s: string;
  try {
    s = atob(b64);
  } catch {
    return new Uint8Array(0);
  }
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/**
 * Split bytes into chunks of at most `max`, never inside a UTF-8 sequence when it can be
 * helped (the hub would reassemble a split character anyway, as bytes go in order).
 */
export function splitBytes(bytes: Uint8Array, max = INPUT_CHUNK): Uint8Array[] {
  if (max < 4) throw new Error('chunk size too small');
  const out: Uint8Array[] = [];
  let start = 0;
  while (bytes.length - start > max) {
    let end = start + max;
    // Step back over continuation bytes (10xxxxxx) so `end` sits on a character start.
    let back = 0;
    while (back < 3 && (bytes[end] & 0xc0) === 0x80) {
      end--;
      back++;
    }
    if ((bytes[end] & 0xc0) === 0x80) end = start + max; // not UTF-8: cut where we must
    out.push(bytes.subarray(start, end));
    start = end;
  }
  if (bytes.length > start) out.push(bytes.subarray(start));
  return out;
}

/** JSON `input` frames for what xterm gave us (a string from onData, or bytes). */
export function inputFrames(data: string | Uint8Array, max = INPUT_CHUNK): string[] {
  const bytes = typeof data === 'string' ? utf8(data) : data;
  return splitBytes(bytes, max).map((b) => JSON.stringify({ t: 'input', data: bytesToBase64(b) }));
}

export function clampSize(n: number): number {
  return Math.max(MIN_SIZE, Math.min(MAX_SIZE, Math.round(Number.isFinite(n) ? n : 80)));
}

export type OutFrame =
  | { t: 'open'; session_id: string; cols: number; rows: number }
  | { t: 'keys'; on: boolean }
  | { t: 'resize'; cols: number; rows: number }
  | { t: 'close' };

export function openFrame(sessionId: string, cols: number, rows: number): OutFrame {
  return { t: 'open', session_id: sessionId, cols: clampSize(cols), rows: clampSize(rows) };
}

export function resizeFrame(cols: number, rows: number): OutFrame {
  return { t: 'resize', cols: clampSize(cols), rows: clampSize(rows) };
}

export type Mode = 'watch' | 'keys';

export type InFrame =
  | { t: 'opened'; host: string; tmux: string; pane: string; cols: number; rows: number; snapshot: Uint8Array }
  | { t: 'data'; data: Uint8Array }
  | { t: 'mode'; mode: Mode }
  | { t: 'exit'; reason: string }
  | { t: 'error'; code: string; message: string }
  | { t: 'size'; cols: number; rows: number };

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : d);

/** Parse one frame from the hub. Unknown or malformed frames give null (ignored). */
export function parseFrame(text: unknown): InFrame | null {
  if (typeof text !== 'string') return null;
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(text);
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object') return null;
  switch (o.t) {
    case 'opened':
      return {
        t: 'opened',
        host: str(o.host),
        tmux: str(o.tmux),
        pane: str(o.pane),
        cols: clampSize(num(o.cols, 80)),
        rows: clampSize(num(o.rows, 24)),
        snapshot: base64ToBytes(o.snapshot),
      };
    case 'data':
      return { t: 'data', data: base64ToBytes(o.data) };
    case 'mode':
      return o.mode === 'keys' || o.mode === 'watch' ? { t: 'mode', mode: o.mode } : null;
    case 'exit':
      return { t: 'exit', reason: str(o.reason) };
    case 'size': {
      // The real pane changed size. Whole numbers in 2..500 only; anything else is ignored.
      const ok = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= MIN_SIZE && v <= MAX_SIZE;
      return ok(o.cols) && ok(o.rows) ? { t: 'size', cols: o.cols as number, rows: o.rows as number } : null;
    }
    case 'error':
      return { t: 'error', code: str(o.code), message: str(o.message) };
    default:
      return null;
  }
}

/**
 * A snapshot is `capture-pane` text: lines end in a bare LF. Written to a terminal as is,
 * each line would start where the last one ended, so make every bare LF a CR LF.
 */
export function snapshotBytes(bytes: Uint8Array): Uint8Array {
  let lone = 0;
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0x0a && (i === 0 || bytes[i - 1] !== 0x0d)) lone++;
  if (!lone) return bytes;
  const out = new Uint8Array(bytes.length + lone);
  let j = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0a && (i === 0 || bytes[i - 1] !== 0x0d)) out[j++] = 0x0d;
    out[j++] = bytes[i];
  }
  return out;
}

/** The terminal socket's URL on this page's own origin. */
export function terminalUrl(loc: { protocol: string; host: string }): string {
  return (loc.protocol === 'https:' ? 'wss://' : 'ws://') + loc.host + '/api/terminal';
}
