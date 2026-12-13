import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authConfig, envManaged, parseAuthConfig, parseDuration, type AuthConfigOk, type Values } from '@/server/auth-config';
import { authFile, writeAuthFile } from '@/server/web-auth-file';
import { hashPassword } from '@/server/web-auth';

// Random per run: no credential-like literals for secret scanners.
const SECRET = crypto.randomUUID();
const PW = crypto.randomUUID();

const OIDC: Values = {
  OIDC_ISSUER: 'https://sso.example.com/realms/home',
  OIDC_CLIENT_ID: 'pdb',
  OIDC_CLIENT_SECRET: SECRET,
  OIDC_AUTHZ: 'claims',
  OIDC_ALLOWED_GROUPS: 'backup-admins',
  PUBLIC_URL: 'https://backup.example.com',
};
const env = (v: Values) => parseAuthConfig(v, 'env');
const ok = (c: ReturnType<typeof env>) => {
  if (c.status !== 'ok') throw new Error(`expected ok, got ${c.errors.join('; ')}`);
  return c as AuthConfigOk;
};
const errs = (c: ReturnType<typeof env>) => (c.status === 'error' ? c.errors.join(' | ') : '');

describe('AUTH_METHODS decision table', () => {
  it('nothing set: open (#110 default)', () => {
    const c = ok(parseAuthConfig({}, 'none'));
    expect(c.methods).toEqual([]);
  });

  it('WEB_PASSWORD alone: password from env', () => {
    const c = ok(env({ WEB_PASSWORD: PW }));
    expect(c.methods).toEqual(['password']);
    expect(c.password).toEqual({ kind: 'env', value: PW });
  });

  it('OIDC_* without AUTH_METHODS: config error, never open', () => {
    const c = env({ ...OIDC });
    expect(c.status).toBe('error');
    expect(errs(c)).toMatch(/AUTH_METHODS is missing/);
    // even a single stray OIDC variable
    expect(env({ OIDC_ISSUER: OIDC.OIDC_ISSUER }).status).toBe('error');
  });

  it('password: needs WEB_PASSWORD', () => {
    expect(errs(env({ AUTH_METHODS: 'password' }))).toMatch(/WEB_PASSWORD is missing/);
    expect(ok(env({ AUTH_METHODS: 'password', WEB_PASSWORD: PW })).methods).toEqual(['password']);
  });

  it('oidc: SSO only, WEB_PASSWORD ignored with a warning', () => {
    const c = ok(env({ AUTH_METHODS: 'oidc', ...OIDC, WEB_PASSWORD: PW }));
    expect(c.methods).toEqual(['oidc']);
    expect(c.password).toBeNull();
    expect(c.warnings.join()).toMatch(/WEB_PASSWORD is ignored/);
    expect(c.oidc?.redirectUri).toBe('https://backup.example.com/api/auth/oidc/callback');
  });

  it('password,oidc in any order, needs WEB_PASSWORD', () => {
    expect(ok(env({ AUTH_METHODS: 'oidc, password', ...OIDC, WEB_PASSWORD: PW })).methods).toEqual(['oidc', 'password']);
    expect(errs(env({ AUTH_METHODS: 'password,oidc', ...OIDC }))).toMatch(/WEB_PASSWORD is missing/);
  });

  it('unknown or empty-element values are errors', () => {
    for (const v of ['sso', 'none', 'password,foo', 'open', ',', 'password,']) expect(env({ AUTH_METHODS: v, WEB_PASSWORD: PW }).status, v).toBe('error');
  });

  it('empty AUTH_METHODS counts as unset', () => {
    expect(ok(env({ AUTH_METHODS: '  ', WEB_PASSWORD: PW })).methods).toEqual(['password']);
  });
});

