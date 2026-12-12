import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GET as oidcLogin } from '@/app/api/auth/oidc/login/route';
import { GET as callback } from '@/app/api/auth/oidc/callback/route';
import { POST as reauth } from '@/app/api/web-auth/reauth/route';
import { POST as startTest } from '@/app/api/web-auth/config/test/route';
import { POST as saveCfg, DELETE as discardCfg } from '@/app/api/web-auth/config/route';
import { POST as setPw } from '@/app/api/web-auth/password/route';
import { authConfig, type AuthConfigOk } from '@/server/auth-config';
import { resetOidcCache } from '@/server/oidc';
import { readAuthFile } from '@/server/web-auth-file';
import { deleteSession, findSession, refreshTokenOf } from '@/server/web-session';
import { req, resetAuth, setCookie } from './helpers';

/**
 * The callback route end to end against a fake IdP on 127.0.0.1: the three kinds of
 * sign-in (login, test of a staged change, re-authentication), their binding to the
 * browser session, and the staged-change endpoints.
 */

const SECRET = crypto.randomUUID();
const PW = crypto.randomUUID();
const key = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const b64 = (x: object) => Buffer.from(JSON.stringify(x)).toString('base64url');
let base = '';
let server: http.Server;
let nonce = '';
/** What the next tokens say about the user. */
let user: { sub: string; groups: string[]; authTime: number | undefined } = { sub: 'u1', groups: ['g'], authTime: undefined };
let tokenCalls = 0;
/** Refresh tokens the fake IdP was asked to revoke. */
const revoked: string[] = [];

