// Increment 1.2: sign-in (PHASE1.md sections 5 to 10). No network: the
// OpenID provider runs in-process on 127.0.0.1 (src/oidc-provider.ts).
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { boot, tmp, post, E, readSse } from './testkit';
import type { AppOptions } from './app';
import { startProvider, TestProvider, ProviderOptions } from './oidc-provider';
import { SigninEnv, parseSignin, parseHostTokens, safeReturn, isAllowed } from './auth-config';

const PUBLIC = 'http://localhost:8700';
const HOSTHDR = 'localhost:8700';
const SECRET = 'client-secret-0123456789-abcdefghij';
const FYRE_TOKEN = 'fyre-token-0123456789abcdefghijkl';
const PYRA_TOKEN = 'pyra-token-0123456789abcdefghijkl';
const SHARED = 'shared-intake-token-0123456789xyz';
const HOST_TOKENS = `fyre=${FYRE_TOKEN},PYRA=${PYRA_TOKEN}`;

// ---- helpers ------------------------------------------------------------------

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  cookies: string[];
}

/** One HTTP request with full control of Host and cookies. SSE responses return after the headers. */
function req(base: string, p: string, o: { method?: string; headers?: Record<string, string>; host?: string; body?: string } = {}): Promise<Res> {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const r = http.request(
      { host: u.hostname, port: u.port, path: p, method: o.method ?? 'GET', headers: { Host: o.host ?? HOSTHDR, ...(o.headers ?? {}) } },
      (res) => {
        const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
        if (String(res.headers['content-type'] ?? '').startsWith('text/event-stream')) {
          res.destroy();
          return resolve({ status: res.statusCode ?? 0, headers: res.headers, body: '', cookies });
        }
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

function cookiePair(setCookie: string[], name: string): string {
  const c = setCookie.find((x) => x.startsWith(name + '='));
  return c ? c.split(';')[0] : '';
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

interface Ctx {
  base: string;
  dataDir: string;
  prov: TestProvider;
  logs: string[];
  close(): Promise<void>;
}

function signinEnv(prov: TestProvider, over: Partial<SigninEnv> = {}): SigninEnv {
  return {
    PUBLIC_URL: PUBLIC,
    OIDC_ISSUER: prov.issuer,
    OIDC_CLIENT_ID: 'bridge',
    OIDC_CLIENT_SECRET: SECRET,
    OIDC_ALLOWED_USERS: 'joe',
    ...over,
  };
}

async function start(
  o: { env?: Partial<SigninEnv>; app?: Partial<AppOptions>; prov?: Partial<ProviderOptions>; waitDiscovery?: boolean } = {},
): Promise<Ctx> {
  const prov = await startProvider({ clientId: 'bridge', clientSecret: SECRET, redirectUris: [PUBLIC + '/auth/callback'], ...(o.prov ?? {}) });
  const logs: string[] = [];
  const { app, base, dataDir } = await boot({
    log: (l) => logs.push(l),
    signin: signinEnv(prov, o.env),
    hostTokens: HOST_TOKENS,
    token: SHARED,
    oidcTimeoutS: 2,
    oidcBackoffMs: [50],
    ...(o.app ?? {}),
  });
  if (o.waitDiscovery !== false) await waitFor(() => logs.some((l) => l.includes('discovery ok')));
  return {
    base,
    dataDir,
    prov,
    logs,
    close: async () => {
      await app.close();
      await prov.close();
    },
  };
}

/** Drives login -> provider -> callback. Returns the callback response and the session cookie pair. */
async function signIn(c: Ctx, ret = '/'): Promise<{ cb: Res; session: string; flow: string; callbackPath: string }> {
  const login = await req(c.base, '/auth/login?return=' + encodeURIComponent(ret));
  assert.equal(login.status, 302, `login: ${login.status} ${login.body}`);
  const flow = cookiePair(login.cookies, '__Host-bridge-flow');
  assert.ok(flow, 'flow cookie set');
  const auth = await fetch(String(login.headers.location), { redirect: 'manual' });
  assert.equal(auth.status, 302);
  const back = new URL(auth.headers.get('location')!);
  assert.equal(back.origin + back.pathname, PUBLIC + '/auth/callback');
  const callbackPath = back.pathname + back.search;
  const cb = await req(c.base, callbackPath, { headers: { Cookie: flow } });
  return { cb, session: cookiePair(cb.cookies, '__Host-bridge'), flow, callbackPath };
}

function assertNoSecrets(texts: string[], extra: string[] = []): void {
  const secrets = [SECRET, FYRE_TOKEN, PYRA_TOKEN, SHARED, ...extra].filter((s) => s && s.length >= 8);
  for (const t of texts) for (const s of secrets) assert.ok(!t.includes(s), `a secret leaked into: ${t.slice(0, 200)}`);
}

function sessionValue(pair: string): string {
  return pair.slice(pair.indexOf('=') + 1);
}

// ---- settings -------------------------------------------------------------------

test('settings: sign-in mode is off without OIDC_ISSUER; each incomplete or invalid setting is named, never its value', () => {
  assert.deepEqual(parseSignin({}), { mode: 'off' });
  assert.deepEqual(parseSignin({ PUBLIC_URL: PUBLIC, OIDC_CLIENT_SECRET: SECRET }), { mode: 'off' });
  const full: SigninEnv = {
    PUBLIC_URL: 'https://bridge.example.test',
    OIDC_ISSUER: 'https://auth.example.test/application/o/bridge/',
    OIDC_CLIENT_ID: 'bridge',
    OIDC_CLIENT_SECRET: SECRET,
    OIDC_ALLOWED_USERS: 'Joe, joe@example.test',
  };
  const ok = parseSignin(full);
  assert.equal(ok.mode, 'on');
  if (ok.mode === 'on') {
    assert.deepEqual(ok.config.allowedUsers, ['joe', 'joe@example.test']);
    assert.equal(ok.config.https, true);
    assert.equal(ok.config.publicHost, 'bridge.example.test');
  }
  const cases: Array<[Partial<SigninEnv>, RegExp]> = [
    [{ PUBLIC_URL: '' }, /^PUBLIC_URL is not set$/],
    [{ OIDC_CLIENT_ID: '' }, /^OIDC_CLIENT_ID is not set$/],
    [{ OIDC_CLIENT_SECRET: '  ' }, /^OIDC_CLIENT_SECRET is not set$/],
    [{ OIDC_ALLOWED_USERS: ' , ' }, /OIDC_ALLOWED_USERS or OIDC_ALLOWED_GROUPS is not set/],
    [{ OIDC_CLIENT_ID: '', OIDC_CLIENT_SECRET: '' }, /^OIDC_CLIENT_ID, OIDC_CLIENT_SECRET are not set$/],
    [{ PUBLIC_URL: 'http://bridge.example.test' }, /PUBLIC_URL must be https/],
    [{ PUBLIC_URL: 'https://bridge.example.test/' }, /PUBLIC_URL must be exactly/],
    [{ PUBLIC_URL: 'https://bridge.example.test/bridge' }, /PUBLIC_URL must be exactly/],
    [{ PUBLIC_URL: 'not a url' }, /PUBLIC_URL is not a valid URL/],
    [{ OIDC_ISSUER: 'http://auth.example.test/' }, /OIDC_ISSUER must be https/],
    [{ OIDC_ISSUER: 'https://auth.example.test/?x=1' }, /OIDC_ISSUER must not carry/],
  ];
  for (const [over, re] of cases) {
    const r = parseSignin({ ...full, ...over });
    assert.equal(r.mode, 'broken', JSON.stringify(over));
    if (r.mode === 'broken') {
      assert.match(r.reason, re);
      assert.ok(!r.reason.includes(SECRET));
    }
  }
  // Groups alone are enough; localhost development addresses may be plain http.
  assert.equal(parseSignin({ ...full, OIDC_ALLOWED_USERS: '', OIDC_ALLOWED_GROUPS: 'bridge' }).mode, 'on');
  assert.equal(parseSignin({ ...full, PUBLIC_URL: 'http://localhost:8700', OIDC_ISSUER: 'http://127.0.0.1:9400/' }).mode, 'on');
  assert.equal(parseSignin({ ...full, PUBLIC_URL: 'http://127.0.0.1' }).mode, 'on');
});

test('settings: BRIDGE_HOST_TOKENS parsing; reasons never contain a token', () => {
  assert.equal(parseHostTokens(undefined).state, 'unset');
  assert.equal(parseHostTokens('  ').state, 'unset');
  const ok = parseHostTokens(` fyre=${FYRE_TOKEN} , pyra=${PYRA_TOKEN}=`);
  assert.equal(ok.state, 'ok');
  if (ok.state === 'ok') {
    assert.equal(ok.tokens.match(FYRE_TOKEN), 'fyre');
    assert.equal(ok.tokens.match(PYRA_TOKEN + '='), 'pyra', 'a token may contain =');
    assert.equal(ok.tokens.match(PYRA_TOKEN), null);
    assert.equal(ok.tokens.match(''), null);
  }
  for (const bad of [
    `fyre=tinytok1`,
    `fyre${FYRE_TOKEN}`,
    `=${FYRE_TOKEN}`,
    `fyre=${FYRE_TOKEN},,pyra=${PYRA_TOKEN}`,
    `fyre=${FYRE_TOKEN},FYRE=${PYRA_TOKEN}`,
    `fyre=${FYRE_TOKEN},pyra=${FYRE_TOKEN}`,
    `fy re=${FYRE_TOKEN}`,
  ]) {
    const r = parseHostTokens(bad);
    assert.equal(r.state, 'invalid', bad);
    if (r.state === 'invalid') {
      assert.match(r.reason, /^BRIDGE_HOST_TOKENS/);
      assert.ok(!r.reason.includes(FYRE_TOKEN) && !r.reason.includes(PYRA_TOKEN) && !r.reason.includes('tinytok1'), r.reason);
    }
  }
});

test('allow-list: by username or verified email ignoring case, by group exactly; unverified email and nobody listed refused', () => {
  const cfg = { allowedUsers: ['joe', 'anne@example.test'], allowedGroups: ['Bridge Users'] };
  assert.equal(isAllowed(cfg, { sub: 's', preferred_username: 'JOE' }), true);
  assert.equal(isAllowed(cfg, { sub: 's', preferred_username: 'x', email: 'Anne@Example.test', email_verified: true }), true);
  assert.equal(isAllowed(cfg, { sub: 's', preferred_username: 'x', email: 'anne@example.test', email_verified: false }), false);
  assert.equal(isAllowed(cfg, { sub: 's', preferred_username: 'x', email: 'anne@example.test', email_verified: 'true' }), false);
  assert.equal(isAllowed(cfg, { sub: 's', preferred_username: 'x', email: 'anne@example.test' }), false);
  assert.equal(isAllowed(cfg, { sub: 's', preferred_username: 'x', groups: ['Bridge Users'] }), true);
  assert.equal(isAllowed(cfg, { sub: 's', preferred_username: 'x', groups: ['bridge users'] }), false, 'groups are exact');
  assert.equal(isAllowed(cfg, { sub: 's', preferred_username: 'x', groups: 'Bridge Users' }), false);
  assert.equal(isAllowed({ allowedUsers: [], allowedGroups: [] }, { sub: 's', preferred_username: 'joe' }), false);
  assert.equal(isAllowed(cfg, { sub: 'joe' }), false, 'sub is not a username');
});

test('return= sanitising: only same-site paths survive', () => {
  const kept: Array<[string, string]> = [
    ['/', '/'],
    ['/list/', '/list/'],
    ['/a/b?x=1&y=2', '/a/b?x=1&y=2'],
    ['/ü', '/%C3%BC'],
    ['/a/../list/', '/list/'],
  ];
  for (const [i, o] of kept) assert.equal(safeReturn(i), o, i);
  for (const bad of [
    null,
    undefined,
    '',
    'https://evil.example/',
    '//evil.example/',
    '///evil.example',
    '/\\evil.example',
    '\\\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    'javascript:alert(1)',
    'evil.example',
    '/a//b',
    '/auth/login?return=/',
    '/x' + 'a'.repeat(3000),
    ' /x',
  ]) {
    assert.equal(safeReturn(bad as string), '/', String(bad));
  }
});

// ---- the flow --------------------------------------------------------------------

test('happy path: login -> provider -> callback -> /api/me -> /api/sessions -> logout -> 401; secrets never logged', async () => {
  const c = await start();
  try {
    await post(c.base, E('s1', 'Stop'), { Authorization: `Bearer ${PYRA_TOKEN}`, 'X-Bridge-Host': 'pyra' });
    const { cb, session, flow } = await signIn(c, '/list/?x=1');
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.location, '/list/?x=1');
    // Cookie attributes: __Host- prefix needs Secure, Path=/ and no Domain.
    const sc = cb.cookies.find((x) => x.startsWith('__Host-bridge='))!;
    assert.match(sc, /; Path=\/;/);
    assert.match(sc, /; Secure;/);
    assert.match(sc, /; HttpOnly;/);
    assert.match(sc, /; SameSite=Lax;/);
    assert.match(sc, /; Max-Age=2592000$/);
    assert.ok(!/domain=/i.test(sc));
    assert.equal(sessionValue(session).length, 43, '32 random bytes, base64url');
    assert.ok(cb.cookies.some((x) => /^__Host-bridge-flow=; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=0$/.test(x)), 'flow cookie cleared');

    // What the hub sent the provider.
    const authz = c.prov.requests.find((r) => r.path === '/authorize')!;
    assert.equal(authz.query.redirect_uri, PUBLIC + '/auth/callback');
    assert.equal(authz.query.scope, 'openid profile email');
    assert.equal(authz.query.code_challenge_method, 'S256');
    assert.ok(authz.query.state && authz.query.nonce && authz.query.code_challenge);
    const tok = c.prov.requests.find((r) => r.path === '/token')!;
    assert.match(tok.auth, /^Basic /);
    assert.ok(tok.body.code_verifier);
    assert.equal(tok.body.redirect_uri, PUBLIC + '/auth/callback');

    const me = await req(c.base, '/api/me', { headers: { Cookie: session } });
    assert.equal(me.status, 200);
    assert.equal(me.headers['cache-control'], 'no-store');
    const mj = JSON.parse(me.body);
    assert.equal(mj.auth, 'oidc');
    assert.deepEqual(mj.user, { name: 'Joe Tester', username: 'joe', email: 'joe@example.test' });
    assert.ok(Date.parse(mj.expires_at) > Date.now() + 29 * 86400_000);

    const ss = await req(c.base, '/api/sessions', { headers: { Cookie: session } });
    assert.equal(ss.status, 200);
    assert.deepEqual(JSON.parse(ss.body).sessions.map((s: { id: string }) => s.id), ['s1']);

    // Only the SHA-256 is stored.
    const db = new DatabaseSync(path.join(c.dataDir, 'bridge.db'));
    const rows = db.prepare('SELECT * FROM auth_sessions').all() as any[];
    db.close();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].username, 'joe');
    assert.ok(!JSON.stringify(rows).includes(sessionValue(session)));

    const out = await req(c.base, '/auth/logout', { method: 'POST', headers: { Cookie: session, 'X-Bridge-Action': 'logout', Origin: PUBLIC } });
    assert.equal(out.status, 200);
    const oj = JSON.parse(out.body);
    assert.equal(oj.ok, true);
    const end = new URL(oj.redirect);
    assert.equal(end.origin + end.pathname, c.prov.issuer.replace(/\/$/, '') + '/end-session');
    assert.equal(end.searchParams.get('post_logout_redirect_uri'), PUBLIC + '/auth/signed-out');
    assert.equal(end.searchParams.get('id_token_hint'), null);
    assert.ok(out.cookies.some((x) => /^__Host-bridge=; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=0$/.test(x)));

    const after = await req(c.base, '/api/me', { headers: { Cookie: session } });
    assert.equal(after.status, 401);
    assert.deepEqual(JSON.parse(after.body), { error: 'unauthorized', login: '/auth/login' });
    assert.ok(c.logs.some((l) => l === 'sign-in: joe signed in'));
    assert.ok(c.logs.some((l) => l === 'sign-in: joe signed out'));
    assertNoSecrets(c.logs, [sessionValue(session), sessionValue(flow), ...c.prov.issued]);
  } finally {
    await c.close();
  }
});

test('misbehaving provider: wrong nonce, aud, iss, expired, bad signature, error redirect, timeout are refused with 400 and no session', async () => {
  const c = await start();
  try {
    for (const m of ['wrong-nonce', 'wrong-aud', 'wrong-iss', 'expired', 'bad-signature', 'error-redirect', 'hang-token'] as const) {
      c.prov.mode = m;
      const t0 = Date.now();
      const { cb, session, flow } = await signIn(c);
      assert.equal(cb.status, 400, `${m}: ${cb.status}`);
      assert.equal(session, '', `${m}: no session cookie`);
      assert.match(cb.body, /Try again/);
      assert.ok(!cb.body.includes('<script'), `${m}: provider text not echoed`);
      assert.equal(cb.headers['cache-control'], 'no-store');
      if (m === 'hang-token') assert.ok(Date.now() - t0 < 6000, 'the token request timed out');
      assertNoSecrets([cb.body, ...c.logs], [sessionValue(flow), ...c.prov.issued]);
    }
    assert.ok(c.logs.some((l) => /callback refused: .*timed out|callback refused: .*Timeout|callback refused: .*abort/i.test(l)), c.logs.join('\n'));
    const db = new DatabaseSync(path.join(c.dataDir, 'bridge.db'));
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get() as any).n, 0);
    db.close();
    // And the provider behaving again works.
    c.prov.mode = 'none';
    assert.equal((await signIn(c)).cb.status, 302);
  } finally {
    await c.close();
  }
});

