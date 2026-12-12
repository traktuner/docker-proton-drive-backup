import crypto from 'node:crypto';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { proxy } from '@/proxy';
import { GET as access } from '@/app/api/web-auth/access/route';
import { GET as status } from '@/app/api/web-auth/route';
import { POST as saveCfg } from '@/app/api/web-auth/config/route';
import { POST as setPw, DELETE as removePw } from '@/app/api/web-auth/password/route';
import { POST as login } from '@/app/api/web-auth/login/route';
import { POST as discover } from '@/app/api/web-auth/oidc/discover/route';
import { authConfig, credentialFingerprint, parseAuthConfig, type AuthConfigOk, type Values } from '@/server/auth-config';
import { authFile, readAuthFile } from '@/server/web-auth-file';
import { commitStaged as commitWith, planChange, stagedForTest } from '@/server/web-access-admin';
import { createSession, findSession, sessionCount } from '@/server/web-session';
import { passes, req, resetAuth, setCookie } from './helpers';

const PW = crypto.randomUUID();
const SECRET = crypto.randomUUID();
const SECRET2 = crypto.randomUUID();
const same = { 'sec-fetch-site': 'same-origin' };
const DRAFT = {
  issuer: 'https://sso.example.com/realms/home',
  clientId: 'pdb',
  clientSecret: SECRET,
  publicUrl: 'http://localhost:3000',
  authz: 'claims',
  allowedGroups: ['backup-admins'],
};
const who: { sub: string; name: string; claims: Record<string, unknown>; refreshToken: string | null; authTime: number | null } = { sub: 'u1', name: 'Admin', claims: { sub: 'u1', groups: ['/backup-admins'] }, refreshToken: null, authTime: null };

/** What the callback does: commit exactly the change the test sign-in was started for. */
function commitStaged(stagedId: string, callerId: string | null, w = who) {
  const t = stagedForTest(stagedId, callerId);
  return commitWith({ stagedId, stagedHash: t.stagedHash, baseHash: t.baseHash }, callerId, w);
}

const call = async (fn: (r: ReturnType<typeof req>) => Promise<Response>, path: string, method: string, body: unknown, cookie?: string) => {
  const res = await fn(req(path, { method, headers: same, body, cookies: cookie ? { pdb_session: cookie } : undefined }));
  return { res, json: (await res.json()) as Record<string, unknown>, cookie: setCookie(res, 'pdb_session')?.value };
};

beforeEach(resetAuth);
afterEach(resetAuth);

describe('planChange: the lockout guard', () => {
  const cfg = (v: Values, hash: string | null = null) => {
    const c = parseAuthConfig(v, 'file', { filePassword: hash });
    if (c.status !== 'ok') throw new Error(c.errors.join());
    return c as AuthConfigOk;
  };
  const sso = { OIDC_ISSUER: DRAFT.issuer, OIDC_CLIENT_ID: 'pdb', OIDC_CLIENT_SECRET: SECRET, OIDC_AUTHZ: 'idp', PUBLIC_URL: 'https://b.example.com' };
  const h = 'scrypt$32768$8$1$x$y';
  const open = cfg({});
  const pw = cfg({ AUTH_METHODS: 'password' }, h);
  const ssoOnly = cfg({ AUTH_METHODS: 'oidc', ...sso });
  const both = cfg({ AUTH_METHODS: 'oidc,password', ...sso }, h);

  it('turning SSO on needs a test sign-in through the new config', () => {
    expect(planChange(open, ssoOnly)).toEqual({ kind: 'test', via: 'staged' });
    expect(planChange(pw, both)).toEqual({ kind: 'test', via: 'staged' });
    expect(planChange(pw, ssoOnly)).toEqual({ kind: 'test', via: 'staged' });
  });
  it('dropping the password while SSO stays needs a test sign-in', () => {
    expect(planChange(both, ssoOnly)).toEqual({ kind: 'test', via: 'staged' });
  });
  it('any change of issuer, client, secret or access rules needs a new test sign-in', () => {
    for (const change of [
      { OIDC_ISSUER: 'https://other.example.com/realms/x' },
      { OIDC_CLIENT_ID: 'other' },
      { OIDC_CLIENT_SECRET: SECRET2 },
      { OIDC_AUTHZ: 'claims', OIDC_ALLOWED_GROUPS: 'g' },
      { OIDC_ALLOWED_GROUPS: 'extra' },
      { PUBLIC_URL: 'https://c.example.com' },
    ]) {
      expect(planChange(ssoOnly, cfg({ AUTH_METHODS: 'oidc', ...sso, ...change })), JSON.stringify(change)).toEqual({ kind: 'test', via: 'staged' });
    }
  });
  it('cosmetic SSO changes and adding a password fallback apply directly', () => {
    expect(planChange(ssoOnly, cfg({ AUTH_METHODS: 'oidc', ...sso, OIDC_BUTTON_LABEL: 'Keycloak', OIDC_IDP_LOGOUT: 'false' }))).toEqual({ kind: 'direct' });
    expect(planChange(ssoOnly, both)).toEqual({ kind: 'direct' });
  });
  it('leaving SSO for the password needs the password; turning everything off needs proof', () => {
    expect(planChange(both, pw)).toEqual({ kind: 'password-proof' });
    expect(planChange(pw, open)).toEqual({ kind: 'password-proof' });
    expect(planChange(ssoOnly, open)).toEqual({ kind: 'test', via: 'active' });
  });
});

