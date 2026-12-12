import crypto from 'node:crypto';
import * as client from 'openid-client';
import { isLoopbackHost, type OidcSettings } from './auth-config';

/**
 * OpenID Connect relying party, on openid-client 6 (oauth4webapi):
 * Authorization Code + PKCE S256, confidential client (client_secret_basic),
 * state + nonce. ID tokens are validated by the library: iss, aud, azp (when aud has
 * several entries), exp, iat, nonce; and, because enableNonRepudiationChecks() is on,
 * the JWS signature against the IdP's JWKS (openid-client 6 skips that for
 * token-endpoint responses otherwise). Only asymmetric algs exist in the library, so
 * "none" and HS* (signed with the client secret) never pass.
 *
 * Nothing in here logs or returns a token, code, secret or cookie. Errors are
 * reduced to `describeError()` (class, code, OAuth error, HTTP status).
 */

const TIMEOUT_S = 10;
const MAX_BODY = 1024 * 1024;
const DISCOVERY_TTL_MS = 60 * 60_000;
const FAILURE_TTL_MS = 15_000;

type Entry = { at: number; config?: client.Configuration; error?: unknown; inflight?: Promise<client.Configuration> };
// Module-local on purpose (unlike the other caches): Next bundles openid-client
// separately for the proxy and the route handlers, and a Configuration made by one
// copy fails the other copy's `instanceof Configuration` check.
const discovered = new Map<string, Entry>();
const cache = () => discovered;
const g = globalThis as unknown as { __pdbOidcTesting?: boolean };

type Conn = Pick<OidcSettings, 'issuer' | 'clientId' | 'clientSecret' | 'idTokenAlg'>;
const key = (o: Conn) => crypto.createHash('sha256').update(JSON.stringify([o.issuer, o.clientId, o.clientSecret, o.idTokenAlg])).digest('base64url');

/** The IdP cannot be reached or answers with garbage (not an authorization decision). */
export class IdpUnreachable extends Error {
  constructor(readonly detail: string) {
    super('The identity provider is not reachable');
  }
}

/** Safe one-line description of an error: never includes tokens, bodies or `cause` contents. */
export function describeError(e: unknown): string {
  if (!e || typeof e !== 'object') return 'unknown error';
  const r = e as { name?: string; code?: string; error?: string; status?: number; message?: string; cause?: unknown };
  const parts = [String(r.name ?? 'Error').slice(0, 40)];
  if (typeof r.code === 'string') parts.push(`code=${r.code.replace(/[^\w.-]/g, '').slice(0, 60)}`);
  if (typeof r.error === 'string') parts.push(`error=${r.error.replace(/[^\w.-]/g, '').slice(0, 60)}`);
  if (typeof r.status === 'number') parts.push(`status=${r.status}`);
  // openid-client messages are fixed strings; strip anything token-shaped anyway.
  if (typeof r.message === 'string') parts.push(`message="${r.message.replace(/[A-Za-z0-9_-]{20,}(\.[A-Za-z0-9_-]+)*/g, '…').slice(0, 160)}"`);
  const cause = r.cause as { code?: unknown; name?: unknown } | undefined;
  if (cause && typeof cause === 'object') {
    const c = typeof cause.code === 'string' ? cause.code : typeof cause.name === 'string' ? cause.name : null;
    if (c) parts.push(`cause=${c.replace(/[^\w.-]/g, '').slice(0, 40)}`);
  }
  return parts.join(' ');
}

/**
 * Transport problems (IdP down, timeout, 5xx) as opposed to an answer that refuses
 * (OAuth error such as invalid_grant, or a token that fails validation).
 */
export function isTransport(e: unknown): boolean {
  if (e instanceof IdpUnreachable) return true;
  if (e instanceof client.ResponseBodyError) return e.status >= 500;
  const r = e as { name?: string; code?: string; cause?: { name?: string; code?: string; status?: number } };
  if (e instanceof client.ClientError && (r.code === 'OAUTH_RESPONSE_IS_NOT_CONFORM' || r.code === 'OAUTH_RESPONSE_IS_NOT_JSON')) {
    return typeof r.cause?.status === 'number' && r.cause.status >= 500;
  }
  return (
    r?.name === 'TimeoutError' ||
    r?.name === 'AbortError' ||
    r?.cause?.name === 'TimeoutError' ||
    (typeof r?.cause?.code === 'string' && /^(E[A-Z]+|UND_ERR)/.test(r.cause.code)) ||
    (r?.name === 'TypeError' && /fetch failed|body too large/i.test((e as Error).message ?? ''))
  );
}

