import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Optional password for the web interface (one password, no users).
 *
 * Off by default. It is turned on either in Settings → Security (scrypt hash in
 * <data>/web-auth.json) or with the WEB_PASSWORD environment variable, which wins
 * and cannot be changed in the UI.
 *
 * A browser that signs in gets an HttpOnly cookie `<expiry>.<mac>`, stateless: the
 * MAC key is derived from a random secret (also in web-auth.json) and the current
 * password, so changing or removing the password ends every session at once.
 * Scripts can send `Authorization: Basic base64(any-user:password)` instead.
 *
 * Imported by src/proxy.ts and the API routes, which Next may load as separate
 * module instances: all state is in the file, re-read when its mtime changes.
 * Forgot the password: delete web-auth.json (takes effect at once, no restart).
 */

export const COOKIE = 'pdb_session';
export const SESSION_DAYS = 30;
const SESSION_MS = SESSION_DAYS * 86_400_000;
export const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 1024;

const dataDir = () => path.dirname(process.env.DB_PATH || '/data/backup.db');
export const authFile = () => path.join(dataDir(), 'web-auth.json');

interface StoredAuth {
  v: 1;
  /** Random key material for session MACs; kept when the password changes. */
  secret: string;
  /** `scrypt$N$r$p$salt$hash` (base64url), or null when protection is off. */
  hash: string | null;
}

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
  const want = Buffer.from(key, 'base64url');
  const got = crypto.scryptSync(password.normalize('NFC'), Buffer.from(salt, 'base64url'), want.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: 64 * 1024 * 1024,
  });
  return crypto.timingSafeEqual(want, got);
}

const sameString = (a: string, b: string) => {
  const ha = crypto.createHash('sha256').update(a.normalize('NFC')).digest();
  const hb = crypto.createHash('sha256').update(b.normalize('NFC')).digest();
  return crypto.timingSafeEqual(ha, hb);
};

/* ---------------- stored state ---------------- */

type Stored = StoredAuth | 'damaged' | null;
// Keyed by inode too: every write is an atomic rename (new inode), so a change is
// seen even on file systems with coarse modification times.
let cache: { ino: number; mtimeMs: number; size: number; value: Stored } | null = null;

