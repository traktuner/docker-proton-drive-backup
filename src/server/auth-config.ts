import crypto from 'node:crypto';
import fs from 'node:fs';
import { readAuthFile, authFileStat, type StoredAuth } from './web-auth-file';
import { installKey } from './web-session';

/**
 * The one resolved configuration of web access (who may open the web interface).
 *
 * Sources (docs/design/oidc-login.md):
 *  - env: as soon as ANY auth env var is set (AUTH_METHODS, WEB_PASSWORD, OIDC_*),
 *    everything comes from env and the Settings UI is read-only;
 *  - file: otherwise <data>/web-auth.json, written by Settings → Security;
 *  - none: no file → no protection (the #110 default).
 * Both sources go through the same parser, `parseAuthConfig`, and every problem
 * makes the whole config an error, which the request gate treats as "locked".
 * PUBLIC_URL and the WEB_SESSION_* tuning values are per-value overrides: set in env
 * they win over the file and are shown fixed in the UI, but they do not make the
 * section read-only.
 */

export type Method = 'password' | 'oidc';
export type Authz = 'idp' | 'claims';
export type Source = 'env' | 'file' | 'none';

export const ID_TOKEN_ALGS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA', 'Ed25519'] as const;

export interface OidcSettings {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** External origin, no trailing slash. */
  publicUrl: string;
  redirectUri: string;
  authz: Authz;
  allowedGroups: string[];
  allowedRoles: string[];
  /** Claim paths (segments). */
  groupsClaim: string[];
  rolesClaims: string[][];
  scopes: string;
  /** Pinned ID token alg, or null = the IdP's advertised (asymmetric) algs. */
  idTokenAlg: string | null;
  buttonLabel: string;
  autoRedirect: boolean;
  idpLogout: boolean;
}

export interface SessionLimits {
  password: { idleMs: number; maxMs: number };
  oidc: { idleMs: number; maxMs: number; recheckMs: number };
}

export type PasswordSource = { kind: 'env'; value: string } | { kind: 'file'; hash: string };

export interface AuthConfigOk {
  status: 'ok';
  source: Source;
  methods: Method[];
  password: PasswordSource | null;
  oidc: OidcSettings | null;
  sessions: SessionLimits;
  /** External origin from PUBLIC_URL (env) or the SSO settings; null = unknown. */
  publicUrl: string | null;
  /** Env keys that fix a value the UI would otherwise edit. */
  envFixed: string[];
  warnings: string[];
}
export interface AuthConfigError {
  status: 'error';
  source: Source;
  /** PUBLIC_URL when it parsed fine: a locked install still uses it for redirects, CSRF and cookies. */
  publicUrl: string | null;
  /** Names the setting and the problem, never a value. */
  errors: string[];
  damaged: boolean;
}
export type AuthConfig = AuthConfigOk | AuthConfigError;

/* ---------------- value parsing ---------------- */

export const DEFAULT_BUTTON_LABEL = 'Sign in with single sign-on';
export const DEFAULT_SCOPES = 'openid profile email';
export const SESSION_DEFAULTS = {
  WEB_SESSION_PASSWORD_IDLE: 24 * 3_600_000,
  WEB_SESSION_PASSWORD_MAX: 7 * 86_400_000,
  WEB_SESSION_SSO_IDLE: 3_600_000,
  WEB_SESSION_SSO_MAX: 12 * 3_600_000,
  WEB_SESSION_SSO_RECHECK: 5 * 60_000,
} as const;
export type SessionKey = keyof typeof SESSION_DEFAULTS;
export const SESSION_KEYS = Object.keys(SESSION_DEFAULTS) as SessionKey[];
const MIN_IDLE = 5 * 60_000;
export const IDP_ONLY_MAX_MS = 12 * 3_600_000;
const MAX_AGE = 30 * 86_400_000;
const RECHECK = { min: 60_000, max: 3_600_000 };