test('callback: state reuse, a tampered state, a missing flow cookie and a stale flow are refused', async () => {
  let clock = Date.now();
  const c = await start({ app: { now: () => clock } });
  try {
    const first = await signIn(c);
    assert.equal(first.cb.status, 302);
    const replay = await req(c.base, first.callbackPath, { headers: { Cookie: first.flow } });
    assert.equal(replay.status, 400, 'single use');
    assert.match(replay.body, /expired or was already used/);

    // A tampered state.
    const login = await req(c.base, '/auth/login');
    const flow = cookiePair(login.cookies, '__Host-bridge-flow');
    const auth = await fetch(String(login.headers.location), { redirect: 'manual' });
    const back = new URL(auth.headers.get('location')!);
    back.searchParams.set('state', 'x' + back.searchParams.get('state'));
    assert.equal((await req(c.base, back.pathname + back.search, { headers: { Cookie: flow } })).status, 400);

    // Without the flow cookie (another browser).
    const l2 = await req(c.base, '/auth/login');
    const a2 = await fetch(String(l2.headers.location), { redirect: 'manual' });
    const b2 = new URL(a2.headers.get('location')!);
    assert.equal((await req(c.base, b2.pathname + b2.search)).status, 400);

    // Older than 10 minutes.
    const l3 = await req(c.base, '/auth/login');
    const f3 = cookiePair(l3.cookies, '__Host-bridge-flow');
    assert.match(l3.cookies[0], /Max-Age=600/);
    const a3 = await fetch(String(l3.headers.location), { redirect: 'manual' });
    const b3 = new URL(a3.headers.get('location')!);
    clock += 10 * 60_000 + 1;
    assert.equal((await req(c.base, b3.pathname + b3.search, { headers: { Cookie: f3 } })).status, 400);
  } finally {
    await c.close();
  }
});

