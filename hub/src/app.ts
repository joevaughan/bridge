import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { Store } from './db';
import {
  Session,
  HostSeen,
  PING_EVENT,
  applyEvent,
  dismissSession,
  isDropped,
  visibleSessions,
  waitingSessions,
  countSessions,
  excerpt,
} from './state';

export interface AppOptions {
  port: number;
  dataDir: string;
  token?: string;
  readToken?: string;
  /** Test/demo only: accept X-Bridge-Time as the event time. */
  allowBackdate?: boolean;
  publicDir?: string;
  /** Receives one line per intake event. Defaults to console.log. */
  log?: (line: string) => void;
  /** Injectable clock for tests. */
  now?: () => number;
}

export interface RunningApp {
  port: number;
  close(): Promise<void>;
}

const BODY_LIMIT = 1024 * 1024;
const HEARTBEAT_MS = 20_000;
const TICK_MS = 30_000;
const PRUNE_MS = 60 * 60 * 1000;
const BROADCAST_DELAY_MS = 100;
const COOKIE = 'bridge_read';
/** Required on page actions. A cross-site form or simple fetch cannot set it, so it stops CSRF. */
const ACTION_HEADER = 'x-bridge-action';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
};

const SEC_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

function digest(s: string): Buffer {
  return crypto.createHash('sha256').update(s).digest();
}

/** Constant-time string comparison (both sides hashed to equal length). */
export function safeEqual(a: string, b: string): boolean {
  return crypto.timingSafeEqual(digest(a), digest(b));
}

function bearer(req: http.IncomingMessage): string {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return '';
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1].trim() : '';
}

function cookieValue(req: http.IncomingMessage, name: string): string {
  const h = req.headers.cookie;
  if (typeof h !== 'string') return '';
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return '';
      }
    }
  }
  return '';
}

function clean(v: string | string[] | undefined, max: number): string {
  const s = Array.isArray(v) ? v[0] : v;
  if (typeof s !== 'string') return '';
  return s.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, '').trim().slice(0, max);
}

function empty(res: http.ServerResponse, code: number, extra: Record<string, string> = {}): void {
  res.writeHead(code, { 'Content-Length': '0', 'Cache-Control': 'no-store', ...extra });
  res.end();
}

function json(res: http.ServerResponse, code: number, body: unknown): void {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(data.length),
    'Cache-Control': 'no-store',
    ...SEC_HEADERS,
  });
  res.end(data);
}

function logSafe(s: string): string {
  return s.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, '?').slice(0, 80);
}

