import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { Store, HostAuth, TokenKind } from './db';
import { SigninEnv, SigninConfig, parseSignin, parseHostTokens, HostTokens, safeReturn, isAllowed } from './auth-config';
import { Oidc } from './oidc';
import {
  AuthSessions,
  PendingFlows,
  SESSION_COOKIE,
  FLOW_COOKIE,
  sessionCookie,
  flowCookie,
  clearCookie,
  plainPage,
  escapeHtml,
} from './auth';
import type { AuthSessionRow } from './db';
import { RegistryLoader, LoaderOptions, RegistryState } from './registry-loader';
import { projectFields, ProjectFields } from './registry';
import { Transition, NewTransition, eventTransition, dismissTransition, toItem } from './timeline';
import {
  Session,
  ApiSession,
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
import { Live, LiveTimings, Person } from './live';
import { Decisions, DecideTimings, parseHookRequest, DECIDE_BODY_MAX, DECISION_BODY_MAX } from './decide';
import { AgentTools, ToolTimings, parseReport, parseAsk, reportItem, KINDS, TOOL_BODY_MAX, ANSWER_BODY_MAX } from './tools';
import { isBlocking, isStale, toApi, interruptSession } from './state';
import { Steering, SteerTimings, LAUNCH_BODY_MAX, STEER_BODY_MAX } from './steer';
import { Reviews, ReviewTimings, parseReview, REVIEW_BODY_MAX, REVIEW_EDIT_BODY_MAX, REVIEW_SMALL_BODY_MAX, REVIEW_MEDIA_BODY_MAX } from './review';
import { deriveProjectRole } from './state';
import { Attachments, AttachTimings, joinLine } from './attachments';
import { Control, ControlEnv, ControlTimings, parseControlEnv, CHAT_BODY_MAX, CONTROL_BODY_MAX } from './control';

export interface AppOptions {
  port: number;
  dataDir: string;
  token?: string;
  readToken?: string;
  /** Test/demo only: accept X-Bridge-Time as the event time. */
  allowBackdate?: boolean;
  /** The Phase 0 page, served at /list/. */
  publicDir?: string;
  /** The built Bridge screen, served at /. Default: ../ui/dist next to the compiled server. */
  uiDir?: string;
  /** Where the registry comes from. Default: no registry. */
  registry?: Omit<LoaderOptions, 'onChange' | 'log' | 'now'>;
  /** Receives one line per intake event. Defaults to console.log. */
  log?: (line: string) => void;
  /** Injectable clock for tests. */
  now?: () => number;
  /** BRIDGE_HOST_TOKENS (PHASE1.md section 7): `host=token,...`. */
  hostTokens?: string;
  /** BRIDGE_REQUIRE_TOKEN=1: never run with open intake. With no token configured, every event is refused (401). */
  requireToken?: boolean;
  /** Sign-in settings (PHASE1.md section 5), as found in the environment. Sign-in mode is on when OIDC_ISSUER is set. */
  signin?: SigninEnv;
  /** Tests: timeout of requests to the issuer, seconds (default 10). */
  oidcTimeoutS?: number;
  /** Tests: discovery back-off. */
  oidcBackoffMs?: number[];
  /** How often open event streams are checked against their sign-in session (default 60 s). */
  sessionCheckMs?: number;
  /** Tests: the 1.3 agent and terminal time-outs (PHASE1.md sections 11.6 and 12). */
  liveTimings?: Partial<LiveTimings>;
  /** Tests: the 2.1 long-poll and request time-outs (PHASE2.md section 4). */
  decideTimings?: Partial<DecideTimings>;
  /** Tests: the 2.2 long-poll and question time-outs (PHASE2.md section 9). */
  toolTimings?: Partial<ToolTimings>;
  /** Tests: the 2.3 launch time-outs (PHASE2.md section 16). */
  steerTimings?: Partial<SteerTimings>;
  /** Tests: the 3.1 review long-poll and waiting time-outs (PHASE3.md section 3). */
  reviewTimings?: Partial<ReviewTimings>;
  /** 3.2: the cap on the audio store in bytes (REVIEW_STORE_MAX_GB, read in server.ts; default 20 GiB). */
  reviewStoreMax?: number;
  /** 4.1: the controller's settings (PHASE4.md section 2), as found in the environment. */
  controller?: ControlEnv;
  /** Tests: the 4.1 chat and mark time-outs. */
  controlTimings?: Partial<ControlTimings>;
  /** Tests: the 4.1b upload idle time-out. */
  attachTimings?: Partial<AttachTimings>;
}

export interface RunningApp {
  port: number;
  close(): Promise<void>;
  /** 1.3: agents and terminals (read by tests and diagnostics). */
  live: Live;
  /** 2.1: pending tool requests (read by tests). */
  decisions: Decisions;
  /** 2.2: questions and reports (read by tests). */
  tools: AgentTools;
  /** 2.3: launches and steering (read by tests). */
  steering: Steering;
  /** 3.1: text reviews (read by tests). */
  reviews: Reviews;
  /** 4.1: the controller, or null when it is off. */
  control: Control | null;
  /** 4.1b: attachments. */
  attachments: Attachments;
}

const BODY_LIMIT = 1024 * 1024;
const HEARTBEAT_MS = 20_000;
const TICK_MS = 30_000;
const PRUNE_MS = 60 * 60 * 1000;
const BROADCAST_DELAY_MS = 100;
const COOKIE = 'bridge_read';
/** Required on page actions. A cross-site form or simple fetch cannot set it, so it stops CSRF. */
const ACTION_HEADER = 'x-bridge-action';
const SESSION_CHECK_MS = 60_000;
const UNAUTHORIZED = { error: 'unauthorized', login: '/auth/login' };

const SIGN_IN_REQUIRED = { error: 'sign_in_required' };
const TRANSCRIPT_RE = /^\/api\/sessions\/([^/]{1,600})\/transcript$/;
const TRANSCRIPT_DEFAULT = 100;
const TRANSCRIPT_MAX = 200;
const DECISION_RE = /^\/api\/requests\/([^/]{1,100})\/decision$/;
const DECIDE_RE = /^\/hooks\/decide(?:\/([A-Za-z0-9_-]{1,64})(\/gone)?)?$/;
const ASK_HOOK_RE = /^\/hooks\/ask(?:\/([A-Za-z0-9-]{1,64})(\/gone)?)?$/;
const ANSWER_RE = /^\/api\/asks\/([^/]{1,100})\/answer$/;
const READ_RE = /^\/api\/reports\/([^/]{1,100})\/read$/;
const REPORT_DISMISS_RE = /^\/api\/reports\/([^/]{1,100})\/dismiss$/;
const LAUNCH_TRUST_RE = /^\/api\/launches\/([^/]{1,100})\/trust$/;
const STEER_RE = /^\/api\/sessions\/([^/]{1,600})\/(prompt|interrupt|end|mode)$/;
const HOST_FOLDERS_RE = /^\/api\/hosts\/([A-Za-z0-9._-]{1,64})\/(folders|dirs)$/;
const REVIEW_HOOK_RE = /^\/hooks\/review(?:\/([A-Za-z0-9-]{1,64})(\/gone|\/file|\/files\/([0-9]{1,2})\/content)?)?$/;
const REVIEW_API_RE = /^\/api\/reviews\/([^/]{1,100})(?:\/(verdict|dismiss|comments|files|edits)(?:\/([^/]{1,100})(?:\/(audio|media))?)?)?$/;
/** Every request but an audio upload must have arrived whole within this (it was the server's requestTimeout). */
const REQUEST_ARRIVE_MS = 30_000;
/** 4.1 (PHASE4.md section 3): the controller's routes. */
const CONTROL_SESSION_RE = /^\/control\/sessions\/([^/]{1,600})(?:\/(prompt|interrupt))?$/;
const CONTROL_QUESTION_RE = /^\/control\/questions\/([^/]{1,100})(?:\/(answer))?$/;
/** 4.1b (PHASE4.md 15). */
const ATTACH_API_RE = /^\/api\/attachments\/([^/]{1,100})(\/content)?$/;
const ATTACH_HOOK_RE = /^\/hooks\/attachments(?:\/([^/]{1,100})\/(content|fetched))?$/;
/** Which request lifts the 30 s deadline once it is accepted (an upload streaming its body). */
const deadlines = new WeakMap<http.IncomingMessage, () => void>();
const REVIEWS_DEFAULT = 50;
const REVIEWS_MAX = 200;
const REPORTS_DEFAULT = 50;
const REPORTS_MAX = 200;
const TERMINAL_LOG_DEFAULT = 50;
const TERMINAL_LOG_MAX = 500;

/** A non-negative integer query parameter: undefined when absent, null when malformed or repeated. */
function intParam(url: URL, name: string): number | undefined | null {
  const all = url.searchParams.getAll(name);
  if (all.length === 0) return undefined;
  if (all.length > 1 || !/^\d{1,15}$/.test(all[0])) return null;
  return Number(all[0]);
}

const TIMELINE_DEFAULT = 50;
const TIMELINE_MAX = 200;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const SEC_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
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

/**
 * 408 and the connection closed if the request has not arrived whole within `ms`: what the server's
 * requestTimeout did before 3.2 needed one request (an audio upload) to be allowed longer.
 */
function arriveWithin(req: http.IncomingMessage, res: http.ServerResponse, ms: number): () => void {
  if (req.complete) return () => {};
  const t = setTimeout(() => {
    if (req.complete) return;
    if (!res.headersSent) {
      res.writeHead(408, { 'Content-Length': '0', Connection: 'close' });
      res.end(() => req.socket?.destroy());
    } else req.socket?.destroy();
  }, ms);
  t.unref();
  const clear = () => clearTimeout(t);
  req.once('end', clear);
  req.once('close', clear);
  res.once('close', clear);
  return clear;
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

function text(res: http.ServerResponse, code: number, body: string, extra: Record<string, string> = {}): void {
  const data = Buffer.from(body.endsWith('\n') ? body : body + '\n');
  res.writeHead(code, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': String(data.length),
    'Cache-Control': 'no-store',
    ...SEC_HEADERS,
    ...extra,
  });
  res.end(data);
}

function html(res: http.ServerResponse, code: number, body: string, extra: Record<string, string> = {}): void {
  const data = Buffer.from(body);
  res.writeHead(code, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(data.length),
    'Cache-Control': 'no-store',
    ...SEC_HEADERS,
    ...extra,
  });
  res.end(data);
}

/** Who is asking, in sign-in mode. */
type Who = { kind: 'person'; row: AuthSessionRow } | { kind: 'host'; host: string } | null;

function logSafe(s: string): string {
  return s.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, '?').slice(0, 80);
}

