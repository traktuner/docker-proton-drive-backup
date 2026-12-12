import crypto from 'node:crypto';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { proxy } from '@/proxy';
import { POST as login } from '@/app/api/web-auth/login/route';
import { POST as logout } from '@/app/api/web-auth/logout/route';
import { GET as status } from '@/app/api/web-auth/route';
import { POST as setPw, DELETE as removePw } from '@/app/api/web-auth/password/route';
import { POST as saveCfg } from '@/app/api/web-auth/config/route';
import { authConfig, credentialFingerprint, type AuthConfigOk } from '@/server/auth-config';
import { csrfAllowed, safeReturnTo } from '@/server/web-access';
import { writeAuthFile } from '@/server/web-auth-file';
import { hashPassword } from '@/server/web-auth';
import { createSession, findSession, hashId, sessionsFile } from '@/server/web-session';
import { basic, passes, req, resetAuth, setCookie } from './helpers';

const PW = crypto.randomUUID();
const SECRET = crypto.randomUUID();
const OIDC_ENV = {
  OIDC_ISSUER: 'https://sso.example.com/realms/home',
  OIDC_CLIENT_ID: 'pdb',
  OIDC_CLIENT_SECRET: SECRET,
  OIDC_AUTHZ: 'idp',
};
const same = { 'sec-fetch-site': 'same-origin' };

async function signIn(pw: string = PW, cookieName = 'pdb_session', base?: string) {
  const res = await login(req('/api/web-auth/login', { method: 'POST', headers: same, body: { password: pw }, base }));
  return { res, token: setCookie(res, cookieName)?.value };
}

beforeEach(resetAuth);
afterEach(() => {
  vi.useRealTimers();
  resetAuth();
});

describe('open install (nothing configured)', () => {
  it('lets every request through', async () => {
    expect(passes(await proxy(req('/files')))).toBe(true);
    expect(passes(await proxy(req('/api/backup-sets')))).toBe(true);
  });
  it('still blocks cross-site state changes on any path', async () => {
    expect((await proxy(req('/api/backup-sets/1/run', { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } }))).status).toBe(403);
    expect((await proxy(req('/files', { method: 'POST', headers: { 'sec-fetch-site': 'same-site' } }))).status).toBe(403);
    expect(passes(await proxy(req('/api/backup-sets/1/run', { method: 'POST', headers: same })))).toBe(true);
  });
});

