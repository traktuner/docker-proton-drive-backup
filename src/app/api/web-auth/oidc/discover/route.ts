import { NextResponse, type NextRequest } from 'next/server';
import { isLoopbackHost } from '@/server/auth-config';
import { failJson, readJson } from '@/server/auth-http';
import { IdpUnreachable, testConnection } from '@/server/oidc';
import { WebAuthError } from '@/server/web-auth';
import { assertMayTestConnection } from '@/server/web-access-admin';
import { authConfig } from '@/server/auth-config';
import { clientAddress } from '@/server/web-auth';
import { currentSession } from '@/server/web-access';

export const dynamic = 'force-dynamic';

/**
 * "Test connection" in Settings: discovery + JWKS for a draft issuer. Admin only
 * (behind the gate, and only while the UI may change web access). Answers with a
 * short summary, never with response bodies.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await readJson(req);
    assertMayTestConnection(currentSession(req, authConfig()), body.currentPassword, clientAddress(req));
    const issuer = typeof body.issuer === 'string' ? body.issuer.trim() : '';
    let url: URL;
    try {
      url = new URL(issuer);
    } catch {
      throw new WebAuthError('Enter the issuer URL, for example https://sso.example.com/realms/home.', 400);
    }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
      throw new WebAuthError('The issuer URL must use https://.', 400);
    }
    if (url.username || url.password || url.search || url.hash) throw new WebAuthError('The issuer URL must not contain credentials, a query or a fragment.', 400);
    try {
      const r = await testConnection(issuer);
      return NextResponse.json({ ok: true, ...r });
    } catch (e) {
      console.warn(`[web-auth] Test connection to ${url.host} failed: ${e instanceof IdpUnreachable ? e.detail : 'unexpected error'}`);
      // Coarse on purpose: no response details, so the form is no probe for internal hosts.
      const detail = e instanceof IdpUnreachable && /JWKS|another test/.test(e.detail) ? e.detail : 'no valid OpenID Connect discovery document at this address';
      return NextResponse.json({ ok: false, error: `The identity provider did not answer as expected: ${detail}.` }, { status: 502 });
    }
  } catch (e) {
    return failJson(e, 'Could not test the connection.');
  }
}