test('return= on login: open-redirect attempts end at /', async () => {
  const c = await start();
  try {
    for (const bad of ['//evil.example/', 'https://evil.example/', '/\\evil.example', '/%0a/evil.example'.replace('%0a', '\n')]) {
      const { cb } = await signIn(c, bad);
      assert.equal(cb.status, 302);
      assert.equal(cb.headers.location, '/', bad);
    }
    const { cb } = await signIn(c, '/list/');
    assert.equal(cb.headers.location, '/list/');
  } finally {
    await c.close();
  }
});

test('allow-list in the flow: username, verified email, group; unverified email and unlisted people get 403 and no session', async () => {
  const cases: Array<[Partial<SigninEnv>, Record<string, unknown>, number]> = [
    [{ OIDC_ALLOWED_USERS: 'JOE' }, {}, 302],
    [{ OIDC_ALLOWED_USERS: 'Joe@Example.test' }, { preferred_username: 'someone' }, 302],
    [{ OIDC_ALLOWED_USERS: 'joe@example.test' }, { preferred_username: 'someone', email_verified: false }, 403],
    [{ OIDC_ALLOWED_USERS: '', OIDC_ALLOWED_GROUPS: 'admins,bridge-users' }, { preferred_username: 'someone' }, 302],
    [{ OIDC_ALLOWED_USERS: '', OIDC_ALLOWED_GROUPS: 'Bridge-Users' }, { preferred_username: 'someone' }, 403],
    [{ OIDC_ALLOWED_USERS: 'anne' }, {}, 403],
  ];
  for (const [env, user, code] of cases) {
    const c = await start({ env, prov: { user: user as never } });
    try {
      const { cb, session } = await signIn(c);
      assert.equal(cb.status, code, JSON.stringify([env, user]));
      if (code === 403) {
        assert.equal(session, '');
        assert.match(cb.body, /not allowed/);
        assert.match(cb.body, /Sign out<\/a>/);
        assert.match(cb.body, /end-session\?/);
        assert.ok(c.logs.some((l) => /is not on the allow-list/.test(l)));
      }
    } finally {
      await c.close();
    }
  }
});