describe('OIDC settings: fail closed', () => {
  const base = { AUTH_METHODS: 'oidc', ...OIDC };
  it.each([
    ['OIDC_ISSUER', /OIDC_ISSUER is missing/],
    ['OIDC_CLIENT_ID', /OIDC_CLIENT_ID is missing/],
    ['OIDC_CLIENT_SECRET', /OIDC_CLIENT_SECRET is missing/],
    ['PUBLIC_URL', /PUBLIC_URL is missing/],
    ['OIDC_AUTHZ', /OIDC_AUTHZ is missing/],
  ])('missing %s', (key, re) => {
    const v: Values = { ...base };
    delete v[key];
    const c = env(v);
    expect(c.status).toBe('error');
    expect(errs(c)).toMatch(re);
    expect(errs(c)).not.toContain(SECRET);
  });

  it('claims mode needs an allow-list; idp mode does not', () => {
    expect(errs(env({ ...base, OIDC_ALLOWED_GROUPS: '' }))).toMatch(/OIDC_ALLOWED_GROUPS or OIDC_ALLOWED_ROLES must be set/);
    expect(ok(env({ ...base, OIDC_ALLOWED_GROUPS: '', OIDC_AUTHZ: 'idp' })).oidc?.authz).toBe('idp');
    expect(ok(env({ ...base, OIDC_ALLOWED_GROUPS: '', OIDC_ALLOWED_ROLES: 'pdb-user' })).oidc?.allowedRoles).toEqual(['pdb-user']);
    expect(env({ ...base, OIDC_AUTHZ: 'all' }).status).toBe('error');
  });

  it('there is no "allow all users" switch (and unknown names are errors)', () => {
    const c = env({ ...base, OIDC_AUTHZ: undefined, OIDC_ALLOW_ALL_USERS: 'true' });
    expect(errs(c)).toMatch(/OIDC_ALLOW_ALL_USERS is not a known setting/);
  });

  it('typos in auth names fail closed instead of being ignored', () => {
    expect(errs(env({ AUTH_METHOD: 'oidc' }))).toMatch(/AUTH_METHOD is not a known setting/);
    expect(errs(env({ ...base, OIDC_ISUER: 'x' }))).toMatch(/OIDC_ISUER/);
    expect(errs(parseAuthConfig({ WEB_SESSION_SSO_MAXX: '1h' }, 'none'))).toMatch(/WEB_SESSION_SSO_MAXX/);
  });

  it('Kubernetes service links (Services named auth, oidc, web-session) are ignored', () => {
    const links = {
      OIDC_SERVICE_HOST: '10.0.0.1',
      OIDC_SERVICE_PORT: '8080',
      OIDC_SERVICE_PORT_HTTP: '8080',
      OIDC_PORT: 'tcp://10.0.0.1:8080',
      OIDC_PORT_8080_TCP: 'tcp://10.0.0.1:8080',
      OIDC_PORT_8080_TCP_ADDR: '10.0.0.1',
      AUTH_SERVICE_HOST: '10.0.0.2',
      AUTH_PORT: 'tcp://10.0.0.2:80',
      WEB_SESSION_SERVICE_HOST: '10.0.0.3',
      WEB_SESSION_PORT_6379_TCP_PORT: '6379',
    };
    // alone: still "open", not an env config and not an error
    expect(ok(parseAuthConfig(links, 'none')).methods).toEqual([]);
    expect(envManaged(links)).toBe(false);
    // next to a real config: no effect
    expect(ok(env({ ...base, ...links })).methods).toEqual(['oidc']);
    expect(ok(env({ WEB_PASSWORD: PW, ...links })).methods).toEqual(['password']);
  });

  it('offline_access is refused (offline tokens survive a sign-out at the IdP)', () => {
    expect(errs(env({ ...base, OIDC_SCOPES: 'openid offline_access' }))).toMatch(/offline_access/);
  });

  it('idp mode without allow-lists: SSO sessions at most 12h, with a warning', () => {
    const idp = { ...base, OIDC_AUTHZ: 'idp', OIDC_ALLOWED_GROUPS: undefined };
    expect(ok(env(idp)).warnings.join()).toMatch(/does not end a session/);
    expect(errs(env({ ...idp, WEB_SESSION_SSO_MAX: '13h' }))).toMatch(/at most 12h/);
    expect(ok(env({ ...idp, OIDC_ALLOWED_GROUPS: 'g', WEB_SESSION_SSO_MAX: '7d' })).warnings).toEqual([]);
  });

  it('https only, except loopback', () => {
    expect(errs(env({ ...base, OIDC_ISSUER: 'http://sso.example.com/realms/home' }))).toMatch(/OIDC_ISSUER must use https/);
    expect(errs(env({ ...base, PUBLIC_URL: 'http://backup.lan:3000' }))).toMatch(/PUBLIC_URL must use https/);
    expect(ok(env({ ...base, OIDC_ISSUER: 'http://127.0.0.1:8080/realms/t', PUBLIC_URL: 'http://localhost:3000' })).publicUrl).toBe('http://localhost:3000');
    expect(env({ ...base, PUBLIC_URL: 'https://backup.example.com/sub' }).status).toBe('error');
    expect(env({ ...base, PUBLIC_URL: 'https://u:p@backup.example.com' }).status).toBe('error');
    expect(env({ ...base, OIDC_ISSUER: 'https://sso.example.com/realms/home?x=1' }).status).toBe('error');
  });

  it('client secret: exactly one of value and file', () => {
    const dir = fs.mkdtempSync(path.join((globalThis as unknown as { __TEST_DIR__: string }).__TEST_DIR__, 's-'));
    const file = path.join(dir, 'secret');
    fs.writeFileSync(file, `${SECRET}\n`);
    const fromFile = ok(env({ ...base, OIDC_CLIENT_SECRET: undefined, OIDC_CLIENT_SECRET_FILE: file }));
    expect(fromFile.oidc?.clientSecret).toBe(SECRET);
    expect(errs(env({ ...base, OIDC_CLIENT_SECRET_FILE: file }))).toMatch(/both set/);
    expect(errs(env({ ...base, OIDC_CLIENT_SECRET: undefined, OIDC_CLIENT_SECRET_FILE: path.join(dir, 'nope') }))).toMatch(/cannot be read/);
  });

  it('rejects HS*, none and unknown ID token algs', () => {
    for (const alg of ['HS256', 'none', 'foo']) expect(env({ ...base, OIDC_ID_TOKEN_ALG: alg }).status, alg).toBe('error');
    expect(ok(env({ ...base, OIDC_ID_TOKEN_ALG: 'ES256' })).oidc?.idTokenAlg).toBe('ES256');
    expect(ok(env(base)).oidc?.idTokenAlg).toBeNull(); // default: the IdP's advertised asymmetric algs
  });

  it('auto-redirect only with SSO alone', () => {
    expect(ok(env({ ...base, OIDC_AUTO_REDIRECT: 'true' })).oidc?.autoRedirect).toBe(true);
    expect(errs(env({ ...base, AUTH_METHODS: 'password,oidc', WEB_PASSWORD: PW, OIDC_AUTO_REDIRECT: 'true' }))).toMatch(/OIDC_AUTO_REDIRECT/);
    expect(env({ ...base, OIDC_AUTO_REDIRECT: 'maybe' }).status).toBe('error');
  });

  it('scopes must include openid; claim paths are validated', () => {
    expect(env({ ...base, OIDC_SCOPES: 'profile email' }).status).toBe('error');
    expect(env({ ...base, OIDC_GROUPS_CLAIM: 'a..b' }).status).toBe('error');
    const c = ok(env({ ...base, OIDC_ROLES_CLAIM: 'resource_access.my.client.roles' }));
    expect(c.oidc?.rolesClaims).toEqual([['resource_access', 'my', 'client', 'roles']]);
    // default role paths keep a client ID with dots intact
    expect(ok(env({ ...base, OIDC_CLIENT_ID: 'pdb.example.com' })).oidc?.rolesClaims).toEqual([
      ['realm_access', 'roles'],
      ['resource_access', 'pdb.example.com', 'roles'],
    ]);
  });
});