function idToken(extra: object = {}) {
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: base, aud: 'pdb', sub: user.sub, iat: now, exp: now + 300, groups: user.groups, name: 'Ann', ...(user.authTime !== undefined ? { auth_time: user.authTime } : {}), ...extra };
  const input = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64(claims)}`;
  return `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), key.privateKey).toString('base64url')}`;
}

beforeAll(async () => {
  server = http.createServer((rq, res) => {
    const send = (body: object) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (rq.url === '/.well-known/openid-configuration') {
      return send({
        issuer: base,
        authorization_endpoint: `${base}/auth`,
        token_endpoint: `${base}/token`,
        jwks_uri: `${base}/jwks`,
        revocation_endpoint: `${base}/revoke`,
        response_types_supported: ['code'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (rq.url === '/jwks') return send({ keys: [{ ...key.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] });
    if (rq.url === '/revoke') {
      let body = '';
      rq.on('data', (c) => (body += c));
      rq.on('end', () => {
        revoked.push(new URLSearchParams(body).get('token') ?? '');
        res.writeHead(200).end();
      });
      return;
    }
    if (rq.url === '/token') {
      let body = '';
      rq.on('data', (c) => (body += c));
      rq.on('end', () => {
        tokenCalls++;
        const refresh = new URLSearchParams(body).get('grant_type') === 'refresh_token';
        send({ access_token: 'at', token_type: 'Bearer', expires_in: 300, refresh_token: `rt-${tokenCalls}`, id_token: refresh ? idToken() : idToken({ nonce }) });
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const same = { 'sec-fetch-site': 'same-origin' };
const SSO_ENV = () => ({
  AUTH_METHODS: 'oidc',
  PUBLIC_URL: 'http://localhost:3000',
  OIDC_ISSUER: base,
  OIDC_CLIENT_ID: 'pdb',
  OIDC_CLIENT_SECRET: SECRET,
  OIDC_AUTHZ: 'claims',
  OIDC_ALLOWED_GROUPS: 'g',
});

beforeEach(() => {
  resetAuth();
  resetOidcCache();
  user = { sub: 'u1', groups: ['g'], authTime: Math.floor(Date.now() / 1000) };
  tokenCalls = 0;
  revoked.length = 0;
});

/** The IdP URL and pre-login cookie from a start response (redirect or JSON). */
async function started(res: Response) {
  const loc = res.headers.get('location') ?? ((await res.clone().json()) as { url: string }).url;
  const u = new URL(loc);
  nonce = u.searchParams.get('nonce')!;
  return { state: u.searchParams.get('state')!, pending: setCookie(res, 'pdb_oidc')!.value, url: u };
}
async function finish(state: string, pending: string, session?: string, query = `code=c1&state=${state}`) {
  const cookies: Record<string, string> = { pdb_oidc: pending };
  if (session) cookies.pdb_session = session;
  const res = await callback(req(`/api/auth/oidc/callback?${query}`, { cookies }));
  return { location: res.headers.get('location')!, session: setCookie(res, 'pdb_session')?.value };
}
async function ssoLogin() {
  const s = await started(await oidcLogin(req('/api/auth/oidc/login?next=%2Ffiles')));
  return { ...s, ...(await finish(s.state, s.pending)) };
}

describe('callback: login', () => {
  beforeEach(() => Object.assign(process.env, SSO_ENV()));

  it('PKCE S256, state and nonce on the authorization request; a session after the callback', async () => {
    const s = await started(await oidcLogin(req('/api/auth/oidc/login')));
    expect(s.url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(s.url.searchParams.get('response_type')).toBe('code');
    expect(s.url.searchParams.get('redirect_uri')).toBe('http://localhost:3000/api/auth/oidc/callback');
    const r = await finish(s.state, s.pending);
    expect(r.location).toBe('/');
    expect(findSession(r.session)!.method).toBe('oidc');
    expect(tokenCalls).toBe(2); // code exchange + the admission refresh
  });

  it('the session gets auth_at from the IdP, never "now" when auth_time is missing', async () => {
    user.authTime = undefined;
    const r = await ssoLogin();
    expect(findSession(r.session)!.authAt).toBe(0);
  });

  it('replay, wrong state, no code: refused; a response without code or error is not even recorded', async () => {
    const s = await started(await oidcLogin(req('/api/auth/oidc/login')));
    expect((await finish(s.state, s.pending, undefined, `state=${s.state}`)).location).toBe('/login?error=signin_failed');
    expect(tokenCalls).toBe(0);
    expect((await finish(s.state, s.pending, undefined, `code=c&state=x${s.state}`)).location).toBe('/login?error=signin_failed');
    expect((await finish(s.state, s.pending)).location).toBe('/');
    expect((await finish(s.state, s.pending)).location).toBe('/login?error=signin_failed'); // replay
  });

  it('a request with a wrong or missing state does not cancel the sign-in in progress', async () => {
    const s = await started(await oidcLogin(req('/api/auth/oidc/login')));
    const res = await callback(req(`/api/auth/oidc/callback?code=x&state=forged`, { cookies: { pdb_oidc: s.pending } }));
    expect(res.headers.get('location')).toBe('/login?error=signin_failed');
    expect(setCookie(res, 'pdb_oidc')).toBeUndefined(); // not cleared
    expect((await finish(s.state, s.pending)).location).toBe('/');
  });

  it('a user outside the groups gets no session', async () => {
    user.groups = ['other'];
    const r = await ssoLogin();
    expect(r.location).toBe('/login?error=access_denied');
    expect(r.session).toBeUndefined();
  });
});

describe('callback: re-authentication (step-up)', () => {
  beforeEach(() => Object.assign(process.env, SSO_ENV()));

  it('same user, fresh auth_time: a new session ID with a fresh auth_at', async () => {
    const first = await ssoLogin();
    const s = await started(await reauth(req('/api/web-auth/reauth', { method: 'POST', headers: same, cookies: { pdb_session: first.session! } })));
    expect(s.url.searchParams.get('prompt')).toBe('login');
    expect(s.url.searchParams.get('max_age')).toBe('0');
    user.authTime = Math.floor(Date.now() / 1000);
    const r = await finish(s.state, s.pending, first.session);
    expect(r.location).toBe('/files?webAccess=reauthed');
    expect(r.session).not.toBe(first.session);
    expect(findSession(first.session)).toBeNull();
    expect(Date.now() - findSession(r.session)!.authAt).toBeLessThan(5_000);
  });

  it('another user, or no fresh auth_time: refused, session unchanged', async () => {
    const first = await ssoLogin();
    let s = await started(await reauth(req('/api/web-auth/reauth', { method: 'POST', headers: same, cookies: { pdb_session: first.session! } })));
    user.sub = 'u2';
    expect((await finish(s.state, s.pending, first.session)).location).toBe('/files?webAccess=reauth_failed');
    user.sub = 'u1';
    s = await started(await reauth(req('/api/web-auth/reauth', { method: 'POST', headers: same, cookies: { pdb_session: first.session! } })));
    user.authTime = Math.floor(Date.now() / 1000) - 3600;
    expect((await finish(s.state, s.pending, first.session)).location).toBe('/files?webAccess=reauth_failed');
    expect(findSession(first.session)).not.toBeNull();
  });

  it('the re-authentication is bound to the session that started it', async () => {
    const a = await ssoLogin();
    const b = await ssoLogin();
    const s = await started(await reauth(req('/api/web-auth/reauth', { method: 'POST', headers: same, cookies: { pdb_session: a.session! } })));
    expect((await finish(s.state, s.pending, b.session)).location).toBe('/files?webAccess=reauth_failed');
    // and a session that ended meanwhile cannot finish it
    const s2 = await started(await reauth(req('/api/web-auth/reauth', { method: 'POST', headers: same, cookies: { pdb_session: a.session! } })));
    deleteSession(a.session!);
    const r = await finish(s2.state, s2.pending, a.session);
    expect(r.location).toBe('/files?webAccess=reauth_failed');
    expect(r.session).toBeUndefined();
  });
});

describe('callback: test sign-in of a staged change', () => {
  const draft = () => ({ issuer: base, clientId: 'pdb', clientSecret: SECRET, publicUrl: 'http://localhost:3000', authz: 'claims', allowedGroups: ['g'] });
  async function stage() {
    const pw = setCookie(await setPw(req('/api/web-auth/password', { method: 'POST', headers: same, body: { password: PW } })), 'pdb_session')!.value;
    const res = await saveCfg(req('/api/web-auth/config', { method: 'POST', headers: same, body: { methods: ['oidc'], oidc: draft() }, cookies: { pdb_session: pw } }));
    const staged = ((await res.json()) as { staged: { id: string } }).staged;
    return { pw, staged };
  }

  it('commits through the staged config, ends the other sessions, signs this browser in', async () => {
    const { pw, staged } = await stage();
    const s = await started(await startTest(req('/api/web-auth/config/test', { method: 'POST', headers: same, body: { id: staged.id }, cookies: { pdb_session: pw } })));
    const r = await finish(s.state, s.pending, pw);
    expect(r.location).toBe('/files?webAccess=saved');
    expect((authConfig() as AuthConfigOk).methods).toEqual(['oidc']);
    expect(findSession(pw)).toBeNull();
    expect(findSession(r.session)!.method).toBe('oidc');
  });

  it('only the saving browser session can start or finish it; a session that ended meanwhile cannot', async () => {
    const { pw, staged } = await stage();
    const other = setCookie(await (await import('@/app/api/web-auth/login/route')).POST(req('/api/web-auth/login', { method: 'POST', headers: same, body: { password: PW } })), 'pdb_session')!.value;
    const refused = await startTest(req('/api/web-auth/config/test', { method: 'POST', headers: same, body: { id: staged.id }, cookies: { pdb_session: other } }));
    expect(refused.status).toBe(403);
    const s = await started(await startTest(req('/api/web-auth/config/test', { method: 'POST', headers: same, body: { id: staged.id }, cookies: { pdb_session: pw } })));
    expect((await finish(s.state, s.pending, other)).location).toBe('/files?webAccess=test_failed');
    deleteSession(pw);
    expect((await finish(s.state, s.pending, pw)).location).toMatch(/webAccess=(test_failed|signin_failed)/);
    expect((authConfig() as AuthConfigOk).methods).toEqual(['password']);
  });

  it('a denied test user changes nothing; discarding removes the staged change', async () => {
    const { pw, staged } = await stage();
    user.groups = ['nope'];
    const s = await started(await startTest(req('/api/web-auth/config/test', { method: 'POST', headers: same, body: { id: staged.id }, cookies: { pdb_session: pw } })));
    expect((await finish(s.state, s.pending, pw)).location).toBe('/files?webAccess=access_denied');
    expect((authConfig() as AuthConfigOk).methods).toEqual(['password']);
    expect(findSession(pw)).not.toBeNull();
    const d = await discardCfg(req('/api/web-auth/config', { method: 'DELETE', headers: same, cookies: { pdb_session: pw } }));
    expect(d.status).toBe(200);
    const f = readAuthFile();
    expect(f !== 'damaged' && f?.staged).toBeFalsy();
  });
});

describe('round 2: revocation and staged changes', () => {
  const draft = () => ({ issuer: base, clientId: 'pdb', clientSecret: SECRET, publicUrl: 'http://localhost:3000', authz: 'claims', allowedGroups: ['g'] });

  async function ssoOnlyOwner() {
    const pw = setCookie(await setPw(req('/api/web-auth/password', { method: 'POST', headers: same, body: { password: PW } })), 'pdb_session')!.value;
    const res = await saveCfg(req('/api/web-auth/config', { method: 'POST', headers: same, body: { methods: ['oidc'], oidc: draft() }, cookies: { pdb_session: pw } }));
    const staged = ((await res.json()) as { staged: { id: string } }).staged;
    const s = await started(await startTest(req('/api/web-auth/config/test', { method: 'POST', headers: same, body: { id: staged.id }, cookies: { pdb_session: pw } })));
    return (await finish(s.state, s.pending, pw)).session!;
  }

  it('setting a first password from SSO-only keeps the owner signed in (token not revoked), revokes the others', async () => {
    const owner = await ssoOnlyOwner();
    const other = (await ssoLogin()).session!;
    const ownerToken = refreshTokenOf(findSession(owner)!.id)!;
    const otherToken = refreshTokenOf(findSession(other)!.id)!;
    const r = await setPw(req('/api/web-auth/password', { method: 'POST', headers: same, body: { password: PW }, cookies: { pdb_session: owner } }));
    expect(r.status).toBe(200);
    const moved = setCookie(r, 'pdb_session')!.value;
    expect(refreshTokenOf(findSession(moved)!.id)).toBe(ownerToken);
    await new Promise((x) => setTimeout(x, 200)); // revocation runs in the background
    expect(revoked).toContain(otherToken);
    expect(revoked).not.toContain(ownerToken);
  });

  it('only the browser that staged a change can discard it', async () => {
    const pw = setCookie(await setPw(req('/api/web-auth/password', { method: 'POST', headers: same, body: { password: PW } })), 'pdb_session')!.value;
    await saveCfg(req('/api/web-auth/config', { method: 'POST', headers: same, body: { methods: ['oidc', 'password'], oidc: draft() }, cookies: { pdb_session: pw } }));
    const other = setCookie(await (await import('@/app/api/web-auth/login/route')).POST(req('/api/web-auth/login', { method: 'POST', headers: same, body: { password: PW } })), 'pdb_session')!.value;
    expect((await discardCfg(req('/api/web-auth/config', { method: 'DELETE', headers: same, cookies: { pdb_session: other } }))).status).toBe(403);
    expect((await discardCfg(req('/api/web-auth/config', { method: 'DELETE', headers: same, cookies: { pdb_session: pw } }))).status).toBe(200);
  });
});
