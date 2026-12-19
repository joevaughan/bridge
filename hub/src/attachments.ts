// Increment 4.1b (docs/PHASE4.md sections 13 to 15): attachments from the
// Bridge to a session. A signed-in person uploads a file (streamed to disk,
// never held in memory); it is staged, his, until a send binds it to one host
// and session; that session's own tool server fetches it with its host's
// token. The hub writes nothing on a host.
//
// Safety rules kept here (PHASE4.md section 14):
// - Only a person attaches (app.ts: cookie, the action header, Origin); the
//   controller's token is refused on every route here, as everywhere but
//   /control/*, and there is no /control route for attachments.
// - A host token gets only what is bound to a session of its own host, and
//   only with that session's id; anything else is the same 404.
// - Stored as `<DATA_DIR>/attachments/<id>`: the file name on disk is the
//   hub's own UUID, never the person's file name.
// - Kept 7 days from upload, bound or not; staged ones go after an hour.
// - No content and no file name in any log line: ids (8 characters), sizes,
//   sniffed types.
import type * as http from 'node:http';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Store, AttachmentRow } from './db';
import { streamToTemp, sendRanged } from './upload';

type Obj = Record<string, unknown>;
type Reply = { status: number; body: unknown };

export const ATTACH_MAX_BYTES = 100 * 1024 * 1024;
export const ATTACH_PER_SEND = 5;
export const ATTACH_NAME_MAX = 255;
export const ATTACH_TYPE_MAX = 100;
/** A name in the line is cut to this many characters (UTF-16 units, never half a pair). */
export const LINE_NAME_MAX = 60;
export const STAGED_MS = 60 * 60_000;
export const ATTACH_KEEP_MS = 7 * 24 * 3600_000;

export interface AttachTimings {
  /** An upload that receives nothing for this long is abandoned (60 s). */
  idleMs: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function logSafe(s: string): string {
  return s.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, '?').slice(0, 80);
}

// ---- the line (PHASE4.md 15.2) ----------------------------------------------------------------

/** A file name made safe for a prompt: control characters and brackets removed, white space single, at most 60 characters. */
export function safeName(name: string): string {
  let s = name
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .replace(/[[\](){}<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > LINE_NAME_MAX) {
    let end = LINE_NAME_MAX;
    const c = s.charCodeAt(end - 1);
    if (c >= 0xd800 && c <= 0xdbff) end--;
    s = s.slice(0, end).trim();
  }
  return s === '' ? 'file' : s;
}

/** The line added after the text that reaches the session: `[Joe attached 2 files through the Bridge: a.png, b.pdf. …]`. */
export function attachmentLine(names: string[]): string {
  const n = names.length;
  return `[Joe attached ${n} ${n === 1 ? 'file' : 'files'} through the Bridge: ${names.map(safeName).join(', ')}. Call the bridge tool get_attachments to receive them.]`;
}

/** His text, then the line on a line of its own; the line alone when the text is empty (or only white space). */
export function joinLine(text: string, line: string): string {
  return text.trim() === '' ? line : `${text}\n${line}`;
}

/** The most characters the line takes, with the line break before it, for 5 attachments with the longest names. */
export const ATTACH_LINE_MAX = attachmentLine(Array.from({ length: ATTACH_PER_SEND }, () => 'x'.repeat(LINE_NAME_MAX))).length + 1;

// ---- sniffing ----------------------------------------------------------------------------------

/** PNG, JPEG, GIF or WebP from the first bytes; anything else (SVG included) is not an image here. */
export function sniffImage(b: Buffer): string | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && (b.subarray(0, 6).toString('latin1') === 'GIF87a' || b.subarray(0, 6).toString('latin1') === 'GIF89a')) return 'image/gif';
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

// ---- the module ----------------------------------------------------------------------------------

export interface AttachmentOut {
  id: string;
  name: string;
  size: number;
  type: string;
  image: boolean;
  fetched_at: string | null;
}

export interface AttachDeps {
  store: Store;
  log: (line: string) => void;
  now: () => number;
  /** `<DATA_DIR>/attachments`. */
  dir: string;
  /** The cap shared with the review store (REVIEW_STORE_MAX_GB). */
  storeMax: () => number;
  /** Review bytes held or promised, in the same budget. */
  otherUsage: () => number;
  /** SSE `attachment` `{"id"}` to persons (no text). */
  event: (id: string) => void;
  /** Sessions shown to persons changed (`attachments_recent`). */
  changed: () => void;
  timings?: Partial<AttachTimings>;
}

export type Reserved = { ok: true; ids: string[]; line: string | null } | { ok: false; reply: Reply };

export class Attachments {
  private readonly t: AttachTimings;
  /** Bytes promised to uploads in flight. */
  private inflight = 0;

