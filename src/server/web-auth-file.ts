import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Authz, Method, SessionKey } from './auth-config';

/**
 * <data>/web-auth.json: web access as set in Settings → Security (only used when no
 * auth env var is set). Mode 0600, written by atomic rename. Version 1 (#110) held
 * only `secret` + `hash`; version 2 adds the methods, the SSO settings, optional
 * session limits and a staged (not yet active) change. A v1 file reads as
 * "password only" when it has a hash. Unreadable → 'damaged' → everything locked
 * until the owner deletes the file (the documented reset).
 *
 * Next may load this module more than once per process: all state is in the file,
 * re-read when its inode, mtime or size change.
 */

export const dataDir = () => path.dirname(process.env.DB_PATH || '/data/backup.db');
export const authFile = () => path.join(dataDir(), 'web-auth.json');

export interface FileOidc {
  issuer: string;
  clientId: string;
  clientSecret: string;
  publicUrl: string;
  authz: Authz;
  allowedGroups?: string[];
  allowedRoles?: string[];
  groupsClaim?: string;
  rolesClaim?: string;
  scopes?: string;
  buttonLabel?: string;
  autoRedirect?: boolean;
  idpLogout?: boolean;
}

export interface StagedChange {
  id: string;
  /** Epoch ms. */
  expires: number;
  /** sha256 of the staging browser's session ID, or null in an open install. */
  by: string | null;
  /** The complete next state; written as is on commit. */
  methods: Method[];
  oidc: FileOidc | null;
  hash: string | null;
  sessions: Partial<Record<SessionKey, string>> | null;
  /** The SSO config the test sign-in runs through: the staged one or the active one. */
  via: 'staged' | 'active';
}

export interface StoredAuth {
  v: 1 | 2;
  /** v1 only (#110). v2 files have none, so a #110 build reads them as damaged and stays locked. */
  secret?: string;
  /** `scrypt$N$r$p$salt$hash` (base64url), or null. */
  hash: string | null;
  /** Absent in v1 files. */
  methods?: Method[];
  oidc?: FileOidc | null;
  sessions?: Partial<Record<SessionKey, string>> | null;
  staged?: StagedChange | null;
}

export type Stored = StoredAuth | 'damaged' | null;

const g = globalThis as unknown as { __pdbAuthFile?: { ino: number; mtimeMs: number; size: number; value: Stored } | null };

/**
 * null only when the file does not exist. Any other error (permissions, I/O) is
 * 'error': the file may hold a password, so it must lock, never mean "open".
 */
export function authFileStat(): fs.Stats | null | 'error' {
  try {
    return fs.statSync(authFile());
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    return 'error';
  }
}

const isStrList = (x: unknown) => Array.isArray(x) && x.every((s) => typeof s === 'string');
const optStr = (x: unknown) => x === undefined || typeof x === 'string';
const optBool = (x: unknown) => x === undefined || typeof x === 'boolean';

function validOidc(o: unknown): o is FileOidc {
  if (!o || typeof o !== 'object') return false;
  const r = o as Record<string, unknown>;
  return (
    typeof r.issuer === 'string' &&
    typeof r.clientId === 'string' &&
    typeof r.clientSecret === 'string' &&
    typeof r.publicUrl === 'string' &&
    (r.authz === 'idp' || r.authz === 'claims') &&
    (r.allowedGroups === undefined || isStrList(r.allowedGroups)) &&
    (r.allowedRoles === undefined || isStrList(r.allowedRoles)) &&
    optStr(r.groupsClaim) &&
    optStr(r.rolesClaim) &&
    optStr(r.scopes) &&
    optStr(r.buttonLabel) &&
    optBool(r.autoRedirect) &&
    optBool(r.idpLogout)
  );
}
const validMethods = (m: unknown) => Array.isArray(m) && m.every((x) => x === 'password' || x === 'oidc');

/** Strict shape check: anything unexpected counts as damaged (fail closed). */
export function parseStored(raw: unknown): StoredAuth | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!(r.hash === null || typeof r.hash === 'string')) return null;
  if (r.v === undefined || r.v === 1) {
    // #110 format: the password alone (methods derived from `hash`).
    if (typeof r.secret !== 'string' || r.secret.length < 32) return null;
    return { v: 1, secret: r.secret, hash: r.hash };
  }
  if (r.v !== 2) return null;
  // v2 always names its methods: a missing list is damage, never "open".
  if (!validMethods(r.methods)) return null;
  if (r.oidc !== undefined && r.oidc !== null && !validOidc(r.oidc)) return null;
  if (r.sessions !== undefined && r.sessions !== null) {
    if (typeof r.sessions !== 'object' || !Object.values(r.sessions).every((x) => typeof x === 'string')) return null;
  }
  let staged: StagedChange | null = null;
  if (r.staged !== undefined && r.staged !== null) {
    const s = r.staged as Record<string, unknown>;
    if (
      typeof s.id !== 'string' ||
      typeof s.expires !== 'number' ||
      !(s.by === null || typeof s.by === 'string') ||
      !validMethods(s.methods) ||
      !(s.oidc === null || validOidc(s.oidc)) ||
      !(s.hash === null || typeof s.hash === 'string') ||
      !(s.sessions === null || (typeof s.sessions === 'object' && Object.values(s.sessions as object).every((x) => typeof x === 'string'))) ||
      !(s.via === 'staged' || s.via === 'active')
    ) {
      // Only a proposal that is not active: drop it instead of locking everything.
      console.warn('[web-auth] ignoring an unreadable staged change in web-auth.json');
    } else {
      staged = s as unknown as StagedChange;
    }
  }
  return {
    v: 2,
    hash: r.hash,
    methods: r.methods as Method[],
    oidc: (r.oidc as FileOidc | null | undefined) ?? null,
    sessions: (r.sessions as StoredAuth['sessions']) ?? null,
    staged,
  };
}

/** null = no file; 'damaged' = unreadable or unexpected content. */
export function readAuthFile(): Stored {
  const st = authFileStat();
  if (!st) {
    g.__pdbAuthFile = null;
    return null;
  }
  if (st === 'error') {
    g.__pdbAuthFile = null;
    console.error(`[web-auth] ${authFile()} cannot be read (permissions?): the web interface stays locked until it can`);
    return 'damaged';
  }
  const c = g.__pdbAuthFile;
  if (c && c.ino === st.ino && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.value;
  let value: Stored = 'damaged';
  try {
    value = parseStored(JSON.parse(fs.readFileSync(authFile(), 'utf8'))) ?? 'damaged';
  } catch {
    /* damaged */
  }
  if (value === 'damaged') console.error(`[web-auth] ${authFile()} is damaged: the web interface stays locked until the file is deleted`);
  g.__pdbAuthFile = { ino: st.ino, mtimeMs: st.mtimeMs, size: st.size, value };
  return value;
}

export function writeAuthFile(next: StoredAuth) {
  const file = authFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  g.__pdbAuthFile = null;
}

/** The current file as v2 (a v1 file is converted), or a fresh empty one. */
export function loadOrNew(): StoredAuth & { v: 2; methods: Method[] } {
  const s = readAuthFile();
  if (s === 'damaged') throw new Error('web-auth.json is damaged');
  if (!s) return { v: 2, hash: null, methods: [] };
  const { secret: _old, ...rest } = s;
  return { ...rest, v: 2, methods: s.methods ?? (s.hash ? ['password'] : []) };
}