test('profile claims only from userinfo (thin ID token) still sign in', async () => {
  const c = await start();
  try {
    c.prov.mode = 'thin-id-token';
    const { cb, session } = await signIn(c);
    assert.equal(cb.status, 302);
    const me = JSON.parse((await req(c.base, '/api/me', { headers: { Cookie: session } })).body);
    assert.equal(me.user.username, 'joe');
    assert.ok(c.prov.requests.some((r) => r.path === '/userinfo'));
  } finally {
    await c.close();
  }
});

test('JWKS rotation: a new signing key is fetched once the cached set is a minute old', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const c = await start();
  try {
    assert.equal((await signIn(c)).cb.status, 302);
    c.prov.rotateKey(true);
    mock.timers.tick(61_000);
    const { cb } = await signIn(c);
    assert.equal(cb.status, 302, c.logs.join('\n'));
    assert.equal(c.prov.requests.filter((r) => r.path === '/jwks').length, 2);
  } finally {
    await c.close();
    mock.timers.reset();
  }
});

// ---- sessions ---------------------------------------------------------------------

test('session: idle 7 days ends it, use within a minute is not written, 30 days absolute ends it, expired rows are pruned', async () => {
  let clock = Date.now();
  const c = await start({ app: { now: () => clock } });
  const lastSeen = () => {
    const db = new DatabaseSync(path.join(c.dataDir, 'bridge.db'));
    const r = db.prepare('SELECT last_seen_at FROM auth_sessions').all() as any[];
    db.close();
    return r.map((x) => x.last_seen_at);
  };
  try {
    const { session } = await signIn(c);
    const created = lastSeen()[0];
    clock += 30_000;
    assert.equal((await req(c.base, '/api/me', { headers: { Cookie: session } })).status, 200);
    assert.deepEqual(lastSeen(), [created], 'not written within a minute');
    clock += 31_000;
    assert.equal((await req(c.base, '/api/me', { headers: { Cookie: session } })).status, 200);
    assert.notDeepEqual(lastSeen(), [created], 'written after a minute');

    // Used every 6 days: alive until 30 days, then gone.
    const start0 = Date.parse(created);
    for (let d = 6; d < 30; d += 6) {
      clock = start0 + d * 86400_000;
      assert.equal((await req(c.base, '/api/me', { headers: { Cookie: session } })).status, 200, `day ${d}`);
    }
    clock = start0 + 30 * 86400_000;
    assert.equal((await req(c.base, '/api/me', { headers: { Cookie: session } })).status, 401, 'absolute end');
    assert.deepEqual(lastSeen(), [], 'row deleted');

    // Idle for 7 days.
    const s2 = (await signIn(c)).session;
    clock += 7 * 86400_000 - 1000;
    assert.equal((await req(c.base, '/api/me', { headers: { Cookie: s2 } })).status, 200);
    clock += 7 * 86400_000;
    assert.equal((await req(c.base, '/api/me', { headers: { Cookie: s2 } })).status, 401, 'idle end');

    // Rows nobody asks for again are pruned.
    await signIn(c);
    await signIn(c);
    assert.equal(lastSeen().length, 2);
    clock += 8 * 86400_000;
    await c.close();
    const again = await boot({ log: () => {}, signin: signinEnv(c.prov), now: () => clock }, c.dataDir);
    const db = new DatabaseSync(path.join(c.dataDir, 'bridge.db'));
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get() as any).n, 0, 'pruned at start');
    db.close();
    await again.app.close();
  } finally {
    await c.close();
  }
});

