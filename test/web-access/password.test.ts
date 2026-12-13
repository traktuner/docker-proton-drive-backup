import crypto from 'node:crypto';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { proxy } from '@/proxy';
import { POST as setPw, DELETE as removePw } from '@/app/api/web-auth/password/route';
import { authConfig, type AuthConfigOk } from '@/server/auth-config';
import { authFile } from '@/server/web-auth-file';
import { checkBasicHeader, checkPassword, credentialFingerprintOf, loginRetryAfterMs, recordLoginResult } from './password-helpers';
import { passwordStrength } from '@/components/WebPassword';
import { basic, passes, req, resetAuth, setCookie } from './helpers';

// The #110 password behaviour, on the new session store (ported from src/server/web-auth.test.ts).
const PW = crypto.randomUUID();
const PW2 = crypto.randomUUID();
const same = { 'sec-fetch-site': 'same-origin' };

async function setPassword(password: unknown, current?: string, cookie?: string) {
  const res = await setPw(req('/api/web-auth/password', { method: 'POST', headers: same, body: { password, current }, cookies: cookie ? { pdb_session: cookie } : undefined }));
  return { res, json: await res.json(), cookie: setCookie(res, 'pdb_session')?.value };
}

beforeEach(resetAuth);
afterEach(resetAuth);

describe('UI password (#110 behaviour)', () => {
  it('changing the password ends every session and the cached Basic login', async () => {
    const first = (await setPassword(PW)).cookie!;
    const cfg = () => authConfig() as AuthConfigOk;
    expect(checkBasicHeader(cfg(), basic('u', PW), 'c', credentialFingerprintOf(cfg()))).toBe(true);
    expect((await setPassword(PW2, 'wrong', first)).res.status).toBe(403);
    const changed = await setPassword(PW2, PW, first);
    expect(changed.res.status).toBe(200);
    expect(passes(await proxy(req('/files', { cookies: { pdb_session: first } })))).toBe(false);
    expect(passes(await proxy(req('/files', { cookies: { pdb_session: changed.cookie! } })))).toBe(true); // this browser stays in
    expect(checkBasicHeader(cfg(), basic('u', PW), 'c', credentialFingerprintOf(cfg()))).toBe(false);
    expect(checkPassword(cfg(), PW2)).toBe(true);
  });

  it('turning it off needs the password and opens the app again', async () => {
    const s = (await setPassword(PW)).cookie!;
    const wrong = await removePw(req('/api/web-auth/password', { method: 'DELETE', headers: same, body: { current: 'wrong' }, cookies: { pdb_session: s } }));
    expect(wrong.status).toBe(403);
    const ok = await removePw(req('/api/web-auth/password', { method: 'DELETE', headers: same, body: { current: PW }, cookies: { pdb_session: s } }));
    expect(ok.status).toBe(200);
    expect((authConfig() as AuthConfigOk).methods).toEqual([]);
    expect(passes(await proxy(req('/files')))).toBe(true);
  });

  it('rejects weak or malformed new passwords', async () => {
    expect((await setPassword('short')).json.error).toMatch(/at least 8/);
    expect((await setPassword(' padded password ')).json.error).toMatch(/space/);
    expect((await setPassword(42)).res.status).toBe(400);
  });

  it('a damaged file fails closed until it is deleted', async () => {
    fs.writeFileSync(authFile(), '{not json');
    expect((await proxy(req('/api/backup-sets'))).status).toBe(503);
    expect(checkPassword(authConfig(), 'anything')).toBe(false);
    expect((await setPassword('new password')).res.status).toBe(409);
    fs.rmSync(authFile());
    expect(passes(await proxy(req('/api/backup-sets')))).toBe(true);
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