describe('password (env)', () => {
  beforeEach(() => {
    process.env.WEB_PASSWORD = PW;
  });

  it('pages redirect to a relative /login, APIs get 401', async () => {
    const page = await proxy(req('/files?x=1'));
    expect(page.status).toBe(307);
    expect(page.headers.get('location')).toBe('http://app.local/login?next=%2Ffiles%3Fx%3D1');
    const api = await proxy(req('/api/backup-sets'));
    expect(api.status).toBe(401);
    expect(api.headers.get('x-web-auth')).toBe('required');
  });

  it('signs in with a server-side session; the DB stores only a hash of the cookie', async () => {
    const { res, token } = await signIn();
    expect(res.status).toBe(200);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(setCookie(res, 'pdb_session')!.attrs).toMatch(/HttpOnly/i);
    expect(setCookie(res, 'pdb_session')!.attrs).toMatch(/SameSite=lax/i);
    expect(fs.readFileSync(sessionsFile()).includes(Buffer.from(token!))).toBe(false);
    expect(findSession(token)!.id).toBe(hashId(token!));
    expect(passes(await proxy(req('/api/backup-sets', { cookies: { pdb_session: token! } })))).toBe(true);
  });

  it('issues a new session ID at every sign-in and deletes the old one (no fixation)', async () => {
    const first = (await signIn()).token!;
    const res = await login(req('/api/web-auth/login', { method: 'POST', headers: same, body: { password: PW }, cookies: { pdb_session: first } }));
    const second = setCookie(res, 'pdb_session')!.value;
    expect(second).not.toBe(first);
    expect(findSession(first)).toBeNull();
    // an attacker-chosen cookie value never becomes a session
    const planted = crypto.randomBytes(32).toString('base64url');
    await login(req('/api/web-auth/login', { method: 'POST', headers: same, body: { password: PW }, cookies: { pdb_session: planted } }));
    expect(findSession(planted)).toBeNull();
  });

  it('sign-out invalidates the session server-side', async () => {
    const { token } = await signIn();
    const out = await logout(req('/api/web-auth/logout', { method: 'POST', headers: same, cookies: { pdb_session: token! } }));
    expect(setCookie(out, 'pdb_session')!.value).toBe('');
    expect(findSession(token)).toBeNull();
    const r = await proxy(req('/api/backup-sets', { cookies: { pdb_session: token! } }));
    expect(r.status).toBe(401);
    expect(r.headers.get('x-web-auth')).toBe('expired');
  });

  it('idle and absolute timeouts end the session', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = new Date('2026-12-01T00:00:00Z').getTime();
    vi.setSystemTime(t0);
    const { token } = await signIn();
    vi.setSystemTime(t0 + 23 * 3_600_000);
    expect(passes(await proxy(req('/files', { cookies: { pdb_session: token! } })))).toBe(true); // touched
    vi.setSystemTime(t0 + 23 * 3_600_000 + 24 * 3_600_000 + 1000);
    expect((await proxy(req('/files', { cookies: { pdb_session: token! } }))).headers.get('location')).toMatch(/error=expired/);

    vi.setSystemTime(t0);
    const t2 = (await signIn()).token!;
    for (let h = 20; h <= 7 * 24; h += 20) {
      vi.setSystemTime(t0 + h * 3_600_000);
      await proxy(req('/files', { cookies: { pdb_session: t2 } }));
    }
    vi.setSystemTime(t0 + 7 * 86_400_000 + 1);
    expect(passes(await proxy(req('/files', { cookies: { pdb_session: t2 } })))).toBe(false);
  });

  it('a wrong password gives one generic error and is throttled', async () => {
    const bad = await signIn('nope');
    expect(bad.res.status).toBe(401);
    expect((await bad.res.json()).error).toBe('That password is not correct.');
    for (let i = 0; i < 5; i++) await signIn('nope');
    const limited = await signIn(PW);
    expect(limited.res.status).toBe(429);
  });

  it('parallel wrong guesses cannot outrun the throttle', async () => {
    const results = await Promise.all(Array.from({ length: 30 }, () => signIn(`wrong-${crypto.randomUUID()}`)));
    const statuses = results.map((r) => r.res.status);
    // as sequentially: 5 free tries, the 6th failure starts the wait
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(6);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(24);
  });

  it('a forged X-Forwarded-For cannot reach another bucket family', async () => {
    const { clientAddress, loginRetryAfterMs } = await import('@/server/web-auth');
    expect(clientAddress(req('/x', { headers: { 'x-forwarded-for': 'session:abc' } }))).toBe('direct');
    expect(clientAddress(req('/x', { headers: { 'x-forwarded-for': 'basic:*' } }))).toBe('direct');
    expect(clientAddress(req('/x', { headers: { 'x-forwarded-for': '203.0.113.7, 10.0.0.1' } }))).toBe('ip:203.0.113.7');
    expect(clientAddress(req('/x', { headers: { 'x-forwarded-for': '2001:db8::1' } }))).toBe('ip:2001:db8::1');
    for (let i = 0; i < 25; i++) await signIn('wrong', 'pdb_session');
    expect(loginRetryAfterMs('session:owner')).toBe(0);
  });

  it('HTTP Basic for scripts, throttled like the form', async () => {
    expect(passes(await proxy(req('/api/backup-sets', { headers: { authorization: basic('x', PW) } })))).toBe(true);
    for (let i = 0; i < 6; i++) await proxy(req('/api/backup-sets', { headers: { authorization: basic('x', 'nope'), 'x-forwarded-for': '10.0.0.9' } }));
    expect((await proxy(req('/api/backup-sets', { headers: { authorization: basic('x', 'other'), 'x-forwarded-for': '10.0.0.9' } }))).status).toBe(401);
  });

  it('changing WEB_PASSWORD ends every password session', async () => {
    const { token } = await signIn();
    process.env.WEB_PASSWORD = crypto.randomUUID();
    expect(passes(await proxy(req('/files', { cookies: { pdb_session: token! } })))).toBe(false);
  });

  it('the UI cannot change an env password (403)', async () => {
    const { token } = await signIn();
    const r = await setPw(req('/api/web-auth/password', { method: 'POST', headers: same, cookies: { pdb_session: token! }, body: { password: crypto.randomUUID(), current: PW } }));
    expect(r.status).toBe(403);
    expect((await removePw(req('/api/web-auth/password', { method: 'DELETE', headers: same, cookies: { pdb_session: token! }, body: { current: PW } }))).status).toBe(403);
    expect((await saveCfg(req('/api/web-auth/config', { method: 'POST', headers: same, cookies: { pdb_session: token! }, body: { methods: [] } }))).status).toBe(403);
  });
});

