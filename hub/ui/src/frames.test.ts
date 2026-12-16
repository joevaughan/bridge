import { describe, expect, it } from 'vitest';
import {
  base64ToBytes,
  binaryString,
  bytesToBase64,
  clampSize,
  inputFrames,
  openFrame,
  parseFrame,
  resizeFrame,
  snapshotBytes,
  splitBytes,
  terminalUrl,
  utf8,
} from './frames';

const dec = new TextDecoder();
const join = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

describe('base64 and bytes', () => {
  it('round-trips every byte value', () => {
    const all = new Uint8Array(256).map((_, i) => i);
    expect([...base64ToBytes(bytesToBase64(all))]).toEqual([...all]);
  });
  it('round-trips large buffers (no call-stack blow-up)', () => {
    const big = new Uint8Array(300_000).map((_, i) => (i * 7) & 0xff);
    expect(base64ToBytes(bytesToBase64(big)).length).toBe(300_000);
  });
  it('encodes known values', () => {
    expect(bytesToBase64(utf8('hello\r'))).toBe('aGVsbG8N');
    expect(dec.decode(base64ToBytes('aGVsbG8N'))).toBe('hello\r');
  });
  it('treats junk as empty, never throws', () => {
    expect(base64ToBytes('%%%not base64').length).toBe(0);
    expect(base64ToBytes(undefined).length).toBe(0);
    expect(base64ToBytes(42).length).toBe(0);
  });
  it('UTF-8 encodes strings from xterm', () => {
    expect([...utf8('é')]).toEqual([0xc3, 0xa9]);
    expect([...utf8('€')]).toEqual([0xe2, 0x82, 0xac]);
    expect([...utf8('🙂')]).toEqual([0xf0, 0x9f, 0x99, 0x82]);
    expect([...utf8('\x1b[A')]).toEqual([0x1b, 0x5b, 0x41]);
  });
  it('binary strings are taken byte for byte', () => {
    expect([...binaryString('\x1b[M\xff\x80')]).toEqual([0x1b, 0x5b, 0x4d, 0xff, 0x80]);
  });
});

describe('splitting input', () => {
  it('leaves short input whole', () => {
    expect(splitBytes(utf8('ls -la\r'))).toHaveLength(1);
    expect(inputFrames('')).toEqual([]);
  });
  it('splits above 3000 bytes and loses nothing', () => {
    const text = 'x'.repeat(7001);
    const parts = splitBytes(utf8(text));
    expect(parts.map((p) => p.length)).toEqual([3000, 3000, 1001]);
    expect(dec.decode(join(parts))).toBe(text);
  });
  it('never cuts inside a UTF-8 character', () => {
    const text = 'a' + '€'.repeat(2000); // 1 + 6000 bytes; 3000 falls inside a character
    const parts = splitBytes(utf8(text));
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(3000);
      expect(() => new TextDecoder('utf-8', { fatal: true }).decode(p)).not.toThrow();
    }
    expect(dec.decode(join(parts))).toBe(text);
  });
  it('still splits bytes that are not UTF-8', () => {
    const bytes = new Uint8Array(5000).fill(0x80);
    expect(splitBytes(bytes, 3000).map((p) => p.length)).toEqual([3000, 2000]);
  });
  it('builds input frames whose data decodes back to the text', () => {
    const text = 'é'.repeat(2500); // 5000 bytes
    const frames = inputFrames(text).map((f) => JSON.parse(f));
    expect(frames).toHaveLength(2);
    for (const f of frames) {
      expect(f.t).toBe('input');
      expect(base64ToBytes(f.data).length).toBeLessThanOrEqual(3000);
    }
    expect(dec.decode(join(frames.map((f) => base64ToBytes(f.data))))).toBe(text);
    // Each frame stays below the hub's 4096-byte input limit once decoded.
    expect(Math.max(...frames.map((f) => base64ToBytes(f.data).length))).toBeLessThan(4096);
  });
});

