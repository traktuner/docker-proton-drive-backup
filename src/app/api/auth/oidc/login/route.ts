import type { NextRequest } from 'next/server';
import { authConfig } from '@/server/auth-config';
import { redirectTo } from '@/server/auth-http';
import { IdpUnreachable, describeError } from '@/server/oidc';
import { beginFlow } from '@/server/oidc-flow';
import { safeReturnTo } from '@/server/web-access';

export const dynamic = 'force-dynamic';

/**
 * Starts single sign-on: Authorization Code + PKCE (S256) with state and nonce. The
 * values go into a sealed (AES-GCM), HttpOnly, 10-minute pre-login cookie; nothing
 * is stored server-side for an unauthenticated visitor.
 */
export async function GET(req: NextRequest) {
  const config = authConfig();
  if (config.status !== 'ok') return redirectTo('/login?error=config');
  if (!config.oidc) return redirectTo('/login?error=sso_off');
  try {
    const { res } = await beginFlow(req, config, config.oidc, redirectTo, {
      kind: 'login',
      returnTo: safeReturnTo(req.nextUrl.searchParams.get('next')),
      by: null,
      stagedId: null,
      stagedHash: null,
      baseHash: null,
    });
    return res;
  } catch (e) {
    if (!(e instanceof IdpUnreachable)) console.error(`[web-auth] could not start single sign-on: ${describeError(e)}`);
    return redirectTo('/login?error=idp_unreachable');
  }
}