describe('SSO only: no password path exists', () => {
  beforeEach(() => {
    Object.assign(process.env, { AUTH_METHODS: 'oidc', PUBLIC_URL: 'https://backup.example.com', ...OIDC_ENV });
  });

  it('password sign-in and Basic are refused even with WEB_PASSWORD and a web-auth.json password', async () => {
    process.env.WEB_PASSWORD = PW;
    writeAuthFile({ v: 2, hash: hashPassword(PW), methods: ['password'] });
    const r = await login(req('/api/web-auth/login', { method: 'POST', headers: same, body: { password: PW }, base: 'https://backup.example.com' }));
    expect(r.status).toBe(403);
    expect(setCookie(r, '__Host-pdb_session')).toBeUndefined();
    expect((await proxy(req('/api/backup-sets', { headers: { authorization: basic('x', PW) } }))).status).toBe(401);
    const s = await (await status(req('/api/web-auth'))).json();
    expect(s.password).toBe(false);
    expect(s.sso.label).toBe('Sign in with single sign-on');
  });

  it('a password session from before the switch is rejected', async () => {
    const before = authConfig();
    // Simulate a session created while the password method was on.
    const pwCfg = { ...(before as AuthConfigOk), methods: ['password'], password: { kind: 'env', value: PW } } as AuthConfigOk;
    const token = createSession({ method: 'password', cred: credentialFingerprint(pwCfg, 'password')!, maxAgeMs: 86_400_000 });
    expect(passes(await proxy(req('/files', { cookies: { '__Host-pdb_session': token } })))).toBe(false);
    expect(findSession(token)).toBeNull(); // deleted, not just ignored
  });

  it('uses __Host- cookies when PUBLIC_URL is https, and ignores the bare name', async () => {
    const cfg = authConfig() as AuthConfigOk;
    const token = createSession({ method: 'oidc', cred: credentialFingerprint(cfg, 'oidc')!, sub: 's', recheckAt: Date.now() + 60_000, maxAgeMs: 3_600_000 });
    expect(passes(await proxy(req('/files', { cookies: { '__Host-pdb_session': token } })))).toBe(true);
    expect(passes(await proxy(req('/files', { cookies: { pdb_session: token } })))).toBe(false);
  });

  it('redirects are built from PUBLIC_URL, never from Host / X-Forwarded-Host', async () => {
    const r = await proxy(req('/files', { headers: { host: 'evil.example', 'x-forwarded-host': 'evil.example' }, base: 'http://evil.example' }));
    expect(r.headers.get('location')).toBe('https://backup.example.com/login?next=%2Ffiles');
  });

  it('X-Forwarded-Proto cannot turn a https PUBLIC_URL into plain cookies', async () => {
    const r = await proxy(req('/files', { cookies: { '__Host-pdb_session': 'x'.repeat(43) }, headers: { 'x-forwarded-proto': 'http' } }));
    expect(setCookie(r, '__Host-pdb_session')!.attrs).toMatch(/Secure/i);
  });
});