describe('session limits', () => {
  it('defaults: password 24h/7d, SSO 1h/12h, re-check 5m', () => {
    const c = ok(parseAuthConfig({}, 'none'));
    expect(c.sessions).toEqual({
      password: { idleMs: 24 * 3_600_000, maxMs: 7 * 86_400_000 },
      oidc: { idleMs: 3_600_000, maxMs: 12 * 3_600_000, recheckMs: 300_000 },
    });
  });
  it('bounds: idle >= 5m, max <= 30d, idle <= max, re-check 1m..1h', () => {
    expect(parseAuthConfig({ WEB_SESSION_PASSWORD_IDLE: '4m' }, 'none').status).toBe('error');
    expect(parseAuthConfig({ WEB_SESSION_PASSWORD_MAX: '31d' }, 'none').status).toBe('error');
    expect(parseAuthConfig({ WEB_SESSION_SSO_IDLE: '13h' }, 'none').status).toBe('error');
    expect(parseAuthConfig({ WEB_SESSION_SSO_RECHECK: '30s' }, 'none').status).toBe('error');
    expect(parseAuthConfig({ WEB_SESSION_SSO_RECHECK: 'soon' }, 'none').status).toBe('error');
    expect(ok(parseAuthConfig({ WEB_SESSION_SSO_MAX: '30d', WEB_SESSION_SSO_IDLE: '5m' }, 'none')).sessions.oidc.maxMs).toBe(30 * 86_400_000);
  });
  it('parses durations', () => {
    expect(parseDuration('90')).toBe(90_000);
    expect(parseDuration('15m')).toBe(900_000);
    expect(parseDuration('7D')).toBe(7 * 86_400_000);
    expect(parseDuration('1.5h')).toBeNull();
    expect(parseDuration('-1m')).toBeNull();
  });
});

