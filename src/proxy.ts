import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { authConfig } from '@/server/auth-config';
import { PUBLIC_PATHS, authenticate, csrfAllowed, type DenyReason } from '@/server/web-access';
import { cookieOptions, isSecure, sessionCookieName } from '@/server/web-auth';

/**
 * Runs in front of every page and API route (Node.js runtime).
 * docs/design/oidc-login.md, "Request gate".
 *
 * 1. CSRF: every request that is not GET/HEAD/OPTIONS, on any path, must come from
 *    this app's own pages (`Sec-Fetch-Site: same-origin`, or a matching `Origin`).
 * 2. Exact public paths: the sign-in page, the sign-in/out endpoints and the
 *    container healthcheck.
 * 3. Everything else needs a valid server-side session (password or SSO, SSO
 *    re-checked at the IdP every few minutes) or, with the password method,
 *    `Authorization: Basic`. Pages redirect to /login, API calls get 401/503 with
 *    `x-web-auth: <reason>`. A configuration error locks everything.
 */
const API_MESSAGES: Record<DenyReason, string> = {
  required: 'Sign in to the web interface first.',
  expired: 'The session has ended. Sign in again.',
  revoked: 'The single sign-on session has ended. Sign in again.',
  config: 'Sign-in is not configured correctly. The container log names the setting.',
  idp_unreachable: 'The identity provider is not reachable.',
};

export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const config = authConfig();

  if (!csrfAllowed(req, config)) {
    return NextResponse.json(
      { error: 'Cross-site request blocked. If the app runs behind a reverse proxy, set PUBLIC_URL to the address used in the browser.' },
      { status: 403 },
    );
  }
  if (PUBLIC_PATHS.has(pathname)) return NextResponse.next();

  const gate = await authenticate(req, config);
  if (gate.kind !== 'deny') return NextResponse.next();

  const reason = gate.reason;
  let res: NextResponse;
  if (pathname.startsWith('/api/')) {
    const status = reason === 'config' || reason === 'idp_unreachable' ? 503 : 401;
    res = NextResponse.json({ error: API_MESSAGES[reason] }, { status, headers: { 'x-web-auth': reason } });
  } else {
    const q = new URLSearchParams();
    if (reason !== 'required') q.set('error', reason);
    const back = pathname + req.nextUrl.search;
    if (back !== '/') q.set('next', back);
    const qs = q.toString();
    // Next needs an absolute Location here. With PUBLIC_URL (always set for SSO) it is
    // built from PUBLIC_URL, never from Host / X-Forwarded-* headers; without it
    // (password-only installs) from the request, as before.
    const base = config.publicUrl ?? req.nextUrl.origin;
    res = new NextResponse(null, { status: 307, headers: { location: new URL(`/login${qs ? `?${qs}` : ''}`, base).href, 'cache-control': 'no-store' } });
  }
  if (gate.clearCookie) res.cookies.set(sessionCookieName(isSecure(req, config)), '', cookieOptions(isSecure(req, config), 0));
  return res;
}

export const config = {
  // Everything except build assets and the app icon (the sign-in page needs them).
  // Anchored: only exactly these assets skip the gate.
  matcher: ['/((?!_next/static/|icon\\.svg$|favicon\\.ico$).*)'],
};