describe('config error: locked, never open', () => {
  it('pages and APIs are refused; health stays open', async () => {
    process.env.AUTH_METHODS = 'oidc'; // nothing else
    const page = await proxy(req('/files'));
    expect(page.headers.get('location')).toBe('http://app.local/login?error=config&next=%2Ffiles');
    const api = await proxy(req('/api/backup-sets'));
    expect(api.status).toBe(503);
    expect(api.headers.get('x-web-auth')).toBe('config');
    expect(passes(await proxy(req('/api/health')))).toBe(true);
    const s = await (await status(req('/api/web-auth'))).json();
    expect(s.configError).toBe(true);
    expect(JSON.stringify(s)).not.toMatch(/OIDC_/); // details only in the log
  });

  it('a locked install still builds redirects from a valid PUBLIC_URL, not from Host', async () => {
    Object.assign(process.env, { AUTH_METHODS: 'oidc', PUBLIC_URL: 'https://backup.example.com' });
    const page = await proxy(req('/files', { headers: { host: 'evil.example' }, base: 'http://evil.example' }));
    expect(page.headers.get('location')).toBe('https://backup.example.com/login?error=config&next=%2Ffiles');
  });

  it('password,oidc with a broken OIDC part also refuses the password', async () => {
    Object.assign(process.env, { AUTH_METHODS: 'password,oidc', WEB_PASSWORD: PW, OIDC_ISSUER: 'https://sso.example.com/realms/x' });
    expect((await signIn()).res.status).toBe(503);
    expect((await proxy(req('/api/backup-sets', { headers: { authorization: basic('x', PW) } }))).status).toBe(503);
  });
});

describe('CSRF', () => {
  const cfg = { status: 'ok', publicUrl: 'https://backup.example.com' } as unknown as AuthConfigOk;
  const none = { status: 'ok', publicUrl: null } as unknown as AuthConfigOk;
  const r = (method: string, headers: Record<string, string>) => new Request('http://internal:3000/api/x', { method, headers });
  it('Sec-Fetch-Site must be same-origin for state changes', () => {
    expect(csrfAllowed(r('POST', { 'sec-fetch-site': 'same-origin' }), cfg)).toBe(true);
    for (const s of ['cross-site', 'same-site', 'none']) expect(csrfAllowed(r('POST', { 'sec-fetch-site': s }), cfg), s).toBe(false);
    expect(csrfAllowed(r('GET', { 'sec-fetch-site': 'cross-site' }), cfg)).toBe(true);
    expect(csrfAllowed(r('DELETE', { 'sec-fetch-site': 'cross-site' }), cfg)).toBe(false);
  });
  it('without Sec-Fetch-Site, Origin must match PUBLIC_URL (or the Host)', () => {
    expect(csrfAllowed(r('POST', { origin: 'https://backup.example.com' }), cfg)).toBe(true);
    expect(csrfAllowed(r('POST', { origin: 'https://evil.example' }), cfg)).toBe(false);
    expect(csrfAllowed(r('POST', { origin: 'null' }), cfg)).toBe(false);
    expect(csrfAllowed(r('POST', { origin: 'http://internal:3000', host: 'internal:3000' }), none)).toBe(true);
    expect(csrfAllowed(r('POST', { origin: 'https://evil.example', host: 'internal:3000' }), none)).toBe(false);
    expect(csrfAllowed(r('POST', {}), cfg)).toBe(true); // curl / scripts: no browser, sign-in still needed
  });
});

describe('return-to targets (no open redirect)', () => {
  it.each([
    ['/files?x=1#y', '/files?x=1#y'],
    ['//evil.example', '/'],
    ['/\\evil.example', '/'],
    ['https://evil.example', '/'],
    ['javascript:alert(1)', '/'],
    ['/login', '/'],
    ['/api/auth/oidc/login', '/'],
    ['/%2F%2Fevil.example', '/%2F%2Fevil.example'],
    ['/a\nb', '/'],
    ['/.//evil.example', '/'],
    ['/x/..//evil.example/login', '/'],
    ['/%2e//evil.example', '/'],
    ['/./files', '/files'],
    ['', '/'],
    [null, '/'],
  ])('%s → %s', (raw, want) => {
    expect(safeReturnTo(raw as string | null)).toBe(want);
  });
});
