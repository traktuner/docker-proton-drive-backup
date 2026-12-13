import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseAuthConfig, type AuthConfigOk } from '@/server/auth-config';
import { admit, completeAuthorization, resetOidcCache, startAuthorization } from '@/server/oidc';
import { claimState, openPending, sealPending } from '@/server/web-session';
import { checkBasicHeader, checkPassword, loginRetryAfterMs, recordLoginResult, resetThrottle } from '@/server/web-auth';
import { basic } from './helpers';

/**
 * A minimal fake IdP on 127.0.0.1 (discovery, JWKS, token endpoint) whose token
 * endpoint returns whatever ID token the test prepares. Proves that the library is
 * set up to verify the JWS signature against the JWKS (enableNonRepudiationChecks),
 * and that alg=none, HS256 with the client secret, wrong aud and wrong nonce fail.
 */

const SECRET = crypto.randomUUID();
const good = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const evil = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const b64 = (x: object | Buffer) => (Buffer.isBuffer(x) ? x : Buffer.from(JSON.stringify(x))).toString('base64url');

let base = '';
let nextIdToken: (nonce: string) => string = () => '';
let refreshIdToken: (() => string | undefined) | null = null;
let lastNonce = '';
let server: http.Server;

function jwt(header: object, claims: object, sign: (input: string) => Buffer | string) {
  const input = `${b64(header)}.${b64(claims)}`;
  const sig = sign(input);
  return `${input}.${typeof sig === 'string' ? sig : sig.toString('base64url')}`;
}
const rs256 = (key: crypto.KeyObject) => (input: string) => crypto.sign('RSA-SHA256', Buffer.from(input), key);
const claims = (over: object = {}) => {
  const now = Math.floor(Date.now() / 1000);
  return { iss: base, aud: 'pdb', sub: 'u1', iat: now, exp: now + 300, nonce: lastNonce, groups: ['/backup-admins'], name: 'Ann', ...over };
};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const send = (code: number, body: object) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/.well-known/openid-configuration') {
      return send(200, {
        issuer: base,
        authorization_endpoint: `${base}/auth`,
        token_endpoint: `${base}/token`,
        jwks_uri: `${base}/jwks`,
        response_types_supported: ['code'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (req.url === '/jwks') return send(200, { keys: [{ ...good.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] });
    if (req.url === '/token') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const p = new URLSearchParams(body);
        if (p.get('grant_type') === 'refresh_token') {
          const id = refreshIdToken?.();
          return send(200, { access_token: 'at2', token_type: 'Bearer', expires_in: 300, refresh_token: 'rt2', ...(id ? { id_token: id } : {}) });
        }
        send(200, { access_token: 'at', token_type: 'Bearer', expires_in: 300, refresh_token: 'rt', id_token: nextIdToken(lastNonce) });
      });
      return;
    }
    send(404, {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  resetOidcCache();
  refreshIdToken = null;
});

const settings = () => {
  const c = parseAuthConfig(
    { AUTH_METHODS: 'oidc', OIDC_ISSUER: base, OIDC_CLIENT_ID: 'pdb', OIDC_CLIENT_SECRET: SECRET, OIDC_AUTHZ: 'claims', OIDC_ALLOWED_GROUPS: 'backup-admins', PUBLIC_URL: 'http://localhost:3000' },
    'env',
  ) as AuthConfigOk;
  return c.oidc!;
};

async function flow(makeToken: () => string) {
  const o = settings();
  const s = await startAuthorization(o);
  lastNonce = s.nonce;
  nextIdToken = makeToken;
  return completeAuthorization(o, `?code=abc&state=${s.state}`, s);
}

describe('ID token validation', () => {
  it('accepts a token signed with the JWKS key', async () => {
    const who = await flow(() => jwt({ alg: 'RS256', kid: 'k1' }, claims(), rs256(good.privateKey)));
    expect(who.sub).toBe('u1');
    expect(who.refreshToken).toBe('rt');
  });
  it('rejects a token signed with another key (same kid)', async () => {
    await expect(flow(() => jwt({ alg: 'RS256', kid: 'k1' }, claims(), rs256(evil.privateKey)))).rejects.toThrow();
  });
  it('rejects alg=none', async () => {
    await expect(flow(() => jwt({ alg: 'none' }, claims(), () => ''))).rejects.toThrow();
  });
  it('rejects HS256 signed with the client secret', async () => {
    await expect(flow(() => jwt({ alg: 'HS256' }, claims(), (i) => crypto.createHmac('sha256', SECRET).update(i).digest()))).rejects.toThrow();
  });
  it('rejects a wrong audience, issuer, nonce or an expired token', async () => {
    const sign = rs256(good.privateKey);
    await expect(flow(() => jwt({ alg: 'RS256', kid: 'k1' }, claims({ aud: 'other' }), sign))).rejects.toThrow();
    await expect(flow(() => jwt({ alg: 'RS256', kid: 'k1' }, claims({ iss: 'https://evil.example' }), sign))).rejects.toThrow();
    await expect(flow(() => jwt({ alg: 'RS256', kid: 'k1' }, claims({ nonce: 'x' }), sign))).rejects.toThrow();
    await expect(flow(() => jwt({ alg: 'RS256', kid: 'k1' }, claims({ exp: 1000, iat: 900 }), sign))).rejects.toThrow();
  });
});

describe('admit: one refresh at sign-in with the re-check rules', () => {
  const signGood = (over: object = {}) => jwt({ alg: 'RS256', kid: 'k1' }, claims(over), rs256(good.privateKey));
  it('admits when the refresh returns an ID token that still allows access', async () => {
    const who = await flow(() => signGood());
    refreshIdToken = () => signGood({ nonce: undefined });
    const a = await admit(settings(), who);
    expect(a.ok).toBe(true);
  });
  it('refuses when the refresh returns no ID token but groups are checked (re-check could not work)', async () => {
    const who = await flow(() => signGood());
    refreshIdToken = () => undefined;
    const a = await admit(settings(), who);
    expect(a.ok === false && a.code).toBe('recheck_unsupported');
  });
  it('refuses a refreshed ID token with a forged signature', async () => {
    const who = await flow(() => signGood());
    refreshIdToken = () => jwt({ alg: 'RS256', kid: 'k1' }, { ...claims(), nonce: undefined }, rs256(evil.privateKey));
    const a = await admit(settings(), who);
    expect(a.ok).toBe(false);
  });
  it('refuses a user outside the allowed groups before any refresh', async () => {
    const who = await flow(() => signGood({ groups: ['/others'] }));
    const a = await admit(settings(), who);
    expect(a.ok === false && a.code).toBe('access_denied');
  });
});

describe('pre-login cookie', () => {
  const STATE = `state-${crypto.randomUUID()}`;
  const p = { kind: 'login' as const, state: STATE, nonce: 'n', verifier: 'v', returnTo: '/', by: null, stagedId: null, stagedHash: null, baseHash: null };
  it('round-trips, and rejects tampering and age', () => {
    const c = sealPending(p);
    expect(openPending(c)?.state).toBe(STATE);
    expect(c).not.toContain(STATE); // encrypted, not just signed
    expect(c).not.toContain(Buffer.from(STATE).toString('base64url').slice(0, 20));
    const parts = c.split('.');
    const body = Buffer.from(parts[2], 'base64url');
    body[0] ^= 1;
    expect(openPending([parts[0], parts[1], body.toString('base64url')].join('.'))).toBeNull();
    expect(openPending(c, Date.now() + 11 * 60_000)).toBeNull();
    expect(openPending('a.b.c')).toBeNull();
    expect(openPending(undefined)).toBeNull();
  });
  it('a state can be used once', () => {
    const s = crypto.randomUUID();
    expect(claimState(s)).toBe(true);
    expect(claimState(s)).toBe(false);
  });
});

describe('throttling', () => {
  const PW = crypto.randomUUID();
  const cfg = parseAuthConfig({ WEB_PASSWORD: PW }, 'env') as AuthConfigOk;
  beforeEach(resetThrottle);
  it('a script with a wrong Basic password cannot lock the sign-in form', () => {
    for (let i = 0; i < 50; i++) checkBasicHeader(cfg, basic('x', `wrong-${i}`), `10.0.0.${i % 250}`, 'cred');
    expect(loginRetryAfterMs('10.9.9.9')).toBe(0); // the form's buckets are untouched
    expect(checkPassword(cfg, PW)).toBe(true);
  });
  it('the global form wait is capped at 30 s', () => {
    const now = Date.now();
    for (let i = 0; i < 60; i++) recordLoginResult(`1.2.3.${i}`, false, now);
    expect(loginRetryAfterMs('9.9.9.9', now)).toBeLessThanOrEqual(30_000);
    expect(loginRetryAfterMs('9.9.9.9', now)).toBeGreaterThan(0);
  });
});
