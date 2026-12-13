import crypto from 'node:crypto';
import {
  authConfig,
  credentialFingerprint,
  envManaged,
  fileValues,
  formatDuration,
  parseAuthConfig,
  resetAuthConfigCache,
  SESSION_KEYS,
  type AuthConfig,
  type AuthConfigOk,
  type Method,
  type OidcSettings,
  type SessionKey,
} from './auth-config';
import { loadOrNew, readAuthFile, writeAuthFile, type FileOidc, type StagedChange, type StoredAuth } from './web-auth-file';
import { MIN_PASSWORD_LENGTH, WebAuthError, checkPassword, hashPassword, loginRetryAfterMs, recordLoginResult, validateNewPassword } from './web-auth';
import { allRefreshTokens, createSession, deleteAllSessions, deleteSessionById, deleteStaleSessions, refreshTokenOf, type SessionRecord } from './web-session';
import { revoke, type Identity } from './oidc';

/**
 * Best effort: revoke the refresh tokens of sessions that a change just ended (at the
 * IdP they belonged to). Runs in the background and never throws.
 */
function revokeDropped(before: Map<string, string>, oidc: OidcSettings | null, keepId: string | null = null) {
  if (!oidc) return;
  // The committing browser's own old token belongs to the same Keycloak session as its
  // new one; revoking it can end that client session. It is simply forgotten.
  if (keepId) before.delete(keepId);
  // By value: a session that only moved to a new ID keeps its token, which stays live.
  const live = new Set(allRefreshTokens().values());
  for (const token of before.values()) if (!live.has(token)) void revoke(oidc, token);
}

/**
 * Settings → Security → Web access: status and changes made in the UI.
 * docs/design/oidc-login.md, "UI configuration".
 *
 * Writes are only possible while no auth env var is set (403 otherwise). A change
 * that could lock everybody out is staged and only committed by a successful test
 * sign-in through the config it needs (src/app/api/auth/oidc/callback).
 */

export const STAGED_MS = 15 * 60_000;
/** A security change needs an interactive sign-in at most this old (or the current password). */
export const STEP_UP_MS = 5 * 60_000;

/* ---------------- status ---------------- */

export interface PublicStatus {
  configError: boolean;
  damaged: boolean;
  methods: Method[];
  /** The password method is on (sign-in form shown). */
  password: boolean;
  sso: { label: string; autoRedirect: boolean } | null;
  signedIn: boolean;
  user: string | null;
  method: Method | null;
  managedByEnv: boolean;
  minLength: number;
}

/** What the sign-in page and the header may know (no settings details). */
export function publicStatus(config: AuthConfig, session: SessionRecord | null): PublicStatus {
  const ok = config.status === 'ok';
  return {
    configError: !ok,
    damaged: !ok && config.damaged,
    methods: ok ? config.methods : [],
    password: ok && config.methods.includes('password'),
    sso: ok && config.oidc ? { label: config.oidc.buttonLabel, autoRedirect: config.oidc.autoRedirect } : null,
    signedIn: !!session,
    user: session?.method === 'oidc' ? session.name : null,
    method: session?.method ?? null,
    managedByEnv: config.source === 'env',
    minLength: MIN_PASSWORD_LENGTH,
  };
}

export type FormOidc = Omit<FileOidc, 'clientSecret'> & { clientSecretSet: boolean };

