import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The IdP side is mocked here (the Keycloak integration test runs it for real).
const recheckMock = vi.fn();
vi.mock('@/server/oidc', async (orig) => {
  const real = await orig<typeof import('@/server/oidc')>();
  return { ...real, recheck: (...a: unknown[]) => recheckMock(...a) };
});

const { proxy } = await import('@/proxy');
const { authConfig, credentialFingerprint } = await import('@/server/auth-config');
const { createSession, findSession, refreshTokenOf } = await import('@/server/web-session');
const { IdpUnreachable, isAllowed } = await import('@/server/oidc');
const { passes, req, resetAuth } = await import('./helpers');
type Cfg = import('@/server/auth-config').AuthConfigOk;

const ENV = {
  AUTH_METHODS: 'oidc',
  PUBLIC_URL: 'http://localhost:3000',
  OIDC_ISSUER: 'https://sso.example.com/realms/home',
  OIDC_CLIENT_ID: 'pdb',
  OIDC_CLIENT_SECRET: crypto.randomUUID(),
  OIDC_AUTHZ: 'claims',
  OIDC_ALLOWED_GROUPS: 'backup-admins',
};
const RT = crypto.randomUUID();

function ssoSession(recheckAt = Date.now() - 1) {
  const cfg = authConfig() as Cfg;
  return createSession({ method: 'oidc', cred: credentialFingerprint(cfg, 'oidc')!, sub: 'u1', name: 'Ann', refreshToken: RT, recheckAt, maxAgeMs: cfg.sessions.oidc.maxMs });
}
const get = (token: string) => proxy(req('/api/backup-sets', { cookies: { pdb_session: token } }));

beforeEach(() => {
  resetAuth();
  Object.assign(process.env, ENV);
  recheckMock.mockReset();
});
afterEach(resetAuth);

describe('periodic SSO re-check', () => {
  it('no IdP call before recheck_at', async () => {
    const t = ssoSession(Date.now() + 60_000);
    expect(passes(await get(t))).toBe(true);
    expect(recheckMock).not.toHaveBeenCalled();
  });

  it('still in the group: session continues, rotated refresh token stored, next check scheduled', async () => {
    const t = ssoSession();
    recheckMock.mockResolvedValue({ ok: true, refreshToken: 'rt-2', claims: { sub: 'u1', groups: ['/backup-admins'] }, name: 'Ann' });
    expect(passes(await get(t))).toBe(true);
    expect(recheckMock).toHaveBeenCalledWith(expect.anything(), RT, 'u1');
    const rec = findSession(t)!;
    expect(refreshTokenOf(rec.id)).toBe('rt-2');
    expect(rec.recheckAt! - Date.now()).toBeGreaterThan(4 * 60_000);
  });

  it('group removed: the session ends', async () => {
    const t = ssoSession();
    recheckMock.mockResolvedValue({ ok: true, refreshToken: 'rt-2', claims: { sub: 'u1', groups: ['/others'] }, name: 'Ann' });
    const r = await get(t);
    expect(r.status).toBe(401);
    expect(r.headers.get('x-web-auth')).toBe('revoked');
    expect(findSession(t)).toBeNull();
  });

  it('refresh refused (user disabled, session revoked): the session ends', async () => {
    const t = ssoSession();
    recheckMock.mockResolvedValue({ ok: false, reason: 'rejected', detail: 'ResponseBodyError error=invalid_grant status=400' });
    expect((await get(t)).headers.get('x-web-auth')).toBe('revoked');
    expect(findSession(t)).toBeNull();
  });

  it('allow-lists set but no ID token on refresh: the session ends (cannot verify)', async () => {
    const t = ssoSession();
    recheckMock.mockResolvedValue({ ok: true, refreshToken: 'rt-2', claims: null, name: null });
    expect(passes(await get(t))).toBe(false);
    expect(findSession(t)).toBeNull();
  });

  it('idp mode without lists: a successful refresh is enough', async () => {
    process.env.OIDC_AUTHZ = 'idp';
    delete process.env.OIDC_ALLOWED_GROUPS;
    const t = ssoSession();
    recheckMock.mockResolvedValue({ ok: true, refreshToken: 'rt-2', claims: null, name: null });
    expect(passes(await get(t))).toBe(true);
  });

  it('IdP unreachable: no access (503), but the session is kept for when it answers again', async () => {
    const t = ssoSession();
    recheckMock.mockRejectedValue(new IdpUnreachable('TypeError cause=ECONNREFUSED'));
    const r = await get(t);
    expect(r.status).toBe(503);
    expect(r.headers.get('x-web-auth')).toBe('idp_unreachable');
    expect(findSession(t)).not.toBeNull();
    const page = await proxy(req('/files', { cookies: { pdb_session: t } }));
    expect(page.headers.get('location')).toMatch(/error=idp_unreachable/);
    // fails fast for 15 s (no request waits for the timeout), then asks again
    recheckMock.mockResolvedValue({ ok: true, refreshToken: 'rt-3', claims: { sub: 'u1', groups: ['backup-admins'] }, name: 'Ann' });
    expect((await get(t)).status).toBe(503);
    expect(recheckMock).toHaveBeenCalledTimes(1);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 16_000);
    expect(passes(await get(t))).toBe(true);
    vi.useRealTimers();
  });

  it('concurrent requests share one refresh (no refresh-token reuse)', async () => {
    const t = ssoSession();
    let release!: () => void;
    recheckMock.mockImplementation(
      () => new Promise((res) => (release = () => res({ ok: true, refreshToken: 'rt-2', claims: { sub: 'u1', groups: ['backup-admins'] }, name: 'Ann' }))),
    );
    const all = Promise.all([get(t), get(t), get(t)]);
    await new Promise((r) => setTimeout(r, 20));
    release();
    expect((await all).every(passes)).toBe(true);
    expect(recheckMock).toHaveBeenCalledTimes(1);
  });
});