export function startApp(opts: AppOptions): Promise<RunningApp> {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((l: string) => console.log(l));
  const publicDir = path.resolve(opts.publicDir ?? path.join(__dirname, '..', 'public'));
  const uiDir = path.resolve(opts.uiDir ?? path.join(__dirname, '..', 'ui', 'dist'));
  const store = new Store(opts.dataDir);
  const sessions = new Map<string, Session>();
  for (const s of store.loadSessions()) sessions.set(s.id, s);
  const hosts = new Map<string, HostSeen>();
  for (const h of store.loadHosts()) hosts.set(h.host, h);
  const hostAuth = new Map<string, Omit<HostAuth, 'host'>>();
  for (const a of store.loadHostAuth()) hostAuth.set(a.host, { token: a.token, shared_uses: a.shared_uses });

  // ---- 1.2 settings (PHASE1.md sections 5 and 7) ----------------------------
  const signinSettings = parseSignin(opts.signin ?? {});
  const hostTokensParse = parseHostTokens(opts.hostTokens);
  const hostTokens: HostTokens | null = hostTokensParse.state === 'ok' ? hostTokensParse.tokens : null;
  /** Phase 0 development mode: no host tokens and no shared token. An invalid BRIDGE_HOST_TOKENS never opens intake. */
  const intakeOpen = hostTokensParse.state === 'unset' && !opts.token && !opts.requireToken;
  if (opts.requireToken && hostTokensParse.state === 'unset' && !opts.token) {
    log('config: BRIDGE_REQUIRE_TOKEN is set but neither BRIDGE_HOST_TOKENS nor BRIDGE_TOKEN is; intake refuses every event');
  }
  let mode: 'off' | 'on' | 'broken' = signinSettings.mode;
  let brokenReason = signinSettings.mode === 'broken' ? signinSettings.reason : '';
  if (hostTokensParse.state === 'invalid') {
    log(
      `config: ${hostTokensParse.reason}; host tokens are not accepted${opts.token ? ' (the shared BRIDGE_TOKEN still is)' : ', and with no BRIDGE_TOKEN intake refuses every event'}`,
    );
    if (mode === 'on') {
      mode = 'broken';
      brokenReason = hostTokensParse.reason;
    }
  }
  const cfg: SigninConfig | null = signinSettings.mode === 'on' && mode === 'on' ? signinSettings.config : null;
  /** `/api/hosts` gains `token` (and `shared_uses`) only once the 1.2 settings are in use, so 1.1 output is unchanged. */
  const exposeTokenKind = mode !== 'off' || hostTokensParse.state !== 'unset';
  if (mode === 'broken') {
    log(`sign-in: FAILING CLOSED: ${brokenReason}. Pages and /api/* answer 503; hook intake and /healthz keep working.`);
  }
  if (mode !== 'off') {
    if (intakeOpen) log('sign-in: WARNING: hook intake is open (neither BRIDGE_HOST_TOKENS nor BRIDGE_TOKEN is set); for development only');
    if (opts.readToken) log('sign-in: BRIDGE_READ_TOKEN is set but ignored in sign-in mode');
  }
  const authSessions = new AuthSessions(store, now);
  const flows = new PendingFlows(now);
  const oidc: Oidc | null = cfg
    ? new Oidc({
        issuer: cfg.issuer,
        clientId: cfg.clientId,
        clientSecret: cfg.clientSecret,
        redirectUri: `${cfg.publicUrl}/auth/callback`,
        postLogoutRedirectUri: `${cfg.publicUrl}/auth/signed-out`,
        allowInsecure: cfg.insecureIssuer,
        log,
        timeoutS: opts.oidcTimeoutS,
        backoffMs: opts.oidcBackoffMs,
      })
    : null;

  // The registry: read at start (a file at once, GitHub in the background) and kept fresh.
  const loader = new RegistryLoader({
    ...(opts.registry ?? {}),
    now,
    log,
    onChange: () => broadcastRegistry(),
  });
  const registryState = (): RegistryState => loader.state;

  type FullSession = ApiSession & ProjectFields;

  /**
   * Section 1.2: resolved when a session leaves the hub, never stored.
   * 1.3: `terminal` and `transcript` are added only once an agent has connected, so 1.2 output is unchanged otherwise.
   */
  function decorate(list: ApiSession[], person = false): FullSession[] {
    const reg = registryState().registry;
    const base = !live.everConnected
      ? list.map((s) => ({ ...s, ...projectFields(reg, s) }))
      : list.map((s) => ({ ...s, ...projectFields(reg, s), ...live.sessionLinks(s) }));
    // 2.2: a session needing you (a pending question, or an unread blocked report) carries the
    // text-free `needs_you: true` for every reader. A host token (agent-shell counts by status) also
    // sees its status as `needs_input`; the stored hook status, and `detail`, are untouched.
    const needs = (s: ApiSession) => (tools.anyNeeds && tools.needsYou(s.id, s.host)) || (reviews.anyPending && reviews.needsYou(s.id, s.host));
    if (!person) {
      // 2.3: a host token (agent-shell) sees an interrupted session as `done`: ready for you, not blocking, not working.
      return base.map((s) => {
        if (needs(s)) {
          // 4.1: `bridge_need` says why, as one word and no text, so agent-shell can say
          // "has a question", "has something to review" or "is blocked" aloud.
          const k = (tools.anyNeeds ? tools.needKind(s.id, s.host) : null) ?? 'review';
          return { ...s, status: 'needs_input' as const, needs_you: true, bridge_need: k };
        }
        if (s.status === 'interrupted') return { ...s, status: 'done' as const };
        return s;
      });
    }
    // 2.1: `request` only while one is shown, and only ever for a signed-in person (never a host token).
    // 2.2: likewise `ask` (a pending question) and `report` (the latest report).
    if (!decisions.any && !tools.anyFields && !tools.anyNeeds && !steering.anyPanes && !reviews.anyPending && !control && !attachments.anyRecent()) return base;
    // 4.1: each session's latest controller-answered question (24 h), looked up once per call.
    const answered = control ? control.answeredBySession() : null;
    // 4.1b: each session's recent attachments (24 h, at most 5), for a person only.
    const recent = attachments.recentBySession();
    return base.map((s) => {
      const request = decisions.any ? decisions.requestFor(s.id, s.host) : undefined;
      const f = tools.anyFields ? tools.fieldsFor(s.id, s.host) : {};
      const n = needs(s);
      // 2.3: `steer: true` when the host can steer and the hub holds the session's pane.
      const st = steering.anyPanes && steering.sessionSteer(s);
      // 3.1: `review` (the oldest pending one) and `reviews_pending`, for a person only.
      const rv = reviews.anyPending ? reviews.fieldsFor(s.id, s.host) : {};
      // 4.1: `controller: true` (its own session) and `started_by: "controller"`, for a person only.
      const cf = control ? control.fieldsFor(s, answered!) : {};
      const ar = recent.get(s.host.toLowerCase() + '\u0000' + s.id);
      return n || request || f.ask || f.report || st || rv.review || control || ar
        ? {
            ...s,
            ...(n ? { needs_you: true } : {}),
            ...(request ? { request } : {}),
            ...(f.ask ? { ask: f.ask } : {}),
            ...(f.report ? { report: f.report } : {}),
            ...(st ? { steer: true } : {}),
            ...(rv.review ? { review: rv.review, reviews_pending: rv.reviews_pending } : {}),
            ...cf,
            ...(ar ? { attachments_recent: ar } : {}),
          }
        : s;
    });
  }

  function hostList(person = false): HostSeen[] {
    const list = [...hosts.values()].sort((a, b) => a.host.localeCompare(b.host));
    const withAuth = exposeTokenKind ? list.map((h) => ({ ...h, ...(hostAuth.get(h.host) ?? { token: 'none', shared_uses: 0 }) })) : list;
    // 1.3: `agent` only for hosts whose agent has connected since the hub started.
    if (!live.everConnected) return withAuth;
    return withAuth.map((h) => {
      const agent = live.agentInfo(h.host);
      // 2.3, for a person only: `can` and `launch` when the host's connected agent has the launch or steer cap,
      // and then also `agent.platform` (fyre: so the screen need not guess Windows from the roots).
      const extra = person ? steering.hostFields(h.host) : {};
      if (!agent) return h;
      const platform = extra.can ? steering.platformOf(h.host) : undefined;
      return { ...h, agent: platform ? { ...agent, platform } : agent, ...extra };
    });
  }

  function seen(host: string, ts: string, kind: HostSeen['last_kind'], token: TokenKind = 'none'): void {
    const h: HostSeen = { host, last_seen: ts, last_kind: kind };
    const prev = hostAuth.get(host);
    const a = { token, shared_uses: (prev?.shared_uses ?? 0) + (token === 'shared' ? 1 : 0) };
    hosts.set(host, h);
    hostAuth.set(host, a);
    store.saveHost(h, a);
  }

  // ---- 1.3: host agents and terminals (PHASE1.md section 12) ----------------------
  const live = new Live({
    log,
    now,
    store,
    hostTokens,
    sharedToken: opts.token,
    publicUrl: cfg ? cfg.publicUrl : null,
    broken: mode === 'broken',
    person: (req): Person | null => {
      if (!cfg) return null;
      const sid = cookieValue(req, SESSION_COOKIE);
      const row = sid ? authSessions.lookup(sid) : null;
      return row ? { hash: row.hash, sub: row.sub, username: row.username || row.sub } : null;
    },
    personAlive: (hash) => authSessions.byHash(hash, false) !== null,
    session: (id) => {
      const s = sessions.get(id);
      return s && !isDropped(s, now()) ? s : undefined;
    },
    changed: () => scheduleBroadcast(),
    timings: opts.liveTimings,
    launchFrame: (host, f) => steering.onLaunchFrame(host, f),
    hostState: (host, connected) => steering.onHostState(host, connected),
  });

  // ---- 2.1: pending tool requests (PHASE2.md section 4) ----------------------------
  const decisions = new Decisions({ store, log, now, changed: () => scheduleBroadcast(), timings: opts.decideTimings });

  // ---- 2.2: the agents' ask and report tools (PHASE2.md section 9) -------------------
  const tools = new AgentTools({
    store,
    log,
    now,
    changed: () => scheduleBroadcast(),
    // Persons only: the text of a report never goes to a host-token stream.
    reported: (ev) => {
      const data = JSON.stringify(ev);
      for (const c of clients) if (streamOwner.has(c)) c.write(`event: report\ndata: ${data}\n\n`);
    },
    reportGone: (id) => {
      const data = JSON.stringify({ id });
      for (const c of clients) if (streamOwner.has(c)) c.write(`event: report_gone\ndata: ${data}\n\n`);
    },
    timings: opts.toolTimings,
  });

  // ---- 3.1: text reviews (PHASE3.md section 3) ------------------------------------------
  const reviews = new Reviews({
    store,
    log,
    now,
    changed: () => scheduleBroadcast(),
    // Persons only: a review's title never goes to a host-token stream.
    event: (ev) => {
      const data = JSON.stringify(ev);
      for (const c of clients) if (streamOwner.has(c)) c.write(`event: review\ndata: ${data}\n\n`);
    },
    project: (r) => projectFields(registryState().registry, { host: r.host, label: r.label, cwd: r.cwd, project: deriveProjectRole(r.label, r.cwd).project }),
    timings: opts.reviewTimings,
    // 3.2: audio lives under <DATA_DIR>/reviews (PHASE3.md 10.3).
    storeDir: path.join(opts.dataDir, 'reviews'),
    storeMax: opts.reviewStoreMax,
    // 4.1b: attachments share the store's budget.
    extraUsage: () => attachments.usage(),
  });

  // ---- 4.1b: attachments (PHASE4.md sections 13 to 15) -----------------------------------
  const attachments: Attachments = new Attachments({
    store,
    log,
    now,
    dir: path.join(opts.dataDir, 'attachments'),
    storeMax: () => reviews.storeCap,
    otherUsage: () => reviews.reviewBytes(),
    event: (id) => {
      const data = JSON.stringify({ id });
      for (const c of clients) if (streamOwner.has(c)) c.write(`event: attachment\ndata: ${data}\n\n`);
    },
    changed: () => scheduleBroadcast(),
    timings: opts.attachTimings,
  });
  /** A person's prompt with attachments waits for the `working` transition it causes: session id -> ids. */
  const promptAttachments = new Map<string, { ids: string[]; until: number }>();

  // ---- 2.3: launches and steering (PHASE2.md sections 14 to 16) ----------------------
  const steering = new Steering({
    store,
    live,
    log,
    now,
    registry: () => registryState().registry,
    session: (id) => {
      const s = sessions.get(id);
      return s && !isDropped(s, now()) ? s : undefined;
    },
    updateSession: (s) => {
      sessions.set(s.id, s);
      store.saveSession(s);
      scheduleBroadcast();
    },
    launchEvent: (ev) => {
      const data = JSON.stringify(ev);
      for (const c of clients) if (streamOwner.has(c)) c.write(`event: launch\ndata: ${data}\n\n`);
      scheduleBroadcast();
    },
    changed: () => scheduleBroadcast(),
    interrupt: interruptSession,
    // 4.1: an interrupt from the Bridge is a timeline item, `by` the controller or the person.
    interrupted: (prev, next, by) =>
      recordTransition({ ts: next.status_since, session_id: next.id, host: next.host, from_status: prev.status, to_status: 'interrupted', kind: 'interrupted', summary: '', by }),
    timings: opts.steerTimings,
  });

  // ---- 4.1: the controller (PHASE4.md sections 2 to 4) -----------------------------------
  // Only in sign-in mode, with a sound configuration. A fault is logged once, without the token.
  let control: Control | null = null;
  {
    const env = opts.controller ?? {};
    const pc = parseControlEnv(env, (t) => (hostTokens ? hostTokens.match(t) !== null : false) || (!!opts.token && safeEqual(t, opts.token)));
    if (pc.state === 'fault') log(`config: controller off: ${pc.reasons.join('; ')}`);
    else if (pc.state === 'ok' && (mode !== 'on' || !cfg)) log('config: controller off: it needs sign-in mode');
    else if (pc.state === 'ok') {
      for (const n of pc.notes) log(`config: ${n}`);
      control = new Control({
        store,
        log,
        now,
        config: pc.config,
        steering,
        tools,
        reviews,
        decisions,
        live,
        registry: () => registryState().registry,
        sessions: () => {
          const t = now();
          return [...sessions.values()].filter((x) => !isDropped(x, t));
        },
        session: (id) => {
          const x = sessions.get(id);
          return x && !isDropped(x, now()) ? x : undefined;
        },
        hosts: () => [...hosts.keys()],
        event: (name, data) => {
          const d = JSON.stringify(data);
          for (const c of clients) if (streamOwner.has(c)) c.write(`event: ${name}\ndata: ${d}\n\n`);
        },
        changed: () => scheduleBroadcast(),
        timings: opts.controlTimings,
        attachments,
      });
      log(`controller: on for host ${logSafe(pc.config.host)} (launches ${pc.config.limits.launches}/h, prompts ${pc.config.limits.prompts}/h, answers ${pc.config.limits.answers}/h, open sessions ${pc.config.limits.open_sessions})`);
    }
  }

  /**
   * 2.2: "needing you": blocked by its hook status, or a pending question, or an unread blocked
   * report. The same for every reader (only the count and the order; the text is for persons).
   */
  function needing(s: ApiSession): boolean {
    return isBlocking(s) || needsYouAny(s);
  }

  /** 2.2/3.1: a pending question, an unread blocked report, or a pending review. */
  function needsYouAny(s: { id: string; host: string }): boolean {
    return (tools.anyNeeds && tools.needsYou(s.id, s.host)) || (reviews.anyPending && reviews.needsYou(s.id, s.host));
  }

  /** A pending question no session shows (no session id, or no session of its host with that id yet). */
  function orphanQuestions(): number {
    const t = now();
    const has = (host: string, sid: string) => {
      const s = sessions.get(sid);
      return !!s && !isDropped(s, t) && s.host.toLowerCase() === host;
    };
    // 3.1: pending reviews no session shows count too.
    return tools.orphans(has) + (reviews.anyPending ? reviews.orphans(has) : 0);
  }

  function counts(list: ApiSession[]): { blocking: number; yourTurn: number; working: number } {
    if (!tools.anyNeeds && !reviews.anyPending) return countSessions(list);
    // Questions nobody could see on a card still count: "wait for my answer" must not wait unseen.
    const c = { blocking: orphanQuestions(), yourTurn: 0, working: 0 };
    for (const s of list) {
      const n = needsYouAny(s);
      if (s.stale && !n) continue;
      if (isBlocking(s) || n) c.blocking++;
      else if (s.status === 'done' || s.status === 'interrupted') c.yourTurn++;
      else if (s.status === 'working') c.working++;
    }
    return c;
  }

  function waitingList(): ApiSession[] {
    const t = now();
    const base = waitingSessions(sessions.values(), t);
    if (!tools.anyNeeds && !reviews.anyPending) return base;
    const have = new Set(base.map((s) => s.id));
    for (const s of sessions.values()) {
      if (have.has(s.id) || isDropped(s, t) || !needsYouAny(s)) continue;
      base.push(toApi(s, t));
    }
    return base.sort((a, b) => {
      const ba = needing(a) ? 0 : 1;
      const bb = needing(b) ? 0 : 1;
      if (ba !== bb) return ba - bb;
      return Date.parse(a.status_since) - Date.parse(b.status_since);
    });
  }

  const clients = new Set<http.ServerResponse>();
  /** Event streams opened with a person's session: the session hash, so logout and expiry can close them. */
  const streamOwner = new Map<http.ServerResponse, string>();
  let lastBroadcast = '';
  let broadcastTimer: NodeJS.Timeout | undefined;

  function dropAndPrune(): void {
    const t = now();
    for (const [id, s] of sessions) if (isDropped(s, t)) sessions.delete(id);
    store.prune(t);
    if (mode !== 'off') authSessions.prune();
    // 2.2: reports and questions older than 30 days.
    store.pruneAsksReports(t);
    tools.reload();
    store.pruneLaunchesSteering(t);
    // 3.1: reviews older than 90 days (never a pending one).
    reviews.prune(t);
    // 4.1: the controller's record and chat, 30 days.
    store.pruneControl(t);
    control?.tick();
    // 4.1b: staged attachments after an hour, every one after 7 days.
    attachments.prune();
  }
  dropAndPrune();

  function statePayload(person = false): string {
    const list = visibleSessions(sessions.values(), now());
    const c = counts(list);
    return JSON.stringify({ blocking: c.blocking, yourTurn: c.yourTurn, working: c.working, sessions: decorate(list, person), hosts: hostList(person) });
  }

  /** 2.1: a person's streams get `request`; host-token streams (agent-shell's tray) never do. */
  function payloads(): { person: string; other: string; key: string } {
    const other = statePayload(false);
    const person = decisions.any || tools.anyFields || steering.anyPanes || live.everConnected || reviews.anyPending || control || attachments.anyRecent() ? statePayload(true) : other;
    return { person, other, key: person === other ? other : person + '\u0000' + other };
  }

  function sendState(res: http.ServerResponse, payload: string): void {
    res.write(`event: state\ndata: ${payload}\n\n`);
  }

  function broadcast(): void {
    broadcastTimer = undefined;
    const p = payloads();
    lastBroadcast = p.key;
    for (const c of clients) sendState(c, streamOwner.has(c) ? p.person : p.other);
  }

  /** Stores a transition and tells the SSE clients. Call after the session map is updated. */
  function recordTransition(nt: NewTransition | null): void {
    if (!nt) return;
    // 4.1: the `working` transition a controller prompt caused carries `by: "controller"`.
    const by = nt.by ? null : control?.tagTransition(nt);
    if (by) nt = { ...nt, by };
    const t: Transition = store.saveTransition(nt);
    // 4.1b: the `working` transition a person's prompt with attachments caused lists them.
    const pa = promptAttachments.get(t.session_id);
    if (pa && pa.until < now()) promptAttachments.delete(t.session_id);
    else if (pa && t.kind === 'working') {
      promptAttachments.delete(t.session_id);
      attachments.setRef(pa.ids, 'prompt', String(t.id));
    }
    if (clients.size === 0) return;
    const item = toItem(t, sessions.get(t.session_id), registryState().registry);
    const other = JSON.stringify(item);
    const person = JSON.stringify(withAttachments(item));
    for (const c of clients) c.write(`event: timeline\ndata: ${streamOwner.has(c) ? person : other}\n\n`);
  }

  /** The registry changed: `registry` event, then a fresh `state` (sessions re-home). */
  function broadcastRegistry(): void {
    if (clients.size === 0) return;
    const data = JSON.stringify({ loaded_at: registryState().loaded_at });
    for (const c of clients) c.write(`event: registry\ndata: ${data}\n\n`);
    if (broadcastTimer) clearTimeout(broadcastTimer);
    broadcast();
  }

  function scheduleBroadcast(): void {
    if (clients.size === 0 || broadcastTimer) return;
    broadcastTimer = setTimeout(broadcast, BROADCAST_DELAY_MS);
  }

  // Time-based changes (stale, ended drop) happen without events.
  const tickTimer = setInterval(() => {
    for (const [id, s] of sessions) if (isDropped(s, now())) sessions.delete(id);
    control?.tick();
    attachments.prune();
    if (clients.size > 0 && payloads().key !== lastBroadcast) broadcast();
  }, TICK_MS);
  const pruneTimer = setInterval(dropAndPrune, PRUNE_MS);
  const heartbeatTimer = setInterval(() => {
    for (const c of clients) c.write(': heartbeat\n\n');
  }, HEARTBEAT_MS);
  for (const t of [tickTimer, pruneTimer, heartbeatTimer]) t.unref();

  function endStream(res: http.ServerResponse): void {
    clients.delete(res);
    streamOwner.delete(res);
    try {
      res.end();
    } catch {
      /* already gone */
    }
  }

  /** Section 6: an open event stream is closed when its session ends or expires. An open stream counts as use. */
  function checkStreams(): void {
    if (mode !== 'on') return;
    authSessions.prune();
    for (const [res, hash] of streamOwner) {
      if (!authSessions.byHash(hash, true)) endStream(res);
    }
    live.checkPersons();
  }
  const sessionCheckTimer = setInterval(checkStreams, opts.sessionCheckMs ?? SESSION_CHECK_MS);
  sessionCheckTimer.unref();

  // ---- Intake -------------------------------------------------------------

  function handleIntake(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (req.method !== 'POST') {
      req.resume();
      return empty(res, 405, { Allow: 'POST' });
    }
    // Section 7: a host token identifies its host; the shared BRIDGE_TOKEN is accepted for any host while set.
    let tokenKind: TokenKind = 'none';
    let boundHost: string | null = null;
    if (!intakeOpen) {
      const tok = bearer(req);
      const own = hostTokens ? hostTokens.match(tok) : null;
      if (own) {
        tokenKind = 'own';
        boundHost = own;
      } else if (opts.token && safeEqual(tok, opts.token)) {
        tokenKind = 'shared';
      } else {
        req.resume();
        return empty(res, 401);
      }
    }
    const host = clean(req.headers['x-bridge-host'], 64);
    if (!host) {
      req.resume();
      return empty(res, 400);
    }
    if (boundHost !== null && host.toLowerCase() !== boundHost) {
      req.resume();
      return empty(res, 403);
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
          seen(host, ts, 'ping', tokenKind);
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
        const stored = sessions.get(id);
        // 2.3: `interrupted` (set by the hub) is replaced by the next real hook event, as if ready.
        const prev = stored && stored.status === 'interrupted' ? { ...stored, status: 'done' as const } : stored;
        const next = applyEvent(prev, { host, label }, obj, ts);
        sessions.set(id, next);
        store.saveSession(next);
        store.saveEvent(ts, id, host, name, raw);
        decisions.onEvent(host, id, name, typeof obj.agent_id === 'string' ? obj.agent_id.slice(0, 100) : '', typeof obj.tool_name === 'string' ? obj.tool_name : '');
        tools.onEvent(host, id, name, obj);
        reviews.onEvent(host, id, name, obj);
        steering.onEvent(host, id, name, obj);
        control?.onEvent(host, id, name, obj);
        recordTransition(eventTransition(prev, next, ts));
        seen(host, ts, 'event', tokenKind);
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

  /** POST /api/sessions/<id>/dismiss: end a stuck session by hand. Same auth as reading (sign-in mode off). */
  function handleDismiss(req: http.IncomingMessage, res: http.ServerResponse, url: URL, rawId: string): void {
    req.resume();
    if (req.method !== 'POST') return empty(res, 405, { Allow: 'POST' });
    if (!readAuth(req, res, url)) return json(res, 401, { error: 'unauthorized' });
    if (clean(req.headers[ACTION_HEADER], 40) !== 'dismiss') return json(res, 403, { error: 'missing X-Bridge-Action: dismiss' });
    return dismissNow(res, rawId, '{"by":"page"}');
  }

  function dismissNow(res: http.ServerResponse, rawId: string, by: string): void {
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
      store.saveEvent(ts, id, next.host, 'BridgeDismiss', by);
      recordTransition(dismissTransition(prev, ts));
      scheduleBroadcast();
      log(`${ts} ${logSafe(next.host)} ${logSafe(next.label || next.project || id.slice(0, 8))} BridgeDismiss -> ended`);
    } catch (e) {
      log(`dismiss error: ${(e as Error).message}`);
      return json(res, 500, { error: 'dismiss failed' });
    }
    return json(res, 200, { ok: true, changed: true });
  }

  function handleEvents(req: http.IncomingMessage, res: http.ServerResponse, ownerHash?: string): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': mode === 'off' ? 'no-cache, no-transform' : 'no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...SEC_HEADERS,
    });
    res.write('retry: 3000\n\n');
    clients.add(res);
    if (ownerHash) streamOwner.set(res, ownerHash);
    const p = payloads();
    lastBroadcast = p.key;
    sendState(res, ownerHash ? p.person : p.other);
    req.on('close', () => {
      clients.delete(res);
      streamOwner.delete(res);
    });
  }

  /**
   * Serves a file below `root`. `pathname` is the URL path relative to the root's
   * mount point (it starts with `/`). Files below an `assets/` folder of the UI are
   * content-hashed, so they are cached for a year; everything else is revalidated.
   */
  function serveStatic(root: string, pathname: string, res: http.ServerResponse, hashedAssets = false): void {
    let rel: string;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      return empty(res, 400);
    }
    if (rel.includes('\0')) return empty(res, 400);
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.resolve(root, '.' + path.sep + rel.replace(/^\/+/, ''));
    if (file !== root && !file.startsWith(root + path.sep)) return empty(res, 404);
    const immutable = hashedAssets && file.startsWith(path.join(root, 'assets') + path.sep);
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) return empty(res, 404);
      const type = MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': type,
        'Content-Length': String(st.size),
        // In sign-in mode nothing a signed-in person fetched may sit in a shared cache.
        'Cache-Control':
          mode === 'off'
            ? immutable
              ? 'public, max-age=31536000, immutable'
              : 'no-cache'
            : immutable
              ? 'private, max-age=31536000, immutable'
              : 'no-store',
        ...SEC_HEADERS,
      });
      const stream = fs.createReadStream(file);
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    });
  }

  /** GET /api/timeline?limit=&before=. Bad parameters are an empty 400, as in intake. */
  function handleTimeline(res: http.ServerResponse, url: URL, person = false): void {
    const num = (name: string): number | undefined | null => {
      const all = url.searchParams.getAll(name);
      if (all.length === 0) return undefined;
      if (all.length > 1 || !/^\d{1,15}$/.test(all[0])) return null;
      return Number(all[0]);
    };
    const limit = num('limit');
    const before = num('before');
    if (limit === null || before === null) return empty(res, 400);
    if (limit !== undefined && (limit < 1 || limit > TIMELINE_MAX)) return empty(res, 400);
    const reg = registryState().registry;
    const rows = store.listTransitions(limit ?? TIMELINE_DEFAULT, before);
    const items = rows.map((t) => toItem(t, sessions.get(t.session_id), reg));
    return json(res, 200, { items: person ? items.map(withAttachments) : items });
  }

  /** 4.1b, for a person: a timeline item caused by a prompt with attachments lists them. */
  function withAttachments<T extends { id: number }>(item: T): T | (T & { attachments: unknown[] }) {
    const l = attachments.byRef('prompt', String(item.id));
    return l.length ? { ...item, attachments: l } : item;
  }

  function handleRegistry(res: http.ServerResponse): void {
    const st = registryState();
    return json(res, 200, {
      source: st.source,
      loaded_at: st.loaded_at,
      error: st.error,
      workspaces: st.registry ? st.registry.workspaces : [],
      projects: st.registry
        ? st.registry.projects.map((p) => ({ id: p.id, name: p.name, workspace: p.workspace, colour: p.colour, slot: p.slot }))
        : [],
    });
  }

  /** The JSON read endpoints shared by both modes. Returns false when `p` is not one of them. */
  function apiRead(req: http.IncomingMessage, res: http.ServerResponse, url: URL, p: string, person = false): boolean {
    if (p === '/api/sessions') {
      json(res, 200, { sessions: decorate(visibleSessions(sessions.values(), now()), person) });
      return true;
    }
    if (p === '/api/waiting') {
      const list = waitingList();
      const c = counts(list);
      json(res, 200, { blocking: c.blocking, yourTurn: c.yourTurn, sessions: decorate(list, person) });
      return true;
    }
    if (p === '/api/hosts') {
      json(res, 200, { hosts: hostList(person) });
      return true;
    }
    if (p === '/api/registry') {
      handleRegistry(res);
      return true;
    }
    if (p === '/api/timeline') {
      handleTimeline(res, url, person);
      return true;
    }
    return false;
  }

  /** `/`, `/list/` and the UI assets. */
  function pages(res: http.ServerResponse, url: URL, p: string): void {
    // The Phase 0 page lives at /list/; the Bridge screen (ui/dist) at /.
    if (p === '/list') return empty(res, 302, { Location: '/list/' + url.search });
    if (p.startsWith('/list/')) return serveStatic(publicDir, p.slice('/list'.length), res);
    if (p === '/' && !fs.existsSync(path.join(uiDir, 'index.html'))) {
      // A dev checkout that has not built the UI.
      return empty(res, 302, { Location: '/list/' });
    }
    return serveStatic(uiDir, p, res, true);
  }

  function handler(req: http.IncomingMessage, res: http.ServerResponse): void {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://bridge.local');
    } catch {
      return empty(res, 400);
    }
    const p = url.pathname;
    // The whole request must arrive within 30 s (as the server's requestTimeout did). An audio upload is let off
    // only once it is accepted and streaming; it then has its own idle limit (review.ts).
    const noDeadline = arriveWithin(req, res, REQUEST_ARRIVE_MS);
    deadlines.set(req, noDeadline);
    if (mode !== 'off') {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      if (cfg?.https) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    }

    // 4.1: the controller's token works on /control/* only; anywhere else it is refused.
    if (control && isControllerToken(bearer(req)) && !(p === '/control' || p.startsWith('/control/'))) {
      req.resume();
      return json(res, 403, { error: 'controller_refused' });
    }
    if (p === '/control' || p.startsWith('/control/')) return handleControl(req, res, p, url);

    if (p === '/hooks/claude') return handleIntake(req, res);
    if (p === '/hooks/decide' || p.startsWith('/hooks/decide/')) return handleDecideHook(req, res, p);
    if (p === '/hooks/report' || p === '/hooks/ask' || p.startsWith('/hooks/ask/')) return handleToolHook(req, res, p);
    if (p === '/hooks/reviews' || p === '/hooks/review' || p.startsWith('/hooks/review/')) return handleReviewHook(req, res, p, url, noDeadline);
    if (p === '/hooks/attachments' || p.startsWith('/hooks/attachments/')) return handleAttachHook(req, res, p, url);
    if (mode !== 'off') return signinHandler(req, res, url, p);
    // 2.1: decisions exist only in sign-in mode.
    if (
      DECISION_RE.test(p) || ANSWER_RE.test(p) || READ_RE.test(p) || REPORT_DISMISS_RE.test(p) || p === '/api/reports/read-all' || p === '/api/reports' || p === '/api/asks' ||
      p === '/api/reviews' || REVIEW_API_RE.test(p) ||
      p === '/api/launches' || p === '/api/steer-log' || LAUNCH_TRUST_RE.test(p) || STEER_RE.test(p) || HOST_FOLDERS_RE.test(p)
    ) {
      req.resume();
      return json(res, 403, SIGN_IN_REQUIRED);
    }
    // 4.1b: attachments need sign-in mode.
    if (p === '/api/attachments' || p.startsWith('/api/attachments/')) {
      req.resume();
      return json(res, 403, SIGN_IN_REQUIRED);
    }
    // 4.1: the controller needs sign-in mode.
    if (p === '/api/controller' && (req.method === 'GET' || req.method === 'HEAD')) return json(res, 200, { state: 'off' });
    if (p.startsWith('/api/controller/')) {
      req.resume();
      return json(res, 403, SIGN_IN_REQUIRED);
    }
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

    if (apiRead(req, res, url, p)) return;
    if (p === '/api/me') return json(res, 200, { auth: 'none' });
    // 1.3: transcripts, the inventory and the terminal log exist only in sign-in mode.
    if (p === '/api/inventory' || p === '/api/terminal-log' || p === '/api/decision-log' || TRANSCRIPT_RE.test(p)) return json(res, 403, SIGN_IN_REQUIRED);
    if (p === '/api/events') return handleEvents(req, res);
    if (p.startsWith('/api/')) return empty(res, 404);
    return pages(res, url, p);
  }

  // ---- Sign-in mode (PHASE1.md sections 6 to 8) ---------------------------------

  function who(req: http.IncomingMessage): Who {
    const sid = cookieValue(req, SESSION_COOKIE);
    if (sid) {
      const row = authSessions.lookup(sid);
      if (row) return { kind: 'person', row };
    }
    const tok = bearer(req);
    if (tok && hostTokens) {
      const host = hostTokens.match(tok);
      if (host) return { kind: 'host', host };
    }
    return null;
  }

  /** `Origin`, when sent, must be PUBLIC_URL. */
  function originOk(req: http.IncomingMessage): boolean {
    const o = req.headers.origin;
    return o === undefined || o === cfg!.publicUrl;
  }

  function isPage(p: string): boolean {
    return p === '/' || p === '/list' || p.endsWith('/') || p.endsWith('.html');
  }

  function signinHandler(req: http.IncomingMessage, res: http.ServerResponse, url: URL, p: string): void {
    const method = req.method ?? 'GET';
    const isGet = method === 'GET' || method === 'HEAD';
    if (p === '/healthz') {
      if (!isGet) {
        req.resume();
        return empty(res, 405, { Allow: 'GET, HEAD' });
      }
      return json(res, 200, { ok: true });
    }
    if (mode === 'broken' || !cfg) {
      req.resume();
      return text(res, 503, `Bridge sign-in is misconfigured: ${brokenReason}. See the hub log.`);
    }
    // A browser that came in by another name (e.g. the LAN address) is sent to PUBLIC_URL.
    // Machines use /api/* on any name.
    if (isGet && !p.startsWith('/api/')) {
      const h = String(req.headers.host ?? '').toLowerCase();
      if (h !== cfg.publicHost) return empty(res, 302, { Location: cfg.publicUrl + p + url.search });
    }
    if (p.startsWith('/auth/')) {
      handleAuth(req, res, url, p).catch((e: Error) => {
        log(`sign-in: internal error on ${logSafe(p)}: ${logSafe(e.name)}`);
        if (!res.headersSent) text(res, 500, 'Sign-in failed (internal error).');
        else res.destroy();
      });
      return;
    }

    const w = who(req);
    const decm = DECISION_RE.exec(p);
    if (decm) return handleDecision(req, res, w, decm[1]);
    // 2.2: a person's actions on questions and reports.
    const am = ANSWER_RE.exec(p);
    if (am) return personAction(req, res, w, 'answer', ANSWER_BODY_MAX, (raw, user) => answerWith(am[1], raw, user));
    // 4.1b: uploading, removing and reading an attachment.
    if (p === '/api/attachments') {
      if (method !== 'POST') {
        req.resume();
        return empty(res, 405, { Allow: 'POST' });
      }
      if (!w) {
        req.resume();
        return json(res, 401, UNAUTHORIZED);
      }
      if (w.kind !== 'person') {
        req.resume();
        return json(res, 403, { error: 'host tokens may not do this' });
      }
      if (clean(req.headers[ACTION_HEADER], 40) !== 'attach') {
        req.resume();
        return json(res, 403, { error: 'missing X-Bridge-Action: attach' });
      }
      if (req.headers.origin !== cfg.publicUrl) {
        req.resume();
        return json(res, 403, { error: 'bad origin' });
      }
      // Its own streamed route (the generic body reader would refuse it at 1 MB).
      return attachments.upload(req, res, w.row.username || w.row.sub, () => deadlines.get(req)?.());
    }
    const atm = ATTACH_API_RE.exec(p);
    if (atm && method === 'DELETE' && atm[2] === undefined) return personAction(req, res, w, 'attach', 1024, (_raw, user) => attachments.delete(atm[1], user), 'DELETE');
    const rm = READ_RE.exec(p);
    if (rm && rm[1] !== 'read-all') return personAction(req, res, w, 'read', 1024, (_raw, user) => tools.read(rm[1], user));
    if (p === '/api/reports/read-all') return personAction(req, res, w, 'read', 1024, (_raw, user) => tools.readAll(user));
    const rdm = REPORT_DISMISS_RE.exec(p);
    if (rdm) return personAction(req, res, w, 'dismiss', 1024, (_raw, user) => tools.dismiss(rdm[1], user));
    // 3.1: a person's writes on a review. GETs are with the other reads below.
    const rvm = REVIEW_API_RE.exec(p);
    if (rvm && !(method === 'GET' || method === 'HEAD') && !(rvm[2] === undefined)) {
      const [, rid, what, sub, leaf] = rvm;
      // 3.2: duration and peaks from the browser; the edit list of an audio file.
      if (what === 'files' && sub !== undefined && leaf === 'media') return personAction(req, res, w, 'review', REVIEW_MEDIA_BODY_MAX, (raw) => reviews.putMedia(rid, sub, raw), 'PUT');
      if (leaf !== undefined) {
        req.resume();
        return empty(res, 405, { Allow: 'GET, HEAD' });
      }
      if (what === 'edits' && sub === undefined) return personAction(req, res, w, 'review', REVIEW_SMALL_BODY_MAX, (raw, user) => reviews.addEdit(rid, raw, user));
      if (what === 'edits' && method === 'DELETE') return personAction(req, res, w, 'review', 1024, () => reviews.deleteEdit(rid, sub!), 'DELETE');
      if (what === 'edits') return personAction(req, res, w, 'review', REVIEW_SMALL_BODY_MAX, (raw) => reviews.editEdit(rid, sub!, raw), 'PUT');
      if (what === 'verdict' && sub === undefined) return personAction(req, res, w, 'verdict', REVIEW_SMALL_BODY_MAX, (raw, user) => reviews.verdict(rid, raw, user));
      if (what === 'dismiss' && sub === undefined) return personAction(req, res, w, 'dismiss', 1024, (_raw, user) => reviews.dismiss(rid, user));
      if (what === 'files' && sub !== undefined) return personAction(req, res, w, 'review', REVIEW_EDIT_BODY_MAX, (raw) => reviews.putFile(rid, sub, raw), 'PUT');
      if (what === 'comments' && sub === undefined) return personAction(req, res, w, 'review', REVIEW_SMALL_BODY_MAX, (raw, user) => reviews.addComment(rid, raw, user));
      if (what === 'comments' && method === 'DELETE') return personAction(req, res, w, 'review', 1024, () => reviews.deleteComment(rid, sub!), 'DELETE');
      if (what === 'comments') return personAction(req, res, w, 'review', REVIEW_SMALL_BODY_MAX, (raw) => reviews.editComment(rid, sub!, raw), 'PUT');
      req.resume();
      return empty(res, 404);
    }
    // 4.1: a person's side of the controller.
    if (p === '/api/controller/pause') {
      if (!control) {
        req.resume();
        return json(res, 404, { error: 'off' });
      }
      return personAction(req, res, w, 'controller', 1024, (raw, user) => control!.setPause(raw, user));
    }
    if (p === '/api/controller/chat' && method === 'POST') {
      if (!control) {
        req.resume();
        return json(res, 404, { error: 'off' });
      }
      return personAction(req, res, w, 'chat', CHAT_BODY_MAX, (raw, user) => control!.chat(raw, user));
    }
    // 2.3: launching and steering.
    if (p === '/api/launches' && method === 'POST') return personAction(req, res, w, 'launch', LAUNCH_BODY_MAX, (raw, user) => launchWith(raw, user));
    const tr = LAUNCH_TRUST_RE.exec(p);
    if (tr) return personAction(req, res, w, 'trust', 1024, (raw, user) => steering.trust(tr[1], raw, user));
    const sm = STEER_RE.exec(p);
    if (sm) {
      let id: string;
      try {
        id = decodeURIComponent(sm[1]);
      } catch {
        req.resume();
        return empty(res, 400);
      }
      return personAction(req, res, w, 'steer', STEER_BODY_MAX, (raw, user) => steerWith(id, sm[2] as 'prompt' | 'interrupt' | 'end' | 'mode', raw, user));
    }
    const dm = /^\/api\/sessions\/([^/]{1,600})\/dismiss$/.exec(p);
    if (dm) {
      req.resume();
      if (method !== 'POST') return empty(res, 405, { Allow: 'POST' });
      if (!w) return json(res, 401, UNAUTHORIZED);
      if (w.kind !== 'person') return json(res, 403, { error: 'host tokens may not dismiss' });
      if (clean(req.headers[ACTION_HEADER], 40) !== 'dismiss') return json(res, 403, { error: 'missing X-Bridge-Action: dismiss' });
      if (!originOk(req)) return json(res, 403, { error: 'bad origin' });
      return dismissNow(res, dm[1], JSON.stringify({ by: 'page', user: w.row.username || w.row.sub }));
    }
    if (!isGet) {
      req.resume();
      return empty(res, 405, { Allow: 'GET, HEAD' });
    }

    if (p.startsWith('/api/')) {
      if (!w) return json(res, 401, UNAUTHORIZED);
      if (p === '/api/me') {
        if (w.kind === 'host') return json(res, 200, { auth: 'host', host: w.host });
        return json(res, 200, {
          auth: 'oidc',
          user: { name: w.row.name, username: w.row.username, email: w.row.email },
          expires_at: w.row.expires_at,
        });
      }
      if (p === '/api/events') return handleEvents(req, res, w.kind === 'person' ? w.row.hash : undefined);
      if (apiRead(req, res, url, p, w.kind === 'person')) return;
      // 1.3, person only.
      const tm = TRANSCRIPT_RE.exec(p);
      const hf = HOST_FOLDERS_RE.exec(p);
      const rg = REVIEW_API_RE.exec(p);
      if (p === '/api/controller' || p === '/api/controller/chat' || p === '/api/controller/activity') {
        if (w.kind !== 'person') return json(res, 403, { error: 'person_only' });
        if (!control) return p === '/api/controller' ? json(res, 200, { state: 'off' }) : json(res, 404, { error: 'off' });
        if (p === '/api/controller') return json(res, 200, control.info());
        const one = url.searchParams.getAll('before');
        if (one.length > 1) return empty(res, 400);
        if (p === '/api/controller/chat') {
          const r = control.chatList(one[0]);
          return json(res, r.status, r.body);
        }
        const before = intParam(url, 'before');
        if (before === null) return empty(res, 400);
        const r = control.activity(before);
        return json(res, r.status, r.body);
      }
      // 4.1b: an attachment's bytes, to a signed-in person only.
      if (atm && atm[2] === '/content') {
        if (w.kind !== 'person') return json(res, 403, { error: 'person_only' });
        const r = attachments.content(atm[1], req, res);
        if (r) json(res, r.status, r.body);
        return;
      }
      if (tm || hf || rg || p === '/api/reviews' || p === '/api/inventory' || p === '/api/terminal-log' || p === '/api/decision-log' || p === '/api/reports' || p === '/api/asks' || p === '/api/launches' || p === '/api/steer-log') {
        if (w.kind !== 'person') return json(res, 403, { error: 'person_only' });
        if (p === '/api/reviews') {
          const limit = intParam(url, 'limit');
          const one = (k: string) => {
            const all = url.searchParams.getAll(k);
            return all.length === 0 ? undefined : all.length > 1 ? null : all[0];
          };
          const st = one('state');
          const before = one('before');
          if (limit === null || st === null || before === null || (limit !== undefined && (limit < 1 || limit > REVIEWS_MAX))) return empty(res, 400);
          const r = reviews.list(st, limit ?? REVIEWS_DEFAULT, before);
          return json(res, r.status, r.body);
        }
        if (rg) {
          // 3.2: the audio itself, to a signed-in person only (a host token was refused above).
          if (rg[2] === 'files' && rg[3] !== undefined && rg[4] === 'audio') {
            const r = reviews.audio(rg[1], rg[3], req, res);
            if (r) json(res, r.status, r.body);
            return;
          }
          if (rg[2] !== undefined) return empty(res, 405, { Allow: 'POST, PUT, DELETE' });
          const r = reviews.get(rg[1]);
          return json(res, r.status, r.body);
        }
        if (p === '/api/launches') return json(res, 200, { launches: steering.launches().launches.map((l) => withRef('launch', l.id, l)) });
        if (p === '/api/steer-log') {
          const limit = intParam(url, 'limit');
          if (limit === null || (limit !== undefined && (limit < 1 || limit > TERMINAL_LOG_MAX))) return empty(res, 400);
          return json(res, 200, steering.steerLog(limit ?? TERMINAL_LOG_DEFAULT));
        }
        if (hf) {
          if (hf[2] === 'folders') {
            const r = steering.folders(hf[1]);
            return json(res, r.status, r.body);
          }
          const paths = url.searchParams.getAll('path');
          if (paths.length !== 1) return json(res, 400, { error: 'bad_path' });
          steering.dirs(hf[1], paths[0]).then(
            (r) => json(res, r.status, r.body),
            () => json(res, 500, { error: 'internal' }),
          );
          return;
        }
        if (p === '/api/decision-log') return handleDecisionLog(res, url);
        if (p === '/api/reports') return handleReports(res, url);
        if (p === '/api/asks') {
          return json(res, 200, {
            asks: tools.pendingList(),
            undelivered: tools.lostList().map((a) => withRef('answer', a.id, a)),
            answered: tools.answeredList().map((a) => withRef('answer', a.id, a)),
          });
        }
        if (p === '/api/inventory') return json(res, 200, live.inventory());
        if (p === '/api/terminal-log') return handleTerminalLog(res, url);
        return handleTranscript(req, res, url, tm![1], w.row.username || w.row.sub);
      }
      return empty(res, 404);
    }

    if (!w || w.kind !== 'person') {
      if (isPage(p)) {
        return empty(res, 302, { Location: '/auth/login?return=' + encodeURIComponent(safeReturn(p + url.search)) });
      }
      return text(res, 401, 'Sign-in required.');
    }
    return pages(res, url, p);
  }

  /** GET /api/sessions/<id>/transcript?after=<i>|before=<i>&limit=<n> (section 12; `before` is the real agent's backwards paging). */
  function handleTranscript(req: http.IncomingMessage, res: http.ServerResponse, url: URL, rawId: string, username: string): void {
    if (req.method !== 'GET') return empty(res, 405, { Allow: 'GET' });
    let id: string;
    try {
      id = decodeURIComponent(rawId);
    } catch {
      return empty(res, 400);
    }
    const s = sessions.get(id);
    if (!s || isDropped(s, now())) return json(res, 404, { error: 'no such session' });
    const after = intParam(url, 'after');
    const before = intParam(url, 'before');
    const limit = intParam(url, 'limit');
    if (after === null || before === null || limit === null) return empty(res, 400);
    if (after !== undefined && before !== undefined) return empty(res, 400);
    if (limit !== undefined && (limit < 1 || limit > TRANSCRIPT_MAX)) return empty(res, 400);
    let gone = false;
    res.on('close', () => {
      gone = true;
    });
    live.readTranscript(s.host, id, after ?? null, limit ?? TRANSCRIPT_DEFAULT, username, before ?? null).then(
      (r) => {
        if (!gone) json(res, r.status, r.body);
      },
      () => {
        if (!gone) json(res, 500, { error: 'internal' });
      },
    );
  }

  /** GET /api/decision-log?limit=<n>: newest first (PHASE2.md section 4). */
  function handleDecisionLog(res: http.ServerResponse, url: URL): void {
    const limit = intParam(url, 'limit');
    if (limit === null || (limit !== undefined && (limit < 1 || limit > TERMINAL_LOG_MAX))) return empty(res, 400);
    return json(res, 200, { items: store.listDecisionLog(limit ?? TERMINAL_LOG_DEFAULT) });
  }

  /**
   * Reads a request body of at most `max` bytes, refusing (413, connection closed) as soon as
   * it is known to be too large: from Content-Length, or while reading. Resolves null when refused.
   */
  function readBody(req: http.IncomingMessage, res: http.ServerResponse, max: number): Promise<Buffer | null> {
    return new Promise((resolve) => {
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > max) {
        req.resume();
        empty(res, 413, { Connection: 'close' });
        return resolve(null);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      req.on('data', (c: Buffer) => {
        if (done) return;
        size += c.length;
        if (size > max) {
          done = true;
          chunks.length = 0;
          empty(res, 413, { Connection: 'close' });
          req.resume();
          return resolve(null);
        }
        chunks.push(c);
      });
      req.on('error', () => {
        if (!done) {
          done = true;
          resolve(null);
        }
      });
      req.on('end', () => {
        if (done) return;
        done = true;
        resolve(Buffer.concat(chunks));
      });
    });
  }

  /**
   * 2.1 (PHASE2.md sections 3.2 and 4): `POST /hooks/decide`, `GET /hooks/decide/<id>`,
   * `POST /hooks/decide/<id>/gone`. A host token of its own with a matching X-Bridge-Host;
   * a request id is seen only by the host that made it. Served on any host name.
   */
  /**
   * The machine side of Phase 2 endpoints: a host token of its own (the shared token is refused)
   * with a matching X-Bridge-Host. Answers and returns null when refused.
   */
  function hookHost(req: http.IncomingMessage, res: http.ServerResponse): string | null {
    const tok = bearer(req);
    const own = hostTokens ? hostTokens.match(tok) : null;
    if (!own) {
      req.resume();
      if (opts.token && tok && safeEqual(tok, opts.token)) json(res, 403, { error: 'host token required' });
      else json(res, 401, { error: 'unauthorized' });
      return null;
    }
    if (clean(req.headers['x-bridge-host'], 64).toLowerCase() !== own) {
      req.resume();
      json(res, 403, { error: 'host mismatch' });
      return null;
    }
    return own;
  }

  /**
   * 2.2 (PHASE2.md section 9): `POST /hooks/report`, `POST /hooks/ask`, `GET /hooks/ask/<id>`,
   * `POST /hooks/ask/<id>/gone`. As /hooks/decide: own host token, ids seen only by their host,
   * `{"state":"off"}` outside sign-in mode, body at most 64 KB while reading.
   */
  function handleToolHook(req: http.IncomingMessage, res: http.ServerResponse, p: string): void {
    const notFound = () => {
      req.resume();
      json(res, 404, { error: 'not_found' });
    };
    const own = hookHost(req, res);
    if (!own) return;
    const m = p === '/hooks/report' ? null : ASK_HOOK_RE.exec(p);
    if (p !== '/hooks/report' && !m) return notFound();
    const id = m?.[1];
    const gone = m?.[2];
    const wantMethod = id && !gone ? 'GET' : 'POST';
    if (req.method !== wantMethod) {
      req.resume();
      return empty(res, 405, { Allow: wantMethod });
    }
    if (mode !== 'on' || !cfg) {
      req.resume();
      return json(res, 200, { state: 'off' });
    }
    if (id && !gone) return tools.poll(own, id, res, notFound);
    if (id && gone) {
      req.resume();
      return tools.gone(own, id, res, notFound);
    }
    readBody(req, res, TOOL_BODY_MAX).then((buf) => {
      if (!buf) return;
      const raw = buf.toString('utf8');
      if (p === '/hooks/report') {
        const b = parseReport(raw);
        if (!b) return json(res, 400, { error: 'bad_request' });
        const r = tools.report(own, b);
        return json(res, r.status, r.body);
      }
      const b = parseAsk(raw);
      if (!b) return json(res, 400, { error: 'bad_request' });
      tools.ask(own, b, res, notFound);
    });
  }

  // ---- 4.1b: sending with attachments (PHASE4.md 15.2) ----

  type R = { status: number; body: unknown };

  function parseObj(raw: string): Record<string, unknown> | null {
    try {
      const o: unknown = JSON.parse(raw);
      return typeof o === 'object' && o !== null && !Array.isArray(o) ? (o as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  /** `attachments` on an item a person reads, when it carried any. */
  function withRef<T extends object>(kind: string, id: string, item: T): T | (T & { attachments: unknown[] }) {
    const l = attachments.byRef(kind, id);
    return l.length ? { ...item, attachments: l } : item;
  }

  /** `POST /api/sessions/<id>/prompt` with `attachments`: the line after his text; bound when the host has typed it. */
  async function steerWith(id: string, action: 'prompt' | 'interrupt' | 'end' | 'mode', raw: string, user: string): Promise<R> {
    const o = parseObj(raw);
    if (!o || o.attachments === undefined) return steering.steer(id, action, raw, user);
    if (action !== 'prompt') return { status: 400, body: { error: 'bad_request' } };
    const s = sessions.get(id);
    if (!s || isDropped(s, now())) return { status: 404, body: { error: 'no such session' } };
    if (!(o.text === undefined || typeof o.text === 'string')) return { status: 400, body: { error: 'bad_request' } };
    const r = attachments.reserve(o.attachments, user);
    if (!r.ok) return r.reply;
    const { attachments: _drop, ...rest } = o;
    void _drop;
    const body = r.line ? { ...rest, text: joinLine(typeof o.text === 'string' ? o.text : '', r.line) } : rest;
    const res = await steering.steer(id, 'prompt', JSON.stringify(body), user);
    if (res.status === 200 && r.ids.length) {
      attachments.bind(r.ids, s.host, s.id, 'prompt', null);
      promptAttachments.set(s.id, { ids: r.ids, until: now() + 2 * 60_000 });
    } else attachments.release(r.ids);
    return res;
  }

  /** `POST /api/asks/<id>/answer` with `attachments`: the asking session's answer ends with the line. */
  function answerWith(id: string, raw: string, user: string): R {
    const o = parseObj(raw);
    if (!o || o.attachments === undefined) return tools.answerAsk(id, raw, user);
    const a = tools.getAsk(id);
    if (!a) return { status: 404, body: { error: 'not_found' } };
    if (a.state === 'pending' && a.session_id === null && Array.isArray(o.attachments) && o.attachments.length > 0) {
      // Nowhere to fetch them from: a question with no session cannot receive attachments.
      return { status: 400, body: { error: 'bad_attachments', reason: 'the question has no session' } };
    }
    const r = attachments.reserve(o.attachments, user, 'answer', a.id);
    if (!r.ok) return r.reply;
    const { attachments: _drop, ...rest } = o;
    void _drop;
    const res = tools.answerAsk(id, JSON.stringify(rest), user, null, r.line);
    if (res.status === 200 && r.ids.length) attachments.bind(r.ids, a.host, a.session_id as string, 'answer', a.id);
    else attachments.release(r.ids);
    return res;
  }

  /** `POST /api/launches` with `attachments`: they go with the first prompt, to the session the launch creates. */
  async function launchWith(raw: string, user: string): Promise<R> {
    const o = parseObj(raw);
    if (!o || o.attachments === undefined) return steering.launch(raw, user);
    if (!(o.prompt === undefined || o.prompt === null || typeof o.prompt === 'string')) return { status: 400, body: { error: 'bad_request' } };
    const r = attachments.reserve(o.attachments, user);
    if (!r.ok) return r.reply;
    const { attachments: _drop, ...rest } = o;
    void _drop;
    const body = r.line ? { ...rest, prompt: joinLine(typeof o.prompt === 'string' ? o.prompt : '', r.line) } : rest;
    const res = await steering.launch(JSON.stringify(body), user);
    const l = (res.body as { launch?: { id: string; host: string; session_id: string | null } } | null)?.launch;
    if (res.status === 201 && l && l.session_id && r.ids.length) attachments.bind(r.ids, l.host, l.session_id, 'launch', l.id);
    else attachments.release(r.ids);
    if (res.status === 201 && l && r.ids.length) return { status: 201, body: { launch: withRef('launch', l.id, l) } };
    return res;
  }

  /**
   * 4.1b (PHASE4.md 15.3): the session's host fetches what was addressed to it. Own host token; anything not
   * bound to that session of that host is the same 404. `{"state":"off"}` outside sign-in mode.
   */
  function handleAttachHook(req: http.IncomingMessage, res: http.ServerResponse, p: string, url: URL): void {
    const own = hookHost(req, res);
    if (!own) return;
    const m = ATTACH_HOOK_RE.exec(p);
    if (!m) {
      req.resume();
      return json(res, 404, { error: 'not_found' });
    }
    const want = m[2] === 'fetched' ? 'POST' : 'GET';
    const method = req.method ?? 'GET';
    if (!(method === want || (want === 'GET' && method === 'HEAD'))) {
      req.resume();
      return empty(res, 405, { Allow: want });
    }
    if (mode !== 'on' || !cfg) {
      req.resume();
      return json(res, 200, { state: 'off' });
    }
    const sids = url.searchParams.getAll('session_id');
    const sid = sids.length === 1 && sids[0].length <= 200 ? sids[0] : null;
    if (m[1] === undefined) {
      if (sid === null) return json(res, 400, { error: 'bad_request' });
      const r = attachments.hookList(own, sid);
      return json(res, r.status, r.body);
    }
    if (m[2] === 'content') {
      const r = attachments.hookContent(own, m[1], sid, req, res);
      if (r) json(res, r.status, r.body);
      return;
    }
    readBody(req, res, 4096).then((buf) => {
      if (!buf) return;
      const r = attachments.hookFetched(own, m[1], buf.toString('utf8'));
      json(res, r.status, r.body);
    });
  }

  function isControllerToken(tok: string): boolean {
    return !!control && tok !== '' && safeEqual(tok, control.token);
  }

  /**
   * 4.1 (PHASE4.md section 3): the controller's routes. Off: 404. Only the controller token; a host token,
   * the shared token or a person's cookie gets 403; nothing gets 401. There is no route for anything in
   * safety rule 2 (decisions, trust, modes, ending, verdicts, dismissing).
   */
  function handleControl(req: http.IncomingMessage, res: http.ServerResponse, p: string, url: URL): void {
    if (!control) {
      req.resume();
      return json(res, 404, { error: 'not_found' });
    }
    const c = control;
    const tok = bearer(req);
    if (!isControllerToken(tok)) {
      req.resume();
      const someone = (tok !== '' && ((hostTokens && hostTokens.match(tok) !== null) || (!!opts.token && safeEqual(tok, opts.token)))) || who(req) !== null;
      return someone ? json(res, 403, { error: 'controller_only' }) : json(res, 401, { error: 'unauthorized' });
    }
    c.touch();
    const method = req.method ?? 'GET';
    const isGet = method === 'GET' || method === 'HEAD';
    const want = (m: 'GET' | 'POST'): boolean => {
      if (m === 'GET' ? isGet : method === 'POST') return true;
      req.resume();
      empty(res, 405, { Allow: m === 'GET' ? 'GET, HEAD' : 'POST' });
      return false;
    };
    const send = (r: { status: number; body: unknown }) => {
      if (!res.headersSent && !res.destroyed) json(res, r.status, r.body);
    };
    const withBody = (run: (raw: string) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>) => {
      readBody(req, res, CONTROL_BODY_MAX).then((buf) => {
        if (!buf) return;
        Promise.resolve(run(buf.toString('utf8'))).then(send, () => send({ status: 500, body: { error: 'internal' } }));
      });
    };
    if (p === '/control/hello') return want('POST') ? withBody((raw) => c.hello(raw)) : undefined;
    if (p === '/control/status') return want('GET') ? send(c.status()) : undefined;
    if (p === '/control/places') return want('GET') ? send(c.places()) : undefined;
    if (p === '/control/launches') return want('POST') ? withBody((raw) => c.launch(raw)) : undefined;
    const sm = CONTROL_SESSION_RE.exec(p);
    if (sm) {
      let id: string;
      try {
        id = decodeURIComponent(sm[1]);
      } catch {
        req.resume();
        return empty(res, 400);
      }
      if (sm[2] === undefined) return want('GET') ? send(c.sessionDetail(id)) : undefined;
      return want('POST') ? withBody((raw) => c.steer(id, sm[2] as 'prompt' | 'interrupt', raw)) : undefined;
    }
    const qm = CONTROL_QUESTION_RE.exec(p);
    if (qm) {
      if (qm[2] === undefined) return want('GET') ? send(c.question(qm[1])) : undefined;
      return want('POST') ? withBody((raw) => c.answer(qm[1], raw)) : undefined;
    }
    void url;
    req.resume();
    return json(res, 404, { error: 'not_found' });
  }

  /**
   * 3.1 (PHASE3.md 3.1): `POST /hooks/review`, `GET /hooks/review/<id>` (`?wait=0`),
   * `GET /hooks/review/<id>/file?path=`, `POST /hooks/review/<id>/gone`, `GET /hooks/reviews?cwd=&undelivered=1`.
   * As /hooks/ask: own host token, ids seen only by their host, `{"state":"off"}` outside sign-in mode.
   * The 3 MB body limit is for `POST /hooks/review` only.
   */
  function handleReviewHook(req: http.IncomingMessage, res: http.ServerResponse, p: string, url: URL, noDeadline: () => void): void {
    const notFound = () => {
      req.resume();
      json(res, 404, { error: 'not_found' });
    };
    const own = hookHost(req, res);
    if (!own) return;
    if (p === '/hooks/reviews') {
      if (req.method !== 'GET') {
        req.resume();
        return empty(res, 405, { Allow: 'GET' });
      }
      if (mode !== 'on' || !cfg) return json(res, 200, { state: 'off' });
      const cwds = url.searchParams.getAll('cwd');
      const und = url.searchParams.getAll('undelivered');
      if (cwds.length !== 1 || cwds[0].length > 4096 || und.length !== 1 || und[0] !== '1') return json(res, 400, { error: 'bad_request' });
      const r = reviews.folder(own, cwds[0]);
      return json(res, r.status, r.body);
    }
    const m = REVIEW_HOOK_RE.exec(p);
    if (!m) return notFound();
    const [, id, sub, position] = m;
    const wantMethod = position !== undefined ? 'PUT' : id && sub !== '/gone' ? 'GET' : 'POST';
    if (req.method !== wantMethod) {
      req.resume();
      return empty(res, 405, { Allow: wantMethod });
    }
    if (mode !== 'on' || !cfg) {
      req.resume();
      return json(res, 200, { state: 'off' });
    }
    if (id && sub === '/gone') {
      req.resume();
      return reviews.gone(own, id, res, notFound);
    }
    // 3.2: the bytes of a needed audio file, streamed (PHASE3.md 9.2, 10.1).
    if (id && position !== undefined) return reviews.upload(own, id, position, req, res, notFound, noDeadline);
    if (id && sub === '/file') {
      const paths = url.searchParams.getAll('path');
      const r = reviews.file(own, id, paths.length === 1 ? paths[0] : null, res, notFound);
      if (r) json(res, r.status, r.body);
      return;
    }
    if (id) {
      const waits = url.searchParams.getAll('wait');
      if (waits.length > 1 || (waits.length === 1 && waits[0] !== '0')) return json(res, 400, { error: 'bad_request' });
      return reviews.poll(own, id, waits.length === 0, res, notFound);
    }
    readBody(req, res, REVIEW_BODY_MAX).then((buf) => {
      if (!buf) return;
      const r = parseReview(buf.toString('utf8'));
      if (!r.ok) return json(res, 400, { error: r.error, ...(r.path !== undefined ? { path: r.path } : {}) });
      reviews.submit(
        own,
        r.body,
        res,
        notFound,
        () => json(res, 429, { error: 'rate_limited' }),
        () => json(res, 507, { error: 'store_full' }),
      );
    });
  }

  /** A person's POST action on 2.2 data: session cookie, `X-Bridge-Action: <action>`, Origin exactly PUBLIC_URL (missing refused). */
  function personAction(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    w: Who,
    action: string,
    max: number,
    run: (raw: string, username: string) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>,
    httpMethod = 'POST',
  ): void {
    if (req.method !== httpMethod) {
      req.resume();
      return empty(res, 405, { Allow: httpMethod });
    }
    if (!w) {
      req.resume();
      return json(res, 401, UNAUTHORIZED);
    }
    if (w.kind !== 'person') {
      req.resume();
      return json(res, 403, { error: 'host tokens may not do this' });
    }
    if (clean(req.headers[ACTION_HEADER], 40) !== action) {
      req.resume();
      return json(res, 403, { error: `missing X-Bridge-Action: ${action}` });
    }
    if (req.headers.origin !== cfg!.publicUrl) {
      req.resume();
      return json(res, 403, { error: 'bad origin' });
    }
    const username = w.row.username || w.row.sub;
    readBody(req, res, max).then((buf) => {
      if (!buf) return;
      Promise.resolve(run(buf.toString('utf8'), username)).then(
        (r) => {
          if (!res.headersSent && !res.destroyed) json(res, r.status, r.body);
        },
        () => {
          if (!res.headersSent && !res.destroyed) json(res, 500, { error: 'internal' });
        },
      );
    });
  }

  /** `GET /api/reports?limit=&before=<id>&session_id=&kind=`: newest first, full text (a person only). */
  function handleReports(res: http.ServerResponse, url: URL): void {
    const one = (k: string): string | undefined | null => {
      const all = url.searchParams.getAll(k);
      if (all.length === 0) return undefined;
      return all.length > 1 ? null : all[0];
    };
    const limit = intParam(url, 'limit');
    const before = one('before');
    const sessionId = one('session_id');
    const kind = one('kind');
    if (limit === null || before === null || sessionId === null || kind === null) return empty(res, 400);
    if (limit !== undefined && (limit < 1 || limit > REPORTS_MAX)) return empty(res, 400);
    if (kind !== undefined && !(KINDS as readonly string[]).includes(kind)) return empty(res, 400);
    let beforeSeq: number | undefined;
    if (before !== undefined) {
      const r = store.getReport(before);
      if (!r) return empty(res, 400);
      beforeSeq = r.seq;
    }
    const rows = store.listReports({ limit: limit ?? REPORTS_DEFAULT, beforeSeq, sessionId, kind });
    return json(res, 200, { items: rows.map(reportItem) });
  }

  function handleDecideHook(req: http.IncomingMessage, res: http.ServerResponse, p: string): void {
    const m = DECIDE_RE.exec(p);
    const notFound = () => {
      req.resume();
      json(res, 404, { error: 'not_found' });
    };
    const tok = bearer(req);
    const own = hostTokens ? hostTokens.match(tok) : null;
    if (!own) {
      req.resume();
      if (opts.token && tok && safeEqual(tok, opts.token)) return json(res, 403, { error: 'host token required' });
      return json(res, 401, { error: 'unauthorized' });
    }
    if (clean(req.headers['x-bridge-host'], 64).toLowerCase() !== own) {
      req.resume();
      return json(res, 403, { error: 'host mismatch' });
    }
    if (!m) return notFound();
    const [, id, gone] = m;
    const wantMethod = id && !gone ? 'GET' : 'POST';
    if (req.method !== wantMethod) {
      req.resume();
      return empty(res, 405, { Allow: wantMethod });
    }
    // Section 4: all of this exists only in sign-in mode. The hook exits quietly on "off"; nothing is stored.
    if (mode !== 'on' || !cfg) {
      req.resume();
      return json(res, 200, { state: 'off' });
    }
    if (id && !gone) return decisions.poll(own, id, res, notFound);
    if (id && gone) {
      req.resume();
      return decisions.hookGone(own, id, res, notFound);
    }
    readBody(req, res, DECIDE_BODY_MAX).then((buf) => {
      if (!buf) return;
      const body = parseHookRequest(buf.toString('utf8'));
      if (!body) return json(res, 400, { error: 'bad_request' });
      decisions.create(own, body, res);
    });
  }

  /** 2.1: `POST /api/requests/<id>/decision` (PHASE2.md section 4). */
  function handleDecision(req: http.IncomingMessage, res: http.ServerResponse, w: Who, rawId: string): void {
    if (req.method !== 'POST') {
      req.resume();
      return empty(res, 405, { Allow: 'POST' });
    }
    if (!w) {
      req.resume();
      return json(res, 401, UNAUTHORIZED);
    }
    if (w.kind !== 'person') {
      req.resume();
      return json(res, 403, { error: 'host tokens may not decide' });
    }
    if (clean(req.headers[ACTION_HEADER], 40) !== 'decide') {
      req.resume();
      return json(res, 403, { error: 'missing X-Bridge-Action: decide' });
    }
    // Unlike dismiss, a missing Origin is refused: a decision changes what happens on a host.
    if (req.headers.origin !== cfg!.publicUrl) {
      req.resume();
      return json(res, 403, { error: 'bad origin' });
    }
    const username = w.row.username || w.row.sub;
    readBody(req, res, DECISION_BODY_MAX).then((buf) => {
      if (!buf) return;
      const r = decisions.decide(rawId, buf.toString('utf8'), username);
      json(res, r.status, r.body);
    });
  }

  /** GET /api/terminal-log?limit=<n>: newest first. */
  function handleTerminalLog(res: http.ServerResponse, url: URL): void {
    const limit = intParam(url, 'limit');
    if (limit === null || (limit !== undefined && (limit < 1 || limit > TERMINAL_LOG_MAX))) return empty(res, 400);
    return json(res, 200, { items: store.listTerminalLog(limit ?? TERMINAL_LOG_DEFAULT) });
  }

  function tryAgain(ret: string): string {
    return `<p><a href="/auth/login?return=${escapeHtml(encodeURIComponent(ret))}">Try again</a></p>`;
  }

  async function handleAuth(req: http.IncomingMessage, res: http.ServerResponse, url: URL, p: string): Promise<void> {
    const c = cfg!;
    const o = oidc!;
    const method = req.method ?? 'GET';
    const isGet = method === 'GET' || method === 'HEAD';

    if (p === '/auth/signed-out') {
      req.resume();
      if (!isGet) return empty(res, 405, { Allow: 'GET, HEAD' });
      return html(res, 200, plainPage('Signed out', '<p>You are signed out of the Bridge.</p><p><a href="/auth/login">Sign in</a></p>'));
    }

    if (p === '/auth/login') {
      req.resume();
      if (!isGet) return empty(res, 405, { Allow: 'GET, HEAD' });
      const ret = safeReturn(url.searchParams.get('return'));
      const w = who(req);
      if (w && w.kind === 'person') return empty(res, 302, { Location: ret });
      if (!o.ready) return text(res, 503, 'The sign-in provider has not been reached yet. Try again in a minute.', { 'Retry-After': '30' });
      const { url: authUrl, flow } = await o.begin(ret);
      const id = flows.put(flow);
      return empty(res, 302, { Location: authUrl, 'Set-Cookie': flowCookie(id) });
    }

    if (p === '/auth/callback') {
      req.resume();
      if (!isGet) return empty(res, 405, { Allow: 'GET, HEAD' });
      if (!o.ready) return text(res, 503, 'The sign-in provider has not been reached yet. Try again in a minute.', { 'Retry-After': '30' });
      const clear = { 'Set-Cookie': clearCookie(FLOW_COOKIE) };
      const flow = flows.take(cookieValue(req, FLOW_COOKIE));
      if (!flow) {
        log('sign-in: callback refused: no pending sign-in for this browser (expired, already used, or cookie missing)');
        return html(res, 400, plainPage('Sign-in failed', '<p>This sign-in has expired or was already used.</p>' + tryAgain('/')), clear);
      }
      const fail = (why: string) => {
        log(`sign-in: callback refused: ${logSafe(why)}`);
        return html(res, 400, plainPage('Sign-in failed', '<p>The sign-in could not be completed.</p>' + tryAgain(flow.ret)), clear);
      };
      if (!safeEqual(url.searchParams.get('state') ?? '', flow.state)) return fail('state does not match');
      const err = url.searchParams.get('error');
      if (err !== null) return fail(`provider returned error ${err.slice(0, 40)}`);
      let person;
      try {
        person = await o.finish(new URL(`${c.publicUrl}/auth/callback${url.search}`), flow);
      } catch (e) {
        return fail((e as Error).message);
      }
      const label = person.username || person.email || person.sub;
      if (!isAllowed(c, { ...person.claims, sub: person.sub })) {
        log(`sign-in: ${logSafe(label)} authenticated but is not on the allow-list`);
        const out = o.endSessionUrl() ?? '/auth/signed-out';
        return html(
          res,
          403,
          plainPage(
            'Not allowed',
            `<p>The account ${escapeHtml(label)} is not allowed to use the Bridge.</p><p><a href="${escapeHtml(out)}">Sign out</a></p>`,
          ),
          clear,
        );
      }
      const { id } = authSessions.create(person);
      log(`sign-in: ${logSafe(label)} signed in`);
      res.setHeader('Set-Cookie', [clearCookie(FLOW_COOKIE), sessionCookie(id)]);
      return empty(res, 302, { Location: flow.ret });
    }

    if (p === '/auth/logout') {
      req.resume();
      if (method !== 'POST') return empty(res, 405, { Allow: 'POST' });
      const w = who(req);
      if (!w) return json(res, 401, UNAUTHORIZED);
      if (w.kind !== 'person') return json(res, 403, { error: 'host tokens cannot sign out' });
      if (clean(req.headers[ACTION_HEADER], 40) !== 'logout') return json(res, 403, { error: 'missing X-Bridge-Action: logout' });
      if (!originOk(req)) return json(res, 403, { error: 'bad origin' });
      authSessions.delete(w.row.hash);
      for (const [s, hash] of streamOwner) if (hash === w.row.hash) endStream(s);
      live.endPerson(w.row.hash);
      log(`sign-in: ${logSafe(w.row.username || w.row.sub)} signed out`);
      res.setHeader('Set-Cookie', clearCookie(SESSION_COOKIE));
      return json(res, 200, { ok: true, redirect: o.endSessionUrl() ?? '/auth/signed-out' });
    }

    req.resume();
    return empty(res, 404);
  }

  // Only WebSocket upgrades reach 'upgrade'; any other Upgrade header (e.g. h2c) is served as a plain request, as before 1.3.
  const server = http.createServer({ shouldUpgradeCallback: (req) => /^websocket$/i.test(String(req.headers.upgrade ?? '').trim()) }, handler);
  server.on('upgrade', (req, socket, head) => {
    // 4.1: the controller's token is refused on the agent socket (and every other route but /control/*).
    if (control && isControllerToken(bearer(req))) {
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: 30\r\nConnection: close\r\n\r\n{"error":"controller_refused"}');
      socket.destroy();
      return;
    }
    live.handleUpgrade(req, socket, head);
  });
  // 3.2: requestTimeout is per server, and an audio upload may take minutes; the 30 s limit on every other
  // request is kept by arriveWithin() in handler(). Headers must still arrive within 15 s.
  server.requestTimeout = 0;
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
    clearInterval(sessionCheckTimer);
    oidc?.stop();
    loader.stop();
    if (broadcastTimer) clearTimeout(broadcastTimer);
    for (const c of clients) {
      try {
        c.end();
      } catch {
        /* ignore */
      }
    }
    clients.clear();
    streamOwner.clear();
    decisions.close();
    tools.close();
    reviews.close();
    control?.close();
    steering.close();
    await live.close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    store.close();
  }

  return new Promise((resolve, reject) => {
    loader.start();
    server.once('error', (e) => {
      void live.close();
      oidc?.stop();
      loader.stop();
      store.close();
      reject(e);
    });
    server.listen(opts.port, () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : opts.port;
      // Discovery runs in the background: the hub serves (and takes hook events) while the provider is down.
      oidc?.start();
      resolve({ port, close, live, decisions, tools, steering, reviews, control, attachments });
    });
  });
}

export { excerpt };