/** Settings view (behind the gate). Never contains the client secret. */
export function accessStatus(config: AuthConfig, caller: SessionRecord | null) {
  const stored = readAuthFile();
  const file = stored && stored !== 'damaged' ? stored : null;
  const o = config.status === 'ok' ? config.oidc : null;
  const staged = file?.staged && file.staged.expires > Date.now() && (file.staged.by === null || file.staged.by === caller?.id) ? file.staged : null;
  // While a change waits for its test sign-in, the form shows what was saved.
  const formOidc = staged ? staged.oidc : (file?.oidc ?? null);
  const form: FormOidc | null = formOidc ? { ...stripSecret(formOidc), clientSecretSet: !!formOidc.clientSecret } : null;
  return {
    source: config.source,
    managedByEnv: config.source === 'env',
    envFixed: config.status === 'ok' ? config.envFixed : [],
    envPublicUrl: process.env.PUBLIC_URL?.trim() || null,
    status: config.status,
    errors: config.status === 'error' ? config.errors : [],
    methods: config.status === 'ok' ? config.methods : [],
    password: config.status === 'ok' && config.password ? { source: config.password.kind } : null,
    oidc: o ? activeOidcView(o) : null,
    sessions:
      config.status === 'ok'
        ? {
            password: { idle: formatDuration(config.sessions.password.idleMs), max: formatDuration(config.sessions.password.maxMs) },
            sso: { idle: formatDuration(config.sessions.oidc.idleMs), max: formatDuration(config.sessions.oidc.maxMs), recheck: formatDuration(config.sessions.oidc.recheckMs) },
          }
        : null,
    // UI-editable values (file source only).
    form:
      config.source === 'env'
        ? null
        : { methods: staged ? staged.methods : file ? effectiveMethods(file) : [], oidc: form, sessions: (staged ? staged.sessions : file?.sessions) ?? {} },
    staged: staged ? { id: staged.id, via: staged.via, expires: staged.expires, methods: staged.methods } : null,
    caller: caller ? { method: caller.method, user: caller.name, stepUpUntil: caller.authAt + STEP_UP_MS } : null,
    warnings: config.status === 'ok' ? config.warnings : [],
    minLength: MIN_PASSWORD_LENGTH,
  };
}

function activeOidcView(o: OidcSettings) {
  return {
    issuer: o.issuer,
    issuerHost: new URL(o.issuer).host,
    clientId: o.clientId,
    redirectUri: o.redirectUri,
    publicUrl: o.publicUrl,
    authz: o.authz,
    allowedGroups: o.allowedGroups,
    allowedRoles: o.allowedRoles,
    groupsClaim: o.groupsClaim.join('.'),
    rolesClaims: o.rolesClaims.map((p) => p.join('.')),
    scopes: o.scopes,
    buttonLabel: o.buttonLabel,
    autoRedirect: o.autoRedirect,
    idpLogout: o.idpLogout,
  };
}

const stripSecret = ({ clientSecret: _s, ...rest }: FileOidc) => rest;

export function effectiveMethods(s: StoredAuth): Method[] {
  return s.v === 2 && s.methods ? s.methods : s.hash ? ['password'] : [];
}

/* ---------------- guards ---------------- */

export function assertUiWritable() {
  if (envManaged()) throw new WebAuthError('Web access is set in the container configuration and cannot be changed here.', 403);
  if (readAuthFile() === 'damaged') throw new WebAuthError('web-auth.json is damaged. Delete it to reset web access (see the README).', 409);
}

/** "Test connection" makes the server fetch a URL: only for a freshly authenticated admin. */
export function assertMayTestConnection(caller: SessionRecord | null, currentPassword: unknown, client: string) {
  assertUiWritable();
  requireStepUp(activeOk(), caller, currentPassword, client);
}

function activeOk(): AuthConfigOk {
  const active = authConfig();
  if (active.status !== 'ok') throw new WebAuthError('The current web access settings are not valid. Delete web-auth.json to reset them.', 409);
  return active;
}

/** Checks a "current password" field, throttled like the sign-in form. */
function proveCurrentPassword(config: AuthConfig, current: unknown, client: string, caller: SessionRecord | null = null) {
  // Signed-in users are throttled per session, apart from the public sign-in form.
  const bucket = caller ? `session:${caller.id}` : client;
  const wait = loginRetryAfterMs(bucket);
  if (wait > 0) throw new WebAuthError(`Too many attempts. Try again in ${Math.ceil(wait / 1000)} s.`, 429);
  const ok = checkPassword(config, current);
  recordLoginResult(bucket, ok);
  if (!ok) throw new WebAuthError('The current password is not correct.', 403);
}