  constructor(private readonly d: AttachDeps) {
    this.t = { idleMs: 60_000, ...(d.timings ?? {}) };
    // The folder is made by the first upload.
    const n = d.store.unstickAttachments();
    if (n > 0) d.log(`attachment: ${n} left sending by a restart are staged again`);
    this.sweep();
  }

  private iso(): string {
    return new Date(this.d.now()).toISOString();
  }

  private file(id: string): string {
    return path.join(this.d.dir, id);
  }

  /** At start: any file in the folder no row holds (partial uploads included) is removed. */
  private sweep(): void {
    if (!fs.existsSync(this.d.dir)) return;
    const ids = new Set(this.d.store.attachmentIds());
    let removed = 0;
    for (const n of fs.readdirSync(this.d.dir)) {
      if (ids.has(n)) continue;
      try {
        fs.unlinkSync(path.join(this.d.dir, n));
        removed++;
      } catch {
        // a folder, or gone
      }
    }
    if (removed > 0) this.d.log(`attachment: removed ${removed} unheld files at start`);
  }

  /** Bytes held and promised (counted against the shared cap). */
  usage(): number {
    return this.d.store.attachmentBytes() + this.inflight;
  }

  static typeOf(r: AttachmentRow): string {
    return r.image_type ?? r.declared_type;
  }

  out(r: AttachmentRow): AttachmentOut {
    return { id: r.id, name: r.name, size: r.size, type: Attachments.typeOf(r), image: r.image_type !== null, fetched_at: r.fetched_at };
  }

  /** What carried it, as persons see it (empty when none). */
  byRef(kind: string, id: string): AttachmentOut[] {
    return this.d.store.attachmentsByRef(kind, id).map((r) => this.out(r));
  }

  /** Is any attachment bound in the last 24 hours (cheap: the state payload checks it)? */
  anyRecent(): boolean {
    return this.d.store.recentBoundAttachments(new Date(this.d.now() - 24 * 3600_000).toISOString(), 1).length > 0;
  }

  /** Each session's (host + "\0" + id) most recent bound attachments of the last 24 hours, at most 5. */
  recentBySession(): Map<string, AttachmentOut[]> {
    const out = new Map<string, AttachmentOut[]>();
    for (const r of this.d.store.recentBoundAttachments(new Date(this.d.now() - 24 * 3600_000).toISOString(), 1000)) {
      if (!r.host || !r.session_id) continue;
      const k = r.host + '\u0000' + r.session_id;
      const l = out.get(k) ?? [];
      if (l.length < ATTACH_PER_SEND) l.push(this.out(r));
      out.set(k, l);
    }
    return out;
  }

  // ---- uploading (15.1) ----