/** null = no file (protection off); 'damaged' = unreadable file (everything locked). */
function readStored(): Stored {
  let st: fs.Stats;
  try {
    st = fs.statSync(authFile());
  } catch {
    cache = null;
    return null;
  }
  if (cache && cache.ino === st.ino && cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.value;
  let value: Stored = 'damaged';
  try {
    const raw = JSON.parse(fs.readFileSync(authFile(), 'utf8')) as Partial<StoredAuth>;
    if (typeof raw.secret === 'string' && raw.secret.length >= 32 && (raw.hash === null || typeof raw.hash === 'string')) {
      value = { v: 1, secret: raw.secret, hash: raw.hash };
    }
  } catch {
    /* damaged below */
  }
  // Fail closed: a damaged file could have held a password, so nothing is let in
  // until the owner deletes it (the sign-in page says so).
  if (value === 'damaged') console.error(`[web-auth] ${authFile()} is damaged: the web interface stays locked until the file is deleted`);
  cache = { ino: st.ino, mtimeMs: st.mtimeMs, size: st.size, value };
  return value;
}

function writeStored(next: StoredAuth) {
  const file = authFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  cache = null;
  basicCache.clear();
}

/** The secret, created on first use (also when only WEB_PASSWORD is used). */
function secret(): string {
  const s = readStored();
  if (s === 'damaged') throw new WebAuthError(DAMAGED, 500);
  if (s) return s.secret;
  const created: StoredAuth = { v: 1, secret: b64(crypto.randomBytes(32)), hash: null };
  writeStored(created);
  return created.secret;
}

const envPassword = () => {
  const p = process.env.WEB_PASSWORD;
  return p && p.length > 0 ? p : null;
};

export interface WebAuthState {
  enabled: boolean;
  /** Set by WEB_PASSWORD: the UI cannot change or remove it. */
  managedByEnv: boolean;
  /** web-auth.json cannot be read: locked until it is deleted. */
  damaged: boolean;
}

const DAMAGED = 'The password file web-auth.json in the data folder is damaged. Delete it, then reload the page.';

export function webAuthState(): WebAuthState {
  if (envPassword()) return { enabled: true, managedByEnv: true, damaged: false };
  const s = readStored();
  if (s === 'damaged') return { enabled: true, managedByEnv: false, damaged: true };
  return { enabled: !!s?.hash, managedByEnv: false, damaged: false };
}

/** Identifies the current password without revealing it (part of the MAC key). */
function passwordId(): string | null {
  const env = envPassword();
  if (env) return 'env:' + crypto.createHash('sha256').update(env).digest('base64url');
  const s = readStored();
  return s && s !== 'damaged' && s.hash ? 'file:' + s.hash : null;
}

export function checkPassword(password: string): boolean {
  if (typeof password !== 'string' || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) return false;
  const env = envPassword();
  if (env) return sameString(password, env);
  const s = readStored();
  return s && s !== 'damaged' && s.hash ? verifyHash(password, s.hash) : false;
}

/* ---------------- sessions ---------------- */

function macKey(): Buffer | null {
  const id = passwordId();
  if (!id) return null;
  return crypto.createHmac('sha256', secret()).update(`pdb-web-session-v1|${id}`).digest();
}

/** A fresh session token, or null when protection is off. */
export function issueSession(now = Date.now()): { token: string; expires: Date } | null {
  const key = macKey();
  if (!key) return null;
  const exp = now + SESSION_MS;
  const mac = crypto.createHmac('sha256', key).update(String(exp)).digest('base64url');
  return { token: `${exp}.${mac}`, expires: new Date(exp) };
}

/** Milliseconds the session has left, or 0 when the token is not valid (any more). */
export function sessionRemainingMs(token: string | undefined, now = Date.now()): number {
  if (!token) return 0;
  const key = macKey();
  if (!key) return 0;
  const dot = token.indexOf('.');
  if (dot <= 0) return 0;
  const expStr = token.slice(0, dot);
  const exp = Number(expStr);
  if (!Number.isSafeInteger(exp) || exp <= now || exp > now + SESSION_MS + 60_000) return 0;
  const want = crypto.createHmac('sha256', key).update(expStr).digest();
  let got: Buffer;
  try {
    got = Buffer.from(token.slice(dot + 1), 'base64url');
  } catch {
    return 0;
  }
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return 0;
  return exp - now;
}

// Verified Basic credentials, keyed by a hash of the header, so a script polling
// the API does not pay for scrypt on every request. Cleared on password changes.
const basicCache = new Map<string, number>();
const BASIC_TTL = 5 * 60_000;

export function checkBasicHeader(header: string | null, now = Date.now()): boolean {
  if (!header || !/^basic /i.test(header)) return false;
  const id = passwordId();
  if (!id) return false;
  const cacheKey = crypto.createHash('sha256').update(`${id}|${header}`).digest('base64url');
  const until = basicCache.get(cacheKey);
  if (until && until > now) return true;
  let decoded: string;
  try {
    decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
  } catch {
    return false;
  }
  const colon = decoded.indexOf(':');
  if (colon < 0 || !checkPassword(decoded.slice(colon + 1))) return false;
  if (basicCache.size > 100) basicCache.clear();
  basicCache.set(cacheKey, now + BASIC_TTL);
  return true;
}

/* ---------------- changes (Settings) ---------------- */

export class WebAuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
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

/** Turn protection on, or change the password (then `current` must match). */
export function setPassword(password: unknown, current: unknown) {
  const state = webAuthState();
  if (state.managedByEnv) throw new WebAuthError('The password is set by WEB_PASSWORD in the container configuration.', 409);
  if (state.damaged) throw new WebAuthError(DAMAGED, 409);
  if (state.enabled && !checkPassword(String(current ?? ''))) throw new WebAuthError('The current password is not correct.', 403);
  const next = validateNewPassword(password);
  writeStored({ v: 1, secret: secret(), hash: hashPassword(next) });
}

/** Turn protection off (`current` must match). */
export function removePassword(current: unknown) {
  const state = webAuthState();
  if (state.managedByEnv) throw new WebAuthError('The password is set by WEB_PASSWORD in the container configuration.', 409);
  if (state.damaged) throw new WebAuthError(DAMAGED, 409);
  if (!state.enabled) return;
  if (!checkPassword(String(current ?? ''))) throw new WebAuthError('The password is not correct.', 403);
  writeStored({ v: 1, secret: secret(), hash: null });
}

/* ---------------- sign-in throttling ---------------- */

// Per client address 5 free attempts, then a doubling wait (2 s … 5 min). The
// address comes from X-Forwarded-For when present, which a client can fake, so all
// failures together also count: 20 free attempts, then the same doubling wait.
const failures = new Map<string, { count: number; until: number }>();
const ALL = '*';
const FREE = (key: string) => (key === ALL ? 20 : 5);

export function loginRetryAfterMs(client: string, now = Date.now()): number {
  let wait = 0;
  for (const key of [client, ALL]) {
    const f = failures.get(key);
    if (f && f.until > now) wait = Math.max(wait, f.until - now);
  }
  return wait;
}

export function recordLoginResult(client: string, ok: boolean, now = Date.now()) {
  if (ok) {
    failures.delete(client);
    failures.delete(ALL);
    return;
  }
  if (failures.size > 1000) failures.clear();
  for (const key of [client, ALL]) {
    const count = (failures.get(key)?.count ?? 0) + 1;
    const over = count - FREE(key);
    failures.set(key, { count, until: over > 0 ? now + Math.min(300_000, 2_000 * 2 ** (over - 1)) : 0 });
  }
}

/** Cookie options for a token: Secure only over HTTPS (plain-HTTP LAN setups stay usable). */
export function cookieOptions(secure: boolean, expires?: Date) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure,
    path: '/',
    ...(expires ? { expires } : { maxAge: 0 }),
  };
}

/** Whether the browser reached the app over HTTPS (directly or via a reverse proxy). */
export function isHttps(req: Request): boolean {
  const xf = req.headers.get('x-forwarded-proto');
  if (xf) return xf.split(',')[0].trim().toLowerCase() === 'https';
  return new URL(req.url).protocol === 'https:';
}

/** The address used for sign-in throttling. */
export function clientAddress(req: Request): string {
  return req.headers.get('x-forwarded-for')?.split(',')[0].trim() || req.headers.get('x-real-ip') || 'direct';
}
