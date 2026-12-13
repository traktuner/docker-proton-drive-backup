import crypto from 'node:crypto';
import type { AuthConfig, AuthConfigOk } from './auth-config';

/**
 * Password sign-in for the web interface (one password, no users) and the cookie
 * helpers shared by both sign-in methods.
 *
 * Where the password comes from is decided by src/server/auth-config.ts: from
 * WEB_PASSWORD (env) or from the scrypt hash in web-auth.json (Settings). Sessions
 * live server-side in src/server/web-session.ts. Scripts can send
 * `Authorization: Basic base64(any-user:password)` while the password method is on.
 */

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 1024;

/* ---------------- password hashing ---------------- */

const SCRYPT = { N: 1 << 15, r: 8, p: 1 };
const b64 = (b: Buffer) => b.toString('base64url');

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password.normalize('NFC'), salt, 32, { ...SCRYPT, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${b64(salt)}$${b64(key)}`;
}

export function verifyHash(password: string, stored: string): boolean {
  const [alg, n, r, p, salt, key] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !key) return false;
  const N = Number(n);
  const R = Number(r);
  const P = Number(p);
  // Only parameters this code writes (a tampered file must not make scrypt run for minutes).
  if (N !== SCRYPT.N || R !== SCRYPT.r || P !== SCRYPT.p) return false;
  const want = Buffer.from(key, 'base64url');
  if (want.length !== 32) return false;
  const got = crypto.scryptSync(password.normalize('NFC'), Buffer.from(salt, 'base64url'), want.length, { N, r: R, p: P, maxmem: 64 * 1024 * 1024 });
  return crypto.timingSafeEqual(want, got);
}

const sameString = (a: string, b: string) => {
  const ha = crypto.createHash('sha256').update(a.normalize('NFC')).digest();
  const hb = crypto.createHash('sha256').update(b.normalize('NFC')).digest();
  return crypto.timingSafeEqual(ha, hb);
};

/** Whether `password` is the active password (constant time). False when the method is off. */
export function checkPassword(config: AuthConfig, password: unknown): boolean {
  if (config.status !== 'ok' || !config.methods.includes('password') || !config.password) return false;
  if (typeof password !== 'string' || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) return false;
  return config.password.kind === 'env' ? sameString(password, config.password.value) : verifyHash(password, config.password.hash);
}

export class WebAuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Machine-readable reason for the UI, e.g. 'step_up'. */
    readonly code?: string,
  ) {
    super(message);
  }
}

export function validateNewPassword(password: unknown): string {
  if (typeof password !== 'string') throw new WebAuthError('Enter a password.', 400);
  if (password.length < MIN_PASSWORD_LENGTH) throw new WebAuthError(`Use at least ${MIN_PASSWORD_LENGTH} characters.`, 400);
  if (password.length > MAX_PASSWORD_LENGTH) throw new WebAuthError('That password is too long.', 400);
  if (password.trim() !== password) throw new WebAuthError('The password cannot start or end with a space.', 400);
  return password;
}

/* ---------------- sign-in throttling ---------------- */

// Per client address 5 free attempts, then a doubling wait (2 s … 5 min). The
// address comes from X-Forwarded-For when present, which a client can fake, so all
// failures together also count: 20 free attempts, then a doubling wait capped at
// 30 s. A stranger who keeps failing can therefore hold the sign-in form at about one
// try per 30 s (single sign-on is not affected). Separate bucket families: HTTP Basic
// ("basic:" keys), so a script with an old password cannot block the form, and the
// "current password" checks of signed-in users ("session:<id>"), which strangers
// cannot reach.
const g = globalThis as unknown as {
  __pdbLoginFailures?: Map<string, { count: number; until: number }>;
  __pdbBasicOk?: Map<string, number>;
  __pdbBasicBad?: Map<string, number>;
};
const failures = () => (g.__pdbLoginFailures ??= new Map());
const ALL = '*';
/** The global bucket of a key's family: the sign-in form ("*"), HTTP Basic, or signed-in step-up checks. */
const familyOf = (key: string) => (key.startsWith('basic:') ? 'basic:*' : key.startsWith('session:') ? 'session:*' : ALL);
const isGlobal = (key: string) => key === ALL || key === 'basic:*' || key === 'session:*';
const FREE = (key: string) => (isGlobal(key) ? 20 : 5);
const CAP = (key: string) => (isGlobal(key) ? 30_000 : 300_000);

export function loginRetryAfterMs(client: string, now = Date.now()): number {
  let wait = 0;
  for (const key of [client, familyOf(client)]) {
    const f = failures().get(key);
    if (f && f.until > now) wait = Math.max(wait, f.until - now);
  }
  return wait;
}

export function recordLoginResult(client: string, ok: boolean, now = Date.now()) {
  const f = failures();
  const all = familyOf(client);
  if (ok) {
    f.delete(client);
    f.delete(all);
    return;
  }
  if (f.size > 1000) for (const k of f.keys()) if (!isGlobal(k) && f.size > 500) f.delete(k);
  for (const key of [client, all]) {
    const count = (f.get(key)?.count ?? 0) + 1;
    const over = count - FREE(key);
    f.set(key, { count, until: over > 0 ? now + Math.min(CAP(key), 2_000 * 2 ** Math.min(over - 1, 20)) : 0 });
  }
}

/** Test helper. */
export function resetThrottle() {
  failures().clear();
  basicOk().clear();
  basicBad().clear();
}

// Verified Basic credentials, keyed by a hash of the credential fingerprint and the
// header, so a script polling the API does not pay for scrypt on every request.
const basicOk = () => (g.__pdbBasicOk ??= new Map());
// Recently rejected headers: a script repeating the same wrong password is answered
// at once and not counted again.
const basicBad = () => (g.__pdbBasicBad ??= new Map());
const BASIC_TTL = 5 * 60_000;

/**
 * `Authorization: Basic` with the password (any user name). Throttled like the
 * sign-in form: while a wait is active, no hash is computed.
 */
export function checkBasicHeader(config: AuthConfig, header: string | null, client: string, cred: string | null, now = Date.now()): boolean {
  if (!header || !/^basic /i.test(header) || !cred) return false;
  if (config.status !== 'ok' || !config.methods.includes('password')) return false;
  const cacheKey = crypto.createHash('sha256').update(`${cred}|${header}`).digest('base64url');
  const until = basicOk().get(cacheKey);
  if (until && until > now) return true;
  const bad = basicBad().get(cacheKey);
  if (bad && bad > now) return false;
  const bucket = `basic:${client}`;
  if (loginRetryAfterMs(bucket, now) > 0) return false;
  const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  const ok = colon >= 0 && checkPassword(config, decoded.slice(colon + 1));
  recordLoginResult(bucket, ok, now);
  if (!ok) {
    if (basicBad().size > 1000) basicBad().clear();
    basicBad().set(cacheKey, now + BASIC_TTL);
    return false;
  }
  if (basicOk().size > 100) basicOk().clear();
  basicOk().set(cacheKey, now + BASIC_TTL);
  return true;
}

/* ---------------- cookies and request facts ---------------- */

/**
 * Whether the browser reaches the app over HTTPS. With PUBLIC_URL (always set for
 * SSO) only PUBLIC_URL decides; without it (password-only installs) the reverse
 * proxy's X-Forwarded-Proto is used, which can only switch the Secure flag.
 */
export function isSecure(req: Request, config: AuthConfig): boolean {
  const pub = config.publicUrl;
  if (pub) return pub.startsWith('https:');
  const xf = req.headers.get('x-forwarded-proto');
  if (xf) return xf.split(',')[0].trim().toLowerCase() === 'https';
  return new URL(req.url).protocol === 'https:';
}

/** `__Host-` names need Secure; over plain HTTP the bare name is used. */
export const sessionCookieName = (secure: boolean) => (secure ? '__Host-pdb_session' : 'pdb_session');
export const pendingCookieName = (secure: boolean) => (secure ? '__Host-pdb_oidc' : 'pdb_oidc');

export function cookieOptions(secure: boolean, maxAgeMs: number | 0) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure,
    path: '/',
    maxAge: Math.floor(maxAgeMs / 1000),
  };
}

/** The address used for sign-in throttling. */
export function clientAddress(req: Request): string {
  const raw = req.headers.get('x-forwarded-for')?.split(',')[0].trim() || req.headers.get('x-real-ip')?.trim() || '';
  // Only address-shaped values: a forged "session:x" or "basic:x" must not reach
  // another bucket family.
  return /^[0-9A-Fa-f:.]{1,64}$/.test(raw) ? `ip:${raw}` : 'direct';
}

/** The active config, narrowed (helper for routes). */
export const isOk = (c: AuthConfig): c is AuthConfigOk => c.status === 'ok';
