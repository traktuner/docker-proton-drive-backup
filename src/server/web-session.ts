import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { Method } from './auth-config';
import { dataDir } from './web-auth-file';

/**
 * Server-side sessions of the web interface, for both sign-in methods
 * (docs/design/oidc-login.md, "Session model").
 *
 * <data>/web-sessions.db (node:sqlite, WAL, 0600), separate from backup.db. The
 * browser holds 32 random bytes; the DB stores only their SHA-256, so a copy of the
 * DB does not contain usable cookies. OIDC refresh tokens are kept in process memory
 * only: a copy of /data never contains one, and after a restart an SSO session ends
 * at its first re-check (signing in again is one redirect).
 *
 * Next may load this module more than once per process: every instance opens the
 * same file and shares the connection and the token map through globalThis.
 * Validity (timeouts, method still on, credential unchanged) is decided by the
 * caller (src/server/web-access.ts) against the current config.
 */

export const MAX_SESSIONS = 1000;
export const PENDING_MS = 10 * 60_000;
const TOUCH_EVERY_MS = 60_000;

export interface SessionRecord {
  /** sha256(cookie value), base64url. */
  id: string;
  method: Method;
  cred: string;
  created: number;
  lastSeen: number;
  /** Last interactive authentication (password typed, or IdP auth_time). */
  authAt: number;
  sub: string | null;
  name: string | null;
  recheckAt: number | null;
}

export const sessionsFile = () => path.join(dataDir(), 'web-sessions.db');

const g = globalThis as unknown as {
  __pdbSessionDb?: { file: string; db: DatabaseSync; st: Map<string, StatementSync> };
  __pdbRefreshTokens?: Map<string, string>;
};
const tokens = () => (g.__pdbRefreshTokens ??= new Map());

