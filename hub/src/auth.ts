// Sign-in sessions, pending sign-in flows, cookies and the plain auth pages
// (PHASE1.md section 6). Only the SHA-256 of a session id is stored.
import * as crypto from 'node:crypto';
import type { Store, AuthSessionRow } from './db';
import type { PendingFlow, Person } from './oidc';

export const SESSION_COOKIE = '__Host-bridge';
export const FLOW_COOKIE = '__Host-bridge-flow';
export const SESSION_ABSOLUTE_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
/** last_seen_at is written at most this often. */
export const SESSION_TOUCH_MS = 60 * 1000;
export const FLOW_TTL_MS = 10 * 60 * 1000;
/** Unauthenticated callers can start flows; cap what they can make the hub hold. */
export const FLOW_MAX = 1000;

export function sha256hex(s: string): string {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

function randomId(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/** `__Host-` cookies: Secure, Path=/, no Domain. */
function cookie(name: string, value: string, maxAgeS: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}`;
}

export function sessionCookie(id: string): string {
  return cookie(SESSION_COOKIE, id, Math.floor(SESSION_ABSOLUTE_MS / 1000));
}
export function flowCookie(id: string): string {
  return cookie(FLOW_COOKIE, id, Math.floor(FLOW_TTL_MS / 1000));
}
export function clearCookie(name: string): string {
  return cookie(name, '', 0);
}

export class AuthSessions {
  constructor(
    private readonly store: Store,
    private readonly now: () => number,
  ) {}

  create(p: Person): { id: string; row: AuthSessionRow } {
    const id = randomId();
    const t = this.now();
    const row: AuthSessionRow = {
      hash: sha256hex(id),
      sub: p.sub.slice(0, 200),
      username: p.username,
      name: p.name,
      email: p.email,
      created_at: new Date(t).toISOString(),
      last_seen_at: new Date(t).toISOString(),
      expires_at: new Date(t + SESSION_ABSOLUTE_MS).toISOString(),
    };
    this.store.createAuthSession(row);
    return { id, row };
  }

  /** The session for a cookie value, or null. Ends sessions past their time; records use at most once a minute. */
  lookup(id: string, touch = true): AuthSessionRow | null {
    if (!id || id.length > 100) return null;
    return this.byHash(sha256hex(id), touch);
  }

  byHash(hash: string, touch: boolean): AuthSessionRow | null {
    const row = this.store.getAuthSession(hash);
    if (!row) return null;
    const t = this.now();
    if (!this.alive(row, t)) {
      this.store.deleteAuthSession(hash);
      return null;
    }
    if (touch && t - Date.parse(row.last_seen_at) >= SESSION_TOUCH_MS) {
      row.last_seen_at = new Date(t).toISOString();
      this.store.touchAuthSession(hash, row.last_seen_at);
    }
    return row;
  }

  alive(row: AuthSessionRow, t = this.now()): boolean {
    return t < Date.parse(row.expires_at) && t - Date.parse(row.last_seen_at) < SESSION_IDLE_MS;
  }

  delete(hash: string): void {
    this.store.deleteAuthSession(hash);
  }

  prune(): number {
    return this.store.pruneAuthSessions(this.now(), SESSION_IDLE_MS);
  }
}

/** Pending sign-in flows, held in memory, single use, 10 minutes. The browser holds only a random id. */
export class PendingFlows {
  private readonly flows = new Map<string, PendingFlow & { exp: number }>();
  constructor(private readonly now: () => number) {}

  put(flow: PendingFlow): string {
    const t = this.now();
    for (const [k, v] of this.flows) if (v.exp <= t) this.flows.delete(k);
    while (this.flows.size >= FLOW_MAX) {
      const oldest = this.flows.keys().next().value as string;
      this.flows.delete(oldest);
    }
    const id = randomId();
    this.flows.set(sha256hex(id), { ...flow, exp: t + FLOW_TTL_MS });
    return id;
  }

  /** Removes and returns the flow (single use), or null if unknown or expired. */
  take(id: string): PendingFlow | null {
    if (!id || id.length > 100) return null;
    const k = sha256hex(id);
    const f = this.flows.get(k);
    if (!f) return null;
    this.flows.delete(k);
    if (f.exp <= this.now()) return null;
    return { state: f.state, nonce: f.nonce, verifier: f.verifier, ret: f.ret };
  }

  get size(): number {
    return this.flows.size;
  }
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** A plain page: no scripts, no styles (the CSP allows neither inline). `bodyHtml` must already be escaped. */
export function plainPage(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)} · Bridge</title></head>
<body>
<h1>${escapeHtml(title)}</h1>
${bodyHtml}
</body>
</html>
`;
}
