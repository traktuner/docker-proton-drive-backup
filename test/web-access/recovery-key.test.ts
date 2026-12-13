import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authConfig, credentialFingerprint, type AuthConfigOk } from '@/server/auth-config';
import { keyAccessAllowed } from '@/server/archive/input';
import { createSession } from '@/server/web-session';
import { req, resetAuth } from './helpers';

/**
 * "Show recovery key" of a Versioned set (#111) under the web access modes of #112:
 * open → set name; password → web password or a fresh sign-in; SSO only → a sign-in
 * (or SSO re-authentication) at most 5 minutes old. A stale session alone never unlocks it.
 */

const PW = crypto.randomUUID();
const SSO = {
  OIDC_ISSUER: 'https://sso.example.com/realms/home',
  OIDC_CLIENT_ID: 'pdb',
  OIDC_CLIENT_SECRET: crypto.randomUUID(),
  OIDC_AUTHZ: 'claims',
  OIDC_ALLOWED_GROUPS: 'proton-backup_users',
  PUBLIC_URL: 'http://localhost:3000',
};
const MIN = 60_000;

function session(method: 'password' | 'oidc', authAgoMs: number, now: number): string {
  const cfg = authConfig() as AuthConfigOk;
  return createSession({ method, cred: credentialFingerprint(cfg, method)!, authAt: now - authAgoMs, sub: method === 'oidc' ? 's' : null, recheckAt: method === 'oidc' ? now + MIN : null, maxAgeMs: 86_400_000 }, now);
}
const ask = (body: Record<string, unknown>, cookie?: string, now = Date.now()) =>
  keyAccessAllowed(body, 'Photos', req('/api/versioned-sets/x/recovery-key', { method: 'POST', cookies: cookie ? { pdb_session: cookie } : undefined }), now);

beforeEach(resetAuth);
afterEach(resetAuth);

describe('recovery key access', () => {
  it('open: the set name unlocks it, anything else does not', () => {
    expect(ask({ setName: 'Photos' }).ok).toBe(true);
    expect(ask({ setName: 'photos' }).ok).toBe(false);
    expect(ask({ password: 'x' }).ok).toBe(false);
  });

  it('password: the web password unlocks it; the set name does not', () => {
    process.env.WEB_PASSWORD = PW;
    expect(ask({ password: PW }).ok).toBe(true);
    const wrong = ask({ password: 'nope' });
    expect(wrong.ok).toBe(false);
    expect(!wrong.ok && wrong.attempt).toBe(true);
    expect(ask({ setName: 'Photos' }).ok).toBe(false);
  });

  it('password: a fresh sign-in unlocks it without retyping, a stale one does not', () => {
    process.env.WEB_PASSWORD = PW;
    const now = Date.now();
    expect(ask({}, session('password', 1 * MIN, now), now).ok).toBe(true);
    expect(ask({}, session('password', 10 * MIN, now), now).ok).toBe(false);
  });

  it('SSO only: needs an SSO sign-in at most 5 minutes old, asks for a re-authentication otherwise', () => {
    Object.assign(process.env, { AUTH_METHODS: 'oidc', ...SSO });
    const now = Date.now();
    expect(ask({}, session('oidc', 2 * MIN, now), now).ok).toBe(true);
    const stale = ask({}, session('oidc', 30 * MIN, now), now);
    expect(stale.ok).toBe(false);
    expect(!stale.ok && stale.stepUp).toBe(true);
    // A password or the set name is no way around it.
    expect(ask({ password: PW, setName: 'Photos' }, session('oidc', 30 * MIN, now), now).ok).toBe(false);
    expect(ask({ setName: 'Photos' }).ok).toBe(false);
  });

  it('a broken config never unlocks it', () => {
    process.env.AUTH_METHODS = 'oidc'; // OIDC settings missing: config error
    expect(ask({ setName: 'Photos' }).ok).toBe(false);
  });
});