/**
 * fetch for every IdP call: no redirects, 10 s, at most 1 MB of body (a hostile or
 * broken endpoint cannot fill the memory of a small container).
 */
export const cappedFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
  const res = await fetch(input, { ...init, redirect: 'manual', signal: init?.signal ?? AbortSignal.timeout(TIMEOUT_S * 1000) });
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        await reader.cancel().catch(() => {});
        throw new TypeError('response body too large');
      }
      chunks.push(value);
    }
  }
  return new Response(res.status === 204 || res.status === 304 ? null : Buffer.concat(chunks), { status: res.status, statusText: res.statusText, headers: res.headers });
};

const insecureOk = (u: URL) => u.protocol === 'http:' && isLoopbackHost(u.hostname);

async function discover(o: Conn): Promise<client.Configuration> {
  const issuer = new URL(o.issuer);
  try {
    const config = await client.discovery(
      issuer,
      o.clientId,
      o.idTokenAlg ? { id_token_signed_response_alg: o.idTokenAlg } : {},
      client.ClientSecretBasic(o.clientSecret),
      { timeout: TIMEOUT_S, execute: insecureOk(issuer) ? [client.allowInsecureRequests] : [], [client.customFetch]: (url, options) => cappedFetch(url, options as RequestInit) },
    );
    client.enableNonRepudiationChecks(config); // verify ID token signatures against the JWKS
    return config;
  } catch (e) {
    throw new IdpUnreachable(describeError(e));
  }
}

/** Discovered configuration, cached for an hour; failures are retried after 15 s. */
export async function oidcClient(o: Conn, now = Date.now()): Promise<client.Configuration> {
  const k = key(o);
  const c = cache().get(k);
  if (c?.config && now - c.at < DISCOVERY_TTL_MS) return c.config;
  if (c?.error && now - c.at < FAILURE_TTL_MS) throw c.error;
  if (c?.inflight) return c.inflight;
  const inflight = discover(o).then(
    (config) => {
      cache().set(k, { at: Date.now(), config });
      return config;
    },
    (error) => {
      console.error(`[web-auth] OIDC discovery for ${new URL(o.issuer).host} failed: ${error instanceof IdpUnreachable ? error.detail : describeError(error)}`);
      cache().set(k, { at: Date.now(), error });
      throw error;
    },
  );
  cache().set(k, { at: c?.at ?? 0, config: c?.config, inflight });
  return inflight;
}

/** Test helper. */
export function resetOidcCache() {
  cache().clear();
}

/**
 * "Test connection": fresh discovery + JWKS. One at a time. Coarse results only:
 * the JWKS must be on the issuer's own origin (true for Keycloak), so the admin
 * form cannot be used to send requests to arbitrary internal URLs.
 */
export async function testConnection(issuerUrl: string) {
  if (g.__pdbOidcTesting) throw new IdpUnreachable('another test is running');
  g.__pdbOidcTesting = true;
  try {
    const config = await discover({ issuer: issuerUrl, clientId: 'connection-test', clientSecret: 'unused', idTokenAlg: null });
    const md = config.serverMetadata();
    const origin = new URL(issuerUrl).origin;
    if (!md.jwks_uri || new URL(md.jwks_uri).origin !== origin) throw new IdpUnreachable('the JWKS is not on the issuer host');
    let keys: { kty?: string; use?: string }[] = [];
    try {
      const res = await cappedFetch(md.jwks_uri);
      if (!res.ok) throw new Error('status');
      const body = (await res.json()) as { keys?: unknown };
      if (!Array.isArray(body.keys)) throw new Error('shape');
      keys = body.keys as typeof keys;
    } catch (e) {
      throw new IdpUnreachable(`the JWKS could not be loaded (${describeError(e)})`);
    }
    const algs = md.id_token_signing_alg_values_supported ?? ['RS256'];
    return {
      issuer: md.issuer,
      keys: keys.filter((k) => k && k.use !== 'enc' && k.kty !== 'oct').length,
      endSession: !!md.end_session_endpoint,
      pkceS256: !md.code_challenge_methods_supported || md.code_challenge_methods_supported.includes('S256'),
      asymmetricAlgs: algs.some((a) => /^(RS|PS|ES)\d{3}$|^EdDSA$|^Ed25519$/.test(a)),
    };
  } finally {
    g.__pdbOidcTesting = false;
  }
}

/* ---------------- authorization ---------------- */