  /** `POST /api/attachments`: the body is the file, streamed to disk. `streaming()` lifts the 30 s request deadline. */
  upload(req: http.IncomingMessage, res: http.ServerResponse, username: string, streaming: () => void): void {
    const reply = (status: number, body: unknown, close = false) => {
      if (res.headersSent || res.destroyed) return;
      const data = Buffer.from(JSON.stringify(body));
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(data.length),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...(close ? { Connection: 'close' } : {}),
      });
      res.end(data);
    };
    // Refused before reading: the body is not read (the connection closes after the answer).
    const refuse = (status: number, error: string) => {
      reply(status, { error }, true);
      req.resume();
    };
    const cl = req.headers['content-length'];
    if (cl === undefined) return refuse(411, 'length_required');
    if (!/^[0-9]{1,15}$/.test(cl)) return refuse(400, 'bad_length');
    const size = Number(cl);
    if (size > ATTACH_MAX_BYTES) return refuse(413, 'too_large');
    const rawName = req.headers['x-attachment-name'];
    let name: string;
    try {
      if (typeof rawName !== 'string') throw new Error('none');
      name = decodeURIComponent(rawName);
    } catch {
      return refuse(400, 'bad_name');
    }
    if (name.length < 1 || name.length > ATTACH_NAME_MAX || name.includes('\u0000')) return refuse(400, 'bad_name');
    const ctRaw = req.headers['content-type'];
    const declared = typeof ctRaw === 'string' && ctRaw.trim() !== '' ? ctRaw.trim() : 'application/octet-stream';
    if (declared.length > ATTACH_TYPE_MAX || /[\u0000-\u001f\u007f]/.test(declared)) return refuse(400, 'bad_type');
    const used = this.d.otherUsage() + this.usage();
    if (used + size > this.d.storeMax()) {
      this.d.log(`attachment: store full: needs ${size} bytes, ${used} of ${this.d.storeMax()} in use`);
      return refuse(507, 'store_full');
    }
    try {
      fs.mkdirSync(this.d.dir, { recursive: true });
    } catch {
      return refuse(500, 'store_error');
    }
    streaming();
    this.inflight += size;
    const id = crypto.randomUUID();
    const id8 = id.slice(0, 8);
    const tmp = path.join(this.d.dir, `.${id}.${crypto.randomBytes(6).toString('hex')}.part`);
    void streamToTemp(req, tmp, size, this.t.idleMs).then((r) => {
      this.inflight -= size;
      const fail = (status: number | null, error: string, why: string, ended: boolean) => {
        this.d.log(`attachment: ${id8} ${r.bytes} of ${size} bytes ${why}`);
        if (status === null) return;
        reply(status, { error }, !ended);
        if (!ended) req.resume();
      };
      if (!r.ok) {
        if (r.why === 'aborted') return fail(null, '', r.why, r.ended);
        if (r.why === 'stalled') {
          res.once('finish', () => req.socket?.destroy());
          return fail(408, 'timeout', r.why, r.ended);
        }
        if (r.why === 'store error') return fail(500, 'store_error', r.why, r.ended);
        return fail(400, 'bad_length', r.why, r.ended);
      }
      let head = Buffer.alloc(0);
      try {
        const fd = fs.openSync(tmp, 'r');
        try {
          const b = Buffer.alloc(16);
          const k = fs.readSync(fd, b, 0, 16, 0);
          head = b.subarray(0, k);
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(tmp, this.file(id));
      } catch {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // gone
        }
        return fail(500, 'store_error', 'store error', true);
      }
      const image = sniffImage(head);
      // One rule for `type` everywhere: an image's sniffed type, else the declared type, except that a declared
      // image type on a file that is not one is recorded as octet-stream (nothing downstream is told otherwise).
      const recorded = image === null && /^image\//i.test(declared) ? 'application/octet-stream' : declared;
      const row: AttachmentRow = {
        id,
        by: username,
        name,
        size,
        declared_type: recorded,
        image_type: image,
        sha256: r.sha256,
        state: 'staged',
        host: null,
        session_id: null,
        ref_kind: null,
        ref_id: null,
        created_at: this.iso(),
        sent_at: null,
        fetched_at: null,
      };
      this.d.store.addAttachment(row);
      this.d.log(`attachment: ${id8} uploaded ${size} bytes ${image ?? 'file'} by ${logSafe(username)}`);
      reply(201, { attachment: { id, name, size, type: Attachments.typeOf(row), sha256: r.sha256, image: image !== null } });
    });
  }

  private remove(r: AttachmentRow, why: string): void {
    this.d.store.deleteAttachment(r.id);
    try {
      fs.unlinkSync(this.file(r.id));
    } catch {
      // gone
    }
    this.d.log(`attachment: ${r.id.slice(0, 8)} deleted (${why})`);
  }

  /** `DELETE /api/attachments/<id>`: a staged one of this person. */
  delete(id: string, username: string): Reply {
    const r = UUID_RE.test(id) ? this.d.store.getAttachment(id) : null;
    if (!r || r.by !== username) return { status: 404, body: { error: 'not_found' } };
    if (r.state !== 'staged') return { status: 409, body: { error: 'not_staged' } };
    this.remove(r, 'removed');
    return { status: 200, body: { ok: true } };
  }

  private serve(r: AttachmentRow, req: http.IncomingMessage, res: http.ServerResponse, inlineImages: boolean): Reply | void {
    const p = this.file(r.id);
    let size: number;
    try {
      const st = fs.statSync(p);
      if (!st.isFile()) return { status: 404, body: { error: 'not_found' } };
      size = st.size;
    } catch {
      return { status: 404, body: { error: 'not_found' } };
    }
    const inline = inlineImages && r.image_type !== null;
    // The name goes only in the encoded filename* parameter; the plain filename is fixed.
    const disp = `${inline ? 'inline' : 'attachment'}; filename="attachment"; filename*=UTF-8''${encodeURIComponent(safeName(r.name))}`;
    sendRanged(req, res, p, size, {
      'Content-Type': inline ? (r.image_type as string) : 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': disp,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, max-age=3600',
      'Referrer-Policy': 'no-referrer',
    });
  }

  /** `GET /api/attachments/<id>/content` (a person). */
  content(id: string, req: http.IncomingMessage, res: http.ServerResponse): Reply | void {
    const r = UUID_RE.test(id) ? this.d.store.getAttachment(id) : null;
    if (!r) return { status: 404, body: { error: 'not_found' } };
    return this.serve(r, req, res, true);
  }

  // ---- sending (15.2) ----

  /**
   * Validates `v` (absent: no attachments) as up to 5 staged attachments of this person and moves them to
   * `sending`, so no other send can take them. The caller binds them on success or releases them.
   */
  reserve(v: unknown, username: string, refKind: string | null = null, refId: string | null = null): Reserved {
    if (v === undefined) return { ok: true, ids: [], line: null };
    const bad: Reserved = { ok: false, reply: { status: 400, body: { error: 'bad_attachments' } } };
    if (!Array.isArray(v) || v.length > ATTACH_PER_SEND) return bad;
    if (v.length === 0) return { ok: true, ids: [], line: null };
    if (!v.every((x) => typeof x === 'string' && UUID_RE.test(x)) || new Set(v).size !== v.length) return bad;
    const ids = v as string[];
    const rows = ids.map((id) => this.d.store.getAttachment(id));
    if (rows.some((r) => !r || r.by !== username || r.state !== 'staged')) return bad;
    if (!this.d.store.reserveAttachments(ids, username, refKind, refId)) return bad;
    return { ok: true, ids, line: attachmentLine((rows as AttachmentRow[]).map((r) => r.name)) };
  }

  release(ids: string[]): void {
    if (ids.length) this.d.store.releaseAttachments(ids);
  }

  bind(ids: string[], host: string, sessionId: string, refKind: string, refId: string | null): void {
    if (ids.length === 0) return;
    this.d.store.bindAttachments(ids, host.toLowerCase(), sessionId, refKind, refId, this.iso());
    this.d.log(`attachment: ${ids.map((i) => i.slice(0, 8)).join(' ')} sent to ${logSafe(host)} session ${logSafe(sessionId.slice(0, 8))} (${refKind})`);
    this.d.changed();
  }

  setRef(ids: string[], kind: string, id: string): void {
    if (ids.length) this.d.store.setAttachmentsRef(ids, kind, id);
  }

  // ---- fetching (15.3, a host token) ----

  private hostRow(host: string, id: string, sessionId: string | null): AttachmentRow | null {
    const r = UUID_RE.test(id) ? this.d.store.getAttachment(id) : null;
    if (!r || r.state !== 'bound' || r.host !== host || sessionId === null || r.session_id !== sessionId) return null;
    return r;
  }

  /** `GET /hooks/attachments?session_id=`: bound to that session of this host, oldest first. */
  hookList(host: string, sessionId: string): Reply {
    const items = this.d.store.sessionAttachments(host, sessionId).map((r) => ({
      id: r.id,
      name: r.name,
      size: r.size,
      type: Attachments.typeOf(r),
      sha256: r.sha256,
      image: r.image_type !== null,
      fetched_at: r.fetched_at,
      sent_at: r.sent_at,
    }));
    return { status: 200, body: { attachments: items } };
  }

  /** `GET /hooks/attachments/<id>/content?session_id=`: the bytes, by range. */
  hookContent(host: string, id: string, sessionId: string | null, req: http.IncomingMessage, res: http.ServerResponse): Reply | void {
    const r = this.hostRow(host, id, sessionId);
    if (!r) return { status: 404, body: { error: 'not_found' } };
    return this.serve(r, req, res, false);
  }

  /** `POST /hooks/attachments/<id>/fetched` `{"session_id"}`: the first time the session saved it. */
  hookFetched(host: string, id: string, raw: string): Reply {
    let sessionId: string | null = null;
    try {
      const o = JSON.parse(raw) as Obj;
      if (o && typeof o === 'object' && typeof o.session_id === 'string') sessionId = o.session_id;
    } catch {
      return { status: 400, body: { error: 'bad_request' } };
    }
    const r = this.hostRow(host, id, sessionId);
    if (!r) return { status: 404, body: { error: 'not_found' } };
    if (this.d.store.markAttachmentFetched(r.id, this.iso())) {
      this.d.log(`attachment: ${r.id.slice(0, 8)} fetched by ${logSafe(host)} session ${logSafe((sessionId as string).slice(0, 8))}`);
      this.d.event(r.id);
      this.d.changed();
    }
    return { status: 200, body: { ok: true, fetched_at: this.d.store.getAttachment(r.id)!.fetched_at } };
  }

  // ---- keeping ----

  /** Staged ones after an hour, every one after 7 days: the row and the bytes. */
  prune(): void {
    const t = this.d.now();
    const rows = this.d.store.expiredAttachments(new Date(t - STAGED_MS).toISOString(), new Date(t - ATTACH_KEEP_MS).toISOString());
    for (const r of rows) {
      // A send under way keeps its own (it binds or releases them in a moment) unless it is 7 days old.
      if (r.state === 'sending' && Date.parse(r.created_at) > t - ATTACH_KEEP_MS) continue;
      this.remove(r, r.state === 'staged' && Date.parse(r.created_at) > t - ATTACH_KEEP_MS ? 'unused' : 'expired');
    }
    if (rows.some((r) => r.state === 'bound')) this.d.changed();
  }
}
