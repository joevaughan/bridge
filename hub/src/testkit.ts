// Helpers shared by the phase 1 tests. Not part of the server.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import assert from 'node:assert/strict';
import { startApp, AppOptions } from './app';
import type { Timers } from './registry-loader';

export function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-test-'));
}

export async function boot(extra: Partial<AppOptions> = {}, dataDir = tmp()) {
  const app = await startApp({ port: 0, dataDir, log: () => {}, uiDir: path.join(dataDir, 'no-ui'), ...extra });
  return { app, dataDir, base: `http://127.0.0.1:${app.port}` };
}

export function post(base: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(base + '/hooks/claude', {
    method: 'POST',
    headers: { 'X-Bridge-Host': 'pyra', 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

export const E = (session_id: string, hook_event_name: string, extra: Record<string, unknown> = {}) => ({
  session_id, hook_event_name, cwd: '/home/joe/lattice', ...extra,
});

export async function getJson(base: string, p: string, headers: Record<string, string> = {}): Promise<any> {
  const r = await fetch(base + p, { headers });
  assert.equal(r.status, 200, `${p} -> ${r.status}`);
  return r.json();
}

/** Reads SSE frames until `onEvent` returns true (or 5 s pass). */
export async function readSse(
  base: string,
  onEvent: (name: string, data: any) => boolean,
  headers: Record<string, string> = {},
  opened?: () => void,
): Promise<void> {
  const ac = new AbortController();
  const res = await fetch(base + '/api/events', { signal: ac.signal, headers });
  assert.equal(res.status, 200);
  opened?.();
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const timeout = setTimeout(() => ac.abort(), 5000);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const name = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (name && data && onEvent(name, JSON.parse(data))) {
          ac.abort();
          return;
        }
      }
    }
  } catch (e) {
    if ((e as Error).name !== 'AbortError') throw e;
  } finally {
    clearTimeout(timeout);
  }
}

export const REGISTRY_YAML = `
version: 1
workspaces:
  - id: drveoj
    name: DrVeoj
  - id: studio
    name: Studio
projects:
  - id: lattice
    name: Lattice
    workspace: drveoj
    colour: "#A3E635"
    paths:
      - { host: pyra, path: /home/joe/src/lattice }
      - { host: fyre, path: 'E:\\src\\veoj\\lattice' }
  - id: sparks
    name: Sparks & Shrapnel
    workspace: studio
    colour: "#E879F9"
    paths:
      - { path: /home/joe/lattice }
`;

export class FakeTimers implements Timers {
  fns: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  setInterval(fn: () => void, ms: number) {
    const t = { fn, ms, live: true };
    this.fns.push(t);
    return t;
  }
  clearInterval(h: unknown) {
    (h as { live: boolean }).live = false;
  }
  tick() {
    for (const t of this.fns) if (t.live) t.fn();
  }
}

// ---- 1.3: a signed-in hub, a fake agent and a fake browser ------------------------

import * as http from 'node:http';
import { WebSocket } from 'ws';
import type { RawData } from 'ws';
import { startProvider, TestProvider } from './oidc-provider';
import { FakeAgent, FakeAgentOptions } from './fake-agent';
import { TERM_PROTOCOL } from './wire';
import type { SigninEnv } from './auth-config';

export { FakeAgent };

export const LIVE_PUBLIC = 'http://localhost:8700';
const LIVE_HOSTHDR = 'localhost:8700';
export const LIVE_SECRET = 'client-secret-0123456789-abcdefghij';
export const PYRA_TOKEN = 'pyra-token-0123456789abcdefghijkl';
export const FENG_TOKEN = 'feng-token-0123456789abcdefghijkl';
export const SHARED_TOKEN = 'shared-intake-token-0123456789xyz';

export interface HttpRes {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  cookies: string[];
}

/** One HTTP request with full control of Host and cookies. */
export function httpReq(base: string, p: string, o: { method?: string; headers?: Record<string, string>; host?: string; body?: string } = {}): Promise<HttpRes> {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const r = http.request(
      { host: u.hostname, port: u.port, path: p, method: o.method ?? 'GET', headers: { Host: o.host ?? LIVE_HOSTHDR, ...(o.headers ?? {}) } },
      (res) => {
        const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'), cookies }));
      },
    );
    r.on('error', reject);
    if (o.body) r.write(o.body);
    r.end();
  });
}