export function startApp(opts: AppOptions): Promise<RunningApp> {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((l: string) => console.log(l));
  const publicDir = path.resolve(opts.publicDir ?? path.join(__dirname, '..', 'public'));
  const store = new Store(opts.dataDir);
  const sessions = new Map<string, Session>();
  for (const s of store.loadSessions()) sessions.set(s.id, s);
  const hosts = new Map<string, HostSeen>();
  for (const h of store.loadHosts()) hosts.set(h.host, h);

  function hostList(): HostSeen[] {
    return [...hosts.values()].sort((a, b) => a.host.localeCompare(b.host));
  }

  function seen(host: string, ts: string, kind: HostSeen['last_kind']): void {
    const h: HostSeen = { host, last_seen: ts, last_kind: kind };
    hosts.set(host, h);
    store.saveHost(h);
  }

  const clients = new Set<http.ServerResponse>();
  let lastBroadcast = '';
  let broadcastTimer: NodeJS.Timeout | undefined;

  function dropAndPrune(): void {
    const t = now();
    for (const [id, s] of sessions) if (isDropped(s, t)) sessions.delete(id);
    store.prune(t);
  }
  dropAndPrune();

  function statePayload(): string {
    const list = visibleSessions(sessions.values(), now());
    const c = countSessions(list);
    return JSON.stringify({ blocking: c.blocking, yourTurn: c.yourTurn, working: c.working, sessions: list, hosts: hostList() });
  }

  function sendState(res: http.ServerResponse, payload: string): void {
    res.write(`event: state\ndata: ${payload}\n\n`);
  }

  function broadcast(): void {
    broadcastTimer = undefined;
    const payload = statePayload();
    lastBroadcast = payload;
    for (const c of clients) sendState(c, payload);
  }

  function scheduleBroadcast(): void {
    if (clients.size === 0 || broadcastTimer) return;
    broadcastTimer = setTimeout(broadcast, BROADCAST_DELAY_MS);
  }

  // Time-based changes (stale, ended drop) happen without events.
  const tickTimer = setInterval(() => {
    for (const [id, s] of sessions) if (isDropped(s, now())) sessions.delete(id);
    if (clients.size > 0 && statePayload() !== lastBroadcast) broadcast();
  }, TICK_MS);
  const pruneTimer = setInterval(dropAndPrune, PRUNE_MS);
  const heartbeatTimer = setInterval(() => {
    for (const c of clients) c.write(': heartbeat\n\n');
  }, HEARTBEAT_MS);
  for (const t of [tickTimer, pruneTimer, heartbeatTimer]) t.unref();

  // ---- Intake -------------------------------------------------------------

  function handleIntake(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (req.method !== 'POST') {
      req.resume();
      return empty(res, 405, { Allow: 'POST' });
    }
    if (opts.token) {
      if (!safeEqual(bearer(req), opts.token)) {
        req.resume();
        return empty(res, 401);
      }
    }
    const host = clean(req.headers['x-bridge-host'], 64);
    if (!host) {
      req.resume();
      return empty(res, 400);
    }
    const label = clean(req.headers['x-bridge-label'], 120);
    let eventTime = '';
    if (opts.allowBackdate) {
      const bt = clean(req.headers['x-bridge-time'], 40);
      const ms = bt ? Date.parse(bt) : NaN;
      if (Number.isFinite(ms)) eventTime = new Date(ms).toISOString();
    }
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > BODY_LIMIT) {
      req.resume();
      return empty(res, 413, { Connection: 'close' });
    }

    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      size += chunk.length;
      if (size > BODY_LIMIT) {
        aborted = true;
        chunks.length = 0;
        empty(res, 413, { Connection: 'close' });
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => {
      aborted = true;
    });
    req.on('end', () => {
      if (aborted) return;
      let raw = '';
      let ev: unknown;
      try {
        raw = Buffer.concat(chunks).toString('utf8');
        ev = JSON.parse(raw);
      } catch {
        return empty(res, 400);
      }
      if (typeof ev !== 'object' || ev === null || Array.isArray(ev)) return empty(res, 400);
      if ((ev as Record<string, unknown>).hook_event_name === PING_EVENT) {
        // End-to-end check from bridge_hooks.py status: the host is alive; no session, no event row.
        const ts = eventTime || new Date(now()).toISOString();
        try {
          seen(host, ts, 'ping');
          scheduleBroadcast();
        } catch (e) {
          log(`intake error: ${(e as Error).message}`);
        }
        empty(res, 200);
        log(`${ts} ${logSafe(host)} ${PING_EVENT}`);
        return;
      }
      if (
        typeof (ev as Record<string, unknown>).session_id !== 'string' ||
        (ev as Record<string, unknown>).session_id === '' ||
        ((ev as Record<string, unknown>).session_id as string).length > 200 ||
        typeof (ev as Record<string, unknown>).hook_event_name !== 'string' ||
        (ev as Record<string, unknown>).hook_event_name === ''
      ) {
        return empty(res, 400);
      }
      const obj = ev as Record<string, unknown>;
      let line = '';
      try {
        const ts = eventTime || new Date(now()).toISOString();
        const id = obj.session_id as string;
        const name = (obj.hook_event_name as string).slice(0, 100);
        const prev = sessions.get(id);
        const next = applyEvent(prev, { host, label }, obj, ts);
        sessions.set(id, next);
        store.saveSession(next);
        store.saveEvent(ts, id, host, name, raw);
        seen(host, ts, 'event');
        line = `${ts} ${logSafe(host)} ${logSafe(next.label || next.project || id.slice(0, 8))} ${logSafe(name)} -> ${next.status}`;
        scheduleBroadcast();
      } catch (e) {
        log(`intake error: ${(e as Error).message}`);
      }
      // Always an empty 200: never a body (a JSON body would be read as a hook decision).
      empty(res, 200);
      if (line) log(line);
    });
  }

  // ---- Read side ------------------------------------------------------------

  /** Returns true when the request may proceed. Handles ?token= -> cookie. */
  function readAuth(req: http.IncomingMessage, res: http.ServerResponse, url: URL): boolean {
    if (!opts.readToken) return true;
    const rt = opts.readToken;
    const q = url.searchParams.get('token');
    if (q !== null && safeEqual(q, rt)) {
      res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(rt)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`);
      return true;
    }
    if (safeEqual(bearer(req), rt)) return true;
    if (safeEqual(cookieValue(req, COOKIE), rt)) return true;
    return false;
  }

  // ---- Page actions -----------------------------------------------------------

  /** POST /api/sessions/<id>/dismiss: end a stuck session by hand. Same auth as reading. */
  function handleDismiss(req: http.IncomingMessage, res: http.ServerResponse, url: URL, rawId: string): void {
    req.resume();
    if (req.method !== 'POST') return empty(res, 405, { Allow: 'POST' });
    if (!readAuth(req, res, url)) return json(res, 401, { error: 'unauthorized' });
    if (clean(req.headers[ACTION_HEADER], 40) !== 'dismiss') return json(res, 403, { error: 'missing X-Bridge-Action: dismiss' });
    let id: string;
    try {
      id = decodeURIComponent(rawId);
    } catch {
      return empty(res, 400);
    }
    const prev = sessions.get(id);
    if (!prev || isDropped(prev, now())) return json(res, 404, { error: 'no such session' });
    if (prev.status === 'ended') return json(res, 200, { ok: true, changed: false });
    const ts = new Date(now()).toISOString();
    try {
      const next = dismissSession(prev, ts);
      sessions.set(id, next);
      store.saveSession(next);
      store.saveEvent(ts, id, next.host, 'BridgeDismiss', '{"by":"page"}');
      scheduleBroadcast();
      log(`${ts} ${logSafe(next.host)} ${logSafe(next.label || next.project || id.slice(0, 8))} BridgeDismiss -> ended`);
    } catch (e) {
      log(`dismiss error: ${(e as Error).message}`);
      return json(res, 500, { error: 'dismiss failed' });
    }
    return json(res, 200, { ok: true, changed: true });
  }

  function handleEvents(req: http.IncomingMessage, res: http.ServerResponse): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...SEC_HEADERS,
    });
    res.write('retry: 3000\n\n');
    clients.add(res);
    const payload = statePayload();
    lastBroadcast = payload;
    sendState(res, payload);
    req.on('close', () => clients.delete(res));
  }

  function serveStatic(pathname: string, res: http.ServerResponse): void {
    let rel: string;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      return empty(res, 400);
    }
    if (rel.includes('\0')) return empty(res, 400);
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.resolve(publicDir, '.' + path.sep + rel.replace(/^\/+/, ''));
    if (file !== publicDir && !file.startsWith(publicDir + path.sep)) return empty(res, 404);
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) return empty(res, 404);
      const type = MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': type,
        'Content-Length': String(st.size),
        'Cache-Control': 'no-cache',
        ...SEC_HEADERS,
      });
      const stream = fs.createReadStream(file);
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    });
  }

  function handler(req: http.IncomingMessage, res: http.ServerResponse): void {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://bridge.local');
    } catch {
      return empty(res, 400);
    }
    const p = url.pathname;

    if (p === '/hooks/claude') return handleIntake(req, res);
    const dm = /^\/api\/sessions\/([^/]{1,600})\/dismiss$/.exec(p);
    if (dm) return handleDismiss(req, res, url, dm[1]);

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      req.resume();
      return empty(res, 405, { Allow: 'GET, HEAD' });
    }
    if (p === '/healthz') return json(res, 200, { ok: true });

    if (!readAuth(req, res, url)) {
      return json(res, 401, { error: 'unauthorized' });
    }
    // Once a valid ?token= has set the cookie, send the browser to the clean URL.
    if (opts.readToken && url.searchParams.has('token') && !p.startsWith('/api/')) {
      url.searchParams.delete('token');
      const loc = url.pathname + (url.search || '');
      const setCookie = res.getHeader('Set-Cookie');
      return empty(res, 302, { Location: loc, ...(setCookie ? { 'Set-Cookie': String(setCookie) } : {}) });
    }

    if (p === '/api/sessions') {
      return json(res, 200, { sessions: visibleSessions(sessions.values(), now()) });
    }
    if (p === '/api/waiting') {
      const list = waitingSessions(sessions.values(), now());
      const c = countSessions(list);
      return json(res, 200, { blocking: c.blocking, yourTurn: c.yourTurn, sessions: list });
    }
    if (p === '/api/hosts') return json(res, 200, { hosts: hostList() });
    if (p === '/api/events') return handleEvents(req, res);
    if (p.startsWith('/api/')) return empty(res, 404);
    return serveStatic(p, res);
  }

  const server = http.createServer(handler);
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.on('clientError', (_err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });

  let closed = false;
  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    clearInterval(tickTimer);
    clearInterval(pruneTimer);
    clearInterval(heartbeatTimer);
    if (broadcastTimer) clearTimeout(broadcastTimer);
    for (const c of clients) {
      try {
        c.end();
      } catch {
        /* ignore */
      }
    }
    clients.clear();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    store.close();
  }

  return new Promise((resolve, reject) => {
    server.once('error', (e) => {
      store.close();
      reject(e);
    });
    server.listen(opts.port, () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : opts.port;
      resolve({ port, close });
    });
  });
}

export { excerpt };
