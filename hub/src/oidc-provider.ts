// A small OpenID provider for tests and local development (PHASE1.md section 10).
// Standard library only. Serves discovery, JWKS, authorize (approves at once,
// no login form), token, userinfo and end-session; signs RS256 ID tokens; and
// can be told to misbehave. Used by the tests and by scripts/dev-oidc.mjs.
// NOT for production: it signs in whoever follows the authorize link.
import * as http from 'node:http';
import * as crypto from 'node:crypto';

export type Misbehaviour =
  | 'none'
  | 'wrong-nonce'
  | 'wrong-aud'
  | 'wrong-iss'
  | 'expired'
  | 'bad-signature'
  | 'error-redirect'
  | 'thin-id-token'
  | 'hang-token'
  | 'down';

export interface ProviderUser {
  sub: string;
  preferred_username: string;
  name: string;
  email: string;
  email_verified: boolean;
  groups: string[];
}

export interface ProviderOptions {
  port?: number;
  host?: string;
  /** Path of the issuer, e.g. `/application/o/bridge/`. Default `/`. */
  issuerPath?: string;
  /** Host name used in the issuer URL. Default `127.0.0.1`. */
  publicHost?: string;
  clientId: string;
  clientSecret: string;
  /** Exact redirect URIs accepted. Empty = any (tests only). */
  redirectUris?: string[];
  user?: Partial<ProviderUser>;
  /** Advertise end_session_endpoint. Default true. */
  endSession?: boolean;
  log?: (line: string) => void;
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  auth: string;
  body: Record<string, string>;
}

export interface TestProvider {
  issuer: string;
  port: number;
  user: ProviderUser;
  mode: Misbehaviour;
  requests: RecordedRequest[];
  /** Every authorization code and token issued (so tests can check they are never logged). */
  issued: string[];
  /** Signs future ID tokens with a new key (new kid); the JWKS serves both. */
  rotateKey(dropOld?: boolean): void;
  close(): Promise<void>;
}

function b64url(b: Buffer | string): string {
  return Buffer.from(b).toString('base64url');
}

function rand(n = 24): string {
  return crypto.randomBytes(n).toString('base64url');
}

interface Key {
  kid: string;
  privateKey: crypto.KeyObject;
  jwk: Record<string, unknown>;
}

function newKey(): Key {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = rand(8);
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' } };
}