describe('Settings: env precedence', () => {
  it('an old web-auth.json with env set: file ignored, UI read-only, writes 403', async () => {
    fs.writeFileSync(authFile(), JSON.stringify({ v: 1, secret: 'x'.repeat(43), hash: null }), { mode: 0o600 });
    const fileBefore = fs.readFileSync(authFile(), 'utf8');
    Object.assign(process.env, { WEB_PASSWORD: PW });
    const token = setCookie(await login(req('/api/web-auth/login', { method: 'POST', headers: same, body: { password: PW } })), 'pdb_session')!.value;
    const a = (await call(access, '/api/web-auth/access', 'GET', undefined, token)).json;
    expect(a.managedByEnv).toBe(true);
    expect(a.form).toBeNull();
    for (const [fn, path, method, body] of [
      [setPw, '/api/web-auth/password', 'POST', { password: crypto.randomUUID(), current: PW }],
      [removePw, '/api/web-auth/password', 'DELETE', { current: PW }],
      [saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc'], oidc: DRAFT }],
    ] as const) {
      const r = await call(fn as never, path, method, body, token);
      expect(r.res.status, `${method} ${path}`).toBe(403);
    }
    expect(fs.readFileSync(authFile(), 'utf8')).toBe(fileBefore);
  });
});

describe('Settings: UI configuration', () => {
  it('the #110 flow still works: set a password in an open install, stays signed in', async () => {
    const r = await call(setPw, '/api/web-auth/password', 'POST', { password: PW });
    expect(r.res.status).toBe(200);
    expect(r.cookie).toBeTruthy();
    expect(fs.statSync(authFile()).mode & 0o077).toBe(0);
    expect(fs.readFileSync(authFile(), 'utf8')).not.toContain(PW);
    expect(passes(await proxy(req('/files', { cookies: { pdb_session: r.cookie! } })))).toBe(true);
  });

  it('saving SSO stages it; nothing changes until the test sign-in; the secret is never returned', async () => {
    const pwSession = (await call(setPw, '/api/web-auth/password', 'POST', { password: PW })).cookie!;
    const r = await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc', 'password'], oidc: DRAFT }, pwSession);
    expect(r.res.status).toBe(200);
    expect(r.json.staged).toBeTruthy();
    expect(JSON.stringify(r.json)).not.toContain(SECRET);
    expect((authConfig() as AuthConfigOk).methods).toEqual(['password']); // still the old config
    const a = await call(access, '/api/web-auth/access', 'GET', undefined, pwSession);
    expect(JSON.stringify(a.json)).not.toContain(SECRET);
    expect((a.json.form as { oidc: { clientSecretSet: boolean } }).oidc.clientSecretSet).toBe(true);
    const pub = await (await status(req('/api/web-auth'))).text();
    expect(pub).not.toContain(SECRET);
    expect(pub).not.toContain('sso.example.com');
    // file holds it, 0600
    expect(fs.readFileSync(authFile(), 'utf8')).toContain(SECRET);
    expect(fs.statSync(authFile()).mode & 0o077).toBe(0);
  });

  it('the staged change is bound to the browser that saved it', async () => {
    const pwSession = (await call(setPw, '/api/web-auth/password', 'POST', { password: PW })).cookie!;
    const staged = (await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc', 'password'], oidc: DRAFT }, pwSession)).json.staged as { id: string };
    const caller = findSession(pwSession)!;
    expect(() => stagedForTest(staged.id, null)).toThrow(/browser that saved/);
    expect(() => stagedForTest('wrong', caller.id)).toThrow(/expired/);
    expect(stagedForTest(staged.id, caller.id).settings.clientId).toBe('pdb');
  });

  it('a successful test sign-in commits and ends every other session', async () => {
    const pwSession = (await call(setPw, '/api/web-auth/password', 'POST', { password: PW })).cookie!;
    const other = (await call(login, '/api/web-auth/login', 'POST', { password: PW })).cookie!;
    expect(sessionCount()).toBe(2);
    const staged = (await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc'], oidc: DRAFT }, pwSession)).json.staged as { id: string };
    const caller = findSession(pwSession)!;
    const { token, config } = commitStaged(staged.id, caller.id, who);
    expect(config.status === 'ok' && config.methods).toEqual(['oidc']);
    expect(findSession(other)).toBeNull();
    expect(findSession(pwSession)).toBeNull();
    expect(findSession(token)!.method).toBe('oidc');
    expect(sessionCount()).toBe(1);
    const after = readAuthFile();
    expect(after !== 'damaged' && after?.staged).toBeFalsy();
  });

  it('a failed test keeps the old config (nothing is written before the commit)', async () => {
    const pwSession = (await call(setPw, '/api/web-auth/password', 'POST', { password: PW })).cookie!;
    await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc'], oidc: DRAFT }, pwSession);
    // no commit: the active config is unchanged, the old session still works
    expect((authConfig() as AuthConfigOk).methods).toEqual(['password']);
    expect(passes(await proxy(req('/files', { cookies: { pdb_session: pwSession } })))).toBe(true);
  });

  it('removing the password while SSO is on is staged (via the active SSO config)', async () => {
    const pwSession = (await call(setPw, '/api/web-auth/password', 'POST', { password: PW })).cookie!;
    const st = (await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc', 'password'], oidc: DRAFT }, pwSession)).json.staged as { id: string };
    const { token } = commitStaged(st.id, findSession(pwSession)!.id, who);
    const r = await call(removePw, '/api/web-auth/password', 'DELETE', { current: PW }, token!);
    expect(r.res.status).toBe(200);
    expect((r.json.staged as { via: string }).via).toBe('active');
    expect((authConfig() as AuthConfigOk).methods).toEqual(['oidc', 'password']);
  });

  it('an empty secret field keeps the stored secret only for the same issuer and client', async () => {
    const pwSession = (await call(setPw, '/api/web-auth/password', 'POST', { password: PW })).cookie!;
    const st = (await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc', 'password'], oidc: DRAFT }, pwSession)).json.staged as { id: string };
    const { token } = commitStaged(st.id, findSession(pwSession)!.id, who);
    const keep = await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc', 'password'], oidc: { ...DRAFT, clientSecret: '', buttonLabel: 'Keycloak' } }, token!);
    expect(keep.json.committed).toBe(true); // cosmetic: direct
    expect((authConfig() as AuthConfigOk).oidc?.clientSecret).toBe(SECRET);
    const other = await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc', 'password'], oidc: { ...DRAFT, clientId: 'other', clientSecret: '' } }, token!);
    expect(other.res.status).toBe(400);
    expect(String(other.json.error)).toMatch(/Client secret/);
  });

  it('switching SSO off to the password needs the current password', async () => {
    const pwSession = (await call(setPw, '/api/web-auth/password', 'POST', { password: PW })).cookie!;
    const st = (await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc', 'password'], oidc: DRAFT }, pwSession)).json.staged as { id: string };
    const { token } = commitStaged(st.id, findSession(pwSession)!.id, who);
    expect((await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['password'], currentPassword: 'nope' }, token!)).res.status).toBe(403);
    const ok = await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['password'], currentPassword: PW }, token!);
    expect(ok.json.committed).toBe(true);
    expect(findSession(ok.cookie)!.method).toBe('password');
    expect(findSession(token)).toBeNull();
  });

  it('a hand-made credential change ends sessions too (fingerprint check)', async () => {
    const pwSession = (await call(setPw, '/api/web-auth/password', 'POST', { password: PW })).cookie!;
    const cfg = authConfig() as AuthConfigOk;
    expect(findSession(pwSession)!.cred).toBe(credentialFingerprint(cfg, 'password'));
    fs.rmSync(authFile());
    // file deleted = reset = open; when a new password is set later, the old session is dead
    await call(setPw, '/api/web-auth/password', 'POST', { password: crypto.randomUUID() });
    expect(passes(await proxy(req('/files', { cookies: { pdb_session: pwSession } })))).toBe(false);
    void createSession; // (imported for type reference)
  });
});

describe('Settings: step-up and commit binding', () => {
  const stale = (token: string) => {
    // make the session's last interactive sign-in older than 5 minutes
    const rec = findSession(token)!;
    (globalThis as unknown as { __pdbSessionDb: { db: { prepare(q: string): { run(...a: unknown[]): void } } } }).__pdbSessionDb.db
      .prepare('UPDATE sessions SET auth_at = ? WHERE id = ?')
      .run(Date.now() - 6 * 60_000, rec.id);
  };

  it('a stolen (old) password session cannot change web access without the password', async () => {
    const pwSession = (await call(setPw, '/api/web-auth/password', 'POST', { password: PW })).cookie!;
    stale(pwSession);
    const r = await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc', 'password'], oidc: DRAFT }, pwSession);
    expect(r.res.status).toBe(401);
    expect(r.json.code).toBe('step_up');
    const f = readAuthFile();
    expect(f !== 'damaged' && f?.staged).toBeFalsy();
    const ok = await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc', 'password'], oidc: DRAFT, currentPassword: PW }, pwSession);
    expect(ok.json.staged).toBeTruthy();
  });

  it('an old SSO session needs a fresh SSO sign-in (step-up) before adding a password or changing anything', async () => {
    const pwSession = (await call(setPw, '/api/web-auth/password', 'POST', { password: PW })).cookie!;
    const st = (await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc', 'password'], oidc: DRAFT }, pwSession)).json.staged as { id: string };
    const { token } = commitStaged(st.id, findSession(pwSession)!.id);
    // drop the password: SSO only (staged + committed through the active config)
    const rm = (await call(removePw, '/api/web-auth/password', 'DELETE', { current: PW }, token!)).json.staged as { id: string };
    const ssoOnly = commitStaged(rm.id, findSession(token!)!.id).token!;
    expect((authConfig() as AuthConfigOk).methods).toEqual(['oidc']);
    stale(ssoOnly);
    const add = await call(setPw, '/api/web-auth/password', 'POST', { password: crypto.randomUUID() }, ssoOnly);
    expect(add.res.status).toBe(401);
    expect(add.json.code).toBe('step_up');
    const change = await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc'], oidc: { ...DRAFT, allowedGroups: ['others'] } }, ssoOnly);
    expect(change.res.status).toBe(401);
    // cosmetic changes stay possible
    const label = await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc'], oidc: { ...DRAFT, clientSecret: '', buttonLabel: 'Keycloak' } }, ssoOnly);
    expect(label.json.committed).toBe(true);
  });

  it('the commit fails when the file changed after the test started (no mix-up)', async () => {
    const pwSession = (await call(setPw, '/api/web-auth/password', 'POST', { password: PW })).cookie!;
    const callerId = findSession(pwSession)!.id;
    const first = (await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc', 'password'], oidc: DRAFT }, pwSession)).json.staged as { id: string };
    const t = stagedForTest(first.id, callerId);
    // a second tab saves a different change: the first test must not commit it
    const second = (await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc', 'password'], oidc: { ...DRAFT, clientId: 'other', clientSecret: SECRET2 } }, pwSession)).json.staged as { id: string };
    expect(() => commitWith({ stagedId: first.id, stagedHash: t.stagedHash, baseHash: t.baseHash }, callerId, who)).toThrow(/expired/);
    const t2 = stagedForTest(second.id, callerId);
    expect(() => commitWith({ stagedId: second.id, stagedHash: t.stagedHash, baseHash: t2.baseHash }, callerId, who)).toThrow(/changed during/);
    expect((authConfig() as AuthConfigOk).methods).toEqual(['password']);
  });

  it('a stale session cannot change the external origin through a dormant SSO block', async () => {
    const pwSession = (await call(setPw, '/api/web-auth/password', 'POST', { password: PW })).cookie!;
    stale(pwSession);
    const r = await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['password'], oidc: { ...DRAFT, publicUrl: 'https://evil.example', authz: 'idp' } }, pwSession);
    expect(r.res.status).toBe(200);
    expect((authConfig() as AuthConfigOk).publicUrl).toBeNull();
    const page = await proxy(req('/files'));
    expect(page.headers.get('location')).not.toMatch(/evil/);
    const f = readAuthFile();
    expect(f !== 'damaged' && f?.oidc).toBeFalsy(); // the form was ignored: SSO is not a method
  });

  it('adding a password to SSO-only with auto-redirect works and turns auto-redirect off (no lockout)', async () => {
    const pwSession = (await call(setPw, '/api/web-auth/password', 'POST', { password: PW })).cookie!;
    const st = (await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc'], oidc: { ...DRAFT, autoRedirect: true } }, pwSession)).json.staged as { id: string };
    const { token } = commitStaged(st.id, findSession(pwSession)!.id, { ...who, authTime: Date.now() });
    expect((authConfig() as AuthConfigOk).oidc?.autoRedirect).toBe(true);
    const r = await call(setPw, '/api/web-auth/password', 'POST', { password: crypto.randomUUID() }, token!);
    expect(r.res.status).toBe(200);
    const c = authConfig();
    expect(c.status).toBe('ok');
    expect((c as AuthConfigOk).methods).toEqual(['oidc', 'password']);
    expect((c as AuthConfigOk).oidc?.autoRedirect).toBe(false);
  });

  it('with PUBLIC_URL in env, a stale session still cannot change the stored public URL', async () => {
    process.env.PUBLIC_URL = 'http://localhost:3000';
    const pwSession = (await call(setPw, '/api/web-auth/password', 'POST', { password: PW })).cookie!;
    const st = (await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc', 'password'], oidc: DRAFT }, pwSession)).json.staged as { id: string };
    const { token } = commitStaged(st.id, findSession(pwSession)!.id, { ...who, authTime: Date.now() });
    stale(token!);
    const r = await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc', 'password'], oidc: { ...DRAFT, clientSecret: '', publicUrl: 'https://evil.example' } }, token!);
    expect(r.res.status).toBe(401);
    expect(r.json.code).toBe('step_up');
    const f = readAuthFile();
    expect(f !== 'damaged' && f?.oidc?.publicUrl).toBe('http://localhost:3000');
  });

  it('"Test connection" needs step-up', async () => {
    const pwSession = (await call(setPw, '/api/web-auth/password', 'POST', { password: PW })).cookie!;
    stale(pwSession);
    const r = await call(discover, '/api/web-auth/oidc/discover', 'POST', { issuer: 'https://127.0.0.1:1/realms/x' }, pwSession);
    expect(r.res.status).toBe(401);
    expect(r.json.code).toBe('step_up');
  });

  it('a new SSO config can only be saved from the address it names', async () => {
    const pwSession = (await call(setPw, '/api/web-auth/password', 'POST', { password: PW })).cookie!;
    const res = await saveCfg(
      req('/api/web-auth/config', { method: 'POST', headers: { ...same, origin: 'http://192.168.1.5:3000' }, body: { methods: ['oidc', 'password'], oidc: DRAFT }, cookies: { pdb_session: pwSession } }),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Open the app at http:\/\/localhost:3000/);
  });
});

describe('Settings: no dormant password', () => {
  it('dropping the password method removes its hash, and a new one can be set later', async () => {
    const pwSession = (await call(setPw, '/api/web-auth/password', 'POST', { password: PW })).cookie!;
    const st = (await call(saveCfg, '/api/web-auth/config', 'POST', { methods: ['oidc'], oidc: DRAFT }, pwSession)).json.staged as { id: string };
    // a test sign-in with a real, fresh auth_time (counts as step-up for 5 minutes)
    const { token } = commitStaged(st.id, findSession(pwSession)!.id, { ...who, authTime: Date.now() });
    const f = readAuthFile();
    expect(f !== 'damaged' && f?.hash).toBeNull();
    const again = await call(setPw, '/api/web-auth/password', 'POST', { password: crypto.randomUUID() }, token!);
    expect(again.res.status).toBe(200);
    expect((authConfig() as AuthConfigOk).methods).toEqual(['oidc', 'password']);
  });
});