function openStream(base: string, headers: Record<string, string>): Promise<{ status: number; ended: Promise<void>; close(): void }> {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const r = http.request({ host: u.hostname, port: u.port, path: '/api/events', headers: { Host: HOSTHDR, ...headers } }, (res) => {
      const ended = new Promise<void>((done) => {
        res.on('end', () => done());
        res.on('close', () => done());
      });
      res.resume();
      resolve({ status: res.statusCode ?? 0, ended, close: () => r.destroy() });
    });
    r.on('error', reject);
    r.end();
  });
}

test('SSE: closed on logout and on expiry; host-token streams stay open', async () => {
  let clock = Date.now();
  const c = await start({ app: { now: () => clock, sessionCheckMs: 50 } });
  try {
    const a = (await signIn(c)).session;
    const b = (await signIn(c)).session;
    const sa = await openStream(c.base, { Cookie: a });
    const sb = await openStream(c.base, { Cookie: b });
    const sh = await openStream(c.base, { Authorization: `Bearer ${FYRE_TOKEN}` });
    assert.deepEqual([sa.status, sb.status, sh.status], [200, 200, 200]);
    let aEnded = false;
    void sa.ended.then(() => (aEnded = true));
    let hEnded = false;
    void sh.ended.then(() => (hEnded = true));

    const out = await req(c.base, '/auth/logout', { method: 'POST', headers: { Cookie: a, 'X-Bridge-Action': 'logout' } });
    assert.equal(out.status, 200);
    await waitFor(() => aEnded, 2000);

    // b expires (absolute) while its stream is open; the check closes it.
    let bEnded = false;
    void sb.ended.then(() => (bEnded = true));
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(bEnded, false, 'an open stream keeps a session in use');
    clock += 30 * 86400_000;
    await waitFor(() => bEnded, 2000);
    assert.equal(hEnded, false);
    sh.close();
    // Reconnecting is refused.
    assert.equal((await openStream(c.base, { Cookie: b })).status, 401);
  } finally {
    await c.close();
  }
});

// ---- the route table (section 8) -----------------------------------------------------

test('route table: every row, with and without credentials', async () => {
  const ui = tmp();
  fs.mkdirSync(path.join(ui, 'assets'));
  fs.writeFileSync(path.join(ui, 'index.html'), '<!doctype html><title>Bridge</title>');
  fs.writeFileSync(path.join(ui, 'assets', 'app-abc123.js'), 'console.log(1)');
  const c = await start({ app: { uiDir: ui } });
  try {
    await post(c.base, E('s1', 'Stop'), { Authorization: `Bearer ${SHARED}`, 'X-Bridge-Host': 'pyra' });
    await post(c.base, E('s2', 'Stop'), { Authorization: `Bearer ${SHARED}`, 'X-Bridge-Host': 'pyra' });
    const person = { Cookie: (await signIn(c)).session };
    const host = { Authorization: `Bearer ${FYRE_TOKEN}` };
    const shared = { Authorization: `Bearer ${SHARED}` };
    const none = {};
    type Row = [string, string, Record<string, string>, number, string?];
    const rows: Row[] = [
      ['GET', '/healthz', none, 200],
      ['GET', '/healthz', person, 200],
      ['GET', '/auth/signed-out', none, 200],
      ['GET', '/auth/signed-out', person, 200],
      ['GET', '/auth/login', none, 302],
      ['GET', '/auth/login', host, 302],
      ['GET', '/auth/callback', none, 400],
      ['GET', '/', none, 302, '/auth/login?return=%2F'],
      ['GET', '/', host, 302, '/auth/login?return=%2F'],
      ['GET', '/', shared, 302, '/auth/login?return=%2F'],
      ['GET', '/', person, 200],
      ['GET', '/list/', none, 302, '/auth/login?return=%2Flist%2F'],
      ['GET', '/list', none, 302, '/auth/login?return=%2Flist'],
      ['GET', '/list/', person, 200],
      ['GET', '/assets/app-abc123.js', none, 401],
      ['GET', '/assets/app-abc123.js', host, 401],
      ['GET', '/assets/app-abc123.js', person, 200],
      ['POST', '/api/sessions/s1/dismiss', none, 401],
      ['POST', '/api/sessions/s1/dismiss', host, 403],
      ['POST', '/api/sessions/s1/dismiss', { ...host, 'X-Bridge-Action': 'dismiss' }, 403],
      ['POST', '/api/sessions/s1/dismiss', shared, 401],
      ['POST', '/api/sessions/s1/dismiss', person, 403],
      ['POST', '/api/sessions/s1/dismiss', { ...person, 'X-Bridge-Action': 'dismiss', Origin: 'https://evil.example' }, 403],
      ['POST', '/api/sessions/s1/dismiss', { ...person, 'X-Bridge-Action': 'dismiss', Origin: 'null' }, 403],
      ['POST', '/api/sessions/s1/dismiss', { ...person, 'X-Bridge-Action': 'dismiss', Origin: PUBLIC }, 200],
      ['POST', '/api/sessions/s2/dismiss', { ...person, 'X-Bridge-Action': 'dismiss' }, 200],
      ['POST', '/auth/logout', none, 401],
      ['POST', '/auth/logout', host, 403],
      ['POST', '/auth/logout', { ...person }, 403],
      ['POST', '/auth/logout', { ...person, 'X-Bridge-Action': 'logout', Origin: 'https://evil.example' }, 403],
      ['GET', '/auth/logout', person, 405],
    ];
    for (const p of ['/api/sessions', '/api/waiting', '/api/hosts', '/api/registry', '/api/timeline', '/api/me', '/api/events', '/api/nothing']) {
      rows.push(['GET', p, none, 401], ['GET', p, shared, 401], ['GET', p, { Authorization: 'Bearer nope' }, 401]);
      const ok = p === '/api/nothing' ? 404 : 200;
      rows.push(['GET', p, person, ok], ['GET', p, host, ok]);
    }
    for (const [method, p, headers, code, loc] of rows) {
      const r = await req(c.base, p, { method, headers });
      assert.equal(r.status, code, `${method} ${p} ${JSON.stringify(Object.keys(headers))} -> ${r.status} ${r.body.slice(0, 80)}`);
      if (loc) assert.equal(r.headers.location, loc);
      if (p.startsWith('/api/') && code === 401) assert.deepEqual(JSON.parse(r.body), { error: 'unauthorized', login: '/auth/login' });
      // Everywhere: these two headers.
      assert.equal(r.headers['x-content-type-options'], 'nosniff', `${method} ${p}`);
      assert.equal(r.headers['referrer-policy'], 'no-referrer', `${method} ${p}`);
      assert.equal(r.headers['strict-transport-security'], undefined, 'http PUBLIC_URL: no HSTS');
      // Session-dependent responses are not stored.
      if (code === 200 && p !== '/assets/app-abc123.js' && p !== '/healthz') {
        assert.match(String(r.headers['cache-control']), /no-store/, `${method} ${p}`);
      }
    }
    const asset = await req(c.base, '/assets/app-abc123.js', { headers: person });
    assert.equal(asset.headers['cache-control'], 'private, max-age=31536000, immutable');
    // The intake row: host token, shared token, nothing, a person's cookie.
    assert.equal((await post(c.base, E('s3', 'Stop'), { ...host, 'X-Bridge-Host': 'fyre' })).status, 200);
    assert.equal((await post(c.base, E('s3', 'Stop'), { ...shared, 'X-Bridge-Host': 'fyre' })).status, 200);
    assert.equal((await post(c.base, E('s3', 'Stop'))).status, 401);
    assert.equal((await post(c.base, E('s3', 'Stop'), person)).status, 401);
    // /api/me for a host token.
    assert.deepEqual(JSON.parse((await req(c.base, '/api/me', { headers: host })).body), { auth: 'host', host: 'fyre' });
    // The dismiss by a person is recorded with who did it.
    const db = new DatabaseSync(path.join(c.dataDir, 'bridge.db'));
    const ev = db.prepare("SELECT raw FROM events WHERE event = 'BridgeDismiss' ORDER BY id").all() as any[];
    db.close();
    assert.deepEqual(ev.map((e) => JSON.parse(e.raw)), [{ by: 'page', user: 'joe' }, { by: 'page', user: 'joe' }]);
  } finally {
    await c.close();
  }
});