function sign(key: Key, payload: Record<string, unknown>): string {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: key.kid }));
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), key.privateKey);
  return `${head}.${body}.${b64url(sig)}`;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export async function startProvider(o: ProviderOptions): Promise<TestProvider> {
  const log = o.log ?? (() => {});
  const issuerPath = (o.issuerPath ?? '/').replace(/\/?$/, '/');
  const keys: Key[] = [newKey()];
  const codes = new Map<string, { redirectUri: string; challenge: string; nonce: string; exp: number }>();
  const accessTokens = new Set<string>();
  const hanging = new Set<http.ServerResponse>();

  const p: TestProvider = {
    issuer: '',
    port: 0,
    user: {
      sub: 'user-1',
      preferred_username: 'joe',
      name: 'Joe Tester',
      email: 'joe@example.test',
      email_verified: true,
      groups: ['bridge-users'],
      ...(o.user ?? {}),
    },
    mode: 'none',
    requests: [],
    issued: [],
    rotateKey(dropOld = false) {
      keys.unshift(newKey());
      if (dropOld) keys.length = 1;
    },
    close: async () => {},
  };

  function send(res: http.ServerResponse, code: number, type: string, body: string, extra: Record<string, string> = {}) {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Content-Length': String(Buffer.byteLength(body)), ...extra });
    res.end(body);
  }
  const json = (res: http.ServerResponse, code: number, body: unknown) => send(res, code, 'application/json', JSON.stringify(body));

  function readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', () => resolve(''));
    });
  }

  function clientOk(req: http.IncomingMessage, form: URLSearchParams): boolean {
    const h = req.headers.authorization ?? '';
    const m = /^Basic\s+(.+)$/i.exec(h);
    if (m) {
      const [id, secret] = Buffer.from(m[1], 'base64').toString('utf8').split(':').map((x) => decodeURIComponent(x));
      return id === o.clientId && secret === o.clientSecret;
    }
    return form.get('client_id') === o.clientId && form.get('client_secret') === o.clientSecret;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://provider.local');
    const rel = url.pathname.startsWith(issuerPath) ? url.pathname.slice(issuerPath.length - 1) : url.pathname;
    const bodyText = req.method === 'POST' ? await readBody(req) : '';
    const form = new URLSearchParams(bodyText);
    p.requests.push({
      method: req.method ?? '',
      path: rel,
      query: Object.fromEntries(url.searchParams),
      auth: req.headers.authorization ?? '',
      body: Object.fromEntries(form),
    });
    const iss = p.issuer;
    const now = Math.floor(Date.now() / 1000);

    if (p.mode === 'down') return send(res, 503, 'text/plain', 'down');

    if (rel === '/.well-known/openid-configuration') {
      return json(res, 200, {
        issuer: iss,
        authorization_endpoint: iss + 'authorize',
        token_endpoint: iss + 'token',
        userinfo_endpoint: iss + 'userinfo',
        jwks_uri: iss + 'jwks',
        ...(o.endSession === false ? {} : { end_session_endpoint: iss + 'end-session' }),
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        scopes_supported: ['openid', 'profile', 'email'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
        code_challenge_methods_supported: ['S256'],
        claims_supported: ['sub', 'preferred_username', 'name', 'email', 'email_verified', 'groups'],
      });
    }
    if (rel === '/jwks') return json(res, 200, { keys: keys.map((k) => k.jwk) });

    if (rel === '/authorize') {
      const q = url.searchParams;
      const redirectUri = q.get('redirect_uri') ?? '';
      if (q.get('client_id') !== o.clientId) return send(res, 400, 'text/plain', 'unknown client_id');
      if (o.redirectUris && o.redirectUris.length > 0 && !o.redirectUris.includes(redirectUri)) {
        return send(res, 400, 'text/plain', 'redirect_uri not registered');
      }
      if (q.get('response_type') !== 'code') return send(res, 400, 'text/plain', 'response_type must be code');
      if (q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) return send(res, 400, 'text/plain', 'PKCE S256 required');
      if (!(q.get('scope') ?? '').split(' ').includes('openid')) return send(res, 400, 'text/plain', 'scope must include openid');
      const back = new URL(redirectUri);
      if (p.mode === 'error-redirect') {
        back.searchParams.set('error', 'access_denied');
        back.searchParams.set('error_description', '<script>alert("x")</script> denied');
        back.searchParams.set('state', q.get('state') ?? '');
        return send(res, 302, 'text/plain', '', { Location: back.href });
      }
      const code = rand();
      p.issued.push(code);
      codes.set(code, { redirectUri, challenge: q.get('code_challenge') ?? '', nonce: q.get('nonce') ?? '', exp: now + 60 });
      back.searchParams.set('code', code);
      back.searchParams.set('state', q.get('state') ?? '');
      back.searchParams.set('iss', iss);
      log(`dev-oidc: approved sign-in for ${p.user.preferred_username}`);
      return send(res, 302, 'text/plain', '', { Location: back.href });
    }

    if (rel === '/token' && req.method === 'POST') {
      if (p.mode === 'hang-token') {
        hanging.add(res);
        res.on('close', () => hanging.delete(res));
        return;
      }
      if (!clientOk(req, form)) return json(res, 401, { error: 'invalid_client' });
      if (form.get('grant_type') !== 'authorization_code') return json(res, 400, { error: 'unsupported_grant_type' });
      const code = form.get('code') ?? '';
      const c = codes.get(code);
      codes.delete(code);
      if (!c || c.exp < now) return json(res, 400, { error: 'invalid_grant' });
      if (form.get('redirect_uri') !== c.redirectUri) return json(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri' });
      const verifier = form.get('code_verifier') ?? '';
      if (b64url(crypto.createHash('sha256').update(verifier).digest()) !== c.challenge) {
        return json(res, 400, { error: 'invalid_grant', error_description: 'pkce' });
      }
      const u = p.user;
      const profile =
        p.mode === 'thin-id-token'
          ? {}
          : { preferred_username: u.preferred_username, name: u.name, email: u.email, email_verified: u.email_verified, groups: u.groups };
      const claims: Record<string, unknown> = {
        iss: p.mode === 'wrong-iss' ? 'https://evil.example/' : iss,
        sub: u.sub,
        aud: p.mode === 'wrong-aud' ? 'someone-else' : o.clientId,
        iat: p.mode === 'expired' ? now - 7200 : now,
        exp: p.mode === 'expired' ? now - 3600 : now + 300,
        auth_time: now,
        nonce: p.mode === 'wrong-nonce' ? 'not-the-nonce' : c.nonce,
        ...profile,
      };
      let idToken = sign(keys[0], claims);
      if (p.mode === 'bad-signature') {
        // Same header and claims, signed by a key that is not in the JWKS.
        const rogue = newKey();
        rogue.kid = keys[0].kid;
        idToken = sign(rogue, claims);
      }
      const at = rand();
      accessTokens.add(at);
      p.issued.push(at, idToken);
      return json(res, 200, { access_token: at, token_type: 'Bearer', expires_in: 300, id_token: idToken });
    }

    if (rel === '/userinfo') {
      const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
      if (!m || !accessTokens.has(m[1])) return json(res, 401, { error: 'invalid_token' });
      const u = p.user;
      return json(res, 200, { sub: u.sub, preferred_username: u.preferred_username, name: u.name, email: u.email, email_verified: u.email_verified, groups: u.groups });
    }

    if (rel === '/end-session') {
      const target = url.searchParams.get('post_logout_redirect_uri') ?? '';
      const ok = !o.redirectUris || o.redirectUris.length === 0 || o.redirectUris.some((r) => new URL(r).origin === safeOrigin(target));
      if (target && ok) return send(res, 302, 'text/plain', '', { Location: target });
      return send(res, 200, 'text/html; charset=utf-8', `<!doctype html><title>Signed out</title><p>Signed out of the test provider.</p>${target ? `<p>${esc(target)}</p>` : ''}`);
    }

    return send(res, 404, 'text/plain', 'not found');
  });

  function safeOrigin(s: string): string {
    try {
      return new URL(s).origin;
    } catch {
      return '';
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port ?? 0, o.host ?? '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  p.port = typeof addr === 'object' && addr ? addr.port : (o.port ?? 0);
  p.issuer = `http://${o.publicHost ?? '127.0.0.1'}:${p.port}${issuerPath}`;
  p.close = () =>
    new Promise<void>((resolve) => {
      for (const r of hanging) r.destroy();
      server.close(() => resolve());
      server.closeAllConnections();
    });
  return p;
}