export async function waitUntil(cond: () => boolean, ms = 5000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('waitUntil timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

export interface LiveCtx {
  app: Awaited<ReturnType<typeof startApp>>;
  base: string;
  dataDir: string;
  prov: TestProvider | null;
  logs: string[];
  /** `__Host-bridge=<id>` of the first signed-in person (empty when sign-in mode is off). */
  cookie: string;
  signIn(): Promise<string>;
  agent(o?: Partial<FakeAgentOptions>): Promise<FakeAgent>;
  browser(o?: Partial<BrowserOptions>): Promise<FakeBrowser>;
  close(): Promise<void>;
}

/**
 * A hub with host tokens for pyra and feng and the shared token, in sign-in mode
 * (with an in-process provider and one person signed in) unless `signin: false`.
 */
export async function startLive(o: { signin?: boolean; app?: Partial<AppOptions>; env?: Partial<SigninEnv>; users?: string } = {}): Promise<LiveCtx> {
  const signin = o.signin !== false;
  const prov = signin ? await startProvider({ clientId: 'bridge', clientSecret: LIVE_SECRET, redirectUris: [LIVE_PUBLIC + '/auth/callback'] }) : null;
  const logs: string[] = [];
  const { app, base, dataDir } = await boot({
    log: (l) => logs.push(l),
    hostTokens: `pyra=${PYRA_TOKEN},feng=${FENG_TOKEN}`,
    token: SHARED_TOKEN,
    oidcTimeoutS: 2,
    oidcBackoffMs: [50],
    ...(prov
      ? {
          signin: {
            PUBLIC_URL: LIVE_PUBLIC,
            OIDC_ISSUER: prov.issuer,
            OIDC_CLIENT_ID: 'bridge',
            OIDC_CLIENT_SECRET: LIVE_SECRET,
            OIDC_ALLOWED_USERS: o.users ?? 'joe',
            ...(o.env ?? {}),
          },
        }
      : {}),
    ...(o.app ?? {}),
  });
  if (prov) await waitUntil(() => logs.some((l) => l.includes('discovery ok')));
  const agents: FakeAgent[] = [];
  const browsers: FakeBrowser[] = [];
  const ctx: LiveCtx = {
    app,
    base,
    dataDir,
    prov,
    logs,
    cookie: '',
    async signIn() {
      const login = await httpReq(base, '/auth/login?return=/');
      assert.equal(login.status, 302, `login: ${login.status}`);
      const flow = login.cookies.find((c) => c.startsWith('__Host-bridge-flow='))!.split(';')[0];
      const auth = await fetch(String(login.headers.location), { redirect: 'manual' });
      const back = new URL(auth.headers.get('location')!);
      const cb = await httpReq(base, back.pathname + back.search, { headers: { Cookie: flow } });
      assert.equal(cb.status, 302, `callback: ${cb.status} ${cb.body}`);
      return cb.cookies.find((c) => c.startsWith('__Host-bridge='))!.split(';')[0];
    },
    async agent(a = {}) {
      const ag = await FakeAgent.connect({ url: base, host: 'pyra', token: PYRA_TOKEN, ...a });
      agents.push(ag);
      // The inventory follows the welcome on the agent's socket; wait until the hub has it.
      const h = (a.host ?? 'pyra').toLowerCase();
      await waitUntil(() => app.live.inventory().hosts.some((x) => x.host === h));
      return ag;
    },
    async browser(b = {}) {
      const br = await FakeBrowser.connect(base, { cookie: ctx.cookie, ...b });
      browsers.push(br);
      return br;
    },
    async close() {
      for (const b of browsers) b.ws.terminate();
      for (const a of agents) a.ws.terminate();
      await app.close();
      await prov?.close();
    },
  };
  if (prov) ctx.cookie = await ctx.signIn();
  return ctx;
}

export interface BrowserOptions {
  cookie: string;
  /** Default LIVE_PUBLIC. `null` sends no Origin. */
  origin: string | null;
  protocol: string | null;
  headers: Record<string, string>;
}

/** A browser's terminal socket (`/api/terminal`). */
export class FakeBrowser {
  readonly received: any[] = [];
  closeCode: number | null = null;
  private readonly waiters: Array<{ pred: (f: any) => boolean; resolve: (f: any) => void }> = [];
  private readonly closeWaiters: Array<() => void> = [];

  constructor(readonly ws: WebSocket) {
    ws.on('message', (d: RawData) => {
      const f = JSON.parse(String(d));
      this.received.push(f);
      for (const w of [...this.waiters]) {
        if (w.pred(f)) {
          this.waiters.splice(this.waiters.indexOf(w), 1);
          w.resolve(f);
        }
      }
    });
    ws.on('close', (code) => {
      this.closeCode = code;
      for (const w of this.closeWaiters.splice(0)) w();
    });
    ws.on('error', () => {});
  }

  static open(base: string, o: Partial<BrowserOptions>): WebSocket {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.cookie) headers.Cookie = o.cookie;
    const origin = o.origin === undefined ? LIVE_PUBLIC : o.origin;
    const protocols = o.protocol === null ? [] : [o.protocol ?? TERM_PROTOCOL];
    return new WebSocket(base.replace(/^http/, 'ws') + '/api/terminal', protocols, { headers, ...(origin !== null ? { origin } : {}) });
  }

  static connect(base: string, o: Partial<BrowserOptions>): Promise<FakeBrowser> {
    const ws = FakeBrowser.open(base, o);
    const b = new FakeBrowser(ws);
    return new Promise((resolve, reject) => {
      ws.once('open', () => resolve(b));
      ws.once('unexpected-response', (_req, res) => reject(new Error(`refused with ${res.statusCode}`)));
      ws.once('error', reject);
    });
  }

  /** The HTTP status of the handshake: 101 when accepted. */
  static status(base: string, o: Partial<BrowserOptions>): Promise<number> {
    const ws = FakeBrowser.open(base, o);
    return new Promise((resolve) => {
      ws.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
        res.resume();
      });
      ws.once('open', () => {
        resolve(101);
        ws.close();
      });
      ws.once('error', () => resolve(0));
    });
  }

  send(frame: unknown): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(typeof frame === 'string' ? frame : JSON.stringify(frame));
  }

  next(pred: (f: any) => boolean, timeoutMs = 5000, from = 0): Promise<any> {
    for (let i = from; i < this.received.length; i++) if (pred(this.received[i])) return Promise.resolve(this.received[i]);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve };
      this.waiters.push(w);
      setTimeout(() => {
        const k = this.waiters.indexOf(w);
        if (k >= 0) {
          this.waiters.splice(k, 1);
          reject(new Error(`fake browser: timed out; got ${JSON.stringify(this.received).slice(0, 300)}`));
        }
      }, timeoutMs).unref();
    });
  }

  closed(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((r) => this.closeWaiters.push(r));
  }

  /** Sends `open` and waits for `opened` (or rejects with the error frame). */
  async openTerm(f: Record<string, unknown>): Promise<any> {
    this.send({ t: 'open', cols: 80, rows: 24, ...f });
    const r = await this.next((x) => x.t === 'opened' || x.t === 'error');
    if (r.t === 'error') throw new Error(`open refused: ${r.code}`);
    return r;
  }
}