/**
 * Step-up before a security change while web access is protected: the current
 * password, or an interactive sign-in at most STEP_UP_MS old (password typed at
 * sign-in, or an SSO re-authentication with prompt=login). A stolen session cookie
 * alone cannot change who gets in.
 */
function requireStepUp(active: AuthConfigOk, caller: SessionRecord | null, currentPassword: unknown, client: string, now = Date.now()) {
  if (active.methods.length === 0) return;
  if (typeof currentPassword === 'string' && currentPassword !== '' && active.methods.includes('password')) {
    proveCurrentPassword(active, currentPassword, client, caller);
    return;
  }
  if (caller && now - caller.authAt < STEP_UP_MS) return;
  throw new WebAuthError(
    active.methods.includes('password') ? 'Enter the current password to confirm this change.' : 'Confirm it is you: sign in again with single sign-on.',
    401,
    'step_up',
  );
}

/* ---------------- commit helpers ---------------- */

/**
 * After the config changed: end every session whose credential is not current any
 * more, except the caller's, which gets a new session under the new credential when
 * its method is still on. Returns the caller's new cookie value, if any.
 */
function afterCommit(caller: SessionRecord | null, before = allRefreshTokens(), oldOidc: OidcSettings | null = null): { token: string | null; config: AuthConfig } {
  try {
    return afterCommitInner(caller);
  } finally {
    revokeDropped(before, oldOidc);
  }
}
function afterCommitInner(caller: SessionRecord | null): { token: string | null; config: AuthConfig } {
  resetAuthConfigCache();
  const config = authConfig();
  if (config.status !== 'ok') {
    deleteAllSessions();
    return { token: null, config };
  }
  const fp = { password: credentialFingerprint(config, 'password'), oidc: credentialFingerprint(config, 'oidc') };
  deleteStaleSessions(fp, caller?.id ?? null);
  if (!caller) return { token: null, config };
  const newCred = fp[caller.method];
  if (newCred === caller.cred) return { token: null, config };
  const refreshToken = refreshTokenOf(caller.id);
  deleteSessionById(caller.id);
  if (!newCred) return { token: null, config };
  const token = createSession({
    method: caller.method,
    cred: newCred,
    authAt: caller.authAt,
    sub: caller.sub,
    name: caller.name,
    refreshToken,
    recheckAt: caller.recheckAt,
    maxAgeMs: config.sessions[caller.method].maxMs,
  });
  return { token, config };
}

function passwordSessionFor(config: AuthConfig, replaces: SessionRecord | null): string | null {
  if (config.status !== 'ok') return null;
  const cred = credentialFingerprint(config, 'password');
  if (!cred) return null;
  if (replaces) deleteSessionById(replaces.id);
  return createSession({ method: 'password', cred, maxAgeMs: config.sessions.password.maxMs });
}

/** Problems of a candidate file, phrased for the form (never a value). */
function validate(candidate: StoredAuth): AuthConfigOk {
  const c = parseAuthConfig(fileValues(candidate, process.env), 'file', { filePassword: candidate.hash, fileMethods: candidate.methods ?? [] });
  if (c.status === 'error') throw new WebAuthError(c.errors.map(uiMessage).join(' '), 400);
  return c;
}

