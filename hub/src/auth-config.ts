// Increment 1.2 settings (PHASE1.md section 5) and host tokens (section 7).
// Error reasons name the variable, never a value.
import * as crypto from 'node:crypto';

export interface SigninEnv {
  PUBLIC_URL?: string;
  OIDC_ISSUER?: string;
  OIDC_CLIENT_ID?: string;
  OIDC_CLIENT_SECRET?: string;
  OIDC_ALLOWED_USERS?: string;
  OIDC_ALLOWED_GROUPS?: string;
}

export interface SigninConfig {
  /** Exactly `scheme://host[:port]`. */
  publicUrl: string;
  /** `host[:port]` of PUBLIC_URL, lower case, as a browser sends it in `Host`. */
  publicHost: string;
  https: boolean;
  issuer: URL;
  /** The issuer is `http://localhost` / `http://127.0.0.1` (development only). */
  insecureIssuer: boolean;
  clientId: string;
  clientSecret: string;
  /** Lower case. */
  allowedUsers: string[];
  allowedGroups: string[];
}

export type SigninSettings =
  | { mode: 'off' }
  | { mode: 'on'; config: SigninConfig }
  | { mode: 'broken'; reason: string };

const MIN_TOKEN = 24;

function val(v: string | undefined): string {
  return typeof v === 'string' ? v.trim() : '';
}

function list(v: string | undefined): string[] {
  return val(v)
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x.length > 0);
}

/** `http://localhost[:port]` and `http://127.0.0.1[:port]`: the only plain-http addresses allowed. */
export function isLocalHttp(u: URL): boolean {
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
}

/** Section 5. Sign-in mode is on when OIDC_ISSUER is set. */
export function parseSignin(env: SigninEnv): SigninSettings {
  const issuerRaw = val(env.OIDC_ISSUER);
  if (!issuerRaw) return { mode: 'off' };
  const broken = (reason: string): SigninSettings => ({ mode: 'broken', reason });

  const missing: string[] = [];
  const publicRaw = val(env.PUBLIC_URL);
  const clientId = val(env.OIDC_CLIENT_ID);
  const clientSecret = val(env.OIDC_CLIENT_SECRET);
  const users = list(env.OIDC_ALLOWED_USERS);
  const groups = list(env.OIDC_ALLOWED_GROUPS);
  if (!publicRaw) missing.push('PUBLIC_URL');
  if (!clientId) missing.push('OIDC_CLIENT_ID');
  if (!clientSecret) missing.push('OIDC_CLIENT_SECRET');
  if (users.length === 0 && groups.length === 0) missing.push('OIDC_ALLOWED_USERS or OIDC_ALLOWED_GROUPS');
  if (missing.length > 0) return broken(`${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set`);

  let pub: URL;
  try {
    pub = new URL(publicRaw);
  } catch {
    return broken('PUBLIC_URL is not a valid URL');
  }
  if (pub.protocol !== 'https:' && !isLocalHttp(pub)) {
    return broken('PUBLIC_URL must be https:// (plain http only for localhost or 127.0.0.1)');
  }
  if (pub.origin !== publicRaw) {
    return broken('PUBLIC_URL must be exactly scheme://host[:port], lower case, with no path and no trailing slash');
  }

  let issuer: URL;
  try {
    issuer = new URL(issuerRaw);
  } catch {
    return broken('OIDC_ISSUER is not a valid URL');
  }
  if (issuer.protocol !== 'https:' && !isLocalHttp(issuer)) {
    return broken('OIDC_ISSUER must be https:// (plain http only for localhost or 127.0.0.1)');
  }
  if (issuer.search || issuer.hash || issuer.username || issuer.password) {
    return broken('OIDC_ISSUER must not carry a query, fragment or credentials');
  }

  return {
    mode: 'on',
    config: {
      publicUrl: pub.origin,
      publicHost: pub.host.toLowerCase(),
      https: pub.protocol === 'https:',
      issuer,
      insecureIssuer: issuer.protocol === 'http:',
      clientId,
      clientSecret,
      allowedUsers: users.map((u) => u.toLowerCase()),
      allowedGroups: groups,
    },
  };
}

// ---- Allow-list (section 5) -------------------------------------------------

export interface PersonClaims {
  sub: string;
  preferred_username?: unknown;
  email?: unknown;
  email_verified?: unknown;
  name?: unknown;
  groups?: unknown;
}