test('host name: pages on another name go to PUBLIC_URL; /api, /hooks and /healthz work on any name', async () => {
  const c = await start();
  try {
    const lan = 'fawkes.lan:8700';
    const r = await req(c.base, '/list/?a=1', { host: lan });
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, PUBLIC + '/list/?a=1');
    assert.equal((await req(c.base, '/auth/login', { host: lan })).headers.location, PUBLIC + '/auth/login');
    assert.equal((await req(c.base, '//evil.example/x', { host: lan })).headers.location, PUBLIC + '/x');
    assert.equal((await req(c.base, '/api/me', { host: lan, headers: { Authorization: `Bearer ${FYRE_TOKEN}` } })).status, 200);
    assert.equal((await req(c.base, '/healthz', { host: lan })).status, 200);
    const hook = await req(c.base, '/hooks/claude', {
      method: 'POST',
      host: lan,
      headers: { Authorization: `Bearer ${FYRE_TOKEN}`, 'X-Bridge-Host': 'fyre', 'Content-Type': 'application/json' },
      body: JSON.stringify(E('x', 'Stop')),
    });
    assert.equal(hook.status, 200);
    // X-Forwarded-* are not trusted.
    const fwd = await req(c.base, '/', { host: lan, headers: { 'X-Forwarded-Host': HOSTHDR, 'X-Forwarded-Proto': 'https' } });
    assert.equal(fwd.headers.location, PUBLIC + '/');
  } finally {
    await c.close();
  }
});

test('https PUBLIC_URL adds Strict-Transport-Security everywhere', async () => {
  const c = await start({ env: { PUBLIC_URL: 'https://bridge.example.test' } });
  try {
    for (const p of ['/healthz', '/api/me', '/auth/signed-out']) {
      const r = await req(c.base, p, { host: 'bridge.example.test' });
      assert.equal(r.headers['strict-transport-security'], 'max-age=31536000', p);
    }
    const hook = await req(c.base, '/hooks/claude', { method: 'POST', headers: { 'X-Bridge-Host': 'fyre' }, body: '{}' });
    assert.equal(hook.headers['strict-transport-security'], 'max-age=31536000');
    // The redirect URI follows PUBLIC_URL.
    const login = await req(c.base, '/auth/login', { host: 'bridge.example.test' });
    assert.equal(new URL(String(login.headers.location)).searchParams.get('redirect_uri'), 'https://bridge.example.test/auth/callback');
  } finally {
    await c.close();
  }
});

// ---- host tokens (section 7) -------------------------------------------------------

test('host tokens: bound to their host (case ignored); a mismatch is 403 with an empty body and the event is dropped', async () => {
  const c = await start();
  try {
    const ok = await post(c.base, E('a', 'Stop'), { Authorization: `Bearer ${FYRE_TOKEN}`, 'X-Bridge-Host': 'FYRE' });
    assert.equal(ok.status, 200);
    const okPyra = await post(c.base, E('b', 'Stop'), { Authorization: `Bearer ${PYRA_TOKEN}`, 'X-Bridge-Host': 'pyra' });
    assert.equal(okPyra.status, 200, 'host names in BRIDGE_HOST_TOKENS ignore case too');
    const bad = await post(c.base, E('c', 'Stop'), { Authorization: `Bearer ${FYRE_TOKEN}`, 'X-Bridge-Host': 'pyra' });
    assert.equal(bad.status, 403);
    assert.equal(await bad.text(), '');
    assert.equal(bad.headers.get('content-length'), '0');
    const ping = await post(c.base, { hook_event_name: 'BridgePing' }, { Authorization: `Bearer ${FYRE_TOKEN}`, 'X-Bridge-Host': 'feng' });
    assert.equal(ping.status, 403);
    const s = JSON.parse((await req(c.base, '/api/sessions', { headers: { Authorization: `Bearer ${FYRE_TOKEN}` } })).body);
    assert.deepEqual(s.sessions.map((x: { id: string }) => x.id).sort(), ['a', 'b']);
    const hosts = JSON.parse((await req(c.base, '/api/hosts', { headers: { Authorization: `Bearer ${FYRE_TOKEN}` } })).body).hosts;
    assert.deepEqual(hosts.map((h: { host: string }) => h.host), ['FYRE', 'pyra'], 'feng was never accepted');
  } finally {
    await c.close();
  }
});

