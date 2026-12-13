import { credentialFingerprint, type AuthConfig, type AuthConfigOk } from './auth-config';
import { checkBasicHeader, clientAddress, isSecure, sessionCookieName } from './web-auth';
import { deleteSessionById, findSession, getSessionById, refreshTokenOf, touchSession, updateAfterRecheck, type SessionRecord } from './web-session';
import { IdpUnreachable, checksClaims, claimValues, describeError, isAllowed, recheck, revoke } from './oidc';

/**
 * The request gate's decisions (used by src/proxy.ts and the auth routes).
 * docs/design/oidc-login.md, "Request gate" and "Session model".
 */

export type DenyReason = 'required' | 'expired' | 'revoked' | 'config' | 'idp_unreachable';
export type Gate =
  | { kind: 'open' }
  | { kind: 'ok'; session: SessionRecord | null }
  | { kind: 'deny'; reason: DenyReason; clearCookie: boolean };

/** Exact paths the proxy lets through without a session (auth endpoints, healthcheck). */
export const PUBLIC_PATHS = new Set([
  '/login',
  '/api/health',
  '/api/web-auth',
  '/api/web-auth/login',
  '/api/web-auth/logout',
  '/api/auth/oidc/login',
  '/api/auth/oidc/callback',
  '/api/auth/oidc/logout',
]);


type Validity = 'valid' | 'expired' | 'invalid';

/** Timeouts and "is the credential behind it still the current one". */
export function sessionValidity(rec: SessionRecord, config: AuthConfig, now = Date.now()): Validity {
  if (config.status !== 'ok') return 'invalid';
  const cred = credentialFingerprint(config, rec.method);
  if (!cred || cred !== rec.cred) return 'invalid';
  const limits = config.sessions[rec.method];
  if (now - rec.created >= limits.maxMs) return 'expired';
  if (now - rec.lastSeen >= limits.idleMs) return 'expired';
  return 'valid';
}

export const sessionCookie = (req: { cookies: { get(name: string): { value: string } | undefined } } & Request, config: AuthConfig) =>
  req.cookies.get(sessionCookieName(isSecure(req, config)))?.value;

/** The caller's valid session without re-check (routes behind the proxy, public status). */
export function currentSession(req: Parameters<typeof sessionCookie>[0], config: AuthConfig, now = Date.now()): SessionRecord | null {
  const rec = findSession(sessionCookie(req, config));
  return rec && sessionValidity(rec, config, now) === 'valid' ? rec : null;
}

/* ---------------- periodic re-check (OIDC) ---------------- */

type RecheckOutcome = 'ok' | 'revoked' | 'unreachable';
const g = globalThis as unknown as { __pdbRechecks?: Map<string, Promise<RecheckOutcome>>; __pdbRecheckDown?: Map<string, number> };
const flights = () => (g.__pdbRechecks ??= new Map());
// While the IdP is down, a session's requests fail fast for 15 s instead of each
// waiting for the full timeout.
const down = () => (g.__pdbRecheckDown ??= new Map());
const DOWN_MS = 15_000;

const who = (rec: SessionRecord) => (rec.name ? `"${rec.name}"` : 'a user');

async function runRecheck(id: string, config: AuthConfigOk, now: number): Promise<RecheckOutcome> {
  const rec = getSessionById(id);
  if (!rec) return 'revoked';
  if (rec.recheckAt !== null && rec.recheckAt > now) return 'ok'; // done by someone else meanwhile
  const o = config.oidc!;
  const end = (why: string) => {
    deleteSessionById(rec.id);
    console.warn(`[web-auth] SSO session of ${who(rec)} ended at the periodic check: ${why}`);
    return 'revoked' as const;
  };
  const until = down().get(rec.id);
  if (until && until > now) return 'unreachable';
  let r: Awaited<ReturnType<typeof recheck>>;
  try {
    r = await recheck(o, refreshTokenOf(rec.id), rec.sub ?? '');
  } catch (e) {
    if (e instanceof IdpUnreachable) {
      if (down().size > 1000) down().clear();
      down().set(rec.id, Date.now() + DOWN_MS);
      console.warn(`[web-auth] SSO session check for ${who(rec)} could not reach the identity provider (${e.detail}); access is paused until it answers`);
      return 'unreachable';
    }
    return end(`unexpected error (${describeError(e)})`);
  }
  down().delete(rec.id);
  if (!r.ok) return end(`${r.reason} (${r.detail})`);
  if (checksClaims(o)) {
    if (!r.claims) return end('the identity provider returned no ID token on refresh, so group and role membership cannot be checked');
    if (!isAllowed(o, r.claims)) {
      const v = claimValues(o, r.claims);
      return end(`no longer in an allowed group or role (groups: ${v.groups.join(', ') || '-'}; roles: ${v.roles.join(', ') || '-'})`);
    }
  }
  if (!updateAfterRecheck(rec.id, { refreshToken: r.refreshToken, name: r.name, recheckAt: Date.now() + config.sessions.oidc.recheckMs })) {
    // Signed out (or ended by a config change) while the refresh was running.
    await revoke(o, r.refreshToken);
    return 'revoked';
  }
  return 'ok';
}