describe('frames to the hub', () => {
  it('open and resize clamp sizes to 2..500', () => {
    expect(openFrame('abc', 1, 9999)).toEqual({ t: 'open', session_id: 'abc', cols: 2, rows: 500 });
    expect(resizeFrame(120.4, 40)).toEqual({ t: 'resize', cols: 120, rows: 40 });
    expect(clampSize(NaN)).toBe(80);
  });
  it('uses ws on http and wss on https, same origin', () => {
    expect(terminalUrl({ protocol: 'https:', host: 'bridge.8ty20.net' })).toBe('wss://bridge.8ty20.net/api/terminal');
    expect(terminalUrl({ protocol: 'http:', host: 'localhost:8790' })).toBe('ws://localhost:8790/api/terminal');
  });
});

describe('frames from the hub', () => {
  it('reads opened with its snapshot', () => {
    const f = parseFrame(JSON.stringify({ t: 'opened', host: 'pyra', tmux: 'a/b', pane: '%3', cols: 100, rows: 30, snapshot: bytesToBase64(utf8('hi')) }));
    expect(f && f.t === 'opened' && [f.host, f.tmux, f.pane, f.cols, f.rows, dec.decode(f.snapshot)]).toEqual(['pyra', 'a/b', '%3', 100, 30, 'hi']);
  });
  it('reads data, mode, exit and error', () => {
    const d = parseFrame('{"t":"data","data":"aGk="}');
    expect(d && d.t === 'data' && dec.decode(d.data)).toBe('hi');
    expect(parseFrame('{"t":"mode","mode":"keys"}')).toEqual({ t: 'mode', mode: 'keys' });
    expect(parseFrame('{"t":"mode","mode":"watch"}')).toEqual({ t: 'mode', mode: 'watch' });
    expect(parseFrame('{"t":"exit","reason":"session ended"}')).toEqual({ t: 'exit', reason: 'session ended' });
    expect(parseFrame('{"t":"error","code":"too_many"}')).toEqual({ t: 'error', code: 'too_many', message: '' });
  });
  it('reads size, and ignores sizes that are not whole numbers in 2..500', () => {
    expect(parseFrame('{"t":"size","cols":120,"rows":40}')).toEqual({ t: 'size', cols: 120, rows: 40 });
    expect(parseFrame('{"t":"size","cols":2,"rows":500}')).toEqual({ t: 'size', cols: 2, rows: 500 });
    for (const bad of ['{"t":"size","cols":1,"rows":40}', '{"t":"size","cols":120,"rows":501}', '{"t":"size","cols":80.5,"rows":24}', '{"t":"size","cols":"80","rows":24}', '{"t":"size","cols":80}'])
      expect(parseFrame(bad)).toBeNull();
  });
  it('ignores unknown or malformed frames', () => {
    expect(parseFrame('not json')).toBeNull();
    expect(parseFrame('{"t":"mode","mode":"root"}')).toBeNull();
    expect(parseFrame('{"t":"surprise"}')).toBeNull();
    expect(parseFrame('null')).toBeNull();
    expect(parseFrame(new ArrayBuffer(2))).toBeNull();
  });
  it('defaults a missing size instead of failing', () => {
    const f = parseFrame('{"t":"opened"}');
    expect(f && f.t === 'opened' && [f.cols, f.rows, f.snapshot.length]).toEqual([80, 24, 0]);
  });
});

describe('snapshot line endings', () => {
  it('turns bare LF into CR LF and leaves CR LF alone', () => {
    expect(dec.decode(snapshotBytes(utf8('a\nb\r\nc\n')))).toBe('a\r\nb\r\nc\r\n');
    expect(dec.decode(snapshotBytes(utf8('\nx')))).toBe('\r\nx');
  });
  it('returns the same bytes when nothing needs changing', () => {
    const b = utf8('\x1b[31mred\x1b[0m\r\n');
    expect(snapshotBytes(b)).toBe(b);
  });
});
