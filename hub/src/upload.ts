// Streaming uploads to disk and serving stored files by byte range. Shared by
// the audio review (review.ts, PHASE3.md 10) and attachments (attachments.ts,
// PHASE4.md 15). A file is never held in memory: it is written to a temporary
// file while its SHA-256 is computed, and served from disk one range at a time.
import type * as http from 'node:http';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';

export type StreamFail = 'too long' | 'too short' | 'aborted' | 'stalled' | 'store error';

export type StreamResult = { ok: true; bytes: number; sha256: string } | { ok: false; why: StreamFail; bytes: number; ended: boolean };

/**
 * Streams a request body to `tmp` (created; must not exist) while hashing it. Fails as soon as the body runs
 * past `expect` bytes, when it ends short, when nothing arrives for `idleMs`, when the client goes, or on a
 * write error. On failure the temporary file is removed before the promise resolves; on success it is closed
 * and left for the caller to check and rename. `ended` says whether the request body was read to its end (if
 * not, the caller answers with `Connection: close`).
 */
export function streamToTemp(req: http.IncomingMessage, tmp: string, expect: number, idleMs: number): Promise<StreamResult> {
  return new Promise((resolve) => {
    const ws = fs.createWriteStream(tmp, { flags: 'wx' });
    const hash = crypto.createHash('sha256');
    let n = 0;
    let done = false;
    let ended = false;
    let idle: NodeJS.Timeout | null = null;
    const fail = (why: StreamFail) => {
      if (done) return;
      done = true;
      if (idle) clearTimeout(idle);
      idle = null;
      ws.destroy();
      if (!ended) req.pause();
      const rm = () => fs.unlink(tmp, () => resolve({ ok: false, why, bytes: n, ended }));
      if (ws.closed) rm();
      else ws.once('close', rm);
    };
    const armIdle = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => fail('stalled'), idleMs);
    };
    armIdle();
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      n += chunk.length;
      if (n > expect) return fail('too long');
      hash.update(chunk);
      armIdle();
      if (!ws.write(chunk)) {
        req.pause();
        ws.once('drain', () => {
          if (!done) req.resume();
        });
      }
    });
    req.on('end', () => {
      if (done) return;
      ended = true;
      if (idle) clearTimeout(idle);
      idle = null;
      ws.end();
    });
    req.on('close', () => {
      if (!ended) fail('aborted');
    });
    ws.on('error', () => fail('store error'));
    ws.on('close', () => {
      if (done || !ended) return;
      if (n !== expect) return fail('too short');
      done = true;
      resolve({ ok: true, bytes: n, sha256: hash.digest('hex') });
    });
  });
}

/**
 * One `Range` header against a file of `size` bytes (single range only): `bytes=a-b`, `bytes=a-`, `bytes=-n`.
 * Anything else (several ranges, another unit, malformed, b < a) is ignored, as RFC 9110 allows: the whole file.
 */
export function parseRange(h: string | undefined, size: number): { start: number; end: number } | 'none' | 'unsatisfiable' {
  if (h === undefined) return 'none';
  const m = /^bytes=([0-9]*)-([0-9]*)$/.exec(h.trim());
  if (!m || (m[1] === '' && m[2] === '')) return 'none';
  if (m[1].length > 15 || m[2].length > 15) return 'none';
  if (m[1] === '') {
    const k = Number(m[2]);
    if (k === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - k), end: size - 1 };
  }
  const a = Number(m[1]);
  if (m[2] !== '' && Number(m[2]) < a) return 'none';
  if (a >= size) return 'unsatisfiable';
  const b = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  return { start: a, end: b };
}

/** Serves the file at `p` (of `size` bytes) with `base` headers: 200, 206 for one range, 416 when unsatisfiable; HEAD has no body. */
export function sendRanged(req: http.IncomingMessage, res: http.ServerResponse, p: string, size: number, base: Record<string, string>): void {
  const range = parseRange(typeof req.headers.range === 'string' ? req.headers.range : undefined, size);
  if (range === 'unsatisfiable') {
    res.writeHead(416, { ...base, 'Content-Range': `bytes */${size}`, 'Content-Length': '0', 'Content-Type': 'application/octet-stream' });
    res.end();
    return;
  }
  const start = range === 'none' ? 0 : range.start;
  const end = range === 'none' ? size - 1 : range.end;
  const headers = { ...base, 'Accept-Ranges': 'bytes', 'Content-Length': String(size === 0 ? 0 : end - start + 1), ...(range === 'none' ? {} : { 'Content-Range': `bytes ${start}-${end}/${size}` }) };
  res.writeHead(range === 'none' ? 200 : 206, headers);
  if (req.method === 'HEAD' || size === 0) {
    res.end();
    return;
  }
  const rs = fs.createReadStream(p, { start, end });
  rs.on('error', () => res.destroy());
  res.on('close', () => rs.destroy());
  rs.pipe(res);
}
