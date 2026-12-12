import type { NextRequest } from 'next/server';
import crypto from 'node:crypto';
import * as client from 'openid-client';
import { authConfig, credentialFingerprint, type OidcSettings } from '@/server/auth-config';
import { clearPendingCookie, redirectTo, setSessionCookie } from '@/server/auth-http';
import { IdpUnreachable, admit, completeAuthorization, describeError, revoke, type Identity } from '@/server/oidc';
import { WebAuthError, isSecure, pendingCookieName } from '@/server/web-auth';
import { currentSession, safeReturnTo, sessionCookie } from '@/server/web-access';
import { commitStaged, stagedForTest } from '@/server/web-access-admin';
import { claimState, createSession, hashId, openPending, rotateSession, updateAfterRecheck } from '@/server/web-session';

export const dynamic = 'force-dynamic';

const sameState = (a: string, b: string) => {
  const x = crypto.createHash('sha256').update(a).digest();
  const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
};

/**
 * The redirect URI: `${PUBLIC_URL}/api/auth/oidc/callback`.
 *
 * 1. The sealed pre-login cookie must open (not tampered, < 10 min) and its state
 *    must equal the `state` parameter; only then is the state marked as used (single
 *    use; a cross-site page cannot burn a sign-in it does not know the state of).
 * 2. openid-client checks iss (RFC 9207), exchanges the code with the PKCE verifier
 *    and validates the ID token (JWKS signature, iss, aud, azp, exp, iat, nonce).
 * 3. `admit`: allow-lists, then one refresh grant with the periodic re-check's rules.
 * 4. login: new session. test: commit the staged change. reauth: same user, fresh
 *    auth_time, rotate the session ID.
 * Every failure ends without a session and without changing anything.
 */