test('shared token: still accepted for any host, counted, and reported per host in /api/hosts and the SSE state', async () => {
  const dataDir = tmp();
  const prov = await startProvider({ clientId: 'bridge', clientSecret: SECRET });
  let { app, base } = await boot({ signin: signinEnv(prov), hostTokens: HOST_TOKENS, token: SHARED }, dataDir);
  try {
    await post(base, E('a', 'Stop'), { Authorization: `Bearer ${SHARED}`, 'X-Bridge-Host': 'feng' });
    await post(base, { hook_event_name: 'BridgePing' }, { Authorization: `Bearer ${SHARED}`, 'X-Bridge-Host': 'feng' });
    await post(base, E('b', 'Stop'), { Authorization: `Bearer ${SHARED}`, 'X-Bridge-Host': 'fyre' });
    await post(base, E('b', 'Stop'), { Authorization: `Bearer ${FYRE_TOKEN}`, 'X-Bridge-Host': 'fyre' });
    const auth = { Authorization: `Bearer ${PYRA_TOKEN}` };
    const strip = (hs: any[]) => hs.map((h) => ({ host: h.host, token: h.token, shared_uses: h.shared_uses }));
    const expect = [
      { host: 'feng', token: 'shared', shared_uses: 2 },
      { host: 'fyre', token: 'own', shared_uses: 1 },
    ];
    assert.deepEqual(strip(JSON.parse((await req(base, '/api/hosts', { headers: auth })).body).hosts), expect);
    await app.close();
    ({ app, base } = await boot({ signin: signinEnv(prov), hostTokens: HOST_TOKENS, token: SHARED }, dataDir));
    assert.deepEqual(strip(JSON.parse((await req(base, '/api/hosts', { headers: auth })).body).hosts), expect, 'kept across restarts');
    let state: any;
    await readSse(base, (name, data) => {
      if (name !== 'state') return false;
      state = data;
      return true;
    }, auth);
    assert.deepEqual(strip(state.hosts), expect, 'in the SSE state');
  } finally {
    await app.close();
    await prov.close();
  }
});

test('sign-in mode off: host tokens alone still bind intake, /api/hosts gains token, /api/me is auth none', async () => {
  const { app, base } = await boot({ hostTokens: HOST_TOKENS });
  try {
    assert.equal((await post(base, E('a', 'Stop'))).status, 401, 'no longer open');
    assert.equal((await post(base, E('a', 'Stop'), { Authorization: `Bearer ${FYRE_TOKEN}`, 'X-Bridge-Host': 'pyra' })).status, 403);
    assert.equal((await post(base, E('a', 'Stop'), { Authorization: `Bearer ${FYRE_TOKEN}`, 'X-Bridge-Host': 'fyre' })).status, 200);
    const hosts = (await (await fetch(base + '/api/hosts')).json()) as any;
    assert.equal(hosts.hosts[0].token, 'own');
    assert.deepEqual(await (await fetch(base + '/api/me')).json(), { auth: 'none' });
  } finally {
    await app.close();
  }
  const plain = await boot();
  try {
    assert.deepEqual(await (await fetch(plain.base + '/api/me')).json(), { auth: 'none' });
    await post(plain.base, E('a', 'Stop'));
    const hosts = (await (await fetch(plain.base + '/api/hosts')).json()) as any;
    assert.deepEqual(Object.keys(hosts.hosts[0]), ['host', 'last_seen', 'last_kind'], '1.1 shape unchanged');
    const r = await fetch(plain.base + '/api/hosts');
    assert.equal(r.headers.get('strict-transport-security'), null);
  } finally {
    await plain.app.close();
  }
});

// ---- fail closed (section 5) -----------------------------------------------------------

test('fail closed: each incomplete configuration answers pages, /api and /auth with 503 naming the variable; intake and healthz work', async () => {
  const prov = await startProvider({ clientId: 'bridge', clientSecret: SECRET });
  const cases: Array<[Partial<SigninEnv>, string | undefined, RegExp]> = [
    [{ OIDC_CLIENT_SECRET: '' }, HOST_TOKENS, /OIDC_CLIENT_SECRET is not set/],
    [{ OIDC_CLIENT_ID: '' }, HOST_TOKENS, /OIDC_CLIENT_ID is not set/],
    [{ PUBLIC_URL: '' }, HOST_TOKENS, /PUBLIC_URL is not set/],
    [{ PUBLIC_URL: 'http://bridge.example.test' }, HOST_TOKENS, /PUBLIC_URL must be https/],
    [{ OIDC_ALLOWED_USERS: '' }, HOST_TOKENS, /OIDC_ALLOWED_USERS or OIDC_ALLOWED_GROUPS/],
    [{ OIDC_ISSUER: 'ftp://x/' }, HOST_TOKENS, /OIDC_ISSUER must be https/],
    [{}, `fyre=${FYRE_TOKEN},pyra=tooshort`, /BRIDGE_HOST_TOKENS entry 2 \(pyra\) has a token shorter/],
  ];
  try {
    for (const [over, ht, re] of cases) {
      const logs: string[] = [];
      const { app, base } = await boot({ log: (l) => logs.push(l), signin: signinEnv(prov, over), hostTokens: ht, token: SHARED });
      try {
        for (const p of ['/', '/list/', '/api/sessions', '/api/me', '/api/events', '/auth/login', '/auth/callback?code=x&state=y', '/assets/x.js']) {
          const r = await req(base, p);
          assert.equal(r.status, 503, `${JSON.stringify(over)} ${p}`);
          assert.match(r.body, re);
          assert.match(String(r.headers['content-type']), /^text\/plain/);
          assertNoSecrets([r.body], ['tooshort']);
        }
        const d = await req(base, '/api/sessions/a/dismiss', { method: 'POST', headers: { 'X-Bridge-Action': 'dismiss' } });
        assert.equal(d.status, 503);
        assert.equal((await req(base, '/healthz')).status, 200);
        // Intake keeps working: with the shared token always, with a host token when the host tokens are valid.
        assert.equal((await post(base, E('a', 'Stop'), { Authorization: `Bearer ${SHARED}`, 'X-Bridge-Host': 'pyra' })).status, 200);
        assert.equal((await post(base, E('a', 'Stop'), { Authorization: `Bearer ${FYRE_TOKEN}`, 'X-Bridge-Host': 'fyre' })).status, ht === HOST_TOKENS ? 200 : 401);
        assert.equal((await post(base, E('a', 'Stop'))).status, 401);
        const reasons = logs.filter((l) => l.startsWith('sign-in: FAILING CLOSED'));
        assert.equal(reasons.length, 1, 'logged once');
        assert.match(reasons[0], re);
        assertNoSecrets(logs, ['tooshort']);
      } finally {
        await app.close();
      }
    }
  } finally {
    await prov.close();
  }
});