function db() {
  const file = sessionsFile();
  if (g.__pdbSessionDb?.file === file) return g.__pdbSessionDb;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Create the file owner-only before SQLite writes anything (WAL/SHM files copy its mode).
  fs.closeSync(fs.openSync(file, 'a', 0o600));
  fs.chmodSync(file, 0o600);
  const conn = new DatabaseSync(file);
  conn.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      method TEXT NOT NULL,
      cred TEXT NOT NULL,
      created INTEGER NOT NULL,
      last_seen INTEGER NOT NULL,
      auth_at INTEGER NOT NULL,
      sub TEXT,
      name TEXT,
      recheck_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS used_states (id TEXT PRIMARY KEY, created INTEGER NOT NULL);
  `);
  g.__pdbSessionDb = { file, db: conn, st: new Map() };
  return g.__pdbSessionDb;
}

function stmt(sql: string): StatementSync {
  const d = db();
  let s = d.st.get(sql);
  if (!s) {
    s = d.db.prepare(sql);
    d.st.set(sql, s);
  }
  return s;
}

export const hashId = (value: string) => crypto.createHash('sha256').update(value).digest('base64url');
const randomToken = () => crypto.randomBytes(32).toString('base64url');
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** A random per-install key kept in the DB (created on first use). */
export function installKey(name: string): Buffer {
  const get = () => stmt('SELECT v FROM meta WHERE k = ?').get(name) as { v: string } | undefined;
  let row = get();
  if (!row) {
    stmt('INSERT OR IGNORE INTO meta (k, v) VALUES (?, ?)').run(name, crypto.randomBytes(32).toString('base64url'));
    row = get()!;
  }
  return Buffer.from(row.v, 'base64url');
}

/* ---------------- sessions ---------------- */

const toRecord = (r: Record<string, unknown>): SessionRecord => ({
  id: r.id as string,
  method: r.method as Method,
  cred: r.cred as string,
  created: Number(r.created),
  lastSeen: Number(r.last_seen),
  authAt: Number(r.auth_at),
  sub: (r.sub as string | null) ?? null,
  name: (r.name as string | null) ?? null,
  recheckAt: r.recheck_at === null || r.recheck_at === undefined ? null : Number(r.recheck_at),
});

export interface NewSession {
  method: Method;
  cred: string;
  authAt?: number;
  sub?: string | null;
  name?: string | null;
  refreshToken?: string | null;
  recheckAt?: number | null;
  /** The browser's previous session (cookie value), deleted: no fixation, no leftovers. */
  replaces?: string | null;
  /** Rows older than max(this, 30 d) are purged. */
  maxAgeMs: number;
}

/** Creates a session and returns the cookie value (the only copy of it). */
export function createSession(s: NewSession, now = Date.now()): string {
  if (s.replaces) deleteSession(s.replaces);
  purge(now, s.maxAgeMs);
  const token = randomToken();
  const id = hashId(token);
  stmt('INSERT INTO sessions (id, method, cred, created, last_seen, auth_at, sub, name, recheck_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    s.method,
    s.cred,
    now,
    now,
    s.authAt ?? now,
    s.sub ?? null,
    s.name ?? null,
    s.recheckAt ?? null,
  );
  if (s.refreshToken) tokens().set(id, s.refreshToken);
  return token;
}

/** Finds the record for a cookie value (no validity checks). */
export function findSession(token: string | undefined | null): SessionRecord | null {
  if (!token || !TOKEN_RE.test(token)) return null;
  return getSessionById(hashId(token));
}

export function getSessionById(id: string): SessionRecord | null {
  const r = stmt('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return r ? toRecord(r) : null;
}

export const refreshTokenOf = (id: string) => tokens().get(id) ?? null;
/** A copy of the in-memory refresh tokens (to revoke the ones a change drops). */
export const allRefreshTokens = () => new Map(tokens());

/** Records activity, at most once a minute per session. */
export function touchSession(rec: SessionRecord, now = Date.now()) {
  if (now - rec.lastSeen < TOUCH_EVERY_MS) return;
  stmt('UPDATE sessions SET last_seen = ? WHERE id = ?').run(now, rec.id);
}

/**
 * Stores the result of a successful re-check. Returns false when the session was
 * deleted meanwhile (sign-out, config change): the caller then revokes the new token.
 */
export function updateAfterRecheck(id: string, u: { refreshToken: string | null; name: string | null; recheckAt: number }): boolean {
  const r = stmt('UPDATE sessions SET name = COALESCE(?, name), recheck_at = ? WHERE id = ?').run(u.name, u.recheckAt, id);
  if (Number(r.changes) === 0) return false;
  if (u.refreshToken) tokens().set(id, u.refreshToken);
  return true;
}

export function deleteSession(token: string) {
  if (TOKEN_RE.test(token)) deleteSessionById(hashId(token));
}

export function deleteSessionById(id: string) {
  stmt('DELETE FROM sessions WHERE id = ?').run(id);
  tokens().delete(id);
}

function forgetTokensWithoutRow() {
  for (const id of tokens().keys()) if (!getSessionById(id)) tokens().delete(id);
}

/** Ends every session except one (by id-hash); returns how many ended. */
export function deleteAllSessions(exceptId: string | null = null): number {
  const r = exceptId ? stmt('DELETE FROM sessions WHERE id <> ?').run(exceptId) : stmt('DELETE FROM sessions').run();
  forgetTokensWithoutRow();
  return Number(r.changes);
}

/** Ends every session whose credential is not current any more (except one). */
export function deleteStaleSessions(current: { password: string | null; oidc: string | null }, exceptId: string | null = null): number {
  const r = stmt("DELETE FROM sessions WHERE id <> ? AND NOT ((method = 'password' AND cred = ?) OR (method = 'oidc' AND cred = ?))").run(
    exceptId ?? '',
    current.password ?? '',
    current.oidc ?? '',
  );
  forgetTokensWithoutRow();
  return Number(r.changes);
}

/** After a step-up: the same session gets a new ID (and a fresh auth time). Returns the new cookie value, or null when the session is gone. */
export function rotateSession(rec: SessionRecord, authAt: number, now = Date.now()): string | null {
  const token = randomToken();
  const id = hashId(token);
  const r = stmt('UPDATE sessions SET id = ?, auth_at = ?, last_seen = ? WHERE id = ?').run(id, authAt, now, rec.id);
  if (Number(r.changes) === 0) return null;
  const rt = tokens().get(rec.id);
  tokens().delete(rec.id);
  if (rt) tokens().set(id, rt);
  return token;
}

export function sessionCount(): number {
  return Number((stmt('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n);
}

function purge(now: number, maxAgeMs: number) {
  stmt('DELETE FROM sessions WHERE created < ?').run(now - Math.max(maxAgeMs, 30 * 86_400_000));
  const n = sessionCount();
  if (n >= MAX_SESSIONS) {
    stmt('DELETE FROM sessions WHERE id IN (SELECT id FROM sessions ORDER BY last_seen ASC LIMIT ?)').run(n - MAX_SESSIONS + 1);
  }
  forgetTokensWithoutRow();
}

/* ---------------- pre-login (OIDC) state: sealed cookie ---------------- */

export type PendingKind = 'login' | 'test' | 'reauth';

export interface PendingRecord {
  kind: PendingKind;
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
  /** Session id-hash of the browser that started a test or re-auth, or null. */
  by: string | null;
  /** Test sign-ins: the staged change and the config it was checked against. */
  stagedId: string | null;
  stagedHash: string | null;
  baseHash: string | null;
  /** Epoch ms. */
  created: number;
}

const AAD = Buffer.from('pdb-oidc-pending-v1');

/**
 * The pre-login state lives in the cookie itself, encrypted and authenticated
 * (AES-256-GCM, key in the session DB): unauthenticated visitors cannot fill a
 * server-side table, and the browser cannot read or change the values.
 */
export function sealPending(p: Omit<PendingRecord, 'created'>, now = Date.now()): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', installKey('pending-key'), iv);
  c.setAAD(AAD);
  const body = Buffer.concat([c.update(JSON.stringify({ ...p, created: now }), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString('base64url')).join('.');
}

/** The pending record of a cookie, or null when it is missing, tampered with or older than 10 minutes. */
export function openPending(cookie: string | undefined | null, now = Date.now()): PendingRecord | null {
  if (!cookie || cookie.length > 8192) return null;
  const parts = cookie.split('.');
  if (parts.length !== 3) return null;
  try {
    const [iv, tag, body] = parts.map((x) => Buffer.from(x, 'base64url'));
    if (iv.length !== 12 || tag.length !== 16) return null;
    const d = crypto.createDecipheriv('aes-256-gcm', installKey('pending-key'), iv);
    d.setAAD(AAD);
    d.setAuthTag(tag);
    const p = JSON.parse(Buffer.concat([d.update(body), d.final()]).toString('utf8')) as PendingRecord;
    if (typeof p.created !== 'number' || now - p.created > PENDING_MS || p.created > now + 60_000) return null;
    return p;
  } catch {
    return null;
  }
}

/**
 * Marks a state as used. Called only after the state in the callback URL matched the
 * cookie, so a cross-site page cannot burn someone's sign-in. False = used before
 * (a replayed callback).
 */
export const MAX_USED_STATES = 2000;
export function claimState(state: string, now = Date.now()): boolean {
  stmt('DELETE FROM used_states WHERE created < ?').run(now - PENDING_MS - 60_000);
  const n = Number((stmt('SELECT COUNT(*) AS n FROM used_states').get() as { n: number }).n);
  if (n >= MAX_USED_STATES) stmt('DELETE FROM used_states WHERE id IN (SELECT id FROM used_states ORDER BY created ASC LIMIT ?)').run(n - MAX_USED_STATES + 1);
  const r = stmt('INSERT OR IGNORE INTO used_states (id, created) VALUES (?, ?)').run(hashId(`state|${state}`), now);
  return Number(r.changes) === 1;
}

/** Test helper: close the connection (a new DB_PATH is picked up afterwards). */
export function closeSessionDb() {
  g.__pdbSessionDb?.db.close();
  delete g.__pdbSessionDb;
  tokens().clear();
}