const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** "90s", "15m", "12h", "7d", or plain seconds. */
export function parseDuration(raw: string): number | null {
  const m = /^\s*(\d{1,7})\s*([smhd]?)\s*$/i.exec(raw);
  if (!m) return null;
  return Number(m[1]) * UNITS[(m[2] || 's').toLowerCase()];
}

export function formatDuration(ms: number): string {
  for (const [u, f] of [['d', 86_400_000], ['h', 3_600_000], ['m', 60_000]] as const) {
    if (ms % f === 0) return `${ms / f}${u}`;
  }
  return `${Math.round(ms / 1000)}s`;
}

function parseBool(raw: string): boolean | null {
  const v = raw.trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(v)) return true;
  if (['false', '0', 'no', 'off'].includes(v)) return false;
  return null;
}

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
}

/** An https URL (http only for loopback), without credentials, query or fragment. */
function parseSecureUrl(raw: string): { url: URL } | { error: string } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { error: 'is not a valid URL' };
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
    return { error: 'must use https:// (http:// is only allowed for localhost)' };
  }
  if (url.username || url.password) return { error: 'must not contain a user name or password' };
  if (url.search || url.hash) return { error: 'must not contain a query or fragment' };
  return { url };
}

const list = (raw: string | undefined) =>
  (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const CLAIM_SEGMENT = /^[A-Za-z0-9_\-:.]+$/;
function parseClaimPath(raw: string): string[] | null {
  const parts = raw.trim().split('.');
  return parts.length > 0 && parts.length <= 8 && parts.every((p) => p.length > 0 && p.length <= 100 && CLAIM_SEGMENT.test(p)) ? parts : null;
}

/**
 * Kubernetes service links (enableServiceLinks, on by default) inject
 * <SERVICE>_SERVICE_HOST, <SERVICE>_SERVICE_PORT[_<name>], <SERVICE>_PORT[_…] for
 * every Service in the namespace: a Service called "oidc" must not count as config.
 */
export const isServiceLinkKey = (key: string) => /_SERVICE_HOST$|_SERVICE_PORT(_[A-Z0-9_]+)?$|_PORT$|_PORT_[A-Z0-9_]+$/.test(key);

export const KNOWN_KEYS = new Set([
  'AUTH_METHODS',
  'WEB_PASSWORD',
  'OIDC_ISSUER',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'OIDC_CLIENT_SECRET_FILE',
  'OIDC_AUTHZ',
  'OIDC_ALLOWED_GROUPS',
  'OIDC_ALLOWED_ROLES',
  'OIDC_GROUPS_CLAIM',
  'OIDC_ROLES_CLAIM',
  'OIDC_SCOPES',
  'OIDC_ID_TOKEN_ALG',
  'OIDC_BUTTON_LABEL',
  'OIDC_AUTO_REDIRECT',
  'OIDC_IDP_LOGOUT',
  'WEB_SESSION_PASSWORD_IDLE',
  'WEB_SESSION_PASSWORD_MAX',
  'WEB_SESSION_SSO_IDLE',
  'WEB_SESSION_SSO_MAX',
  'WEB_SESSION_SSO_RECHECK',
]);
const inAuthNamespace = (k: string) => k.startsWith('AUTH_') || k.startsWith('OIDC_') || k.startsWith('WEB_SESSION_') || k === 'WEB_PASSWORD';

/** Keys that make the source `env` (and the UI read-only). */
export function isAuthEnvKey(key: string): boolean {
  if (isServiceLinkKey(key)) return false;
  return key === 'AUTH_METHODS' || key === 'WEB_PASSWORD' || key.startsWith('OIDC_') || (key.startsWith('AUTH_') && !KNOWN_KEYS.has(key));
}

export type Values = Record<string, string | undefined>;
const val = (v: Values, k: string) => {
  const s = v[k];
  return s === undefined || s.trim() === '' ? undefined : s;
};

/**
 * The pure parser. `values` uses the env names; a file is mapped to them first.
 * `filePassword` is the UI password hash when the source is the file.
 */
export function parseAuthConfig(
  values: Values,
  source: Source,
  opts: { filePassword?: string | null; fileMethods?: Method[]; readSecretFile?: (path: string) => string } = {},
): AuthConfig {
  const errors: string[] = [];
  const warnings: string[] = [];
  const fail = (key: string, msg: string) => errors.push(`${key} ${msg}`);

  // Typos must not silently mean "not set" (AUTH_METHOD=oidc would leave the app open).
  for (const k of Object.keys(values)) {
    if (inAuthNamespace(k) && !KNOWN_KEYS.has(k) && !isServiceLinkKey(k) && val(values, k) !== undefined) fail(k, 'is not a known setting (check the spelling)');
  }

  /* session limits (all sources) */
  const dur: Record<SessionKey, number> = { ...SESSION_DEFAULTS };
  for (const k of SESSION_KEYS) {
    const raw = val(values, k);
    if (raw === undefined) continue;
    const ms = parseDuration(raw);
    if (ms === null) fail(k, 'is not a duration (use for example 30m, 12h or 7d)');
    else dur[k] = ms;
  }
  for (const [idle, max] of [
    ['WEB_SESSION_PASSWORD_IDLE', 'WEB_SESSION_PASSWORD_MAX'],
    ['WEB_SESSION_SSO_IDLE', 'WEB_SESSION_SSO_MAX'],
  ] as const) {
    if (dur[idle] < MIN_IDLE) fail(idle, 'must be at least 5m');
    if (dur[max] > MAX_AGE) fail(max, 'must be at most 30d');
    if (dur[max] < MIN_IDLE) fail(max, 'must be at least 5m');
    if (dur[idle] > dur[max]) fail(idle, `must not be longer than ${max}`);
  }
  if (dur.WEB_SESSION_SSO_RECHECK < RECHECK.min || dur.WEB_SESSION_SSO_RECHECK > RECHECK.max) {
    fail('WEB_SESSION_SSO_RECHECK', 'must be between 1m and 1h');
  }
  const sessions: SessionLimits = {
    password: { idleMs: dur.WEB_SESSION_PASSWORD_IDLE, maxMs: dur.WEB_SESSION_PASSWORD_MAX },
    oidc: { idleMs: dur.WEB_SESSION_SSO_IDLE, maxMs: dur.WEB_SESSION_SSO_MAX, recheckMs: dur.WEB_SESSION_SSO_RECHECK },
  };

  /* PUBLIC_URL (all sources) */
  let publicUrl: string | null = null;
  const pubRaw = val(values, 'PUBLIC_URL');
  if (pubRaw !== undefined) {
    const p = parseSecureUrl(pubRaw);
    if ('error' in p) fail('PUBLIC_URL', p.error);
    else if (p.url.pathname !== '/') fail('PUBLIC_URL', 'must be an origin only, like https://backup.example.com (installs under a sub-path are not supported)');
    else publicUrl = p.url.origin;
  }

  /* methods */
  let methods: Method[] = [];
  const methodsRaw = val(values, 'AUTH_METHODS');
  const hasOidcKey = Object.keys(values).some((k) => k.startsWith('OIDC_') && !isServiceLinkKey(k) && val(values, k) !== undefined);
  const envPassword = val(values, 'WEB_PASSWORD') !== undefined ? values.WEB_PASSWORD! : undefined;
  if (methodsRaw !== undefined) {
    const parts = methodsRaw.split(',').map((s) => s.trim().toLowerCase());
    if (parts.some((p) => p !== 'password' && p !== 'oidc')) fail('AUTH_METHODS', 'must list the sign-in methods to use: password, oidc, or both separated by a comma');
    else methods = [...new Set(parts as Method[])].sort() as Method[];
  } else if (source === 'env') {
    if (hasOidcKey) fail('AUTH_METHODS', 'is missing: OIDC_* settings are set, so set AUTH_METHODS=oidc or AUTH_METHODS=password,oidc');
    if (envPassword !== undefined) methods = ['password'];
  } else if (opts.fileMethods) {
    methods = [...new Set(opts.fileMethods)].sort() as Method[]; // v2 file: explicit list
  } else if (opts.filePassword) {
    methods = ['password']; // a #110 (v1) file: the password alone
  }

  /* password */
  let password: PasswordSource | null = null;
  if (methods.includes('password')) {
    if (source === 'env') {
      if (envPassword === undefined) fail('WEB_PASSWORD', 'is missing: AUTH_METHODS includes "password"');
      else password = { kind: 'env', value: envPassword };
    } else if (!opts.filePassword) {
      fail('password', 'is not set, but the methods include the password');
    } else {
      password = { kind: 'file', hash: opts.filePassword };
    }
  } else if (source === 'env' && envPassword !== undefined && methods.includes('oidc')) {
    warnings.push('WEB_PASSWORD is ignored: AUTH_METHODS=oidc turns password sign-in off');
  }

  /* OIDC */
  let oidc: OidcSettings | null = null;
  if (methods.includes('oidc')) {
    const need = (k: string) => {
      const s = val(values, k);
      if (s === undefined) fail(k, 'is missing');
      return s?.trim();
    };
    const issuerRaw = need('OIDC_ISSUER');
    const clientId = need('OIDC_CLIENT_ID');
    let clientSecret: string | undefined;
    const secretRaw = val(values, 'OIDC_CLIENT_SECRET');
    const secretFile = val(values, 'OIDC_CLIENT_SECRET_FILE');
    if (secretRaw !== undefined && secretFile !== undefined) fail('OIDC_CLIENT_SECRET', 'and OIDC_CLIENT_SECRET_FILE are both set: use one');
    else if (secretRaw !== undefined) clientSecret = secretRaw;
    else if (secretFile !== undefined) {
      try {
        clientSecret = (opts.readSecretFile ?? ((p) => fs.readFileSync(p, 'utf8')))(secretFile.trim()).replace(/\r?\n$/, '');
        if (!clientSecret) fail('OIDC_CLIENT_SECRET_FILE', 'points to an empty file');
      } catch {
        fail('OIDC_CLIENT_SECRET_FILE', 'cannot be read');
      }
    } else fail('OIDC_CLIENT_SECRET', 'is missing (or set OIDC_CLIENT_SECRET_FILE)');

    let issuer: string | undefined;
    if (issuerRaw !== undefined) {
      const p = parseSecureUrl(issuerRaw);
      if ('error' in p) fail('OIDC_ISSUER', p.error);
      else issuer = issuerRaw; // kept as written: discovery compares it exactly
    }
    if (pubRaw === undefined) fail('PUBLIC_URL', 'is missing (needed for single sign-on)');

    const authzRaw = val(values, 'OIDC_AUTHZ')?.trim().toLowerCase();
    let authz: Authz | undefined;
    if (authzRaw === undefined) fail('OIDC_AUTHZ', 'is missing: set "idp" (Keycloak decides) or "claims" (the app checks groups or roles)');
    else if (authzRaw !== 'idp' && authzRaw !== 'claims') fail('OIDC_AUTHZ', 'must be "idp" or "claims"');
    else authz = authzRaw;

    const allowedGroups = list(values.OIDC_ALLOWED_GROUPS);
    const allowedRoles = list(values.OIDC_ALLOWED_ROLES);
    for (const [k, l] of [['OIDC_ALLOWED_GROUPS', allowedGroups], ['OIDC_ALLOWED_ROLES', allowedRoles]] as const) {
      if (l.some((x) => x.length > 200)) fail(k, 'has an entry longer than 200 characters');
    }
    if (authz === 'claims' && allowedGroups.length === 0 && allowedRoles.length === 0) {
      fail('OIDC_ALLOWED_GROUPS', 'or OIDC_ALLOWED_ROLES must be set when OIDC_AUTHZ=claims');
    }

    let groupsClaim: string[] = ['groups'];
    const gc = val(values, 'OIDC_GROUPS_CLAIM');
    if (gc !== undefined) {
      const p = parseClaimPath(gc);
      if (!p) fail('OIDC_GROUPS_CLAIM', 'is not a claim path like "groups" or "realm_access.roles"');
      else groupsClaim = p;
    }
    let rolesClaims: string[][] = clientId ? [['realm_access', 'roles'], ['resource_access', clientId, 'roles']] : [];
    const rc = val(values, 'OIDC_ROLES_CLAIM');
    if (rc !== undefined) {
      const paths = list(rc).map(parseClaimPath);
      if (paths.length === 0 || paths.some((p) => !p)) fail('OIDC_ROLES_CLAIM', 'is not a comma-separated list of claim paths');
      else rolesClaims = paths as string[][];
    }

    const scopes = (val(values, 'OIDC_SCOPES') ?? DEFAULT_SCOPES).trim().split(/\s+/);
    if (!scopes.includes('openid')) fail('OIDC_SCOPES', 'must include "openid"');
    // Offline tokens survive a sign-out at the IdP: the periodic check would keep passing.
    if (scopes.includes('offline_access')) fail('OIDC_SCOPES', 'must not include "offline_access"');
    if (scopes.some((s) => !/^[\x21\x23-\x5B\x5D-\x7E]+$/.test(s))) fail('OIDC_SCOPES', 'contains an invalid character');

    const algRaw = val(values, 'OIDC_ID_TOKEN_ALG')?.trim() ?? null;
    if (algRaw !== null && !(ID_TOKEN_ALGS as readonly string[]).includes(algRaw)) {
      fail('OIDC_ID_TOKEN_ALG', `must be one of ${ID_TOKEN_ALGS.join(', ')} (HS* and "none" are not accepted)`);
    }
    const alg = algRaw;

    const label = (val(values, 'OIDC_BUTTON_LABEL') ?? DEFAULT_BUTTON_LABEL).trim();
    if (label.length > 60 || /[\u0000-\u001f\u007f]/.test(label)) fail('OIDC_BUTTON_LABEL', 'must be at most 60 characters without control characters');

    const bool = (k: string, dflt: boolean) => {
      const s = val(values, k);
      if (s === undefined) return dflt;
      const b = parseBool(s);
      if (b === null) fail(k, 'must be true or false');
      return b ?? dflt;
    };
    const autoRedirect = bool('OIDC_AUTO_REDIRECT', false);
    const idpLogout = bool('OIDC_IDP_LOGOUT', true);
    if (autoRedirect && methods.includes('password')) {
      fail('OIDC_AUTO_REDIRECT', 'only works with single sign-on alone: it would hide the password sign-in');
    }
    // Without allow-lists the app cannot see a removed group membership: the refresh
    // grant does not run the Keycloak flow again. Keep such sessions short.
    if (authz === 'idp' && allowedGroups.length === 0 && allowedRoles.length === 0) {
      if (sessions.oidc.maxMs > IDP_ONLY_MAX_MS) fail('WEB_SESSION_SSO_MAX', 'must be at most 12h when OIDC_AUTHZ=idp without OIDC_ALLOWED_GROUPS/OIDC_ALLOWED_ROLES');
      warnings.push(
        'OIDC_AUTHZ=idp without OIDC_ALLOWED_GROUPS/ROLES: removing a user from the Keycloak group does not end a session that is already open (it ends when Keycloak refuses a refresh or after WEB_SESSION_SSO_MAX). Setting OIDC_ALLOWED_GROUPS as well closes that gap.',
      );
    }

    if (errors.length === 0 && issuer && clientId && clientSecret && authz && publicUrl) {
      oidc = {
        issuer,
        clientId,
        clientSecret,
        publicUrl,
        redirectUri: `${publicUrl}/api/auth/oidc/callback`,
        authz,
        allowedGroups,
        allowedRoles,
        groupsClaim,
        rolesClaims,
        scopes: scopes.join(' '),
        idTokenAlg: alg,
        buttonLabel: label || DEFAULT_BUTTON_LABEL,
        autoRedirect,
        idpLogout,
      };
    }
  }

  if (errors.length) return { status: 'error', source, errors, damaged: false, publicUrl };
  return { status: 'ok', source, methods, password, oidc, sessions, publicUrl, envFixed: [], warnings };
}

/* ---------------- resolution (env or file), cached ---------------- */

const ENV_FIXABLE = ['PUBLIC_URL', ...SESSION_KEYS];

/** Maps the file's fields to the parser's keys; env overrides the fixable ones. */
export function fileValues(stored: StoredAuth, env: Values): Values {
  // A stored SSO block counts only while SSO is a method: a dormant block (kept for
  // re-enabling later) must not change anything, PUBLIC_URL included.
  const ssoOn = stored.v !== 2 || !stored.methods ? false : stored.methods.includes('oidc');
  const o = ssoOn ? stored.oidc : null;
  const v: Values = {};
  if (o) {
    v.OIDC_ISSUER = o.issuer;
    v.OIDC_CLIENT_ID = o.clientId;
    v.OIDC_CLIENT_SECRET = o.clientSecret;
    v.OIDC_AUTHZ = o.authz;
    v.OIDC_ALLOWED_GROUPS = o.allowedGroups?.join(',');
    v.OIDC_ALLOWED_ROLES = o.allowedRoles?.join(',');
    v.OIDC_GROUPS_CLAIM = o.groupsClaim;
    v.OIDC_ROLES_CLAIM = o.rolesClaim;
    v.OIDC_SCOPES = o.scopes;
    v.OIDC_BUTTON_LABEL = o.buttonLabel;
    v.OIDC_AUTO_REDIRECT = o.autoRedirect === undefined ? undefined : String(o.autoRedirect);
    v.OIDC_IDP_LOGOUT = o.idpLogout === undefined ? undefined : String(o.idpLogout);
    v.PUBLIC_URL = o.publicUrl;
  }
  for (const k of SESSION_KEYS) if (stored.sessions?.[k]) v[k] = stored.sessions[k];
  for (const k of ENV_FIXABLE) if (val(env, k) !== undefined) v[k] = env[k];
  // Unknown WEB_SESSION_* names in env (typos) still reach the parser's check.
  for (const k of Object.keys(env)) if (k.startsWith('WEB_SESSION_') && !KNOWN_KEYS.has(k) && !isServiceLinkKey(k)) v[k] = env[k];
  return v;
}

/** Whether env decides (any auth env var set). */
export function envManaged(env: Values = process.env): boolean {
  return Object.keys(env).some((k) => isAuthEnvKey(k) && val(env, k) !== undefined);
}

function resolve(env: Values): AuthConfig {
  const fixed = ENV_FIXABLE.filter((k) => val(env, k) !== undefined);
  if (envManaged(env)) {
    const c = parseAuthConfig(env, 'env');
    return c.status === 'ok' ? { ...c, envFixed: fixed } : c;
  }
  const stored = readAuthFile();
  if (stored === 'damaged') {
    const pub = parseAuthConfig(env, 'none');
    return { status: 'error', source: 'file', errors: ['web-auth.json is damaged: delete it to reset web access'], damaged: true, publicUrl: pub.publicUrl };
  }
  if (!stored) {
    const c = parseAuthConfig(env, 'none');
    return c.status === 'ok' ? { ...c, envFixed: fixed } : c;
  }
  const c = parseAuthConfig(fileValues(stored, env), 'file', { filePassword: stored.hash, fileMethods: stored.v === 2 ? stored.methods : undefined });
  return c.status === 'ok' ? { ...c, envFixed: fixed } : c;
}

interface Cache {
  key: string;
  value: AuthConfig;
}
const g = globalThis as unknown as { __pdbAuthConfig?: Cache; __pdbAuthLogged?: string };

function cacheKey(env: Values): string {
  const keys = Object.keys(env)
    .filter((k) => isAuthEnvKey(k) || ENV_FIXABLE.includes(k))
    .sort();
  const h = crypto.createHash('sha256');
  for (const k of keys) h.update(`${k}=${env[k]}\u0000`);
  const st = authFileStat();
  // A stat error re-evaluates on every call (it may be transient), and locks meanwhile.
  h.update(st === 'error' ? `staterror:${Date.now()}` : st ? `${st.ino}:${st.mtimeMs}:${st.size}` : 'nofile');
  const secretFile = val(env, 'OIDC_CLIENT_SECRET_FILE');
  if (secretFile) {
    try {
      const s = fs.statSync(secretFile.trim());
      h.update(`|${s.ino}:${s.mtimeMs}:${s.size}`);
    } catch {
      h.update('|nosecret');
    }
  }
  return h.digest('base64url');
}

/** The current config. Re-parsed only when env, the file or the secret file change. */
export function authConfig(env: Values = process.env): AuthConfig {
  const key = cacheKey(env);
  if (g.__pdbAuthConfig?.key === key) return g.__pdbAuthConfig.value;
  const value = resolve(env);
  g.__pdbAuthConfig = { key, value };
  const summary = value.status === 'error' ? `error:${value.errors.join('|')}` : `ok:${value.source}:${value.methods.join(',')}:${value.warnings.join('|')}`;
  if (g.__pdbAuthLogged !== summary) {
    g.__pdbAuthLogged = summary;
    if (value.status === 'error') {
      for (const e of value.errors) console.error(`[web-auth] configuration error: ${e}. The web interface stays locked until this is fixed.`);
    } else {
      for (const w of value.warnings) console.warn(`[web-auth] ${w}`);
      if (value.methods.length === 0) {
        console.warn('[web-auth] WARNING: web access is not protected. Anyone who can reach the web interface can use it. Set a password or single sign-on in Settings → Security, or with AUTH_METHODS/WEB_PASSWORD/OIDC_*.');
      }
    }
    const links = Object.keys(env).filter((k) => inAuthNamespace(k) && isServiceLinkKey(k));
    if (links.length) console.debug(`[web-auth] ignored (Kubernetes service links): ${links.join(', ')}`);
  }
  return value;
}

/** Forget the cached config (after the file was written). */
export function resetAuthConfigCache() {
  delete g.__pdbAuthConfig;
}

/**
 * A fingerprint of the credential behind a session. A session is only valid while
 * its fingerprint equals the current one, so changing the password, the IdP or the
 * authorization settings ends every session created under the old ones.
 */
export function credentialFingerprint(c: AuthConfigOk, method: Method): string | null {
  const h = crypto.createHash('sha256').update(`pdb-cred-v1|${method}|${c.methods.join(',')}|`);
  if (method === 'password') {
    if (!c.methods.includes('password') || !c.password) return null;
    h.update(c.password.kind === 'env' ? `env|${envPasswordDigest(c.password.value)}` : `file|${c.password.hash}`);
  } else {
    const o = c.oidc;
    if (!c.methods.includes('oidc') || !o) return null;
    h.update(
      JSON.stringify([o.issuer, o.clientId, o.authz, o.allowedGroups, o.allowedRoles, o.groupsClaim, o.rolesClaims, o.idTokenAlg, o.publicUrl]),
    );
  }
  return h.digest('base64url');
}

// The env password's fingerprint is stored with each session, so it must not be a
// fast hash a reader of /data could brute-force: scrypt with a per-install salt from
// the session DB, computed once per password value and kept in memory.
const gd = globalThis as unknown as { __pdbEnvPwDigest?: { key: string; digest: string } };
function envPasswordDigest(value: string): string {
  const key = crypto.createHash('sha256').update(value).digest('base64url');
  if (gd.__pdbEnvPwDigest?.key === key) return gd.__pdbEnvPwDigest.digest;
  const digest = crypto.scryptSync(value.normalize('NFC'), installKey('cred-salt'), 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString('base64url');
  gd.__pdbEnvPwDigest = { key, digest };
  return digest;
}
