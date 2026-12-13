import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import type { AuthConfig, OidcSettings } from './auth-config';
import { startAuthorization } from './oidc';
import { cookieOptions, isSecure, pendingCookieName } from './web-auth';
import { PENDING_MS, sealPending, type PendingRecord } from './web-session';

/**
 * Starts an authorization request and puts its state (state, nonce, PKCE verifier,
 * what it is for) into the sealed, HttpOnly, 10-minute pre-login cookie on `res`.
 */
export async function beginFlow(
  req: NextRequest,
  config: AuthConfig,
  settings: OidcSettings,
  res: NextResponse | ((url: string) => NextResponse),
  p: Omit<PendingRecord, 'state' | 'nonce' | 'verifier' | 'created'>,
): Promise<{ res: NextResponse; url: string }> {
  const started = await startAuthorization(settings, { stepUp: p.kind === 'reauth' });
  const cookie = sealPending({ ...p, state: started.state, nonce: started.nonce, verifier: started.verifier });
  const out = typeof res === 'function' ? res(started.url) : res;
  const secure = isSecure(req, config);
  out.cookies.set(pendingCookieName(secure), cookie, cookieOptions(secure, PENDING_MS));
  return { res: out, url: started.url };
}

export const jsonUrl = (url: string) => NextResponse.json({ url }, { headers: { 'cache-control': 'no-store' } });
