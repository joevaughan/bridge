// Sign-in (docs/PHASE1.md 1.2, sections 6 to 9). Pure helpers first (tested),
// then the small amount of browser glue that uses them.

/** Seconds after a redirect to sign-in within which a second refusal means "did not hold". */
export const GUARD_MS = 30_000;
const GUARD_KEY = 'bridge.signin.redirectAt';

export interface Store {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

export function memoryStore(): Store {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
  };
}

const fallback = memoryStore();

/** sessionStorage when it works (it can throw when storage is blocked), else memory. */
export function browserStore(): Store {
  try {
    const s = window.sessionStorage;
    const probe = GUARD_KEY + '.probe';
    s.setItem(probe, '1');
    s.removeItem(probe);
    return s;
  } catch {
    return fallback;
  }
}

/** A same-site path only: one leading "/", no "//", no backslash, no control characters. Else "/". */
export function sameSitePath(p: string): string {
  // eslint-disable-next-line no-control-regex
  if (typeof p !== 'string' || !p.startsWith('/') || p.startsWith('//') || p.includes('\\') || /[\u0000-\u001f\u007f]/.test(p)) return '/';
  return p;
}

/** `/auth/login?return=<path and query>`; never an absolute URL, never the hash. */
export function loginUrl(loc: { pathname: string; search: string }): string {
  const path = sameSitePath((loc.pathname || '/') + (loc.search || ''));
  return '/auth/login?return=' + encodeURIComponent(path);
}

/** Where "Try again" goes. */
export const RETRY_URL = '/auth/login?return=/';

export type GuardAction = 'redirect' | 'blocked';

/**
 * Call when the hub refuses us. If we were sent to sign-in less than GUARD_MS ago
 * and are refused again, answer 'blocked' (show the message, do not redirect).
 * Otherwise remember the time and answer 'redirect'.
 */
export function guard(store: Store, now: number): GuardAction {
  let last = NaN;
  try {
    last = Number(store.getItem(GUARD_KEY));
  } catch {
    last = NaN;
  }
  if (Number.isFinite(last) && last > 0 && now - last >= 0 && now - last < GUARD_MS) return 'blocked';
  try {
    store.setItem(GUARD_KEY, String(now));
  } catch {
    /* in-memory flag in the caller still stops a second redirect on this page */
  }
  return 'redirect';
}

/** Signed in properly: forget the redirect. */
export function clearGuard(store: Store): void {
  try {
    store.removeItem(GUARD_KEY);
  } catch {
    /* ignore */
  }
}

export type Me =
  | { kind: 'person'; name: string; username: string }
  | { kind: 'none' } // sign-in is off (auth none), an older hub (404), or a host token: show nothing new
  | { kind: 'unknown' } // a 5xx, a network failure or an answer we cannot read: show nothing, decide nothing
  | { kind: 'unauthorized' };

/** Read an answer from GET /api/me: its HTTP status and (when it parsed) its JSON body. */
export function readMe(status: number, body: unknown): Me {
  if (status === 401) return { kind: 'unauthorized' };
  if (status === 404) return { kind: 'none' };
  if (status < 200 || status >= 300 || !body || typeof body !== 'object') return { kind: 'unknown' };
  const o = body as { auth?: unknown; user?: unknown };
  if (o.auth === 'none' || o.auth === 'host') return { kind: 'none' };
  if (o.auth !== 'oidc' || !o.user || typeof o.user !== 'object') return { kind: 'unknown' };
  const u = o.user as { name?: unknown; username?: unknown; email?: unknown };
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const username = str(u.username);
  const name = str(u.name) || username || str(u.email);
  if (!name) return { kind: 'unknown' };
  return { kind: 'person', name, username };
}

/** Where to go after logout: the hub's `redirect` when it is a path or an http(s) URL, else /auth/signed-out. */
export function logoutTarget(body: unknown): string {
  const r = body && typeof body === 'object' ? (body as { redirect?: unknown }).redirect : undefined;
  if (typeof r === 'string' && r) {
    if (r.startsWith('/') && sameSitePath(r) === r) return r;
    if (/^https?:\/\/[^\s\\]+$/i.test(r)) return r;
  }
  return '/auth/signed-out';
}

// ---- browser glue ---------------------------------------------------------------

type Mode = 'unknown' | 'oidc' | 'none';
let mode: Mode = 'unknown';
let redirecting = false;
let failed = false;
const listeners = new Set<(failed: boolean) => void>();

export function onSignInFailed(cb: (failed: boolean) => void): () => void {
  listeners.add(cb);
  cb(failed);
  return () => void listeners.delete(cb);
}

export function noteMode(m: Me): void {
  if (m.kind === 'person') {
    mode = 'oidc';
    clearGuard(browserStore());
  } else if (m.kind === 'none') mode = 'none';
}

/**
 * The hub answered 401 (or the stream failed and /api/me answered 401).
 * Returns 'ignored' when the hub is known not to use sign-in (old behaviour stays).
 */
export function unauthorized(): 'redirected' | 'blocked' | 'ignored' {
  if (mode === 'none') return 'ignored';
  if (redirecting) return 'redirected';
  if (failed) return 'blocked';
  if (guard(browserStore(), Date.now()) === 'blocked') {
    failed = true;
    listeners.forEach((f) => f(true));
    return 'blocked';
  }
  redirecting = true;
  window.location.assign(loginUrl(window.location));
  return 'redirected';
}

/** Fetch /api/me; on 401 hand over to `unauthorized()`. */
export async function fetchMe(): Promise<Me> {
  try {
    const r = await fetch('/api/me', { cache: 'no-store' });
    let body: unknown = null;
    if (r.ok) {
      try {
        body = await r.json();
      } catch {
        body = null;
      }
    }
    const me = readMe(r.status, body);
    noteMode(me);
    if (me.kind === 'unauthorized') unauthorized();
    return me;
  } catch {
    return { kind: 'unknown' };
  }
}

/** POST /auth/logout, then leave. Rejects only when the request could not be made. */
export async function signOut(): Promise<void> {
  // The hub closes the event stream as the session ends. Without this, the 401 that follows
  // would send the browser straight back to sign-in, and a provider that still knows the
  // person would sign them in again.
  redirecting = true;
  let r: Response;
  try {
    r = await fetch('/auth/logout', { method: 'POST', cache: 'no-store', headers: { 'X-Bridge-Action': 'logout' } });
  } catch (e) {
    redirecting = false;
    throw e;
  }
  let body: unknown = null;
  try {
    body = await r.json();
  } catch {
    body = null;
  }
  // 401: the session was already gone. Any other refusal leaves us signed in, so say so.
  if (!r.ok && r.status !== 401) {
    redirecting = false;
    throw new Error('HTTP ' + r.status);
  }
  window.location.assign(r.ok ? logoutTarget(body) : '/auth/signed-out');
}
