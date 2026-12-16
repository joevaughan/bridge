// The OpenID Connect side of sign-in (PHASE1.md section 6), on openid-client.
// Discovery runs in the background with back-off, so the hub starts (and keeps
// taking hook events) while the provider is down. Every request to the issuer
// has a timeout. ID tokens are checked against the issuer's JWKS
// (enableNonRepudiationChecks), plus iss, aud, exp and nonce by the library.
import * as client from 'openid-client';

export const SCOPES = 'openid profile email';
export const OIDC_TIMEOUT_S = 10;
/** Back-off between discovery attempts, the last value repeats. */
export const DISCOVERY_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000];

export interface OidcOptions {
  issuer: URL;
  clientId: string;
  clientSecret: string;
  /** `<PUBLIC_URL>/auth/callback`. */
  redirectUri: string;
  /** `<PUBLIC_URL>/auth/signed-out`. */
  postLogoutRedirectUri: string;
  /** Only for an `http://localhost` issuer (development). */
  allowInsecure: boolean;
  log: (line: string) => void;
  /** Seconds. Default 10. */
  timeoutS?: number;
  backoffMs?: number[];
}

/** What the browser has to bring back to the callback. Kept server-side. */
export interface PendingFlow {
  state: string;
  nonce: string;
  verifier: string;
  ret: string;
}

export interface Person {
  sub: string;
  username: string;
  name: string;
  email: string;
  email_verified: boolean;
  groups: string[];
  /** The raw claims used for the allow-list. */
  claims: Record<string, unknown>;
}

/** An error whose message is safe to log (no secrets, no codes, no tokens). */
export class SignInError extends Error {}

function safeMessage(e: unknown): string {
  if (!(e instanceof Error)) return 'unknown error';
  // openid-client errors carry a `code` (e.g. OAUTH_JWT_CLAIM_COMPARISON_FAILED) and a fixed message.
  const code = (e as { code?: unknown }).code;
  const cause = (e as { cause?: unknown }).cause;
  const causeCode = cause && typeof cause === 'object' ? (cause as { code?: unknown }).code : undefined;
  const parts = [e.name, typeof code === 'string' ? code : '', e.message.slice(0, 160), typeof causeCode === 'string' ? `cause ${causeCode}` : ''];
  if (e.name === 'AbortError' || e.name === 'TimeoutError') parts.push('(timed out)');
  return parts
    .filter(Boolean)
    .join(': ')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ');
}

export class Oidc {
  private config: client.Configuration | null = null;
  private timer: NodeJS.Timeout | undefined;
  private attempt = 0;
  private stopped = false;
  private lastError = '';
  private readonly timeoutS: number;
  private readonly backoff: number[];

  constructor(private readonly o: OidcOptions) {
    this.timeoutS = o.timeoutS ?? OIDC_TIMEOUT_S;
    this.backoff = o.backoffMs ?? DISCOVERY_BACKOFF_MS;
  }

  /** Starts discovery in the background. Never throws, never blocks. */
  start(): void {
    void this.discover();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  get ready(): boolean {
    return this.config !== null;
  }

  private async discover(): Promise<void> {
    if (this.stopped || this.config) return;
    try {
      const execute: Array<(c: client.Configuration) => void> = [client.enableNonRepudiationChecks];
      if (this.o.allowInsecure) execute.push(client.allowInsecureRequests);
      const cfg = await client.discovery(
        this.o.issuer,
        this.o.clientId,
        undefined,
        client.ClientSecretBasic(this.o.clientSecret),
        { execute, timeout: this.timeoutS },
      );
      if (this.stopped) return;
      cfg.timeout = this.timeoutS;
      if (!cfg.serverMetadata().jwks_uri) throw new SignInError('discovery has no jwks_uri');
      this.config = cfg;
      this.log(`sign-in: provider discovery ok (${this.o.issuer.origin})${this.attempt > 0 ? ` after ${this.attempt + 1} attempts` : ''}`);
    } catch (e) {
      if (this.stopped) return;
      const msg = safeMessage(e);
      const delay = this.backoff[Math.min(this.attempt, this.backoff.length - 1)];
      this.attempt++;
      if (msg !== this.lastError) {
        this.lastError = msg;
        this.log(`sign-in: provider discovery failed (${msg}); retrying in the background, next in ${Math.round(delay / 1000)} s`);
      }
      this.timer = setTimeout(() => void this.discover(), delay);
      this.timer.unref();
    }
  }

  private log(l: string): void {
    this.o.log(l);
  }

  private cfg(): client.Configuration {
    if (!this.config) throw new SignInError('provider not discovered yet');
    return this.config;
  }

  /** Builds the authorization URL and the flow to keep (state, nonce, PKCE verifier, return path). */
  async begin(ret: string): Promise<{ url: string; flow: PendingFlow }> {
    const cfg = this.cfg();
    const verifier = client.randomPKCECodeVerifier();
    const challenge = await client.calculatePKCECodeChallenge(verifier);
    const state = client.randomState();
    const nonce = client.randomNonce();
    const url = client.buildAuthorizationUrl(cfg, {
      redirect_uri: this.o.redirectUri,
      scope: SCOPES,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      nonce,
    });
    return { url: url.href, flow: { state, nonce, verifier, ret } };
  }

  /**
   * Exchanges the code and validates the ID token. `callbackUrl` must be built
   * from PUBLIC_URL (never from request headers); its query is the provider's response.
   */
  async finish(callbackUrl: URL, flow: PendingFlow): Promise<Person> {
    const cfg = this.cfg();
    let tokens;
    try {
      tokens = await client.authorizationCodeGrant(cfg, callbackUrl, {
        pkceCodeVerifier: flow.verifier,
        expectedState: flow.state,
        expectedNonce: flow.nonce,
        idTokenExpected: true,
      });
    } catch (e) {
      throw new SignInError(safeMessage(e));
    }
    const idc = tokens.claims();
    if (!idc || typeof idc.sub !== 'string' || !idc.sub) throw new SignInError('ID token has no sub');
    let claims: Record<string, unknown> = { ...idc };
    // Some providers keep profile claims out of the ID token; ask userinfo then.
    if (typeof claims.preferred_username !== 'string' && typeof claims.email !== 'string') {
      try {
        const ui = await client.fetchUserInfo(cfg, tokens.access_token, idc.sub);
        claims = { ...ui, ...claims, sub: idc.sub };
        for (const k of ['preferred_username', 'email', 'email_verified', 'name', 'groups']) {
          if (claims[k] === undefined && (ui as Record<string, unknown>)[k] !== undefined) claims[k] = (ui as Record<string, unknown>)[k];
        }
      } catch (e) {
        throw new SignInError(`userinfo: ${safeMessage(e)}`);
      }
    }
    const str = (v: unknown): string => (typeof v === 'string' ? v.slice(0, 200) : '');
    return {
      sub: idc.sub,
      username: str(claims.preferred_username),
      name: str(claims.name),
      email: str(claims.email),
      email_verified: claims.email_verified === true,
      groups: Array.isArray(claims.groups) ? claims.groups.filter((g): g is string => typeof g === 'string') : [],
      claims,
    };
  }

  /** The provider's end-session URL (no id_token_hint), or null when discovery offers none or has not run. */
  endSessionUrl(): string | null {
    if (!this.config || !this.config.serverMetadata().end_session_endpoint) return null;
    return client.buildEndSessionUrl(this.config, { post_logout_redirect_uri: this.o.postLogoutRedirectUri }).href;
  }
}
