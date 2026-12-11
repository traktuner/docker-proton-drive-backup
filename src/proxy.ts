import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { COOKIE, SESSION_DAYS, checkBasicHeader, cookieOptions, isHttps, issueSession, sessionRemainingMs, webAuthState } from '@/server/web-auth';

/**
 * Runs in front of every page and API route (Node.js runtime).
 *
 * 1. CSRF guard: reject state-changing API requests that a browser marks as
 *    cross-site (`Sec-Fetch-Site`), so a malicious page cannot POST to the app
 *    through the victim's browser. Works behind any reverse proxy; clients that do
 *    not send the header (curl, scripts) are allowed.
 * 2. Optional web password (src/server/web-auth.ts): when it is on, every request
 *    needs a valid session cookie or `Authorization: Basic`. Pages redirect to
 *    /login, API calls get 401 with `x-web-auth: required`. Open: the sign-in page
 *    and its API, and /api/health (the container healthcheck).
 */
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const PUBLIC = new Set(['/login', '/api/health', '/api/web-auth', '/api/web-auth/login']);
const RENEW_BELOW_MS = (SESSION_DAYS / 2) * 86_400_000;

export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const isApi = pathname.startsWith('/api/');

  if (isApi && MUTATING.has(req.method) && req.headers.get('sec-fetch-site') === 'cross-site') {
    return NextResponse.json({ error: 'cross-site request blocked' }, { status: 403 });
  }

  if (PUBLIC.has(pathname)) return NextResponse.next();
  const state = webAuthState();
  if (!state.enabled) return NextResponse.next();

  const remaining = sessionRemainingMs(req.cookies.get(COOKIE)?.value);
  if (remaining > 0) {
    const res = NextResponse.next();
    // Sliding session: an app in regular use never signs its owner out.
    if (remaining < RENEW_BELOW_MS) {
      const s = issueSession();
      if (s) res.cookies.set(COOKIE, s.token, cookieOptions(isHttps(req), s.expires));
    }
    return res;
  }
  if (checkBasicHeader(req.headers.get('authorization'))) return NextResponse.next();

  if (isApi) {
    return NextResponse.json({ error: 'Sign in to the web interface first.' }, { status: 401, headers: { 'x-web-auth': 'required' } });
  }
  const login = req.nextUrl.clone();
  login.pathname = '/login';
  login.search = '';
  if (pathname !== '/') login.searchParams.set('next', pathname + req.nextUrl.search);
  return NextResponse.redirect(login);
}

export const config = {
  // Everything except build assets and the app icon (the sign-in page needs them).
  matcher: ['/((?!_next/static|_next/image|icon.svg|favicon.ico|apple-icon).*)'],
};