describe('claim matching', () => {
  const o = (x: Partial<Parameters<typeof isAllowed>[0]>) => ({
    authz: 'claims' as const,
    allowedGroups: [] as string[],
    allowedRoles: [] as string[],
    groupsClaim: ['groups'],
    rolesClaims: [['realm_access', 'roles'], ['resource_access', 'pdb', 'roles']],
    ...x,
  });
  it('groups: "x" matches x or the top-level /x; "/a/b" matches only exactly', () => {
    expect(isAllowed(o({ allowedGroups: ['admins'] }), { groups: ['/admins'] })).toBe(true);
    expect(isAllowed(o({ allowedGroups: ['admins'] }), { groups: ['admins'] })).toBe(true);
    // a full-path entry is not satisfied by a short name (could be /guests/admins with full path off)
    expect(isAllowed(o({ allowedGroups: ['/admins'] }), { groups: ['admins'] })).toBe(false);
    expect(isAllowed(o({ allowedGroups: ['/admins'] }), { groups: ['/guests/admins'] })).toBe(false);
    expect(isAllowed(o({ allowedGroups: ['admins'] }), { groups: ['/guests/admins'] })).toBe(false);
    expect(isAllowed(o({ allowedGroups: ['child'] }), { groups: ['/parent/child'] })).toBe(false);
    expect(isAllowed(o({ allowedGroups: ['/parent/child'] }), { groups: ['/parent/child'] })).toBe(true);
    expect(isAllowed(o({ allowedGroups: ['Admins'] }), { groups: ['admins'] })).toBe(false);
    expect(isAllowed(o({ allowedGroups: ['admins'] }), { groups: [{ name: 'admins' }, 5] })).toBe(false);
    expect(isAllowed(o({ allowedGroups: ['admins'] }), {})).toBe(false);
  });
  it('the owner setup: group with an underscore, full path off or on', () => {
    const g = o({ allowedGroups: ['proton-backup_users'] });
    expect(isAllowed(g, { groups: ['proton-backup_users'] })).toBe(true);
    expect(isAllowed(g, { groups: ['/proton-backup_users'] })).toBe(true);
    expect(isAllowed(g, { groups: ['proton-backup-users', 'proton_backup_users'] })).toBe(false);
    expect(isAllowed(g, { groups: ['/team/proton-backup_users'] })).toBe(false);
  });
  it('realm and client roles (Keycloak shapes)', () => {
    expect(isAllowed(o({ allowedRoles: ['pdb-user'] }), { realm_access: { roles: ['pdb-user'] } })).toBe(true);
    expect(isAllowed(o({ allowedRoles: ['access'] }), { resource_access: { pdb: { roles: ['access'] } } })).toBe(true);
    expect(isAllowed(o({ allowedRoles: ['access'] }), { resource_access: { other: { roles: ['access'] } } })).toBe(false);
  });
  it('groups OR roles; no prototype tricks', () => {
    expect(isAllowed(o({ allowedGroups: ['g'], allowedRoles: ['r'] }), { realm_access: { roles: ['r'] } })).toBe(true);
    // only own properties of the verified claims count, never inherited ones
    expect(isAllowed(o({ allowedRoles: ['x'], rolesClaims: [['realm_access', 'roles']] }), { realm_access: Object.create({ roles: ['x'] }) })).toBe(false);
    expect(isAllowed(o({ allowedRoles: ['x'], rolesClaims: [['constructor', 'name']] }), {})).toBe(false);
  });
  it('without lists only idp mode lets everyone in', () => {
    expect(isAllowed(o({ authz: 'idp' }), {})).toBe(true);
    expect(isAllowed(o({ authz: 'claims' }), {})).toBe(false);
  });
});