export async function GET(req: NextRequest) {
  const config = authConfig();
  const pending = openPending(req.cookies.get(pendingCookieName(isSecure(req, config)))?.value);
  const kind = pending?.kind ?? 'login';
  const go = (location: string, clear = true) => {
    const res = redirectTo(location);
    if (clear) clearPendingCookie(res, req, config);
    return res;
  };
  // `keep`: the request did not prove it belongs to this sign-in (no or wrong state),
  // so the pending sign-in stays usable; a cross-site navigation cannot cancel it.
  const fail = (code: string, why: string, keep = false) => {
    console.warn(`[web-auth] ${kind === 'login' ? '' : `${kind} `}SSO sign-in failed (${code}): ${why}`);
    return go(kind === 'login' ? `/login?error=${code}` : `/files?webAccess=${code}`, !keep);
  };

  const stateParam = req.nextUrl.searchParams.get('state') ?? '';
  if (!pending) return fail('signin_failed', 'no valid pre-login state (missing, expired or tampered)', true);
  if (!sameState(stateParam, pending.state)) return fail('signin_failed', 'the state parameter does not match', true);
  const sp = req.nextUrl.searchParams;
  if (!sp.get('code') && !sp.get('error')) return fail('signin_failed', 'the response has neither a code nor an error');
  if (!claimState(pending.state)) return fail('signin_failed', 'this sign-in response was already used (replay)');

  const caller = currentSession(req, config);
  let settings: OidcSettings;
  if (kind === 'login') {
    if (config.status !== 'ok' || !config.oidc) return fail(config.status !== 'ok' ? 'config' : 'sso_off', 'single sign-on is not active');
    settings = config.oidc;
  } else {
    if (pending.by !== (caller?.id ?? null)) return fail(kind === 'test' ? 'test_failed' : 'reauth_failed', 'the browser session changed during the sign-in');
    if (kind === 'test') {
      try {
        settings = stagedForTest(pending.stagedId ?? '', caller?.id ?? null).settings;
      } catch (e) {
        return fail('test_expired', e instanceof WebAuthError ? e.message : 'staged change not available');
      }
    } else {
      if (config.status !== 'ok' || !config.oidc || caller?.method !== 'oidc') return fail('reauth_failed', 'single sign-on is not active for this session');
      settings = config.oidc;
    }
  }

  let who: Identity;
  try {
    who = await completeAuthorization(settings, req.nextUrl.search, pending);
  } catch (e) {
    if (e instanceof IdpUnreachable) return fail('idp_unreachable', e.detail);
    if (e instanceof client.AuthorizationResponseError) {
      return fail(e.error === 'access_denied' ? 'idp_denied' : 'idp_error', `the identity provider answered error=${e.error.replace(/[^\w.-]/g, '').slice(0, 60)}`);
    }
    return fail('signin_failed', describeError(e));
  }

  if (kind === 'reauth') {
    // Same person, really signed in again just now.
    const fresh = who.authTime !== null && who.authTime >= pending.created - 5_000;
    if (who.sub !== caller!.sub || !fresh) {
      await revoke(settings, who.refreshToken);
      return fail('reauth_failed', who.sub !== caller!.sub ? 'a different user signed in' : 'the identity provider did not ask for the password again (auth_time)');
    }
  }

  const a = await admit(settings, who);
  if (!a.ok) return fail(a.code, a.why);
  who = a.who;

  // The IdP round trips took a while: the browser session must still be the one that
  // started the flow (not signed out, expired or revoked meanwhile).
  if (kind !== 'login') {
    const now = currentSession(req, authConfig());
    if ((now?.id ?? null) !== pending.by) {
      await revoke(settings, who.refreshToken);
      return fail(kind === 'test' ? 'test_failed' : 'reauth_failed', 'the browser session ended during the sign-in');
    }
  }

  if (kind === 'test') {
    let r: ReturnType<typeof commitStaged>;
    try {
      r = commitStaged({ stagedId: pending.stagedId!, stagedHash: pending.stagedHash!, baseHash: pending.baseHash! }, caller?.id ?? null, who);
    } catch (e) {
      await revoke(settings, who.refreshToken);
      return fail('test_failed', e instanceof WebAuthError ? e.message : describeError(e));
    }
    console.log(`[web-auth] web access settings changed after a successful test sign-in${who.name ? ` by "${who.name}"` : ''}; all other sessions ended`);
    const res = go('/files?webAccess=saved');
    if (r.token && r.config.status === 'ok') setSessionCookie(res, req, r.config, r.token, r.config.sessions.oidc.maxMs);
    return res;
  }

  if (config.status !== 'ok') return fail('config', 'configuration changed during sign-in');

  if (kind === 'reauth') {
    // New session ID after the privilege change; the fresh refresh token replaces the old one.
    const token = rotateSession(caller!, Date.now());
    if (!token || !updateAfterRecheck(hashId(token), { refreshToken: who.refreshToken, name: who.name, recheckAt: Date.now() + config.sessions.oidc.recheckMs })) {
      await revoke(settings, who.refreshToken);
      return fail('reauth_failed', 'the session ended during the sign-in');
    }
    console.log(`[web-auth] SSO re-authentication${who.name ? ` by "${who.name}"` : ''}`);
    const res = go('/files?webAccess=reauthed');
    setSessionCookie(res, req, config, token, config.sessions.oidc.maxMs);
    return res;
  }

  const token = createSession({
    method: 'oidc',
    cred: credentialFingerprint(config, 'oidc')!,
    // Only a real auth_time counts for step-up (never "now" for a silent SSO sign-in, never the future).
    authAt: Math.min(who.authTime ?? 0, Date.now()),
    sub: who.sub,
    name: who.name,
    refreshToken: who.refreshToken,
    recheckAt: Date.now() + config.sessions.oidc.recheckMs,
    replaces: sessionCookie(req, config),
    maxAgeMs: config.sessions.oidc.maxMs,
  });
  console.log(`[web-auth] SSO sign-in${who.name ? `: "${who.name}"` : ''}`);
  const res = go(safeReturnTo(pending.returnTo));
  setSessionCookie(res, req, config, token, config.sessions.oidc.maxMs);
  return res;
}
