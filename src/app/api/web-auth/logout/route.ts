import { NextResponse, type NextRequest } from 'next/server';
import { authConfig } from '@/server/auth-config';
import { clearSessionCookie } from '@/server/auth-http';
import { endSessionUrl, revoke } from '@/server/oidc';
import { sessionCookie } from '@/server/web-access';
import { deleteSessionById, findSession, refreshTokenOf } from '@/server/web-session';

export const dynamic = 'force-dynamic';

/**
 * Signs this browser out of the web interface (not out of Proton): the server-side
 * session is deleted. For an SSO session the refresh token is revoked at the IdP and,
 * with OIDC_IDP_LOGOUT, the answer names the IdP's end-session URL to go to next.
 */
export async function POST(req: NextRequest) {
  const config = authConfig();
  const rec = findSession(sessionCookie(req, config));
  let redirect: string | null = null;
  if (rec) {
    const refreshToken = refreshTokenOf(rec.id);
    deleteSessionById(rec.id);
    if (rec.method === 'oidc' && config.status === 'ok' && config.oidc) {
      await revoke(config.oidc, refreshToken);
      redirect = await endSessionUrl(config.oidc);
    }
  }
  const res = NextResponse.json({ ok: true, redirect });
  clearSessionCookie(res, req, config);
  return res;
}