/** A person is let in by username, by verified email (ignoring case), or by group (exact). */
export function isAllowed(cfg: Pick<SigninConfig, 'allowedUsers' | 'allowedGroups'>, c: PersonClaims): boolean {
  const users = new Set(cfg.allowedUsers);
  if (typeof c.preferred_username === 'string' && c.preferred_username && users.has(c.preferred_username.toLowerCase())) return true;
  if (c.email_verified === true && typeof c.email === 'string' && c.email && users.has(c.email.toLowerCase())) return true;
  if (Array.isArray(c.groups) && cfg.allowedGroups.length > 0) {
    for (const g of c.groups) if (typeof g === 'string' && cfg.allowedGroups.includes(g)) return true;
  }
  return false;
}

// ---- return= sanitising (section 6) ----------------------------------------

/**
 * Keeps `return` only when it is a same-site path: starts with a single `/`,
 * no `//`, no `\`, no control characters, no scheme. Anything else is `/`.
 * The result is re-serialised by the URL parser, so it is safe in a Location header.
 */
export function safeReturn(v: string | null | undefined): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 2048) return '/';
  if (v[0] !== '/' || v.includes('//') || v.includes('\\')) return '/';
  if (/[\u0000-\u001f\u007f-\u009f\s]/.test(v)) return '/';
  let u: URL;
  try {
    u = new URL(v, 'http://bridge.invalid');
  } catch {
    return '/';
  }
  if (u.origin !== 'http://bridge.invalid') return '/';
  const out = u.pathname + u.search;
  if (!out.startsWith('/') || out.startsWith('//') || out.startsWith('/auth/')) return '/';
  return out;
}

// ---- Host tokens (section 7) --------------------------------------------------

function digest(s: string): Buffer {
  return crypto.createHash('sha256').update(s, 'utf8').digest();
}

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type HostTokensParse =
  | { state: 'unset' }
  | { state: 'ok'; tokens: HostTokens }
  | { state: 'invalid'; reason: string };

/** Parses `BRIDGE_HOST_TOKENS` (`host=token,host=token`). Reasons never contain a token. */
export function parseHostTokens(raw: string | undefined): HostTokensParse {
  const s = val(raw);
  if (!s) return { state: 'unset' };
  const entries: Array<{ host: string; token: string }> = [];
  const parts = s.split(',');
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i].trim();
    const n = i + 1;
    if (!part) return { state: 'invalid', reason: `BRIDGE_HOST_TOKENS entry ${n} is empty` };
    const eq = part.indexOf('=');
    if (eq <= 0) return { state: 'invalid', reason: `BRIDGE_HOST_TOKENS entry ${n} is not host=token` };
    const host = part.slice(0, eq).trim();
    const token = part.slice(eq + 1).trim();
    if (!HOST_RE.test(host)) return { state: 'invalid', reason: `BRIDGE_HOST_TOKENS entry ${n} has an invalid host name` };
    if (token.length < MIN_TOKEN) {
      return { state: 'invalid', reason: `BRIDGE_HOST_TOKENS entry ${n} (${host}) has a token shorter than ${MIN_TOKEN} characters` };
    }
    if (/\s|,/.test(token)) return { state: 'invalid', reason: `BRIDGE_HOST_TOKENS entry ${n} (${host}) has whitespace in its token` };
    if (entries.some((e) => e.host.toLowerCase() === host.toLowerCase())) {
      return { state: 'invalid', reason: `BRIDGE_HOST_TOKENS names host ${host} twice` };
    }
    if (entries.some((e) => e.token === token)) {
      return { state: 'invalid', reason: `BRIDGE_HOST_TOKENS entry ${n} (${host}) reuses another host's token` };
    }
    entries.push({ host, token });
  }
  return { state: 'ok', tokens: new HostTokens(entries) };
}

export class HostTokens {
  private readonly entries: Array<{ host: string; digest: Buffer }>;
  constructor(entries: Array<{ host: string; token: string }>) {
    this.entries = entries.map((e) => ({ host: e.host.toLowerCase(), digest: digest(e.token) }));
  }

  get size(): number {
    return this.entries.length;
  }

  /** The host (lower case) a token belongs to, or null. Compares every entry, in constant time, over digests. */
  match(token: string): string | null {
    if (!token) return null;
    const d = digest(token);
    let found: string | null = null;
    for (const e of this.entries) {
      if (crypto.timingSafeEqual(d, e.digest) && found === null) found = e.host;
    }
    return found;
  }
}