test('invalid host tokens never open intake, with or without sign-in mode', async () => {
  const logs: string[] = [];
  const { app, base } = await boot({ log: (l) => logs.push(l), hostTokens: 'fyre=tinytok1' });
  try {
    assert.equal((await post(base, E('a', 'Stop'))).status, 401);
    assert.equal((await post(base, E('a', 'Stop'), { Authorization: 'Bearer tinytok1', 'X-Bridge-Host': 'fyre' })).status, 401);
    assert.ok(logs.some((l) => /BRIDGE_HOST_TOKENS entry 1 \(fyre\).*intake refuses every event/.test(l)));
    assertNoSecrets(logs, ['tinytok1']);
  } finally {
    await app.close();
  }
});

test('BRIDGE_REQUIRE_TOKEN: with no token configured intake refuses every event instead of opening', async () => {
  const logs: string[] = [];
  const { app, base } = await boot({ log: (l) => logs.push(l), requireToken: true });
  try {
    assert.equal((await post(base, E('a', 'Stop'))).status, 401);
    assert.equal((await post(base, E('a', 'Stop'), { Authorization: 'Bearer anything-at-all-anything', 'X-Bridge-Host': 'fyre' })).status, 401);
    assert.ok(logs.some((l) => /BRIDGE_REQUIRE_TOKEN is set but neither/.test(l)));
    assert.equal((await req(base, '/healthz')).status, 200);
  } finally {
    await app.close();
  }
});

test('warnings at start: open intake and an ignored BRIDGE_READ_TOKEN; the read token is not accepted in sign-in mode', async () => {
  const c = await start({ app: { hostTokens: undefined, token: undefined, readToken: 'read-token-value' } });
  try {
    assert.ok(c.logs.some((l) => /hook intake is open/.test(l)));
    assert.ok(c.logs.some((l) => /BRIDGE_READ_TOKEN is set but ignored/.test(l)));
    assert.ok(!c.logs.some((l) => l.includes('read-token-value')));
    assert.equal((await req(c.base, '/api/sessions', { headers: { Authorization: 'Bearer read-token-value' } })).status, 401);
    assert.equal((await req(c.base, '/api/sessions?token=read-token-value')).status, 401);
    assert.equal((await req(c.base, '/api/sessions', { headers: { Cookie: 'bridge_read=read-token-value' } })).status, 401);
    assert.equal((await post(c.base, E('a', 'Stop'))).status, 200, 'open intake, as in Phase 0');
  } finally {
    await c.close();
  }
});

// ---- discovery ----------------------------------------------------------------------------

test('discovery: provider down at start -> hub serves, login 503, intake works; signed-in people keep working; retried in the background', async () => {
  // A provider that is down from the start.
  const prov = await startProvider({ clientId: 'bridge', clientSecret: SECRET, redirectUris: [PUBLIC + '/auth/callback'] });
  prov.mode = 'down';
  const logs: string[] = [];
  const t0 = Date.now();
  const { app, base, dataDir } = await boot({
    log: (l) => logs.push(l),
    signin: signinEnv(prov),
    hostTokens: HOST_TOKENS,
    oidcBackoffMs: [30, 60],
    oidcTimeoutS: 2,
  });
  const c: Ctx = { base, dataDir, prov, logs, close: async () => {} };
  try {
    assert.ok(Date.now() - t0 < 2000, 'start did not wait for the provider');
    const l = await req(base, '/auth/login');
    assert.equal(l.status, 503);
    assert.match(l.body, /not been reached yet/);
    assert.equal((await post(base, E('a', 'Stop'), { Authorization: `Bearer ${FYRE_TOKEN}`, 'X-Bridge-Host': 'fyre' })).status, 200);
    await waitFor(() => prov.requests.length >= 3);
    assert.equal(logs.filter((x) => x.includes('discovery failed')).length, 1, 'the same failure is logged once');
    prov.mode = 'none';
    await waitFor(() => logs.some((x) => x.includes('discovery ok')));
    const { cb, session } = await signIn(c);
    assert.equal(cb.status, 302);
    // Provider goes down again: the signed-in person is unaffected.
    prov.mode = 'down';
    assert.equal((await req(base, '/api/me', { headers: { Cookie: session } })).status, 200);
    assert.equal((await req(base, '/api/sessions', { headers: { Cookie: session } })).status, 200);
  } finally {
    await app.close();
    await prov.close();
  }
});

test('discovery: an unreachable issuer times out and is retried; nothing blocks', async () => {
  // A socket that accepts and never answers.
  const net = await import('node:net');
  const sockets: import('node:net').Socket[] = [];
  const hole = net.createServer((s) => sockets.push(s));
  await new Promise<void>((r) => hole.listen(0, '127.0.0.1', () => r()));
  const port = (hole.address() as import('node:net').AddressInfo).port;
  const logs: string[] = [];
  const { app, base } = await boot({
    log: (l) => logs.push(l),
    signin: { ...signinEnv({ issuer: `http://127.0.0.1:${port}/` } as TestProvider) },
    oidcTimeoutS: 1,
    oidcBackoffMs: [20],
  });
  try {
    assert.equal((await req(base, '/healthz')).status, 200);
    await waitFor(() => logs.some((l) => l.includes('discovery failed')), 4000);
    assert.match(logs.find((l) => l.includes('discovery failed'))!, /timed out|Timeout|abort/i);
    await waitFor(() => sockets.length >= 2, 4000);
  } finally {
    await app.close();
    for (const s of sockets) s.destroy();
    await new Promise((r) => hole.close(r));
  }
});

test('end-session: without end_session_endpoint, logout redirects to /auth/signed-out', async () => {
  const c = await start({ prov: { endSession: false } });
  try {
    const { session } = await signIn(c);
    const out = await req(c.base, '/auth/logout', { method: 'POST', headers: { Cookie: session, 'X-Bridge-Action': 'logout' } });
    assert.deepEqual(JSON.parse(out.body), { ok: true, redirect: '/auth/signed-out' });
    const so = await req(c.base, '/auth/signed-out');
    assert.equal(so.status, 200);
    assert.match(so.body, /<a href="\/auth\/login">Sign in<\/a>/);
  } finally {
    await c.close();
  }
});

test('login while signed in goes straight to the return path', async () => {
  const c = await start();
  try {
    const { session } = await signIn(c);
    const r = await req(c.base, '/auth/login?return=%2Flist%2F', { headers: { Cookie: session } });
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, '/list/');
  } finally {
    await c.close();
  }
});