const UI_NAMES: Record<string, string> = {
  OIDC_ISSUER: 'Issuer URL',
  OIDC_CLIENT_ID: 'Client ID',
  OIDC_CLIENT_SECRET: 'Client secret',
  OIDC_AUTHZ: 'Access check',
  OIDC_ALLOWED_GROUPS: 'Allowed groups',
  OIDC_ALLOWED_ROLES: 'allowed roles',
  OIDC_GROUPS_CLAIM: 'Groups claim',
  OIDC_ROLES_CLAIM: 'Roles claim',
  OIDC_SCOPES: 'Scopes',
  OIDC_BUTTON_LABEL: 'Button label',
  OIDC_AUTO_REDIRECT: 'Automatic redirect',
  OIDC_IDP_LOGOUT: 'Sign out at the identity provider',
  PUBLIC_URL: 'Public URL',
  AUTH_METHODS: 'Sign-in methods',
  WEB_SESSION_PASSWORD_IDLE: 'Password idle timeout',
  WEB_SESSION_PASSWORD_MAX: 'Password session length',
  WEB_SESSION_SSO_IDLE: 'SSO idle timeout',
  WEB_SESSION_SSO_MAX: 'SSO session length',
  WEB_SESSION_SSO_RECHECK: 'SSO re-check interval',
};
function uiMessage(e: string): string {
  const [key] = e.split(' ');
  if (key === 'password') return 'Set a password first.';
  let msg = e;
  for (const [k, n] of Object.entries(UI_NAMES).sort((a, b) => b[0].length - a[0].length)) msg = msg.replaceAll(k, n);
  msg = msg.replace(/OIDC_AUTHZ=idp/g, '"Keycloak decides"').replace(/OIDC_AUTHZ=claims/g, '"the app checks groups or roles"').replace(/\/OIDC_ALLOWED_ROLES/g, ' or roles');
  return /[.!?)]$/.test(msg) ? msg : `${msg}.`;
}

/** What a commit must still find in the file (the change and the state it was checked against). */
const stagedHash = (s: StagedChange) => crypto.createHash('sha256').update(JSON.stringify(s)).digest('base64url');
const baseHash = (s: StoredAuth) =>
  crypto.createHash('sha256').update(JSON.stringify([effectiveMethods(s), s.oidc ?? null, s.hash, s.sessions ?? null])).digest('base64url');

/* ---------------- changes from the form ---------------- */

export interface ConfigBody {
  methods?: unknown;
  oidc?: unknown;
  sessions?: unknown;
  currentPassword?: unknown;
}

const str = (x: unknown, max = 2048) => (typeof x === 'string' ? x.trim().slice(0, max) : undefined);
const strList = (x: unknown) =>
  (Array.isArray(x) ? x : typeof x === 'string' ? x.split(',') : [])
    .filter((s): s is string => typeof s === 'string')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 50);

function parseMethods(x: unknown): Method[] {
  if (!Array.isArray(x) || !x.every((m) => m === 'password' || m === 'oidc')) throw new WebAuthError('Choose the sign-in methods.', 400);
  return [...new Set(x as Method[])].sort() as Method[];
}

function parseOidcDraft(x: unknown, previous: FileOidc | null | undefined): FileOidc {
  if (!x || typeof x !== 'object') throw new WebAuthError('The single sign-on settings are missing.', 400);
  const r = x as Record<string, unknown>;
  const issuer = str(r.issuer) ?? '';
  const clientId = str(r.clientId, 255) ?? '';
  const typed = typeof r.clientSecret === 'string' ? r.clientSecret : '';
  if (typed.length > 4096) throw new WebAuthError('The client secret is too long.', 400);
  // Write-only secret: an empty field keeps the stored one, but only for the same IdP and client.
  const sameClient = !!previous && previous.issuer === issuer && previous.clientId === clientId;
  const clientSecret = typed !== '' ? typed : sameClient ? previous!.clientSecret : '';
  const authz = r.authz === 'idp' || r.authz === 'claims' ? r.authz : undefined;
  if (!authz) throw new WebAuthError('Choose who decides about access.', 400);
  const o: FileOidc = {
    issuer,
    clientId,
    clientSecret,
    publicUrl: str(r.publicUrl) ?? '',
    authz,
    allowedGroups: strList(r.allowedGroups),
    allowedRoles: strList(r.allowedRoles),
  };
  const opt = (k: 'groupsClaim' | 'rolesClaim' | 'scopes' | 'buttonLabel') => {
    const v = str(r[k], 500);
    if (v) o[k] = v;
  };
  opt('groupsClaim');
  opt('rolesClaim');
  opt('scopes');
  opt('buttonLabel');
  if (typeof r.autoRedirect === 'boolean') o.autoRedirect = r.autoRedirect;
  if (typeof r.idpLogout === 'boolean') o.idpLogout = r.idpLogout;
  return o;
}