describe('source precedence (env vs. web-auth.json)', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    fs.rmSync(authFile(), { force: true });
    for (const k of Object.keys(process.env)) if (/^(AUTH_|WEB_|OIDC_|PUBLIC_URL)/.test(k)) delete process.env[k];
  });
  afterEach(() => {
    process.env = { ...saved };
    fs.rmSync(authFile(), { force: true });
  });

  it('a #110 file (v1) reads as password only', () => {
    fs.writeFileSync(authFile(), JSON.stringify({ v: 1, secret: 'x'.repeat(43), hash: hashPassword(PW) }), { mode: 0o600 });
    const c = ok(authConfig());
    expect(c.source).toBe('file');
    expect(c.methods).toEqual(['password']);
  });

  it('any auth env var makes env the source and the file is ignored', () => {
    writeAuthFile({ v: 2, hash: hashPassword(PW), methods: ['password'] });
    for (const [k, v] of [
      ['WEB_PASSWORD', crypto.randomUUID()],
      ['AUTH_METHODS', 'password'],
      ['OIDC_ISSUER', OIDC.OIDC_ISSUER],
    ] as const) {
      process.env[k] = v;
      expect(envManaged()).toBe(true);
      const c = authConfig();
      expect(c.source, k).toBe('env');
      if (c.status === 'ok') expect(c.password?.kind).toBe('env'); // never the file's hash
      delete process.env[k];
    }
    expect(envManaged()).toBe(false);
  });

  it('PUBLIC_URL and WEB_SESSION_* alone do not make env the source', () => {
    process.env.PUBLIC_URL = 'https://backup.example.com';
    process.env.WEB_SESSION_PASSWORD_IDLE = '1h';
    expect(envManaged()).toBe(false);
    const c = ok(authConfig());
    expect(c.source).toBe('none');
    expect(c.envFixed.sort()).toEqual(['PUBLIC_URL', 'WEB_SESSION_PASSWORD_IDLE']);
    expect(c.sessions.password.idleMs).toBe(3_600_000);
  });

  it('a damaged file locks everything', () => {
    fs.writeFileSync(authFile(), '{not json');
    const c = authConfig();
    expect(c.status).toBe('error');
    expect(c.status === 'error' && c.damaged).toBe(true);
    fs.writeFileSync(authFile(), JSON.stringify({ v: 2, hash: null, methods: ['root'] }));
    expect(authConfig().status).toBe('error');
    // v2 without a method list is damage, never "open"
    fs.writeFileSync(authFile(), JSON.stringify({ v: 2, hash: null, oidc: null }));
    expect(authConfig().status).toBe('error');
  });

  it('an unreadable data dir (EACCES) locks instead of meaning "no file, open"', () => {
    const root = fs.mkdtempSync(path.join((globalThis as unknown as { __TEST_DIR__: string }).__TEST_DIR__, 'locked-'));
    const inner = path.join(root, 'inner');
    fs.mkdirSync(inner);
    const saved = process.env.DB_PATH;
    process.env.DB_PATH = path.join(inner, 'backup.db');
    fs.chmodSync(root, 0o000);
    try {
      const c = authConfig();
      expect(c.status).toBe('error');
    } finally {
      fs.chmodSync(root, 0o700);
      process.env.DB_PATH = saved;
    }
  });

  it('WEB_SESSION_* typos in env are errors with a Settings file too', () => {
    writeAuthFile({ v: 2, hash: hashPassword(PW), methods: ['password'] });
    process.env.WEB_SESSION_SSO_IDEL = '5m';
    const c = authConfig();
    expect(c.status === 'error' && c.errors.join()).toMatch(/WEB_SESSION_SSO_IDEL/);
  });

  it('a dormant SSO block in the file (SSO not a method) has no effect, PUBLIC_URL included', () => {
    writeAuthFile({
      v: 2,
      hash: hashPassword(PW),
      methods: ['password'],
      oidc: { issuer: 'not a url', clientId: 'x', clientSecret: 'y', publicUrl: 'https://evil.example', authz: 'idp' },
    });
    const c = ok(authConfig());
    expect(c.publicUrl).toBeNull();
    expect(c.oidc).toBeNull();
  });

  it('picks up file changes without a restart', () => {
    expect(ok(authConfig()).methods).toEqual([]);
    writeAuthFile({ v: 2, hash: hashPassword(PW), methods: ['password'] });
    expect(ok(authConfig()).methods).toEqual(['password']);
  });
});