/** One re-check per session at a time; concurrent requests wait for the same one. */
export function recheckSession(rec: SessionRecord, config: AuthConfigOk, now = Date.now()): Promise<RecheckOutcome> {
  let p = flights().get(rec.id);
  if (!p) {
    p = runRecheck(rec.id, config, now).finally(() => flights().delete(rec.id));
    flights().set(rec.id, p);
  }
  return p;
}

/* ---------------- the gate ---------------- */

export async function authenticate(
  req: Parameters<typeof sessionCookie>[0],
  config: AuthConfig,
  now = Date.now(),
): Promise<Gate> {
  if (config.status !== 'ok') return { kind: 'deny', reason: 'config', clearCookie: false };
  if (config.methods.length === 0) return { kind: 'open' };

  const token = sessionCookie(req, config);
  if (token) {
    const rec = findSession(token);
    const v = rec ? sessionValidity(rec, config, now) : 'invalid';
    if (rec && v === 'valid') {
      if (rec.method === 'oidc' && (rec.recheckAt === null || rec.recheckAt <= now)) {
        const outcome = await recheckSession(rec, config, now);
        if (outcome === 'unreachable') return { kind: 'deny', reason: 'idp_unreachable', clearCookie: false };
        if (outcome === 'revoked') return { kind: 'deny', reason: 'revoked', clearCookie: true };
      }
      touchSession(rec, now);
      return { kind: 'ok', session: rec };
    }
    if (rec) {
      // Timed out under the same IdP config: also revoke its refresh token there (background).
      if (v === 'expired' && rec.method === 'oidc' && config.oidc) void revoke(config.oidc, refreshTokenOf(rec.id));
      deleteSessionById(rec.id);
    }
    if (!checkBasicPassword(req, config)) return { kind: 'deny', reason: 'expired', clearCookie: true };
    return { kind: 'ok', session: null };
  }
  if (checkBasicPassword(req, config)) return { kind: 'ok', session: null };
  return { kind: 'deny', reason: 'required', clearCookie: false };
}

function checkBasicPassword(req: Request, config: AuthConfigOk): boolean {
  const header = req.headers.get('authorization');
  if (!header) return false;
  return checkBasicHeader(config, header, clientAddress(req), credentialFingerprint(config, 'password'));
}

/* ---------------- CSRF ---------------- */

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Whether a request may change state. Browsers send `Sec-Fetch-Site`; it must be
 * `same-origin`. Older browsers: `Origin` must be the app's own origin (PUBLIC_URL,
 * or the Host the browser addressed, which a cross-site page cannot choose). Clients
 * without either header (curl, scripts) are not browsers and pass on to sign-in.
 */
export function csrfAllowed(req: Request, config: AuthConfig): boolean {
  if (SAFE_METHODS.has(req.method)) return true;
  const site = req.headers.get('sec-fetch-site');
  if (site !== null) return site === 'same-origin';
  const origin = req.headers.get('origin');
  if (origin === null) return true;
  if (origin === 'null') return false;
  const pub = config.publicUrl;
  if (pub) return origin === pub;
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    return false;
  }
  // The Host the browser addressed: as forwarded by a reverse proxy, or direct.
  const forwarded = req.headers.get('x-forwarded-host')?.split(',')[0].trim();
  return host === forwarded || host === req.headers.get('host');
}

/* ---------------- return-to targets ---------------- */

export { safeReturnTo } from '@/lib/return-to';