export interface Started {
  url: string;
  state: string;
  nonce: string;
  verifier: string;
}

/** `stepUp`: force a fresh login at the IdP (prompt=login, max_age=0) for re-authentication. */
export async function startAuthorization(o: OidcSettings, opts: { stepUp?: boolean } = {}): Promise<Started> {
  const config = await oidcClient(o);
  const verifier = client.randomPKCECodeVerifier();
  const state = client.randomState();
  const nonce = client.randomNonce();
  const url = client.buildAuthorizationUrl(config, {
    redirect_uri: o.redirectUri,
    response_type: 'code',
    scope: o.scopes,
    state,
    nonce,
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
    ...(opts.stepUp ? { prompt: 'login', max_age: '0' } : {}),
  });
  return { url: url.href, state, nonce, verifier };
}

export interface Identity {
  sub: string;
  name: string | null;
  claims: Record<string, unknown>;
  refreshToken: string | null;
  /** auth_time claim (epoch ms) when the IdP sent it. */
  authTime: number | null;
}

/**
 * Exchanges the code. `search` is the callback's query string; the redirect URI is
 * rebuilt from PUBLIC_URL, never from Host or X-Forwarded-* headers.
 */
export async function completeAuthorization(
  o: OidcSettings,
  search: string,
  p: { state: string; nonce: string; verifier: string },
): Promise<Identity> {
  const config = await oidcClient(o);
  const current = new URL(o.redirectUri);
  current.search = search;
  let tokens: Awaited<ReturnType<typeof client.authorizationCodeGrant>>;
  try {
    tokens = await client.authorizationCodeGrant(config, current, {
      pkceCodeVerifier: p.verifier,
      expectedState: p.state,
      expectedNonce: p.nonce,
      idTokenExpected: true,
    });
  } catch (e) {
    if (isTransport(e)) throw new IdpUnreachable(describeError(e));
    throw e;
  }
  const claims = tokens.claims();
  if (!claims) throw new Error('no ID token');
  return {
    sub: claims.sub,
    name: displayName(claims),
    claims: { ...claims },
    refreshToken: tokens.refresh_token ?? null,
    authTime: typeof claims.auth_time === 'number' ? claims.auth_time * 1000 : null,
  };
}

export type Recheck =
  | { ok: true; refreshToken: string | null; claims: Record<string, unknown> | null; name: string | null }
  | { ok: false; reason: 'rejected' | 'no-refresh-token' | 'subject-changed'; detail: string };

/** One refresh-token grant. Throws IdpUnreachable on transport problems. */
export async function recheck(o: OidcSettings, refreshToken: string | null, sub: string): Promise<Recheck> {
  if (!refreshToken) return { ok: false, reason: 'no-refresh-token', detail: 'no refresh token (the IdP issued none, or the app restarted)' };
  const config = await oidcClient(o);
  try {
    const tokens = await client.refreshTokenGrant(config, refreshToken);
    const claims = tokens.id_token ? (tokens.claims() ?? null) : null;
    if (claims && claims.sub !== sub) return { ok: false, reason: 'subject-changed', detail: 'the refreshed ID token names another user' };
    return { ok: true, refreshToken: tokens.refresh_token ?? refreshToken, claims: claims ? { ...claims } : null, name: claims ? displayName(claims) : null };
  } catch (e) {
    if (isTransport(e)) throw new IdpUnreachable(describeError(e));
    return { ok: false, reason: 'rejected', detail: describeError(e) };
  }
}

/** Best effort: revoke a refresh token at the IdP (RFC 7009). Never throws. */
export async function revoke(o: OidcSettings, refreshToken: string | null) {
  if (!refreshToken) return;
  try {
    const config = await oidcClient(o);
    if (!config.serverMetadata().revocation_endpoint) return;
    await client.tokenRevocation(config, refreshToken, { token_type_hint: 'refresh_token' });
  } catch (e) {
    console.warn(`[web-auth] could not revoke a refresh token at the identity provider: ${describeError(e)}`);
  }
}

/**
 * RP-initiated logout URL without id_token_hint (no token goes through the browser).
 * The post-logout URI is exactly `${PUBLIC_URL}/login` (no query), so it matches an
 * exact "Valid post logout redirect URIs" entry in Keycloak.
 */
export async function endSessionUrl(o: OidcSettings): Promise<string | null> {
  if (!o.idpLogout) return null;
  try {
    const config = await oidcClient(o);
    if (!config.serverMetadata().end_session_endpoint) return null;
    return client.buildEndSessionUrl(config, { client_id: o.clientId, post_logout_redirect_uri: `${o.publicUrl}/login` }).href;
  } catch (e) {
    console.warn(`[web-auth] sign-out at the identity provider skipped: ${e instanceof IdpUnreachable ? e.detail : describeError(e)}`);
    return null;
  }
}