function parseSessions(x: unknown, previous: StoredAuth['sessions']): Partial<Record<SessionKey, string>> | null {
  if (x === undefined) return previous ?? null;
  if (!x || typeof x !== 'object') throw new WebAuthError('The session settings are not valid.', 400);
  const out: Partial<Record<SessionKey, string>> = {};
  for (const k of SESSION_KEYS) {
    const v = str((x as Record<string, unknown>)[k], 20);
    if (v) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

/** Everything that, when changed, must be proven by a test sign-in (incl. the secret). */
function oidcCore(o: OidcSettings | null): string | null {
  if (!o) return null;
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([o.issuer, o.clientId, o.clientSecret, o.publicUrl, o.scopes, o.authz, o.allowedGroups, o.allowedRoles, o.groupsClaim, o.rolesClaims, o.idTokenAlg]))
    .digest('base64url');
}

export type Plan = { kind: 'direct' } | { kind: 'password-proof' } | { kind: 'test'; via: 'staged' | 'active' };

/**
 * The lockout guard. Pure: decides how a change from `active` to `next` may be
 * committed (docs/design/oidc-login.md, "Write rules").
 */
export function planChange(active: AuthConfigOk, next: AuthConfigOk): Plan {
  const a = new Set(active.methods);
  const n = new Set(next.methods);
  if (n.has('oidc')) {
    if (!a.has('oidc') || oidcCore(active.oidc) !== oidcCore(next.oidc)) return { kind: 'test', via: 'staged' };
    if (a.has('password') && !n.has('password')) return { kind: 'test', via: 'staged' };
    return { kind: 'direct' };
  }
  if (n.size === 0 && a.size > 0) return a.has('password') ? { kind: 'password-proof' } : { kind: 'test', via: 'active' };
  if (n.has('password') && a.has('oidc')) return { kind: 'password-proof' };
  return { kind: 'direct' };
}

/** Only the button label, auto-redirect or IdP logout changed (no step-up needed). */
function cosmeticOnly(active: AuthConfigOk, next: AuthConfigOk, stored: StoredAuth, candidate: StoredAuth): boolean {
  return (
    // the stored values too: an env override (PUBLIC_URL, WEB_SESSION_*) hides a change
    // that would take effect once the override is removed
    (stored.oidc?.publicUrl ?? null) === (candidate.oidc?.publicUrl ?? null) &&
    JSON.stringify(stored.sessions ?? null) === JSON.stringify(candidate.sessions ?? null) &&
    active.methods.join() === next.methods.join() &&
    oidcCore(active.oidc) === oidcCore(next.oidc) &&
    active.publicUrl === next.publicUrl &&
    JSON.stringify(active.sessions) === JSON.stringify(next.sessions)
  );
}

export type SaveResult = { committed: true; token: string | null } | { committed: false; staged: { id: string; via: 'staged' | 'active'; expires: number } };

function stage(stored: StoredAuth, change: Omit<StagedChange, 'id' | 'expires'>, now: number) {
  const staged: StagedChange = { ...change, id: crypto.randomBytes(16).toString('base64url'), expires: now + STAGED_MS };
  writeAuthFile({ ...stored, staged });
  resetAuthConfigCache();
  return { id: staged.id, via: staged.via, expires: staged.expires };
}

/**
 * Saves the form. `origin` is the request's Origin header: a new SSO config can only
 * be tested from the address it names (the IdP sends the browser back there).
 */
export function saveConfig(body: ConfigBody, caller: SessionRecord | null, client: string, origin: string | null, now = Date.now()): SaveResult {
  assertUiWritable();
  const active = activeOk();
  const stored = loadOrNew();
  const methods = parseMethods(body.methods);
  // The SSO form only counts when SSO is one of the methods; otherwise the stored block stays as it is.
  const oidc = !methods.includes('oidc') || body.oidc === undefined || body.oidc === null ? (stored.oidc ?? null) : parseOidcDraft(body.oidc, stored.oidc);
  const sessions = parseSessions(body.sessions, stored.sessions);
  // No dormant password: when the method is off, its hash goes too.
  const hash = methods.includes('password') ? stored.hash : null;
  const candidate: StoredAuth = { ...stored, methods, oidc, sessions, hash, staged: null };
  const next = validate(candidate);
  const plan = planChange(active, next);

  if (plan.kind === 'password-proof') proveCurrentPassword(active, body.currentPassword, client, caller);
  else if (!cosmeticOnly(active, next, stored, candidate)) requireStepUp(active, caller, body.currentPassword, client, now);

  if (plan.kind === 'test') {
    if (plan.via === 'staged' && origin && next.oidc && origin !== next.oidc.publicUrl) {
      throw new WebAuthError(`Open the app at ${next.oidc.publicUrl} to set up single sign-on there: the identity provider sends the test sign-in back to that address.`, 400);
    }
    return { committed: false, staged: stage(stored, { by: caller?.id ?? null, methods, oidc, hash, sessions, via: plan.via }, now) };
  }
  const before = allRefreshTokens();
  writeAuthFile(candidate);
  const { token, config } = afterCommit(caller, before, active.oidc);
  if (plan.kind === 'password-proof' && !token && config.status === 'ok' && config.methods.includes('password')) {
    return { committed: true, token: passwordSessionFor(config, caller) };
  }
  return { committed: true, token };
}

export function cancelStaged(caller: SessionRecord | null) {
  assertUiWritable();
  const stored = readAuthFile();
  if (!stored || stored === 'damaged' || !stored.staged) return;
  if (stored.staged.by !== null && stored.staged.by !== caller?.id) throw new WebAuthError('Only the browser that saved this change can discard it.', 403);
  writeAuthFile({ ...stored, staged: null });
  resetAuthConfigCache();
}

/* ---------------- password (the #110 operations, under the new rules) ---------------- */

export function setPassword(body: { password?: unknown; current?: unknown }, caller: SessionRecord | null, client: string): string | null {
  assertUiWritable();
  const active = activeOk();
  const stored = loadOrNew();
  if (stored.hash && active.methods.includes('password')) proveCurrentPassword(active, body.current, client, caller);
  // A first password while SSO protects the app is a new way in: step-up first.
  else requireStepUp(active, caller, undefined, client);
  const next = validateNewPassword(body.password);
  const methods = [...new Set<Method>([...effectiveMethods(stored), 'password'])].sort() as Method[];
  // With a password next to SSO the sign-in page must show it: auto-redirect goes off
  // (the parser refuses the combination; writing it would lock everybody out).
  const oidc = stored.oidc ? { ...stored.oidc, autoRedirect: false } : (stored.oidc ?? null);
  const candidate: StoredAuth = { ...stored, hash: hashPassword(next), methods, oidc, staged: null };
  validate(candidate);
  const before = allRefreshTokens();
  writeAuthFile(candidate);
  const { token, config } = afterCommit(caller?.method === 'oidc' ? caller : null, before, active.oidc);
  // The browser that set the password stays signed in (as in #110).
  if (caller?.method === 'oidc') return token;
  return passwordSessionFor(config, caller);
}

export type RemoveResult = { committed: true } | { committed: false; staged: { id: string; via: 'staged' | 'active'; expires: number } };

export function removePassword(body: { current?: unknown }, caller: SessionRecord | null, client: string, now = Date.now()): RemoveResult {
  assertUiWritable();
  const active = activeOk();
  const stored = loadOrNew();
  if (!stored.hash) return { committed: true };
  proveCurrentPassword(active, body.current, client, caller);
  const methods = effectiveMethods(stored).filter((m) => m !== 'password');
  if (methods.includes('oidc')) {
    // SSO alone from now on: only after a test sign-in through the active SSO config.
    return { committed: false, staged: stage(stored, { by: caller?.id ?? null, methods, oidc: stored.oidc ?? null, hash: null, sessions: stored.sessions ?? null, via: 'active' }, now) };
  }
  writeAuthFile({ ...stored, hash: null, methods, staged: null });
  resetAuthConfigCache();
  deleteAllSessions();
  return { committed: true };
}

/* ---------------- test sign-in (staged changes) ---------------- */

export interface StagedTest {
  staged: StagedChange;
  settings: OidcSettings;
  stagedHash: string;
  baseHash: string;
}

/** The staged change a test sign-in may commit, and the SSO config it must use. */
export function stagedForTest(stagedId: string, callerId: string | null, now = Date.now()): StagedTest {
  if (envManaged()) throw new WebAuthError('Web access is set in the container configuration.', 403);
  const stored = readAuthFile();
  const staged = stored && stored !== 'damaged' ? stored.staged : null;
  if (!stored || stored === 'damaged' || !staged || staged.id !== stagedId || staged.expires <= now) {
    throw new WebAuthError('This change has expired. Save it again.', 409);
  }
  if (staged.by !== null && staged.by !== callerId) throw new WebAuthError('Start the test sign-in from the browser that saved the change.', 403);
  let settings: OidcSettings | null;
  if (staged.via === 'staged') {
    settings = validate({ ...stored, methods: staged.methods, oidc: staged.oidc, hash: staged.hash, sessions: staged.sessions, staged: null }).oidc;
  } else {
    const active = authConfig();
    settings = active.status === 'ok' ? active.oidc : null;
  }
  if (!settings) throw new WebAuthError('Single sign-on is not set up.', 409);
  return { staged, settings, stagedHash: stagedHash(staged), baseHash: baseHash(stored) };
}

/**
 * Commits a staged change after a successful, allowed test sign-in. Synchronous on
 * purpose (no await between reading and writing the file): it re-reads the file and
 * requires the very change that was tested, against the very state it was saved on,
 * from the same browser session, and still no env config. Then it writes the new
 * config, ends every session, and signs this browser in under the new config.
 */
export function commitStaged(
  expect: { stagedId: string; stagedHash: string; baseHash: string },
  callerId: string | null,
  who: Identity,
  now = Date.now(),
): { token: string | null; config: AuthConfig } {
  const t = stagedForTest(expect.stagedId, callerId, now);
  if (t.stagedHash !== expect.stagedHash || t.baseHash !== expect.baseHash) {
    throw new WebAuthError('The settings changed during the test sign-in. Save the change again.', 409);
  }
  const stored = loadOrNew();
  const { staged } = t;
  const candidate: StoredAuth = { ...stored, methods: staged.methods, oidc: staged.oidc, hash: staged.hash, sessions: staged.sessions, staged: null };
  validate(candidate);
  const before = allRefreshTokens();
  const prev = authConfig();
  writeAuthFile(candidate);
  resetAuthConfigCache();
  const config = authConfig();
  deleteAllSessions();
  revokeDropped(before, prev.status === 'ok' ? prev.oidc : null, callerId);
  if (config.status !== 'ok' || !config.methods.includes('oidc')) return { token: null, config };
  const token = createSession({
    method: 'oidc',
    cred: credentialFingerprint(config, 'oidc')!,
    authAt: Math.min(who.authTime ?? 0, now),
    sub: who.sub,
    name: who.name,
    refreshToken: who.refreshToken,
    recheckAt: now + config.sessions.oidc.recheckMs,
    maxAgeMs: config.sessions.oidc.maxMs,
  });
  return { token, config };
}
