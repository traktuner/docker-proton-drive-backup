import crypto from 'node:crypto';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import {
  COOKIE,
  authFile,
  checkBasicHeader,
  checkPassword,
  issueSession,
  loginRetryAfterMs,
  recordLoginResult,
  removePassword,
  sessionRemainingMs,
  setPassword,
  webAuthState,
} from './web-auth';
import { proxy } from '@/proxy';
import { passwordStrength } from '@/components/WebPassword';

// Test passwords are random per run: no credential-like literals for secret scanners.
const PW = crypto.randomUUID();
const PW2 = crypto.randomUUID();
const ENV_PW = crypto.randomUUID();
const ENV_PW2 = crypto.randomUUID();

/** Sets the WEB_PASSWORD environment variable the module reads. */
const useEnvPassword = (value: string) => {
  process.env.WEB_PASSWORD = value;
};

const basic = (user: string, pw: string) => 'Basic ' + Buffer.from(`${user}:${pw}`).toString('base64');
const req = (path: string, init: { method?: string; headers?: Record<string, string>; cookie?: string } = {}) =>
  new NextRequest(`http://app.local${path}`, {
    method: init.method ?? 'GET',
    headers: { ...(init.headers ?? {}), ...(init.cookie ? { cookie: `${COOKIE}=${init.cookie}` } : {}) },
  });
const passes = (r: Response) => r.headers.get('x-middleware-next') === '1';

beforeEach(() => {
  fs.rmSync(authFile(), { force: true });
  delete process.env.WEB_PASSWORD;
});
afterEach(() => {
  delete process.env.WEB_PASSWORD;
});

