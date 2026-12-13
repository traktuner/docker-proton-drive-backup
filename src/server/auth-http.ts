import { NextResponse, type NextRequest } from 'next/server';
import type { AuthConfig } from './auth-config';
import { describeError } from './oidc';
import { WebAuthError, cookieOptions, isSecure, pendingCookieName, sessionCookieName } from './web-auth';

/** Small response helpers shared by the auth routes. */

/** A redirect with a relative Location (never built from Host / X-Forwarded-*). */
export function redirectTo(location: string): NextResponse {
  return new NextResponse(null, { status: 303, headers: { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
}

export function setSessionCookie(res: NextResponse, req: NextRequest, config: AuthConfig, token: string, maxAgeMs: number) {
  const secure = isSecure(req, config);
  res.cookies.set(sessionCookieName(secure), token, cookieOptions(secure, maxAgeMs));
}

export function clearSessionCookie(res: NextResponse, req: NextRequest, config: AuthConfig) {
  const secure = isSecure(req, config);
  res.cookies.set(sessionCookieName(secure), '', cookieOptions(secure, 0));
}

export function clearPendingCookie(res: NextResponse, req: NextRequest, config: AuthConfig) {
  const secure = isSecure(req, config);
  res.cookies.set(pendingCookieName(secure), '', cookieOptions(secure, 0));
}

/** Maps a WebAuthError to its status; anything else is a 500 without details. */
export function failJson(e: unknown, fallback: string): NextResponse {
  if (e instanceof WebAuthError) return NextResponse.json({ error: e.message, ...(e.code ? { code: e.code } : {}) }, { status: e.status });
  console.error(`[web-auth] ${fallback}: ${describeError(e)}${e instanceof Error && e.stack ? `\n${e.stack.split('\n').slice(1, 6).join('\n')}` : ''}`);
  return NextResponse.json({ error: fallback }, { status: 500 });
}

export async function readJson(req: NextRequest): Promise<Record<string, unknown>> {
  const body = await req.json().catch(() => ({}));
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}