/* ---------------- claims ---------------- */

export function displayName(c: Record<string, unknown>): string | null {
  for (const k of ['name', 'preferred_username', 'email']) {
    const v = c[k];
    if (typeof v === 'string' && v.trim()) return v.trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120);
  }
  return null;
}

function at(claims: Record<string, unknown>, path: string[]): unknown {
  let cur: unknown = claims;
  for (const seg of path) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur) || !Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' ? [v] : []);

/** Groups and roles found in the claims (for the decision and the log). */
export function claimValues(o: Pick<OidcSettings, 'groupsClaim' | 'rolesClaims'>, claims: Record<string, unknown>) {
  return {
    groups: strings(at(claims, o.groupsClaim)),
    roles: o.rolesClaims.flatMap((p) => strings(at(claims, p))),
  };
}

/**
 * Whether an allow-list entry matches a group claim value (Keycloak shapes):
 * "/team/admins" (full path) matches only exactly that; "admins" matches "admins"
 * (full path off) or the top-level "/admins" (full path on), never "/x/admins".
 */
export function groupMatches(entry: string, value: string): boolean {
  if (entry.startsWith('/')) return value === entry;
  return value === entry || value === `/${entry}`;
}

/**
 * Whether the claims allow access. Without allow-lists (only possible in `idp`
 * mode) everyone the IdP issued a token to is allowed. Groups OR roles.
 */
export function isAllowed(o: Pick<OidcSettings, 'authz' | 'allowedGroups' | 'allowedRoles' | 'groupsClaim' | 'rolesClaims'>, claims: Record<string, unknown>): boolean {
  if (o.allowedGroups.length === 0 && o.allowedRoles.length === 0) return o.authz === 'idp';
  const { groups, roles } = claimValues(o, claims);
  if (o.allowedGroups.some((e) => groups.some((v) => groupMatches(e, v)))) return true;
  const wantRoles = new Set(o.allowedRoles);
  return roles.some((r) => wantRoles.has(r));
}

/** Whether the app checks claims at all (claims mode, or idp mode with lists). */
export const checksClaims = (o: Pick<OidcSettings, 'allowedGroups' | 'allowedRoles'>) => o.allowedGroups.length > 0 || o.allowedRoles.length > 0;

/**
 * The checks every new SSO session must pass before it exists (login, test sign-in,
 * re-auth): membership in the code-exchange ID token, then ONE refresh grant with
 * the same rules as the periodic re-check. So a setup in which the re-check cannot
 * work (no refresh token, no ID token on refresh while allow-lists are set) fails
 * at sign-in instead of locking everybody out five minutes later.
 */
export async function admit(
  o: OidcSettings,
  who: Identity,
): Promise<{ ok: true; who: Identity } | { ok: false; code: 'access_denied' | 'recheck_unsupported' | 'idp_unreachable'; why: string }> {
  if (!isAllowed(o, who.claims)) {
    const v = claimValues(o, who.claims);
    await revoke(o, who.refreshToken);
    return { ok: false, code: 'access_denied', why: `${who.name ? `"${who.name}"` : 'the user'} is not in an allowed group or role (groups: ${v.groups.join(', ') || '-'}; roles: ${v.roles.join(', ') || '-'})` };
  }
  let r: Recheck;
  try {
    r = await recheck(o, who.refreshToken, who.sub);
  } catch (e) {
    return { ok: false, code: 'idp_unreachable', why: e instanceof IdpUnreachable ? e.detail : describeError(e) };
  }
  if (!r.ok) return { ok: false, code: 'recheck_unsupported', why: `the first refresh failed: ${r.reason} (${r.detail}); sessions could not be re-checked` };
  if (checksClaims(o)) {
    if (!r.claims) {
      await revoke(o, r.refreshToken);
      return { ok: false, code: 'recheck_unsupported', why: 'the identity provider returns no ID token on refresh, so group and role membership cannot be re-checked' };
    }
    if (!isAllowed(o, r.claims)) {
      await revoke(o, r.refreshToken);
      return { ok: false, code: 'access_denied', why: 'not in an allowed group or role after refresh' };
    }
  }
  return { ok: true, who: { ...who, refreshToken: r.refreshToken, name: r.name ?? who.name } };
}
