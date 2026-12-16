// Parser for tmux control mode (tmux -C) output, as observed on tmux 3.4:
//
//   %begin <time> <number> <flags>      reply to a command; flags is 1 for
//   ...body lines (raw bytes)...        commands this client sent, 0 for the
//   %end <time> <number> <flags>        implicit attach-session at start-up
//   (or %error <time> <number> <flags>)
//
//   %output %<pane> <data>              bytes < 0x20 and '\' are written as
//                                       \ooo octal; everything else is raw
//                                       (UTF-8 passes through unescaped)
//   %extended-output %<pane> <age> : <data>   (only with pause-after)
//   %exit [reason]                      the client is going away
//   %<anything else> ...                notifications
//
// Lines end with \n. Raw newlines inside %output are escaped, so splitting
// on \n is safe. Body lines of a reply are NOT escaped, so a body line may
// itself look like "%end ..."; a block ends only on a guard line with the
// same time and number as its %begin.

export interface Reply {
  ok: boolean;
  lines: Buffer[];
  /** flags field of the guard: 1 = sent by this client */
  flags: number;
}

export type ControlEvent =
  | { type: "reply"; reply: Reply }
  | { type: "output"; pane: string; data: Buffer }
  | { type: "exit"; reason: string }
  | { type: "notification"; name: string; args: string };

/** Decode control mode's octal escapes. Only "\ooo" is produced by tmux. */
export function decodeOctal(src: Buffer): Buffer {
  let n = 0;
  const out = Buffer.allocUnsafe(src.length);
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === 0x5c && i + 3 < src.length &&isOct(src[i + 1]) && isOct(src[i + 2]) && isOct(src[i + 3])) {
      out[n++] = ((src[i + 1] - 48) << 6) | ((src[i + 2] - 48) << 3) | (src[i + 3] - 48);
      i += 3;
    } else {
      out[n++] = c;
    }
  }
  return out.subarray(0, n);
}

function isOct(c: number | undefined): boolean {
  return c !== undefined && c >= 0x30 && c <= 0x37;
}

const GUARD_RE = /^%(begin|end|error) (\d+) (\d+) (\d+)$/;

export class ControlParser {
  private buf: Buffer = Buffer.alloc(0);
  private block: { time: string; num: string; flags: number; lines: Buffer[] } | null = null;

  constructor(private readonly emit: (ev: ControlEvent) => void) {}

  push(chunk: Buffer): void {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    let start = 0;
    for (;;) {
      const nl = this.buf.indexOf(0x0a, start);
      if (nl < 0) break;
      this.line(this.buf.subarray(start, nl));
      start = nl + 1;
    }
    this.buf = start === 0 ? this.buf : Buffer.from(this.buf.subarray(start));
  }

  private line(raw: Buffer): void {
    if (this.block) {
      if (raw.length > 4 && raw[0] === 0x25) {
        const m = GUARD_RE.exec(raw.toString("latin1"));
        if (m && (m[1] === "end" || m[1] === "error") && m[2] === this.block.time && m[3] === this.block.num) {
          const b = this.block;
          this.block = null;
          this.emit({ type: "reply", reply: { ok: m[1] === "end", lines: b.lines, flags: b.flags } });
          return;
        }
      }
      this.block.lines.push(Buffer.from(raw));
      return;
    }
    if (raw.length === 0 || raw[0] !== 0x25) return; // stray line: ignore
    const sp = raw.indexOf(0x20);
    const name = raw.subarray(1, sp < 0 ? raw.length : sp).toString("latin1");
    if (name === "begin") {
      const m = GUARD_RE.exec(raw.toString("latin1"));
      if (m) this.block = { time: m[2], num: m[3], flags: Number(m[4]), lines: [] };
      return;
    }
    if (name === "output") {
      // %output %<pane> <data>
      const sp2 = raw.indexOf(0x20, sp + 1);
      if (sp < 0 || sp2 < 0) {
        if (sp >= 0) this.emit({ type: "output", pane: raw.subarray(sp + 1).toString("latin1"), data: Buffer.alloc(0) });
        return;
      }
      this.emit({ type: "output", pane: raw.subarray(sp + 1, sp2).toString("latin1"), data: decodeOctal(raw.subarray(sp2 + 1)) });
      return;
    }
    if (name === "extended-output") {
      // %extended-output %<pane> <age> ... : <data>
      const colon = raw.indexOf(" : ");
      const sp2 = raw.indexOf(0x20, sp + 1);
      if (sp < 0 || sp2 < 0 || colon < 0) return;
      this.emit({ type: "output", pane: raw.subarray(sp + 1, sp2).toString("latin1"), data: decodeOctal(raw.subarray(colon + 3)) });
      return;
    }
    const args = sp < 0 ? "" : raw.subarray(sp + 1).toString("utf8");
    if (name === "exit") {
      this.emit({ type: "exit", reason: args });
      return;
    }
    this.emit({ type: "notification", name, args });
  }
}