describe('web password: off by default', () => {
  it('lets every request through and issues no sessions', () => {
    expect(webAuthState()).toEqual({ enabled: false, managedByEnv: false, damaged: false });
    expect(passes(proxy(req('/files')))).toBe(true);
    expect(passes(proxy(req('/api/backup-sets')))).toBe(true);
    expect(issueSession()).toBeNull();
  });

  it('still blocks cross-site state changes (CSRF guard)', () => {
    expect(proxy(req('/api/backup-sets/1/run', { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
    expect(passes(proxy(req('/api/backup-sets/1/run', { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' } })))).toBe(true);
  });
});

describe('web password: on', () => {
  beforeEach(() => setPassword(PW, undefined));

  it('stores only a scrypt hash, owner-readable', () => {
    const raw = fs.readFileSync(authFile(), 'utf8');
    expect(raw).not.toContain(PW);
    expect(JSON.parse(raw).hash).toMatch(/^scrypt\$/);
    expect(fs.statSync(authFile()).mode & 0o077).toBe(0);
    expect(checkPassword(PW)).toBe(true);
    expect(checkPassword('wrong')).toBe(false);
  });

  it('redirects pages to /login (keeping the target) and answers API calls with 401', () => {
    const page = proxy(req('/files?x=1'));
    expect(page.status).toBe(307);
    expect(new URL(page.headers.get('location')!).pathname).toBe('/login');
    expect(new URL(page.headers.get('location')!).searchParams.get('next')).toBe('/files?x=1');
    const api = proxy(req('/api/backup-sets'));
    expect(api.status).toBe(401);
    expect(api.headers.get('x-web-auth')).toBe('required');
  });

  it('keeps the sign-in page, its API and the healthcheck open', () => {
    for (const p of ['/login', '/api/web-auth', '/api/web-auth/login', '/api/health']) expect(passes(proxy(req(p)))).toBe(true);
  });

  it('accepts a valid session cookie and rejects forged, expired or foreign ones', () => {
    const s = issueSession()!;
    expect(passes(proxy(req('/files', { cookie: s.token })))).toBe(true);
    const [exp, mac] = s.token.split('.');
    expect(sessionRemainingMs(`${Number(exp) + 1}.${mac}`)).toBe(0); // extended expiry
    expect(sessionRemainingMs(`${exp}.${mac.slice(0, -2)}AA`)).toBe(0);
    expect(sessionRemainingMs(s.token, Number(exp) + 1)).toBe(0); // expired
    expect(sessionRemainingMs('garbage')).toBe(0);
    expect(proxy(req('/api/x', { cookie: 'garbage' })).status).toBe(401);
  });

  it('renews a session in its second half', () => {
    const old = issueSession(Date.now() - 20 * 86_400_000)!;
    const res = proxy(req('/files', { cookie: old.token }));
    expect(passes(res)).toBe(true);
    const renewed = res.cookies.get(COOKIE)?.value;
    expect(renewed).toBeTruthy();
    expect(sessionRemainingMs(renewed)).toBeGreaterThan(sessionRemainingMs(old.token));
    expect(proxy(req('/files', { cookie: issueSession()!.token })).cookies.get(COOKIE)).toBeUndefined();
  });

  it('accepts HTTP Basic with any user name for scripts', () => {
    expect(checkBasicHeader(basic('anyone', PW))).toBe(true);
    expect(checkBasicHeader(basic('anyone', PW))).toBe(true); // cached path
    expect(checkBasicHeader(basic('anyone', 'nope'))).toBe(false);
    expect(passes(proxy(req('/api/backup-sets', { headers: { authorization: basic('x', PW) } })))).toBe(true);
  });

  it('changing the password ends every session and cached Basic login', () => {
    const before = issueSession()!.token;
    expect(checkBasicHeader(basic('u', PW))).toBe(true);
    expect(() => setPassword(PW2, 'wrong')).toThrow(/current password/);
    setPassword(PW2, PW);
    expect(sessionRemainingMs(before)).toBe(0);
    expect(checkBasicHeader(basic('u', PW))).toBe(false);
    expect(checkPassword(PW2)).toBe(true);
  });

  it('turning it off needs the password and opens the app again', () => {
    expect(() => removePassword('wrong')).toThrow(/not correct/);
    removePassword(PW);
    expect(webAuthState().enabled).toBe(false);
    expect(passes(proxy(req('/files')))).toBe(true);
  });

  it('rejects weak or malformed new passwords', () => {
    removePassword(PW);
    expect(() => setPassword('short', undefined)).toThrow(/at least 8/);
    expect(() => setPassword(' padded password ', undefined)).toThrow(/space/);
    expect(() => setPassword(42, undefined)).toThrow();
  });
});

describe('web password: WEB_PASSWORD', () => {
  it('wins over the file and cannot be changed in the UI', () => {
    useEnvPassword(ENV_PW);
    expect(webAuthState()).toEqual({ enabled: true, managedByEnv: true, damaged: false });
    expect(checkPassword(ENV_PW)).toBe(true);
    expect(() => setPassword(PW2, ENV_PW)).toThrow(/WEB_PASSWORD/);
    expect(() => removePassword(ENV_PW)).toThrow(/WEB_PASSWORD/);
    const s = issueSession()!;
    expect(sessionRemainingMs(s.token)).toBeGreaterThan(0);
    useEnvPassword(ENV_PW2);
    expect(sessionRemainingMs(s.token)).toBe(0); // a new env password ends old sessions
  });
});

describe('web password: damaged file', () => {
  it('fails closed until the file is deleted', () => {
    fs.writeFileSync(authFile(), '{not json');
    expect(webAuthState()).toMatchObject({ enabled: true, damaged: true });
    expect(proxy(req('/api/backup-sets')).status).toBe(401);
    expect(checkPassword('anything')).toBe(false);
    expect(() => setPassword('new password', undefined)).toThrow(/damaged/);
    fs.rmSync(authFile());
    expect(webAuthState().enabled).toBe(false);
  });
});

describe('sign-in throttling', () => {
  it('allows 5 tries per address, then waits with doubling delays; a success resets', () => {
    const t = 1_000_000;
    for (let i = 0; i < 5; i++) recordLoginResult('a', false, t);
    expect(loginRetryAfterMs('a', t)).toBe(0);
    recordLoginResult('a', false, t);
    expect(loginRetryAfterMs('a', t)).toBe(2_000);
    recordLoginResult('a', false, t);
    expect(loginRetryAfterMs('a', t)).toBe(4_000);
    expect(loginRetryAfterMs('b', t)).toBe(0);
    recordLoginResult('a', true, t);
    expect(loginRetryAfterMs('a', t)).toBe(0);
  });

  it('also counts failures across addresses (X-Forwarded-For can be faked)', () => {
    const t = 2_000_000;
    for (let i = 0; i < 21; i++) recordLoginResult(`fake-${i}`, false, t);
    expect(loginRetryAfterMs('fresh-address', t)).toBe(2_000);
    recordLoginResult('owner', true, t);
  });
});

describe('password strength hint', () => {
  it('rates length first, then variety', () => {
    // Built from repeats so no literal looks like a credential to secret scanners.
    const lower = (n: number) => 'x'.repeat(n);
    expect(passwordStrength(lower(5), 8)).toBe(0);
    expect(passwordStrength(lower(8), 8)).toBe(1);
    expect(passwordStrength(lower(12), 8)).toBe(2);
    expect(passwordStrength('X' + lower(10) + '1', 8)).toBe(3);
    expect(passwordStrength(['X', lower(14), '-', '9'].join(''), 8)).toBe(4);
  });
});
